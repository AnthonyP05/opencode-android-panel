// Desktop-local ADB discovery, capture, input, and the LocalBridge worker that
// relays agent commands for a remote OpenCode server.

"use strict";

/**
 * @typedef {import("./shared/types.js").ToolInfo} ToolInfo
 * @typedef {import("./shared/types.js").DeviceRecord} DeviceRecord
 * @typedef {import("./shared/types.js").AvdRecord} AvdRecord
 * @typedef {import("./shared/types.js").DeviceMetadata} DeviceMetadata
 * @typedef {import("./shared/types.js").DeviceDisplay} DeviceDisplay
 * @typedef {import("./shared/types.js").Rotation} Rotation
 * @typedef {import("./shared/types.js").DeviceState} DeviceState
 * @typedef {import("./shared/types.js").DeviceConnection} DeviceConnection
 * @typedef {import("./shared/types.js").LogcatEntry} LogcatEntry
 * @typedef {import("./shared/types.js").CrashReport} CrashReport
 * @typedef {import("./shared/types.js").BridgeCommand} BridgeCommand
 */

const {
  base64ToBytes,
  bytesToBase64,
  findPngBytes,
} = require("./shared/encoding");
const { errorCode, errorMessage, makeRpcError, mayHaveExecuted } = require("./rpc");

/**
 * @typedef {{
 *   adb: ToolInfo,
 *   emulator: ToolInfo,
 *   ffmpeg: ToolInfo,
 *   sdkRoot: string,
 * }} LocalTools
 * @typedef {{
 *   promise: Promise<{ bytes: Uint8Array, width: number, height: number }>,
 *   kill: () => void,
 * }} CaptureHandle
 * @typedef {{
 *   running: boolean,
 *   registered: boolean,
 *   bridgeId: string,
 *   error: string,
 *   tokenPresent: boolean,
 * }} BridgeStatus
 * @typedef {{
 *   ok: boolean,
 *   result?: any,
 *   error?: { code: string, message: string, mayHaveExecuted: boolean },
 * }} CommandOutcome
 */

const PRESET_DIMENSIONS = Object.freeze({
  "compact-phone": { width: 720, height: 1520, density: 320 },
  "standard-phone": { width: 1080, height: 2400, density: 420 },
  "large-phone": { width: 1440, height: 3120, density: 560 },
  "foldable-cover": { width: 968, height: 2376, density: 420 },
  "foldable-unfolded": { width: 1856, height: 2160, density: 420 },
  tablet: { width: 1600, height: 2560, density: 320 },
});

/** @type {Record<string, string>} */
const KEY_NAMES = Object.freeze({
  back: "KEYCODE_BACK",
  home: "KEYCODE_HOME",
  recents: "KEYCODE_APP_SWITCH",
  appSwitch: "KEYCODE_APP_SWITCH",
  power: "KEYCODE_POWER",
  wakeup: "KEYCODE_WAKEUP",
  sleep: "KEYCODE_SLEEP",
  lock: "KEYCODE_SLEEP",
  enter: "KEYCODE_ENTER",
  tab: "KEYCODE_TAB",
  backspace: "KEYCODE_DEL",
  delete: "KEYCODE_FORWARD_DEL",
  forwardDelete: "KEYCODE_FORWARD_DEL",
  escape: "KEYCODE_ESCAPE",
  dpad_up: "KEYCODE_DPAD_UP",
  dpad_down: "KEYCODE_DPAD_DOWN",
  dpad_left: "KEYCODE_DPAD_LEFT",
  dpad_right: "KEYCODE_DPAD_RIGHT",
  dpad_center: "KEYCODE_DPAD_CENTER",
  arrowUp: "KEYCODE_DPAD_UP",
  arrowDown: "KEYCODE_DPAD_DOWN",
  arrowLeft: "KEYCODE_DPAD_LEFT",
  arrowRight: "KEYCODE_DPAD_RIGHT",
  move_home: "KEYCODE_MOVE_HOME",
  move_end: "KEYCODE_MOVE_END",
  moveHome: "KEYCODE_MOVE_HOME",
  moveEnd: "KEYCODE_MOVE_END",
  page_up: "KEYCODE_PAGE_UP",
  page_down: "KEYCODE_PAGE_DOWN",
  pageUp: "KEYCODE_PAGE_UP",
  pageDown: "KEYCODE_PAGE_DOWN",
  space: "KEYCODE_SPACE",
  menu: "KEYCODE_MENU",
  search: "KEYCODE_SEARCH",
  volume_up: "KEYCODE_VOLUME_UP",
  volume_down: "KEYCODE_VOLUME_DOWN",
  volumeUp: "KEYCODE_VOLUME_UP",
  volumeDown: "KEYCODE_VOLUME_DOWN",
  mute: "KEYCODE_MUTE",
  camera: "KEYCODE_CAMERA",
  media_play_pause: "KEYCODE_MEDIA_PLAY_PAUSE",
  media_next: "KEYCODE_MEDIA_NEXT",
  media_previous: "KEYCODE_MEDIA_PREVIOUS",
  media_stop: "KEYCODE_MEDIA_STOP",
  cut: "KEYCODE_CUT",
  copy: "KEYCODE_COPY",
  paste: "KEYCODE_PASTE",
});

const BRIDGE_BLOB_CHUNK = 512 * 1024;
const BRIDGE_MAX_BLOB_BYTES = 256 * 1024 * 1024;

/**
 * @returns {ToolInfo}
 */
function missingTool() {
  return { source: "missing", runnable: false };
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 */
function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, Number(value)));
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function toNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : Number(value);
}

/**
 * @param {unknown} err
 * @returns {number}
 */
function statusOf(err) {
  if (err && typeof err === "object") {
    const status = /** @type {any} */ (err).status;
    if (typeof status === "number" && Number.isFinite(status)) return status;
  }
  return 0;
}

/**
 * Guesses the user's home folder from the plugin's data/temp/download folders.
 * @param {any} App
 * @returns {string}
 */
function guessHome(App) {
  /** @type {string[]} */
  const dirs = [];
  try {
    const d = App.PluginDataDir();
    if (typeof d === "string" && d) dirs.push(d);
  } catch {
    // ignore
  }
  try {
    const t = App.TempDir();
    if (typeof t === "string" && t) dirs.push(t);
  } catch {
    // ignore
  }
  try {
    const dl = typeof App.DownloadsDir === "function" ? App.DownloadsDir() : null;
    if (typeof dl === "string" && dl) dirs.push(dl);
  } catch {
    // ignore
  }
  const patterns = [
    /^(.*?)[\\/]Library[\\/]Application Support/i,
    /^(.*?)[\\/]AppData[\\/]/i,
    /^(.*?)[\\/]\.local[\\/]/i,
    /^(.*?)[\\/]\.config[\\/]/i,
    /^(.*?)[\\/]\.cache[\\/]/i,
  ];
  for (const dir of dirs) {
    for (const re of patterns) {
      const m = dir.match(re);
      if (m && m[1] && m[1] !== "/" && !/^[A-Za-z]:$/.test(m[1])) {
        return m[1];
      }
    }
  }
  return "";
}

/**
 * @param {string} name
 * @param {string} platform
 * @param {{ adbPath?: string }} settings
 * @param {string} home
 * @returns {string[]}
 */
function candidatesFor(name, platform, settings, home) {
  const isWin = platform === "windows";
  /** @type {string[]} */
  const list = [];
  if (name === "adb" && settings && typeof settings.adbPath === "string" && settings.adbPath.trim() !== "") {
    list.push(settings.adbPath.trim());
  }
  /** @type {string[]} */
  const standard = [];
  if (home) {
    if (name === "adb") {
      if (isWin) standard.push(`${home}\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe`);
      else if (platform === "macos") standard.push(`${home}/Library/Android/sdk/platform-tools/adb`);
      else {
        standard.push(`${home}/Android/Sdk/platform-tools/adb`);
        standard.push(`${home}/Android/sdk/platform-tools/adb`);
      }
    } else if (name === "emulator") {
      if (isWin) standard.push(`${home}\\AppData\\Local\\Android\\Sdk\\emulator\\emulator.exe`);
      else if (platform === "macos") standard.push(`${home}/Library/Android/sdk/emulator/emulator`);
      else {
        standard.push(`${home}/Android/Sdk/emulator/emulator`);
        standard.push(`${home}/Android/sdk/emulator/emulator`);
      }
    }
  }
  if (name === "adb") {
    list.push("adb");
    if (!isWin) {
      standard.push("/usr/bin/adb", "/usr/local/bin/adb", "/opt/android-sdk/platform-tools/adb");
    }
  } else if (name === "emulator") {
    list.push("emulator");
  } else if (name === "ffmpeg") {
    list.push("ffmpeg");
    if (platform === "macos") standard.push("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg");
    else if (!isWin) standard.push("/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg");
  }
  for (const cand of standard) {
    if (cand && !list.includes(cand)) list.push(cand);
  }
  return list.filter((c) => typeof c === "string" && c.length > 0);
}

/**
 * @param {string} program
 * @param {string} [override]
 * @returns {"option" | "sdk" | "path"}
 */
function toolSource(program, override) {
  if (override && program === override) return "option";
  if (/[\\/](?:Android|android)[\\/](?:Sdk|sdk)[\\/]/.test(program)) return "sdk";
  if (/^[A-Za-z]:\\/.test(program)) return "path";
  return "path";
}

/**
 * @param {Uint8Array[]} chunks
 * @returns {Uint8Array}
 */
