// Per-session and global state for the Android Panel GUI: settings, panel tabs,
// device attachment, filmstrip, logs, touch trails, stream syncing, and chat attachments.

"use strict";

const { base64ToBytesAsync } = require("./shared/encoding");
const { TRAIL_FADE_MS, TRAIL_LIFETIME_MS, resolveInputSpace } = require("./shared/geometry");
const { errorCode, errorMessage, makeRpcError } = require("./rpc");
const { createStreamController } = require("./stream");

/**
 * @typedef {{
 *   hostMode: "auto" | "server" | "local-desktop",
 *   streamMode: "auto" | "mjpeg" | "screencap",
 *   fps: number,
 *   maxWidth: number,
 *   jpegQuality: number,
 *   headless: boolean,
 *   autoOpen: boolean,
 *   adbPath: string,
 *   showTouchTrails: boolean,
 *   showFilmstrip: boolean,
 * }} Settings
 * @typedef {{
 *   id: string,
 *   category: "native" | "phone" | "foldable" | "tablet",
 *   width?: number,
 *   height?: number,
 *   density?: number,
 *   nameKey: string,
 *   descKey: string,
 * }} FormFactorPreset
 * @typedef {{
 *   id: "smooth" | "balanced" | "crisp",
 *   fps: number,
 *   maxWidth: number,
 *   jpegQuality: number,
 * }} StreamPreset
 * @typedef {{ width: number, height: number, stale: boolean }} InputSize
 * @typedef {{ width: number, height: number, rotation?: number, orientation?: string, at: number }} LiveDisplay
 */

/** @type {Settings} */
const DEFAULT_SETTINGS = {
  hostMode: "auto",
  streamMode: "auto",
  fps: 15,
  maxWidth: 540,
  jpegQuality: 5,
  headless: true,
  autoOpen: true,
  adbPath: "",
  showTouchTrails: true,
  showFilmstrip: false,
};

/** @type {readonly FormFactorPreset[]} */
const FORM_FACTOR_PRESETS = [
  {
    id: "native",
    category: "native",
    nameKey: "formFactor.preset.native.name",
    descKey: "formFactor.preset.native.description",
  },
  {
    id: "compact-phone",
    category: "phone",
    width: 720,
    height: 1520,
    density: 320,
    nameKey: "formFactor.preset.compact-phone.name",
    descKey: "formFactor.preset.compact-phone.description",
  },
  {
    id: "standard-phone",
    category: "phone",
    width: 1080,
    height: 2400,
    density: 420,
    nameKey: "formFactor.preset.standard-phone.name",
    descKey: "formFactor.preset.standard-phone.description",
  },
  {
    id: "large-phone",
    category: "phone",
    width: 1440,
    height: 3120,
    density: 560,
    nameKey: "formFactor.preset.large-phone.name",
    descKey: "formFactor.preset.large-phone.description",
  },
  {
    id: "foldable-cover",
    category: "foldable",
    width: 968,
    height: 2376,
    density: 420,
    nameKey: "formFactor.preset.foldable-cover.name",
    descKey: "formFactor.preset.foldable-cover.description",
  },
  {
    id: "foldable-unfolded",
    category: "foldable",
    width: 1856,
    height: 2160,
    density: 420,
    nameKey: "formFactor.preset.foldable-unfolded.name",
    descKey: "formFactor.preset.foldable-unfolded.description",
  },
  {
    id: "tablet",
    category: "tablet",
    width: 1600,
    height: 2560,
    density: 320,
    nameKey: "formFactor.preset.tablet.name",
    descKey: "formFactor.preset.tablet.description",
  },
];

/**
 * One-press stream tunings. `jpegQuality` is ffmpeg's scale: 2 is sharpest, 20 smallest.
 * @type {readonly StreamPreset[]}
 */
const STREAM_PRESETS = [
  { id: "smooth", fps: 30, maxWidth: 480, jpegQuality: 8 },
  { id: "balanced", fps: 15, maxWidth: 540, jpegQuality: 5 },
  { id: "crisp", fps: 15, maxWidth: 1080, jpegQuality: 2 },
];

const PANEL_MODES = ["screen", "apps", "logs", "devices"];

/** Server busy actions that mean an emulator is (re)booting. */
const BOOT_ACTIONS = ["avd.start", "avd.restart", "attach.boot"];

/** Filmstrip entries kept per session (newest last). */
const FILMSTRIP_LIMIT = 30;
/** Filmstrip images fetched and decoded at the same time. */
const FILMSTRIP_IMAGE_CONCURRENCY = 2;
/** Decoded filmstrip images kept before unwanted ones are released. */
const FILMSTRIP_IMAGE_CACHE = 8;
/** Human inputs that may wait behind the running one before new ones are dropped. */
const INPUT_QUEUE_LIMIT = 32;
/** How long after a gesture this panel made the server's report of it counts as its echo. */
const TRAIL_ECHO_MS = 1500;
/** Trail ids remembered so a repeated event never draws the same trail twice. */
const TRAIL_ID_MEMORY = 48;
/** First wait between two reads of a display whose metadata disagrees with the live frame. */
const STALE_PROBE_BASE_MS = 750;
/** Longest wait between those reads while the disagreement lasts. */
const STALE_PROBE_MAX_MS = 30000;
/** How long the "Switching to" overlay may wait for the new device's first frame. */
const SWITCH_FRAME_WAIT_MS = 8000;
/** APK files installed from one drop. */
const DROP_INSTALL_LIMIT = 5;
/** Characters typed from one clipboard paste. */
const PASTE_TEXT_LIMIT = 4000;

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(value, min, max) {
  const n = typeof value === "number" && Number.isFinite(value) ? value : Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

/**
 * @param {unknown} value
 * @returns {Settings}
 */
function normalizeSettings(value) {
  const record = value && typeof value === "object" ? /** @type {Record<string, any>} */ (value) : {};
  const hostMode =
    record.hostMode === "server" || record.hostMode === "local-desktop" ? record.hostMode : "auto";
  const streamMode =
    record.streamMode === "mjpeg" || record.streamMode === "screencap" ? record.streamMode : "auto";
  const fps = Math.round(clamp(record.fps === undefined ? DEFAULT_SETTINGS.fps : record.fps, 1, 30));
  let maxWidth = Math.round(
    clamp(record.maxWidth === undefined ? DEFAULT_SETTINGS.maxWidth : record.maxWidth, 240, 1080),
  );
  if (maxWidth % 2 !== 0) maxWidth -= 1;
  const jpegQuality = Math.round(
    clamp(record.jpegQuality === undefined ? DEFAULT_SETTINGS.jpegQuality : record.jpegQuality, 2, 20),
  );
  return {
    hostMode,
    streamMode,
    fps,
    maxWidth,
    jpegQuality,
    headless: typeof record.headless === "boolean" ? record.headless : DEFAULT_SETTINGS.headless,
    autoOpen: typeof record.autoOpen === "boolean" ? record.autoOpen : DEFAULT_SETTINGS.autoOpen,
    adbPath: typeof record.adbPath === "string" ? record.adbPath.trim() : "",
    showTouchTrails:
      typeof record.showTouchTrails === "boolean"
        ? record.showTouchTrails
        : DEFAULT_SETTINGS.showTouchTrails,
    showFilmstrip:
      typeof record.showFilmstrip === "boolean"
        ? record.showFilmstrip
        : DEFAULT_SETTINGS.showFilmstrip,
  };
}

/**
 * The preset whose frame rate, width and quality the settings match, or "".
 * @param {unknown} value
 * @returns {"smooth" | "balanced" | "crisp" | ""}
 */
function matchStreamPreset(value) {
  const settings = normalizeSettings(value);
  for (const preset of STREAM_PRESETS) {
    if (
      preset.fps === settings.fps &&
      preset.maxWidth === settings.maxWidth &&
      preset.jpegQuality === settings.jpegQuality
    ) {
      return preset.id;
    }
  }
  return "";
}

/**
 * @param {unknown} value
 * @returns {{ mode: "screen" | "apps" | "logs" | "devices", filmstripOpen: boolean, initialized: boolean }}
 */
function normalizePanelPrefs(value) {
  const record = value && typeof value === "object" ? /** @type {Record<string, any>} */ (value) : {};
  const mode =
    typeof record.mode === "string" && PANEL_MODES.includes(record.mode)
      ? /** @type {"screen" | "apps" | "logs" | "devices"} */ (record.mode)
      : "screen";
  return {
    mode,
    filmstripOpen: record.filmstripOpen === true,
    initialized: record.initialized === true,
  };
}

/**
 * @param {any} payload
 * @returns {any}
 */
function unwrapEventPayload(payload) {
  /** @type {any} */
  let current = payload;
  for (
    let depth = 0;
    depth < 3 &&
    current !== null &&
    typeof current === "object" &&
    current.sessionID == null &&
    current.data !== null &&
    typeof current.data === "object";
    depth += 1
  ) {
    current = current.data;
  }
  return current;
}

/**
 * The SessionPanelState fields the panel reads. A device list's `tools` is not one of
 * them: only a session's state may change what the panel thinks is attached.
 */
const PANEL_KEYS = [
  "sessionID",
  "rev",
  "attached",
  "device",
  "activeFormFactor",
  "agentAccess",
  "busy",
  "stream",
  "latestCrash",
  "filmstripCount",
  "streamSettings",
  "bridge",
];

/**
 * Whether `value` is a session's panel state: it says whether a device is attached, names
 * that device (or null), and carries one of the fields only a session's state has.
 * @param {any} value
 * @returns {boolean}
 */
function isPanelState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (typeof value.attached !== "boolean" || !("device" in value)) return false;
  return typeof value.sessionID === "string" || "agentAccess" in value || "stream" in value;
}

/**
 * Finds the SessionPanelState inside an RPC output, however it is wrapped. Returns null
 * for anything else, such as a device list, so it can never be applied as state.
 * @param {any} raw
 * @param {number} [depth]
 * @returns {any}
 */
