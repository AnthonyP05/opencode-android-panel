// Per-session live frame transport: Desktop-local capture, loopback WebSocket with
// RPC fallback, or authenticated RPC long-poll. Updates one Images surface in place.

"use strict";

/**
 * @typedef {import("./shared/types.js").DeviceRecord} DeviceRecord
 * @typedef {import("./local-adb").LocalStreamHandle} LocalStreamHandle
 * @typedef {import("./local-adb").LocalStreamFrame} LocalStreamFrame
 * @typedef {import("./local-adb").LocalStreamBackend} LocalStreamBackend
 */

const { base64ToBytesAsync, detectImageSize } = require("./shared/encoding");
const { errorCode, errorMessage } = require("./rpc");

/**
 * @typedef {{
 *   run: boolean,
 *   device: DeviceRecord | null,
 *   settings: Record<string, any>,
 * }} StreamSyncOptions
 * @typedef {{
 *   kind?: "encoded" | "rgba",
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
 * @typedef {{ frame: FrameData, gen: number }} QueuedFrame
 * @typedef {{ raw: any, gen: number }} QueuedRawFrame
 * @typedef {{ gen: number, abort: () => void }} WsConnection
 * @typedef {{ handle: TaskHandle | null, wake: () => void }} Sleeper
 * @typedef {{
 *   mime?: string,
 *   width?: number,
 *   height?: number,
 *   deviceWidth?: number,
 *   deviceHeight?: number,
 *   rotation?: number,
 *   backend?: string,
 * }} WsInit
 */

/** Undecodable frames in a row before the panel shows a decode error. */
const DECODE_FAILURES_BEFORE_ERROR = 3;
/** A frame decode the host has not finished after this long is abandoned. */
const DECODE_TIMEOUT_SECONDS = 5;
/** With no frame after this long, the panel explains the blank screen. */
const FRAME_CHECK_SECONDS = 5;
/** Local capture failures in a row before the capture error is shown. */
const CAPTURE_FAILURES_BEFORE_ERROR = 2;
/** An empty poll answered faster than this counts as a spin, not a long-poll. */
const IDLE_POLL_MS = 250;
const IDLE_BACKOFF_MIN_SECONDS = 0.05;
const IDLE_BACKOFF_MAX_SECONDS = 2;
/** How often a host-only stream checks whether this window can capture after all. */
const HOST_ONLY_RECHECK_SECONDS = 3;
/** Largest frame side accepted. */
const MAX_FRAME_SIDE = 8192;
/** The frame rate shown is measured over this long, so a stalled stream shows 0 within it. */
const STATS_TICK_SECONDS = 1;
/** The server idle-detaches a lease nobody touched for minutes; a viewer heartbeat touches it. */
const VIEWER_HEARTBEAT_SECONDS = 10;
/** A stream that fell back from the loopback WebSocket to RPC tries the socket again this often. */
const WS_RETRY_SECONDS = 10;

/**
 * @param {unknown} value
 * @returns {number}
 */
