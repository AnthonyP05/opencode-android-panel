// Per-session live frame transport: Desktop-local capture, loopback WebSocket with
// RPC fallback, or authenticated RPC long-poll. Updates one Images surface in place.

"use strict";

/** @typedef {import("./shared/types.js").DeviceRecord} DeviceRecord */

const { base64ToBytes, detectImageSize } = require("./shared/encoding");
const { errorCode, errorMessage } = require("./rpc");

/**
 * @typedef {{
 *   run: boolean,
 *   device: DeviceRecord | null,
 *   settings: Record<string, any>,
 * }} StreamSyncOptions
 * @typedef {{
 *   bytes: Uint8Array,
 *   width: number,
 *   height: number,
 *   mime: string,
 *   seq: number,
 *   deviceWidth: number,
 *   deviceHeight: number,
 *   rotation: number,
 *   backend: string,
 *   capturedAt: number,
 * }} FrameData
 */

/**
 * @param {any} frame
 * @returns {FrameData | null}
 */
function frameToBytes(frame) {
  if (!frame || typeof frame !== "object") return null;
  const b64 =
    typeof frame.dataBase64 === "string"
      ? frame.dataBase64
      : typeof frame.data === "string"
        ? frame.data
        : typeof frame.base64 === "string"
          ? frame.base64
          : "";
  if (!b64) return null;
  const bytes = base64ToBytes(b64);
  if (bytes.length === 0) return null;
  return {
    bytes,
    width: typeof frame.width === "number" ? frame.width : 0,
    height: typeof frame.height === "number" ? frame.height : 0,
    mime: typeof frame.mime === "string" ? frame.mime : "",
    seq: typeof frame.seq === "number" ? frame.seq : 0,
    deviceWidth: typeof frame.deviceWidth === "number" ? frame.deviceWidth : 0,
    deviceHeight: typeof frame.deviceHeight === "number" ? frame.deviceHeight : 0,
    rotation: typeof frame.rotation === "number" ? frame.rotation : 0,
    backend: typeof frame.backend === "string" ? frame.backend : "",
    capturedAt: typeof frame.capturedAt === "number" ? frame.capturedAt : 0,
  };
}

/**
 * @param {any} raw
 * @param {number} depth
 * @returns {any}
 */
function unwrapPoll(raw, depth) {
  let current = raw;
  for (let i = 0; i < 4; i += 1) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return current;
    if (
      "frame" in current ||
      "dataBase64" in current ||
      "stream" in current ||
      "unchanged" in current ||
      "cursor" in current ||
      "seq" in current
    ) {
      return current;
    }
    if (current.result && typeof current.result === "object") {
      current = current.result;
    } else if (current.data && typeof current.data === "object") {
      current = current.data;
    } else {
      return current;
    }
  }
  void depth;
  return current;
}

/**
 * @param {any} out
 * @returns {{ frame: any, cursor: number | undefined, stream: any, unchanged: boolean }}
 */
function parseFramePoll(out) {
  if (!out || typeof out !== "object") {
    return { frame: null, cursor: undefined, stream: null, unchanged: false };
  }
  const root = unwrapPoll(out, 0);
  if (!root || typeof root !== "object") {
    return { frame: null, cursor: undefined, stream: null, unchanged: false };
  }
  let frame = null;
  if (root.frame && typeof root.frame === "object") frame = root.frame;
  else if (typeof root.dataBase64 === "string") frame = root;
  else if (root.data && typeof root.data === "object" && typeof root.data.dataBase64 === "string") frame = root.data;
  const cursor =
    typeof root.cursor === "number"
      ? root.cursor
      : typeof root.seq === "number"
        ? root.seq
        : frame && typeof frame.seq === "number"
          ? frame.seq
          : undefined;
  const stream = root.stream && typeof root.stream === "object" ? root.stream : null;
  const unchanged = root.unchanged === true || (!frame && root.ok === true && root.unchanged !== false);
  return { frame, cursor, stream, unchanged };
}

/**
 * @param {any} value
 * @param {number} depth
 * @returns {string}
 */