function concatChunks(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeInputText(text) {
  let out = "";
  for (const ch of text) {
    if (ch === " ") {
      out += "%s";
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      continue;
    }
    if (/[A-Za-z0-9_.:@+,=/-]/.test(ch)) {
      out += ch;
      continue;
    }
    if (ch.charCodeAt(0) < 128) {
      out += `\\${ch}`;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * @param {string} arg
 * @returns {string}
 */
function shellQuote(arg) {
  const s = String(arg);
  if (s === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * @param {string} text
 * @returns {string}
 */
function extractXml(text) {
  const start = text.indexOf("<hierarchy");
  const end = text.lastIndexOf(">");
  if (start >= 0 && end > start) {
    return text.slice(start, end + 1);
  }
  return "";
}

/**
 * @param {string} text
 * @returns {string}
 */
function hashString(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

/**
 * @param {string} stdout
 * @returns {Array<{ serial: string, state: string, tokens: Record<string, string> }>}
 */
function parseAdbDevices(stdout) {
  /** @type {Array<{ serial: string, state: string, tokens: Record<string, string> }>} */
  const out = [];
  const lines = String(stdout || "").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    /** @type {Record<string, string>} */
    const tokens = {};
    for (let i = 2; i < parts.length; i += 1) {
      const idx = parts[i].indexOf(":");
      if (idx > 0) {
        tokens[parts[i].slice(0, idx)] = parts[i].slice(idx + 1);
      }
    }
    out.push({ serial, state, tokens });
  }
  return out;
}

/**
 * @param {string} raw
 * @returns {DeviceState}
 */
function normalizeAdbState(raw) {
  const s = String(raw || "").toLowerCase();
  if (s === "device") return "device";
  if (s === "offline") return "offline";
  if (s === "unauthorized") return "unauthorized";
  if (s === "authorizing") return "authorizing";
  if (s === "recovery") return "recovery";
  if (s === "sideload") return "sideload";
  if (s === "bootloader") return "bootloader";
  if (s === "connecting") return "connecting";
  if (s.includes("no permissions") || s === "no-permissions") return "no-permissions";
  return "unknown";
}

/**
 * @param {string} serial
 * @param {Record<string, string>} tokens
 * @returns {DeviceConnection}
 */
function connectionFor(serial, tokens) {
  if (/^emulator-\d+$/.test(serial)) return "emulator";
  if (serial.includes("_adb-tls-") || serial.includes("._tcp")) return "mdns";
  if (tokens.usb) return "usb";
  if (/^[\w.-]+:\d+$/.test(serial)) return "network";
  return "unknown";
}

/**
 * @param {string} text
 * @returns {{ physicalWidth: number, physicalHeight: number, overrideWidth?: number, overrideHeight?: number }}
 */
function parseWmSize(text) {
  const phys = /Physical size:\s*(\d+)x(\d+)/i.exec(text);
  const over = /Override size:\s*(\d+)x(\d+)/i.exec(text);
  /** @type {{ physicalWidth: number, physicalHeight: number, overrideWidth?: number, overrideHeight?: number }} */
  const out = {
    physicalWidth: phys ? Number(phys[1]) : 0,
    physicalHeight: phys ? Number(phys[2]) : 0,
  };
  if (over) {
    out.overrideWidth = Number(over[1]);
    out.overrideHeight = Number(over[2]);
  }
  return out;
}

/**
 * @param {string} text
 * @returns {{ physical: number, override?: number }}
 */
function parseWmDensity(text) {
  const phys = /Physical density:\s*(\d+)/i.exec(text);
  const over = /Override density:\s*(\d+)/i.exec(text);
  /** @type {{ physical: number, override?: number }} */
  const out = { physical: phys ? Number(phys[1]) : 0 };
  if (over) out.override = Number(over[1]);
  return out;
}

/**
 * @param {string} text
 * @returns {LogcatEntry[]}
 */
function parseLogcat(text) {
  /** @type {LogcatEntry[]} */
  const entries = [];
  const lines = String(text || "").split(/\r?\n/);
  /** @type {LogcatEntry | null} */
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const m = /^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+)\s+(\d+)\s+(\d+)\s+([VDIWEF])\s+(.*?)\s*:\s?(.*)$/.exec(line);
    if (m) {
      const levelChar = m[4];
      /** @type {"V" | "D" | "I" | "W" | "E" | "F"} */
      const level =
        levelChar === "V" || levelChar === "D" || levelChar === "I" || levelChar === "W" || levelChar === "E" || levelChar === "F"
          ? levelChar
          : "I";
      current = {
        id: `log-${i}-${m[1]}-${m[2]}-${m[3]}`,
        timestamp: m[1],
        pid: Number(m[2]),
        tid: Number(m[3]),
        level,
        tag: m[5].trim(),
        message: m[6],
        raw: line,
      };
      entries.push(current);
    } else if (current) {
      current.message += `\n${line}`;
      current.raw += `\n${line}`;
    }
  }
  return entries;
}

/**
 * @param {LogcatEntry[]} entries
 * @returns {CrashReport | null}
 */
function parseCrashReport(entries) {
  let start = -1;
  for (let i = 0; i < entries.length; i += 1) {
    if (/FATAL EXCEPTION/i.test(entries[i].message)) {
      start = i;
      break;
    }
  }
  if (start < 0) {
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i].level === "F" || (entries[i].tag === "AndroidRuntime" && entries[i].level === "E" && /Exception|Error/.test(entries[i].message))) {
        start = i;
        break;
      }
    }
  }
  if (start < 0) return null;
  const block = [];
  const firstTag = entries[start].tag;
  for (let i = start; i < entries.length && block.length < 80; i += 1) {
    const e = entries[i];
    if (i > start) {
      const continuation = e.tag === firstTag || e.tag === "AndroidRuntime" || /^\s+at\s|^Caused by:|^\.\.\./.test(e.message);
      if (!continuation) break;
    }
    block.push(e);
  }
  let processName = "";
  let pid = 0;
  for (const e of block) {
    const pm = /Process:\s*([^,\s]+),\s*PID:\s*(\d+)/.exec(e.message);
    if (pm) {
      processName = pm[1];
      pid = Number(pm[2]);
      break;
    }
  }
  let exception = "";
  for (let i = 0; i < block.length; i += 1) {
    const msg = block[i].message.trim();
    if (!msg || /FATAL EXCEPTION/i.test(msg) || /^Process:/.test(msg)) continue;
    exception = msg.split("\n")[0];
    break;
  }
  if (!exception) {
    exception = "FATAL EXCEPTION";
  }
  const stackTrace = block.map((e) => e.raw).join("\n");
  const summary = processName ? `${processName}: ${exception}` : exception;
  const packageName = processName.includes(".") ? processName.split(":")[0] : processName || undefined;
  /** @type {CrashReport} */
  const report = {
    id: `crash-${hashString(stackTrace)}`,
    detectedAt: Date.now(),
    timestamp: block[0].timestamp,
    exception,
    summary,
    stackTrace,
  };
  if (processName) report.processName = processName;
  if (pid > 0) report.pid = pid;
  if (packageName) report.packageName = packageName;
  return report;
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function parseSnapshotList(text) {
  /** @type {string[]} */
  const names = [];
  const lines = String(text || "").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line === "OK" || /^KO:/i.test(line) || /^List of/i.test(line)) continue;
    const token = line.split(/\s+/)[0];
    if (token && !names.includes(token)) names.push(token);
  }
  return names;
}

/**
 * @param {any} res
 * @returns {string}
 */
function extractBridgeToken(res) {
  if (typeof res === "string") return res;
  if (!res || typeof res !== "object") return "";
  if (typeof res.bridgeToken === "string") return res.bridgeToken;
  if (typeof res.token === "string") return res.token;
  if (res.bridge && typeof res.bridge.token === "string") return res.bridge.token;
  return "";
}

/**
 * @param {any} res
 * @returns {BridgeCommand | null}
 */
function extractBridgeCommand(res) {
  if (!res || typeof res !== "object") return null;
  if (res.command && typeof res.command === "object") return /** @type {BridgeCommand} */ (res.command);
  if (Array.isArray(res.commands) && res.commands.length > 0) return /** @type {BridgeCommand} */ (res.commands[0]);
  if (typeof res.commandId === "string" && typeof res.op === "string") return /** @type {BridgeCommand} */ (res);
  return null;
}

/**
 * @param {string} op
 * @returns {string}
 */
function normalizeOp(op) {
  let s = String(op || "").trim();
  if (s.startsWith("device.")) s = s.slice(7);
  if (s.startsWith("action.")) s = s.slice(7);
  const lower = s.toLowerCase();
  /** @type {Record<string, string>} */
  const aliases = {
    longpress: "longpress",
    "long-press": "longpress",
    long_press: "longpress",
    openurl: "openurl",
    "open-url": "openurl",
    open_url: "openurl",
    formfactor: "formfactor",
    "form-factor": "formfactor",
    form_factor: "formfactor",
    startavd: "avd.start",
    stopavd: "avd.stop",
  };
  if (Object.prototype.hasOwnProperty.call(aliases, lower)) return aliases[lower];
  if (lower.startsWith("avd.")) return `avd.${lower.slice(4).replace(/[_-]/g, "")}`;
  if (lower.startsWith("wireless.")) return `wireless.${lower.slice(9).replace(/[_-]/g, "")}`;
  return lower;
}

/**
 * @param {any} env
 */
