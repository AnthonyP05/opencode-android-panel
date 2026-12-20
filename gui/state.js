// Per-session and global state for the Android Panel GUI: settings, panel tabs,
// device attachment, filmstrip, logs, touch trails, stream syncing, and chat attachments.

"use strict";

const { base64ToBytes, bytesToBase64, bytesToUtf8 } = require("./shared/encoding");
const { errorCode, errorMessage, makeRpcError } = require("./rpc");
const { createStreamController } = require("./stream");

/**
 * @typedef {{
 *   hostMode: "auto" | "server" | "local-desktop",
 *   streamMode: "auto" | "mjpeg" | "screencap",
 *   fps: number,
 *   maxWidth: number,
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
 */

/** @type {Settings} */
const DEFAULT_SETTINGS = {
  hostMode: "auto",
  streamMode: "auto",
  fps: 15,
  maxWidth: 540,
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

const PANEL_MODES = ["screen", "apps", "logs", "devices"];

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
  return {
    hostMode,
    streamMode,
    fps,
    maxWidth,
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
 * @param {unknown} value
 * @returns {{ mode: "screen" | "apps" | "logs" | "devices", filmstripOpen: boolean, initialized: boolean }}
 */
function normalizePanelPrefs(value) {
  const record = value && typeof value === "object" ? /** @type {Record<string, any>} */ (value) : {};
  const mode = PANEL_MODES.includes(record.mode) ? record.mode : "screen";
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

const PANEL_KEYS = [
  "sessionID",
  "attached",
  "device",
  "activeFormFactor",
  "agentAccess",
  "busy",
  "stream",
  "latestCrash",
  "filmstripCount",
  "tools",
  "streamSettings",
];

/**
 * Finds the SessionPanelState inside an RPC output, however it is wrapped.
 * @param {any} raw
 * @param {number} [depth]
 * @returns {any}
 */
function extractPanel(raw, depth) {
  const level = depth || 0;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || level > 3) return null;
  for (const key of PANEL_KEYS) {
    if (key in raw) return raw;
  }
  for (const key of ["state", "panel", "result", "data"]) {
    if (key in raw) {
      const nested = extractPanel(raw[key], level + 1);
      if (nested) return nested;
    }
  }
  return null;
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
 * @param {any} out
 * @returns {{ bytes: Uint8Array, mime: string, width: number, height: number } | null}
 */
function extractFramePayload(out) {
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
  const bytes = base64ToBytes(b64);
  if (bytes.length === 0) return null;
  return {
    bytes,
    mime: typeof frame.mime === "string" ? frame.mime : "image/png",
    width: typeof frame.width === "number" ? frame.width : 0,
    height: typeof frame.height === "number" ? frame.height : 0,
  };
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
  let focused = true;
  let visible = true;
  let disposed = false;
  let lastSettingsKey = "";
  /** @type {any} */
  let localAdbInstance = null;

  function redraw() {
    if (!disposed) {
      env.redraw();
    }
  }

  function localAdb() {
    return localAdbInstance || env.localAdb || null;
  }

  /**
   * @returns {Settings}
   */
  function getSettings() {
    return normalizeSettings(env.settingsStore.Get());
  }

  /**
   * @param {Settings} settings
   */
  function pushServerStreamSettings(settings) {
    for (const entry of bySession.values()) {
      if (!entry.attached) continue;
      void env
        .rpc("setSettings", {
          sessionID: entry.sessionId,
          width: settings.maxWidth,
          maxFps: settings.fps,
          mode: settings.streamMode,
        })
        .catch(() => {});
    }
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
   * @param {Partial<Settings>} patch
   * @param {{ commit?: boolean }} [opts]
   */
  function updateSettings(patch, opts) {
    const current = getSettings();
    const next = normalizeSettings({ ...current, ...(patch || {}) });
    env.settingsStore.Set(next);
    const changed = JSON.stringify(next) !== JSON.stringify(current);
    const adb = localAdb();
    if (changed && next.adbPath !== current.adbPath && adb) {
      void adb.refreshTools(true);
    }
    onSettingsChanged(next);
    const commit = !opts || opts.commit !== false;
    if (changed && commit) {
      const serverKeys = ["fps", "maxWidth", "streamMode"];
      const affectsServer = Object.keys(patch || {}).some((k) => serverKeys.includes(k));
      if (affectsServer) pushServerStreamSettings(next);
    }
  }

  /**
   * @param {string} sessionId
   * @param {string} directory
   */
  function setDirectory(sessionId, directory) {
    const entry = ensureSession(sessionId);
    if (typeof directory === "string" && directory && entry.directory !== directory) {
      entry.directory = directory;
    }
  }

  /**
   * @param {string} sessionId
   * @returns {any}
   */
  function ensureSession(sessionId) {
    const sid = String(sessionId || "");
    const existing = bySession.get(sid);
    if (existing) return existing;
    const settings = getSettings();
    const prefs = normalizePanelPrefs(env.panelStateStore.Get(sid));
    const now = env.System.Now();
    /** @type {any} */
    const entry = {
      sessionId: sid,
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
      logLevel: "all",
      crashOnly: false,
      logFilter: "",
      latestCrash: null,
      crashDismissed: false,
      lastCrashToastId: "",
      filmstrip: [],
      filmstripCount: 0,
      selectedFilmstripId: null,
      trails: [],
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
      stream: null,
      tools: null,
      streamSettings: null,
      settings,
      fetchingState: false,
      loadingDevices: false,
      lastDevicesAt: 0,
      loadingApks: false,
      loadingLogs: false,
      loadingFilmstrip: false,
      filmstripImages: new Map(),
      previewImage: null,
      previewImageKey: "",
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
   * @param {any} entry
   */
  function syncStream(entry) {
    if (!entry || !entry.streamCtrl) return;
    const settings = entry.settings || getSettings();
    const run =
      entry.active === true &&
      focused &&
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
   * @param {boolean} value
   */
  function setFocused(value) {
    const next = value === true;
    if (focused === next) return;
    focused = next;
    syncAllStreams();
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
    if (!PANEL_MODES.includes(mode) || entry.mode === mode) return;
    entry.mode = mode;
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
    const next = open === true;
    if (entry.filmstripOpen === next) return;
    entry.filmstripOpen = next;
    savePanelPrefs(entry);
    entry.uiVersion += 1;
    if (next && entry.filmstrip.length === 0) void loadFilmstrip(entry);
    redraw();
  }

  /**
   * @param {string} sessionId
   * @param {boolean} paused
   */
  function setPaused(sessionId, paused) {
    const entry = ensureSession(sessionId);
    const next = paused === true;
    if (entry.paused === next) return;
    entry.paused = next;
    entry.uiVersion += 1;
    syncStream(entry);
    redraw();
  }

  /**
   * @param {string} sessionId
   * @param {any} raw
   */
  function applyPanelState(sessionId, raw) {
    const entry = ensureSession(sessionId);
    const state = extractPanel(raw) || (raw && typeof raw === "object" ? raw : null);
    if (!state || typeof state !== "object") return;
    const prevDeviceId = entry.device ? entry.device.id : "";
    const nextDevice = state.device && typeof state.device === "object" ? state.device : null;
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
        if (!entry.latestCrash || entry.latestCrash.id !== crash.id) {
          entry.latestCrash = crash;
          entry.crashDismissed = false;
        }
      } else if (!entry.latestCrash) {
        entry.latestCrash = null;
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
    const nextDeviceId = entry.device ? entry.device.id : "";
    if (nextDeviceId !== prevDeviceId) {
      entry.frameW = 0;
      entry.frameH = 0;
      entry.deviceWidth = 0;
      entry.deviceHeight = 0;
      entry.selectedFilmstripId = null;
      entry.pointerState = null;
      entry.error = null;
      if (!state.latestCrash) {
        entry.latestCrash = null;
        entry.crashDismissed = false;
      }
    }
    const action = entry.busy ? String(entry.busy.action || "") : "";
    if (entry.busy && /boot|start|avd|launch/i.test(action)) {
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
    entry.uiVersion += 1;
    redraw();
    syncStream(entry);
  }

  /**
   * @param {string} sessionId
   * @returns {Promise<void>}
   */
  async function refreshState(sessionId) {
    const entry = ensureSession(sessionId);
    if (entry.fetchingState) return;
    entry.fetchingState = true;
    try {
      const out = await env.rpc("state", { sessionID: sessionId });
      applyPanelState(sessionId, extractPanel(out) || out);
    } catch (err) {
      entry.lastRefreshError = errorMessage(err);
    } finally {
      entry.fetchingState = false;
    }
  }

  /**
   * @param {string} sessionId
   * @param {boolean} [force]
   * @returns {Promise<void>}
   */
  async function refreshDevices(sessionId, force) {
    const entry = ensureSession(sessionId);
    if (entry.loadingDevices) return;
    const now = env.System.Now();
    if (force !== true && now - entry.lastDevicesAt < 1500) return;
    entry.loadingDevices = true;
    try {
      const out = await env.rpc("devices", { sessionID: sessionId, refresh: force === true });
      if (Array.isArray(out)) {
        entry.devices = out;
      } else if (out && typeof out === "object") {
        const devices = findArray(out, ["devices", "items"]);
        const avds = findArray(out, ["avds"]);
        if (devices) entry.devices = devices;
        if (avds) entry.avds = avds;
        const panel = extractPanel(out);
        if (panel) applyPanelState(sessionId, panel);
      }
      entry.lastDevicesAt = env.System.Now();
      entry.lastRefreshError = "";
    } catch (err) {
      entry.lastRefreshError = errorMessage(err);
    } finally {
      entry.loadingDevices = false;
      const adb = localAdb();
      if (adb) void adb.refresh(force === true);
      entry.uiVersion += 1;
      redraw();
    }
  }

  /**
   * @param {boolean} [force]
   */
  function refreshAll(force) {
    const adb = localAdb();
    if (adb) void adb.refresh(force === true);
    for (const entry of bySession.values()) {
      void refreshState(entry.sessionId);
      if (entry.active || force === true) void refreshDevices(entry.sessionId, force === true);
    }
  }

  /**
   * @param {any} entry
   */
  function pruneFilmstripImages(entry) {
    const aliveIds = new Set();
    for (const item of entry.filmstrip) aliveIds.add(item.id);
    for (const [id, cached] of Array.from(entry.filmstripImages.entries())) {
      if (!aliveIds.has(id)) {
        if (cached && cached.image) {
          try {
            env.Images.Release(cached.image);
          } catch {
            // already released
          }
        }
        entry.filmstripImages.delete(id);
      }
    }
    if (entry.selectedFilmstripId && !aliveIds.has(entry.selectedFilmstripId)) {
      entry.selectedFilmstripId = null;
    }
    if (entry.previewImage && entry.selectedFilmstripId === null) {
      try {
        env.Images.Release(entry.previewImage);
      } catch {
        // already released
      }
      entry.previewImage = null;
      entry.previewImageKey = "";
    }
  }

  /**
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
        includeData: true,
      });
      const list = findArray(out, ["entries", "filmstrip", "items"]);
      let count;
      if (out && typeof out === "object" && !Array.isArray(out)) {
        if (typeof out.count === "number") count = out.count;
        else if (out.filmstrip && typeof out.filmstrip === "object" && typeof out.filmstrip.count === "number") {
          count = out.filmstrip.count;
        }
      }
      if (list) {
        const now = env.System.Now();
        /** @type {any[]} */
        const normalized = [];
        for (const raw of list) {
          const item = normalizeFilmstripEntry(raw, entry.sessionId, now);
          if (item) normalized.push(item);
        }
        entry.filmstrip = normalized.slice(-30);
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
   * @param {any} entry
   * @param {any} item
   * @returns {ImageId | null}
   */
  function filmstripImage(entry, item) {
    if (!item || !item.id) return null;
    const stamp = `${item.dataBase64.length}:${item.capturedAt}:${item.width}x${item.height}`;
    const cached = entry.filmstripImages.get(item.id);
    if (cached && cached.stamp === stamp) {
      return cached.image || null;
    }
    if (cached && cached.image) {
      try {
        env.Images.Release(cached.image);
      } catch {
        // already released
      }
    }
    /** @type {ImageId | null} */
    let image = null;
    if (item.dataBase64) {
      const bytes = base64ToBytes(item.dataBase64);
      if (bytes.length > 0) {
        try {
          image = env.Images.FromEncoded(bytes);
        } catch {
          image = null;
        }
      }
    }
    entry.filmstripImages.set(item.id, { image, stamp });
    return image;
  }

  /**
   * @param {any} entry
   * @returns {any | null}
   */
  function selectedFilmstripEntry(entry) {
    if (!entry || !entry.selectedFilmstripId) return null;
    for (const item of entry.filmstrip) {
      if (item.id === entry.selectedFilmstripId) return item;
    }
    return null;
  }

  /**
   * @param {any} entry
   * @returns {ImageId | null}
   */
  function previewImage(entry) {
    const item = selectedFilmstripEntry(entry);
    if (!item) return null;
    const key = `${item.id}:${item.dataBase64.length}:${item.capturedAt}`;
    if (entry.previewImage && entry.previewImageKey === key) {
      return entry.previewImage;
    }
    if (entry.previewImage) {
      try {
        env.Images.Release(entry.previewImage);
      } catch {
        // already released
      }
      entry.previewImage = null;
    }
    entry.previewImageKey = key;
    if (item.dataBase64) {
      const bytes = base64ToBytes(item.dataBase64);
      if (bytes.length > 0) {
        try {
          entry.previewImage = env.Images.FromEncoded(bytes);
        } catch {
          entry.previewImage = null;
        }
      }
    }
    return entry.previewImage || null;
  }

  /**
   * @param {any} entry
   * @param {string | null} id
   */
  function selectFilmstrip(entry, id) {
    const next = typeof id === "string" && id ? id : null;
    if (entry.selectedFilmstripId === next) return;
    entry.selectedFilmstripId = next;
    if (!next && entry.previewImage) {
      try {
        env.Images.Release(entry.previewImage);
      } catch {
        // already released
      }
      entry.previewImage = null;
      entry.previewImageKey = "";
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
    for (const cached of entry.filmstripImages.values()) {
      if (cached && cached.image) {
        try {
          env.Images.Release(cached.image);
        } catch {
          // already released
        }
      }
    }
    entry.filmstripImages.clear();
    entry.filmstrip = [];
    entry.filmstripCount = 0;
    entry.selectedFilmstripId = null;
    if (entry.previewImage) {
      try {
        env.Images.Release(entry.previewImage);
      } catch {
        // already released
      }
      entry.previewImage = null;
      entry.previewImageKey = "";
    }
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
    const data = payload && typeof payload === "object" ? payload : {};
    if (typeof data.count === "number") {
      entry.filmstripCount = data.count;
    }
    const latest = data.latest && typeof data.latest === "object" ? data.latest : null;
    if (latest) {
      const item = normalizeFilmstripEntry(latest, sessionId, env.System.Now());
      if (item && item.dataBase64) {
        entry.filmstrip = entry.filmstrip
          .filter((/** @type {any} */ f) => f.id !== item.id)
          .concat([item])
          .slice(-30);
        if (entry.filmstripCount < entry.filmstrip.length) entry.filmstripCount = entry.filmstrip.length;
        pruneFilmstripImages(entry);
      } else if (item) {
        void loadFilmstrip(entry);
      }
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
      if (out && typeof out === "object" && out.state) applyPanelState(entry.sessionId, out.state);
      else void refreshState(entry.sessionId);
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
    entry.loadingLogs = true;
    try {
      let out = null;
      let lastErr = null;
      for (const action of ["recent", "list", "tail", "dump"]) {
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
      entry.lastRefreshError = "";
    } catch (err) {
      entry.lastRefreshError = errorMessage(err);
    } finally {
      entry.loadingLogs = false;
      entry.uiVersion += 1;
      redraw();
    }
  }

  /**
   * @param {any} entry
   * @returns {Promise<boolean>}
   */
  async function clearLogcat(entry) {
    try {
      await env.rpc("logcat", { sessionID: entry.sessionId, action: "clear" });
      entry.logs = [];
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
   * @param {any} entry
   * @param {string} filter
   */
  function setLogFilter(entry, filter) {
    if (entry.logFilter === filter) return;
    entry.logFilter = filter;
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * @param {string} sessionId
   * @param {any} crash
   */
  function applyCrash(sessionId, crash) {
    const entry = ensureSession(sessionId);
    if (!crash || typeof crash !== "object") return;
    entry.latestCrash = crash;
    entry.crashDismissed = false;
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
   * @param {string} sessionId
   * @param {any} trail
   */
  function pushTrail(sessionId, trail) {
    const entry = ensureSession(sessionId);
    if (!trail || typeof trail !== "object") return;
    const current = env.System.Now();
    /** @type {any} */
    const item = {
      id: typeof trail.id === "string" && trail.id ? trail.id : `trail-${current}`,
      sessionID: sessionId,
      deviceId: typeof trail.deviceId === "string" ? trail.deviceId : "",
      kind:
        trail.kind === "swipe" || trail.kind === "long-press" || trail.kind === "key"
          ? trail.kind
          : "tap",
      actor: trail.actor === "human" ? "human" : "agent",
      nx: typeof trail.nx === "number" ? clamp(trail.nx, 0, 1) : 0.5,
      ny: typeof trail.ny === "number" ? clamp(trail.ny, 0, 1) : 0.5,
      at: current,
    };
    if (typeof trail.nx2 === "number") item.nx2 = clamp(trail.nx2, 0, 1);
    if (typeof trail.ny2 === "number") item.ny2 = clamp(trail.ny2, 0, 1);
    if (typeof trail.label === "string" && trail.label) item.label = trail.label;
    if (typeof trail.durationMs === "number") item.durationMs = trail.durationMs;
    entry.trails = entry.trails
      .filter((/** @type {any} */ t) => current - (t.at || 0) < 1200)
      .concat([item])
      .slice(-24);
    if (entry.trailTask) {
      try {
        task.cancel(entry.trailTask);
      } catch {
        // already fired
      }
      entry.trailTask = null;
    }
    entry.trailTask = task.delay(1.25, () => {
      entry.trailTask = null;
      if (disposed) return;
      const t = env.System.Now();
      const before = entry.trails.length;
      entry.trails = entry.trails.filter((/** @type {any} */ tr) => t - (tr.at || 0) < 1250);
      if (before > 0) {
        entry.uiVersion += 1;
        redraw();
      }
    });
    entry.uiVersion += 1;
    redraw();
  }

  /**
   * @param {any} entry
   * @returns {{ width: number, height: number }}
   */
  function displaySize(entry) {
    const disp = entry.device && entry.device.metadata && entry.device.metadata.display;
    if (disp && disp.width > 0 && disp.height > 0) {
      return { width: disp.width, height: disp.height };
    }
    if (entry.deviceWidth > 0 && entry.deviceHeight > 0) {
      return { width: entry.deviceWidth, height: entry.deviceHeight };
    }
    if (entry.frameW > 0 && entry.frameH > 0) {
      return { width: entry.frameW, height: entry.frameH };
    }
    return { width: 1080, height: 2400 };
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
    const size = displaySize(entry);
    const w = size.width || 1;
    const h = size.height || 1;
    /** @type {any} */
    const trail = {
      id: `human-${env.System.Now()}`,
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
   * Executes a human gesture or key: direct local ADB when possible, else the action RPC.
   * @param {any} entry
   * @param {string} kind
   * @param {Record<string, any>} params
   * @returns {Promise<any>}
   */
  async function performHumanInput(entry, kind, params) {
    if (!entry || !entry.device || !entry.attached) {
      throw makeRpcError(env.I18n.T("error.noDeviceAttached"), "DEVICE_NOT_ATTACHED", 0, false, undefined);
    }
    const inputParams = params || {};
    let trail = null;
    if (kind === "tap" || kind === "swipe" || kind === "longPress") {
      trail = buildHumanTrail(entry, kind, inputParams);
      pushTrail(entry.sessionId, trail);
    }
    if (canUseLocalInput(entry)) {
      const dev = entry.device;
      const serial = dev.serial || (dev.key && dev.key.serial) || "";
      const adb = localAdb();
      await adb.input(serial, kind, inputParams);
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
    const out = await runAction(entry, kind, inputParams);
    return out;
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
    if (out && typeof out === "object") {
      if (out.state && typeof out.state === "object") {
        applyPanelState(entry.sessionId, out.state);
      } else if (out.attached !== undefined || out.agentAccess !== undefined || out.busy !== undefined) {
        applyPanelState(entry.sessionId, out);
      }
    }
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
    if (out && typeof out === "object") {
      applyPanelState(entry.sessionId, out.state || out);
    } else {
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
    if (out && typeof out === "object") {
      applyPanelState(entry.sessionId, out.state || out);
    } else {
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
   * @param {any} entry
   * @returns {Promise<any>}
   */
  async function detachDevice(entry) {
    const out = await env.rpc("detach", { sessionID: entry.sessionId });
    if (out && typeof out === "object") applyPanelState(entry.sessionId, out.state || out);
    else {
      entry.attached = false;
      entry.device = null;
      entry.uiVersion += 1;
      redraw();
      syncStream(entry);
    }
    return out;
  }

  /**
   * @param {any} entry
   * @param {Record<string, any>} input
   * @returns {Promise<any>}
   */
  async function attachDevice(entry, input) {
    /** @type {Record<string, any>} */
    const payload = { sessionID: entry.sessionId, ...(input || {}) };
    if (payload.avdName || payload.boot === true) {
      entry.booting = true;
      entry.bootingAvd = String(payload.avdName || payload.deviceId || "");
      entry.uiVersion += 1;
      redraw();
    }
    try {
      const out = await env.rpc("attach", payload);
      if (out && typeof out === "object") applyPanelState(entry.sessionId, out.state || out);
      return out;
    } catch (err) {
      entry.booting = false;
      entry.bootingAvd = "";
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
    entry.uiVersion += 1;
    redraw();
    try {
      const out = await env.rpc("detach", { sessionID: entry.sessionId });
      if (out && typeof out === "object") applyPanelState(entry.sessionId, out.state || out);
      return out;
    } catch {
      return null;
    }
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
      return {
        bytes: base64ToBytes(shot.dataBase64),
        mime: shot.mime || "image/png",
        width: shot.width || 0,
        height: shot.height || 0,
        label,
      };
    }
    const out = await env.rpc("screenshot", {
      sessionID: entry.sessionId,
      recordFilmstrip: record,
      label,
    });
    const payload = extractFramePayload(out);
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
    if (!item || !item.dataBase64) return false;
    const bytes = base64ToBytes(item.dataBase64);
    const label = `${env.I18n.T("filmstrip.title")} · ${item.label || item.action || ""}`;
    const id = await attachBytesToChat(
      entry,
      bytes,
      item.mime || "image/png",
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
      changed = true;
    }
    if (entry.filmstripOpen !== prefs.filmstripOpen) {
      entry.filmstripOpen = prefs.filmstripOpen;
      changed = true;
    }
    if (changed) {
      entry.uiVersion += 1;
      syncStream(entry);
      redraw();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const entry of bySession.values()) {
      if (entry.trailTask) {
        try {
          task.cancel(entry.trailTask);
        } catch {
          // already fired
        }
        entry.trailTask = null;
      }
      try {
        entry.streamCtrl.dispose();
      } catch {
        // ignore
      }
      for (const cached of entry.filmstripImages.values()) {
        if (cached && cached.image) {
          try {
            env.Images.Release(cached.image);
          } catch {
            // already released
          }
        }
      }
      entry.filmstripImages.clear();
      if (entry.previewImage) {
        try {
          env.Images.Release(entry.previewImage);
        } catch {
          // already released
        }
        entry.previewImage = null;
      }
    }
    bySession.clear();
  }

  /**
   * @param {any} instance
   */
  function attachLocalAdb(instance) {
    localAdbInstance = instance;
  }

  return {
    bySession,
    attachLocalAdb,
    getSettings,
    updateSettings,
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
    refreshState,
    refreshDevices,
    refreshAll,
    loadFilmstrip,
    filmstripImage,
    selectedFilmstripEntry,
    previewImage,
    selectFilmstrip,
    clearFilmstrip,
    pushFilmstripEvent,
    loadApks,
    installApk,
    loadLogcat,
    clearLogcat,
    setLogLevel,
    setCrashOnly,
    setLogFilter,
    applyCrash,
    dismissCrash,
    pushTrail,
    displaySize,
    canUseLocalInput,
    performHumanInput,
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
    dispose,
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  FORM_FACTOR_PRESETS,
  PANEL_MODES,
  createState,
  extractFramePayload,
  extractPanel,
  findArray,
  formatAge,
  formatSize,
  joinTempPath,
  normalizeFilmstripEntry,
  normalizePanelPrefs,
  normalizeSettings,
  unwrapEventPayload,
};
