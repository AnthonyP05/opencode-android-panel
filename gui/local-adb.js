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
  base64ToBytesAsync,
  bytesToBase64Async,
  bytesToUtf8,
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
 *   bytes: Uint8Array,
 *   width: number,
 *   height: number,
 *   mime: string,
 *   capturedAt: number,
 * }} LocalScreenshot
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
 * @typedef {{ serial: string, state: string, tokens: Record<string, string> }} AdbDeviceRow
 * @typedef {{ kind: "text", text: string } | { kind: "key", keycode: string }} InputTextStep
 * @typedef {"on" | "off" | "doze" | "dreaming"} LocalScreenState
 * @typedef {{
 *   screenOn?: boolean,
 *   screenState?: LocalScreenState,
 *   screenLocked?: boolean,
 *   lockSecure?: boolean,
 * }} ScreenStateInfo
 * @typedef {DeviceMetadata & ScreenStateInfo} LocalDeviceMetadata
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
/** Same cap as the server's bridge blob store. */
const BRIDGE_MAX_BLOB_BYTES = 48 * 1024 * 1024;
/**
 * The server drops a bridge 20 s after its last heartbeat. Losing the registration
 * within this window of registering means another window (or Desktop) with the same
 * bridge id most likely took it over.
 */
const BRIDGE_DISPLACED_WINDOW_MS = 30000;
/** Backoff after a displacement: longer than the server's 20 s bridge TTL. */
const BRIDGE_DISPLACED_BACKOFF_MS = 22000;
const BRIDGE_DISPLACED_BACKOFF_MAX_MS = 180000;
/** Extra attempts for a bridge command result after a transient failure. */
const BRIDGE_RESULT_RETRIES = 3;
/** A missing adb is looked for again at most this often without a forced refresh. */
const TOOL_REPROBE_MS = 10000;
/** Screen power and keyguard state are re-read at most this often per device. */
const SCREEN_STATE_TTL_MS = 8000;
/** A failed AVD-name lookup is not retried for this long. */
const AVD_NAME_RETRY_MS = 30000;
/** Characters per `adb shell input text` call. */
const INPUT_TEXT_CHUNK = 400;

/** AVD names as the emulator and avdmanager accept them. */
const AVD_NAME_RE = /^[A-Za-z0-9._-]+$/;
/** `<sdk>/platform-tools/adb[.exe]`, capturing the SDK root. */
const ADB_IN_SDK_RE = /^(.*)[\\/]platform-tools[\\/]adb(?:\.exe)?$/i;

/** Connection states `adb devices` prints; any other second column is banner or error text. */
const ADB_STATES = new Set([
  "device",
  "offline",
  "unauthorized",
  "authorizing",
  "connecting",
  "recovery",
  "rescue",
  "sideload",
  "bootloader",
  "host",
  "detached",
  "no permissions",
]);

/** Characters allowed in bridge shell arguments (the server's rule). */
const BRIDGE_SHELL_ARG_RE = /^[A-Za-z0-9._:/@=+,% -]*$/;
/** Words refused anywhere in a bridge shell command line (the server's list). */
const BRIDGE_SHELL_BLOCKED = new Set([
  "rm",
  "rmdir",
  "reboot",
  "su",
  "sudo",
  "kill",
  "killall",
  "pkill",
  "chmod",
  "chown",
  "mv",
  "cp",
  "dd",
  "mkfs",
  "format",
  "wipe",
  "sideload",
  "remount",
  "root",
  "unroot",
  "force-stop",
  "force_stop",
  "delete",
  "uninstall",
  "clear",
  "disable",
  "disable-user",
  "enable",
  "install",
  "install-existing",
  "uninstall-system-updates",
  "delete-package",
  "move-package",
  "set-installer",
  "remove-user",
  "create-user",
  "reset",
  "put",
]);
/** Read-only `pm` subcommands. */
const BRIDGE_PM_READ = new Set([
  "list",
  "path",
  "dump",
  "resolve-activity",
  "query-activities",
  "has-feature",
]);
/** `dumpsys` arguments that change device state or reveal redacted data. */
const BRIDGE_DUMPSYS_BLOCKED = new Set([
  "set",
  "unplug",
  "reset",
  "force-idle",
  "--noredact",
  "--reset",
  "--clear",
  "--enable",
  "--disable",
  "--write",
  "whitelist",
  "tempwhitelist",
  "except-idle-whitelist",
  "sys-whitelist",
  "unforce",
  "step",
  "light-step",
]);
/** `logcat` long options that clear, write, resize or block. */
const BRIDGE_LOGCAT_BLOCKED_LONG = new Set([
  "--clear",
  "--file",
  "--buffer-size",
  "--prune",
  "--rotate-kbytes",
  "--rotate-count",
  "--wrap",
]);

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
 * The bridge token is no longer accepted (or the bridge RPC is gone).
 * @param {unknown} err
 * @returns {boolean}
 */
function isBridgeAuthError(err) {
  const code = errorCode(err);
  const status = statusOf(err);
  return (
    code === "BRIDGE_UNAUTHORIZED" ||
    code === "UNAUTHORIZED" ||
    code === "FORBIDDEN" ||
    status === 401 ||
    status === 403 ||
    status === 404
  );
}

/**
 * A failure worth retrying: no answer, a timeout, rate limiting or a server error.
 * @param {unknown} err
 * @returns {boolean}
 */