function finiteOr0(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * @param {number} width
 * @param {number} height
 * @returns {boolean}
 */
function validSize(width, height) {
  return width > 0 && height > 0 && width <= MAX_FRAME_SIDE && height <= MAX_FRAME_SIDE;
}

/**
 * @param {any} frame
 * @returns {string}
 */
function frameBase64(frame) {
  if (typeof frame.dataBase64 === "string") return frame.dataBase64;
  if (typeof frame.data === "string") return frame.data;
  if (typeof frame.base64 === "string") return frame.base64;
  return "";
}

/**
 * Decodes a server frame's base64 payload without blocking the UI thread.
 * @param {any} frame
 * @returns {Promise<FrameData | null>}
 */
async function frameToBytes(frame) {
  if (!frame || typeof frame !== "object") return null;
  const b64 = frameBase64(frame);
  if (!b64) return null;
  const bytes = await base64ToBytesAsync(b64);
  if (bytes.length === 0) return null;
  return {
    bytes,
    width: finiteOr0(frame.width),
    height: finiteOr0(frame.height),
    mime: typeof frame.mime === "string" ? frame.mime : "",
    seq: finiteOr0(frame.seq),
    deviceWidth: finiteOr0(frame.deviceWidth),
    deviceHeight: finiteOr0(frame.deviceHeight),
    rotation: finiteOr0(frame.rotation),
    backend: typeof frame.backend === "string" ? frame.backend : "",
    capturedAt: finiteOr0(frame.capturedAt),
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
 * The transport `viewerOpen` answered with ("local", "ws" or "rpc"), or "".
 * @param {any} res
 * @returns {string}
 */
function viewerMode(res) {
  let current = res;
  for (let i = 0; i < 4; i += 1) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return "";
    if (typeof current.mode === "string") return current.mode;
    if (current.result && typeof current.result === "object") current = current.result;
    else if (current.data && typeof current.data === "object") current = current.data;
    else return "";
  }
  return "";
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
 * Resolves true once `promise` settles (either way), or false after `seconds`.
 * @param {Promise<unknown>} promise
 * @param {number} seconds
 * @returns {Promise<boolean>}
 */
function settleWithin(promise, seconds) {
  return new Promise((resolve) => {
    let done = false;
    /** @type {TaskHandle | null} */
    let timer = null;
    /** @param {boolean} settled */
    const finish = (settled) => {
      if (done) return;
      done = true;
      if (timer) {
        try {
          task.cancel(timer);
        } catch {
          // already fired
        }
        timer = null;
      }
      resolve(settled);
    };
    timer = task.delay(seconds, () => {
      timer = null;
      finish(false);
    });
    promise.then(
      () => finish(true),
      () => finish(true),
    );
  });
}

/**
 * @param {any} env
 * @param {any} entry
 */
function createStreamController(env, entry) {
  const sessionID = String(entry.sessionId || "");
  /**
   * Each run opens the viewer as `${viewerBase}-${generation}`, so a late close for an
   * old run can never end the viewer (or WebSocket ticket) of the next one.
   */
  const viewerBase = String(env.System.RandomId());
  let viewerId = viewerBase;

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
  /** Only the device's host computer can stream it, and this window cannot capture it. */
  let hostOnly = false;

  /** @type {ImageId | null} */
  let surface = null;
  let surfaceW = 0;
  let surfaceH = 0;
  let painted = false;
  /** Frames painted during the current run. */
  let runFrames = 0;
  let decodeFailures = 0;

  /** @type {QueuedFrame | null} */
  let pendingFrame = null;
  /** Identifies the live drain loop; bumping it retires that loop and its in-flight decode. */
  let drainToken = 0;
  /** Token of the drain loop that is running, or 0 when none is. */
  let activeDrain = 0;
  /** Newest base64 frame waiting to be decoded; older ones are dropped. @type {QueuedRawFrame | null} */
  let rawPending = null;
  let rawPumping = false;

  let cursor = 0;
  let seq = 0;

  /** @type {TaskHandle | null} */
  let loopHandle = null;
  /** @type {TaskHandle | null} */
  let heartbeatHandle = null;
  /** @type {TaskHandle | null} */
  let frameCheckHandle = null;
  /** @type {TaskHandle | null} */
  let statsHandle = null;
  /**
   * Heartbeat the viewer even though none was opened: a Desktop-hosted device streamed
   * here never opens one, and its lease would idle out on the server.
   */
  let heartbeatAlways = false;
  /** When the loopback WebSocket was last tried. */
  let lastWsTryAt = 0;
  /** Every pending sleep; pause() wakes them all. @type {Set<Sleeper>} */
  const sleepers = new Set();
  /** @type {import("./local-adb").CaptureHandle | null} */
  let localCapture = null;
  /** The running local stream (`localAdb.startStream`). @type {LocalStreamHandle | null} */
  let localStream = null;
  /** The settings the local stream started with, to restart it when they change. */
  let localStreamKey = "";
  /** Local capture errors since the last frame. */
  let localErrors = 0;
  /** @type {WsConnection | null} */
  let wsCurrent = null;
  /** @type {WsInit | null} */
  let wsInit = null;
  /** The viewer id the server has open for this controller, or "". */
  let openViewerId = "";
  /** Generation whose RPC loop is running, or 0. */
  let rpcLoopGen = 0;

  let frames = 0;
  let statsWindowStart = 0;
  let lastMime = "";
  let lastBackend = "";

  /** Error text this controller put on `entry.error`, or "". */
  let ownedError = "";
  /** The server's current stream error, as last reported by it. */
  let serverError = "";
  /** The blank-screen hint last shown. */
  let hintError = "";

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

  /**
   * Translates `key`, or returns the English `fallback` when the catalog lacks it.
   * @param {string} key
   * @param {string} fallback
   * @returns {string}
   */
  function text(key, fallback) {
    const I18n = env.I18n;
    try {
      if (I18n && (typeof I18n.Has !== "function" || I18n.Has(key))) {
        const value = I18n.T(key);
        if (typeof value === "string" && value && value !== key) return value;
      }
    } catch {
      // fall back to English
    }
    return fallback;
  }

  function bumpUi() {
    entry.uiVersion = (entry.uiVersion || 0) + 1;
    env.redraw();
  }

  /** @param {TaskHandle | null} handle */
  function cancelHandle(handle) {
    if (!handle) return;
    try {
      task.cancel(handle);
    } catch {
      // already finished
    }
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
   * Shows a stream error. With `gen`, only while that run is still current.
   * @param {string} message
   * @param {number} [gen]
   */
  function reportError(message, gen) {
    if (typeof gen === "number" && !alive(gen)) return;
    const msg = String(message || "").trim();
    if (!msg) return;
    ownedError = msg;
    if (entry.error === msg) return;
    entry.error = msg;
    bumpUi();
  }

  /** Clears the error this controller showed; errors set by others stay. */
  function clearError() {
    const mine = ownedError;
    ownedError = "";
    hintError = "";
    if (mine && entry.error === mine) {
      entry.error = null;
      bumpUi();
    }
  }

  /**
   * What the frames really are: "H264" (a local `screenrecord`), "RGBA" (raw local
   * pixels), "PNG", or "MJPEG" (JPEG frames from the server), or "" before the first.
   * @returns {string}
   */
  function codecLabel() {
    const mime = String(lastMime || "").toLowerCase();
    const backend = String(lastBackend || "").toLowerCase();
    if (transport === "local") {
      if (backend === "screenrecord") return "H264";
      if (backend === "screencap-rgba") return "RGBA";
      if (mime.includes("jpeg") || mime.includes("jpg")) return "MJPEG";
      return backend || mime ? "PNG" : "";
    }
    if (transport === "ws" || transport === "rpc") {
      if (mime.includes("png")) return "PNG";
      if (mime.includes("jpeg") || mime.includes("jpg")) return "MJPEG";
      if (backend.includes("png")) return "PNG";
      if (backend) return "MJPEG";
    }
    return "";
  }

  /**
   * @param {number} fps
   */
  function publishStats(fps) {
    const codec = codecLabel();
    const mode = transportLabel();
    if (entry.fps === fps && entry.codec === codec && entry.modeLabel === mode) return;
    entry.fps = fps;
    entry.codec = codec;
    entry.modeLabel = mode;
    entry.statsVersion = (entry.statsVersion || 0) + 1;
    env.redraw();
  }

  /** Publishes the frame rate of the last second; a second without frames shows 0. */
  function tickStats() {
    const current = now();
    const elapsed = statsWindowStart > 0 ? current - statsWindowStart : 0;
    const fps = elapsed > 0 ? Math.round((frames * 1000) / elapsed) : 0;
    frames = 0;
    statsWindowStart = current;
    publishStats(fps);
  }

  /**
   * Measures the frame rate once a second for as long as the run lasts.
   * @param {number} gen
   */
  function startStatsTicker(gen) {
    cancelHandle(statsHandle);
    statsHandle = null;
    if (!alive(gen)) return;
    statsWindowStart = now();
    frames = 0;
    statsHandle = task.spawn(async () => {
      while (alive(gen)) {
        await sleep(STATS_TICK_SECONDS, gen);
        if (!alive(gen)) return;
        tickStats();
      }
    });
  }

  /**
   * @param {DeviceRecord | null} dev
   * @returns {string}
   */
  function serialOf(dev) {
    return dev ? String(dev.serial || (dev.key && dev.key.serial) || "") : "";
  }

  /** @returns {boolean} */
  function wsAvailable() {
    return !!(env.WebSocket && typeof env.WebSocket.Connect === "function");
  }

  /**
   * Whether the device's frames should come over the server's loopback WebSocket: a
   * server-side device on a server that runs on this machine. Its stream is the
   * server's own capture, which the agent's screenshots share.
   * @param {DeviceRecord | null} dev
   * @returns {boolean}
   */
  function prefersServerWs(dev) {
    return !!dev && dev.source === "server" && !!env.isLocalServer() && wsAvailable();
  }

  /**
   * @param {DeviceRecord | null} dev
   * @returns {boolean}
   */
  function canLocalCapture(dev) {
    if (!dev || !env.localAdb || typeof env.localAdb.isAvailable !== "function") return false;
    if (!env.localAdb.isAvailable()) return false;
    const serial = serialOf(dev);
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
   * Sleeps up to `seconds`. pause() wakes every sleeper at once, so no loop lingers
   * on a timer after its run ended.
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
      /** @type {Sleeper} */
      const sleeper = { handle: null, wake: () => {} };
      const done = () => {
        if (!sleepers.delete(sleeper)) return;
        resolve();
      };
      sleeper.wake = () => {
        cancelHandle(sleeper.handle);
        sleeper.handle = null;
        done();
      };
      sleepers.add(sleeper);
      sleeper.handle = task.delay(Math.max(0.001, seconds), done);
    });
  }

  function wakeSleepers() {
    for (const sleeper of Array.from(sleepers)) sleeper.wake();
  }

  /** @param {ImageId | null | undefined} image */
  function releaseImage(image) {
    if (!image) return;
    try {
      env.Images.Release(image);
    } catch {
      // already released
    }
  }

  function releaseSurface() {
    const old = surface;
    surface = null;
    surfaceW = 0;
    surfaceH = 0;
    painted = false;
    releaseImage(old);
    if (entry.surfaceImage === old) {
      if (old || entry.frameW || entry.frameH || entry.deviceWidth || entry.deviceHeight) {
        entry.surfaceImage = null;
        entry.frameW = 0;
        entry.frameH = 0;
        entry.deviceWidth = 0;
        entry.deviceHeight = 0;
        entry.frameRotation = 0;
        bumpUi();
      }
    }
  }

  /**
   * One frame could not be shown. A single bad frame is normal while a stream changes
   * size or backend; three in a row are worth telling the user about.
   * @param {number} gen
   */
  function noteDecodeFailure(gen) {
    if (!alive(gen)) return;
    decodeFailures += 1;
    if (decodeFailures >= DECODE_FAILURES_BEFORE_ERROR) {
      reportError(text("error.frameDecode", "Could not decode the frame."), gen);
    }
  }

  /**
   * Paints one frame into the one surface this controller keeps. Encoded frames
   * (JPEG, PNG) decode into it in place whatever their size, so a rotation or a fold
   * never allocates a second surface and the plugin stays far inside the host's image
   * budget. Raw RGBA pixels need a surface of their size: one of another size gets a
   * new surface, which replaces the old one only once it holds the frame, so a bad
   * frame never blanks the screen.
   * @param {QueuedFrame} item
   * @param {number} token
   * @returns {Promise<void>}
   */
  async function applyFrame(item, token) {
    const gen = item.gen;
    const frame = item.frame;
    const current = () => alive(gen) && token === drainToken;
    if (!current() || !frame.bytes || frame.bytes.length === 0) return;
    const rgba = frame.kind === "rgba";
    let bytes = frame.bytes;
    let width = frame.width;
    let height = frame.height;
    let mime = frame.mime;
    if (rgba) {
      if (!validSize(width, height) || bytes.length < width * height * 4) {
        noteDecodeFailure(gen);
        return;
      }
    } else {
      if (!validSize(width, height)) {
        const info = detectImageSize(bytes);
        if (info) {
          width = info.width;
          height = info.height;
          if (!mime) mime = info.mime;
          if (info.bytes) bytes = info.bytes;
        }
      }
      if (!validSize(width, height)) {
        const disp = device && device.metadata && device.metadata.display ? device.metadata.display : null;
        if (disp) {
          width = disp.width;
          height = disp.height;
        }
      }
      if (!validSize(width, height)) {
        noteDecodeFailure(gen);
        return;
      }
    }

    const previous = surface;
    const needNew = !surface || (rgba && (surfaceW !== width || surfaceH !== height));
    /** @type {ImageId | null} */
    let target = surface;
    if (needNew) {
      try {
        target = env.Images.CreateSurface(width, height) || null;
      } catch {
        target = null;
      }
    }
    if (!target) {
      reportError(text("error.surfaceAllocate", "Could not allocate a screen surface."), gen);
      return;
    }
    let ok = false;
    try {
      if (rgba) ok = env.Images.UpdateRgba(target, bytes, width, height) === true;
      else ok = (await env.Images.UpdateEncodedAsync(target, bytes)) === true;
    } catch {
      ok = false;
    }
    if (!current()) {
      // Paused, or this decode outlived its timeout: drop it and keep what is shown.
      if (needNew) releaseImage(target);
      return;
    }
    if (!ok) {
      if (needNew) releaseImage(target);
      noteDecodeFailure(gen);
      return;
    }

    decodeFailures = 0;
    localErrors = 0;
    surface = target;
    surfaceW = width;
    surfaceH = height;
    painted = true;
    runFrames += 1;
    frames += 1;
    lastMime = rgba ? "" : mime || lastMime;
    if (frame.backend) lastBackend = frame.backend;
    const shown = entry.surfaceImage;
    let changed = false;
    if (shown !== surface) {
      entry.surfaceImage = surface;
      changed = true;
    }
    if (needNew && previous && previous !== surface) releaseImage(previous);
    if (shown && shown !== surface && shown !== previous) releaseImage(shown);
    // The device's own size and rotation as this frame shows them, so input mapping
    // follows a rotation or a fold with the very first frame after it.
    const nextDeviceWidth = frame.deviceWidth > 0 ? frame.deviceWidth : width;
    const nextDeviceHeight = frame.deviceHeight > 0 ? frame.deviceHeight : height;
    const nextRotation = finiteOr0(frame.rotation);
    if (
      changed ||
      entry.frameW !== width ||
      entry.frameH !== height ||
      entry.deviceWidth !== nextDeviceWidth ||
      entry.deviceHeight !== nextDeviceHeight ||
      entry.frameRotation !== nextRotation
    ) {
      entry.frameW = width;
      entry.frameH = height;
      entry.deviceWidth = nextDeviceWidth;
      entry.deviceHeight = nextDeviceHeight;
      entry.frameRotation = nextRotation;
      bumpUi();
    }
    if (runFrames === 1) cancelFrameCheck();
    // A painted frame proves the stream works. The server's own error follows the
    // server's state instead, which clears it once the device is usable again.
    if (ownedError && ownedError !== serverError) clearError();
    if (entry.codec !== codecLabel() || entry.modeLabel !== transportLabel()) publishStats(entry.fps || 0);
  }

  /** Retires the running drain loop; a decode it is waiting on can no longer apply. */
  function invalidateDrain() {
    drainToken += 1;
    activeDrain = 0;
  }

  async function drainFrames() {
    if (activeDrain !== 0) return;
    const token = ++drainToken;
    activeDrain = token;
    try {
      while (token === drainToken && !disposed && running && pendingFrame) {
        const next = pendingFrame;
        pendingFrame = null;
        const settled = await settleWithin(applyFrame(next, token), DECODE_TIMEOUT_SECONDS);
        if (!settled && token === drainToken) {
          // The host never finished this decode. Retire it so newer frames flow again.
          noteDecodeFailure(next.gen);
          invalidateDrain();
        }
      }
    } finally {
      if (activeDrain === token) activeDrain = 0;
    }
    if (activeDrain === 0 && !disposed && running && pendingFrame) kickDrain();
  }

  function kickDrain() {
    if (activeDrain === 0) void drainFrames().catch(() => {});
  }

  /**
   * Queues a decoded frame. Only the newest waiting frame is kept.
   * @param {FrameData} frame
   * @param {number} gen
   */
  function enqueueFrame(frame, gen) {
    if (!alive(gen) || !frame) return;
    pendingFrame = { frame, gen };
    kickDrain();
  }

  /**
   * Queues a base64 frame for decoding. Only the newest waiting frame is kept, so a
   * slow decode never builds a backlog.
   * @param {any} raw
   * @param {number} gen
   */
  function enqueueRawFrame(raw, gen) {
    if (!alive(gen) || !raw) return;
    rawPending = { raw, gen };
    if (!rawPumping) void pumpRawFrames().catch(() => {});
  }

  async function pumpRawFrames() {
    if (rawPumping) return;
    rawPumping = true;
    try {
      while (rawPending) {
        const next = rawPending;
        rawPending = null;
        if (!alive(next.gen)) continue;
        /** @type {FrameData | null} */
        let parsed = null;
        try {
          parsed = await frameToBytes(next.raw);
        } catch {
          parsed = null;
        }
        if (!alive(next.gen)) continue;
        if (parsed) enqueueFrame(parsed, next.gen);
        else noteDecodeFailure(next.gen);
      }
    } finally {
      rawPumping = false;
    }
  }

  /**
   * Applies the server's stream state: the backend label, and its error for as long as
   * the server reports it.
   * @param {any} stream
   * @param {number} gen
   */
  function updateStreamMeta(stream, gen) {
    if (!stream || typeof stream !== "object" || !alive(gen)) return;
    if (typeof stream.backend === "string" && stream.backend) {
      lastBackend = stream.backend;
    }
    // `lastError` can outlive a recovered capture; it counts while captures keep failing
    // or while the server flags it (screen off or locked), and always on older servers.
    const failing =
      typeof stream.consecutiveFailures !== "number" ||
      stream.consecutiveFailures > 0 ||
      (typeof stream.lastErrorCode === "string" && stream.lastErrorCode !== "");
    const message = typeof stream.lastError === "string" ? stream.lastError.trim() : "";
    if (message && failing) {
      serverError = message;
      reportError(message, gen);
    } else if (serverError) {
      const stale = serverError;
      serverError = "";
      if (ownedError === stale) clearError();
    }
  }

  function cancelFrameCheck() {
    cancelHandle(frameCheckHandle);
    frameCheckHandle = null;
  }

  /**
   * Why the stream shows nothing: screen off, locked, or no frames at all.
   * @returns {string}
   */
  function blankScreenHint() {
    /** @type {any} */
    const meta = device && device.metadata ? device.metadata : null;
    if (meta && meta.screenOn === false) {
      return text("error.screenOff", "The device screen is off. Wake it to see the live stream.");
    }
    if (meta && meta.screenLocked === true) {
      return text("error.screenLocked", "The device is locked. Unlock it to see the live stream.");
    }
    if (!painted) {
      return text("error.noFrames", "The device sent no frames. It may be asleep, locked, or showing secure content.");
    }
    return "";
  }

  /**
   * Checks every 5 s until the run paints its first frame, and explains the silence
   * unless a more specific error is already shown.
   * @param {number} gen
   */
  function scheduleFrameCheck(gen) {
    cancelFrameCheck();
    if (!alive(gen)) return;
    frameCheckHandle = task.delay(FRAME_CHECK_SECONDS, () => {
      frameCheckHandle = null;
      if (!alive(gen) || runFrames > 0 || hostOnly) return;
      if (!ownedError || ownedError === hintError) {
        const hint = blankScreenHint();
        if (hint) {
          reportError(hint, gen);
          hintError = hint;
        } else if (hintError) {
          clearError();
        }
      }
      scheduleFrameCheck(gen);
    });
  }

  function closeWs() {
    const conn = wsCurrent;
    wsCurrent = null;
    wsInit = null;
    if (conn) conn.abort();
  }

  /**
   * @param {WsMessage} msg
   * @param {number} gen
   */
  function handleWsMessage(msg, gen) {
    if (!alive(gen) || !msg) return;
    if (msg.binary) {
      const bytes = msg.bytes;
      if (!bytes || bytes.length === 0) return;
      const meta = wsInit;
      const metaW = meta ? finiteOr0(meta.width) : 0;
      const metaH = meta ? finiteOr0(meta.height) : 0;
      // The server sends a fresh "init" whenever the size changes, so its size is
      // trusted and the frame is not scanned for one.
      const known = validSize(metaW, metaH);
      const info = known ? null : detectImageSize(bytes);
      seq += 1;
      enqueueFrame(
        {
          bytes: info && info.bytes ? info.bytes : bytes,
          width: known ? metaW : info ? info.width : 0,
          height: known ? metaH : info ? info.height : 0,
          mime: (meta && meta.mime) || (info && info.mime) || "",
          seq,
          deviceWidth: meta ? finiteOr0(meta.deviceWidth) : 0,
          deviceHeight: meta ? finiteOr0(meta.deviceHeight) : 0,
          rotation: meta ? finiteOr0(meta.rotation) : 0,
          backend: (meta && meta.backend) || "ws",
          capturedAt: now(),
        },
        gen,
      );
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
      updateStreamMeta(data.stream, gen);
    }
    if (type === "error" || (data.error && !data.frame && typeof data.dataBase64 !== "string")) {
      const message =
        typeof data.message === "string"
          ? data.message
          : typeof data.error === "string"
            ? data.error
            : text("error.streamError", "Stream error.");
      reportError(message, gen);
      return;
    }
    if (data.frame && typeof data.frame === "object") {
      enqueueRawFrame(data.frame, gen);
      return;
    }
    if (typeof data.dataBase64 === "string") {
      enqueueRawFrame(data, gen);
    }
  }

  /**
   * Opens the loopback WebSocket. Each connection keeps its own signal connections, so
   * closing an old one can never cut off a newer one.
   * @param {string} url
   * @param {number} gen
   * @returns {Promise<boolean>} True once the socket opened for this run.
   */
  function connectWs(url, gen) {
    return new Promise((resolve) => {
      let settled = false;
      let opened = false;
      let closed = false;
      /** @type {Connection[]} */
      const conns = [];
      /** @type {TaskHandle | null} */
      let timer = null;
      /** @type {WebSocketHandle | null} */
      let handle = null;
      /** @param {boolean} ok */
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      /** @type {WsConnection} */
      const conn = {
        gen,
        abort: () => {
          if (closed) return;
          closed = true;
          cancelHandle(timer);
          timer = null;
          for (const c of conns.splice(0)) {
            try {
              c.Disconnect();
            } catch {
              // already disconnected
            }
          }
          if (handle) {
            try {
              handle.Close();
            } catch {
              // already closed
            }
          }
          finish(false);
        },
      };
      try {
        handle = env.WebSocket.Connect(url) || null;
      } catch {
        handle = null;
      }
      if (!handle) {
        finish(false);
        return;
      }
      const ws = handle;
      closeWs();
      wsCurrent = conn;
      conns.push(
        ws.Opened.Connect(() => {
          if (closed) return;
          cancelHandle(timer);
          timer = null;
          if (!alive(gen) || wsCurrent !== conn) {
            if (wsCurrent === conn) wsCurrent = null;
            conn.abort();
            return;
          }
          opened = true;
          transport = "ws";
          reportMode();
          finish(true);
        }),
      );
      conns.push(
        ws.Message.Connect((/** @type {WsMessage} */ msg) => {
          if (closed || wsCurrent !== conn) return;
          handleWsMessage(msg, gen);
        }),
      );
      const onDown = () => {
        if (closed) return;
        const wasCurrent = wsCurrent === conn;
        if (wasCurrent) {
          wsCurrent = null;
          wsInit = null;
        }
        conn.abort();
        if (opened && wasCurrent && alive(gen) && transport === "ws") {
          // The socket dropped mid-stream: carry on over the RPC long-poll, which
          // tries the socket again after a while.
          transport = "rpc";
          lastWsTryAt = now();
          reportMode();
          void runRpcLoop(gen);
        }
      };
      conns.push(ws.Error.Connect(() => onDown()));
      conns.push(ws.Closed.Connect(() => onDown()));
      timer = task.delay(3, () => {
        timer = null;
        if (opened || closed) return;
        if (wsCurrent === conn) {
          wsCurrent = null;
          wsInit = null;
        }
        conn.abort();
      });
    });
  }

  /**
   * Keeps the server-side viewer and the attachment alive while a run lasts: every
   * 10 s for the viewer this controller opened, and, with `heartbeatAlways`, for a
   * Desktop-hosted device captured here, which opens no viewer but whose lease the
   * server would otherwise detach as idle.
   * @param {number} gen
   */
  function startHeartbeat(gen) {
    if (heartbeatHandle || !alive(gen)) return;
    heartbeatHandle = task.spawn(async () => {
      while (alive(gen)) {
        await sleep(VIEWER_HEARTBEAT_SECONDS, gen);
        if (!alive(gen)) return;
        const id = openViewerId || (heartbeatAlways ? viewerId : "");
        if (!id) continue;
        try {
          await env.rpc("viewerHeartbeat", { sessionID, viewerId: id });
        } catch {
          // heartbeat failures do not stop the stream
        }
      }
    });
  }

  /** Closes the viewer this controller has open on the server, if any. */
  function closeViewer() {
    const id = openViewerId;
    if (!id) return;
    openViewerId = "";
    void env.rpc("viewerClose", { sessionID, viewerId: id }).catch(() => {});
  }

  /**
   * Asks the server for a loopback WebSocket ticket and connects with it. True once
   * the socket is open (and `transport` is "ws").
   * @param {number} gen
   * @returns {Promise<boolean>}
   */
  async function tryServerWs(gen) {
    lastWsTryAt = now();
    const id = viewerId;
    /** @type {any} */
    let opened = null;
    try {
      opened = await env.rpc("viewerOpen", { sessionID, viewerId: id, preferLocalWs: true });
    } catch {
      return false;
    }
    if (!alive(gen)) {
      void env.rpc("viewerClose", { sessionID, viewerId: id }).catch(() => {});
      return false;
    }
    openViewerId = id;
    const url = extractWsUrl(opened, env);
    if (!url) return false;
    return connectWs(url, gen);
  }

  /**
   * Long-polls frames over RPC. One loop per run; an empty answer that comes back at
   * once (no capture running yet, a stale cursor) backs off instead of spinning.
   * @param {number} gen
   * @returns {Promise<void>}
   */
  async function runRpcLoop(gen) {
    if (!alive(gen) || rpcLoopGen === gen) return;
    rpcLoopGen = gen;
    const id = viewerId;
    let backoff = 250;
    let idle = 0;
    try {
      while (alive(gen) && transport === "rpc") {
        if (prefersServerWs(device) && now() - lastWsTryAt >= WS_RETRY_SECONDS * 1000) {
          // The socket failed for a passing reason, most likely: try it again. Once it
          // opens, `transport` is "ws" and this loop ends.
          await tryServerWs(gen);
          continue;
        }
        const startedAt = now();
        let gotFrame = false;
        try {
          const res = await env.rpc(
            "getFrame",
            { sessionID, viewerId: id, cursor, waitMs: 5000 },
            { timeout: 12 },
          );
          if (!alive(gen) || transport !== "rpc") return;
          backoff = 250;
          const parsed = parseFramePoll(res);
          if (parsed.stream) updateStreamMeta(parsed.stream, gen);
          if (typeof parsed.cursor === "number") cursor = parsed.cursor;
          if (parsed.frame) {
            if (typeof parsed.frame.seq === "number") cursor = Math.max(cursor, parsed.frame.seq);
            enqueueRawFrame(parsed.frame, gen);
            gotFrame = true;
          }
        } catch (err) {
          if (!alive(gen)) return;
          reportError(errorMessage(err), gen);
          await sleep(backoff / 1000, gen);
          backoff = Math.min(4000, backoff * 2);
          continue;
        }
        const elapsed = now() - startedAt;
        if (gotFrame) {
          idle = 0;
          // Yield when the server answered at once, so a burst of ready frames never
          // becomes a tight request loop.
          if (elapsed < 30) await sleep(0.03, gen);
        } else if (elapsed < IDLE_POLL_MS) {
          idle = idle > 0 ? Math.min(IDLE_BACKOFF_MAX_SECONDS, idle * 2) : IDLE_BACKOFF_MIN_SECONDS;
          await sleep(idle, gen);
        } else {
          idle = 0;
        }
      }
    } finally {
      if (rpcLoopGen === gen) rpcLoopGen = 0;
    }
  }

  /**
   * The device streams only on the computer that hosts it. Say so instead of polling a
   * server that has no frames, and switch to local capture if it becomes possible.
   * @param {number} gen
   * @returns {Promise<void>}
   */
  async function runHostOnly(gen) {
    if (!alive(gen)) return;
    hostOnly = true;
    transport = "idle";
    reportMode();
    cancelFrameCheck();
    const message = text(
      "error.streamHostOnly",
      "Live streaming for this device is only available on its host computer.",
    );
    reportError(message, gen);
    while (alive(gen)) {
      await sleep(HOST_ONLY_RECHECK_SECONDS, gen);
      if (!alive(gen)) return;
      const adb = env.localAdb;
      if (adb && typeof adb.refreshTools === "function" && typeof adb.isAvailable === "function" && !adb.isAvailable()) {
        try {
          await adb.refreshTools();
        } catch {
          // try again on the next check
        }
        if (!alive(gen)) return;
      }
      if (canLocalCapture(device)) {
        hostOnly = false;
        if (ownedError === message) clearError();
        scheduleFrameCheck(gen);
        startLocal(gen);
        return;
      }
    }
  }

  /**
   * Streams through the server: the loopback WebSocket when the server runs on this
   * machine, else (or when the socket fails) the RPC long-poll. With `localFallback`,
   * a server-side device on a local server that offers no WebSocket is captured here
   * instead of long-polled.
   * @param {number} gen
   * @param {boolean} [localFallback]
   * @returns {Promise<void>}
   */
  async function beginRemote(gen, localFallback) {
    const dev = device;
    if (!alive(gen) || !dev) return;
    if (dev.source === "desktop") {
      // A Desktop-hosted device's frames exist only on its host computer.
      await runHostOnly(gen);
      return;
    }
    transport = "rpc";
    reportMode();
    const id = viewerId;
    const tryWs = wsAvailable() && !!env.isLocalServer();
    /** @type {any} */
    let opened = null;
    let openOk = false;
    lastWsTryAt = now();
    try {
      opened = await env.rpc("viewerOpen", { sessionID, viewerId: id, preferLocalWs: tryWs });
      openOk = true;
    } catch {
      // The RPC long-poll registers the viewer by itself.
    }
    if (!alive(gen)) {
      // pause() ran while the open was in flight, so it had nothing to close yet.
      if (openOk) void env.rpc("viewerClose", { sessionID, viewerId: id }).catch(() => {});
      return;
    }
    if (openOk) openViewerId = id;
    if (viewerMode(opened) === "local") {
      await runHostOnly(gen);
      return;
    }
    if (tryWs) {
      const url = extractWsUrl(opened, env);
      if (url) {
        const ok = await connectWs(url, gen);
        if (!alive(gen)) return;
        if (ok) {
          startHeartbeat(gen);
          return;
        }
      }
    }
    if (localFallback && canLocalCapture(dev)) {
      // This server streams no WebSocket: capturing here beats long-polling base64
      // frames, and the server need not capture for a viewer that is not there.
      closeViewer();
      startLocal(gen);
      return;
    }
    transport = "rpc";
    reportMode();
    startHeartbeat(gen);
    await runRpcLoop(gen);
  }

  /**
   * Ends the local stream, if one runs.
   */
  function stopLocalStream() {
    const handle = localStream;
    localStream = null;
    localStreamKey = "";
    if (!handle) return;
    try {
      handle.stop();
    } catch {
      // already stopped
    }
  }

  /** @returns {number} */
  function targetFps() {
    return Math.max(1, Math.min(30, Number(settings && settings.fps) || 15));
  }

  /**
   * The settings a local stream is started with; when they change it starts again.
   * @returns {string}
   */
  function localSettingsKey() {
    const s = settings || {};
    return `${s.streamMode || ""}|${s.maxWidth || ""}|${s.jpegQuality || ""}`;
  }

  /**
   * Local capture stopped working for good (adb went away): stream through the
   * server, which for a Desktop-hosted device explains it is host-only.
   * @param {number} gen
   */
  function leaveLocal(gen) {
    stopLocalStream();
    if (!alive(gen)) return;
    heartbeatAlways = false;
    void beginRemote(gen).catch((/** @type {unknown} */ e) => reportError(errorMessage(e), gen));
  }

  /**
   * A frame from the local stream, painted as raw pixels or decoded, with the
   * device's real size and rotation from the capture.
   * @param {LocalStreamFrame} frame
   * @param {number} gen
   */
  function onLocalFrame(frame, gen) {
    if (!alive(gen) || !frame || !(frame.bytes instanceof Uint8Array) || frame.bytes.length === 0) return;
    seq += 1;
    const rgba = frame.kind === "rgba";
    enqueueFrame(
      {
        kind: rgba ? "rgba" : "encoded",
        bytes: frame.bytes,
        width: finiteOr0(frame.width),
        height: finiteOr0(frame.height),
        mime: rgba ? "" : typeof frame.mime === "string" ? frame.mime : "",
        seq,
        deviceWidth: finiteOr0(frame.deviceWidth),
        deviceHeight: finiteOr0(frame.deviceHeight),
        rotation: finiteOr0(frame.rotation),
        backend: typeof frame.backend === "string" ? frame.backend : "",
        capturedAt: now(),
      },
      gen,
    );
  }

  /**
   * An error from the local stream. It keeps running through passing failures; one
   * is routine (the device is busy, rotating, waking up), two in a row are shown, and
   * capture being blocked (protected content, display off) is shown at once.
   * @param {unknown} err
   * @param {{ fatal: boolean, backend: LocalStreamBackend } | undefined} info
   * @param {number} gen
   */
  function onLocalError(err, info, gen) {
    if (!alive(gen)) return;
    if (info && info.fatal) {
      if (errorCode(err) === "ADB_NOT_FOUND") {
        leaveLocal(gen);
        return;
      }
      reportError(errorMessage(err), gen);
      return;
    }
    localErrors += 1;
    if (errorCode(err) === "CAPTURE_BLOCKED" || localErrors >= CAPTURE_FAILURES_BEFORE_ERROR) {
      reportError(errorMessage(err), gen);
    }
  }

  /**
   * Starts `localAdb.startStream`: H.264 through a local ffmpeg at full frame rate,
   * else raw screencap pixels, else PNG, whichever works. It restarts by itself after
   * a rotation or a fold.
   * @param {number} gen
   */
  function startLocalStream(gen) {
    if (!alive(gen)) return;
    const serial = serialOf(device);
    if (!serial) {
      reportError(text("error.noDeviceSerial", "No device serial."), gen);
      return;
    }
    stopLocalStream();
    localErrors = 0;
    const images = env.Images;
    const rgba = !!images && typeof images.UpdateRgba === "function";
    const s = settings || {};
    const key = localSettingsKey();
    /** @type {LocalStreamHandle | null} */
    let handle = null;
    try {
      handle =
        env.localAdb.startStream(serial, {
          mode: s.streamMode === "screencap" ? "screencap" : "auto",
          maxWidth: Number(s.maxWidth) > 0 ? Number(s.maxWidth) : 540,
          quality: Number(s.jpegQuality) > 0 ? Number(s.jpegQuality) : 5,
          fps: targetFps,
          rgba,
          onFrame: (/** @type {LocalStreamFrame} */ frame) => onLocalFrame(frame, gen),
          onError: (/** @type {unknown} */ err, /** @type {{ fatal: boolean, backend: LocalStreamBackend }} */ info) =>
            onLocalError(err, info, gen),
        }) || null;
    } catch (err) {
      handle = null;
      if (errorCode(err) === "ADB_NOT_FOUND") {
        leaveLocal(gen);
        return;
      }
    }
    if (!handle) {
      // This host could not start a stream; one capture at a time still may work.
      startLocalLoop(gen);
      return;
    }
    if (!alive(gen)) {
      handle.stop();
      return;
    }
    localStream = handle;
    localStreamKey = key;
  }

  /**
   * Captures on this computer. A Desktop-hosted device opens no viewer on the server,
   * so the viewer heartbeat runs regardless: without it the server would detach the
   * device as idle after ten minutes of watching.
   * @param {number} gen
   */
  function startLocal(gen) {
    if (!alive(gen)) return;
    transport = "local";
    reportMode();
    if (device && device.source === "desktop") {
      heartbeatAlways = true;
      startHeartbeat(gen);
    }
    const adb = env.localAdb;
    if (adb && typeof adb.startStream === "function") startLocalStream(gen);
    else startLocalLoop(gen);
  }

  /**
   * One `screencap -p` capture after another, for a local ADB module without
   * `startStream` (older builds, test doubles).
   * @param {number} gen
   */
  function startLocalLoop(gen) {
    const serial = serialOf(device);
    if (!serial) {
      reportError(text("error.noDeviceSerial", "No device serial."), gen);
      return;
    }
    cancelHandle(loopHandle);
    const handle = task.spawn(async () => {
      let failures = 0;
      while (alive(gen)) {
        const startedAt = now();
        /** @type {import("./local-adb").CaptureHandle | null} */
        let capture = null;
        try {
          capture = env.localAdb.startCapture(serial, 12);
          localCapture = capture;
          const png = await /** @type {import("./local-adb").CaptureHandle} */ (capture).promise;
          if (localCapture === capture) localCapture = null;
          if (!alive(gen)) return;
          failures = 0;
          seq += 1;
          const meta = device && device.metadata && device.metadata.display ? device.metadata.display : null;
          enqueueFrame(
            {
              kind: "encoded",
              bytes: png.bytes,
              width: png.width,
              height: png.height,
              mime: "image/png",
              seq,
              // `screencap` captures at the device's full size.
              deviceWidth: png.width,
              deviceHeight: png.height,
              rotation: meta ? finiteOr0(meta.rotation) : 0,
              backend: "screencap-png",
              capturedAt: now(),
            },
            gen,
          );
        } catch (err) {
          if (capture && localCapture === capture) localCapture = null;
          if (!alive(gen)) return;
          if (errorCode(err) === "ADB_NOT_FOUND") {
            // adb went away: stream through the server instead.
            leaveLocal(gen);
            return;
          }
          failures += 1;
          // One failed capture is routine (the device is busy, rotating, waking up).
          if (failures >= CAPTURE_FAILURES_BEFORE_ERROR) reportError(errorMessage(err), gen);
          await sleep(Math.min(2, 0.25 * failures), gen);
          continue;
        }
        const targetMs = 1000 / targetFps();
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
    if (!alive(gen) || !device) return;
    const adb = env.localAdb;
    if (
      adb &&
      typeof adb.refreshTools === "function" &&
      !adb.isAvailable() &&
      adb.toolsVersion() === 0
    ) {
      try {
        await adb.refreshTools();
      } catch {
        // keep going with the server transport
      }
      if (!alive(gen)) return;
    }
    if (prefersServerWs(device)) {
      // The server runs here and streams its own capture over a loopback WebSocket:
      // use it, and capture locally only when it offers none.
      await beginRemote(gen, true);
      return;
    }
    if (canLocalCapture(device)) {
      startLocal(gen);
      return;
    }
    await beginRemote(gen);
  }

  function start() {
    if (disposed || running || !desiredRun || !device) return;
    running = true;
    const gen = ++generation;
    viewerId = `${viewerBase}-${gen}`;
    statsWindowStart = 0;
    frames = 0;
    runFrames = 0;
    decodeFailures = 0;
    localErrors = 0;
    heartbeatAlways = false;
    lastWsTryAt = 0;
    // The codec is whatever this run's frames turn out to be.
    lastMime = "";
    lastBackend = "";
    // A server error from the last run counts again only once the server repeats it.
    serverError = "";
    scheduleFrameCheck(gen);
    startStatsTicker(gen);
    void beginTransport(gen).catch((/** @type {unknown} */ err) => reportError(errorMessage(err), gen));
  }

  function pause() {
    generation += 1;
    const wasActive = running;
    running = false;
    invalidateDrain();
    cancelHandle(loopHandle);
    loopHandle = null;
    cancelHandle(heartbeatHandle);
    heartbeatHandle = null;
    heartbeatAlways = false;
    cancelHandle(statsHandle);
    statsHandle = null;
    cancelFrameCheck();
    wakeSleepers();
    stopLocalStream();
    if (localCapture) {
      const capture = localCapture;
      localCapture = null;
      try {
        capture.kill();
      } catch {
        // already exited
      }
    }
    closeWs();
    pendingFrame = null;
    rawPending = null;
    closeViewer();
    transport = "idle";
    hostOnly = false;
    if (wasActive || entry.modeLabel || entry.fps || entry.codec) {
      if (entry.fps !== 0) entry.fps = 0;
      if (entry.modeLabel !== "") entry.modeLabel = "";
      if (entry.codec) entry.codec = "";
      entry.statsVersion = (entry.statsVersion || 0) + 1;
      env.redraw();
    }
  }

  function resetDeviceState() {
    cursor = 0;
    seq = 0;
    lastMime = "";
    lastBackend = "";
    statsWindowStart = 0;
    frames = 0;
    decodeFailures = 0;
    serverError = "";
    clearError();
  }

  function stop() {
    desiredRun = false;
    pause();
    releaseSurface();
    deviceKey = "";
    device = null;
    resetDeviceState();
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
      resetDeviceState();
    } else {
      device = nextDevice;
    }
    desiredRun = wantRun;
    if (!desiredRun) {
      if (running) pause();
      // A surface nobody looks at only holds image memory, and every session's panel
      // draws from the same per-plugin budget. A stream paused on purpose keeps its
      // last frame on screen.
      if (entry.paused !== true) {
        releaseSurface();
        // The discarded frame cannot be relied on when returning (a static screen never
        // produces a newer sequence), so ask for the current frame fresh on resume.
        cursor = 0;
      }
      return;
    }
    if (!running) {
      start();
      return;
    }
    if (transport === "local" && localStream && localSettingsKey() !== localStreamKey) {
      // A new width, quality or capture mode takes a new stream.
      startLocalStream(generation);
    }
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
      hostOnly,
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