function extractPanel(raw, depth) {
  const level = depth || 0;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || level > 3) return null;
  if (isPanelState(raw)) return raw;
  for (const key of ["state", "panel", "result", "data"]) {
    if (key in raw) {
      const nested = extractPanel(raw[key], level + 1);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * A display's pixel size from whatever a metadata read returned: device metadata, a device
 * record, or the display itself.
 * @param {any} value
 * @returns {{ width: number, height: number, rotation?: number, orientation?: string } | null}
 */
function findDisplay(value) {
  if (!value || typeof value !== "object") return null;
  const candidates = [value.display, value.metadata && value.metadata.display, value];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const width = Number(candidate.width);
    const height = Number(candidate.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) continue;
    /** @type {{ width: number, height: number, rotation?: number, orientation?: string }} */
    const display = { width: Math.round(width), height: Math.round(height) };
    if (typeof candidate.rotation === "number") display.rotation = candidate.rotation;
    if (typeof candidate.orientation === "string") display.orientation = candidate.orientation;
    return display;
  }
  return null;
}

/**
 * The part of `filePath` below `directory`, with forward slashes, or "" when it is not inside.
 * @param {string} directory
 * @param {string} filePath
 * @param {boolean} ignoreCase
 * @returns {string}
 */
function pathInside(directory, filePath, ignoreCase) {
  const base = String(directory || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const full = String(filePath || "").replace(/\\/g, "/");
  if (!base || full.length <= base.length + 1) return "";
  const head = full.slice(0, base.length + 1);
  const same = ignoreCase ? head.toLowerCase() === `${base}/`.toLowerCase() : head === `${base}/`;
  return same ? full.slice(base.length + 1) : "";
}

/**
 * @param {string} filePath
 * @returns {string}
 */
function baseName(filePath) {
  const parts = String(filePath || "").split(/[\\/]/);
  return parts[parts.length - 1] || String(filePath || "");
}

/**
 * Finds an array under one of `keys`, following common output wrappers.
 * @param {any} raw
 * @param {string[]} keys
 * @param {number} [depth]
 * @returns {any[] | null}
 */
function findArray(raw, keys, depth) {
  const level = depth || 0;
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== "object" || level > 3) return null;
  for (const key of keys) {
    if (Array.isArray(raw[key])) return raw[key];
  }
  for (const key of ["result", "data", "state", "payload"]) {
    if (raw[key] && typeof raw[key] === "object") {
      const found = findArray(raw[key], keys, level + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * @param {any} raw
 * @param {number} [depth]
 * @returns {any}
 */
function findFrameObject(raw, depth) {
  const level = depth || 0;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || level > 4) return null;
  if (typeof raw.dataBase64 === "string" && raw.dataBase64.length > 0) return raw;
  if (typeof raw.data === "string" && raw.data.length > 0 && raw.width !== undefined) return raw;
  for (const key of ["frame", "screenshot", "image", "result", "data", "payload", "capture"]) {
    if (raw[key] && typeof raw[key] === "object") {
      const found = findFrameObject(raw[key], level + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Decodes the image inside an RPC output without blocking the UI thread.
 * @param {any} out
 * @returns {Promise<{ bytes: Uint8Array, mime: string, width: number, height: number } | null>}
 */
async function extractFramePayloadAsync(out) {
  if (!out || typeof out !== "object") return null;
  const frame = findFrameObject(out, 0);
  if (!frame) return null;
  const b64 =
    typeof frame.dataBase64 === "string"
      ? frame.dataBase64
      : typeof frame.data === "string"
        ? frame.data
        : "";
  if (!b64) return null;
  const bytes = await base64ToBytesAsync(b64);
  if (bytes.length === 0) return null;
  return {
    bytes,
    mime: typeof frame.mime === "string" ? frame.mime : "image/png",
    width: typeof frame.width === "number" ? frame.width : 0,
    height: typeof frame.height === "number" ? frame.height : 0,
  };
}

/**
 * Finds the base64 image of a `filmstrip({ action: "get" })` output.
 * @param {any} out
 * @returns {{ data: string, mime: string }}
 */
function extractFilmstripData(out) {
  /** @type {any} */
  let raw = null;
  if (out && typeof out === "object") {
    raw = out.entry && typeof out.entry === "object" ? out.entry : findFrameObject(out, 0);
  }
  if (!raw) return { data: "", mime: "image/png" };
  const data =
    typeof raw.dataBase64 === "string" ? raw.dataBase64 : typeof raw.data === "string" ? raw.data : "";
  return { data, mime: typeof raw.mime === "string" ? raw.mime : "image/png" };
}

/**
 * @param {any} App
 * @param {string} relPath
 * @returns {string}
 */
function joinTempPath(App, relPath) {
  let base = "";
  try {
    base = App.TempDir() || "";
  } catch {
    base = "";
  }
  const sep = String(App.Platform || "") === "windows" ? "\\" : "/";
  const cleanBase = String(base).replace(/[\\/]+$/, "");
  const cleanRel = relPath.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
  return cleanBase ? `${cleanBase}${sep}${cleanRel}` : cleanRel;
}

/**
 * @param {any} I18n
 * @param {number} bytes
 * @returns {string}
 */
function formatSize(I18n, bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return I18n.T("size.bytes", { value: 0 });
  if (bytes < 1024) return I18n.T("size.bytes", { value: Math.round(bytes) });
  if (bytes < 1048576) {
    const kb = bytes / 1024;
    return I18n.T("size.kb", { value: kb >= 10 ? Math.round(kb) : Math.round(kb * 10) / 10 });
  }
  const mb = bytes / 1048576;
  return I18n.T("size.mb", { value: mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10 });
}

/**
 * @param {any} I18n
 * @param {number} nowMs
 * @param {number} mtimeMs
 * @returns {string}
 */
function formatAge(I18n, nowMs, mtimeMs) {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return "";
  const diff = Math.max(0, nowMs - mtimeMs);
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return I18n.T("time.justNow");
  const min = Math.max(1, Math.round(sec / 60));
  if (min < 60) return I18n.RelativeTime(-min, "minute");
  const hr = Math.max(1, Math.round(min / 60));
  if (hr < 24) return I18n.RelativeTime(-hr, "hour");
  const day = Math.max(1, Math.round(hr / 24));
  if (day < 30) return I18n.RelativeTime(-day, "day");
  const month = Math.max(1, Math.round(day / 30));
  if (month < 12) return I18n.RelativeTime(-month, "month");
  return I18n.RelativeTime(-Math.max(1, Math.round(month / 12)), "year");
}

/**
 * @param {any} raw
 * @param {string} sessionId
 * @param {number} nowMs
 * @returns {any}
 */
function normalizeFilmstripEntry(raw, sessionId, nowMs) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || raw.entryId || "");
  if (!id) return null;
  const dataBase64 =
    typeof raw.dataBase64 === "string"
      ? raw.dataBase64
      : typeof raw.data === "string"
        ? raw.data
        : "";
  /** @type {any} */
  const item = {
    id,
    sessionID: typeof raw.sessionID === "string" ? raw.sessionID : sessionId,
    deviceId: typeof raw.deviceId === "string" ? raw.deviceId : "",
    action: typeof raw.action === "string" ? raw.action : "screenshot",
    label: typeof raw.label === "string" ? raw.label : "",
    actor: raw.actor === "agent" || raw.actor === "human" ? raw.actor : "system",
    capturedAt: typeof raw.capturedAt === "number" ? raw.capturedAt : nowMs,
    mime: typeof raw.mime === "string" ? raw.mime : "image/png",
    dataBase64,
    width: typeof raw.width === "number" ? raw.width : 0,
    height: typeof raw.height === "number" ? raw.height : 0,
  };
  if (typeof raw.foreground === "string" && raw.foreground) item.foreground = raw.foreground;
  if (typeof raw.crashSummary === "string" && raw.crashSummary) item.crashSummary = raw.crashSummary;
  return item;
}

/**
 * @param {any} env
 */
function createState(env) {
  /** @type {Map<string, any>} */
  const bySession = new Map();
  let visible = true;
  let disposed = false;
  let lastSettingsKey = "";
  /** @type {any} */
  let localAdbInstance = null;
  /**
   * Uncommitted values from a control that is still moving (the FPS slider), shown
   * live but written to the settings store only once on commit.
   * @type {Partial<Settings> | null}
   */
  let draftSettings = null;
  /** Counts changes to the uncommitted values, so their preview redraws on its own. */
  let draftVersion = 0;
  /** The attached sessions last reported to the local ADB module. */
  let activeSessionsKey = "";
  /** Makes the ids of the trails this panel draws itself unique. */
  let trailCounter = 0;
  /** Numbers the entries made, so one made again for a session is told from the one before. */
  let entryCounter = 0;

  function redraw() {
    if (!disposed) {
      env.redraw();
    }
  }

  function localAdb() {
    return localAdbInstance || env.localAdb || null;
  }

  /**
   * @param {ImageId | null | undefined} image
   */
  function releaseImage(image) {
    if (!image) return;
    try {
      env.Images.Release(image);
    } catch {
      // already released
    }
  }

  /**
   * @returns {Settings}
   */
  function getSettings() {
    const stored = env.settingsStore.Get();
    return normalizeSettings(draftSettings ? { ...(stored || {}), ...draftSettings } : stored);
  }

  /**
   * Whether `entry` is still the live entry of its session.
   * @param {any} entry
   * @returns {boolean}
   */
  function isCurrent(entry) {
    return !disposed && !!entry && bySession.get(entry.sessionId) === entry;
  }

  /**
   * The stream settings in the server's terms.
   * @param {Settings} settings
   * @returns {{ width: number, jpegQuality: number, maxFps: number, mode: string }}
   */
  function serverStreamSettings(settings) {
    return {
      width: settings.maxWidth,
      jpegQuality: settings.jpegQuality,
      maxFps: settings.fps,
      mode: settings.streamMode,
    };
  }

  /**
   * Sends one session's stream settings to the server.
   * @param {any} entry
   * @param {Settings} settings
   */
  function sendStreamSettings(entry, settings) {
    const wanted = serverStreamSettings(settings);
    entry.pushedSettingsKey = `${entry.device ? entry.device.id : ""}|${JSON.stringify(wanted)}`;
    void env.rpc("setSettings", { sessionID: entry.sessionId, ...wanted }).catch(() => {});
  }

  /**
   * @param {Settings} settings
   */
  function pushServerStreamSettings(settings) {
    for (const entry of bySession.values()) {
      if (!entry.attached) continue;
      sendStreamSettings(entry, settings);
    }
  }

  /**
   * Sends stream settings the user chose to a session whose server runs with others: a
   * device attached after they were chosen, or a server that restarted and forgot them.
   * Settings never changed from the defaults are left to the server's own configuration.
   * Sent once per device and set of values, so a server that rounds them is not asked twice.
   * @param {any} entry
   */
  function reconcileStreamSettings(entry) {
    if (!entry.attached || !entry.device) return;
    const current = entry.streamSettings;
    if (!current || typeof current !== "object") return;
    const settings = normalizeSettings(env.settingsStore.Get());
    const wanted = serverStreamSettings(settings);
    const untouched = serverStreamSettings(DEFAULT_SETTINGS);
    if (JSON.stringify(wanted) === JSON.stringify(untouched)) return;
    if (
      current.width === wanted.width &&
      current.jpegQuality === wanted.jpegQuality &&
      current.maxFps === wanted.maxFps &&
      current.mode === wanted.mode
    ) {
      return;
    }
    if (entry.pushedSettingsKey === `${entry.device.id}|${JSON.stringify(wanted)}`) return;
    sendStreamSettings(entry, settings);
  }

  /**
   * @param {unknown} value
   */
  function onSettingsChanged(value) {
    const settings = normalizeSettings(value);
    const key = JSON.stringify(settings);
    if (key === lastSettingsKey) return;
    lastSettingsKey = key;
    const adb = localAdb();
    if (adb && typeof adb.configure === "function") {
      void adb.configure();
    }
    for (const entry of bySession.values()) {
      entry.settings = settings;
      syncStream(entry);
    }
    redraw();
  }

  /**
   * Applies a settings change. `commit: false` (a slider still being dragged) only
   * previews the value in memory; the committing call writes the store once.
   * @param {Partial<Settings>} patch
   * @param {{ commit?: boolean }} [opts]
   */
  function updateSettings(patch, opts) {
    const commit = !opts || opts.commit !== false;
    if (!commit) {
      draftSettings = { ...(draftSettings || {}), ...(patch || {}) };
      draftVersion += 1;
      redraw();
      return;
    }
    const draftKeys = draftSettings ? Object.keys(draftSettings) : [];
    const stored = normalizeSettings(env.settingsStore.Get());
    const next = normalizeSettings({ ...stored, ...(draftSettings || {}), ...(patch || {}) });
    if (draftSettings) draftVersion += 1;
    draftSettings = null;
    const changed = JSON.stringify(next) !== JSON.stringify(stored);
    if (changed) env.settingsStore.Set(next);
    const adb = localAdb();
    if (changed && next.adbPath !== stored.adbPath && adb) {
      void adb.refreshTools(true);
    }
    onSettingsChanged(next);
    if (changed) {
      const serverKeys = ["fps", "maxWidth", "jpegQuality", "streamMode"];
      const keys = Object.keys(patch || {}).concat(draftKeys);
      if (keys.some((k) => serverKeys.includes(k))) pushServerStreamSettings(next);
    }
    redraw();
  }

  /**
   * Counts changes to the uncommitted settings. A render that shows them reads it, so a
   * slider being dragged redraws its own page and nothing else.
   * @returns {number}
   */
  function settingsDraftVersion() {
    return draftVersion;
  }

  /**
   * Sets frame rate, width and quality to one of STREAM_PRESETS.
   * @param {string} id
   */
  function applyStreamPreset(id) {
    const preset = STREAM_PRESETS.find((p) => p.id === id);
    if (!preset) return;
    updateSettings({ fps: preset.fps, maxWidth: preset.maxWidth, jpegQuality: preset.jpegQuality });
  }

  /**
   * @param {string} sessionId
   * @param {string} directory
   */
  function setDirectory(sessionId, directory) {
    const entry = ensureSession(sessionId);
    if (!entry) return;
    if (typeof directory === "string" && directory && entry.directory !== directory) {
      entry.directory = directory;
    }
  }

  /**
   * The session's entry, created on first use. Null without a session id: an entry under
   * "" would be shared by every caller that has no session.
   * @param {string} sessionId
   * @returns {any}
   */
  function ensureSession(sessionId) {
    const sid = String(sessionId || "");
    if (!sid) return null;
    const existing = bySession.get(sid);
    if (existing) return existing;
    const settings = getSettings();
    const prefs = normalizePanelPrefs(env.panelStateStore.Get(sid));
    const now = env.System.Now();
    entryCounter += 1;
    /** @type {any} */
    const entry = {
      sessionId: sid,
      /** This entry's own number: views built for an earlier entry of the session are not its. */
      gen: entryCounter,
      directory: "",
      active: false,
      attached: false,
      device: null,
      activeFormFactor: "native",
      agentAccess: false,
      busy: null,
      booting: false,
      bootingAvd: "",
      error: null,
      lastRefreshError: "",
      mode: prefs.mode,
      filmstripOpen: prefs.initialized ? prefs.filmstripOpen : settings.showFilmstrip === true,
      devices: [],
      avds: [],
      apks: [],
      logs: [],
      /** Counts changes to `logs`, for the list that shows them. */
      logsVersion: 1,
      /** The device `logs` were read from. */
      logsDeviceId: "",
      /** Whether the log list keeps its newest line in view. */
      logsFollow: true,
      /** The log rows the list was told to scroll to the end of, and those it is about to be. */
      logsArmedKey: "",
      logsArmQueued: "",
      /** The log filter the list last showed, and how far down it was scrolled. */
      logsFilterKey: "",
      /** @type {number | null} */
      logsScrollY: null,
      logLevel: "all",
      crashOnly: false,
      latestCrash: null,
      crashDismissed: false,
      /** @type {string | null} Id of the shown crash while asking the server whether it was cleared. */
      crashClearCheck: null,
      lastCrashToastId: "",
      filmstrip: [],
      filmstripCount: 0,
      selectedFilmstripId: null,
      trails: [],
      /** @type {string[]} Ids of trails already drawn, newest last. */
      trailIds: [],
      /** @type {{ family: string, until: number }[]} Gestures made here whose echo is still due. */
      trailMarks: [],
      surfaceImage: null,
      frameW: 0,
      frameH: 0,
      deviceWidth: 0,
      deviceHeight: 0,
      fps: 0,
      codec: "",
      modeLabel: "",
      paused: false,
      uiVersion: 1,
      statsVersion: 1,
      streamCtrl: null,
      pointerState: null,
      /** Wheel movement not yet sent: the newest wheel event, its deltas summed with the ones before it. */
      scrollPending: null,
      /** Whether a swipe made from the wheel is on its way to the device. */
      scrollBusy: false,
      stream: null,
      tools: null,
      /** The server's tool report from the latest device list. */
      serverTools: null,
      streamSettings: null,
      /** The stream settings last sent to the server, with the device they were sent for. */
      pushedSettingsKey: "",
      settings,
      /** Highest state revision applied, when the server numbers its states. */
      lastRev: -1,
      /** Counts applied states, to tell a response that was overtaken while on its way. */
      stateAppliedSeq: 0,
      /** @type {LiveDisplay | null} The display as last read from the device itself. */
      liveDisplay: null,
      /** The server's reading of the display, and when it last changed. */
      metaDisplayKey: "",
      metaDisplayAt: 0,
      /** @type {{ key: string, at: number, waitMs: number, attempts: number, running: boolean, queued: boolean } | null} */
      staleProbe: null,
      /** @type {{ id: string, name: string, from: string, at: number, pending: boolean } | null} */
      switchingTo: null,
      switchTask: null,
      /** @type {{ id: string, name: string } | null} The device lost without this panel asking. */
      reattach: null,
      detachRequested: false,
      rotating: false,
      pasting: false,
      dropInstalling: false,
      fetchingState: false,
      /** @type {Promise<boolean> | null} */
      statePromise: null,
      loadingDevices: false,
      /** @type {Promise<boolean> | null} */
      devicesPromise: null,
      devicesForced: false,
      devicesForceQueued: false,
      lastDevicesAt: 0,
      loadingApks: false,
      loadingLogs: false,
      loadingFilmstrip: false,
      /** @type {Map<string, { image: ImageId | null, status: "loading" | "ready" | "failed" }>} */
      filmstripImages: new Map(),
      filmstripLoads: 0,
      filmstripRequestQueued: false,
      /** @type {Promise<void>} */
      inputTail: Promise.resolve(),
      inputDepth: 0,
      /** @type {{ deviceId: string, text: string, started: boolean, promise: Promise<any> | null } | null} */
      pendingType: null,
      trailTask: null,
      sentCrashIds: new Set(),
      installingPath: "",
      formFactorOpen: true,
      avdsOpen: true,
      wirelessOpen: true,
      activity: null,
      lastScreenshotAt: 0,
      createdAt: now,
    };
    entry.streamCtrl = createStreamController(env, entry);
    bySession.set(sid, entry);
    return entry;
  }

  /**
   * @param {string} sessionId
   * @returns {any}
   */
  function peekSession(sessionId) {
    return bySession.get(String(sessionId || "")) || null;
  }

  /**
   * @returns {string[]}
   */
  function sessionIds() {
    const ids = new Set();
    for (const id of bySession.keys()) ids.add(id);
    try {
      const open = env.Sessions.Open();
      if (Array.isArray(open)) {
        for (const s of open) {
          if (s && typeof s.id === "string" && s.id) ids.add(s.id);
        }
      }
    } catch {
      // no sessions service
    }
    return Array.from(ids);
  }

  /**
   * @param {any} entry
   */
  function savePanelPrefs(entry) {
    try {
      env.panelStateStore.Set(entry.sessionId, {
        mode: entry.mode,
        filmstripOpen: entry.filmstripOpen === true,
        initialized: true,
      });
    } catch {
      // ignore persistence errors
    }
  }

  /**
   * Runs or stops a session's stream. It runs while its panel shows the screen of an
   * attached device, the app window is on screen, and nobody paused it. Which window has
   * the keyboard plays no part: the device stays live beside an editor or a terminal.
   * @param {any} entry
   */
  function syncStream(entry) {
    if (!entry || !entry.streamCtrl) return;
    const settings = entry.settings || getSettings();
    const run =
      entry.active === true &&
      visible &&
      entry.paused !== true &&
      entry.attached === true &&
      !!entry.device &&
      entry.device.state === "device" &&
      entry.mode === "screen" &&
      entry.booting !== true &&
      !entry.selectedFilmstripId;
    entry.streamCtrl.sync({ run, device: entry.device || null, settings });
  }

  function syncAllStreams() {
    for (const entry of bySession.values()) {
      syncStream(entry);
    }
  }

  /**
   * @param {string} sessionId
   * @param {boolean} active
   */
  function setEntryActive(sessionId, active) {
    const entry = ensureSession(sessionId);
    if (!entry) return;
    const next = active === true;
    if (entry.active === next) return;
    entry.active = next;
    if (next) {
      task.defer(() => {
        if (!disposed && entry.active) activateEntry(entry);
      });
    } else {
      task.defer(() => {
        if (!disposed && !entry.active) syncStream(entry);
      });
    }
  }

  /**
   * @param {any} entry
   */
  async function activateEntry(entry) {
    if (disposed || !entry.active) return;
    entry.settings = getSettings();
    const adb = localAdb();
    if (adb && typeof adb.refresh === "function") {
      void adb.refresh(false);
    }
    syncStream(entry);
    void refreshState(entry.sessionId);
    void refreshDevices(entry.sessionId, false);
    if (entry.filmstrip.length === 0) void loadFilmstrip(entry);
    if (entry.mode === "apps" && entry.apks.length === 0) void loadApks(entry);
    if (entry.mode === "logs" && entry.logs.length === 0) void loadLogcat(entry);
    if (entry.mode === "devices") void refreshDevices(entry.sessionId, true);
  }

  /**
   * Ends a press that is still being held, with its long-press timer.
   * @param {any} entry
   */
  function cancelPointer(entry) {
    const pointer = entry ? entry.pointerState : null;
    if (!pointer) return;
    entry.pointerState = null;
    if (pointer.timer) {
      try {
        task.cancel(pointer.timer);
      } catch {
        // already fired
      }
      pointer.timer = null;
    }
  }

  /**
   * The window gained or lost the keyboard. That never pauses a stream (see `syncStream`).
   * Losing it only ends a press still being held, which could otherwise turn into a long
   * press after the pointer left with the window.
   * @param {boolean} value
   */
  function setFocused(value) {
    if (value === true) return;
    for (const entry of bySession.values()) cancelPointer(entry);
  }

  /**
   * @param {boolean} value
   */
  function setVisible(value) {
    const next = value === true;
    if (visible === next) return;
    visible = next;
    syncAllStreams();
  }

  /**
   * @param {string} sessionId
   * @param {string} mode
   */
  function setMode(sessionId, mode) {
    const entry = ensureSession(sessionId);
    if (!entry || !PANEL_MODES.includes(mode) || entry.mode === mode) return;
    entry.mode = mode;
    if (mode !== "screen") {
      clearFilmstripSelection(entry);
      if (entry.switchingTo && !entry.switchingTo.pending) endSwitch(entry);
    }
    savePanelPrefs(entry);
    entry.uiVersion += 1;
    if (mode === "apps") void loadApks(entry);
    else if (mode === "logs") void loadLogcat(entry);
    else if (mode === "devices") {
      void refreshDevices(entry.sessionId, true);
      const adb = localAdb();
      if (adb) void adb.refresh(false);
    }
    syncStream(entry);
    redraw();
  }

  /**
   * @param {string} sessionId
   * @param {boolean} open
   */
  function setFilmstripOpen(sessionId, open) {
    const entry = ensureSession(sessionId);
    if (!entry) return;
    const next = open === true;
    if (entry.filmstripOpen === next) return;
    entry.filmstripOpen = next;
    savePanelPrefs(entry);
    entry.uiVersion += 1;
    if (next && entry.filmstrip.length === 0) void loadFilmstrip(entry);
    // A closed tray shows no thumbnails: keep only the frame being previewed.
    if (!next) releaseImages(entry, entry.selectedFilmstripId);
    redraw();
  }

  /**
   * @param {string} sessionId
   * @param {boolean} paused
   */
  function setPaused(sessionId, paused) {
    const entry = ensureSession(sessionId);
    if (!entry) return;
    const next = paused === true;
    if (entry.paused === next) return;
    entry.paused = next;
    entry.uiVersion += 1;
    syncStream(entry);
    redraw();
  }

  /**
   * Tells the local ADB module which sessions have a device attached, when that set changes.
   */
  function syncActiveSessions() {
    const adb = localAdb();
    if (!adb || typeof adb.setActiveSessions !== "function") return;
    /** @type {string[]} */
    const ids = [];
    for (const entry of bySession.values()) {
      if (entry.attached && entry.device) ids.push(entry.sessionId);
    }
    ids.sort();
    const key = ids.join("\n");
    if (key === activeSessionsKey) return;
    activeSessionsKey = key;
    try {
      const result = adb.setActiveSessions(ids);
      if (result && typeof result.then === "function") result.then(undefined, () => {});
    } catch {
      // the module keeps what it had
    }
  }

  /**
   * Stops showing a switch to another device.
   * @param {any} entry
   */
  function endSwitch(entry) {
    if (entry.switchTask) {
      try {
        task.cancel(entry.switchTask);
      } catch {
        // already fired
      }
      entry.switchTask = null;
    }
    if (!entry.switchingTo) return;
    entry.switchingTo = null;
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * Marks the session as on its way to `device`, shown over the stage until that device's
   * first frame is in.
   * @param {any} entry
   * @param {{ id?: string, name?: string, serial?: string }} device
   */
  function beginSwitch(entry, device) {
    endSwitch(entry);
    const id = String((device && device.id) || "");
    entry.switchingTo = {
      id,
      name: String((device && (device.name || device.serial)) || id),
      from: entry.attached && entry.device ? String(entry.device.id || "") : "",
      at: env.System.Now(),
      pending: true,
    };
    entry.reattach = null;
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * The attach call behind a switch finished. On success the mark stays until the new
   * device's first frame, but no longer than SWITCH_FRAME_WAIT_MS.
   * @param {any} entry
   * @param {boolean} ok
   */
  function settleSwitch(entry, ok) {
    const target = entry.switchingTo;
    if (!target) return;
    if (!ok || !isCurrent(entry)) {
      endSwitch(entry);
      return;
    }
    target.pending = false;
    entry.switchTask = task.delay(SWITCH_FRAME_WAIT_MS / 1000, () => {
      entry.switchTask = null;
      if (entry.switchingTo === target) endSwitch(entry);
    });
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * The device a session is switching to, while that is worth showing: during the attach
   * call, then until the device's first frame arrives. Null otherwise. Safe in a render.
   * @param {any} entry
   * @returns {{ id: string, name: string, from: string, at: number, pending: boolean } | null}
   */
  function switchingTarget(entry) {
    const target = entry ? entry.switchingTo : null;
    if (!target) return null;
    if (target.pending) return target;
    const landed = entry.attached === true && !!entry.device && String(entry.device.id || "") === target.id;
    if (!landed || entry.paused === true || entry.booting === true || entry.mode !== "screen") return null;
    return entry.frameW > 0 && entry.frameH > 0 ? null : target;
  }

  /**
   * Applies a session's panel state. Anything else (a device list, an action's bare
   * result, another session's state) is ignored and leaves the session as it was.
   * @param {string} sessionId
   * @param {any} raw
   * @returns {boolean} Whether a state was applied.
   */
  function applyPanelState(sessionId, raw) {
    const sid = String(sessionId || "");
    const state = extractPanel(raw);
    if (!sid || !state) return false;
    // A state names its session. One meant for another session never lands on this one.
    if (typeof state.sessionID === "string" && state.sessionID && state.sessionID !== sid) return false;
    const entry = ensureSession(sid);
    if (!entry) return false;
    if (typeof state.rev === "number" && Number.isFinite(state.rev)) {
      // Events and responses travel apart and can overtake each other: never step back.
      if (state.rev < entry.lastRev) {
        // Older than what is held, unless the server started counting again. Its own
        // answer settles which: `fetchState` takes a lower revision when nothing overtook it.
        if (!entry.statePromise && isCurrent(entry)) void refreshState(sid);
        return false;
      }
      entry.lastRev = state.rev;
    }
    entry.stateAppliedSeq += 1;
    const wasAttached = entry.attached === true && !!entry.device;
    const prevDevice = entry.device;
    const prevDeviceId = prevDevice ? String(prevDevice.id || "") : "";
    const nextDevice = state.device && typeof state.device === "object" ? state.device : null;
    const nextDeviceId = nextDevice ? String(nextDevice.id || "") : "";
    const deviceChanged = nextDeviceId !== prevDeviceId;
    entry.attached = state.attached === true && !!nextDevice;
    entry.device = nextDevice;
    if (typeof state.activeFormFactor === "string" && state.activeFormFactor) {
      entry.activeFormFactor = state.activeFormFactor;
    }
    if (typeof state.agentAccess === "boolean") {
      entry.agentAccess = state.agentAccess;
    }
    entry.busy = state.busy && typeof state.busy === "object" ? state.busy : null;
    if (state.stream && typeof state.stream === "object") {
      entry.stream = state.stream;
    }
    if (Object.prototype.hasOwnProperty.call(state, "latestCrash")) {
      const crash = state.latestCrash && typeof state.latestCrash === "object" ? state.latestCrash : null;
      if (crash) {
        setLatestCrash(entry, crash);
      } else if (entry.latestCrash && !deviceChanged) {
        // Maybe cleared on the server (logcat clear, new lease), or maybe this response
        // was built before the crash reached us: confirm before hiding the banner.
        // A device change clears it below without asking.
        confirmCrashCleared(entry);
      }
    }
    if (typeof state.filmstripCount === "number") {
      entry.filmstripCount = state.filmstripCount;
    }
    if (state.tools && typeof state.tools === "object") {
      entry.tools = state.tools;
    }
    if (state.streamSettings && typeof state.streamSettings === "object") {
      entry.streamSettings = state.streamSettings;
    }
    const display = findDisplay(nextDevice);
    const displayKey = display
      ? `${nextDeviceId}|${display.width}x${display.height}|${display.rotation === undefined ? "" : display.rotation}`
      : "";
    if (displayKey !== entry.metaDisplayKey) {
      // The server's reading of the display changed: it is now the newest reading there is.
      entry.metaDisplayKey = displayKey;
      entry.metaDisplayAt = display ? env.System.Now() : 0;
    }
    if (deviceChanged) {
      entry.frameW = 0;
      entry.frameH = 0;
      entry.deviceWidth = 0;
      entry.deviceHeight = 0;
      clearFilmstripSelection(entry);
      cancelPointer(entry);
      entry.scrollPending = null;
      // Typing queued for the old device must not continue on the new one.
      entry.pendingType = null;
      entry.error = null;
      // What was read from the old device's display says nothing about this one.
      entry.liveDisplay = null;
      entry.staleProbe = null;
      if (!state.latestCrash) {
        entry.latestCrash = null;
        entry.crashDismissed = false;
      }
    }
    if (entry.attached && entry.logsDeviceId && entry.logsDeviceId !== nextDeviceId && entry.logs.length > 0) {
      // Another device's log is not this device's.
      entry.logs = [];
      entry.logsDeviceId = "";
      entry.logsVersion += 1;
    }
    // Only an explicit emulator boot counts; app launches and installs never do.
    const action = entry.busy ? String(entry.busy.action || "").toLowerCase() : "";
    if (entry.busy && BOOT_ACTIONS.includes(action)) {
      entry.booting = true;
    }
    const ready = entry.attached && entry.device && entry.device.state === "device";
    if (ready && !entry.busy) {
      entry.booting = false;
      entry.bootingAvd = "";
    }
    if (!entry.busy && !entry.attached) {
      entry.booting = false;
      entry.bootingAvd = "";
    }
    const switching = entry.switchingTo;
    if (entry.attached) {
      // `detachRequested` stays: a state still attached (the detach's own busy state, say)
      // can come before the detach itself. `detachDevice` and `cancelBoot` clear it.
      entry.reattach = null;
    } else if (wasAttached) {
      // Detached. Offer the way back, unless this panel asked for it or is moving on to
      // another device.
      const expected =
        entry.detachRequested === true || entry.booting === true || !!(switching && switching.pending);
      entry.reattach =
        expected || !prevDeviceId
          ? null
          : { id: prevDeviceId, name: String(prevDevice.name || prevDevice.serial || prevDeviceId) };
      entry.detachRequested = false;
    }
    const logsDue =
      entry.attached && (deviceChanged || !wasAttached) && entry.active === true && entry.mode === "logs";
    reconcileStreamSettings(entry);
    entry.uiVersion += 1;
    redraw();
    syncStream(entry);
    syncActiveSessions();
    // The log tab was open with no device to read: read the one that just arrived.
    if (logsDue) void loadLogcat(entry);
    return true;
  }

  /**
   * Applies an RPC answer's panel state to `entry`, unless its session was closed meanwhile.
   * @param {any} entry
   * @param {any} raw
   * @returns {boolean} Whether a state was applied.
   */
  function applyEntryState(entry, raw) {
    if (!isCurrent(entry)) return false;
    return applyPanelState(entry.sessionId, raw);
  }

  /**
   * Whether `panel` disagrees with what the session holds on anything the panel acts on.
   * @param {any} entry
   * @param {any} panel
   * @returns {boolean}
   */
  function panelDiffers(entry, panel) {
    const device = panel.device && typeof panel.device === "object" ? panel.device : null;
    const attached = panel.attached === true && !!device;
    if (attached !== (entry.attached === true)) return true;
    const held = entry.device;
    if ((device ? String(device.id || "") : "") !== (held ? String(held.id || "") : "")) return true;
    if ((device ? String(device.state || "") : "") !== (held ? String(held.state || "") : "")) return true;
    const busy = panel.busy && typeof panel.busy === "object" ? panel.busy : null;
    const busyKey = busy ? String(busy.opId || busy.action || "busy") : "";
    const heldBusyKey = entry.busy ? String(entry.busy.opId || entry.busy.action || "busy") : "";
    if (busyKey !== heldBusyKey) return true;
    if (typeof panel.agentAccess === "boolean" && panel.agentAccess !== entry.agentAccess) return true;
    return (
      typeof panel.activeFormFactor === "string" &&
      panel.activeFormFactor !== "" &&
      panel.activeFormFactor !== entry.activeFormFactor
    );
  }

  /**
   * Fetches the session's state and applies it unless a newer one was applied while the
   * request was on its way.
   * @param {any} entry
   * @param {boolean} followUp Whether this request follows an answer that came too late.
   * @returns {Promise<"applied" | "late" | "failed">}
   */
  async function fetchState(entry, followUp) {
    const seq = entry.stateAppliedSeq;
    try {
      const out = await env.rpc("state", { sessionID: entry.sessionId });
      if (!isCurrent(entry)) return "failed";
      const panel = extractPanel(out);
      if (!panel) return "failed";
      const hasRev = typeof panel.rev === "number" && Number.isFinite(panel.rev);
      if (entry.stateAppliedSeq === seq) {
        // Nothing was applied while this was on its way, so nothing held is newer. A lower
        // revision can then only mean the server started counting again.
        if (hasRev && panel.rev < entry.lastRev) entry.lastRev = -1;
        return applyPanelState(entry.sessionId, panel) ? "applied" : "failed";
      }
      if (hasRev) {
        // The revision tells which is newer: this answer, or what was applied meanwhile.
        applyPanelState(entry.sessionId, panel);
        return "applied";
      }
      // A state was applied while this one was on its way (an event, or an action's answer)
      // and nothing tells which is newer. What was applied stays. Ask once more only when
      // the two disagree on something the panel shows.
      return !followUp && panelDiffers(entry, panel) ? "late" : "applied";
    } catch (err) {
      entry.lastRefreshError = errorMessage(err);
      return "failed";
    } finally {
      entry.fetchingState = false;
    }
  }

  /**
   * Refreshes the session's panel state; concurrent calls share one request.
   * @param {string} sessionId
   * @param {boolean} [followUp] Internal: set on the one request that follows a late answer.
   * @returns {Promise<boolean>} Whether the session holds a fresh state.
   */
  function refreshState(sessionId, followUp) {
    const entry = ensureSession(sessionId);
    if (!entry) return Promise.resolve(false);
    if (entry.statePromise) return entry.statePromise;
    entry.fetchingState = true;
    /** @type {Promise<boolean>} */
    const promise = fetchState(entry, followUp === true).then((result) => {
      if (entry.statePromise === promise) entry.statePromise = null;
      if (result === "late" && isCurrent(entry)) return refreshState(entry.sessionId, true);
      return result === "applied";
    });
    entry.statePromise = promise;
    return promise;
  }

  /**
   * Forgets the state revisions seen so far: a server that restarted counts from the start.
   */
  function resetStateRevs() {
    for (const entry of bySession.values()) {
      entry.lastRev = -1;
    }
  }

  /**
   * Fetches the device and AVD lists. The answer is a list and nothing more: it is never
   * read as panel state, so it cannot attach or detach anything.
   * @param {any} entry
   * @param {boolean} force
   * @returns {Promise<boolean>}
   */
  async function fetchDevices(entry, force) {
    const sessionId = entry.sessionId;
    try {
      const out = await env.rpc("devices", { sessionID: sessionId, refresh: force });
      if (Array.isArray(out)) {
        entry.devices = out;
      } else if (out && typeof out === "object") {
        const devices = findArray(out, ["devices", "items"]);
        const avds = findArray(out, ["avds"]);
        if (devices) entry.devices = devices;
        if (avds) entry.avds = avds;
        if (out.tools && typeof out.tools === "object" && !Array.isArray(out.tools)) {
          entry.serverTools = out.tools;
        }
        if (Object.prototype.hasOwnProperty.call(out, "activeDeviceId")) {
          const listed = typeof out.activeDeviceId === "string" && out.activeDeviceId ? out.activeDeviceId : null;
          const held = entry.attached && entry.device ? entry.device.id : null;
          // The list and the panel disagree on what is attached: ask for the state itself.
          if (listed !== held && isCurrent(entry)) void refreshState(sessionId);
        }
      }
      entry.lastDevicesAt = env.System.Now();
      entry.lastRefreshError = "";
      return true;
    } catch (err) {
      entry.lastRefreshError = errorMessage(err);
      return false;
    } finally {
      // A forced refresh waiting for this one keeps the list marked as loading.
      entry.loadingDevices = entry.devicesForceQueued === true;
      entry.uiVersion += 1;
      redraw();
    }
  }

  /**
   * Refreshes the device and AVD lists; concurrent calls share one request. A forced
   * refresh asked for while an unforced one runs is run right after it.
   * @param {string} sessionId
   * @param {boolean} [force]
   * @returns {Promise<boolean>} Whether the lists are fresh.
   */
  function refreshDevices(sessionId, force) {
    const entry = ensureSession(sessionId);
    if (!entry) return Promise.resolve(false);
    const forced = force === true;
    if (entry.devicesPromise) {
      if (forced && !entry.devicesForced) entry.devicesForceQueued = true;
      return entry.devicesPromise;
    }
    const now = env.System.Now();
    // lastDevicesAt only moves on success, so a throttled call reports fresh lists.
    if (!forced && now - entry.lastDevicesAt < 1500) return Promise.resolve(true);
    entry.loadingDevices = true;
    entry.devicesForced = forced;
    entry.uiVersion += 1;
    redraw();
    /** @type {Promise<boolean>} */
    const promise = fetchDevices(entry, forced).then((ok) => {
      if (entry.devicesPromise === promise) entry.devicesPromise = null;
      if (entry.devicesForceQueued) {
        entry.devicesForceQueued = false;
        if (isCurrent(entry)) return refreshDevices(entry.sessionId, true);
        entry.loadingDevices = false;
      }
      return ok;
    });
    entry.devicesPromise = promise;
    return promise;
  }

  /**
   * @param {boolean} [force]
   * @returns {Promise<boolean>} Whether every refresh succeeded.
   */
  async function refreshAll(force) {
    const adb = localAdb();
    if (adb) void adb.refresh(force === true);
    /** @type {Promise<boolean>[]} */
    const jobs = [];
    for (const entry of bySession.values()) {
      jobs.push(refreshState(entry.sessionId));
      if (entry.active || force === true) jobs.push(refreshDevices(entry.sessionId, force === true));
    }
    const results = await Promise.all(jobs);
    return results.every(Boolean);
  }

  /**
   * @param {any} entry
   * @param {string} id
   * @returns {any | null}
   */
  function findFilmstripItem(entry, id) {
    if (!entry || !id) return null;
    for (const item of entry.filmstrip) {
      if (item.id === id) return item;
    }
    return null;
  }

  /**
   * @param {any} entry
   * @param {string} id
   */
  function releaseFilmstripImage(entry, id) {
    const slot = entry.filmstripImages.get(id);
    if (!slot) return;
    entry.filmstripImages.delete(id);
    releaseImage(slot.image);
  }

  /**
   * Releases every decoded filmstrip image of a session, except `keepId` when given.
   * In-flight loads notice their slot is gone and release what they decode.
   * @param {any} entry
   * @param {string | null} [keepId]
   */
  function releaseImages(entry, keepId) {
    if (!entry || !entry.filmstripImages) return;
    for (const id of Array.from(entry.filmstripImages.keys())) {
      if (keepId && id === keepId) continue;
      releaseFilmstripImage(entry, id);
    }
  }

  /**
   * @param {any} entry
   */
  function clearFilmstripSelection(entry) {
    const prev = entry.selectedFilmstripId;
    if (!prev) return;
    entry.selectedFilmstripId = null;
    // Without the tray, nothing else shows the previewed frame.
    if (!entry.filmstripOpen) releaseFilmstripImage(entry, prev);
  }

  /**
   * @param {any} entry
   */
  function pruneFilmstripImages(entry) {
    const aliveIds = new Set();
    for (const item of entry.filmstrip) aliveIds.add(item.id);
    for (const id of Array.from(entry.filmstripImages.keys())) {
      if (!aliveIds.has(id)) releaseFilmstripImage(entry, id);
    }
    if (entry.selectedFilmstripId && !aliveIds.has(entry.selectedFilmstripId)) {
      entry.selectedFilmstripId = null;
    }
  }

  /**
   * Loads the filmstrip metadata list. Images are fetched per entry on demand.
   * @param {any} entry
   * @returns {Promise<void>}
   */
  async function loadFilmstrip(entry) {
    if (!entry || entry.loadingFilmstrip || disposed) return;
    entry.loadingFilmstrip = true;
    try {
      const out = await env.rpc("filmstrip", {
        sessionID: entry.sessionId,
        action: "list",
        includeData: false,
      });
      const list = findArray(out, ["entries", "filmstrip", "items"]);
      let count;
      if (out && typeof out === "object" && !Array.isArray(out)) {
        if (typeof out.count === "number") count = out.count;
        else if (out.filmstrip && typeof out.filmstrip === "object" && typeof out.filmstrip.count === "number") {
          count = out.filmstrip.count;
        }
      }
      if (list && !disposed) {
        const now = env.System.Now();
        /** @type {any[]} */
        const normalized = [];
        for (const raw of list) {
          const item = normalizeFilmstripEntry(raw, entry.sessionId, now);
          if (!item) continue;
          // Never keep encoded images on list items; the image cache holds what is shown.
          item.dataBase64 = "";
          normalized.push(item);
        }
        entry.filmstrip = normalized.slice(-FILMSTRIP_LIMIT);
        entry.filmstripCount = typeof count === "number" ? count : entry.filmstrip.length;
        pruneFilmstripImages(entry);
        entry.uiVersion += 1;
        redraw();
      }
    } catch {
      // filmstrip is best-effort
    } finally {
      entry.loadingFilmstrip = false;
    }
  }

  /**
   * Fetches one filmstrip entry's encoded image from the server.
   * @param {any} entry
   * @param {string} id
   * @returns {Promise<{ data: string, mime: string }>}
   */
  async function fetchFilmstripData(entry, id) {
    const out = await env.rpc("filmstrip", { sessionID: entry.sessionId, action: "get", entryId: id });
    return extractFilmstripData(out);
  }

  /**
   * Fetches and decodes one filmstrip image off the render path. Concurrent calls for
   * the same entry share the slot; a failed entry is retried only with `retry`.
   * @param {any} entry
   * @param {any} item
   * @param {{ data?: string, retry?: boolean }} [opts]
   * @returns {Promise<ImageId | null>}
   */
  async function ensureFilmstripImage(entry, item, opts) {
    if (!entry || !item || !item.id || disposed) return null;
    const existing = entry.filmstripImages.get(item.id);
    if (existing && existing.status !== "failed") return existing.image;
    if (existing && !(opts && opts.retry)) return null;
    /** @type {{ image: ImageId | null, status: "loading" | "ready" | "failed" }} */
    const slot = { image: null, status: "loading" };
    entry.filmstripImages.set(item.id, slot);
    entry.filmstripLoads += 1;
    const current = () => !disposed && entry.filmstripImages.get(item.id) === slot;
    try {
      let data = opts && typeof opts.data === "string" ? opts.data : "";
      if (!data) data = (await fetchFilmstripData(entry, item.id)).data;
      if (!current()) return null;
      const bytes = data ? await base64ToBytesAsync(data) : new Uint8Array(0);
      if (!current()) return null;
      /** @type {ImageId | null} */
      let image = null;
      if (bytes.length > 0) {
        try {
          image = env.Images.FromEncoded(bytes) || null;
        } catch {
          image = null;
        }
      }
      if (!current()) {
        releaseImage(image);
        return null;
      }
      slot.image = image;
      slot.status = image ? "ready" : "failed";
      return image;
    } catch {
      if (current()) slot.status = "failed";
      return null;
    } finally {
      entry.filmstripLoads = Math.max(0, entry.filmstripLoads - 1);
      if (!disposed) {
        entry.uiVersion += 1;
        redraw();
      }
    }
  }

  /**
   * Whether any of `ids` still needs its image fetched. Side-effect free.
   * @param {any} entry
   * @param {string[]} ids
   * @returns {boolean}
   */
  function needsFilmstripImages(entry, ids) {
    if (!entry || disposed) return false;
    for (const id of ids) {
      if (!entry.filmstripImages.has(id) && findFilmstripItem(entry, id)) return true;
    }
    return false;
  }

  /**
   * Starts fetching the images for `ids` (most wanted first), at most
   * FILMSTRIP_IMAGE_CONCURRENCY at a time, and releases decoded images nobody shows.
   * @param {any} entry
   * @param {string[]} ids
   */
  function loadFilmstripImages(entry, ids) {
    if (!entry || disposed) return;
    const wanted = new Set(ids);
    if (entry.selectedFilmstripId) wanted.add(entry.selectedFilmstripId);
    if (entry.filmstripImages.size > FILMSTRIP_IMAGE_CACHE) {
      for (const [id, slot] of Array.from(entry.filmstripImages.entries())) {
        if (entry.filmstripImages.size <= FILMSTRIP_IMAGE_CACHE) break;
        if (!wanted.has(id) && slot.status !== "loading") releaseFilmstripImage(entry, id);
      }
    }
    for (const id of ids) {
      if (entry.filmstripLoads >= FILMSTRIP_IMAGE_CONCURRENCY) break;
      if (entry.filmstripImages.has(id)) continue;
      const item = findFilmstripItem(entry, id);
      if (item) void ensureFilmstripImage(entry, item);
    }
  }

  /**
   * Called from a render: schedules `loadFilmstripImages` after the render when any of
   * `ids` lacks an image. It never fetches or decodes during the render itself.
   * @param {any} entry
   * @param {string[]} ids
   */
  function requestFilmstripImages(entry, ids) {
    if (!entry || entry.filmstripRequestQueued || ids.length === 0) return;
    if (entry.filmstripLoads >= FILMSTRIP_IMAGE_CONCURRENCY) return;
    if (!needsFilmstripImages(entry, ids)) return;
    entry.filmstripRequestQueued = true;
    const wantedIds = ids.slice();
    task.defer(() => {
      entry.filmstripRequestQueued = false;
      loadFilmstripImages(entry, wantedIds);
    });
  }

  /**
   * The decoded image of a filmstrip entry, if already loaded. Safe in a render.
   * @param {any} entry
   * @param {string | null} id
   * @returns {ImageId | null}
   */
  function peekFilmstripImage(entry, id) {
    if (!entry || !id) return null;
    const slot = entry.filmstripImages.get(id);
    return slot && slot.image ? slot.image : null;
  }

  /**
   * Where a filmstrip entry's image stands. Safe in a render.
   * @param {any} entry
   * @param {string | null} id
   * @returns {"idle" | "loading" | "ready" | "failed"}
   */
  function peekFilmstripStatus(entry, id) {
    if (!entry || !id) return "idle";
    const slot = entry.filmstripImages.get(id);
    return slot ? slot.status : "idle";
  }

  /**
   * The previewed frame's image, if already loaded. Safe in a render.
   * @param {any} entry
   * @returns {ImageId | null}
   */
  function peekPreviewImage(entry) {
    return entry ? peekFilmstripImage(entry, entry.selectedFilmstripId) : null;
  }

  /**
   * @param {any} entry
   * @returns {any | null}
   */
  function selectedFilmstripEntry(entry) {
    if (!entry || !entry.selectedFilmstripId) return null;
    return findFilmstripItem(entry, entry.selectedFilmstripId);
  }

  /**
   * @param {any} entry
   * @param {string | null} id
   */
  function selectFilmstrip(entry, id) {
    const next = typeof id === "string" && id ? id : null;
    if (entry.selectedFilmstripId === next) return;
    if (next) {
      entry.selectedFilmstripId = next;
      const item = findFilmstripItem(entry, next);
      if (item) void ensureFilmstripImage(entry, item, { retry: true });
    } else {
      clearFilmstripSelection(entry);
    }
    entry.uiVersion += 1;
    syncStream(entry);
    redraw();
  }

  /**
   * @param {any} entry
   * @returns {Promise<boolean>}
   */
  async function clearFilmstrip(entry) {
    try {
      await env.rpc("filmstrip", { sessionID: entry.sessionId, action: "clear" });
    } catch (err) {
      env.Toast.Error(env.I18n.T("toast.error.title"), errorMessage(err));
      return false;
    }
    releaseImages(entry);
    entry.filmstrip = [];
    entry.filmstripCount = 0;
    entry.selectedFilmstripId = null;
    entry.uiVersion += 1;
    syncStream(entry);
    redraw();
    return true;
  }

  /**
   * @param {string} sessionId
   * @param {any} payload
   */
  function pushFilmstripEvent(sessionId, payload) {
    const entry = ensureSession(sessionId);
    if (!entry) return;
    const data = payload && typeof payload === "object" ? payload : {};
    if (typeof data.count === "number") {
      entry.filmstripCount = data.count;
    }
    const latest = data.latest && typeof data.latest === "object" ? data.latest : null;
    if (latest) {
      const item = normalizeFilmstripEntry(latest, sessionId, env.System.Now());
      if (item) {
        const encoded = item.dataBase64;
        item.dataBase64 = "";
        entry.filmstrip = entry.filmstrip
          .filter((/** @type {any} */ f) => f.id !== item.id)
          .concat([item])
          .slice(-FILMSTRIP_LIMIT);
        if (entry.filmstripCount < entry.filmstrip.length) entry.filmstripCount = entry.filmstrip.length;
        pruneFilmstripImages(entry);
        // Older servers still send the image: decode it now only if the tray shows it.
        if (encoded && entry.active && entry.mode === "screen" && entry.filmstripOpen) {
          void ensureFilmstripImage(entry, item, { data: encoded });
        }
      }
    } else if (typeof data.count === "number" && data.count === 0 && entry.filmstrip.length > 0) {
      releaseImages(entry);
      entry.filmstrip = [];
      entry.selectedFilmstripId = null;
      syncStream(entry);
    }
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * @param {any} entry
   * @returns {Promise<void>}
   */
  async function loadApks(entry) {
    if (!entry || entry.loadingApks || disposed) return;
    entry.loadingApks = true;
    entry.uiVersion += 1;
    redraw();
    try {
      /** @type {Record<string, any>} */
      const input = { sessionID: entry.sessionId, action: "list" };
      if (entry.directory) input.directory = entry.directory;
      const out = await env.rpc("apk", input);
      const list = findArray(out, ["apks", "candidates", "files", "items"]);
      entry.apks = Array.isArray(list) ? list.filter((/** @type {any} */ a) => a && typeof a === "object") : [];
      entry.lastRefreshError = "";
    } catch (err) {
      entry.lastRefreshError = errorMessage(err);
    } finally {
      entry.loadingApks = false;
      entry.uiVersion += 1;
      redraw();
    }
  }

  /**
   * @param {any} entry
   * @param {string} path
   * @param {boolean} launch
   * @returns {Promise<any>}
   */
  async function installApk(entry, path, launch) {
    entry.installingPath = path;
    entry.uiVersion += 1;
    redraw();
    try {
      const out = await env.rpc("apk", {
        sessionID: entry.sessionId,
        action: "install",
        path,
        latest: false,
        launch: launch === true,
      });
      if (!applyEntryState(entry, out) && isCurrent(entry)) void refreshState(entry.sessionId);
      return out;
    } finally {
      entry.installingPath = "";
      entry.uiVersion += 1;
      redraw();
    }
  }

  /**
   * @param {any} entry
   * @returns {Promise<void>}
   */
  async function loadLogcat(entry) {
    if (!entry || entry.loadingLogs || disposed) return;
    // Without a device there is no log to read: ask the server nothing and show none.
    if (!entry.attached || !entry.device) return;
    const deviceId = String(entry.device.id || "");
    /** Whether the session moved to another device while this read ran. */
    let moved = false;
    entry.loadingLogs = true;
    entry.uiVersion += 1;
    redraw();
    try {
      let out = null;
      let lastErr = null;
      for (const action of ["recent", "list", "tail", "dump"]) {
        // The device can leave while an earlier read is refused: ask nothing without one.
        if (!entry.attached || !entry.device) return;
        try {
          out = await env.rpc("logcat", { sessionID: entry.sessionId, action, tail: 400 });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const code = errorCode(err);
          const msg = errorMessage(err);
          if (code === "INVALID_ARGUMENT" || /action|unknown|invalid|unsupported/i.test(msg)) {
            continue;
          }
          throw err;
        }
      }
      if (lastErr) throw lastErr;
      // A read that finished after the session moved to another device (or lost it, or was
      // closed) is that device's log, not this one's.
      if (!isCurrent(entry) || !entry.attached || !entry.device || String(entry.device.id || "") !== deviceId) {
        moved = isCurrent(entry);
        return;
      }
      const list = findArray(out, ["entries", "lines", "logs"]);
      if (out && typeof out === "object" && !Array.isArray(out)) {
        if (out.crash && typeof out.crash === "object") applyCrash(entry.sessionId, out.crash);
        if (Array.isArray(out.crashes) && out.crashes.length > 0) {
          applyCrash(entry.sessionId, out.crashes[out.crashes.length - 1]);
        }
      }
      /** @type {any[]} */
      const entries = [];
      if (Array.isArray(list)) {
        for (let i = 0; i < list.length; i += 1) {
          const raw = list[i];
          if (!raw || typeof raw !== "object") continue;
          const level = typeof raw.level === "string" && ["V", "D", "I", "W", "E", "F"].includes(raw.level)
            ? raw.level
            : "I";
          entries.push({
            id: String(raw.id || `log-${i}`),
            timestamp: typeof raw.timestamp === "string" ? raw.timestamp : "",
            pid: typeof raw.pid === "number" ? raw.pid : 0,
            tid: typeof raw.tid === "number" ? raw.tid : 0,
            level,
            tag: typeof raw.tag === "string" ? raw.tag : "",
            message: typeof raw.message === "string" ? raw.message : "",
            raw: typeof raw.raw === "string" ? raw.raw : `${raw.tag || ""}: ${raw.message || ""}`,
          });
        }
      }
      entry.logs = entries;
      entry.logsDeviceId = deviceId;
      entry.logsVersion += 1;
      entry.lastRefreshError = "";
    } catch (err) {
      entry.lastRefreshError = errorMessage(err);
    } finally {
      entry.loadingLogs = false;
      entry.uiVersion += 1;
      redraw();
      // The read in flight kept the new device's own read from starting: start it now.
      if (moved && entry.attached && entry.device && entry.active === true && entry.mode === "logs") {
        void loadLogcat(entry);
      }
    }
  }

  /**
   * @param {any} entry
   * @returns {Promise<boolean>}
   */
  async function clearLogcat(entry) {
    try {
      // Only an attached device has a log on the server to clear.
      if (entry.attached && entry.device) {
        await env.rpc("logcat", { sessionID: entry.sessionId, action: "clear" });
      }
      entry.logs = [];
      entry.logsVersion += 1;
      entry.uiVersion += 1;
      redraw();
      return true;
    } catch (err) {
      env.Toast.Error(env.I18n.T("toast.error.title"), errorMessage(err));
      return false;
    }
  }

  /**
   * @param {any} entry
   * @param {string} level
   */
  function setLogLevel(entry, level) {
    if (entry.logLevel === level) return;
    entry.logLevel = level;
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * @param {any} entry
   * @param {boolean} only
   */
  function setCrashOnly(entry, only) {
    const next = only === true;
    if (entry.crashOnly === next) return;
    entry.crashOnly = next;
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * Stores the latest crash. A dismissed banner comes back only for a different crash.
   * @param {any} entry
   * @param {any} crash
   */
  function setLatestCrash(entry, crash) {
    const isNew = !entry.latestCrash || entry.latestCrash.id !== crash.id;
    entry.latestCrash = crash;
    if (isNew) entry.crashDismissed = false;
  }

  /**
   * A state response reported no crash while one is shown. A response the server built
   * before the crash event reached us says the same, so ask again with a fresh request and
   * clear the banner only if that answer agrees and the same crash is still shown.
   * @param {any} entry
   */
  function confirmCrashCleared(entry) {
    const id = String(entry.latestCrash.id || "");
    if (entry.crashClearCheck === id) return;
    entry.crashClearCheck = id;
    void (async () => {
      let cleared = false;
      try {
        // Not refreshState: an in-flight request may predate the crash too.
        const out = await env.rpc("state", { sessionID: entry.sessionId });
        const panel = extractPanel(out);
        cleared =
          !!panel && Object.prototype.hasOwnProperty.call(panel, "latestCrash") && !panel.latestCrash;
      } catch {
        cleared = false;
      }
      if (!isCurrent(entry) || entry.crashClearCheck !== id) return;
      entry.crashClearCheck = null;
      if (cleared && entry.latestCrash && String(entry.latestCrash.id || "") === id) {
        entry.latestCrash = null;
        entry.crashDismissed = false;
        entry.uiVersion += 1;
        redraw();
      }
    })();
  }

  /**
   * @param {string} sessionId
   * @param {any} crash
   */
  function applyCrash(sessionId, crash) {
    const entry = ensureSession(sessionId);
    if (!entry || !crash || typeof crash !== "object") return;
    setLatestCrash(entry, crash);
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * @param {any} entry
   */
  function dismissCrash(entry) {
    if (entry.crashDismissed) return;
    entry.crashDismissed = true;
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * Redraws the trails when the next of them starts to fade or is gone, dropping those
   * that are gone. `sweeps` bounds the redraws one trail can cause.
   * @param {any} entry
   * @param {number} [sweeps]
   */
  function scheduleTrailSweep(entry, sweeps) {
    if (entry.trailTask) {
      try {
        task.cancel(entry.trailTask);
      } catch {
        // already fired
      }
      entry.trailTask = null;
    }
    if (disposed || entry.trails.length === 0) return;
    const left = typeof sweeps === "number" ? sweeps : 4;
    const now = env.System.Now();
    let wait = TRAIL_LIFETIME_MS;
    for (const trail of entry.trails) {
      const age = now - (trail.at || 0);
      const next = age < TRAIL_FADE_MS ? TRAIL_FADE_MS - age : TRAIL_LIFETIME_MS - age;
      if (next < wait) wait = next;
    }
    entry.trailTask = task.delay(Math.max(40, wait + 30) / 1000, () => {
      entry.trailTask = null;
      if (disposed) return;
      const t = env.System.Now();
      entry.trails =
        left <= 1
          ? []
          : entry.trails.filter((/** @type {any} */ tr) => t - (tr.at || 0) <= TRAIL_LIFETIME_MS);
      entry.uiVersion += 1;
      redraw();
      scheduleTrailSweep(entry, left - 1);
    });
  }

  /**
   * @param {any} entry
   * @param {string} id
   */
  function rememberTrailId(entry, id) {
    entry.trailIds.push(id);
    if (entry.trailIds.length > TRAIL_ID_MEMORY) {
      entry.trailIds.splice(0, entry.trailIds.length - TRAIL_ID_MEMORY);
    }
  }

  /**
   * Draws a trail and schedules its fading.
   * @param {any} entry
   * @param {any} item
   */
  function addTrail(entry, item) {
    const now = env.System.Now();
    rememberTrailId(entry, item.id);
    entry.trails = entry.trails
      .filter((/** @type {any} */ t) => now - (t.at || 0) <= TRAIL_LIFETIME_MS)
      .concat([item])
      .slice(-24);
    scheduleTrailSweep(entry);
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * Whether a human trail reported by the server is the echo of a gesture this panel made
   * and already drew. Each gesture answers for one echo of its family.
   * @param {any} entry
   * @param {string} family
   * @param {number} now
   * @returns {boolean}
   */
  function takeTrailEcho(entry, family, now) {
    entry.trailMarks = entry.trailMarks.filter((/** @type {any} */ m) => m.until > now);
    const index = entry.trailMarks.findIndex((/** @type {any} */ m) => m.family === family);
    if (index < 0) return false;
    entry.trailMarks.splice(index, 1);
    return true;
  }

  /**
   * Draws a touch trail the server reported. A trail is drawn once however often it is
   * delivered, and the server's report of a gesture made on this panel within the last
   * 1.5 s is skipped: the panel drew that one when it was made.
   * @param {string} sessionId
   * @param {any} trail
   */
  function pushTrail(sessionId, trail) {
    const entry = ensureSession(sessionId);
    if (!entry || !trail || typeof trail !== "object") return;
    const current = env.System.Now();
    const kind =
      trail.kind === "swipe" || trail.kind === "long-press" || trail.kind === "key" ? trail.kind : "tap";
    const actor = trail.actor === "human" ? "human" : "agent";
    let id = typeof trail.id === "string" ? trail.id : "";
    if (id) {
      if (entry.trailIds.includes(id)) return;
    } else {
      trailCounter += 1;
      id = `trail-${current}-${trailCounter}`;
    }
    if (actor === "human" && takeTrailEcho(entry, kind === "swipe" ? "swipe" : kind === "key" ? "key" : "press", current)) {
      rememberTrailId(entry, id);
      return;
    }
    /** @type {any} */
    const item = {
      id,
      sessionID: sessionId,
      deviceId: typeof trail.deviceId === "string" ? trail.deviceId : "",
      kind,
      actor,
      nx: typeof trail.nx === "number" ? clamp(trail.nx, 0, 1) : 0.5,
      ny: typeof trail.ny === "number" ? clamp(trail.ny, 0, 1) : 0.5,
      at: current,
    };
    if (typeof trail.nx2 === "number") item.nx2 = clamp(trail.nx2, 0, 1);
    if (typeof trail.ny2 === "number") item.ny2 = clamp(trail.ny2, 0, 1);
    if (typeof trail.label === "string" && trail.label) item.label = trail.label;
    if (typeof trail.durationMs === "number") item.durationMs = trail.durationMs;
    addTrail(entry, item);
  }

  /**
   * Reads the attached device's display again, after `inputSize` found the last reading at
   * odds with the live frame: from the device itself when local ADB reaches it, else
   * through the server.
   * @param {any} entry
   * @param {{ key: string, at: number, waitMs: number, attempts: number, running: boolean, queued: boolean }} probe
   * @returns {Promise<void>}
   */
  async function runDisplayProbe(entry, probe) {
    if (!isCurrent(entry) || entry.staleProbe !== probe || !entry.attached || !entry.device) return;
    const device = entry.device;
    const deviceId = String(device.id || "");
    const serial = String(device.serial || (device.key && device.key.serial) || "");
    probe.running = true;
    probe.at = env.System.Now();
    probe.attempts += 1;
    // The longer the two stay at odds, the less often the device is asked.
    probe.waitMs = Math.min(STALE_PROBE_MAX_MS, probe.waitMs * 2);
    try {
      const adb = localAdb();
      if (serial && adb && typeof adb.reprobe === "function" && canUseLocalInput(entry)) {
        const out = await adb.reprobe(serial);
        if (!isCurrent(entry) || !entry.device || String(entry.device.id || "") !== deviceId) return;
        let display = findDisplay(out);
        if (!display && typeof adb.cachedDevices === "function") {
          const cached = adb.cachedDevices().find((/** @type {any} */ d) => d && d.serial === serial);
          display = findDisplay(cached);
        }
        if (display) {
          entry.liveDisplay = { ...display, at: env.System.Now() };
          entry.uiVersion += 1;
          redraw();
        }
        return;
      }
      // A second miss means the server answers from its cache: have it read the device again.
      if (probe.attempts > 1) await refreshDevices(entry.sessionId, true);
      if (isCurrent(entry)) await refreshState(entry.sessionId);
    } catch {
      // a failed read is tried again after the wait
    } finally {
      probe.running = false;
    }
  }

  /**
   * Asks for a fresh reading of the display, at most once per STALE_PROBE_BASE_MS and less
   * often while the same disagreement lasts. Safe in a render: the reading starts after it.
   * @param {any} entry
   * @param {string} key What disagrees: device, metadata size and frame size.
   */
  function requestDisplayProbe(entry, key) {
    if (disposed || !entry.attached || !entry.device) return;
    let probe = entry.staleProbe;
    if (!probe || probe.key !== key) {
      probe = { key, at: 0, waitMs: STALE_PROBE_BASE_MS, attempts: 0, running: false, queued: false };
      entry.staleProbe = probe;
    }
    if (probe.running || probe.queued) return;
    if (probe.at > 0 && env.System.Now() - probe.at < probe.waitMs) return;
    probe.queued = true;
    const queued = probe;
    task.defer(() => {
      queued.queued = false;
      void runDisplayProbe(entry, queued);
    });
  }

  /**
   * The size the device bezel is drawn for: the live frame's whenever one is on screen, so
   * a rotation or a fold reshapes the bezel with the picture; else the display's known size.
   * @param {any} entry
   * @returns {{ width: number, height: number }}
   */
  function bezelSize(entry) {
    if (entry && entry.frameW > 0 && entry.frameH > 0) {
      return { width: entry.frameW, height: entry.frameH };
    }
    const size = inputSize(entry);
    return { width: size.width, height: size.height };
  }

  /**
   * The pixel space taps and swipes are sent in. Device metadata gives the size but lags a
   * rotation or a fold; the live frame never lags but is scaled down. `resolveInputSpace`
   * settles the two, and when it finds the metadata out of date (`stale`) a fresh reading
   * of the display is asked for.
   * @param {any} entry
   * @returns {InputSize}
   */
  function inputSize(entry) {
    if (!entry) return { width: 1080, height: 2400, stale: false };
    const frame = entry.frameW > 0 && entry.frameH > 0 ? { width: entry.frameW, height: entry.frameH } : null;
    const meta = findDisplay(entry.device);
    const live = entry.liveDisplay && entry.liveDisplay.width > 0 && entry.liveDisplay.height > 0 ? entry.liveDisplay : null;
    let full =
      entry.deviceWidth > 0 && entry.deviceHeight > 0
        ? { width: entry.deviceWidth, height: entry.deviceHeight }
        : null;
    if (full && frame && full.width === frame.width && full.height === frame.height) {
      // A stream that reports no device size gives the frame's own. That is no device size
      // when the frame is plainly scaled down from the display: taps sent in it would land
      // at a fraction of the distance. A full-size frame (local capture) still counts.
      const known = live || meta;
      const knownLong = known ? Math.max(known.width, known.height) : 0;
      if (knownLong > 0 && Math.max(frame.width, frame.height) < knownLong * 0.75) full = null;
    }
    // The newer reading leads; the older one is heard only when the newer is at odds with the frame.
    const liveLeads = !!live && (!meta || live.at >= (entry.metaDisplayAt || 0));
    const first = liveLeads ? live : meta;
    const second = liveLeads ? meta : live;
    let space = resolveInputSpace(first, frame, full);
    if (space.stale && second) {
      const other = resolveInputSpace(second, frame, full);
      if (!other.stale) space = other;
    }
    if (space.stale && frame && entry.attached && entry.device) {
      requestDisplayProbe(
        entry,
        `${entry.device.id}|${first ? `${first.width}x${first.height}` : "none"}|${frame.width}x${frame.height}`,
      );
    }
    return space;
  }

  /**
   * @param {any} entry
   * @returns {{ width: number, height: number }}
   */
  function displaySize(entry) {
    const size = inputSize(entry);
    return { width: size.width, height: size.height };
  }

  /**
   * @param {any} entry
   * @returns {boolean}
   */
  function canUseLocalInput(entry) {
    const adb = localAdb();
    if (!adb || !adb.isAvailable() || !entry || !entry.device) return false;
    const dev = entry.device;
    if (dev.source === "desktop") {
      return !!(dev.key && dev.key.hostId === adb.bridgeId());
    }
    if (dev.source === "server" && env.isLocalServer()) return true;
    return false;
  }

  /**
   * @param {any} entry
   * @param {string} kind
   * @param {Record<string, any>} params
   * @returns {any}
   */
  function buildHumanTrail(entry, kind, params) {
    const size = inputSize(entry);
    const w = size.width || 1;
    const h = size.height || 1;
    trailCounter += 1;
    /** @type {any} */
    const trail = {
      id: `human-${env.System.Now()}-${trailCounter}`,
      sessionID: entry.sessionId,
      deviceId: entry.device ? entry.device.id : "",
      kind: kind === "swipe" ? "swipe" : kind === "longPress" || kind === "long-press" ? "long-press" : "tap",
      actor: "human",
      nx: clamp((Number(params && (params.x !== undefined ? params.x : params.x2)) || 0) / w, 0, 1),
      ny: clamp((Number(params && (params.y !== undefined ? params.y : params.y2)) || 0) / h, 0, 1),
      at: env.System.Now(),
    };
    if (kind === "swipe") {
      trail.nx = clamp((Number(params.x1) || 0) / w, 0, 1);
      trail.ny = clamp((Number(params.y1) || 0) / h, 0, 1);
      trail.nx2 = clamp((Number(params.x2) || 0) / w, 0, 1);
      trail.ny2 = clamp((Number(params.y2) || 0) / h, 0, 1);
      if (typeof params.durationMs === "number") trail.durationMs = params.durationMs;
    }
    return trail;
  }

  /**
   * Runs one human gesture or key now: direct local ADB when possible, else the action RPC.
   * Skips quietly when the device it was queued for is gone.
   * @param {any} entry
   * @param {string} deviceId
   * @param {string} kind
   * @param {Record<string, any>} params
   * @param {any} trail
   * @returns {Promise<any>}
   */
  async function executeHumanInput(entry, deviceId, kind, params, trail) {
    if (disposed || !entry.attached || !entry.device || entry.device.id !== deviceId) {
      return { ok: false, skipped: true };
    }
    if (canUseLocalInput(entry)) {
      const dev = entry.device;
      const serial = dev.serial || (dev.key && dev.key.serial) || "";
      const adb = localAdb();
      await adb.input(serial, kind, params);
      // A turned display is worth reading again at once.
      if (kind === "rotate") entry.staleProbe = null;
      if (trail && dev.source === "desktop" && adb.bridgeStatus().registered) {
        adb.postBridgeEvent({
          sessionID: entry.sessionId,
          deviceSerial: serial,
          kind: "touch",
          trail,
        });
      }
      return { ok: true };
    }
    return runAction(entry, kind, params);
  }

  /**
   * Chains `job` behind the session's earlier human inputs so they reach the device in
   * order. The chain itself never rejects; the returned promise carries the job's result.
   * @param {any} entry
   * @param {() => Promise<any>} job
   * @returns {Promise<any>}
   */
  function enqueueHumanInput(entry, job) {
    entry.inputDepth += 1;
    const result = entry.inputTail.then(async () => {
      try {
        return await job();
      } finally {
        entry.inputDepth = Math.max(0, entry.inputDepth - 1);
      }
    });
    entry.inputTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Queues a human gesture, key or text. Inputs run one at a time in the order they were
   * made, and text typed while earlier input is still running is merged into one `type`
   * call, so fast keystrokes never arrive out of order.
   * @param {any} entry
   * @param {string} kind
   * @param {Record<string, any>} params
   * @returns {Promise<any>}
   */
  function performHumanInput(entry, kind, params) {
    if (!entry || !entry.device || !entry.attached) {
      return Promise.reject(
        makeRpcError(env.I18n.T("error.noDeviceAttached"), "DEVICE_NOT_ATTACHED", 0, false, undefined),
      );
    }
    const inputParams = params || {};
    const deviceId = String(entry.device.id || "");
    const plainText =
      kind === "type" &&
      typeof inputParams.text === "string" &&
      Object.keys(inputParams).every((key) => key === "text");
    if (plainText) {
      const pending = entry.pendingType;
      if (pending && !pending.started && pending.deviceId === deviceId && pending.promise) {
        pending.text += inputParams.text;
        return pending.promise;
      }
    } else {
      // Anything else ends the run of text that later keystrokes may join.
      entry.pendingType = null;
    }
    if (entry.inputDepth >= INPUT_QUEUE_LIMIT) {
      return Promise.resolve({ ok: false, dropped: true });
    }
    if (plainText) {
      /** @type {{ deviceId: string, text: string, started: boolean, promise: Promise<any> | null }} */
      const op = { deviceId, text: inputParams.text, started: false, promise: null };
      entry.pendingType = op;
      op.promise = enqueueHumanInput(entry, () => {
        op.started = true;
        if (entry.pendingType === op) entry.pendingType = null;
        return executeHumanInput(entry, deviceId, "type", { text: op.text }, null);
      });
      return op.promise;
    }
    /** @type {any} */
    let trail = null;
    /** @type {{ family: string, until: number } | null} */
    let mark = null;
    if (kind === "tap" || kind === "swipe" || kind === "longPress") {
      trail = buildHumanTrail(entry, kind, inputParams);
      // The server reports the gesture back once it ran. That echo must not draw it again.
      mark = { family: trail.kind === "swipe" ? "swipe" : "press", until: Number.POSITIVE_INFINITY };
      entry.trailMarks.push(mark);
      if (entry.trailMarks.length > INPUT_QUEUE_LIMIT) entry.trailMarks.shift();
      addTrail(entry, trail);
    }
    return enqueueHumanInput(entry, async () => {
      try {
        return await executeHumanInput(entry, deviceId, kind, inputParams, trail);
      } finally {
        if (mark) mark.until = env.System.Now() + TRAIL_ECHO_MS;
      }
    });
  }

  /**
   * Turns the attached device a quarter left or right, or (`auto`) lifts the rotation lock
   * so the device follows its sensor again.
   * @param {any} entry
   * @param {"left" | "right" | "auto"} direction
   * @returns {Promise<any>}
   */
  async function rotateDevice(entry, direction) {
    if (!entry || !entry.device || !entry.attached) {
      throw makeRpcError(env.I18n.T("error.noDeviceAttached"), "DEVICE_NOT_ATTACHED", 0, false, undefined);
    }
    entry.rotating = true;
    entry.uiVersion += 1;
    redraw();
    try {
      if (direction === "auto") {
        entry.pendingType = null;
        // Local input only knows fixed rotations; the server (or the bridge behind it) frees it.
        return await enqueueHumanInput(entry, () => runAction(entry, "rotate", { orientation: "auto" }));
      }
      return await performHumanInput(entry, "rotate", { direction: direction === "left" ? "left" : "right" });
    } finally {
      entry.rotating = false;
      entry.staleProbe = null;
      entry.uiVersion += 1;
      redraw();
    }
  }

  /**
   * Types the clipboard's text on the attached device.
   * @param {any} entry
   * @returns {Promise<boolean>} Whether text was typed.
   */
  async function pasteClipboard(entry) {
    if (!entry || !entry.device || !entry.attached) {
      env.Toast.Error(env.I18n.T("toast.paste.failed"), env.I18n.T("error.noDeviceAttached"));
      return false;
    }
    if (entry.pasting) return false;
    entry.pasting = true;
    entry.uiVersion += 1;
    redraw();
    try {
      const clip = await env.System.ClipboardTextAsync();
      let text = typeof clip === "string" ? clip : "";
      if (!text) {
        env.Toast.Info(env.I18n.T("toast.paste.empty.title"), env.I18n.T("toast.paste.empty.detail"));
        return false;
      }
      const cut = text.length > PASTE_TEXT_LIMIT;
      if (cut) {
        text = text.slice(0, PASTE_TEXT_LIMIT);
        // Never end on half of a character that takes two code units.
        const last = text.charCodeAt(text.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
      }
      const out = await performHumanInput(entry, "type", { text });
      if (out && (out.dropped === true || out.skipped === true)) {
        env.Toast.Error(env.I18n.T("toast.paste.failed"), env.I18n.T("toast.paste.busy"));
        return false;
      }
      if (cut) {
        env.Toast.Info(
          env.I18n.T("toast.paste.truncated.title"),
          env.I18n.T("toast.paste.truncated.detail", { count: PASTE_TEXT_LIMIT }),
        );
      }
      return true;
    } catch (err) {
      env.Toast.Error(env.I18n.T("toast.paste.failed"), errorMessage(err));
      return false;
    } finally {
      entry.pasting = false;
      entry.uiVersion += 1;
      redraw();
    }
  }

  /**
   * @param {any} entry
   * @param {string} kind
   * @param {Record<string, any>} [params]
   * @returns {Promise<any>}
   */
  async function runAction(entry, kind, params) {
    const payload = { sessionID: entry.sessionId, kind, ...(params || {}) };
    const out = await env.rpc("action", payload);
    // An action answers with its outcome and, when it has one, the state after it.
    applyEntryState(entry, out);
    return out;
  }

  /**
   * @param {any} entry
   * @param {boolean} enabled
   * @returns {Promise<any>}
   */
  async function setAgentAccess(entry, enabled) {
    const out = await env.rpc("setAgentAccess", {
      sessionID: entry.sessionId,
      enabled: enabled === true,
    });
    if (!applyEntryState(entry, out)) {
      entry.agentAccess = enabled === true;
      entry.uiVersion += 1;
      redraw();
    }
    return out;
  }

  /**
   * @param {any} entry
   * @param {string} preset
   * @param {{ width?: number, height?: number, density?: number }} [custom]
   * @returns {Promise<any>}
   */
  async function applyFormFactor(entry, preset, custom) {
    /** @type {Record<string, any>} */
    const input = { sessionID: entry.sessionId };
    if (preset && preset !== "custom") input.preset = preset;
    if (custom) {
      if (custom.width) input.width = custom.width;
      if (custom.height) input.height = custom.height;
      if (custom.density) input.density = custom.density;
    }
    const out = await env.rpc("formFactor", input);
    // A resized display is worth reading again at once.
    entry.staleProbe = null;
    if (!applyEntryState(entry, out)) {
      entry.activeFormFactor = custom ? "custom" : preset;
      entry.uiVersion += 1;
      redraw();
    }
    return out;
  }

  /**
   * Calls an RPC method that takes an `action`, trying alternate action names when
   * the server reports an unknown action.
   * @param {any} entry
   * @param {string} method
   * @param {string[]} actions
   * @param {Record<string, any>} [extra]
   * @returns {Promise<any>}
   */
  async function methodCall(entry, method, actions, extra) {
    let lastErr = null;
    for (const action of actions) {
      try {
        return await env.rpc(method, {
          sessionID: entry.sessionId,
          action,
          ...(extra || {}),
        });
      } catch (err) {
        lastErr = err;
        const code = errorCode(err);
        const msg = errorMessage(err).toLowerCase();
        if (
          code === "INVALID_ARGUMENT" ||
          /unknown|unsupported|invalid action|unrecognized|no such action/i.test(msg)
        ) {
          continue;
        }
        throw err;
      }
    }
    throw lastErr || makeRpcError(env.I18n.T("error.avdActionFailed"), "COMMAND_FAILED", 0, false, undefined);
  }

  /**
   * @param {any} entry
   * @param {string[]} actions
   * @param {Record<string, any>} [extra]
   * @returns {Promise<any>}
   */
  function avdCall(entry, actions, extra) {
    return methodCall(entry, "avd", actions, extra);
  }

  /**
   * @param {any} entry
   * @param {string[]} actions
   * @param {Record<string, any>} [extra]
   * @returns {Promise<any>}
   */
  function apkCall(entry, actions, extra) {
    return methodCall(entry, "apk", actions, extra);
  }

  /**
   * @param {any} entry
   * @param {string[]} actions
   * @param {Record<string, any>} [extra]
   * @returns {Promise<any>}
   */
  function wirelessCall(entry, actions, extra) {
    return methodCall(entry, "wireless", actions, extra);
  }

  /**
   * Detaches the session's device because the user asked to.
   * @param {any} entry
   * @returns {Promise<any>}
   */
  async function detachDevice(entry) {
    // Asked for: the stage must not offer to undo it.
    entry.detachRequested = true;
    entry.reattach = null;
    endSwitch(entry);
    let out;
    try {
      out = await env.rpc("detach", { sessionID: entry.sessionId });
    } catch (err) {
      entry.detachRequested = false;
      throw err;
    }
    if (!applyEntryState(entry, out) && isCurrent(entry)) {
      // The server answered without a state: it detached, so show that.
      entry.attached = false;
      entry.device = null;
      entry.liveDisplay = null;
      entry.staleProbe = null;
      entry.uiVersion += 1;
      redraw();
      syncStream(entry);
      syncActiveSessions();
    }
    entry.detachRequested = false;
    entry.reattach = null;
    return out;
  }

  /**
   * Attaches a device to the session. With `opts.target` (the device being attached, when
   * it is a running one) the stage shows the switch until that device's first frame.
   * @param {any} entry
   * @param {Record<string, any>} input
   * @param {{ target?: { id?: string, name?: string, serial?: string } | null }} [opts]
   * @returns {Promise<any>}
   */
  async function attachDevice(entry, input, opts) {
    /** @type {Record<string, any>} */
    const payload = { sessionID: entry.sessionId, ...(input || {}) };
    entry.reattach = null;
    if (payload.avdName || payload.boot === true) {
      entry.booting = true;
      entry.bootingAvd = String(payload.avdName || payload.deviceId || "");
      entry.uiVersion += 1;
      redraw();
    } else if (opts && opts.target) {
      beginSwitch(entry, opts.target);
    }
    try {
      const out = await env.rpc("attach", payload);
      if (!applyEntryState(entry, out) && isCurrent(entry)) void refreshState(entry.sessionId);
      settleSwitch(entry, true);
      return out;
    } catch (err) {
      entry.booting = false;
      entry.bootingAvd = "";
      settleSwitch(entry, false);
      entry.uiVersion += 1;
      redraw();
      throw err;
    }
  }

  /**
   * @param {any} entry
   * @returns {Promise<any>}
   */
  async function cancelBoot(entry) {
    entry.booting = false;
    entry.bootingAvd = "";
    entry.detachRequested = true;
    entry.reattach = null;
    endSwitch(entry);
    entry.uiVersion += 1;
    redraw();
    try {
      const out = await env.rpc("detach", { sessionID: entry.sessionId });
      applyEntryState(entry, out);
      return out;
    } catch {
      return null;
    } finally {
      entry.detachRequested = false;
    }
  }

  /**
   * Installs one dropped APK: through the server when it runs here and the file is in the
   * session's workspace, else straight through local ADB when that reaches the device.
   * @param {any} entry
   * @param {string} filePath
   * @returns {Promise<any>}
   */
  async function installDroppedApk(entry, filePath) {
    const local = env.isLocalServer() === true;
    const windows = String(env.App.Platform || "") === "windows";
    // The Apps tab lists a workspace APK by its path below the workspace: install it under
    // the same path, so its card shows the install too.
    const inside = local ? pathInside(entry.directory, filePath, windows) : "";
    if (inside) return installApk(entry, inside, false);
    if (canUseLocalInput(entry)) {
      const dev = entry.device;
      const serial = dev.serial || (dev.key && dev.key.serial) || "";
      return localAdb().installApk(serial, filePath, false, "");
    }
    if (local) {
      // Outside the workspace: the server refuses, and says so better than a guess would.
      return installApk(entry, filePath, false);
    }
    // A path on this computer means nothing to another machine's server.
    throw makeRpcError(env.I18n.T("toast.drop.remote"), "INVALID_ARGUMENT", 0, false, undefined);
  }

  /**
   * Installs the APK files dropped on the panel on the attached device, one after another.
   * @param {any} entry
   * @param {unknown} paths
   * @returns {Promise<{ installed: number, failed: number }>}
   */
  async function installDroppedFiles(entry, paths) {
    const result = { installed: 0, failed: 0 };
    /** @type {string[]} */
    const files = Array.isArray(paths)
      ? paths.filter((/** @type {unknown} */ value) => typeof value === "string" && value !== "")
      : [];
    const apks = files.filter((file) => /\.apk$/i.test(file));
    if (apks.length === 0) {
      if (files.length > 0) {
        env.Toast.Error(env.I18n.T("toast.drop.notApk.title"), env.I18n.T("toast.drop.notApk.detail"));
      }
      return result;
    }
    if (!entry || !entry.attached || !entry.device) {
      env.Toast.Error(env.I18n.T("toast.drop.noDevice.title"), env.I18n.T("toast.drop.noDevice.detail"));
      return result;
    }
    if (entry.dropInstalling) {
      env.Toast.Info(env.I18n.T("toast.drop.busy.title"), env.I18n.T("toast.drop.busy.detail"));
      return result;
    }
    const device = String(entry.device.name || entry.device.serial || env.I18n.T("panel.title"));
    const deviceId = String(entry.device.id || "");
    entry.dropInstalling = true;
    entry.uiVersion += 1;
    redraw();
    try {
      for (const file of apks.slice(0, DROP_INSTALL_LIMIT)) {
        if (!isCurrent(entry) || !entry.attached || !entry.device || String(entry.device.id || "") !== deviceId) {
          break;
        }
        const name = baseName(file);
        const progress = env.Toast.Show({
          title: env.I18n.T("toast.drop.installing.title", { name }),
          description: env.I18n.T("toast.drop.installing.detail", { device }),
          icon: "download",
          persistent: true,
        });
        /** @type {any} */
        let failure = null;
        try {
          await installDroppedApk(entry, file);
          result.installed += 1;
        } catch (err) {
          failure = err || new Error(env.I18n.T("toast.drop.failed.title", { name }));
          result.failed += 1;
        }
        if (progress && typeof progress.Dismiss === "function") progress.Dismiss();
        if (failure) {
          env.Toast.Error(env.I18n.T("toast.drop.failed.title", { name }), errorMessage(failure));
        } else {
          env.Toast.Success(
            env.I18n.T("toast.drop.installed.title"),
            env.I18n.T("toast.drop.installed.detail", { name, device }),
          );
        }
      }
      if (apks.length > DROP_INSTALL_LIMIT) {
        env.Toast.Info(
          env.I18n.T("toast.drop.limit.title"),
          env.I18n.T("toast.drop.limit.detail", { count: DROP_INSTALL_LIMIT }),
        );
      }
    } finally {
      entry.dropInstalling = false;
      entry.uiVersion += 1;
      redraw();
    }
    if (result.installed > 0 && isCurrent(entry) && entry.mode === "apps") void loadApks(entry);
    return result;
  }

  /**
   * @param {any} entry
   * @param {{ recordFilmstrip?: boolean, label?: string }} [opts]
   * @returns {Promise<{ bytes: Uint8Array, mime: string, width: number, height: number, label: string }>}
   */
  async function captureScreenshot(entry, opts) {
    if (!entry || !entry.attached || !entry.device) {
      throw makeRpcError(env.I18n.T("error.noDeviceAttached"), "DEVICE_NOT_ATTACHED", 0, false, undefined);
    }
    const label = opts && opts.label ? String(opts.label) : env.I18n.T("action.screenshot");
    const record = !!(opts && opts.recordFilmstrip);
    if (canUseLocalInput(entry)) {
      const adb = localAdb();
      const dev = entry.device;
      const serial = dev.serial || (dev.key && dev.key.serial) || "";
      const shot = await adb.screenshot(serial);
      // Local ADB hands over raw bytes; decode base64 only from older builds, in slices.
      const bytes =
        shot && shot.bytes instanceof Uint8Array && shot.bytes.length > 0
          ? shot.bytes
          : await base64ToBytesAsync(shot && typeof shot.dataBase64 === "string" ? shot.dataBase64 : "");
      if (bytes.length === 0) {
        throw makeRpcError(env.I18n.T("error.screenshotNoImage"), "COMMAND_FAILED", 0, false, undefined);
      }
      return {
        bytes,
        mime: (shot && shot.mime) || "image/png",
        width: (shot && shot.width) || 0,
        height: (shot && shot.height) || 0,
        label,
      };
    }
    const out = await env.rpc("screenshot", {
      sessionID: entry.sessionId,
      recordFilmstrip: record,
      label,
    });
    const payload = await extractFramePayloadAsync(out);
    if (!payload) {
      throw makeRpcError(env.I18n.T("error.screenshotNoImage"), "COMMAND_FAILED", 0, false, undefined);
    }
    return { ...payload, label };
  }

  /**
   * @param {any} entry
   * @param {Uint8Array} bytes
   * @param {string} mime
   * @param {string} label
   * @param {string} [comment]
   * @param {string} [insertText]
   * @returns {Promise<string | null>}
   */
  async function attachBytesToChat(entry, bytes, mime, label, comment, insertText) {
    if (!env.Composer.Active()) {
      env.Toast.Error(env.I18n.T("toast.chatUnavailable"), env.I18n.T("toast.chatUnavailableDetail"));
      return null;
    }
    if (!bytes || bytes.length === 0) {
      env.Toast.Error(env.I18n.T("toast.error.title"), env.I18n.T("toast.screenshot.failed"));
      return null;
    }
    const ext = mime.includes("jpeg") || mime.includes("jpg") ? "jpg" : mime.includes("webp") ? "webp" : "png";
    const safeSession = entry.sessionId.slice(0, 12).replace(/[^A-Za-z0-9_-]/g, "_") || "session";
    const rel = `android-panel/${safeSession}-${Date.now()}.${ext}`;
    const written = await env.App.WriteDataFileAsync(rel, bytes, { temp: true });
    if (!written || written.ok !== true) {
      env.Toast.Error(
        env.I18n.T("toast.error.title"),
        (written && written.error) || env.I18n.T("toast.attach.failed"),
      );
      return null;
    }
    const abs = joinTempPath(env.App, rel);
    const id = env.Composer.AttachFile({
      path: abs,
      comment: comment || label,
      preview: label,
      origin: "android-panel",
    });
    if (!id) {
      env.Toast.Error(env.I18n.T("toast.chatUnavailable"), env.I18n.T("toast.chatUnavailableDetail"));
      return null;
    }
    if (insertText) {
      env.Composer.InsertText(insertText);
    }
    env.Composer.Focus();
    return id;
  }

  /**
   * @param {any} entry
   * @param {{ bytes: Uint8Array, mime: string, width: number, height: number, label: string }} shot
   * @returns {Promise<boolean>}
   */
  async function attachScreenshotToChat(entry, shot) {
    const deviceName = entry.device ? entry.device.name : env.I18n.T("panel.title");
    const id = await attachBytesToChat(
      entry,
      shot.bytes,
      shot.mime,
      shot.label,
      env.I18n.T("chat.screenshotNote", { device: deviceName }),
    );
    if (!id) return false;
    env.Toast.Success(env.I18n.T("toast.screenshot.attached"));
    return true;
  }

  /**
   * @param {any} entry
   * @returns {Promise<boolean>}
   */
  async function sendScreenshotToChat(entry) {
    try {
      const shot = await captureScreenshot(entry, {
        recordFilmstrip: true,
        label: env.I18n.T("action.screenshot"),
      });
      entry.lastScreenshotAt = env.System.Now();
      const ok = await attachScreenshotToChat(entry, shot);
      if (ok) void loadFilmstrip(entry);
      return ok;
    } catch (err) {
      env.Toast.Error(env.I18n.T("toast.screenshot.failed"), errorMessage(err));
      return false;
    }
  }

  /**
   * @param {any} crash
   * @returns {string}
   */
  function buildCrashNote(crash) {
    /** @type {string[]} */
    const lines = [];
    if (crash.exception) lines.push(`${env.I18n.T("chat.crashNote.exception")}: ${crash.exception}`);
    if (crash.processName) lines.push(`${env.I18n.T("chat.crashNote.process")}: ${crash.processName}`);
    if (crash.packageName) lines.push(`${env.I18n.T("chat.crashNote.package")}: ${crash.packageName}`);
    if (crash.timestamp) lines.push(`${env.I18n.T("chat.crashNote.time")}: ${crash.timestamp}`);
    if (crash.summary) lines.push(`${env.I18n.T("chat.crashNote.summary")}: ${crash.summary}`);
    lines.push("");
    lines.push(String(crash.stackTrace || ""));
    return lines.join("\n");
  }

  /**
   * @param {any} entry
   * @param {any} crash
   * @param {{ bytes: Uint8Array, mime: string, width: number, height: number, label: string } | null} shot
   * @returns {Promise<boolean>}
   */
  async function attachCrashToChat(entry, crash, shot) {
    if (!env.Composer.Active()) {
      env.Toast.Error(env.I18n.T("toast.chatUnavailable"), env.I18n.T("toast.chatUnavailableDetail"));
      return false;
    }
    if (shot && shot.bytes && shot.bytes.length > 0) {
      await attachBytesToChat(
        entry,
        shot.bytes,
        shot.mime,
        env.I18n.T("action.crash"),
        env.I18n.T("chat.crashScreenshotNote"),
        "",
      );
    }
    const noteId = env.Composer.AttachNote({
      text: buildCrashNote(crash),
      title: env.I18n.T("chat.crashNoteTitle"),
      origin: "android-panel",
    });
    env.Composer.InsertText(
      env.I18n.T("chat.crashPrompt", {
        exception: crash.exception || "Exception",
      }),
    );
    env.Composer.Focus();
    if (!noteId && !shot) {
      env.Toast.Error(env.I18n.T("toast.chatUnavailable"), env.I18n.T("toast.chatUnavailableDetail"));
      return false;
    }
    return true;
  }

  /**
   * @param {any} entry
   * @param {any} [crashOverride]
   * @returns {Promise<boolean>}
   */
  async function sendCrashToChat(entry, crashOverride) {
    const crash = crashOverride || entry.latestCrash;
    if (!crash) return false;
    if (!env.Composer.Active()) {
      env.Toast.Error(env.I18n.T("toast.chatUnavailable"), env.I18n.T("toast.chatUnavailableDetail"));
      return false;
    }
    /** @type {{ bytes: Uint8Array, mime: string, width: number, height: number, label: string } | null} */
    let shot = null;
    if (entry.attached && entry.device) {
      try {
        shot = await captureScreenshot(entry, {
          recordFilmstrip: true,
          label: env.I18n.T("action.crash"),
        });
      } catch {
        shot = null;
      }
    }
    const ok = await attachCrashToChat(entry, crash, shot);
    if (ok) {
      entry.sentCrashIds.add(crash.id);
      entry.crashDismissed = true;
      entry.uiVersion += 1;
      redraw();
      env.Toast.Success(env.I18n.T("toast.crash.sent"));
      void loadFilmstrip(entry);
    }
    return ok;
  }

  /**
   * @param {any} entry
   * @param {any[]} [entriesOverride]
   * @returns {Promise<boolean>}
   */
  async function sendLogsToChat(entry, entriesOverride) {
    if (!env.Composer.Active()) {
      env.Toast.Error(env.I18n.T("toast.chatUnavailable"), env.I18n.T("toast.chatUnavailableDetail"));
      return false;
    }
    const list = Array.isArray(entriesOverride) ? entriesOverride : entry.logs;
    const text = list
      .map((/** @type {any} */ e) =>
        typeof e.raw === "string" && e.raw
          ? e.raw
          : `${e.timestamp || ""} ${e.level || ""} ${e.tag || ""}: ${e.message || ""}`,
      )
      .join("\n");
    const safeSession = entry.sessionId.slice(0, 12).replace(/[^A-Za-z0-9_-]/g, "_") || "session";
    const rel = `android-panel/${safeSession}-logs-${Date.now()}.txt`;
    const written = await env.App.WriteDataFileAsync(rel, text, { temp: true });
    if (!written || written.ok !== true) {
      env.Toast.Error(
        env.I18n.T("toast.error.title"),
        (written && written.error) || env.I18n.T("toast.attach.failed"),
      );
      return false;
    }
    const abs = joinTempPath(env.App, rel);
    const id = env.Composer.AttachFile({
      path: abs,
      comment: env.I18n.T("chat.logsNoteTitle"),
      preview: env.I18n.T("logs.entries", { count: list.length }),
      origin: "android-panel",
    });
    if (!id) {
      env.Toast.Error(env.I18n.T("toast.chatUnavailable"), env.I18n.T("toast.chatUnavailableDetail"));
      return false;
    }
    const deviceName = entry.device ? entry.device.name : env.I18n.T("panel.title");
    env.Composer.InsertText(env.I18n.T("chat.logsPrompt", { device: deviceName }));
    env.Composer.Focus();
    env.Toast.Success(env.I18n.T("toast.logs.sent"));
    return true;
  }

  /**
   * @param {any} entry
   * @param {any} item
   * @returns {Promise<boolean>}
   */
  async function attachFilmstripToChat(entry, item) {
    if (!item || !item.id) return false;
    if (!env.Composer.Active()) {
      env.Toast.Error(env.I18n.T("toast.chatUnavailable"), env.I18n.T("toast.chatUnavailableDetail"));
      return false;
    }
    /** @type {Uint8Array} */
    let bytes;
    let mime = item.mime || "image/png";
    try {
      const fetched =
        typeof item.dataBase64 === "string" && item.dataBase64
          ? { data: item.dataBase64, mime }
          : await fetchFilmstripData(entry, item.id);
      if (fetched.mime) mime = fetched.mime;
      bytes = await base64ToBytesAsync(fetched.data);
    } catch (err) {
      env.Toast.Error(env.I18n.T("toast.error.title"), errorMessage(err));
      return false;
    }
    const label = `${env.I18n.T("filmstrip.title")} · ${item.label || item.action || ""}`;
    const id = await attachBytesToChat(
      entry,
      bytes,
      mime,
      label,
      env.I18n.T("chat.filmstripNote", { label: item.label || item.action || "" }),
    );
    if (!id) return false;
    env.Toast.Success(env.I18n.T("toast.screenshot.attached"));
    return true;
  }

  /**
   * @param {string} sessionId
   * @param {any} payload
   */
  function applyActivity(sessionId, payload) {
    const entry = ensureSession(sessionId);
    if (!entry) return;
    const data = payload && typeof payload === "object" ? payload : {};
    entry.activity = {
      active: data.active === true,
      actor: typeof data.actor === "string" ? data.actor : "agent",
      action: typeof data.action === "string" ? data.action : "",
    };
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * @param {string} sessionId
   * @param {any} raw
   */
  function onPanelStoreChanged(sessionId, raw) {
    const entry = bySession.get(String(sessionId || ""));
    if (!entry) return;
    const prefs = normalizePanelPrefs(raw);
    if (!prefs.initialized) return;
    let changed = false;
    if (entry.mode !== prefs.mode) {
      entry.mode = prefs.mode;
      if (prefs.mode !== "screen") clearFilmstripSelection(entry);
      changed = true;
    }
    if (entry.filmstripOpen !== prefs.filmstripOpen) {
      entry.filmstripOpen = prefs.filmstripOpen;
      if (!prefs.filmstripOpen) releaseImages(entry, entry.selectedFilmstripId);
      changed = true;
    }
    if (changed) {
      entry.uiVersion += 1;
      syncStream(entry);
      redraw();
    }
  }

  /**
   * Stops a session's stream and trail timer and releases its images.
   * @param {any} entry
   */
  function teardownEntry(entry) {
    for (const key of ["trailTask", "switchTask"]) {
      if (!entry[key]) continue;
      try {
        task.cancel(entry[key]);
      } catch {
        // already fired
      }
      entry[key] = null;
    }
    cancelPointer(entry);
    try {
      entry.streamCtrl.dispose();
    } catch {
      // ignore
    }
    releaseImages(entry);
    entry.pendingType = null;
    entry.scrollPending = null;
    entry.switchingTo = null;
    entry.staleProbe = null;
    entry.trails = [];
    entry.trailMarks = [];
  }

  /**
   * Forgets a session entirely (its stream, timers and images).
   * @param {string} sessionId
   */
  function disposeSession(sessionId) {
    const sid = String(sessionId || "");
    // No entry is ever made under "": there is nothing to forget.
    if (!sid) return;
    const entry = bySession.get(sid);
    if (!entry) return;
    bySession.delete(sid);
    teardownEntry(entry);
    syncActiveSessions();
  }

  /**
   * Forgets every session that is neither open in the app nor showing its panel.
   * @param {Iterable<string>} openIds The sessions that are still open.
   * @returns {number} How many were forgotten.
   */
  function pruneSessions(openIds) {
    const open = new Set(openIds);
    let removed = 0;
    for (const [sid, entry] of Array.from(bySession.entries())) {
      if (entry.active === true || open.has(sid)) continue;
      // Closing a session's tab releases its device lease on the server as well.
      if (!disposed && entry.attached === true && entry.device) {
        void env.rpc("detach", { sessionID: sid }).catch(() => {});
      }
      disposeSession(sid);
      removed += 1;
    }
    return removed;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const entry of Array.from(bySession.values())) {
      teardownEntry(entry);
    }
    bySession.clear();
  }

  /**
   * @param {any} instance
   */
  function attachLocalAdb(instance) {
    localAdbInstance = instance;
    // A module attached after sessions were already attached learns of them now.
    activeSessionsKey = "";
    syncActiveSessions();
  }

  return {
    bySession,
    attachLocalAdb,
    getSettings,
    updateSettings,
    settingsDraftVersion,
    applyStreamPreset,
    onSettingsChanged,
    onPanelStoreChanged,
    ensureSession,
    peekSession,
    sessionIds,
    setDirectory,
    setEntryActive,
    activateEntry,
    setFocused,
    setVisible,
    setMode,
    setFilmstripOpen,
    setPaused,
    applyPanelState,
    resetStateRevs,
    refreshState,
    refreshDevices,
    refreshAll,
    loadFilmstrip,
    ensureFilmstripImage,
    requestFilmstripImages,
    peekFilmstripImage,
    peekFilmstripStatus,
    peekPreviewImage,
    releaseImages,
    selectedFilmstripEntry,
    selectFilmstrip,
    clearFilmstrip,
    pushFilmstripEvent,
    loadApks,
    installApk,
    loadLogcat,
    clearLogcat,
    setLogLevel,
    setCrashOnly,
    applyCrash,
    dismissCrash,
    pushTrail,
    bezelSize,
    inputSize,
    displaySize,
    canUseLocalInput,
    cancelPointer,
    performHumanInput,
    rotateDevice,
    pasteClipboard,
    installDroppedFiles,
    switchingTarget,
    runAction,
    setAgentAccess,
    applyFormFactor,
    avdCall,
    apkCall,
    wirelessCall,
    detachDevice,
    attachDevice,
    cancelBoot,
    captureScreenshot,
    attachScreenshotToChat,
    sendScreenshotToChat,
    attachCrashToChat,
    sendCrashToChat,
    sendLogsToChat,
    attachFilmstripToChat,
    applyActivity,
    syncStream,
    syncAllStreams,
    disposeSession,
    pruneSessions,
    dispose,
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  FORM_FACTOR_PRESETS,
  PANEL_KEYS,
  PANEL_MODES,
  PASTE_TEXT_LIMIT,
  STREAM_PRESETS,
  createState,
  extractFilmstripData,
  extractFramePayloadAsync,
  extractPanel,
  findArray,
  findDisplay,
  formatAge,
  formatSize,
  isPanelState,
  joinTempPath,
  matchStreamPreset,
  normalizeFilmstripEntry,
  normalizePanelPrefs,
  normalizeSettings,
  unwrapEventPayload,
};