function isTransientError(err) {
  if (errorCode(err) === "INVALID_ARGUMENT") return false;
  const status = statusOf(err);
  return status === 0 || status === 408 || status === 429 || status >= 500;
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
 * @param {string} root
 * @returns {string}
 */
function trimDir(root) {
  return String(root || "").trim().replace(/^"(.*)"$/, "$1").replace(/[\\/]+$/, "");
}

/**
 * Candidate programs for one tool, in discovery order: the explicit ADB path setting,
 * the given SDK roots (environment roots and the found adb's SDK), the standard
 * per-user SDK folders, system install paths, and the bare name on PATH last, because
 * PATH often holds a stale or unrelated copy.
 * @param {string} name
 * @param {string} platform
 * @param {{ adbPath?: string }} settings
 * @param {string} home
 * @param {string[]} [sdkRoots]
 * @returns {string[]}
 */
function candidatesFor(name, platform, settings, home, sdkRoots) {
  const isWin = platform === "windows";
  const sep = isWin ? "\\" : "/";
  const exe = isWin ? ".exe" : "";
  /** @type {string[]} */
  const list = [];
  /** @param {string} cand */
  const add = (cand) => {
    if (typeof cand === "string" && cand.length > 0 && !list.includes(cand)) list.push(cand);
  };
  /**
   * @param {string} root
   * @returns {string}
   */
  const inSdk = (root) => {
    const clean = trimDir(root);
    if (!clean) return "";
    if (name === "adb") return `${clean}${sep}platform-tools${sep}adb${exe}`;
    if (name === "emulator") return `${clean}${sep}emulator${sep}emulator${exe}`;
    return "";
  };
  if (name === "adb" && settings && typeof settings.adbPath === "string" && settings.adbPath.trim() !== "") {
    add(settings.adbPath.trim());
  }
  for (const root of Array.isArray(sdkRoots) ? sdkRoots : []) {
    add(inSdk(root));
  }
  if (home) {
    if (isWin) {
      add(inSdk(`${home}\\AppData\\Local\\Android\\Sdk`));
    } else if (platform === "macos") {
      add(inSdk(`${home}/Library/Android/sdk`));
    } else {
      add(inSdk(`${home}/Android/Sdk`));
      add(inSdk(`${home}/Android/sdk`));
    }
  }
  if (name === "adb" && !isWin) {
    add("/usr/bin/adb");
    add("/usr/local/bin/adb");
    add("/opt/android-sdk/platform-tools/adb");
    if (platform === "macos") add("/opt/homebrew/bin/adb");
  } else if (name === "ffmpeg") {
    if (platform === "macos") {
      add("/opt/homebrew/bin/ffmpeg");
      add("/usr/local/bin/ffmpeg");
    } else if (!isWin) {
      add("/usr/bin/ffmpeg");
      add("/usr/local/bin/ffmpeg");
    }
  }
  if (name === "adb" || name === "emulator" || name === "ffmpeg") {
    add(name);
  }
  return list;
}

/**
 * @param {string} program
 * @param {string} [override]
 * @param {string[]} [envRoots]
 * @returns {"option" | "env" | "sdk" | "path"}
 */
function toolSource(program, override, envRoots) {
  if (typeof override === "string" && override.trim() !== "" && program === override.trim()) return "option";
  const lower = program.toLowerCase();
  if (
    Array.isArray(envRoots) &&
    envRoots.some((root) => {
      const clean = trimDir(root).toLowerCase();
      return clean !== "" && (lower.startsWith(`${clean}/`) || lower.startsWith(`${clean}\\`));
    })
  ) {
    return "env";
  }
  if (
    ADB_IN_SDK_RE.test(program) ||
    /[\\/]emulator[\\/]emulator(?:\.exe)?$/i.test(program) ||
    /[\\/](?:Android|android)[\\/](?:Sdk|sdk)[\\/]/.test(program)
  ) {
    return "sdk";
  }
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
 * Escapes one newline-free run of text for the device shell in
 * `adb shell input text <arg>`: spaces become `%s`, other ASCII punctuation is
 * backslash-escaped, and control characters are dropped.
 * @param {string} segment
 * @returns {string}
 */
function escapeInputSegment(segment) {
  let out = "";
  for (const ch of segment) {
    if (ch === " ") {
      out += "%s";
      continue;
    }
    if (/[A-Za-z0-9_.:@+,=/-]/.test(ch)) {
      out += ch;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      continue;
    }
    if (code < 128) {
      out += `\\${ch}`;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Plans typing `text` through `adb shell input`: newlines become KEYCODE_ENTER and tabs
 * KEYCODE_TAB, and the rest goes out as escaped `input text` arguments of at most 400
 * characters. A literal "%s" is split across two calls, because `input text` would
 * otherwise turn it into a space.
 * @param {string} text
 * @returns {InputTextStep[]}
 */
function escapeInputText(text) {
  /** @type {InputTextStep[]} */
  const steps = [];
  let segment = "";
  const flush = () => {
    if (!segment) return;
    for (const part of segment.split(/(?<=%)(?=s)/)) {
      const chars = Array.from(part);
      for (let i = 0; i < chars.length; i += INPUT_TEXT_CHUNK) {
        const escaped = escapeInputSegment(chars.slice(i, i + INPUT_TEXT_CHUNK).join(""));
        if (escaped) steps.push({ kind: "text", text: escaped });
      }
    }
    segment = "";
  };
  const source = String(text === undefined || text === null ? "" : text).replace(/\r\n?/g, "\n");
  for (const ch of source) {
    if (ch === "\n") {
      flush();
      steps.push({ kind: "key", keycode: "KEYCODE_ENTER" });
    } else if (ch === "\t") {
      flush();
      steps.push({ kind: "key", keycode: "KEYCODE_TAB" });
    } else {
      segment += ch;
    }
  }
  flush();
  return steps;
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
 * Parses `adb devices -l`. Only rows whose state is a real adb connection state are
 * kept, so banner and error text ("adb server version ... killing", "error: ...",
 * "* daemon started") never becomes a ghost device. Handles `no permissions` states.
 * @param {string} stdout
 * @returns {AdbDeviceRow[]}
 */
function parseAdbDevices(stdout) {
  /** @type {AdbDeviceRow[]} */
  const out = [];
  const lines = String(stdout || "").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("*")) continue;
    if (/^List of devices/i.test(line)) continue;
    if (/^(?:adb:|error:|warning:|adb server\b|daemon (?:not|started|still)\b|cannot connect\b|failed to\b)/i.test(line)) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    let state = parts[1].toLowerCase();
    let rest = 2;
    if (state === "no" && parts.length > 2 && /^permissions/i.test(parts[2])) {
      state = "no permissions";
      rest = 3;
    }
    if (!ADB_STATES.has(state)) continue;
    if (!/^[\x21-\x7e]+$/.test(serial)) continue;
    /** @type {Record<string, string>} */
    const tokens = {};
    for (let i = rest; i < parts.length; i += 1) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*):(.+)$/.exec(parts[i]);
      if (m) tokens[m[1].toLowerCase()] = m[2];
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
  const s = String(raw || "").trim().toLowerCase();
  switch (s) {
    case "device":
      return "device";
    case "offline":
      return "offline";
    case "unauthorized":
      return "unauthorized";
    case "authorizing":
      return "authorizing";
    case "connecting":
      return "connecting";
    case "recovery":
      return "recovery";
    case "rescue":
      return "rescue";
    case "sideload":
      return "sideload";
    case "bootloader":
      return "bootloader";
    case "host":
      return "host";
    case "detached":
      return "detached";
    default:
      break;
  }
  if (s === "no-permissions" || s.startsWith("no permissions")) return "no-permissions";
  return "unknown";
}

/**
 * @param {string} serial
 * @param {Record<string, string>} tokens
 * @returns {DeviceConnection}
 */
function connectionFor(serial, tokens) {
  if (/^emulator-\d+$/.test(serial)) return "emulator";
  if (serial.includes("._adb-tls-") || serial.includes("._tcp")) return "mdns";
  if (/^\[[^\]]+\]:\d+$/.test(serial) || /^[^:\s]+:\d+$/.test(serial)) return "network";
  if (tokens.usb) return "usb";
  return "unknown";
}

/**
 * Picks the AVD name from `adb emu avd name` (or a `getprop` fallback), refusing
 * console banners, "Authentication required" replies, "OK"/"KO:" lines and anything
 * that is not a valid AVD name.
 * @param {string} text
 * @returns {string}
 */
function pickAvdName(text) {
  const source = String(text || "");
  if (/authentication required/i.test(source)) return "";
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === "OK" || /^KO\b/i.test(line)) continue;
    if (/android console/i.test(line)) continue;
    if (AVD_NAME_RE.test(line)) return line;
  }
  return "";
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
 * Reads screen power and keyguard state from `dumpsys window policy`
 * (KeyguardServiceDelegate `showing`/`secure`/`screenState`/`interactiveState`,
 * with older `mAwake`/`mShowingLockscreen` fallbacks). Unknown fields stay unset.
 * @param {string} text
 * @returns {ScreenStateInfo}
 */
function parseScreenState(text) {
  const src = String(text || "");
  /** @type {ScreenStateInfo} */
  const out = {};
  const delegateAt = src.indexOf("KeyguardServiceDelegate");
  const delegate = delegateAt >= 0 ? src.slice(delegateAt, delegateAt + 4000) : "";
  const interactive = /\binteractiveState=(?:INTERACTIVE_STATE_)?([A-Z_]+|\d)/.exec(src);
  const screen = /\bscreenState=(?:SCREEN_STATE_)?([A-Z_]+|\d)/.exec(src);
  const awake = /\bmAwake=(true|false)\b/.exec(src);
  const dreaming = delegate ? /\bdreaming=(true|false)\b/.exec(delegate) : null;
  const screenLit = screen ? /^(?:ON|TURNING_ON|1|2)$/.test(screen[1]) : null;
  /** @type {LocalScreenState | undefined} */
  let state;
  if (interactive) {
    const awakeNow = /^(?:AWAKE|WAKING|1|2)$/.test(interactive[1]);
    if (awakeNow) state = dreaming && dreaming[1] === "true" ? "dreaming" : "on";
    else state = screenLit === true ? "doze" : "off";
  } else if (screen) {
    state = screenLit ? "on" : "off";
  } else if (awake) {
    state = awake[1] === "true" ? "on" : "off";
  }
  if (state) {
    out.screenState = state;
    out.screenOn = state === "on" || state === "dreaming";
  }
  const notOccluded = delegate ? /\bshowingAndNotOccluded=(true|false)\b/.exec(delegate) : null;
  const showing =
    (delegate ? /\bshowing=(true|false)\b/.exec(delegate) : null) ||
    /\bmIsShowing=(true|false)\b/.exec(src) ||
    /\bmShowingLockscreen=(true|false)\b/.exec(src) ||
    /\bisStatusBarKeyguard=(true|false)\b/.exec(src);
  const occluded = delegate ? /\boccluded=(true|false)\b/.exec(delegate) : null;
  if (notOccluded) {
    out.screenLocked = notOccluded[1] === "true";
  } else if (showing) {
    out.screenLocked = showing[1] === "true" && !(occluded && occluded[1] === "true");
  }
  const secure = delegate ? /\bsecure=(true|false)\b/.exec(delegate) : null;
  if (secure) out.lockSecure = secure[1] === "true";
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
 * Builds the crash report that starts at `entries[start]`.
 * @param {LogcatEntry[]} entries
 * @param {number} start
 * @returns {CrashReport}
 */
function buildCrashReport(entries, start) {
  /** @type {LogcatEntry[]} */
  const block = [];
  const first = entries[start];
  for (let i = start; i < entries.length && block.length < 80; i += 1) {
    const e = entries[i];
    if (i > start) {
      if (/FATAL EXCEPTION/i.test(e.message)) break;
      const sameProcess = e.pid === first.pid;
      const continuation =
        (sameProcess && (e.tag === first.tag || e.tag === "AndroidRuntime")) ||
        /^\s+at\s|^Caused by:|^\.\.\./.test(e.message);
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
    const native = />>>\s*(\S+)\s*<<</.exec(e.message) || /^Cmdline:\s*(\S+)/.exec(e.message.trim());
    if (native && !processName) {
      processName = native[1];
      const np = /\bpid:\s*(\d+)/.exec(e.message);
      if (np) pid = Number(np[1]);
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
 * @param {CrashReport} report
 * @param {string} wanted
 * @returns {boolean}
 */
function crashMatches(report, wanted) {
  if (!wanted) return true;
  const proc = report.processName || "";
  if (proc) return proc === wanted || proc.startsWith(`${wanted}:`);
  if (report.packageName) return report.packageName === wanted;
  return report.stackTrace.includes(wanted);
}

/**
 * Finds the newest crash in `entries` by scanning backwards: Java "FATAL EXCEPTION"
 * blocks first, then fatal-level or AndroidRuntime error blocks. With `packageName`,
 * crashes of other processes are skipped.
 * @param {LogcatEntry[]} entries
 * @param {string} [packageName]
 * @returns {CrashReport | null}
 */
function parseCrashReport(entries, packageName) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const wanted = typeof packageName === "string" ? packageName.trim() : "";
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (!/FATAL EXCEPTION/i.test(entries[i].message)) continue;
    const report = buildCrashReport(entries, i);
    if (crashMatches(report, wanted)) return report;
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i];
    const fatal =
      e.level === "F" ||
      (e.tag === "AndroidRuntime" && e.level === "E" && /Exception|Error/.test(e.message));
    if (!fatal) continue;
    let start = i;
    while (
      start > 0 &&
      entries[start - 1].tag === e.tag &&
      entries[start - 1].pid === e.pid &&
      (entries[start - 1].level === "F" || entries[start - 1].level === "E")
    ) {
      start -= 1;
    }
    const report = buildCrashReport(entries, start);
    if (crashMatches(report, wanted)) return report;
    i = start;
  }
  return null;
}

/**
 * Parses `adb emu avd snapshot list`, both the plain `* name` form and the emulator's
 * `ID TAG VM SIZE DATE VM CLOCK` table (whose ID column is often `--`).
 * @param {string} text
 * @returns {string[]}
 */
function parseSnapshotList(text) {
  /** @type {string[]} */
  const names = [];
  let table = false;
  const lines = String(text || "").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line === "OK" || /^KO\b/i.test(line) || /^List of/i.test(line) || line.endsWith(":")) continue;
    if (/^ID\s+TAG\b/i.test(line)) {
      table = true;
      continue;
    }
    if (/^[-=\s]+$/.test(line)) continue;
    let name = "";
    const star = /^\*\s*(\S+)/.exec(line);
    if (star) {
      name = star[1];
    } else {
      const parts = line.split(/\s+/);
      if (parts.length >= 2 && (table || /^(?:-+|\d+)$/.test(parts[0]))) {
        name = parts[1];
      } else {
        name = parts[0];
      }
    }
    if (!name || /^-+$/.test(name)) continue;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * Checks a bridge `logcat` argument list: it must dump (`-d`, or `-t` which implies it)
 * and must not clear, write files, resize buffers or change the prune list.
 * @param {string[]} args
 * @returns {string}
 */
function logcatRejection(args) {
  let dump = false;
  for (const raw of args) {
    const arg = raw.trim();
    if (arg.startsWith("--")) {
      const name = arg.split("=")[0].toLowerCase();
      if (BRIDGE_LOGCAT_BLOCKED_LONG.has(name)) return `logcat option is not allowed: ${name}`;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(arg)) {
      const flags = arg.slice(1);
      if (/[cfGPrn]/.test(flags)) return `logcat option is not allowed: ${arg}`;
      if (/[dt]/.test(flags)) dump = true;
    }
  }
  return dump ? "" : "logcat needs -d";
}

/**
 * Checks a bridge `shell` request against the server's read-only allowlist: getprop,
 * uname, pidof, df, ps, `settings get|list`, read-only `pm` subcommands, bare
 * `wm size|density`, `logcat -d` without -c/-f/-G, and `dumpsys` without
 * state-changing arguments.
 * @param {string} command
 * @param {string[]} args
 * @returns {string} Why the request is refused, or "" when it is allowed.
 */
function bridgeShellRejection(command, args) {
  const cmd = String(command || "").trim().toLowerCase();
  if (!Array.isArray(args)) return "shell arguments must be a list";
  for (const arg of args) {
    if (typeof arg !== "string" || !BRIDGE_SHELL_ARG_RE.test(arg)) {
      return "shell argument contains disallowed characters";
    }
  }
  const lower = args.map((a) => a.trim().toLowerCase()).filter((a) => a.length > 0);
  for (const token of lower) {
    if (BRIDGE_SHELL_BLOCKED.has(token)) return `shell argument is blocked: ${token}`;
  }
  switch (cmd) {
    case "getprop":
    case "uname":
    case "pidof":
    case "df":
    case "ps":
      return "";
    case "settings":
      return lower[0] === "get" || lower[0] === "list" ? "" : "settings allows only get and list";
    case "pm":
      return lower.length > 0 && BRIDGE_PM_READ.has(lower[0]) ? "" : "pm allows only read-only subcommands";
    case "wm":
      return lower.length === 1 && (lower[0] === "size" || lower[0] === "density")
        ? ""
        : "wm allows only size and density";
    case "logcat":
      return logcatRejection(args);
    case "dumpsys":
      return lower.some((a) => BRIDGE_DUMPSYS_BLOCKED.has(a)) ? "dumpsys argument changes device state" : "";
    default:
      return "shell command is not allowlisted";
  }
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
  /** Bumped by every probe; a probe that finishes after a newer one started is discarded. */
  let probeGeneration = 0;
  let lastProbeAt = 0;
  let lastAdbPathSetting = "";
  /** @type {Promise<string[]> | null} */
  let envRootsPromise = null;
  /** @type {LocalTools} */
  let tools = { adb: missingTool(), emulator: missingTool(), ffmpeg: missingTool(), sdkRoot: "" };
  let lastToolsKey = "";
  /** @type {DeviceRecord[]} */
  let cachedDevices = [];
  /** @type {AvdRecord[]} */
  let cachedAvds = [];
  /** @type {Map<string, LocalDeviceMetadata>} */
  const metadataBySerial = new Map();
  /** @type {Map<string, number>} */
  const metadataMissAt = new Map();
  /** @type {Map<string, number>} */
  const screenStateAt = new Map();
  /** @type {Map<string, string>} */
  const avdNameBySerial = new Map();
  /** @type {Map<string, number>} */
  const avdNameMissAt = new Map();
  /** @type {Map<string, string>} */
  const transportBySerial = new Map();
  /** Tail of each serial's mutating-input chain. @type {Map<string, Promise<void>>} */
  const inputQueues = new Map();
  let lastRefreshAt = 0;
  /** @type {Promise<{ devices: DeviceRecord[], avds: AvdRecord[] }> | null} */
  let refreshPromise = null;
  /** @type {Promise<{ devices: DeviceRecord[], avds: AvdRecord[] }> | null} */
  let forcedRefresh = null;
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
   *   registeredAt: number,
   *   retryAt: number,
   *   displacements: number,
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
    registeredAt: 0,
    retryAt: 0,
    displacements: 0,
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
   * @returns {{ devices: DeviceRecord[], avds: AvdRecord[] }}
   */
  function snapshotLists() {
    return { devices: cachedDevices.slice(), avds: cachedAvds.slice() };
  }

  /**
   * Runs a candidate tool and accepts it only when its output proves it is the
   * expected program (so an unrelated binary of the same name is never picked).
   * @param {string} program
   * @param {string[]} args
   * @param {RegExp} signature
   * @param {RegExp} versionRe
   * @returns {Promise<{ ok: boolean, version?: string, text?: string, error?: string }>}
   */
  async function probeTool(program, args, signature, versionRe) {
    try {
      const out = await Process.RunAsync({ program, args, timeout: 6 });
      const text = `${(out && out.stdout) || ""}\n${(out && out.stderr) || ""}`;
      if (out && !out.error && signature.test(text)) {
        const m = text.match(versionRe);
        const versionText = m ? m[1] || m[0] : (text.split(/\r?\n/).find((l) => l.trim() !== "") || "").trim();
        return { ok: true, version: String(versionText).slice(0, 80), text };
      }
      return { ok: false, error: out && out.error ? String(out.error) : "not runnable" };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }

  /**
   * @param {string} platform
   * @returns {Promise<string[]>}
   */
  async function readEnvSdkRoots(platform) {
    const isWin = platform === "windows";
    /** @type {Record<string, string>} */
    const vars = {};
    const out = await Process.RunAsync(
      isWin
        ? { program: "cmd.exe", args: ["/d", "/c", "set"], timeout: 5 }
        : { program: "env", args: [], timeout: 5 },
    );
    if (out && out.ok) {
      for (const line of String(out.stdout || "").split(/\r?\n/)) {
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        const key = line.slice(0, eq).trim().toUpperCase();
        if ((key === "ANDROID_HOME" || key === "ANDROID_SDK_ROOT" || key === "LOCALAPPDATA") && !vars[key]) {
          vars[key] = line.slice(eq + 1).trim();
        }
      }
    }
    /** @type {string[]} */
    const roots = [];
    /** @param {string | undefined} value */
    const add = (value) => {
      const clean = trimDir(value || "");
      if (clean && !roots.includes(clean)) roots.push(clean);
    };
    add(vars.ANDROID_HOME);
    add(vars.ANDROID_SDK_ROOT);
    if (isWin && vars.LOCALAPPDATA) add(`${trimDir(vars.LOCALAPPDATA)}\\Android\\Sdk`);
    return roots;
  }

  /**
   * SDK roots from the app's environment (ANDROID_HOME, ANDROID_SDK_ROOT and, on
   * Windows, %LOCALAPPDATA%\Android\Sdk via `cmd.exe /d /c set`), read once.
   * @param {string} platform
   * @returns {Promise<string[]>}
   */
  function envSdkRoots(platform) {
    if (!envRootsPromise) {
      /** @type {Promise<string[]>} */
      const read = readEnvSdkRoots(platform).catch(() => []);
      envRootsPromise = read;
    }
    return envRootsPromise;
  }

  /**
   * @param {number} gen
   * @returns {Promise<LocalTools>}
   */
  async function probeAll(gen) {
    const settings = env.getSettings() || {};
    const platform = String(App.Platform || "linux");
    const home = guessHome(App);
    const envRoots = await envSdkRoots(platform);
    const superseded = () => disposed || gen !== probeGeneration;
    /** @returns {Promise<LocalTools> | LocalTools} */
    const latest = () => (!disposed && gen !== probeGeneration && probing ? probing : tools);
    if (superseded()) return latest();

    /** @type {ToolInfo} */
    let adb = missingTool();
    let adbText = "";
    for (const cand of candidatesFor("adb", platform, settings, home, envRoots)) {
      const r = await probeTool(cand, ["version"], /Android Debug Bridge/i, /version\s+([0-9][0-9A-Za-z.+-]*)/i);
      if (superseded()) return latest();
      if (r.ok) {
        adb = {
          path: cand,
          source: toolSource(cand, settings.adbPath, envRoots),
          runnable: true,
          ...(r.version ? { version: r.version } : {}),
        };
        adbText = r.text || "";
        break;
      }
    }
    // The SDK holding adb; `adb version` names its own location when it came from PATH.
    let sdkRoot = "";
    const direct = adb.path ? ADB_IN_SDK_RE.exec(adb.path) : null;
    if (direct && direct[1]) {
      sdkRoot = direct[1];
    } else {
      const installed = /Installed as\s+(.+?)\s*$/im.exec(adbText);
      const viaPath = installed ? ADB_IN_SDK_RE.exec(installed[1].trim()) : null;
      if (viaPath && viaPath[1]) sdkRoot = viaPath[1];
    }
    const emulatorRoots = sdkRoot ? [sdkRoot, ...envRoots.filter((r) => r !== sdkRoot)] : envRoots;

    /** @type {ToolInfo} */
    let emulator = missingTool();
    for (const cand of candidatesFor("emulator", platform, settings, home, emulatorRoots)) {
      const r = await probeTool(cand, ["-version"], /emulator version/i, /version\s+([0-9][0-9A-Za-z.+-]*)/i);
      if (superseded()) return latest();
      if (r.ok) {
        emulator = {
          path: cand,
          source: toolSource(cand, "", envRoots),
          runnable: true,
          ...(r.version ? { version: r.version } : {}),
        };
        break;
      }
    }
    /** @type {ToolInfo} */
    let ffmpeg = missingTool();
    for (const cand of candidatesFor("ffmpeg", platform, settings, home, [])) {
      const r = await probeTool(cand, ["-version"], /ffmpeg version/i, /ffmpeg version\s+([0-9A-Za-z][0-9A-Za-z.+-]*)/i);
      if (superseded()) return latest();
      if (r.ok) {
        ffmpeg = {
          path: cand,
          source: toolSource(cand, "", envRoots),
          runnable: true,
          ...(r.version ? { version: r.version } : {}),
        };
        break;
      }
    }
    tools = { adb, emulator, ffmpeg, sdkRoot };
    lastProbeAt = System.Now();
    const key = `${adb.runnable ? adb.path : ""}|${emulator.runnable ? emulator.path : ""}|${ffmpeg.runnable ? ffmpeg.path : ""}`;
    if (key !== lastToolsKey) {
      lastToolsKey = key;
      bump();
    }
    return tools;
  }

  /**
   * Probes for adb, the emulator and ffmpeg. A found adb is kept until a forced
   * refresh; a missing one is looked for again at most every 10 seconds.
   * @param {boolean} [force]
   * @returns {Promise<LocalTools>}
   */
  function refreshTools(force) {
    if (disposed) return Promise.resolve(tools);
    if (!force && probing) return probing;
    if (!force && tools.adb.runnable) return Promise.resolve(tools);
    if (!force && lastProbeAt > 0 && System.Now() - lastProbeAt < TOOL_REPROBE_MS) {
      return Promise.resolve(tools);
    }
    const gen = ++probeGeneration;
    const p = probeAll(gen).finally(() => {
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
   * @param {LocalDeviceMetadata} meta
   * @param {ScreenStateInfo} screen
   */
  function applyScreenState(meta, screen) {
    if (screen.screenState !== undefined) meta.screenState = screen.screenState;
    if (screen.screenOn !== undefined) meta.screenOn = screen.screenOn;
    if (screen.screenLocked !== undefined) meta.screenLocked = screen.screenLocked;
    if (screen.lockSecure !== undefined) meta.lockSecure = screen.lockSecure;
  }

  /**
   * Re-reads screen power and keyguard state into cached metadata.
   * @param {string} serial
   * @param {LocalDeviceMetadata} meta
   * @returns {Promise<void>}
   */
  async function refreshScreenState(serial, meta) {
    screenStateAt.set(serial, System.Now());
    try {
      const out = await Process.RunAsync({
        program: requireAdb(),
        args: ["-s", serial, "shell", "dumpsys", "window", "policy"],
        timeout: 5,
      });
      if (out && out.ok) applyScreenState(meta, parseScreenState(out.stdout || ""));
    } catch {
      // keep the last known state
    }
  }

  /**
   * Reads display, build and screen state. Static facts are cached per serial (only
   * when `wm size` answered, so a failed probe's 1080x2400 fallback is never kept);
   * screen power and lock state are refreshed every few seconds.
   * @param {string} serial
   * @param {boolean} [force]
   * @returns {Promise<DeviceMetadata | null>}
   */
  async function probeMetadata(serial, force) {
    const cached = metadataBySerial.get(serial);
    if (!force && cached) {
      if (System.Now() - (screenStateAt.get(serial) || 0) > SCREEN_STATE_TTL_MS) {
        await refreshScreenState(serial, cached);
      }
      return cached;
    }
    const adb = requireAdb();
    /**
     * @param {string[]} args
     * @returns {Promise<ProcessOutput | null>}
     */
    const run = async (args) => {
      try {
        return await Process.RunAsync({ program: adb, args: ["-s", serial, "shell", ...args], timeout: 5 });
      } catch {
        return null;
      }
    };
    /**
     * @param {ProcessOutput | null} out
     * @returns {string}
     */
    const text = (out) => (out && out.ok ? String(out.stdout || "") : "");
    /**
     * @param {ProcessOutput | null} out
     * @returns {string}
     */
    const prop = (out) => text(out).trim().split(/\r?\n/)[0].trim().slice(0, 120);
    try {
      const [sizeOut, densityOut, rotOut, relOut, sdkOut, abiOut, modelOut, makerOut, policyOut] = await Promise.all([
        run(["wm", "size"]),
        run(["wm", "density"]),
        run(["settings", "get", "system", "user_rotation"]),
        run(["getprop", "ro.build.version.release"]),
        run(["getprop", "ro.build.version.sdk"]),
        run(["getprop", "ro.product.cpu.abi"]),
        run(["getprop", "ro.product.model"]),
        run(["getprop", "ro.product.manufacturer"]),
        run(["dumpsys", "window", "policy"]),
      ]);
      const size = parseWmSize(text(sizeOut));
      const sizeKnown = size.physicalWidth > 0 && size.physicalHeight > 0;
      const densityInfo = parseWmDensity(text(densityOut));
      const physicalWidth = size.physicalWidth || 1080;
      const physicalHeight = size.physicalHeight || 2400;
      const baseWidth = size.overrideWidth || physicalWidth;
      const baseHeight = size.overrideHeight || physicalHeight;
      const rotRaw = Number.parseInt(text(rotOut).trim() || "0", 10);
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
      const sdkInt = Number.parseInt(prop(sdkOut) || "0", 10) || 0;
      /** @type {LocalDeviceMetadata} */
      const metadata = {
        model: prop(modelOut) || serial,
        manufacturer: prop(makerOut),
        androidRelease: prop(relOut),
        sdkInt,
        abi: prop(abiOut),
        display,
      };
      applyScreenState(metadata, parseScreenState(text(policyOut)));
      if (sizeKnown) {
        metadataBySerial.set(serial, metadata);
        metadataMissAt.delete(serial);
        screenStateAt.set(serial, System.Now());
      } else {
        metadataMissAt.set(serial, System.Now());
        if (cached) return cached;
      }
      return metadata;
    } catch {
      return metadataBySerial.get(serial) || null;
    }
  }

  /**
   * Probes metadata for a serial that has none cached, at most every 10 seconds.
   * @param {string} serial
   * @returns {Promise<void>}
   */
  async function ensureMetadata(serial) {
    if (metadataBySerial.has(serial)) return;
    const missAt = metadataMissAt.get(serial) || 0;
    if (missAt > 0 && System.Now() - missAt < 10000) return;
    try {
      await probeMetadata(serial, false);
    } catch {
      // fall back to the default display size
    }
  }

  /**
   * Resolves an emulator's AVD name: `adb emu avd name`, then the
   * `ro.boot.qemu.avd_name` / `ro.kernel.qemu.avd_name` properties.
   * @param {string} serial
   * @returns {Promise<string>}
   */
  async function queryAvdName(serial) {
    if (!/^emulator-\d+$/.test(serial)) return "";
    let adb = "";
    try {
      adb = requireAdb();
    } catch {
      return "";
    }
    try {
      const out = await Process.RunAsync({
        program: adb,
        args: ["-s", serial, "emu", "avd", "name"],
        timeout: 8,
      });
      if (out && out.ok) {
        const name = pickAvdName(out.stdout || "");
        if (name) return name;
      }
    } catch {
      // try the boot properties
    }
    for (const property of ["ro.boot.qemu.avd_name", "ro.kernel.qemu.avd_name"]) {
      try {
        const out = await Process.RunAsync({
          program: adb,
          args: ["-s", serial, "shell", "getprop", property],
          timeout: 8,
        });
        if (out && out.ok) {
          const name = pickAvdName(out.stdout || "");
          if (name) return name;
        }
      } catch {
        // next property
      }
    }
    return "";
  }

  /**
   * @param {string} serial
   */
  function forgetSerial(serial) {
    metadataBySerial.delete(serial);
    metadataMissAt.delete(serial);
    screenStateAt.delete(serial);
    avdNameBySerial.delete(serial);
    avdNameMissAt.delete(serial);
    transportBySerial.delete(serial);
  }

  /**
   * Drops cached AVD names and metadata for serials that vanished or reconnected with
   * a new `transport_id` (an emulator port reused by another AVD, a swapped device).
   * @param {AdbDeviceRow[]} rows
   */
  function forgetStale(rows) {
    /** @type {Set<string>} */
    const present = new Set();
    for (const row of rows) {
      present.add(row.serial);
      const transportId = row.tokens.transport_id || "";
      const known = transportBySerial.get(row.serial);
      if (known !== undefined && transportId && known !== transportId) {
        forgetSerial(row.serial);
      }
      if (transportId) transportBySerial.set(row.serial, transportId);
    }
    /** @type {Set<string>} */
    const cachedSerials = new Set([
      ...metadataBySerial.keys(),
      ...metadataMissAt.keys(),
      ...avdNameBySerial.keys(),
      ...avdNameMissAt.keys(),
      ...transportBySerial.keys(),
    ]);
    for (const serial of cachedSerials) {
      if (!present.has(serial)) forgetSerial(serial);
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
    if (!tools.adb.runnable || !tools.adb.path) return [];
    const adb = tools.adb.path;
    const out = await Process.RunAsync({ program: adb, args: ["devices", "-l"], timeout: 8 });
    if (!out || !out.ok) return [];
    const parsed = parseAdbDevices(out.stdout || "");
    forgetStale(parsed);
    const hostId = getBridgeId();
    /** @type {DeviceRecord[]} */
    const records = [];
    for (const item of parsed) {
      const state = normalizeAdbState(item.state);
      const connection = connectionFor(item.serial, item.tokens);
      const isEmulator = connection === "emulator";
      let avdName = avdNameBySerial.get(item.serial) || "";
      if (isEmulator && state === "device" && !avdName) {
        const missAt = avdNameMissAt.get(item.serial) || 0;
        if (!missAt || System.Now() - missAt > AVD_NAME_RETRY_MS) {
          const queried = await queryAvdName(item.serial);
          if (queried) {
            avdName = queried;
            avdNameBySerial.set(item.serial, queried);
            avdNameMissAt.delete(item.serial);
          } else {
            avdNameMissAt.set(item.serial, System.Now());
          }
        }
      }
      /** @type {DeviceMetadata | undefined} */
      let metadata = metadataBySerial.get(item.serial);
      if (probe && state === "device") {
        const probed = await probeMetadata(item.serial, false);
        if (probed) metadata = probed;
      }
      const model = item.tokens.model ? item.tokens.model.replace(/_/g, " ") : "";
      const avdLabel = avdName ? avdName.replace(/_/g, " ") : "";
      // Emulators report generic models ("sdk gphone64 x86 64"); their AVD name says more.
      const name = isEmulator ? avdLabel || model || item.serial : model || avdLabel || item.serial;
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
    if (!tools.emulator.runnable || !tools.emulator.path) return [];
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
      // Log lines ("INFO    | ...", "WARNING | ...") are never valid AVD names.
      if (!name || !AVD_NAME_RE.test(name)) continue;
      if (avds.some((a) => a.name === name)) continue;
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
   * @returns {Promise<{ devices: DeviceRecord[], avds: AvdRecord[] }>}
   */
  function runRefresh() {
    if (disposed) return Promise.resolve(snapshotLists());
    const p = (async () => {
      try {
        await refreshTools();
        const devices = await listDevicesRaw(true);
        const avds = await listAvdsRaw(devices);
        if (disposed) return snapshotLists();
        cachedDevices = devices;
        cachedAvds = avds;
        lastRefreshAt = System.Now();
        bump();
        return snapshotLists();
      } catch {
        return snapshotLists();
      }
    })();
    refreshPromise = p;
    void p.then(() => {
      if (refreshPromise === p) refreshPromise = null;
    });
    return p;
  }

  /**
   * Lists local devices and AVDs. Concurrent calls share one pass; a forced call
   * during a pass queues exactly one follow-up pass instead of racing it, so an older
   * result can never overwrite a newer one.
   * @param {boolean} [force]
   * @returns {Promise<{ devices: DeviceRecord[], avds: AvdRecord[] }>}
   */
  function refresh(force) {
    if (disposed) return Promise.resolve(snapshotLists());
    if (forcedRefresh) return forcedRefresh;
    if (refreshPromise) {
      if (!force) return refreshPromise;
      const running = refreshPromise;
      /** @type {Promise<{ devices: DeviceRecord[], avds: AvdRecord[] }>} */
      const queued = running
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => {
          if (forcedRefresh === queued) forcedRefresh = null;
          return runRefresh();
        });
      forcedRefresh = queued;
      return queued;
    }
    if (!force && System.Now() - lastRefreshAt < 1500) {
      return Promise.resolve(snapshotLists());
    }
    return runRefresh();
  }

  /**
   * @returns {Error}
   */
  function captureCancelled() {
    return makeRpcError(tr("error.screencapFailed"), "OPERATION_CANCELLED", 0, false, undefined);
  }

  /**
   * @param {ProcessOutput | null | undefined} out
   * @returns {string}
   */
  function captureFailure(out) {
    const base = tr("error.screencapFailed");
    if (!out) return base;
    let stderr = typeof out.stderr === "string" ? out.stderr.trim() : "";
    if (!stderr && out.stderrBytes && out.stderrBytes.length > 0) {
      stderr = bytesToUtf8(out.stderrBytes.subarray(0, 2000)).trim();
    }
    const parts = [stderr, typeof out.error === "string" ? out.error.trim() : "", out.timedOut ? "timed out" : ""];
    const detail = parts.filter((p) => p).join(" ").replace(/\s+/g, " ").slice(0, 400);
    return detail ? `${base} ${detail}` : base;
  }

  /**
   * Captures one `adb exec-out screencap -p` frame with all of its output, returning
   * the complete PNG and its IHDR size. A truncated PNG is rejected.
   * @param {string} serial
   * @param {number} [timeoutSec]
   * @returns {CaptureHandle}
   */
  function startCapture(serial, timeoutSec) {
    const adb = requireAdb();
    const timeout = typeof timeoutSec === "number" && timeoutSec > 0 ? timeoutSec : 12;
    let cancelled = false;
    /** @type {(err: unknown) => void} */
    let cancel = () => {};
    /** @type {Promise<never>} */
    const cancelPromise = new Promise((_resolve, reject) => {
      cancel = reject;
    });
    const run = (async () => {
      const out = await Process.RunAsync({
        program: adb,
        args: ["-s", serial, "exec-out", "screencap", "-p"],
        encoding: "bytes",
        timeout,
      });
      if (cancelled) throw captureCancelled();
      if (!out || !out.ok || out.timedOut || !out.stdoutBytes || out.stdoutBytes.length === 0) {
        throw makeRpcError(captureFailure(out), "COMMAND_FAILED", 0, false, undefined);
      }
      const png = findPngBytes(out.stdoutBytes);
      if (!png) {
        throw makeRpcError(tr("error.screencapNoPng"), "COMMAND_FAILED", 0, false, undefined);
      }
      return { bytes: png.bytes, width: png.width, height: png.height };
    })();
    /** @type {CaptureHandle | null} */
    let capture = null;
    const promise = Promise.race([run, cancelPromise]).finally(() => {
      if (capture) activeCaptures.delete(capture);
    });
    // Nobody may await a killed capture; keep its rejection from surfacing as unhandled.
    run.catch(() => {});
    promise.catch(() => {});
    capture = {
      promise,
      kill: () => {
        if (cancelled) return;
        cancelled = true;
        cancel(captureCancelled());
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
   * Runs `fn` after every earlier mutating input for `serial`, so fast typing and
   * gestures reach the device in the order they were made.
   * @template T
   * @param {string} serial
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function serialized(serial, fn) {
    const key = String(serial || "");
    const previous = inputQueues.get(key) || Promise.resolve();
    const run = previous.then(fn);
    /** @type {Promise<void>} */
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    inputQueues.set(key, tail);
    void tail.then(() => {
      if (inputQueues.get(key) === tail) inputQueues.delete(key);
    });
    return run;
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
   * Starts a package's launcher activity, falling back to `monkey` when `am start`
   * fails or cannot resolve the intent.
   * @param {string} serial
   * @param {string} pkg
   * @returns {Promise<{ ok: boolean, packageName: string }>}
   */
  async function launchPackage(serial, pkg) {
    const packageName = String(pkg || "").trim();
    if (!packageName) {
      throw makeRpcError(tr("error.packageRequired"), "INVALID_ARGUMENT", 0, false, undefined);
    }
    let out = "";
    let failed = false;
    try {
      out = await adbShell(serial, [
        "am",
        "start",
        "-a",
        "android.intent.action.MAIN",
        "-c",
        "android.intent.category.LAUNCHER",
        "-p",
        packageName,
      ]);
    } catch (err) {
      failed = true;
      out = errorMessage(err);
    }
    if (failed || (/Error:|does not exist|not found|unable to resolve/i.test(out) && !/Starting:/i.test(out))) {
      let monkey = "";
      try {
        monkey = await adbShell(serial, [
          "monkey",
          "-p",
          packageName,
          "-c",
          "android.intent.category.LAUNCHER",
          "1",
        ]);
      } catch (err) {
        throw makeRpcError(
          errorMessage(err) || out.trim() || tr("error.launchFailed", { package: packageName }),
          "COMMAND_FAILED",
          0,
          true,
          undefined,
        );
      }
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
   * Captures a screenshot as PNG bytes. Local callers use the bytes directly; nothing
   * here round-trips through base64.
   * @param {string} serial
   * @returns {Promise<LocalScreenshot>}
   */
  async function screenshot(serial) {
    const png = await captureFrame(serial, 12);
    return {
      bytes: png.bytes,
      width: png.width,
      height: png.height,
      mime: "image/png",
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
   * Process ids currently running `packageName` (empty when it is not running).
   * @param {string} serial
   * @param {string} packageName
   * @returns {Promise<Set<number>>}
   */
  async function pidsFor(serial, packageName) {
    /** @type {Set<number>} */
    const pids = new Set();
    try {
      const out = await adbShell(serial, ["pidof", packageName], { timeout: 8 });
      for (const token of out.split(/\s+/)) {
        const pid = Number.parseInt(token, 10);
        if (Number.isFinite(pid) && pid > 0) pids.add(pid);
      }
    } catch {
      // pidof exits non-zero when nothing matches
    }
    return pids;
  }

  /**
   * @param {string} serial
   * @param {{ tail?: number, buffer?: string, level?: string, filter?: string, packageName?: string }} [opts]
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
    const raw = (out && out.stdout) || "";
    let entries = parseLogcat(raw);
    let filtered = false;
    const level = String(options.level || "all").toLowerCase();
    if (level === "error" || level === "warn" || level === "info") {
      const allowed =
        level === "error" ? ["E", "F"] : level === "warn" ? ["W", "E", "F"] : ["I", "W", "E", "F"];
      entries = entries.filter((e) => allowed.includes(e.level));
      filtered = true;
    }
    const filter = String(options.filter || "").trim().toLowerCase();
    if (filter) {
      entries = entries.filter((e) => `${e.tag} ${e.message}`.toLowerCase().includes(filter));
      filtered = true;
    }
    const packageName = typeof options.packageName === "string" ? options.packageName.trim() : "";
    if (packageName) {
      const pids = await pidsFor(serial, packageName);
      entries = entries.filter((e) => pids.has(e.pid) || `${e.tag} ${e.message}`.includes(packageName));
      filtered = true;
    }
    return { entries, text: filtered ? entries.map((e) => e.raw).join("\n") : raw };
  }

  /**
   * Finds the newest crash, in the crash buffer first and then the main buffer,
   * keeping only crashes of `packageName` when it is given.
   * @param {string} serial
   * @param {{ packageName?: string }} [opts]
   * @returns {Promise<{ crash: CrashReport | null, text: string }>}
   */
  async function detectCrash(serial, opts) {
    const adb = requireAdb();
    const wanted = opts && typeof opts.packageName === "string" ? opts.packageName.trim() : "";
    let out = await Process.RunAsync({
      program: adb,
      args: ["-s", serial, "logcat", "-d", "-v", "threadtime", "-b", "crash", "-t", "120"],
      timeout: 15,
    });
    let text = (out && out.stdout) || "";
    let crash = parseCrashReport(parseLogcat(text), wanted);
    if (!crash) {
      out = await Process.RunAsync({
        program: adb,
        args: ["-s", serial, "logcat", "-d", "-v", "threadtime", "-t", "600"],
        timeout: 15,
      });
      text = (out && out.stdout) || "";
      crash = parseCrashReport(parseLogcat(text), wanted);
    }
    return { crash, text };
  }

  /**
   * Installs an APK, allowing test-only packages (`-t`, which Android Studio debug
   * builds can need); retries without `-t` for a `pm` that does not know it.
   * @param {string} serial
   * @param {string} apkPath
   * @param {boolean} launch
   * @param {string} packageName
   * @returns {Promise<{ ok: boolean, packageName: string, launched: boolean }>}
   */
  async function installApk(serial, apkPath, launch, packageName) {
    const adb = requireAdb();
    /**
     * @param {string[]} flags
     * @returns {Promise<{ out: ProcessOutput | null, text: string }>}
     */
    const attempt = async (flags) => {
      const out = await Process.RunAsync({
        program: adb,
        args: ["-s", serial, "install", ...flags, apkPath],
        timeout: 180,
      });
      return { out: out || null, text: `${(out && out.stdout) || ""}\n${(out && out.stderr) || ""}`.trim() };
    };
    let result = await attempt(["-r", "-t"]);
    if (/Unknown option:?\s*-t\b|unrecognized option/i.test(result.text)) {
      result = await attempt(["-r"]);
    }
    const out = result.out;
    const text = result.text;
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
   * Clears the focused text field: select-all + delete, or on Android before 12
   * (no `input keycombination`) move-end + repeated deletes.
   * @param {string} serial
   * @returns {Promise<void>}
   */
  async function clearFocusedText(serial) {
    try {
      await adbShell(serial, ["input", "keycombination", "113", "29"]);
      await adbShell(serial, ["input", "keyevent", "67"]);
      return;
    } catch {
      // fall back below
    }
    await adbShell(serial, ["input", "keyevent", "KEYCODE_MOVE_END"]);
    await adbShell(serial, ["input", "keyevent", ...Array.from({ length: 64 }, () => "67")]);
  }

  /**
   * @param {string} serial
   * @param {string} text
   * @returns {Promise<void>}
   */
  async function typeText(serial, text) {
    for (const step of escapeInputText(text)) {
      if (step.kind === "key") {
        await adbShell(serial, ["input", "keyevent", step.keycode]);
      } else {
        await adbShell(serial, ["input", "text", step.text], { raw: true });
      }
    }
  }

  /** Input kinds that change the device and must reach it in order. */
  const MUTATING_INPUT = new Set([
    "tap",
    "swipe",
    "longPress",
    "long-press",
    "longpress",
    "type",
    "key",
    "rotate",
    "appearance",
    "formFactor",
    "launch",
    "openUrl",
  ]);

  /**
   * @param {string} serial
   * @param {string} kind
   * @param {Record<string, any>} p
   * @returns {Promise<any>}
   */
  async function runInput(serial, kind, p) {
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
      const text = String(p.text === undefined || p.text === null ? "" : p.text);
      if (p.clear === true) await clearFocusedText(serial);
      if (text.length > 0) await typeText(serial, text);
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
   * Runs one local input. Mutating inputs are queued per serial so they reach the
   * device in order; reads (screenshot, snapshot, logcat, crash) run at once.
   * @param {string} serial
   * @param {string} kind
   * @param {Record<string, any>} params
   * @returns {Promise<any>}
   */
  function input(serial, kind, params) {
    const p = params || {};
    if (!MUTATING_INPUT.has(kind)) return runInput(serial, kind, p);
    return serialized(serial, () => runInput(serial, kind, p));
  }

  /**
   * @param {string} name
   * @param {{ headless?: boolean, wipeData?: boolean }} [opts]
   * @returns {Promise<{ ok: boolean, name: string }>}
   */
  async function startAvd(name, opts) {
    const avdName = String(name || "").trim();
    if (!avdName) throw makeRpcError(tr("error.avdNameRequired"), "INVALID_ARGUMENT", 0, false, undefined);
    if (!AVD_NAME_RE.test(avdName)) throw makeRpcError(tr("error.avdNameRequired"), "INVALID_ARGUMENT", 0, false, undefined);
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
    forgetSerial(serial);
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
   * Deletes an AVD with avdmanager from the SDK that holds adb or the emulator, then
   * from PATH. Windows runs the `.bat` through `cmd.exe /d /c call`.
   * @param {string} name
   * @returns {Promise<{ ok: boolean, name: string }>}
   */
  async function deleteAvd(name) {
    if (!AVD_NAME_RE.test(name)) {
      throw makeRpcError(tr("error.avdNameRequired"), "INVALID_ARGUMENT", 0, false, undefined);
    }
    const isWin = String(App.Platform || "") === "windows";
    /** @type {string[]} */
    const roots = [];
    if (tools.sdkRoot) roots.push(tools.sdkRoot);
    const emulatorMatch = /^(.*?)[\\/]emulator[\\/]emulator(?:\.exe)?$/i.exec(tools.emulator.path || "");
    if (emulatorMatch && emulatorMatch[1] && !roots.includes(emulatorMatch[1])) roots.push(emulatorMatch[1]);
    /** @type {string[]} */
    const scripts = [];
    for (const root of roots) {
      if (isWin) {
        scripts.push(`${root}\\cmdline-tools\\latest\\bin\\avdmanager.bat`, `${root}\\tools\\bin\\avdmanager.bat`);
      } else {
        scripts.push(`${root}/cmdline-tools/latest/bin/avdmanager`, `${root}/tools/bin/avdmanager`);
      }
    }
    scripts.push("avdmanager");
    let lastError = "";
    for (const script of scripts) {
      let out = null;
      try {
        out = await Process.RunAsync(
          isWin
            ? { program: "cmd.exe", args: ["/d", "/c", "call", script, "delete", "avd", "-n", name], timeout: 60 }
            : { program: script, args: ["delete", "avd", "-n", name], timeout: 60 },
        );
      } catch (err) {
        lastError = errorMessage(err);
        continue;
      }
      const text = `${(out && out.stderr) || ""}\n${(out && out.stdout) || ""}`.trim();
      if (out && out.ok && !/^Error:/im.test(text)) {
        await refresh(true);
        return { ok: true, name };
      }
      lastError = text || (out && out.error ? String(out.error) : "") || lastError;
    }
    throw makeRpcError(lastError || tr("error.avdActionFailed"), "COMMAND_FAILED", 0, false, undefined);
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
   * @param {{ width: number, height: number }} [fallback]
   * @returns {{ width: number, height: number, rotation: Rotation }}
   */
  function displayInfo(serial, fallback) {
    const meta = metadataBySerial.get(serial);
    if (meta && meta.display) {
      return {
        width: meta.display.width,
        height: meta.display.height,
        rotation: meta.display.rotation,
      };
    }
    if (fallback && fallback.width > 0 && fallback.height > 0) {
      return { width: fallback.width, height: fallback.height, rotation: 0 };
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
   * The device a bridge command targets. Device commands must name their serial:
   * guessing "the first device" could act on the wrong phone.
   * @param {BridgeCommand} cmd
   * @param {Record<string, any>} args
   * @returns {string}
   */
  function bridgeSerial(cmd, args) {
    const direct =
      (typeof cmd.deviceSerial === "string" && cmd.deviceSerial.trim()) ||
      (typeof args.deviceSerial === "string" && args.deviceSerial.trim()) ||
      (typeof args.serial === "string" && args.serial.trim()) ||
      "";
    if (!direct) {
      throw makeRpcError(tr("error.noDeviceSerial"), "INVALID_ARGUMENT", 0, false, undefined);
    }
    return direct;
  }

  /**
   * Downloads a staged blob (an APK) in chunks, up to the server's 48 MiB cap. It
   * stops only at `eof` or the declared total size, never on a short chunk.
   * @param {BridgeCommand} cmd
   * @returns {Promise<{ bytes: Uint8Array, filename: string }>}
   */
  async function downloadBridgeBlob(cmd) {
    const blob = cmd.blob;
    if (!blob || typeof blob.id !== "string" || !blob.id) {
      throw makeRpcError(tr("error.installNoBlob"), "INVALID_ARGUMENT", 0, false, undefined);
    }
    const tooLarge = () => makeRpcError(tr("error.apkTooLarge"), "APK_TOO_LARGE_FOR_BRIDGE", 0, false, undefined);
    let total = typeof blob.size === "number" && Number.isFinite(blob.size) && blob.size > 0 ? Math.floor(blob.size) : 0;
    if (total > BRIDGE_MAX_BLOB_BYTES) throw tooLarge();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let offset = 0;
    let empty = 0;
    let finished = false;
    for (let guard = 0; guard < 4096 && !finished; guard += 1) {
      if (total > 0 && offset >= total) break;
      const length = total > 0 ? Math.min(BRIDGE_BLOB_CHUNK, total - offset) : BRIDGE_BLOB_CHUNK;
      const part = await env.rpc("bridgeBlobGet", {
        bridgeId: bridge.bridgeId,
        bridgeToken: bridge.token,
        blobId: blob.id,
        offset,
        length,
      });
      let b64 = "";
      let eof = false;
      if (part && typeof part === "object") {
        if (typeof part.dataBase64 === "string") b64 = part.dataBase64;
        else if (typeof part.bytesBase64 === "string") b64 = part.bytesBase64;
        else if (typeof part.chunk === "string") b64 = part.chunk;
        else if (typeof part.data === "string") b64 = part.data;
        if (typeof part.totalSize === "number" && Number.isFinite(part.totalSize) && part.totalSize > 0) {
          total = Math.floor(part.totalSize);
          if (total > BRIDGE_MAX_BLOB_BYTES) throw tooLarge();
        }
        eof = part.eof === true;
      } else if (typeof part === "string") {
        b64 = part;
      }
      const bytes = b64 ? await base64ToBytesAsync(b64) : new Uint8Array(0);
      if (bytes.length > 0) {
        if (offset + bytes.length > BRIDGE_MAX_BLOB_BYTES) throw tooLarge();
        chunks.push(bytes);
        offset += bytes.length;
        empty = 0;
      } else if (!eof) {
        // Without a known size an empty chunk is the end; with one it is a stall.
        if (total <= 0) break;
        empty += 1;
        if (empty >= 3) break;
      }
      if (eof) finished = true;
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
        const name = String(args.name || args.avd || args.avdName || "").trim();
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
          return { ok: true, result: await deleteAvd(name) };
        }
        if (sub === "snapshots" || sub === "snapshotlist" || sub === "listsnapshots") {
          return { ok: true, result: { snapshots: await listSnapshots(name) } };
        }
        if (sub === "snapshotsave" || sub === "savesnapshot" || sub === "snapshotdelete" || sub === "deletesnapshot" || sub === "snapshotload" || sub === "loadsnapshot") {
          const snapshotName = String(args.snapshot || args.snapshotName || "");
          const action = sub.includes("save") ? "save" : sub.includes("delete") ? "delete" : "load";
          return { ok: true, result: await snapshotCommand(name, action, snapshotName) };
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

      const serial = bridgeSerial(cmd, args);
      if (op === "shell") {
        const command = String(args.command || "").trim().toLowerCase();
        const shellArgs = Array.isArray(args.args) ? args.args.map((/** @type {unknown} */ a) => String(a)) : [];
        const rejection = bridgeShellRejection(command, shellArgs);
        if (rejection) {
          throw makeRpcError(
            `${tr("error.unsupportedBridgeOp", { op: `shell ${command}` })} (${rejection})`,
            "INVALID_ARGUMENT",
            0,
            false,
            undefined,
          );
        }
        const output = await adbShell(serial, [command, ...shellArgs], { timeout: 20 });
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
      if (op === "tap" || op === "longpress" || op === "scroll" || op === "swipe") {
        // Normalized and percent coordinates need the real display size.
        await ensureMetadata(serial);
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
        return {
          ok: true,
          result: await input(serial, "type", {
            text: String(args.text === undefined || args.text === null ? "" : args.text),
            clear: args.clear === true,
          }),
        };
      }
      if (op === "key") {
        return { ok: true, result: await input(serial, "key", { key: String(args.key || args.keycode || args.name || "") }) };
      }
      if (op === "rotate") {
        const orientation =
          args.orientation === "landscape" || args.orientation === "portrait"
            ? args.orientation
            : "";
        await serialized(serial, async () => {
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
        });
        return { ok: true, result: { ok: true } };
      }
      if (op === "appearance") {
        const mode = args.mode !== undefined ? String(args.mode) : args.dark === true ? "dark" : args.dark === false ? "light" : "toggle";
        return { ok: true, result: await input(serial, "appearance", { mode }) };
      }
      if (op === "formfactor") {
        const preset = args.preset !== undefined ? String(args.preset) : undefined;
        await input(serial, "formFactor", {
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
        const info = displayInfo(serial, { width: shot.width, height: shot.height });
        // One base64 copy, encoded without blocking the UI thread.
        const dataBase64 = await bytesToBase64Async(shot.bytes);
        return {
          ok: true,
          result: {
            frame: {
              seq: 0,
              etag: String(shot.capturedAt),
              mime: shot.mime,
              dataBase64,
              width: shot.width,
              height: shot.height,
              deviceWidth: info.width,
              deviceHeight: info.height,
              rotation: info.rotation,
              capturedAt: shot.capturedAt,
              backend: "screencap-png",
            },
          },
        };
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
   * Forgets a bridge token the server no longer accepts and schedules re-registration.
   * Losing it right after registering means another window (or Desktop) with this
   * bridge id took over: re-registering at once would knock that one out and the two
   * would ping-pong forever, so wait past the server's 20 s bridge TTL, with jitter,
   * longer after each repeat.
   * @param {unknown} err
   */
  function dropBridgeToken(err) {
    const now = System.Now();
    const heldMs = bridge.registeredAt > 0 ? now - bridge.registeredAt : Number.POSITIVE_INFINITY;
    bridge.token = "";
    bridge.registered = false;
    bridge.registeredAt = 0;
    bridge.error = errorMessage(err);
    if (heldMs < BRIDGE_DISPLACED_WINDOW_MS) {
      bridge.displacements = Math.min(bridge.displacements + 1, 4);
      const base = Math.min(
        BRIDGE_DISPLACED_BACKOFF_MAX_MS,
        BRIDGE_DISPLACED_BACKOFF_MS * 2 ** (bridge.displacements - 1),
      );
      bridge.retryAt = now + base + Math.floor(Math.random() * 8000);
    } else {
      bridge.displacements = 0;
      bridge.retryAt = now + 250 + Math.floor(Math.random() * 1500);
    }
    bump();
  }

  /**
   * Reports a command result, retrying transient failures up to three times
   * (0.5 s, 1 s, 1.5 s apart). Auth failures (and 404) drop the token instead.
   * @param {number} generation
   * @param {BridgeCommand} cmd
   * @param {CommandOutcome} outcome
   * @returns {Promise<void>}
   */
  async function submitBridgeResult(generation, cmd, outcome) {
    const token = bridge.token;
    const payload = {
      bridgeId: bridge.bridgeId,
      bridgeToken: token,
      commandId: String(cmd.commandId || ""),
      ok: outcome.ok === true,
      result: outcome.result === undefined ? null : outcome.result,
      ...(outcome.ok ? {} : { error: outcome.error }),
    };
    for (let attempt = 0; attempt <= BRIDGE_RESULT_RETRIES; attempt += 1) {
      try {
        await env.rpc("bridgeCommandResult", payload);
        return;
      } catch (err) {
        if (!bridgeAlive(generation)) return;
        if (isBridgeAuthError(err)) {
          if (bridge.token === token) dropBridgeToken(err);
          return;
        }
        if (attempt >= BRIDGE_RESULT_RETRIES || !isTransientError(err)) return;
        await task.wait(0.5 * (attempt + 1));
        if (!bridgeAlive(generation)) return;
      }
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
        const waitMs = bridge.retryAt - System.Now();
        if (waitMs > 0) {
          await task.wait(Math.min(2, waitMs / 1000));
          continue;
        }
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
          bridge.registeredAt = System.Now();
          bridge.retryAt = 0;
          bridge.error = "";
          backoff = 500;
          bump();
        } catch (err) {
          if (!bridgeAlive(generation)) return;
          bridge.registered = false;
          bridge.error = errorMessage(err);
          bump();
          const delay = Math.min(10000, backoff) * (0.75 + Math.random() * 0.5);
          bridge.retryAt = System.Now() + delay;
          backoff = Math.min(10000, backoff * 2);
          continue;
        }
      }
      const tokenUsed = bridge.token;
      const pollStartedAt = System.Now();
      try {
        const res = await env.rpc(
          "bridgeCommandPoll",
          {
            bridgeId: bridge.bridgeId,
            bridgeToken: tokenUsed,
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
        await submitBridgeResult(generation, cmd, outcome);
      } catch (err) {
        if (!bridgeAlive(generation)) return;
        if (isBridgeAuthError(err) || errorCode(err) === "BRIDGE_OFFLINE") {
          if (bridge.token === tokenUsed) dropBridgeToken(err);
          continue;
        }
        bridge.error = errorMessage(err);
        bump();
        await task.wait(Math.min(5, backoff / 1000));
        backoff = Math.min(5000, backoff * 2);
      }
    }
  }

  /**
   * Heartbeats every 5 s with the cached device list first, then refreshes that list
   * in the background, so a slow adb can never push a heartbeat past the 20 s TTL.
   * @param {number} generation
   */
  async function bridgeHeartbeatLoop(generation) {
    let lastRefreshKick = 0;
    while (bridgeAlive(generation)) {
      await task.wait(5);
      if (!bridgeAlive(generation)) return;
      const token = bridge.token;
      if (!token) continue;
      try {
        await env.rpc("bridgeHeartbeat", {
          bridgeId: bridge.bridgeId,
          bridgeToken: token,
          sessionIDs: safeSessionIds(),
          devices: cachedDevices.slice(),
          avds: cachedAvds.slice(),
        });
      } catch (err) {
        if (!bridgeAlive(generation)) return;
        if (isBridgeAuthError(err) && bridge.token === token) dropBridgeToken(err);
      }
      const now = System.Now();
      if (now - lastRefreshKick > 12000 || cachedDevices.length === 0) {
        lastRefreshKick = now;
        void refresh(false).catch(() => {});
      }
    }
  }

  function startBridge() {
    if (disposed || bridge.running) return;
    bridge.running = true;
    bridge.error = "";
    bridge.retryAt = 0;
    bridge.displacements = 0;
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
    bridge.registeredAt = 0;
    bridge.retryAt = 0;
    bridge.displacements = 0;
    if (token && unregister !== false) {
      void env.rpc("bridgeUnregister", { bridgeId, bridgeToken: token }).catch(() => {});
    }
    bump();
  }

  async function configure() {
    if (disposed) return;
    const current = env.getSettings() || {};
    const adbPath = typeof current.adbPath === "string" ? current.adbPath.trim() : "";
    // A changed ADB path setting must be probed now, even if an adb was found before.
    const pathChanged = adbPath !== lastAdbPathSetting;
    lastAdbPathSetting = adbPath;
    await refreshTools(pathChanged && lastProbeAt > 0);
    if (disposed) return;
    const settings = env.getSettings() || {};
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
    inputQueues.clear();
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
    deleteAvd,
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
  bridgeShellRejection,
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
  parseScreenState,
  parseSnapshotList,
  parseWmDensity,
  parseWmSize,
  pickAvdName,
  shellQuote,
};
