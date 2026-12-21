// Per-session live frame transport: Desktop-local capture, loopback WebSocket with
// RPC fallback, or authenticated RPC long-poll. Updates one Images surface in place.

"use strict";

/** @typedef {import("./shared/types.js").DeviceRecord} DeviceRecord */

const { base64ToBytesAsync, detectImageSize } = require("./shared/encoding");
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
  /** Every pending sleep; pause() wakes them all. @type {Set<Sleeper>} */
  const sleepers = new Set();
  /** @type {import("./local-adb").CaptureHandle | null} */
  let localCapture = null;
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
   * Paints one frame. A frame of a new size goes into a new surface that replaces the
   * old one only once it decoded, so a bad frame never blanks the screen.
   * @param {QueuedFrame} item
   * @param {number} token
   * @returns {Promise<void>}
   */
  async function applyFrame(item, token) {
    const gen = item.gen;
    const frame = item.frame;
    const current = () => alive(gen) && token === drainToken;
    if (!current() || !frame.bytes || frame.bytes.length === 0) return;
    let bytes = frame.bytes;
    let width = frame.width;
    let height = frame.height;
    let mime = frame.mime;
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

    const previous = surface;
    const needNew = !surface || surfaceW !== width || surfaceH !== height;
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
      ok = (await env.Images.UpdateEncodedAsync(target, bytes)) === true;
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
    if (needNew) {
      surface = target;
      surfaceW = width;
      surfaceH = height;
    }
    painted = true;
    runFrames += 1;
    frames += 1;
    if (mime) lastMime = mime;
    if (frame.backend) lastBackend = frame.backend;
    const shown = entry.surfaceImage;
    let changed = false;
    if (shown !== surface) {
      entry.surfaceImage = surface;
      changed = true;
    }
    if (needNew && previous && previous !== surface) releaseImage(previous);
    if (shown && shown !== surface && shown !== previous) releaseImage(shown);
    const nextDeviceWidth = frame.deviceWidth > 0 ? frame.deviceWidth : width;
    const nextDeviceHeight = frame.deviceHeight > 0 ? frame.deviceHeight : height;
    if (
      changed ||
      entry.frameW !== width ||
      entry.frameH !== height ||
      entry.deviceWidth !== nextDeviceWidth ||
      entry.deviceHeight !== nextDeviceHeight
    ) {
      entry.frameW = width;
      entry.frameH = height;
      entry.deviceWidth = nextDeviceWidth;
      entry.deviceHeight = nextDeviceHeight;
      bumpUi();
    }
    if (runFrames === 1) cancelFrameCheck();
    // A painted frame proves the stream works. The server's own error follows the
    // server's state instead, which clears it once the device is usable again.
    if (ownedError && ownedError !== serverError) clearError();
    maybeUpdateStats();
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
          // The socket dropped mid-stream: carry on over the RPC long-poll.
          transport = "rpc";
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
   * Keeps the server-side viewer (and the attachment) alive while a remote run lasts.
   * @param {number} gen
   */
  function startHeartbeat(gen) {
    if (heartbeatHandle || !alive(gen)) return;
    heartbeatHandle = task.spawn(async () => {
      while (alive(gen)) {
        await sleep(10, gen);
        if (!alive(gen)) return;
        const id = openViewerId;
        if (!id) continue;
        try {
          await env.rpc("viewerHeartbeat", { sessionID, viewerId: id });
        } catch {
          // heartbeat failures do not stop the stream
        }
      }
    });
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
        transport = "local";
        reportMode();
        scheduleFrameCheck(gen);
        startLocalLoop(gen);
        return;
      }
    }
  }

  /**
   * Streams through the server: the loopback WebSocket when the server runs on this
   * machine, else (or when the socket fails) the RPC long-poll.
   * @param {number} gen
   * @returns {Promise<void>}
   */
  async function beginRemote(gen) {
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
    const wsApi = env.WebSocket;
    const tryWs = !!(wsApi && typeof wsApi.Connect === "function") && !!env.isLocalServer();
    /** @type {any} */
    let opened = null;
    let openOk = false;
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
      reportError(text("error.noDeviceSerial", "No device serial."), gen);
      return;
    }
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
          enqueueFrame(
            {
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
            },
            gen,
          );
        } catch (err) {
          if (capture && localCapture === capture) localCapture = null;
          if (!alive(gen)) return;
          if (errorCode(err) === "ADB_NOT_FOUND") {
            // adb went away: stream through the server instead.
            void beginRemote(gen).catch((/** @type {unknown} */ e) => reportError(errorMessage(e), gen));
            return;
          }
          failures += 1;
          // One failed capture is routine (the device is busy, rotating, waking up).
          if (failures >= CAPTURE_FAILURES_BEFORE_ERROR) reportError(errorMessage(err), gen);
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
    if (canLocalCapture(device)) {
      transport = "local";
      reportMode();
      startLocalLoop(gen);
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
    // A server error from the last run counts again only once the server repeats it.
    serverError = "";
    scheduleFrameCheck(gen);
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
    cancelFrameCheck();
    wakeSleepers();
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
    if (openViewerId) {
      const id = openViewerId;
      openViewerId = "";
      void env.rpc("viewerClose", { sessionID, viewerId: id }).catch(() => {});
    }
    transport = "idle";
    hostOnly = false;
    if (wasActive || entry.modeLabel || entry.fps) {
      if (entry.fps !== 0) entry.fps = 0;
      if (entry.modeLabel !== "") entry.modeLabel = "";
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