function createLocalAdb(env) {
  const I18n = env.I18n;
  const Process = env.Process;
  const App = env.App;
  const System = env.System;
  const Store = env.Store;

  /**
   * @param {string} key
   * @param {Record<string, any>} [args]
   * @returns {string}
   */
  function tr(key, args) {
    try {
      if (I18n && typeof I18n.T === "function") return I18n.T(key, args);
    } catch {
      // fall through to the key
    }
    return key;
  }

  let disposed = false;
  let version = 0;
  /** @type {Promise<LocalTools> | null} */
  let probing = null;
  /** @type {LocalTools} */
  let tools = { adb: missingTool(), emulator: missingTool(), ffmpeg: missingTool(), sdkRoot: "" };
  let lastToolsKey = "";
  /** @type {DeviceRecord[]} */
  let cachedDevices = [];
  /** @type {AvdRecord[]} */
  let cachedAvds = [];
  /** @type {Map<string, DeviceMetadata>} */
  const metadataBySerial = new Map();
  /** @type {Map<string, string>} */
  const avdNameBySerial = new Map();
  let lastRefreshAt = 0;
  /** @type {Promise<{ devices: DeviceRecord[], avds: AvdRecord[] }> | null} */
  let refreshPromise = null;
  let bridgeIdCache = "";
  /** @type {Set<CaptureHandle>} */
  const activeCaptures = new Set();

  /**
   * @typedef {{
   *   running: boolean,
   *   registered: boolean,
   *   bridgeId: string,
   *   token: string,
   *   error: string,
   *   generation: number,
   *   pollHandle: TaskHandle | null,
   *   heartbeatHandle: TaskHandle | null,
   * }} BridgeState
   */
  /** @type {BridgeState} */
  const bridge = {
    running: false,
    registered: false,
    bridgeId: "",
    token: "",
    error: "",
    generation: 0,
    pollHandle: null,
    heartbeatHandle: null,
  };

  function bump() {
    version += 1;
    if (!disposed) {
      try {
        env.onLocalChange();
      } catch {
        // The window may be going away.
      }
    }
  }

  function getBridgeId() {
    if (bridgeIdCache) return bridgeIdCache;
    try {
      const store = Store.Value("bridge-id", "");
      let id = store.Get();
      if (typeof id !== "string" || id.trim() === "") {
        id = System.RandomId();
        store.Set(id);
      }
      bridgeIdCache = id;
    } catch {
      bridgeIdCache = System.RandomId();
    }
    bridge.bridgeId = bridgeIdCache;
    return bridgeIdCache;
  }
  getBridgeId();

  /**
   * @param {string} program
   * @param {string[]} args
   * @param {RegExp} versionRe
   * @returns {Promise<{ ok: boolean, version?: string, error?: string }>}
   */
  async function probeTool(program, args, versionRe) {
    try {
      const out = await Process.RunAsync({ program, args, timeout: 4 });
      if (out && out.ok) {
        const text = `${out.stdout || ""}\n${out.stderr || ""}`;
        const m = text.match(versionRe);
        const versionText = m ? m[1] || m[0] : (text.split(/\r?\n/).find((l) => l.trim() !== "") || "").trim();
        return { ok: true, version: String(versionText).slice(0, 80) };
      }
      return { ok: false, error: out && out.error ? String(out.error) : "not runnable" };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }

  /**
   * @returns {Promise<LocalTools>}
   */
  async function probeAll() {
    const settings = env.getSettings();
    const platform = String(App.Platform || "linux");
    const home = guessHome(App);
    const adbCandidates = candidatesFor("adb", platform, settings, home);
    const emulatorCandidates = candidatesFor("emulator", platform, settings, home);
    const ffmpegCandidates = candidatesFor("ffmpeg", platform, settings, home);

    /** @type {ToolInfo} */
    let adb = missingTool();
    for (const cand of adbCandidates) {
      const r = await probeTool(cand, ["version"], /version\s+([0-9][0-9A-Za-z.+-]*)/i);
      if (r.ok) {
        adb = {
          path: cand,
          source: toolSource(cand, settings.adbPath),
          runnable: true,
          ...(r.version ? { version: r.version } : {}),
        };
        break;
      }
    }
    /** @type {ToolInfo} */
    let emulator = missingTool();
    for (const cand of emulatorCandidates) {
      const r = await probeTool(cand, ["-version"], /version\s+([0-9][0-9A-Za-z.+-]*)/i);
      if (r.ok) {
        emulator = {
          path: cand,
          source: toolSource(cand, ""),
          runnable: true,
          ...(r.version ? { version: r.version } : {}),
        };
        break;
      }
    }
    /** @type {ToolInfo} */
    let ffmpeg = missingTool();
    for (const cand of ffmpegCandidates) {
      const r = await probeTool(cand, ["-version"], /ffmpeg version\s+([0-9][0-9A-Za-z.+-]*)/i);
      if (r.ok) {
        ffmpeg = {
          path: cand,
          source: toolSource(cand, ""),
          runnable: true,
          ...(r.version ? { version: r.version } : {}),
        };
        break;
      }
    }
    /** @type {LocalTools} */
    const next = {
      adb,
      emulator,
      ffmpeg,
      sdkRoot: adb.source === "sdk" && adb.path ? adb.path.replace(/[\\/]platform-tools[\\/].*$/, "") : "",
    };
    const key = `${adb.runnable ? adb.path : ""}|${emulator.runnable ? emulator.path : ""}|${ffmpeg.runnable ? ffmpeg.path : ""}`;
    tools = next;
    if (key !== lastToolsKey) {
      lastToolsKey = key;
      bump();
    }
    return tools;
  }

  /**
   * @param {boolean} [force]
   * @returns {Promise<LocalTools>}
   */
  function refreshTools(force) {
    if (!force && probing) return probing;
    if (!force && lastToolsKey !== "") return Promise.resolve(tools);
    const p = probeAll().finally(() => {
      if (probing === p) probing = null;
    });
    probing = p;
    return p;
  }

  /**
   * @returns {string}
   */
  function requireAdb() {
    if (!tools.adb.runnable || !tools.adb.path) {
      throw makeRpcError(tr("error.adbNotFound"), "ADB_NOT_FOUND", 0, false, undefined);
    }
    return tools.adb.path;
  }

  /**
   * @returns {Promise<string>}
   */
  async function ensureAdb() {
    if (!tools.adb.runnable) {
      await refreshTools();
    }
    return requireAdb();
  }

  /**
   * @returns {string}
   */
  function requireEmulator() {
    if (!tools.emulator.runnable || !tools.emulator.path) {
      throw makeRpcError(tr("error.emulatorNotFound"), "EMULATOR_NOT_FOUND", 0, false, undefined);
    }
    return tools.emulator.path;
  }

  /**
   * @param {string} serial
   * @param {string[]} args
   * @param {{ timeout?: number, raw?: boolean }} [opts]
   * @returns {Promise<string>}
   */
  async function adbShell(serial, args, opts) {
    const adb = requireAdb();
    const timeout = opts && typeof opts.timeout === "number" ? opts.timeout : 15;
    const raw = !!(opts && opts.raw === true);
    const finalArgs = raw ? args : args.map(shellQuote);
    const out = await Process.RunAsync({
      program: adb,
      args: ["-s", serial, "shell", ...finalArgs],
      timeout,
    });
    if (!out || !out.ok) {
      const msg = `${(out && out.stderr) || ""}\n${(out && out.stdout) || ""}\n${(out && out.error) || ""}`.trim();
      throw makeRpcError(msg || tr("error.adbShellFailed"), "COMMAND_FAILED", 0, false, undefined);
    }
    return out.stdout || "";
  }

  /**
   * @param {string} serial
   * @param {boolean} [force]
   * @returns {Promise<DeviceMetadata | null>}
   */
  async function probeMetadata(serial, force) {
    if (!force && metadataBySerial.has(serial)) {
      return metadataBySerial.get(serial) || null;
    }
    const adb = requireAdb();
    /**
     * @param {string[]} args
     * @returns {Promise<ProcessOutput>}
     */
    const run = (args) => Process.RunAsync({ program: adb, args: ["-s", serial, "shell", ...args], timeout: 5 });
    try {
      const [sizeOut, densityOut, rotOut, relOut, sdkOut, abiOut, modelOut] = await Promise.all([
        run(["wm", "size"]),
        run(["wm", "density"]),
        run(["settings", "get", "system", "user_rotation"]),
        run(["getprop", "ro.build.version.release"]),
        run(["getprop", "ro.build.version.sdk"]),
        run(["getprop", "ro.product.cpu.abi"]),
        run(["getprop", "ro.product.model"]),
      ]);
      const size = parseWmSize(sizeOut.stdout || "");
      const densityInfo = parseWmDensity(densityOut.stdout || "");
      const physicalWidth = size.physicalWidth || 1080;
      const physicalHeight = size.physicalHeight || 2400;
      const baseWidth = size.overrideWidth || physicalWidth;
      const baseHeight = size.overrideHeight || physicalHeight;
      const rotRaw = Number.parseInt((rotOut.stdout || "0").trim(), 10);
      /** @type {Rotation} */
      const rotation = rotRaw === 1 || rotRaw === 2 || rotRaw === 3 ? rotRaw : 0;
      const landscape = rotation === 1 || rotation === 3;
      const density = densityInfo.override || densityInfo.physical || 420;
      /** @type {DeviceDisplay} */
      const display = {
        physicalWidth,
        physicalHeight,
        width: landscape ? baseHeight : baseWidth,
        height: landscape ? baseWidth : baseHeight,
        density,
        scale: density / 160,
        rotation,
        orientation: landscape ? "landscape" : "portrait",
      };
      if (size.overrideWidth) display.overrideWidth = size.overrideWidth;
      if (size.overrideHeight) display.overrideHeight = size.overrideHeight;
      if (densityInfo.physical) display.physicalDensity = densityInfo.physical;
      const sdkInt = Number.parseInt((sdkOut.stdout || "0").trim(), 10) || 0;
      /** @type {DeviceMetadata} */
      const metadata = {
        model: (modelOut.stdout || "").trim() || serial,
        manufacturer: "",
        androidRelease: (relOut.stdout || "").trim() || "",
        sdkInt,
        abi: (abiOut.stdout || "").trim() || "",
        display,
      };
      metadataBySerial.set(serial, metadata);
      return metadata;
    } catch {
      return metadataBySerial.get(serial) || null;
    }
  }

  /**
   * @param {string} serial
   * @returns {Promise<string>}
   */
  async function queryAvdName(serial) {
    if (!/^emulator-\d+$/.test(serial)) return "";
    try {
      const adb = requireAdb();
      const out = await Process.RunAsync({
        program: adb,
        args: ["-s", serial, "emu", "avd", "name"],
        timeout: 3,
      });
      if (!out || !out.ok) return "";
      const lines = String(out.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && l !== "OK");
      return lines[0] || "";
    } catch {
      return "";
    }
  }

  /**
   * @param {boolean} probe
   * @returns {Promise<DeviceRecord[]>}
   */
  async function listDevicesRaw(probe) {
    if (!tools.adb.runnable) {
      await refreshTools();
    }
    if (!tools.adb.runnable) return [];
    const adb = tools.adb.path;
    const out = await Process.RunAsync({ program: adb, args: ["devices", "-l"], timeout: 8 });
    if (!out || !out.ok) return [];
    const parsed = parseAdbDevices(out.stdout || "");
    const hostId = getBridgeId();
    /** @type {DeviceRecord[]} */
    const records = [];
    for (const item of parsed) {
      const state = normalizeAdbState(item.state);
      const connection = connectionFor(item.serial, item.tokens);
      const isEmulator = connection === "emulator";
      let avdName = avdNameBySerial.get(item.serial) || "";
      if (isEmulator && state === "device" && !avdName) {
        const queried = await queryAvdName(item.serial);
        if (queried) {
          avdName = queried;
          avdNameBySerial.set(item.serial, queried);
        }
      }
      /** @type {DeviceMetadata | undefined} */
      let metadata = metadataBySerial.get(item.serial);
      if (probe && state === "device") {
        const probed = await probeMetadata(item.serial, false);
        if (probed) metadata = probed;
      }
      const model = item.tokens.model ? item.tokens.model.replace(/_/g, " ") : "";
      const name = model || avdName || item.serial;
      const id = `desktop:${hostId}:${item.serial}`;
      /** @type {DeviceRecord} */
      const record = {
        id,
        key: { source: "desktop", hostId, serial: item.serial },
        source: "desktop",
        kind: isEmulator ? "emulator" : "physical",
        serial: item.serial,
        name,
        state,
        connection,
        attachable: state === "device",
        protected: false,
        agentPolicy: "allowed",
        ownedBy: null,
      };
      if (avdName) record.avdName = avdName;
      if (metadata) {
        record.metadata = metadata;
        record.metadataAt = System.Now();
      }
      records.push(record);
    }
    records.sort((a, b) => {
      const ak = a.kind === "emulator" ? "0" : "1";
      const bk = b.kind === "emulator" ? "0" : "1";
      if (ak !== bk) return ak < bk ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return records;
  }

  /**
   * @param {DeviceRecord[]} devices
   * @returns {Promise<AvdRecord[]>}
   */
  async function listAvdsRaw(devices) {
    if (!tools.emulator.runnable) {
      await refreshTools();
    }
    if (!tools.emulator.runnable) return [];
    const emulator = tools.emulator.path;
    const out = await Process.RunAsync({ program: emulator, args: ["-list-avds"], timeout: 8 });
    if (!out || !out.ok) return [];
    const hostId = getBridgeId();
    /** @type {Map<string, string>} */
    const running = new Map();
    for (const dev of devices) {
      if (dev.kind === "emulator" && dev.avdName && dev.state === "device") {
        running.set(dev.avdName, dev.serial);
      }
    }
    /** @type {AvdRecord[]} */
    const avds = [];
    const lines = String(out.stdout || "").split(/\r?\n/);
    for (const raw of lines) {
      const name = raw.trim();
      if (!name || name.startsWith("INFO") || name.startsWith("WARNING") || name.startsWith("*")) continue;
      const serial = running.get(name);
      /** @type {AvdRecord} */
      const avd = {
        id: `desktop:${hostId}:avd:${name}`,
        name,
        source: "desktop",
        hostId,
        state: serial ? "running" : "stopped",
        protected: false,
      };
      if (serial) avd.serial = serial;
      avds.push(avd);
    }
    return avds;
  }

  /**
   * @param {boolean} [force]
   * @returns {Promise<{ devices: DeviceRecord[], avds: AvdRecord[] }>}
   */
  async function refresh(force) {
    if (disposed) return { devices: cachedDevices.slice(), avds: cachedAvds.slice() };
    const now = System.Now();
    if (!force && refreshPromise) return refreshPromise;
    if (!force && now - lastRefreshAt < 1500) {
      return { devices: cachedDevices.slice(), avds: cachedAvds.slice() };
    }
    const p = (async () => {
      try {
        await refreshTools();
        const devices = await listDevicesRaw(true);
        const avds = await listAvdsRaw(devices);
        cachedDevices = devices;
        cachedAvds = avds;
        lastRefreshAt = System.Now();
        bump();
        return { devices: cachedDevices.slice(), avds: cachedAvds.slice() };
      } catch {
        return { devices: cachedDevices.slice(), avds: cachedAvds.slice() };
      }
    })();
    refreshPromise = p;
    try {
      return await p;
    } finally {
      if (refreshPromise === p) refreshPromise = null;
    }
  }

  /**
   * Starts one `adb exec-out screencap -p` capture, returning its bytes and IHDR size.
   * @param {string} serial
   * @param {number} [timeoutSec]
   * @returns {CaptureHandle}
   */
  function startCapture(serial, timeoutSec) {
    const adb = requireAdb();
    /** @type {Uint8Array[]} */
    const chunks = [];
    const handle = Process.Spawn({
      program: adb,
      args: ["-s", serial, "exec-out", "screencap", "-p"],
      encoding: "bytes",
      timeout: typeof timeoutSec === "number" && timeoutSec > 0 ? timeoutSec : 12,
    });
    const conn = handle.OutputBytes.Connect(
      (/** @type {ProcessStream} */ stream, /** @type {Uint8Array} */ bytes) => {
        if (stream === "stdout" && bytes && bytes.length > 0) {
          chunks.push(bytes);
        }
      },
    );
    /** @type {CaptureHandle | null} */
    let capture = null;
    const promise = (async () => {
      try {
        const exit = await handle.WaitAsync();
        if (!exit || exit.code !== 0) {
          if (chunks.length === 0) {
            const msg = exit && exit.error ? exit.error : tr("error.screencapFailed");
            throw makeRpcError(msg, "COMMAND_FAILED", 0, false, undefined);
          }
        }
        const all = concatChunks(chunks);
        const png = findPngBytes(all);
        if (!png) {
          throw makeRpcError(tr("error.screencapNoPng"), "COMMAND_FAILED", 0, false, undefined);
        }
        return { bytes: png.bytes, width: png.width, height: png.height };
      } finally {
        try {
          conn.Disconnect();
        } catch {
          // already disconnected
        }
        if (capture) activeCaptures.delete(capture);
      }
    })();
    capture = {
      promise,
      kill: () => {
        try {
          handle.Kill();
        } catch {
          // already exited
        }
      },
    };
    activeCaptures.add(capture);
    return capture;
  }

  /**
   * @param {string} serial
   * @param {number} [timeoutSec]
   * @returns {Promise<{ bytes: Uint8Array, width: number, height: number }>}
   */
  async function captureFrame(serial, timeoutSec) {
    return startCapture(serial, timeoutSec).promise;
  }

  /**
   * @param {string} serial
   * @param {string} key
   * @returns {Promise<void>}
   */
  async function keyEvent(serial, key) {
    if (key === "selectAll") {
      await adbShell(serial, ["input", "keycombination", "113", "29"]);
      return;
    }
    if (key === "undo") {
      await adbShell(serial, ["input", "keycombination", "113", "54"]);
      return;
    }
    let name = "";
    if (Object.prototype.hasOwnProperty.call(KEY_NAMES, key)) {
      name = KEY_NAMES[key];
    } else if (/^KEYCODE_[A-Z0-9_]+$/.test(key)) {
      name = key;
    } else if (/^\d+$/.test(key)) {
      name = key;
    } else if (/^[A-Za-z0-9_]+$/.test(key)) {
      name = `KEYCODE_${key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()}`;
    }
    if (!name) {
      throw makeRpcError(tr("error.unknownKey", { key }), "INVALID_ARGUMENT", 0, false, undefined);
    }
    await adbShell(serial, ["input", "keyevent", name]);
  }

  /**
   * @param {string} serial
   * @param {number} direction
   * @returns {Promise<void>}
   */
  async function rotate(serial, direction) {
    const curText = await adbShell(serial, ["settings", "get", "system", "user_rotation"]);
    const current = Number.parseInt(curText.trim(), 10);
    const base = Number.isFinite(current) ? current : 0;
    const next = (base + (direction < 0 ? 3 : 1)) % 4;
    await rotateTo(serial, next);
  }

  /**
   * @param {string} serial
   * @param {number} target
   * @returns {Promise<void>}
   */
  async function rotateTo(serial, target) {
    const rotation = ((Math.round(target) % 4) + 4) % 4;
    const adb = requireAdb();
    const fixed = await Process.RunAsync({
      program: adb,
      args: ["-s", serial, "shell", "wm", "fixed-to-user-rotation", "enabled"],
      timeout: 10,
    });
    const lock = await Process.RunAsync({
      program: adb,
      args: ["-s", serial, "shell", "wm", "user-rotation", "lock", String(rotation)],
      timeout: 10,
    });
    if (!lock || !lock.ok || (fixed && fixed.ok === false)) {
      await adbShell(serial, ["settings", "put", "system", "accelerometer_rotation", "0"]);
      await adbShell(serial, ["settings", "put", "system", "user_rotation", String(rotation)]);
    }
    await task.wait(0.4);
    await probeMetadata(serial, true);
  }

  /**
   * @param {string} serial
   * @param {string} mode
   * @returns {Promise<{ ok: boolean, mode: string }>}
   */
  async function appearance(serial, mode) {
    let target = String(mode || "").toLowerCase();
    if (target === "toggle" || target === "" || target === "auto") {
      const out = await adbShell(serial, ["cmd", "uimode", "night"]);
      target = /yes/i.test(out) ? "light" : "dark";
    }
    const dark = target === "dark" || target === "yes" || target === "on" || target === "true";
    await adbShell(serial, ["cmd", "uimode", "night", dark ? "yes" : "no"]);
    return { ok: true, mode: dark ? "dark" : "light" };
  }

  /**
   * @param {string} serial
   * @param {{ preset?: string, width?: number, height?: number, density?: number }} opts
   * @returns {Promise<void>}
   */
  async function applyFormFactor(serial, opts) {
    const preset = String((opts && opts.preset) || "").toLowerCase();
    if (preset === "native") {
      await adbShell(serial, ["wm", "size", "reset"]);
      await adbShell(serial, ["wm", "density", "reset"]);
    } else {
      let width = Number(opts && opts.width) || 0;
      let height = Number(opts && opts.height) || 0;
      let density = Number(opts && opts.density) || 0;
      if ((!width || !height) && preset) {
        const dims = /** @type {Record<string, { width: number, height: number, density: number }>} */ (PRESET_DIMENSIONS)[preset];
        if (dims) {
          width = dims.width;
          height = dims.height;
          density = density || dims.density;
        }
      }
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw makeRpcError(tr("error.formFactorNeeds"), "INVALID_ARGUMENT", 0, false, undefined);
      }
      await adbShell(serial, ["wm", "size", `${Math.round(width)}x${Math.round(height)}`]);
      if (density > 0) {
        await adbShell(serial, ["wm", "density", String(Math.round(density))]);
      }
    }
    await task.wait(0.35);
    await probeMetadata(serial, true);
  }

  /**
   * @param {string} serial
   * @param {string} pkg
   * @returns {Promise<{ ok: boolean, packageName: string }>}
   */
  async function launchPackage(serial, pkg) {
    const packageName = String(pkg || "").trim();
    if (!packageName) {
      throw makeRpcError(tr("error.packageRequired"), "INVALID_ARGUMENT", 0, false, undefined);
    }
    const out = await adbShell(serial, [
      "am",
      "start",
      "-a",
      "android.intent.action.MAIN",
      "-c",
      "android.intent.category.LAUNCHER",
      "-p",
      packageName,
    ]);
    if (/Error:|does not exist|not found/i.test(out) && !/Starting:/i.test(out)) {
      const monkey = await adbShell(serial, [
        "monkey",
        "-p",
        packageName,
        "-c",
        "android.intent.category.LAUNCHER",
        "1",
      ]);
      if (/No activities found|monkey aborted|No activities/i.test(monkey)) {
        throw makeRpcError(monkey.trim() || tr("error.launchFailed", { package: packageName }), "COMMAND_FAILED", 0, true, undefined);
      }
    }
    return { ok: true, packageName };
  }

  /**
   * @param {string} serial
   * @param {string} url
   * @returns {Promise<{ ok: boolean, url: string }>}
   */
  async function openUrl(serial, url) {
    const target = String(url || "").trim();
    if (!target) {
      throw makeRpcError(tr("error.urlRequired"), "INVALID_ARGUMENT", 0, false, undefined);
    }
    const out = await adbShell(serial, ["am", "start", "-a", "android.intent.action.VIEW", "-d", target]);
    if (/^Error:|Error type/i.test(out.trim())) {
      throw makeRpcError(out.trim(), "COMMAND_FAILED", 0, true, undefined);
    }
    return { ok: true, url: target };
  }

  /**
   * @param {string} serial
   * @returns {Promise<{ mime: string, dataBase64: string, width: number, height: number, capturedAt: number }>}
   */
  async function screenshot(serial) {
    const png = await captureFrame(serial, 12);
    return {
      mime: "image/png",
      dataBase64: bytesToBase64(png.bytes),
      width: png.width,
      height: png.height,
      capturedAt: System.Now(),
    };
  }

  /**
   * @param {string} serial
   * @returns {Promise<{ xml: string, text: string }>}
   */
  async function snapshot(serial) {
    const adb = requireAdb();
    let out = await Process.RunAsync({
      program: adb,
      args: ["-s", serial, "exec-out", "uiautomator", "dump", "/dev/tty"],
      timeout: 20,
    });
    let xml = extractXml((out && out.stdout) || "");
    if (!xml) {
      await Process.RunAsync({
        program: adb,
        args: ["-s", serial, "shell", "uiautomator", "dump", "/sdcard/window_dump.xml"],
        timeout: 20,
      });
      out = await Process.RunAsync({
        program: adb,
        args: ["-s", serial, "exec-out", "cat", "/sdcard/window_dump.xml"],
        timeout: 15,
      });
      xml = extractXml((out && out.stdout) || "");
    }
    if (!xml) {
      throw makeRpcError(tr("error.uiDumpFailed"), "COMMAND_FAILED", 0, false, undefined);
    }
    return { xml, text: xml };
  }

  /**
   * @param {string} serial
   * @param {{ tail?: number, buffer?: string, level?: string, filter?: string }} [opts]
   * @returns {Promise<{ entries: LogcatEntry[], text: string }>}
   */
  async function logcat(serial, opts) {
    const adb = requireAdb();
    const options = opts || {};
    const tail = Math.round(clampNumber(options.tail === undefined ? 400 : options.tail, 20, 2000));
    const buffer = typeof options.buffer === "string" && options.buffer ? options.buffer : "main";
    const args = ["-s", serial, "logcat", "-d", "-v", "threadtime", "-t", String(tail)];
    if (buffer === "crash") args.push("-b", "crash");
    else if (buffer === "all") args.push("-b", "all");
    const out = await Process.RunAsync({ program: adb, args, timeout: 15 });
    const text = (out && out.stdout) || "";
    let entries = parseLogcat(text);
    const level = String(options.level || "all").toLowerCase();
    if (level === "error" || level === "warn" || level === "info") {
      const allowed =
        level === "error" ? ["E", "F"] : level === "warn" ? ["W", "E", "F"] : ["I", "W", "E", "F"];
      entries = entries.filter((e) => allowed.includes(e.level));
    }
    const filter = String(options.filter || "").trim().toLowerCase();
    if (filter) {
      entries = entries.filter((e) => `${e.tag} ${e.message}`.toLowerCase().includes(filter));
    }
    return { entries, text };
  }

  /**
   * @param {string} serial
   * @param {{ packageName?: string }} [opts]
   * @returns {Promise<{ crash: CrashReport | null, text: string }>}
   */
  async function detectCrash(serial, opts) {
    const adb = requireAdb();
    let out = await Process.RunAsync({
      program: adb,
      args: ["-s", serial, "logcat", "-d", "-v", "threadtime", "-b", "crash", "-t", "120"],
      timeout: 15,
    });
    let text = (out && out.stdout) || "";
    let entries = parseLogcat(text);
    let crash = parseCrashReport(entries);
    if (!crash) {
      out = await Process.RunAsync({
        program: adb,
        args: ["-s", serial, "logcat", "-d", "-v", "threadtime", "-t", "600"],
        timeout: 15,
      });
      text = (out && out.stdout) || "";
      entries = parseLogcat(text);
      crash = parseCrashReport(entries);
      if (crash && opts && opts.packageName) {
        const wanted = String(opts.packageName);
        if (crash.packageName && crash.packageName !== wanted && !crash.processName?.startsWith(wanted)) {
          crash = null;
        }
      }
    }
    return { crash, text };
  }

  /**
   * @param {string} serial
   * @param {string} apkPath
   * @param {boolean} launch
   * @param {string} packageName
   * @returns {Promise<{ ok: boolean, packageName: string, launched: boolean }>}
   */
  async function installApk(serial, apkPath, launch, packageName) {
    const adb = requireAdb();
    const out = await Process.RunAsync({
      program: adb,
      args: ["-s", serial, "install", "-r", apkPath],
      timeout: 180,
    });
    const text = `${(out && out.stdout) || ""}\n${(out && out.stderr) || ""}`.trim();
    if (!out || !out.ok || /Failure|Error:/i.test(text)) {
      throw makeRpcError(text || tr("error.installFailed"), "INSTALL_FAILED", 0, false, undefined);
    }
    let launched = false;
    if (launch && packageName) {
      try {
        await launchPackage(serial, packageName);
        launched = true;
      } catch {
        launched = false;
      }
    }
    return { ok: true, packageName: packageName || "", launched };
  }

  /**
   * @param {string} serial
   * @param {string} packageName
   * @returns {Promise<{ ok: boolean, packageName: string }>}
   */
  async function uninstallPackage(serial, packageName) {
    const pkg = String(packageName || "").trim();
    if (!pkg) throw makeRpcError(tr("error.packageRequired"), "INVALID_ARGUMENT", 0, false, undefined);
    const adb = requireAdb();
    const out = await Process.RunAsync({ program: adb, args: ["-s", serial, "uninstall", pkg], timeout: 60 });
    const text = `${(out && out.stdout) || ""}\n${(out && out.stderr) || ""}`.trim();
    if (!out || !out.ok || /Failure/i.test(text)) {
      throw makeRpcError(text || tr("error.uninstallFailed"), "COMMAND_FAILED", 0, false, undefined);
    }
    return { ok: true, packageName: pkg };
  }

  /**
   * @param {string} serial
   * @param {string} kind
   * @param {Record<string, any>} params
   * @returns {Promise<any>}
   */
  async function input(serial, kind, params) {
    const p = params || {};
    await ensureAdb();
    if (!serial) {
      throw makeRpcError(tr("error.noDeviceSerial"), "DEVICE_NOT_FOUND", 0, false, undefined);
    }
    if (kind === "tap") {
      const x = Math.round(Number(p.x) || 0);
      const y = Math.round(Number(p.y) || 0);
      const duration = Number(p.durationMs);
      if (Number.isFinite(duration) && duration >= 400) {
        const clamped = Math.round(clampNumber(duration, 400, 10000));
        await adbShell(serial, ["input", "swipe", String(x), String(y), String(x), String(y), String(clamped)]);
      } else {
        await adbShell(serial, ["input", "tap", String(x), String(y)]);
      }
      return { ok: true, x, y };
    }
    if (kind === "swipe") {
      const x1 = Math.round(Number(p.x1) || 0);
      const y1 = Math.round(Number(p.y1) || 0);
      const x2 = Math.round(Number(p.x2) || 0);
      const y2 = Math.round(Number(p.y2) || 0);
      const durationMs = Math.round(clampNumber(p.durationMs === undefined ? 250 : p.durationMs, 50, 5000));
      await adbShell(serial, ["input", "swipe", String(x1), String(y1), String(x2), String(y2), String(durationMs)]);
      return { ok: true };
    }
    if (kind === "longPress" || kind === "long-press" || kind === "longpress") {
      const x = Math.round(Number(p.x) || 0);
      const y = Math.round(Number(p.y) || 0);
      const durationMs = Math.round(clampNumber(p.durationMs === undefined ? 650 : p.durationMs, 400, 5000));
      await adbShell(serial, ["input", "swipe", String(x), String(y), String(x), String(y), String(durationMs)]);
      return { ok: true };
    }
    if (kind === "type") {
      const text = String(p.text === undefined ? "" : p.text);
      if (text.length === 0) return { ok: true };
      await adbShell(serial, ["input", "text", escapeInputText(text)], { raw: true });
      return { ok: true };
    }
    if (kind === "key") {
      await keyEvent(serial, String(p.key || ""));
      return { ok: true };
    }
    if (kind === "rotate") {
      if (typeof p.rotation === "number" && Number.isFinite(p.rotation)) {
        await rotateTo(serial, p.rotation);
      } else {
        await rotate(serial, p.direction === "left" ? -1 : 1);
      }
      return { ok: true };
    }
    if (kind === "appearance") {
      return appearance(serial, String(p.mode || (p.dark === true ? "dark" : p.dark === false ? "light" : "toggle")));
    }
    if (kind === "formFactor") {
      await applyFormFactor(serial, p);
      return { ok: true };
    }
    if (kind === "launch") {
      return launchPackage(serial, String(p.packageName || p.package || ""));
    }
    if (kind === "openUrl") {
      return openUrl(serial, String(p.url || ""));
    }
    if (kind === "screenshot") {
      return screenshot(serial);
    }
    if (kind === "snapshot") {
      return snapshot(serial);
    }
    if (kind === "logcat") {
      return logcat(serial, p);
    }
    if (kind === "crash") {
      return detectCrash(serial, p);
    }
    throw makeRpcError(tr("error.unsupportedAction", { action: kind }), "INVALID_ARGUMENT", 0, false, undefined);
  }

  /**
   * @param {string} name
   * @param {{ headless?: boolean, wipeData?: boolean }} [opts]
   * @returns {Promise<{ ok: boolean, name: string }>}
   */
  async function startAvd(name, opts) {
    const avdName = String(name || "").trim();
    if (!avdName) throw makeRpcError(tr("error.avdNameRequired"), "INVALID_ARGUMENT", 0, false, undefined);
    const emulator = requireEmulator();
    const args = ["-avd", avdName, "-no-boot-anim", "-gpu", "auto"];
    if (opts && opts.headless === true) args.push("-no-window");
    if (opts && opts.wipeData === true) args.push("-wipe-data");
    const handle = Process.Spawn({ program: emulator, args, detached: true });
    handle.Exited.Connect(() => {
      void refresh(true);
    });
    return { ok: true, name: avdName };
  }

  /**
   * @param {string} nameOrSerial
   * @returns {Promise<string>}
   */
  async function resolveSerialForAvd(nameOrSerial) {
    const key = String(nameOrSerial || "").trim();
    if (!key) return "";
    if (/^emulator-\d+$/.test(key) || key.includes(":")) return key;
    for (const dev of cachedDevices) {
      if (dev.avdName === key || dev.serial === key) return dev.serial;
    }
    const devices = await listDevicesRaw(false);
    for (const dev of devices) {
      if (dev.avdName === key || dev.serial === key) return dev.serial;
    }
    return "";
  }

  /**
   * @param {string} nameOrSerial
   * @returns {Promise<{ ok: boolean }>}
   */
  async function stopAvd(nameOrSerial) {
    const serial = await resolveSerialForAvd(nameOrSerial);
    if (!serial) {
      throw makeRpcError(tr("error.avdNotRunning"), "AVD_NOT_RUNNING", 0, false, undefined);
    }
    const adb = requireAdb();
    const out = await Process.RunAsync({ program: adb, args: ["-s", serial, "emu", "kill"], timeout: 10 });
    if (!out || !out.ok) {
      const msg = `${(out && out.stderr) || ""}\n${(out && out.stdout) || ""}`.trim();
      throw makeRpcError(msg || tr("error.avdStopFailed"), "COMMAND_FAILED", 0, false, undefined);
    }
    for (let i = 0; i < 16; i += 1) {
      await task.wait(0.5);
      const devices = await listDevicesRaw(false);
      if (!devices.some((d) => d.serial === serial)) break;
    }
    cachedDevices = cachedDevices.filter((d) => d.serial !== serial);
    await refresh(true);
    return { ok: true };
  }

  /**
   * @param {string} name
   * @param {{ headless?: boolean }} [opts]
   * @returns {Promise<{ ok: boolean }>}
   */
  async function restartAvd(name, opts) {
    try {
      await stopAvd(name);
    } catch {
      // It may already be stopped.
    }
    await startAvd(name, opts);
    return { ok: true };
  }

  /**
   * @param {string} name
   * @param {boolean} confirm
   * @returns {Promise<{ ok: boolean }>}
   */
  async function wipeAvd(name, confirm) {
    if (confirm !== true) {
      throw makeRpcError(tr("error.confirmWipe"), "CONFIRMATION_REQUIRED", 0, false, undefined);
    }
    try {
      await stopAvd(name);
    } catch {
      // Wiping a stopped AVD is fine.
    }
    await startAvd(name, { headless: true, wipeData: true });
    return { ok: true };
  }

  /**
   * @param {string} avdName
   * @returns {Promise<string[]>}
   */
  async function listSnapshots(avdName) {
    const serial = await resolveSerialForAvd(avdName);
    if (!serial) return [];
    const adb = requireAdb();
    const out = await Process.RunAsync({
      program: adb,
      args: ["-s", serial, "emu", "avd", "snapshot", "list"],
      timeout: 10,
    });
    if (!out || !out.ok) return [];
    return parseSnapshotList(out.stdout || "");
  }

  /**
   * @param {string} avdName
   * @param {string} action
   * @param {string} snapshotName
   * @returns {Promise<{ ok: boolean, snapshot: string }>}
   */
  async function snapshotCommand(avdName, action, snapshotName) {
    const name = String(snapshotName || "").trim();
    if (!name) throw makeRpcError(tr("error.snapshotNameRequired"), "INVALID_ARGUMENT", 0, false, undefined);
    const serial = await resolveSerialForAvd(avdName);
    if (!serial) throw makeRpcError(tr("error.avdNotRunning"), "AVD_NOT_RUNNING", 0, false, undefined);
    const adb = requireAdb();
    const out = await Process.RunAsync({
      program: adb,
      args: ["-s", serial, "emu", "avd", "snapshot", action, name],
      timeout: 30,
    });
    const text = `${(out && out.stdout) || ""}\n${(out && out.stderr) || ""}`.trim();
    if (!out || !out.ok || /KO:|error|failed/i.test(text)) {
      throw makeRpcError(text || tr("error.snapshotFailed", { action }), "SNAPSHOT_FAILED", 0, false, undefined);
    }
    return { ok: true, snapshot: name };
  }

  /**
   * @param {string} address
   * @param {string} code
   * @returns {Promise<{ ok: boolean, address: string, message: string }>}
   */
  async function wirelessPair(address, code) {
    const addr = String(address || "").trim();
    const pairingCode = String(code || "").trim();
    if (!addr || !pairingCode) {
      throw makeRpcError(tr("error.wirelessPairInput"), "INVALID_ARGUMENT", 0, false, undefined);
    }
    const adb = await ensureAdb();
    const out = await Process.RunAsync({ program: adb, args: ["pair", addr, pairingCode], timeout: 25 });
    const text = `${(out && out.stdout) || ""}\n${(out && out.stderr) || ""}`.trim();
    if (!out || !out.ok || (/failed|error|unable/i.test(text) && !/successfully paired/i.test(text))) {
      throw makeRpcError(text || tr("error.wirelessPairFailed"), "WIRELESS_FAILED", 0, false, undefined);
    }
    await refresh(true);
    return { ok: true, address: addr, message: text };
  }

  /**
   * @param {string} address
   * @returns {Promise<{ ok: boolean, address: string, message: string }>}
   */
  async function wirelessConnect(address) {
    const addr = String(address || "").trim();
    if (!addr) {
      throw makeRpcError(tr("error.wirelessAddressRequired"), "INVALID_ARGUMENT", 0, false, undefined);
    }
    const adb = await ensureAdb();
    const out = await Process.RunAsync({ program: adb, args: ["connect", addr], timeout: 15 });
    const text = `${(out && out.stdout) || ""}\n${(out && out.stderr) || ""}`.trim();
    if (!out || !out.ok || /failed|unable to connect|cannot connect/i.test(text)) {
      throw makeRpcError(text || tr("error.wirelessConnectFailed"), "WIRELESS_FAILED", 0, false, undefined);
    }
    await refresh(true);
    return { ok: true, address: addr, message: text };
  }

  /**
   * @returns {Promise<{ services: Array<{ name: string, type: string, address: string }> }>}
   */
  async function wirelessDiscover() {
    const adb = await ensureAdb();
    const out = await Process.RunAsync({ program: adb, args: ["mdns", "services"], timeout: 10 });
    /** @type {Array<{ name: string, type: string, address: string }>} */
    const services = [];
    for (const raw of String((out && out.stdout) || "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || /^List of discovered/i.test(line)) continue;
      const parts = line.split(/\s+/);
      const typeIdx = parts.findIndex((p) => p.includes("_tcp") || p.includes("_udp"));
      if (typeIdx < 0) continue;
      const type = parts[typeIdx];
      const rest = parts.slice(typeIdx + 1);
      const address = rest.find((p) => /:\d+$/.test(p)) || rest[rest.length - 1] || "";
      const name = rest.filter((p) => !/:\d+$/.test(p)).join(" ") || parts[0];
      services.push({ name, type, address });
    }
    return { services };
  }

  /**
   * @param {string} address
   * @returns {Promise<{ ok: boolean }>}
   */
  async function wirelessDisconnect(address) {
    const addr = String(address || "").trim();
    if (!addr) throw makeRpcError(tr("error.wirelessAddressRequired"), "INVALID_ARGUMENT", 0, false, undefined);
    const adb = await ensureAdb();
    await Process.RunAsync({ program: adb, args: ["disconnect", addr], timeout: 10 });
    await refresh(true);
    return { ok: true };
  }

  /**
   * @returns {{ adb: boolean, emulator: boolean, ffmpeg: boolean, aapt2: boolean, sdkRoot: string }}
   */
  function toolsSummary() {
    return {
      adb: tools.adb.runnable === true,
      emulator: tools.emulator.runnable === true,
      ffmpeg: tools.ffmpeg.runnable === true,
      aapt2: false,
      sdkRoot: tools.sdkRoot || "",
    };
  }

  /**
   * @returns {string[]}
   */
  function safeSessionIds() {
    try {
      const ids = env.getSessionIds();
      return Array.isArray(ids) ? ids.filter((id) => typeof id === "string" && id).slice(0, 64) : [];
    } catch {
      return [];
    }
  }

  /**
   * @param {number} generation
   * @returns {boolean}
   */
  function bridgeAlive(generation) {
    return !disposed && bridge.running && bridge.generation === generation;
  }

  /**
   * @param {string} relPath
   * @returns {string}
   */
  function joinTempPath(relPath) {
    let base = "";
    try {
      base = App.TempDir() || "";
    } catch {
      base = "";
    }
    const sep = String(App.Platform || "") === "windows" ? "\\" : "/";
    const cleanBase = base.replace(/[\\/]+$/, "");
    const cleanRel = relPath.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
    return cleanBase ? `${cleanBase}${sep}${cleanRel}` : cleanRel;
  }

  /**
   * @param {string} serial
   * @returns {{ width: number, height: number, rotation: Rotation }}
   */
  function displayInfo(serial) {
    const meta = metadataBySerial.get(serial);
    if (meta && meta.display) {
      return {
        width: meta.display.width,
        height: meta.display.height,
        rotation: meta.display.rotation,
      };
    }
    return { width: 1080, height: 2400, rotation: 0 };
  }

  /**
   * @param {Record<string, any>} args
   * @param {string} serial
   * @returns {{ x: number, y: number }}
   */
  function bridgePoint(args, serial) {
    const info = displayInfo(serial);
    const unit = String(args.unit || "").toLowerCase();
    const px = args.x === undefined ? undefined : toNumber(args.x);
    const py = args.y === undefined ? undefined : toNumber(args.y);
    let x = px;
    let y = py;
    if (args.nx !== undefined || args.ny !== undefined) {
      x = toNumber(args.nx === undefined ? 0.5 : args.nx) * info.width;
      y = toNumber(args.ny === undefined ? 0.5 : args.ny) * info.height;
    } else if (unit === "percent") {
      x = ((x === undefined ? 50 : x) / 100) * info.width;
      y = ((y === undefined ? 50 : y) / 100) * info.height;
    } else if (unit === "normalized" || unit === "fraction") {
      x = (x === undefined ? 0.5 : x) * info.width;
      y = (y === undefined ? 0.5 : y) * info.height;
    }
    return {
      x: Math.round(Number.isFinite(x) ? /** @type {number} */ (x) : 0),
      y: Math.round(Number.isFinite(y) ? /** @type {number} */ (y) : 0),
    };
  }

  /**
   * @param {Record<string, any>} args
   * @param {string} serial
   * @returns {{ x1: number, y1: number, x2: number, y2: number }}
   */
  function bridgeSwipeParams(args, serial) {
    const info = displayInfo(serial);
    const unit = String(args.unit || "").toLowerCase();
    /**
     * @param {unknown} value
     * @param {number} size
     * @returns {number}
     */
    const convert = (value, size) => {
      const n = toNumber(value);
      if (!Number.isFinite(n)) return 0;
      if (unit === "percent") return (n / 100) * size;
      if (unit === "normalized" || unit === "fraction") return n * size;
      return n;
    };
    const x1 = convert(args.x1 !== undefined ? args.x1 : args.startX, info.width);
    const y1 = convert(args.y1 !== undefined ? args.y1 : args.startY, info.height);
    const x2 = convert(args.x2 !== undefined ? args.x2 : args.endX, info.width);
    const y2 = convert(args.y2 !== undefined ? args.y2 : args.endY, info.height);
    return { x1: Math.round(x1), y1: Math.round(y1), x2: Math.round(x2), y2: Math.round(y2) };
  }

  /**
   * @param {Record<string, any>} args
   * @param {string} serial
   * @returns {Promise<{ x: number, y: number, dx: number, dy: number }>}
   */
  async function bridgeScrollParams(args, serial) {
    const info = displayInfo(serial);
    const center = bridgePoint(
      args.x !== undefined || args.y !== undefined || args.nx !== undefined || args.ny !== undefined
        ? args
        : { nx: 0.5, ny: 0.5 },
      serial,
    );
    const unit = String(args.unit || "").toLowerCase();
    /**
     * @param {unknown} v
     * @param {number} size
     * @returns {number}
     */
    const scale = (v, size) => {
      const n = toNumber(v);
      if (!Number.isFinite(n)) return 0;
      if (unit === "percent") return (n / 100) * size;
      if (unit === "normalized" || unit === "fraction") return n * size;
      return n;
    };
    let dx = args.dx !== undefined ? args.dx : args.deltaX;
    let dy = args.dy !== undefined ? args.dy : args.deltaY;
    const direction = String(args.direction || "").toLowerCase();
    const minDim = Math.min(info.width, info.height);
    const steps = Math.max(1, Math.min(50, Math.round(Number(args.steps) || 1)));
    const baseAmount =
      args.amount !== undefined
        ? scale(args.amount, minDim)
        : args.distance !== undefined
          ? scale(args.distance, minDim)
          : minDim * 0.4;
    const amount = Math.max(10, Math.min(minDim * 0.75, baseAmount * steps));
    if (direction && (dx === undefined || dy === undefined)) {
      if (direction === "down") {
        dx = 0;
        dy = -amount;
      } else if (direction === "up") {
        dx = 0;
        dy = amount;
      } else if (direction === "right") {
        dx = -amount;
        dy = 0;
      } else if (direction === "left") {
        dx = amount;
        dy = 0;
      }
    }
    const deltaX = dx === undefined ? 0 : scale(dx, info.width);
    const deltaY = dy === undefined ? 0 : scale(dy, info.height);
    const halfX = deltaX / 2;
    const halfY = deltaY / 2;
    return {
      x: Math.round(center.x - halfX),
      y: Math.round(center.y - halfY),
      dx: Math.round(deltaX),
      dy: Math.round(deltaY),
    };
  }

  /**
   * @param {BridgeCommand} cmd
   * @param {Record<string, any>} args
   * @returns {Promise<string>}
   */
  async function bridgeSerial(cmd, args) {
    const direct =
      (typeof cmd.deviceSerial === "string" && cmd.deviceSerial) ||
      (typeof args.deviceSerial === "string" && args.deviceSerial) ||
      (typeof args.serial === "string" && args.serial) ||
      "";
    if (direct) return direct;
    if (cachedDevices.length === 0) {
      await refresh(false);
    }
    const first = cachedDevices.find((d) => d.state === "device") || cachedDevices[0];
    if (!first) {
      throw makeRpcError(tr("error.noLocalDevice"), "DEVICE_NOT_FOUND", 0, false, undefined);
    }
    return first.serial;
  }

  /**
   * @param {BridgeCommand} cmd
   * @returns {Promise<{ bytes: Uint8Array, filename: string }>}
   */
  async function downloadBridgeBlob(cmd) {
    const blob = cmd.blob;
    if (!blob || typeof blob.id !== "string" || !blob.id) {
      throw makeRpcError(tr("error.installNoBlob"), "INVALID_ARGUMENT", 0, false, undefined);
    }
    const total = typeof blob.size === "number" && blob.size > 0 ? blob.size : 0;
    if (total > BRIDGE_MAX_BLOB_BYTES) {
      throw makeRpcError(tr("error.apkTooLarge"), "APK_TOO_LARGE_FOR_BRIDGE", 0, false, undefined);
    }
    /** @type {Uint8Array[]} */
    const chunks = [];
    let offset = 0;
    for (let guard = 0; guard < 2048; guard += 1) {
      const remaining = total > 0 ? total - offset : BRIDGE_BLOB_CHUNK;
      if (total > 0 && remaining <= 0) break;
      const length = Math.min(BRIDGE_BLOB_CHUNK, remaining);
      const part = await env.rpc("bridgeBlobGet", {
        bridgeId: bridge.bridgeId,
        bridgeToken: bridge.token,
        blobId: blob.id,
        offset,
        length,
      });
      let b64 = "";
      if (part && typeof part === "object") {
        if (typeof part.dataBase64 === "string") b64 = part.dataBase64;
        else if (typeof part.bytesBase64 === "string") b64 = part.bytesBase64;
        else if (typeof part.chunk === "string") b64 = part.chunk;
        else if (typeof part.data === "string") b64 = part.data;
      } else if (typeof part === "string") {
        b64 = part;
      }
      const bytes = base64ToBytes(b64);
      if (bytes.length === 0) break;
      chunks.push(bytes);
      offset += bytes.length;
      if (total <= 0 && bytes.length < length) break;
      if (part && part.eof === true) break;
      if (bytes.length < length) break;
    }
    if (chunks.length === 0) {
      throw makeRpcError(tr("error.blobDownloadFailed"), "INSTALL_FAILED", 0, false, undefined);
    }
    const merged = concatChunks(chunks);
    if (total > 0 && merged.length !== total) {
      throw makeRpcError(tr("error.blobIncomplete"), "INSTALL_FAILED", 0, false, undefined);
    }
    return { bytes: merged, filename: blob.filename || "app.apk" };
  }

  /**
   * @param {BridgeCommand} cmd
   * @returns {Promise<CommandOutcome>}
   */
  async function executeBridgeCommand(cmd) {
    const args = cmd && cmd.args && typeof cmd.args === "object" ? cmd.args : {};
    const op = normalizeOp(cmd && cmd.op);
    try {
      if (op === "avd.start" || op === "avd.stop" || op === "avd.restart" || op === "avd.wipe" || op === "avd.list" || op.startsWith("avd.")) {
        const sub = op.slice(4);
        const name = String(args.name || args.avd || args.avdName || "");
        if (sub === "list" || sub === "avds") {
          const res = await refresh(true);
          return { ok: true, result: { avds: res.avds } };
        }
        if (sub === "start") {
          const res = await startAvd(name, { headless: args.headless !== false });
          await refresh(true);
          return { ok: true, result: res };
        }
        if (sub === "stop") {
          return { ok: true, result: await stopAvd(name) };
        }
        if (sub === "restart") {
          const res = await restartAvd(name, { headless: args.headless !== false });
          await refresh(true);
          return { ok: true, result: res };
        }
        if (sub === "wipe") {
          return { ok: true, result: await wipeAvd(name, args.confirm === true) };
        }
        if (sub === "delete") {
          const candidates = ["avdmanager"];
          const emulatorPath = tools.emulator.path || "";
          const sdkMatch = /^(.*?)[\\/]emulator[\\/]emulator(?:\.exe)?$/i.exec(emulatorPath);
          if (sdkMatch && sdkMatch[1]) {
            const isWin = String(App.Platform || "") === "windows";
            candidates.push(
              isWin
                ? `${sdkMatch[1]}\\cmdline-tools\\latest\\bin\\avdmanager.bat`
                : `${sdkMatch[1]}/cmdline-tools/latest/bin/avdmanager`,
            );
          }
          let lastError = "";
          for (const program of candidates) {
            const out = await Process.RunAsync({
              program,
              args: ["delete", "avd", "-n", name],
              timeout: 30,
            });
            if (out && out.ok) {
              await refresh(true);
              return { ok: true, result: { ok: true, name } };
            }
            lastError = `${(out && out.stderr) || ""}\n${(out && out.stdout) || ""}`.trim();
          }
          throw makeRpcError(
            lastError || tr("error.avdActionFailed"),
            "COMMAND_FAILED",
            0,
            false,
            undefined,
          );
        }
        if (sub === "snapshots" || sub === "snapshotlist" || sub === "listsnapshots") {
          return { ok: true, result: { snapshots: await listSnapshots(name) } };
        }
        if (sub === "snapshotsave" || sub === "savesnapshot" || sub === "snapshotdelete" || sub === "deletesnapshot" || sub === "snapshotload" || sub === "loadsnapshot") {
          const snapshot = String(args.snapshot || args.snapshotName || "");
          const action = sub.includes("save") ? "save" : sub.includes("delete") ? "delete" : "load";
          return { ok: true, result: await snapshotCommand(name, action, snapshot) };
        }
        throw makeRpcError(tr("error.unsupportedAvdOp", { op: cmd.op }), "INVALID_ARGUMENT", 0, false, undefined);
      }
      if (op.startsWith("wireless.")) {
        const sub = op.slice(9);
        if (sub === "pair") return { ok: true, result: await wirelessPair(String(args.address || ""), String(args.code || "")) };
        if (sub === "connect") return { ok: true, result: await wirelessConnect(String(args.address || "")) };
        if (sub === "discover") return { ok: true, result: await wirelessDiscover() };
        if (sub === "disconnect") return { ok: true, result: await wirelessDisconnect(String(args.address || "")) };
        if (sub === "list") {
          const res = await refresh(true);
          return { ok: true, result: res };
        }
        throw makeRpcError(tr("error.unsupportedWirelessOp", { op: cmd.op }), "INVALID_ARGUMENT", 0, false, undefined);
      }

      const serial = await bridgeSerial(cmd, args);
      if (op === "shell") {
        const command = String(args.command || "").trim().toLowerCase();
        const allowed = [
          "getprop",
          "dumpsys",
          "wm",
          "pm",
          "cmd",
          "settings",
          "pidof",
          "uname",
          "date",
          "logcat",
          "df",
          "ps",
        ];
        if (!allowed.includes(command)) {
          throw makeRpcError(
            tr("error.unsupportedBridgeOp", { op: cmd && cmd.op }),
            "INVALID_ARGUMENT",
            0,
            false,
            undefined,
          );
        }
        const shellArgs = Array.isArray(args.args) ? args.args.map((a) => String(a)) : [];
        const output = await adbShell(serial, [command, ...shellArgs]);
        return { ok: true, result: { output } };
      }
      if (op === "logcat.clear") {
        const adb = requireAdb();
        const out = await Process.RunAsync({
          program: adb,
          args: ["-s", serial, "logcat", "-b", "all", "-c"],
          timeout: 15,
        });
        if (!out || !out.ok) {
          const msg = `${(out && out.stderr) || ""}\n${(out && out.stdout) || ""}`.trim();
          throw makeRpcError(msg || tr("error.adbShellFailed"), "COMMAND_FAILED", 0, false, undefined);
        }
        return { ok: true, result: { ok: true } };
      }
      if (op === "tap") {
        const pt = bridgePoint(args, serial);
        return {
          ok: true,
          result: await input(serial, "tap", {
            ...pt,
            ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
          }),
        };
      }
      if (op === "swipe") {
        const sw = bridgeSwipeParams(args, serial);
        const durationMs = args.durationMs !== undefined ? args.durationMs : args.duration;
        return { ok: true, result: await input(serial, "swipe", { ...sw, durationMs }) };
      }
      if (op === "longpress") {
        const pt = bridgePoint(args, serial);
        return { ok: true, result: await input(serial, "longPress", { ...pt, durationMs: args.durationMs !== undefined ? args.durationMs : args.duration }) };
      }
      if (op === "scroll") {
        const scroll = await bridgeScrollParams(args, serial);
        const info = displayInfo(serial);
        const x2 = Math.max(0, Math.min(info.width - 1, scroll.x + scroll.dx));
        const y2 = Math.max(0, Math.min(info.height - 1, scroll.y + scroll.dy));
        return {
          ok: true,
          result: await input(serial, "swipe", {
            x1: scroll.x,
            y1: scroll.y,
            x2,
            y2,
            durationMs: args.durationMs !== undefined ? args.durationMs : 260,
          }),
        };
      }
      if (op === "type") {
        if (args.clear === true) {
          await adbShell(serial, ["input", "keycombination", "113", "29"]);
          await adbShell(serial, ["input", "keyevent", "67"]);
        }
        return { ok: true, result: await input(serial, "type", { text: String(args.text === undefined ? "" : args.text) }) };
      }
      if (op === "key") {
        return { ok: true, result: await input(serial, "key", { key: String(args.key || args.keycode || args.name || "") }) };
      }
      if (op === "rotate") {
        const orientation =
          args.orientation === "landscape" || args.orientation === "portrait"
            ? args.orientation
            : "";
        if (orientation === "landscape") {
          await rotateTo(serial, 1);
        } else if (orientation === "portrait") {
          await rotateTo(serial, 0);
        } else if (args.orientation === "auto") {
          await adbShell(serial, ["wm", "fixed-to-user-rotation", "disabled"]);
          await adbShell(serial, ["wm", "user-rotation", "free"]);
          await adbShell(serial, ["settings", "put", "system", "accelerometer_rotation", "1"]);
        } else if (typeof args.rotation === "number" && Number.isFinite(args.rotation)) {
          await rotateTo(serial, args.rotation);
        } else {
          await rotate(serial, args.direction === "left" ? -1 : 1);
        }
        await probeMetadata(serial, true);
        return { ok: true, result: { ok: true } };
      }
      if (op === "appearance") {
        const mode = args.mode !== undefined ? String(args.mode) : args.dark === true ? "dark" : args.dark === false ? "light" : "toggle";
        return { ok: true, result: await input(serial, "appearance", { mode }) };
      }
      if (op === "formfactor") {
        const preset = args.preset !== undefined ? String(args.preset) : undefined;
        await applyFormFactor(serial, {
          preset,
          width: args.width !== undefined ? Number(args.width) : undefined,
          height: args.height !== undefined ? Number(args.height) : undefined,
          density: args.density !== undefined ? Number(args.density) : undefined,
        });
        const meta = metadataBySerial.get(serial);
        return {
          ok: true,
          result: {
            ok: true,
            applied: preset || "custom",
            ...(meta && meta.display ? { display: meta.display } : {}),
          },
        };
      }
      if (op === "launch") {
        return { ok: true, result: await input(serial, "launch", { packageName: String(args.packageName || args.package || "") }) };
      }
      if (op === "openurl") {
        return { ok: true, result: await input(serial, "openUrl", { url: String(args.url || "") }) };
      }
      if (op === "screenshot") {
        const shot = await screenshot(serial);
        const info = displayInfo(serial);
        const frame = {
          seq: 0,
          etag: String(shot.capturedAt),
          mime: shot.mime,
          dataBase64: shot.dataBase64,
          width: shot.width,
          height: shot.height,
          deviceWidth: info.width,
          deviceHeight: info.height,
          rotation: info.rotation,
          capturedAt: shot.capturedAt,
          backend: "screencap-png",
        };
        return { ok: true, result: { ...frame, frame: { ...frame } } };
      }
      if (op === "snapshot") {
        return { ok: true, result: await snapshot(serial) };
      }
      if (op === "logcat") {
        return { ok: true, result: await logcat(serial, args) };
      }
      if (op === "crash") {
        const res = await detectCrash(serial, args);
        return { ok: true, result: { crash: res.crash, crashReport: res.crash, text: res.text } };
      }
      if (op === "uninstall") {
        return { ok: true, result: await uninstallPackage(serial, String(args.packageName || args.package || "")) };
      }
      if (op === "install") {
        const downloaded = await downloadBridgeBlob(cmd);
        const safeId = String(cmd.commandId || "cmd").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
        const safeName = downloaded.filename.replace(/[^A-Za-z0-9_.-]/g, "_").slice(-64) || "app.apk";
        const relPath = `bridge/${safeId}-${safeName}`;
        const written = await App.WriteDataFileAsync(relPath, downloaded.bytes, { temp: true });
        if (!written || written.ok !== true) {
          throw makeRpcError((written && written.error) || tr("error.tempWriteFailed"), "INSTALL_FAILED", 0, false, undefined);
        }
        const absPath = joinTempPath(relPath);
        const launch = args.launch === true;
        const packageName = String(args.packageName || args.package || "");
        try {
          return { ok: true, result: await installApk(serial, absPath, launch, packageName) };
        } finally {
          try {
            await App.DeleteDataFileAsync(relPath, { temp: true });
          } catch {
            // temp cleanup is best-effort
          }
        }
      }
      throw makeRpcError(tr("error.unsupportedBridgeOp", { op: cmd && cmd.op }), "INVALID_ARGUMENT", 0, false, undefined);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: errorCode(err),
          message: errorMessage(err),
          mayHaveExecuted: mayHaveExecuted(err),
        },
      };
    }
  }

  /**
   * @param {number} generation
   */
  async function bridgePollLoop(generation) {
    let backoff = 500;
    while (bridgeAlive(generation)) {
      if (!tools.adb.runnable) {
        await task.wait(2);
        continue;
      }
      if (!bridge.token) {
        try {
          const fresh = await refresh(true);
          if (!bridgeAlive(generation)) return;
          const res = await env.rpc("bridgeRegister", {
            bridgeId: bridge.bridgeId,
            platform: String(App.Platform || "linux"),
            sessionIDs: safeSessionIds(),
            tools: toolsSummary(),
            devices: fresh.devices,
            avds: fresh.avds,
          });
          if (!bridgeAlive(generation)) return;
          const token = extractBridgeToken(res);
          if (!token) {
            throw makeRpcError(tr("error.bridgeNoToken"), "COMMAND_FAILED", 0, false, undefined);
          }
          bridge.token = token;
          bridge.registered = true;
          bridge.error = "";
          backoff = 500;
          bump();
        } catch (err) {
          if (!bridgeAlive(generation)) return;
          bridge.registered = false;
          bridge.error = errorMessage(err);
          bump();
          await task.wait(Math.min(10, backoff / 1000));
          backoff = Math.min(10000, backoff * 2);
          continue;
        }
      }
      const pollStartedAt = System.Now();
      try {
        const res = await env.rpc(
          "bridgeCommandPoll",
          {
            bridgeId: bridge.bridgeId,
            bridgeToken: bridge.token,
            waitMs: 15000,
          },
          { timeout: 25 },
        );
        if (!bridgeAlive(generation)) return;
        backoff = 500;
        if (bridge.error) {
          bridge.error = "";
          bump();
        }
        const cmd = extractBridgeCommand(res);
        if (!cmd) {
          // The server normally long-polls; yield briefly if it answered at once.
          if (System.Now() - pollStartedAt < 150) {
            await task.wait(0.15);
          }
          continue;
        }
        const outcome = await executeBridgeCommand(cmd);
        if (!bridgeAlive(generation)) return;
        try {
          await env.rpc("bridgeCommandResult", {
            bridgeId: bridge.bridgeId,
            bridgeToken: bridge.token,
            commandId: String(cmd.commandId || ""),
            ok: outcome.ok === true,
            result: outcome.result === undefined ? null : outcome.result,
            error: outcome.ok ? undefined : outcome.error,
          });
        } catch (err) {
          if (!bridgeAlive(generation)) return;
          const code = errorCode(err);
          const status = statusOf(err);
          if (code === "BRIDGE_UNAUTHORIZED" || code === "UNAUTHORIZED" || status === 401 || status === 403) {
            bridge.token = "";
            bridge.registered = false;
            bridge.error = errorMessage(err);
            bump();
          }
        }
      } catch (err) {
        if (!bridgeAlive(generation)) return;
        const code = errorCode(err);
        const status = statusOf(err);
        if (code === "BRIDGE_UNAUTHORIZED" || code === "UNAUTHORIZED" || status === 401 || status === 403 || status === 404) {
          bridge.token = "";
          bridge.registered = false;
        }
        bridge.error = errorMessage(err);
        bump();
        await task.wait(Math.min(5, backoff / 1000));
        backoff = Math.min(5000, backoff * 2);
      }
    }
  }

  /**
   * @param {number} generation
   */
  async function bridgeHeartbeatLoop(generation) {
    /** @type {DeviceRecord[]} */
    let devices = cachedDevices.slice();
    /** @type {AvdRecord[]} */
    let avds = cachedAvds.slice();
    let lastRefresh = 0;
    while (bridgeAlive(generation)) {
      await task.wait(5);
      if (!bridgeAlive(generation)) return;
      if (!bridge.token) continue;
      const now = System.Now();
      if (now - lastRefresh > 12000 || devices.length === 0) {
        try {
          const fresh = await refresh(false);
          if (!bridgeAlive(generation)) return;
          devices = fresh.devices;
          avds = fresh.avds;
          lastRefresh = now;
        } catch {
          // keep the last list
        }
      }
      try {
        await env.rpc("bridgeHeartbeat", {
          bridgeId: bridge.bridgeId,
          bridgeToken: bridge.token,
          sessionIDs: safeSessionIds(),
          devices,
          avds,
        });
      } catch (err) {
        if (!bridgeAlive(generation)) return;
        const code = errorCode(err);
        const status = statusOf(err);
        if (code === "BRIDGE_UNAUTHORIZED" || code === "UNAUTHORIZED" || status === 401 || status === 403 || status === 404) {
          bridge.token = "";
          bridge.registered = false;
          bridge.error = errorMessage(err);
          bump();
        }
      }
    }
  }

  function startBridge() {
    if (disposed || bridge.running) return;
    bridge.running = true;
    bridge.error = "";
    const generation = ++bridge.generation;
    const pollHandle = task.spawn(() => bridgePollLoop(generation));
    const heartbeatHandle = task.spawn(() => bridgeHeartbeatLoop(generation));
    bridge.pollHandle = pollHandle;
    bridge.heartbeatHandle = heartbeatHandle;
    bump();
  }

  /**
   * @param {boolean} unregister
   */
  function stopBridge(unregister) {
    if (!bridge.running && !bridge.token) return;
    bridge.generation += 1;
    bridge.running = false;
    if (bridge.pollHandle) {
      try {
        task.cancel(bridge.pollHandle);
      } catch {
        // already finished
      }
      bridge.pollHandle = null;
    }
    if (bridge.heartbeatHandle) {
      try {
        task.cancel(bridge.heartbeatHandle);
      } catch {
        // already finished
      }
      bridge.heartbeatHandle = null;
    }
    const token = bridge.token;
    const bridgeId = bridge.bridgeId;
    bridge.token = "";
    bridge.registered = false;
    if (token && unregister !== false) {
      void env.rpc("bridgeUnregister", { bridgeId, bridgeToken: token }).catch(() => {});
    }
    bump();
  }

  async function configure() {
    if (disposed) return;
    await refreshTools();
    if (disposed) return;
    const settings = env.getSettings();
    const shouldRun =
      !env.isLocalServer() && settings.hostMode !== "server" && tools.adb.runnable === true;
    if (shouldRun) startBridge();
    else stopBridge(true);
  }

  /**
   * @returns {BridgeStatus}
   */
  function bridgeStatus() {
    return {
      running: bridge.running,
      registered: bridge.registered,
      bridgeId: bridge.bridgeId,
      error: bridge.error,
      tokenPresent: !!bridge.token,
    };
  }

  /**
   * Posts a best-effort bridge event (such as a local human touch) to the remote server.
   * @param {Record<string, any>} data
   */
  function postBridgeEvent(data) {
    if (!bridge.token || !bridge.bridgeId) return;
    const payload = { bridgeId: bridge.bridgeId, bridgeToken: bridge.token, ...data };
    void env.rpc("bridgeEvent", payload).catch(() => {});
  }

  function dispose() {
    if (disposed) return;
    stopBridge(true);
    disposed = true;
    for (const cap of Array.from(activeCaptures)) {
      try {
        cap.kill();
      } catch {
        // already exited
      }
    }
    activeCaptures.clear();
  }

  return {
    configure,
    refreshTools,
    refresh,
    cachedDevices: () => cachedDevices.slice(),
    cachedAvds: () => cachedAvds.slice(),
    hasSerial: (/** @type {string} */ serial) => cachedDevices.some((d) => d.serial === serial),
    isAvailable: () => tools.adb.runnable === true,
    tools: () => tools,
    toolsSummary,
    toolsVersion: () => version,
    version: () => version,
    bridgeId: getBridgeId,
    bridgeStatus,
    postBridgeEvent,
    startBridge,
    stopBridge,
    startCapture,
    captureFrame,
    input,
    rotate,
    appearance,
    applyFormFactor,
    launchPackage,
    openUrl,
    screenshot,
    snapshot,
    logcat,
    detectCrash,
    installApk,
    uninstallPackage,
    startAvd,
    stopAvd,
    restartAvd,
    wipeAvd,
    listSnapshots,
    snapshotCommand,
    wirelessPair,
    wirelessConnect,
    wirelessDiscover,
    wirelessDisconnect,
    executeBridgeCommand,
    dispose,
  };
}

module.exports = {
  candidatesFor,
  concatChunks,
  createLocalAdb,
  escapeInputText,
  extractXml,
  guessHome,
  normalizeAdbState,
  normalizeOp,
  parseAdbDevices,
  parseCrashReport,
  parseLogcat,
  parseSnapshotList,
  parseWmDensity,
  parseWmSize,
  shellQuote,
};