function findWsUrl(value, depth) {
  if (!value || typeof value !== "object" || depth > 4 || Array.isArray(value)) return "";
  for (const key of ["url", "wsUrl", "ticketUrl", "websocketUrl"]) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.length > 0) {
      if (/^(wss?:|https?:|\/)/i.test(candidate)) return candidate;
    }
  }
  for (const key of ["ticket", "ws", "localWs", "viewer", "result", "data"]) {
    if (value[key] && typeof value[key] === "object") {
      const found = findWsUrl(value[key], depth + 1);
      if (found) return found;
    }
  }
  return "";
}

/**
 * @param {any} res
 * @param {any} env
 * @returns {string}
 */
function extractWsUrl(res, env) {
  if (!res || typeof res !== "object") return "";
  const url = findWsUrl(res, 0);
  if (!url) return "";
  if (/^wss?:\/\//i.test(url)) return url;
  if (/^https?:\/\//i.test(url)) return url.replace(/^http/i, "ws");
  if (url.startsWith("/")) {
    let base = "";
    try {
      const endpoint = env.Servers && typeof env.Servers.Endpoint === "function" ? env.Servers.Endpoint() : null;
      if (endpoint && typeof endpoint.url === "string") base = endpoint.url;
    } catch {
      base = "";
    }
    if (base) {
      return `${base.replace(/^http/i, "ws").replace(/\/+$/, "")}${url}`;
    }
  }
  return url;
}

/**
 * @param {any} env
 * @param {any} entry
 */
function createStreamController(env, entry) {
  const sessionID = String(entry.sessionId || "");
  const viewerId = env.System.RandomId();

  let disposed = false;
  let desiredRun = false;
  let running = false;
  let generation = 0;
  /** @type {DeviceRecord | null} */
  let device = null;
  let deviceKey = "";
  /** @type {Record<string, any>} */
  let settings = {};
  /** @type {"idle" | "local" | "ws" | "rpc"} */
  let transport = "idle";

  /** @type {ImageId | null} */
  let surface = null;
  let surfaceW = 0;
  let surfaceH = 0;
  let painted = false;
  /** @type {FrameData | null} */
  let pendingFrame = null;
  let decoding = false;

  let cursor = 0;
  let seq = 0;

  /** @type {TaskHandle | null} */
  let loopHandle = null;
  /** @type {TaskHandle | null} */
  let heartbeatHandle = null;
  /** @type {TaskHandle | null} */
  let sleepHandle = null;
  /** @type {import("./local-adb").CaptureHandle | null} */
  let localCapture = null;
  /** @type {WebSocketHandle | null} */
  let wsHandle = null;
  /** @type {Connection[]} */
  let wsConns = [];
  let wsOpen = false;
  let viewerOpened = false;
  /** @type {{ mime?: string, width?: number, height?: number, deviceWidth?: number, deviceHeight?: number, rotation?: number, backend?: string } | null} */
  let wsInit = null;

  let frames = 0;
  let statsWindowStart = 0;
  let lastMime = "";
  let lastBackend = "";

  function now() {
    return env.System.Now();
  }

  /**
   * @param {number} gen
   * @returns {boolean}
   */
  function alive(gen) {
    return !disposed && running && generation === gen;
  }

  function transportLabel() {
    if (transport === "local") return "Local";
    if (transport === "ws") return "WS";
    if (transport === "rpc") return "RPC";
    return "";
  }

  function reportMode() {
    const label = transportLabel();
    if (entry.modeLabel !== label) {
      entry.modeLabel = label;
      entry.statsVersion = (entry.statsVersion || 0) + 1;
      env.redraw();
    }
  }

  /**
   * @param {string} message
   * @param {number} [gen]
   */
  function reportError(message, gen) {
    if (typeof gen === "number" && !alive(gen)) return;
    const text = String(message || "").trim();
    if (!text) return;
    if (entry.error === text) return;
    entry.error = text;
    entry.uiVersion = (entry.uiVersion || 0) + 1;
    env.redraw();
  }

  function clearError() {
    if (entry.error) {
      entry.error = null;
      entry.uiVersion = (entry.uiVersion || 0) + 1;
      env.redraw();
    }
  }

  function codecLabel() {
    if (transport === "local") return "PNG";
    const mime = String(lastMime || "").toLowerCase();
    if (mime.includes("png")) return "PNG";
    if (mime.includes("jpeg") || mime.includes("jpg")) return "JPEG";
    const backend = String(lastBackend || "").toLowerCase();
    if (backend.includes("png")) return "PNG";
    if (backend) return "JPEG";
    return "";
  }

  function maybeUpdateStats() {
    const current = now();
    if (!statsWindowStart) {
      statsWindowStart = current;
      frames = 0;
      return;
    }
    const elapsed = current - statsWindowStart;
    if (elapsed < 1000) return;
    const fps = Math.round((frames * 1000) / elapsed);
    frames = 0;
    statsWindowStart = current;
    const codec = codecLabel();
    const mode = transportLabel();
    if (entry.fps !== fps || entry.codec !== codec || entry.modeLabel !== mode) {
      entry.fps = fps;
      entry.codec = codec;
      entry.modeLabel = mode;
      entry.statsVersion = (entry.statsVersion || 0) + 1;
      env.redraw();
    }
  }

  /**
   * @param {DeviceRecord | null} dev
   * @returns {boolean}
   */
  function canLocalCapture(dev) {
    if (!dev || !env.localAdb || typeof env.localAdb.isAvailable !== "function") return false;
    if (!env.localAdb.isAvailable()) return false;
    const serial = dev.serial || (dev.key && dev.key.serial) || "";
    if (!serial) return false;
    if (dev.source === "desktop") {
      const hostId = dev.key && dev.key.hostId;
      const bridgeId = env.localAdb.bridgeId();
      return !hostId || hostId === bridgeId;
    }
    if (dev.source === "server" && env.isLocalServer()) {
      return true;
    }
    return false;
  }

  /**
   * @param {number} seconds
   * @param {number} gen
   * @returns {Promise<void>}
   */
  function sleep(seconds, gen) {
    return new Promise((resolve) => {
      if (!alive(gen)) {
        resolve();
        return;
      }
      const handle = task.delay(Math.max(0.001, seconds), () => {
        if (sleepHandle === handle) sleepHandle = null;
        resolve();
      });
      sleepHandle = handle;
    });
  }

  function releaseSurface() {
    const old = surface;
    surface = null;
    surfaceW = 0;
    surfaceH = 0;
    painted = false;
    if (old) {
      try {
        env.Images.Release(old);
      } catch {
        // already released
      }
    }
    if (entry.surfaceImage === old) {
      entry.surfaceImage = null;
      entry.frameW = 0;
      entry.frameH = 0;
      entry.deviceWidth = 0;
      entry.deviceHeight = 0;
      entry.uiVersion = (entry.uiVersion || 0) + 1;
      env.redraw();
    }
  }

  /**
   * @param {FrameData} frame
   * @returns {Promise<void>}
   */
  async function applyFrame(frame) {
    if (disposed) return;
    const myGen = generation;
    if (!frame || !frame.bytes || frame.bytes.length === 0) return;
    let bytes = frame.bytes;
    let width = frame.width || 0;
    let height = frame.height || 0;
    let mime = frame.mime || "";
    if (!width || !height) {
      const info = detectImageSize(bytes);
      if (info) {
        width = info.width;
        height = info.height;
        if (!mime) mime = info.mime;
        if (info.bytes) bytes = info.bytes;
      }
    }
    if (!width || !height || width > 8192 || height > 8192) {
      const disp = device && device.metadata && device.metadata.display ? device.metadata.display : null;
      if (disp) {
        width = disp.width;
        height = disp.height;
      }
    }
    if (!width || !height || width > 8192 || height > 8192) return;

    const surfaceBefore = surface;
    let created = false;
    if (!surface) {
      const createdSurface = env.Images.CreateSurface(width, height);
      if (!createdSurface) {
        reportError(env.I18n.T("error.surfaceAllocate"), myGen);
        return;
      }
      surface = createdSurface;
      surfaceW = width;
      surfaceH = height;
      created = true;
    }
    const target = surface;
    let ok = false;
    try {
      ok = await env.Images.UpdateEncodedAsync(target, bytes);
    } catch {
      ok = false;
    }
    if (disposed || generation !== myGen) {
      if (created && surface === target) {
        surface = surfaceBefore;
        try {
          env.Images.Release(target);
        } catch {
          // already released
        }
      }
      return;
    }
    if (!ok) {
      reportError(env.I18n.T("error.frameDecode"), myGen);
      return;
    }
    const resized = surfaceW !== width || surfaceH !== height;
    const firstOnSurface = created || entry.surfaceImage !== surface;
    surfaceW = width;
    surfaceH = height;
    painted = true;
    frames += 1;
    if (mime) lastMime = mime;
    if (frame.backend) lastBackend = frame.backend;
    if (firstOnSurface) {
      const oldEntrySurface = entry.surfaceImage;
      entry.surfaceImage = surface;
      if (oldEntrySurface && oldEntrySurface !== surface) {
        try {
          env.Images.Release(oldEntrySurface);
        } catch {
          // already released
        }
      }
    }
    const nextDeviceWidth = frame.deviceWidth > 0 ? frame.deviceWidth : width;
    const nextDeviceHeight = frame.deviceHeight > 0 ? frame.deviceHeight : height;
    if (
      firstOnSurface ||
      resized ||
      entry.frameW !== width ||
      entry.frameH !== height ||
      entry.deviceWidth !== nextDeviceWidth ||
      entry.deviceHeight !== nextDeviceHeight
    ) {
      entry.frameW = width;
      entry.frameH = height;
      entry.deviceWidth = nextDeviceWidth;
      entry.deviceHeight = nextDeviceHeight;
      entry.uiVersion = (entry.uiVersion || 0) + 1;
      env.redraw();
    }
    if (entry.error) {
      entry.error = null;
      entry.uiVersion = (entry.uiVersion || 0) + 1;
      env.redraw();
    }
    maybeUpdateStats();
  }

  async function drainFrames() {
    if (decoding) return;
    decoding = true;
    try {
      while (!disposed && running && pendingFrame) {
        const next = pendingFrame;
        pendingFrame = null;
        await applyFrame(next);
      }
    } finally {
      decoding = false;
      if (!disposed && running && pendingFrame) {
        void drainFrames();
      }
    }
  }

  /**
   * @param {FrameData} frame
   */
  function enqueueFrame(frame) {
    if (disposed || !running || !frame) return;
    pendingFrame = frame;
    if (!decoding) {
      void drainFrames();
    }
  }

  /**
   * @param {any} stream
   */
  function updateStreamMeta(stream) {
    if (!stream || typeof stream !== "object") return;
    if (typeof stream.backend === "string" && stream.backend) {
      lastBackend = stream.backend;
    }
    if (typeof stream.lastError === "string" && stream.lastError) {
      reportError(stream.lastError);
    }
  }

  function closeWs() {
    const conns = wsConns;
    wsConns = [];
    for (const conn of conns) {
      try {
        conn.Disconnect();
      } catch {
        // already disconnected
      }
    }
    wsInit = null;
    if (wsHandle) {
      const handle = wsHandle;
      wsHandle = null;
      wsOpen = false;
      try {
        handle.Close();
      } catch {
        // already closed
      }
    } else {
      wsOpen = false;
    }
  }

  /**
   * @param {WsMessage} msg
   * @param {number} gen
   */
  function handleWsMessage(msg, gen) {
    if (!alive(gen) || !msg) return;
    if (msg.binary && msg.bytes && msg.bytes.length > 0) {
      const info = detectImageSize(msg.bytes);
      const meta = wsInit;
      seq += 1;
      enqueueFrame({
        bytes: info && info.bytes ? info.bytes : msg.bytes,
        width: (meta && meta.width) || (info && info.width) || 0,
        height: (meta && meta.height) || (info && info.height) || 0,
        mime: (meta && meta.mime) || (info && info.mime) || "",
        seq,
        deviceWidth: (meta && meta.deviceWidth) || 0,
        deviceHeight: (meta && meta.deviceHeight) || 0,
        rotation: (meta && meta.rotation) || 0,
        backend: (meta && meta.backend) || "ws",
        capturedAt: now(),
      });
      return;
    }
    if (typeof msg.text !== "string" || msg.text.length === 0) return;
    /** @type {any} */
    let data = null;
    try {
      data = JSON.parse(msg.text);
    } catch {
      return;
    }
    if (!data || typeof data !== "object") return;
    const type = String(data.type || data.kind || "");
    if (type === "init") {
      wsInit = {
        ...(typeof data.mime === "string" ? { mime: data.mime } : {}),
        ...(typeof data.width === "number" ? { width: data.width } : {}),
        ...(typeof data.height === "number" ? { height: data.height } : {}),
        ...(typeof data.deviceWidth === "number" ? { deviceWidth: data.deviceWidth } : {}),
        ...(typeof data.deviceHeight === "number" ? { deviceHeight: data.deviceHeight } : {}),
        ...(typeof data.rotation === "number" ? { rotation: data.rotation } : {}),
        ...(typeof data.backend === "string" ? { backend: data.backend } : {}),
      };
      if (typeof data.backend === "string" && data.backend) {
        lastBackend = data.backend;
      }
      return;
    }
    if (data.stream && typeof data.stream === "object") {
      updateStreamMeta(data.stream);
    }
    if (type === "error" || (data.error && !data.frame && typeof data.dataBase64 !== "string")) {
      const message =
        typeof data.message === "string"
          ? data.message
          : typeof data.error === "string"
            ? data.error
            : env.I18n.T("error.streamError");
      reportError(message, gen);
      return;
    }
    if (data.frame && typeof data.frame === "object") {
      const parsed = frameToBytes(data.frame);
      if (parsed) enqueueFrame(parsed);
      return;
    }
    if (typeof data.dataBase64 === "string") {
      const parsed = frameToBytes(data);
      if (parsed) enqueueFrame(parsed);
    }
  }

  /**
   * @param {string} url
   * @param {number} gen
   * @returns {Promise<boolean>}
   */
  function connectWs(url, gen) {
    return new Promise((resolve) => {
      let settled = false;
      let opened = false;
      /** @type {TaskHandle | null} */
      let timeoutHandle = null;
      let handle = null;
      /** @param {boolean} ok */
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      const clearTimer = () => {
        if (timeoutHandle) {
          try {
            task.cancel(timeoutHandle);
          } catch {
            // already fired
          }
          timeoutHandle = null;
        }
      };
      try {
        handle = env.WebSocket.Connect(url);
      } catch {
        finish(false);
        return;
      }
      wsHandle = handle;
      wsConns.push(
        handle.Opened.Connect(() => {
          clearTimer();
          if (!alive(gen)) {
            closeWs();
            finish(false);
            return;
          }
          opened = true;
          wsOpen = true;
          transport = "ws";
          reportMode();
          finish(true);
        }),
      );
      wsConns.push(
        handle.Message.Connect((/** @type {WsMessage} */ msg) => {
          handleWsMessage(msg, gen);
        }),
      );
      const onDown = () => {
        const wasCurrent = wsHandle === handle;
        const conns = wsConns;
        wsConns = [];
        for (const conn of conns) {
          try {
            conn.Disconnect();
          } catch {
            // already disconnected
          }
        }
        if (wasCurrent) {
          wsHandle = null;
          wsOpen = false;
          wsInit = null;
        }
        clearTimer();
        if (!opened) {
          finish(false);
          return;
        }
        if (wasCurrent && alive(gen) && transport === "ws") {
          transport = "rpc";
          reportMode();
          void runRpcLoop(gen);
        }
      };
      wsConns.push(handle.Error.Connect(() => onDown()));
      wsConns.push(handle.Closed.Connect(() => onDown()));
      timeoutHandle = task.delay(3, () => {
        timeoutHandle = null;
        if (!opened) {
          try {
            handle.Close();
          } catch {
            // already closed
          }
          if (wsHandle === handle) {
            wsHandle = null;
            wsOpen = false;
          }
          const conns = wsConns;
          wsConns = [];
          for (const conn of conns) {
            try {
              conn.Disconnect();
            } catch {
              // already disconnected
            }
          }
          finish(false);
        }
      });
    });
  }

  /**
   * @param {number} gen
   */
  function startHeartbeat(gen) {
    if (heartbeatHandle) return;
    heartbeatHandle = task.spawn(async () => {
      while (alive(gen)) {
        await task.wait(10);
        if (!alive(gen)) return;
        if (!viewerOpened) continue;
        try {
          await env.rpc("viewerHeartbeat", { sessionID, viewerId });
        } catch {
          // heartbeat failures do not stop the stream
        }
      }
    });
  }

  /**
   * @param {number} gen
   * @returns {Promise<void>}
   */
  async function runRpcLoop(gen) {
    let backoff = 250;
    while (alive(gen) && transport === "rpc") {
      const startedAt = now();
      try {
        const res = await env.rpc(
          "getFrame",
          { sessionID, viewerId, cursor, waitMs: 5000 },
          { timeout: 12 },
        );
        if (!alive(gen)) return;
        backoff = 250;
        const parsed = parseFramePoll(res);
        if (parsed.stream) updateStreamMeta(parsed.stream);
        if (typeof parsed.cursor === "number") cursor = parsed.cursor;
        if (parsed.frame) {
          const f = frameToBytes(parsed.frame);
          if (f) {
            if (typeof parsed.frame.seq === "number") cursor = Math.max(cursor, parsed.frame.seq);
            enqueueFrame(f);
          }
        }
        // Yield briefly when the server answered at once, so a burst of ready
        // frames never becomes a tight request loop.
        if (now() - startedAt < 30) {
          await sleep(0.03, gen);
        }
      } catch (err) {
        if (!alive(gen)) return;
        reportError(errorMessage(err), gen);
        await sleep(backoff / 1000, gen);
        backoff = Math.min(4000, backoff * 2);
      }
    }
  }

  /**
   * @param {number} gen
   * @param {boolean} tryWs
   * @returns {Promise<void>}
   */
  async function runRemoteLoop(gen, tryWs) {
    if (tryWs && env.WebSocket && typeof env.WebSocket.Connect === "function") {
      try {
        const res = await env.rpc("viewerOpen", {
          sessionID,
          viewerId,
          preferLocalWs: true,
        });
        if (!alive(gen)) return;
        viewerOpened = true;
        const url = extractWsUrl(res, env);
        if (url) {
          const ok = await connectWs(url, gen);
          if (!alive(gen)) return;
          if (ok) {
            startHeartbeat(gen);
            return;
          }
        }
      } catch {
        // Fall through to the RPC long-poll transport.
      }
    }
    if (!alive(gen)) return;
    transport = "rpc";
    reportMode();
    startHeartbeat(gen);
    await runRpcLoop(gen);
  }

  /**
   * @param {number} gen
   */
  function startLocalLoop(gen) {
    const dev = device;
    const serial = dev ? dev.serial || (dev.key && dev.key.serial) || "" : "";
    if (!serial) {
      reportError(env.I18n.T("error.noDeviceSerial"), gen);
      return;
    }
    const handle = task.spawn(async () => {
      let failures = 0;
      while (alive(gen)) {
        const startedAt = now();
        try {
          const capture = env.localAdb.startCapture(serial, 12);
          localCapture = capture;
          const png = await capture.promise;
          if (localCapture === capture) localCapture = null;
          if (!alive(gen)) return;
          failures = 0;
          seq += 1;
          enqueueFrame({
            bytes: png.bytes,
            width: png.width,
            height: png.height,
            mime: "image/png",
            seq,
            deviceWidth: 0,
            deviceHeight: 0,
            rotation: 0,
            backend: "screencap-png",
            capturedAt: now(),
          });
        } catch (err) {
          localCapture = null;
          if (!alive(gen)) return;
          if (errorCode(err) === "ADB_NOT_FOUND") {
            transport = "rpc";
            reportMode();
            startHeartbeat(gen);
            void runRpcLoop(gen);
            return;
          }
          failures += 1;
          reportError(errorMessage(err), gen);
          await sleep(Math.min(2, 0.25 * failures), gen);
          continue;
        }
        const fps = Math.max(1, Math.min(30, Number(settings && settings.fps) || 15));
        const targetMs = 1000 / fps;
        const elapsed = now() - startedAt;
        if (elapsed < targetMs) {
          await sleep((targetMs - elapsed) / 1000, gen);
        }
      }
    });
    loopHandle = handle;
  }

  /**
   * @param {number} gen
   * @returns {Promise<void>}
   */
  async function beginTransport(gen) {
    if (!alive(gen)) return;
    const dev = device;
    if (!dev) return;
    if (
      env.localAdb &&
      typeof env.localAdb.refreshTools === "function" &&
      !env.localAdb.isAvailable() &&
      env.localAdb.toolsVersion() === 0
    ) {
      try {
        await env.localAdb.refreshTools();
      } catch {
        // keep going with the server transport
      }
      if (!alive(gen)) return;
    }
    if (canLocalCapture(dev)) {
      transport = "local";
      reportMode();
      startLocalLoop(gen);
      return;
    }
    transport = "rpc";
    reportMode();
    if (env.isLocalServer()) {
      await runRemoteLoop(gen, true);
    } else {
      try {
        await env.rpc("viewerOpen", { sessionID, viewerId, preferLocalWs: false });
        if (!alive(gen)) return;
        viewerOpened = true;
      } catch {
        // The RPC long-poll still carries the viewer id.
      }
      startHeartbeat(gen);
      await runRpcLoop(gen);
    }
  }

  function start() {
    if (disposed || running || !desiredRun || !device) return;
    running = true;
    const gen = ++generation;
    statsWindowStart = 0;
    frames = 0;
    void beginTransport(gen);
  }

  function pause() {
    generation += 1;
    const wasActive = running;
    running = false;
    if (loopHandle) {
      try {
        task.cancel(loopHandle);
      } catch {
        // already finished
      }
      loopHandle = null;
    }
    if (heartbeatHandle) {
      try {
        task.cancel(heartbeatHandle);
      } catch {
        // already finished
      }
      heartbeatHandle = null;
    }
    if (sleepHandle) {
      try {
        task.cancel(sleepHandle);
      } catch {
        // already fired
      }
      sleepHandle = null;
    }
    if (localCapture) {
      try {
        localCapture.kill();
      } catch {
        // already exited
      }
      localCapture = null;
    }
    closeWs();
    pendingFrame = null;
    if (viewerOpened) {
      viewerOpened = false;
      void env.rpc("viewerClose", { sessionID, viewerId }).catch(() => {});
    }
    transport = "idle";
    if (wasActive || entry.modeLabel || entry.fps) {
      if (entry.fps !== 0) entry.fps = 0;
      if (entry.modeLabel !== "") entry.modeLabel = "";
      entry.statsVersion = (entry.statsVersion || 0) + 1;
      env.redraw();
    }
  }

  function stop() {
    desiredRun = false;
    pause();
    releaseSurface();
    deviceKey = "";
    device = null;
    cursor = 0;
    seq = 0;
    lastMime = "";
    lastBackend = "";
    statsWindowStart = 0;
    frames = 0;
    if (entry.error) {
      entry.error = null;
      entry.uiVersion = (entry.uiVersion || 0) + 1;
      env.redraw();
    }
  }

  /**
   * @param {StreamSyncOptions} opts
   */
  function sync(opts) {
    if (disposed) return;
    const nextDevice = opts && opts.device ? opts.device : null;
    const nextKey = nextDevice ? nextDevice.id : "";
    if (opts && opts.settings) settings = opts.settings;
    const wantRun = !!(opts && opts.run === true && nextDevice);
    if (nextKey !== deviceKey) {
      desiredRun = false;
      pause();
      releaseSurface();
      device = nextDevice;
      deviceKey = nextKey;
      cursor = 0;
      seq = 0;
      lastMime = "";
      lastBackend = "";
      statsWindowStart = 0;
      frames = 0;
      if (entry.error) {
        entry.error = null;
        entry.uiVersion = (entry.uiVersion || 0) + 1;
        env.redraw();
      }
    } else {
      device = nextDevice;
    }
    desiredRun = wantRun;
    if (!desiredRun) {
      if (running) pause();
      return;
    }
    if (!running) start();
  }

  function dispose() {
    if (disposed) return;
    stop();
    disposed = true;
  }

  return {
    sync,
    pause,
    resume: () => {
      if (desiredRun && !running) start();
    },
    stop,
    dispose,
    viewerId: () => viewerId,
    status: () => ({
      running,
      transport,
      surface,
      surfaceW,
      surfaceH,
      painted,
      cursor,
      seq,
    }),
  };
}

module.exports = {
  createStreamController,
  extractWsUrl,
  frameToBytes,
  parseFramePoll,
};
