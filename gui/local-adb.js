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
  parseJpegSize,
} = require("./shared/encoding");
const { MpjpegExtractor } = require("./shared/mjpeg");
const { errorCode, errorDetails, errorMessage, makeRpcError, mayHaveExecuted } = require("./rpc");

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
 * @typedef {"screenrecord" | "screencap-rgba" | "screencap-png"} LocalStreamBackend
 * @typedef {{
 *   kind: "encoded" | "rgba",
 *   bytes: Uint8Array,
 *   mime?: string,
 *   width: number,
 *   height: number,
 *   deviceWidth: number,
 *   deviceHeight: number,
 *   rotation: number,
 *   backend: LocalStreamBackend,
 * }} LocalStreamFrame
 * @typedef {{
 *   mode?: string,
 *   maxWidth?: number,
 *   fps?: number | (() => number),
 *   quality?: number,
 *   rgba?: boolean,
 *   onFrame: (frame: LocalStreamFrame) => void,
 *   onError?: (err: unknown, info: { fatal: boolean, backend: LocalStreamBackend }) => void,
 * }} LocalStreamOptions
 * @typedef {{
 *   stop: () => void,
 *   restart: () => void,
 *   backend: () => LocalStreamBackend,
 *   running: () => boolean,
 * }} LocalStreamHandle
 * @typedef {{
 *   displayId: number,
 *   width: number,
 *   height: number,
 *   rotation: Rotation | undefined,
 *   state: string,
 *   uniqueId: string,
 *   density: number,
 * }} DisplayInfoLine
 * @typedef {{
 *   width: number,
 *   height: number,
 *   rotation: Rotation | undefined,
 *   state: string,
 *   displayId: string,
 *   density: number,
 *   viaCmd: boolean,
 * }} DisplayReading
 * @typedef {{
 *   ok: boolean,
 *   code: number,
 *   stdout: Uint8Array,
 *   stderr: string,
 *   timedOut: boolean,
 *   killed: boolean,
 *   error: string,
 * }} CollectedOutput
 * @typedef {{
 *   secure: boolean,
 *   displayLost: boolean,
 *   displayIdRejected: boolean,
 *   timeLimitRejected: boolean,
 *   unsupported: boolean,
 * }} ScreenrecordVerdict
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
 * @typedef {"geometry" | "screen" | "state" | ""} MetadataChange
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
 * Wait before registering again after the server said it does not know this bridge
 * (it expired, or the server restarted). Short, with jitter: the server keeps a lost
 * bridge's device leases for only a few seconds.
 */
const BRIDGE_REREGISTER_MIN_MS = 200;
const BRIDGE_REREGISTER_MAX_MS = 1000;
/** Longest wait taken from a `retryAfterMs` hint; the server's bridge TTL is 20 s. */
const BRIDGE_RETRY_AFTER_MAX_MS = 30000;
/** Wait after a token mismatch that came without a `retryAfterMs` hint. */
const BRIDGE_MISMATCH_RETRY_MS = 5000;
/** The server drops a bridge 20 s after its last heartbeat. */
const BRIDGE_HEARTBEAT_SECONDS = 5;
/** No heartbeat request may outlive the interval by much: a stuck one would cost the registration. */
const BRIDGE_HEARTBEAT_TIMEOUT_MS = 8000;
/** Bridge commands running at once; commands for one device still run in order. */
const BRIDGE_MAX_CONCURRENT_COMMANDS = 6;
/** Extra attempts for a bridge command result after a transient failure. */
const BRIDGE_RESULT_RETRIES = 3;
/**
 * What this bridge supports beyond the base protocol. "input.batch": `key` presses
 * its key `count` times, `scroll` makes `steps` swipes of `amount` each, and `type`
 * presses Enter after the text when `commit` is true.
 */
const BRIDGE_CAPABILITIES = Object.freeze(["input.batch"]);
/** `emulator -list-avds` starts the emulator binary; its answer is reused this long. */
const AVD_LIST_TTL_MS = 60000;
/** A forced refresh reuses an AVD list this fresh, so a burst of them costs one run. */
const AVD_LIST_FORCED_TTL_MS = 3000;
/** How often an active local stream reads the display for a fold, unfold or rotation. */
const DISPLAY_WATCH_SECONDS = 0.8;
/** A changed display must read the same again after this long before capture restarts. */
const DISPLAY_SETTLE_SECONDS = 0.25;
/** Bit rate asked of the device's H.264 encoder. */
const SCREENRECORD_BIT_RATE = 4000000;
/** `screenrecord` ends by itself after 180 s; a recording is replaced a little before that. */
const SCREENRECORD_TIME_LIMIT_SECONDS = 170;
/** Recordings that may fail before their first frame, before screencap takes over. */
const SCREENRECORD_START_ATTEMPTS = 3;
/**
 * After this much silence the H.264 stream gets an access unit delimiter, so the
 * decoder shows the last picture instead of holding it until the screen changes again.
 */
const H264_FLUSH_SILENCE_MS = 45;
/** The silence grows to at most this on a link that pauses in the middle of pictures. */
const H264_FLUSH_SILENCE_MAX_MS = 400;
/** After this many delimiters that landed inside a picture, no more are written. */
const H264_FLUSH_MAX_SPLITS = 4;
/** An access unit delimiter NAL (type 9) in Annex-B framing. */
const H264_AUD = Object.freeze([0, 0, 0, 1, 0x09, 0xf0]);
/** Zero bytes alone decide nothing (Annex-B allows leading zeros); waiting stops after this many. */
const H264_SNIFF_BYTES = 4096;
/** How much of the text `screenrecord` printed instead of video is kept. */
const H264_TEXT_MAX_BYTES = 16384;
/** Bytes held after a delimiter while they are too few to judge. */
const H264_HELD_MAX_BYTES = 64;
/** `screenrecord` printed text, and neither video nor its exit followed within this long. */
const SCREENRECORD_TEXT_STALL_MS = 2500;
/** A recording with no picture after this long is given up on. */
const SCREENRECORD_FIRST_FRAME_MS = 6000;
/** H.264 handed to ffmpeg with no picture coming back: more than this means it is stuck. */
const FFMPEG_BACKLOG_MAX_BYTES = 12 * 1024 * 1024;
/** A stream that fell back from `screenrecord` for a passing reason tries it again after this long. */
const SCREENRECORD_RETRY_MS = 20000;
const SCREENRECORD_RETRY_MAX_MS = 120000;
/** Upper bound for the long side of a stream picture, whatever width was asked for. */
const MIRROR_MAX_LONG_EDGE = 1600;
const MIRROR_MIN_EDGE = 240;
const MIRROR_MAX_ASPECT = 2.5;
/** A raw screen at or above this size is captured as PNG instead. */
const RAW_FRAME_MAX_BYTES = 16 * 1024 * 1024;
/** More `screencap -p` output than this is not a screenshot. */
const PNG_CAPTURE_MAX_BYTES = 64 * 1024 * 1024;
/** How long a serial whose `screenrecord` cannot write H.264 is not asked again. */
const SCREENRECORD_UNSUPPORTED_TTL_MS = 10 * 60 * 1000;
/** Leading text (a multi-display warning) is looked for in this much raw output. */
const RAW_HEADER_SEARCH_BYTES = 1024;
const RAW_MAX_DIMENSION = 16384;
/** ffmpeg MJPEG quality when the caller names none (2 best to 31 worst). */
const MJPEG_QUALITY = 5;
/** How long a new persistent `adb shell` may take to answer its first command. */
const SHELL_READY_TIMEOUT_MS = 3000;
/** A persistent shell command with no answer after this long takes the shell down. */
const SHELL_COMMAND_TIMEOUT_MS = 12000;
/** A serial whose persistent shell failed uses one-shot commands for this long. */
const SHELL_RETRY_MS = 30000;
/** A persistent shell that nothing used for this long is closed. */
const SHELL_IDLE_MS = 180000;
/** Start of the line a persistent shell prints after every command. */
const SHELL_MARK = "__APS";
/** That line: the command's number, then its exit status. */
const SHELL_MARK_RE = /^__APS_(\d+)_(-?\d+)\s*$/;
/** Code of the error for a command that never reached the device shell. */
const SHELL_NOT_SENT = "SHELL_NOT_SENT";
/** `Exited` can come before the last output; an incomplete capture waits this long for the rest. */
const EXIT_DRAIN_MS = 150;
/** Start of the lines that separate a probe script's sections. */
const PROBE_MARK = "__APM_";
/** The lines of `dumpsys display` a probe reads; the rest (tens of kilobytes) stays on the device. */
const DUMPSYS_DISPLAY_PICK =
  "dumpsys display 2>/dev/null | grep -E 'mOverrideDisplayInfo=|DisplayDeviceInfo[{]|mCurrentOrientation|SurfaceOrientation'";
/**
 * Joins probe commands into one device shell script. Each `[name, command]` becomes
 * a section that starts at an `__APM_<name>__` line; the bare `echo` before a marker
 * ends a last line that came without a line feed. Only single quotes appear, so no
 * host has to escape anything to pass the script as one argument.
 * @param {Array<[string, string]>} parts
 * @returns {string}
 */
function probeScript(parts) {
  const lines = [];
  for (const [name, command] of parts) lines.push(`echo; echo ${PROBE_MARK}${name}__`, command);
  lines.push(`echo; echo ${PROBE_MARK}end__`);
  return lines.join("; ");
}
/**
 * Everything a full probe reads, in one `adb shell` call instead of nine. The quick
 * commands come first, so a slow `dumpsys` costs only its own section.
 */
const FULL_PROBE_SCRIPT = probeScript([
  ["size", "wm size"],
  ["density", "wm density"],
  ["rel", "getprop ro.build.version.release"],
  ["sdk", "getprop ro.build.version.sdk"],
  ["abi", "getprop ro.product.cpu.abi"],
  ["model", "getprop ro.product.model"],
  ["maker", "getprop ro.product.manufacturer"],
  ["urot", "settings get system user_rotation"],
  ["displays", "cmd display get-displays 2>&1"],
  ["dumpsys", DUMPSYS_DISPLAY_PICK],
  ["window", "dumpsys window displays 2>/dev/null | grep -E 'mDisplayId=|mRotation=|cur='"],
  ["policy", "dumpsys window policy 2>/dev/null"],
  ["rec", "screenrecord --help 2>&1"],
]);
/** The display alone, on a device whose `cmd display get-displays` answers (Android 13 and later). */
const DISPLAY_PROBE_SCRIPT = probeScript([["displays", "cmd display get-displays 2>&1"]]);
/** The display alone, on any device. */
const DISPLAY_PROBE_FALLBACK_SCRIPT = probeScript([
  ["displays", "cmd display get-displays 2>&1"],
  ["dumpsys", DUMPSYS_DISPLAY_PICK],
]);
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
 * Why the server refused this bridge's credentials, or "" when `err` is no such
 * refusal. "unknown_bridge": the server holds no registration under this id (it
 * expired, or the server restarted), and registering again is the fix.
 * "token_mismatch": the id is registered to another holder. A plain HTTP 401, 403 or
 * 404 is neither: it says nothing about the bridge token, which is therefore kept.
 * @param {unknown} err
 * @returns {"unknown_bridge" | "token_mismatch" | ""}
 */
function bridgeAuthFailure(err) {
  const code = errorCode(err);
  if (code === "BRIDGE_UNKNOWN") return "unknown_bridge";
  if (code !== "BRIDGE_UNAUTHORIZED") return "";
  const details = errorDetails(err);
  const reason = details && typeof details.reason === "string" ? details.reason : "";
  if (reason === "unknown_bridge" || reason === "token_mismatch") return reason;
  // An older server names no reason. A `retryAfterMs` hint means a live registration
  // under another token; without one, registering again settles which it was.
  if (details && typeof details.retryAfterMs === "number") return "token_mismatch";
  return "unknown_bridge";
}

/**
 * The server's hint for when to try again, in milliseconds, or 0.
 * @param {unknown} err
 * @returns {number}
 */
function retryAfterHint(err) {
  const details = errorDetails(err);
  const value = details ? details.retryAfterMs : undefined;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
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
 * @param {unknown} value
 * @returns {Rotation | undefined}
 */
function toRotation(value) {
  const n = Number.parseInt(String(value === undefined || value === null ? "" : value).trim(), 10);
  return n === 0 || n === 1 || n === 2 || n === 3 ? n : undefined;
}

/**
 * Reads one `DisplayInfo{...}` text, as `cmd display get-displays` and
 * `dumpsys display` print it. `real W x H` is the logical size in the current
 * rotation, size override included. Null when the text names no display id.
 * @param {string} line
 * @returns {DisplayInfoLine | null}
 */
function parseDisplayInfoLine(line) {
  const at = line.indexOf("DisplayInfo{");
  if (at < 0) return null;
  const body = line.slice(at);
  // Some releases print a stray quote after the id (`displayId 0"`); the digits suffice.
  const id = /\bdisplayId (\d+)/.exec(body);
  if (!id) return null;
  const real = /\breal (\d+) x (\d+)/.exec(body);
  const rotation = /,\s*rotation ([0-3])\b/.exec(body);
  const state = /,\s*state ([A-Z_]+)/.exec(body);
  const unique = /\buniqueId\s*=?\s*"local:(\d{1,24})"/.exec(body);
  const density = /,\s*density (\d+)\b/.exec(body);
  return {
    displayId: Number(id[1]),
    width: real ? Number(real[1]) : 0,
    height: real ? Number(real[2]) : 0,
    rotation: rotation ? toRotation(rotation[1]) : undefined,
    state: state ? state[1] : "",
    uniqueId: unique ? unique[1] : "",
    density: density ? Number(density[1]) : 0,
  };
}

/**
 * The default display in `cmd display get-displays` output (Android 13 and later),
 * or null when the command is not there or printed something else.
 * @param {string} text
 * @returns {DisplayInfoLine | null}
 */
function parseGetDisplays(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.includes("DisplayInfo{")) continue;
    const info = parseDisplayInfoLine(line);
    if (info && info.displayId === 0) return info;
  }
  return null;
}

/**
 * The default display in `dumpsys display` output: its `mOverrideDisplayInfo` (what
 * apps see now), never `mBaseDisplayInfo`, which describes the panel at rest and
 * always says rotation 0. `activeId` is the physical display behind it: the one a
 * `DisplayInfo` names, else the only `DisplayDeviceInfo` that is on.
 * @param {string} text
 * @returns {{ info: DisplayInfoLine | null, activeId: string, rotation: Rotation | undefined }}
 */
function parseDumpsysDisplay(text) {
  const source = String(text || "");
  /** @type {DisplayInfoLine | null} */
  let override = null;
  /** @type {DisplayInfoLine | null} */
  let other = null;
  /** @type {Set<string>} */
  const devicesOn = new Set();
  for (const line of source.split(/\r?\n/)) {
    if (line.includes("DisplayDeviceInfo{")) {
      const id = /\buniqueId\s*=?\s*"local:(\d{1,24})"/.exec(line);
      if (id && /\bstate ON\b/.test(line)) devicesOn.add(id[1]);
      continue;
    }
    if (!line.includes("DisplayInfo{")) continue;
    const info = parseDisplayInfoLine(line);
    if (!info || info.displayId !== 0) continue;
    if (line.includes("mOverrideDisplayInfo=")) {
      if (!override) override = info;
    } else if (!line.includes("mBaseDisplayInfo=") && !other) {
      other = info;
    }
  }
  const info = override || other;
  let rotation = info ? info.rotation : undefined;
  if (rotation === undefined) {
    const legacy =
      /\bmCurrentOrientation\s*[=:]\s*([0-3])\b/.exec(source) || /\bSurfaceOrientation:\s*([0-3])\b/.exec(source);
    if (legacy) rotation = toRotation(legacy[1]);
  }
  let activeId = info ? info.uniqueId : "";
  if (!activeId && devicesOn.size === 1) activeId = Array.from(devicesOn)[0];
  return { info, activeId, rotation };
}

/**
 * The default display in `dumpsys window displays`: `mRotation=` and `cur=WxH` of
 * the `Display: mDisplayId=0` block. Task snapshot lines are skipped: their rotation
 * is the one the snapshot was taken in, not the current one.
 * @param {string} text
 * @returns {{ rotation: Rotation | undefined, width: number, height: number }}
 */
function parseWindowDisplays(text) {
  /** @type {Rotation | undefined} */
  let rotation;
  let width = 0;
  let height = 0;
  // Until a display header appears, lines count for the default display.
  let inDefault = true;
  for (const line of String(text || "").split(/\r?\n/)) {
    const header = /^\s*Display: mDisplayId=(\d+)/.exec(line);
    if (header) {
      inDefault = header[1] === "0";
      continue;
    }
    if (!inDefault || line.includes("TaskSnapshot")) continue;
    if (rotation === undefined) {
      const m = /(?:^|[\s,{])mRotation=([0-3])\b/.exec(line);
      if (m) rotation = toRotation(m[1]);
    }
    if (width === 0) {
      const cur = /\bcur=(\d+)x(\d+)\b/.exec(line);
      if (cur) {
        width = Number(cur[1]);
        height = Number(cur[2]);
      }
    }
  }
  return { rotation, width, height };
}

/**
 * Splits a probe script's output at its `__APM_<name>__` lines. `complete` says the
 * end marker was reached. A script cut short (a command hung until the timeout) still
 * yields every section that a later marker closed; the one it stopped in is dropped,
 * because it may be only half there.
 * @param {string} text
 * @returns {{ sections: Record<string, string>, complete: boolean }}
 */
function splitProbeSections(text) {
  /** @type {Record<string, string>} */
  const sections = {};
  let name = "";
  /** @type {string[]} */
  let body = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const mark = raw.startsWith(PROBE_MARK) ? /^__APM_([a-z]+)__\s*$/.exec(raw) : null;
    if (!mark) {
      if (name) body.push(raw);
      continue;
    }
    if (name) sections[name] = body.join("\n");
    if (mark[1] === "end") return { sections, complete: true };
    name = mark[1];
    body = [];
  }
  return { sections, complete: false };
}

/**
 * Maps a display power state (`state ON`) to the panel's screen states.
 * @param {string} state
 * @returns {LocalScreenState | undefined}
 */
function screenStateOfDisplay(state) {
  switch (state) {
    case "ON":
    case "VR":
    case "ON_SUSPEND":
      return "on";
    case "OFF":
      return "off";
    case "DOZE":
    case "DOZE_SUSPEND":
      return "doze";
    default:
      return undefined;
  }
}

/**
 * @param {number} value
 * @returns {number}
 */
function evenRound(value) {
  return Math.round(value / 2) * 2;
}

/**
 * The even stream size for a display, keyed on its SHORT side, so a device keeps the
 * same pixel density in portrait and landscape and across a fold. (Keyed on width, a
 * landscape phone would shrink to about 540x244.) `targetShortEdge` is the configured
 * stream width. The long side follows the display's aspect ratio but stays within
 * 2.5 times the short side and 1600 pixels; past that both sides shrink together.
 * The display is never enlarged, and neither side goes below 240. This is the server's
 * `computeMirrorSizeForDisplay`, so both capture paths give the same picture.
 * @param {number} deviceWidth
 * @param {number} deviceHeight
 * @param {number} targetShortEdge
 * @returns {{ width: number, height: number }}
 */
function mirrorSize(deviceWidth, deviceHeight, targetShortEdge) {
  const dw = Number.isFinite(deviceWidth) && deviceWidth > 0 ? deviceWidth : 1080;
  const dh = Number.isFinite(deviceHeight) && deviceHeight > 0 ? deviceHeight : 1920;
  const target = Number.isFinite(targetShortEdge) && targetShortEdge > 0 ? targetShortEdge : 540;
  const shortDevice = Math.min(dw, dh);
  const longDevice = Math.max(dw, dh);
  const maxLong = Math.max(MIRROR_MIN_EDGE, Math.min(target * MIRROR_MAX_ASPECT, MIRROR_MAX_LONG_EDGE));
  let scale = Math.min(1, target / shortDevice);
  if (longDevice * scale > maxLong) scale = maxLong / longDevice;
  const shortEdge = Math.max(MIRROR_MIN_EDGE, evenRound(shortDevice * scale));
  // Rounding must never push the long side back over its cap.
  const longEdge = Math.max(
    MIRROR_MIN_EDGE,
    Math.min(Math.floor(maxLong / 2) * 2, evenRound(longDevice * scale)),
  );
  return dw <= dh ? { width: shortEdge, height: longEdge } : { width: longEdge, height: shortEdge };
}

/**
 * Rounds a `screenrecord --size` down to multiples of 16: hardware encoders refuse
 * or stall on other sizes.
 * @param {number} width
 * @param {number} height
 * @returns {{ width: number, height: number }}
 */
function alignScreenrecordSize(width, height) {
  /** @param {number} value */
  const align = (value) => {
    const v = Number.isFinite(value) && value > 0 ? Math.floor(value) : 16;
    return Math.max(16, Math.floor(v / 16) * 16);
  };
  return { width: align(width), height: align(height) };
}

/**
 * `screenrecord` fits the display into the video size, keeping the display's aspect
 * ratio and centring it. Returns the even rectangle the screen occupies inside a
 * `videoWidth` x `videoHeight` picture, or null when there are no bars worth cropping.
 * @param {number} videoWidth
 * @param {number} videoHeight
 * @param {number} displayWidth
 * @param {number} displayHeight
 * @returns {{ width: number, height: number, x: number, y: number } | null}
 */
function screenrecordContentRect(videoWidth, videoHeight, displayWidth, displayHeight) {
  if (![videoWidth, videoHeight, displayWidth, displayHeight].every((v) => Number.isFinite(v) && v > 0)) {
    return null;
  }
  const aspect = displayHeight / displayWidth;
  let outWidth = videoWidth;
  let outHeight = Math.floor(videoWidth * aspect);
  if (videoHeight <= outHeight) {
    outHeight = videoHeight;
    outWidth = Math.floor(videoHeight / aspect);
  }
  outWidth = Math.max(2, Math.floor(outWidth / 2) * 2);
  outHeight = Math.max(2, Math.floor(outHeight / 2) * 2);
  if (outWidth >= videoWidth - 1 && outHeight >= videoHeight - 1) return null;
  return {
    width: outWidth,
    height: outHeight,
    x: Math.floor((videoWidth - outWidth) / 4) * 2,
    y: Math.floor((videoHeight - outHeight) / 4) * 2,
  };
}

/**
 * `adb` arguments that write an H.264 Annex-B recording of the screen to stdout.
 * @param {string} serial
 * @param {{ displayId?: string, width?: number, height?: number, timeLimit: number }} opts
 * @returns {string[]}
 */
function buildScreenrecordArgs(serial, opts) {
  const args = ["-s", serial, "exec-out", "screenrecord", "--output-format=h264"];
  if (opts.displayId && /^\d{1,24}$/.test(opts.displayId)) args.push("--display-id", opts.displayId);
  if (opts.width && opts.height) args.push("--size", `${opts.width}x${opts.height}`);
  args.push("--bit-rate", String(SCREENRECORD_BIT_RATE), "--time-limit", String(opts.timeLimit), "-");
  return args;
}

/**
 * ffmpeg arguments that decode H.264 on stdin and write one multipart JPEG per
 * picture to stdout, with nothing held back: one thread on each side (frame threads
 * delay output by several pictures), no stream probing to speak of, and a flush
 * after every packet. There is deliberately no `-fflags nobuffer`, which drops the
 * probed parameter sets of a raw H.264 stream, and no `fps` filter, which waits for a
 * second picture that a still screen never sends.
 * @param {{ width: number, quality: number, crop?: { width: number, height: number, x: number, y: number } | null }} opts
 * @returns {string[]}
 */
function buildH264ToMjpegArgs(opts) {
  const width = Math.max(2, evenRound(Number.isFinite(opts.width) && opts.width > 0 ? opts.width : 540));
  const quality = Math.round(clampNumber(Number.isFinite(opts.quality) ? opts.quality : MJPEG_QUALITY, 2, 31));
  const crop = opts.crop;
  const cropFilter = crop ? `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},` : "";
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-flags",
    "low_delay",
    "-threads",
    "1",
    "-probesize",
    "4096",
    "-analyzeduration",
    "0",
    "-f",
    "h264",
    "-i",
    "pipe:0",
    "-an",
    "-vf",
    `${cropFilter}scale=${width}:-2:flags=fast_bilinear`,
    "-c:v",
    "mjpeg",
    "-threads",
    "1",
    "-q:v",
    String(quality),
    "-flush_packets",
    "1",
    "-f",
    "mpjpeg",
    "pipe:1",
  ];
}

/**
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {Uint8Array}
 */
function joinBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Offset of the first three-byte Annex-B start code (`00 00 01`) at or after `from`,
 * or -1. The NAL header is the byte at the returned offset plus 3.
 * @param {Uint8Array} bytes
 * @param {number} from
 * @returns {number}
 */
function findStartCode(bytes, from) {
  let i = bytes.indexOf(1, Math.max(0, from) + 2);
  while (i >= 0) {
    if (bytes[i - 1] === 0 && bytes[i - 2] === 0) return i - 2;
    i = bytes.indexOf(1, i + 1);
  }
  return -1;
}

/**
 * Looks at the first bytes of a stream: "video" when they are an Annex-B start code
 * (two or more zero bytes, then 0x01), "text" when they cannot be one, and
 * "undecided" while only zero bytes (or nothing) have arrived.
 * @param {Uint8Array} head
 * @returns {"video" | "text" | "undecided"}
 */
function sniffAnnexB(head) {
  let zeros = 0;
  while (zeros < head.length && head[zeros] === 0) zeros += 1;
  if (zeros === head.length) return "undecided";
  return head[zeros] === 1 && zeros >= 2 ? "video" : "text";
}

/**
 * Judges the bytes that follow an injected access unit delimiter. "start": they open
 * a new picture, which means a start code, and if a slice follows it, the first slice
 * of its picture. "split": the delimiter landed inside a NAL unit or between two
 * slices of one picture, and the decoder's pictures are damaged until the next key
 * frame. "undecided": too few bytes to tell.
 * @param {Uint8Array} data
 * @returns {"start" | "split" | "undecided"}
 */
function sniffPictureStart(data) {
  let zeros = 0;
  while (zeros < data.length && data[zeros] === 0) zeros += 1;
  if (zeros === data.length) return "undecided";
  if (data[zeros] !== 1 || zeros < 2) return "split";
  const header = zeros + 1;
  if (header >= data.length) return "undecided";
  const type = data[header] & 0x1f;
  if (type !== 1 && type !== 5) return "start";
  if (header + 1 >= data.length) return "undecided";
  // `first_mb_in_slice` is Exp-Golomb coded, and its zero is a single 1 bit.
  return (data[header + 1] & 0x80) !== 0 ? "start" : "split";
}

/**
 * Offset of the first four-byte start code followed by a NAL header that can open a
 * recording or follow a text preamble (a slice, SEI, parameter set or delimiter), at
 * or after `from`, or -1.
 * @param {Uint8Array} bytes
 * @param {number} from
 * @returns {number}
 */
function findVideoStart(bytes, from) {
  let pos = Math.max(0, from);
  for (;;) {
    const at = findStartCode(bytes, pos);
    if (at < 0 || at + 3 >= bytes.length) return -1;
    if (at > 0 && bytes[at - 1] === 0) {
      const header = bytes[at + 3];
      const type = header & 0x1f;
      if ((header & 0x80) === 0 && (type === 1 || (type >= 5 && type <= 9))) return at - 1;
    }
    pos = at + 1;
  }
}

/**
 * Forwards `screenrecord`'s H.264 Annex-B output to a decoder.
 *
 * - It reads the head first. `adb exec-out` merges the device's stderr into stdout,
 *   so a recording that fails sends text where video was expected. Text is kept for
 *   `classifyScreenrecordOutput` and never reaches the decoder; a text preamble
 *   followed by a real stream is skipped.
 * - It flushes after silence. A decoder shows a picture only when the next one
 *   starts, so the last picture before the screen stops changing would wait for the
 *   next change. Once the device has been quiet for `flushIdleMs` with a picture
 *   outstanding, an access unit delimiter is written, which starts "the next one".
 * - It notices a bad flush. Bytes that do not open a new picture after a delimiter
 *   mean it landed inside one; nothing more is forwarded and `onSplit` is called.
 */
class H264Relay {
  /**
   * @param {{
   *   write: (bytes: Uint8Array) => void,
   *   flushIdleMs: number,
   *   now: () => number,
   *   schedule: (ms: number, fn: () => void) => (() => void),
   *   onVideo?: (bytes: number, pictures: number) => void,
   *   onText?: () => void,
   *   onSplit?: () => void,
   * }} opts
   */
  constructor(opts) {
    this.opts = opts;
    /** Silence before a delimiter is written, in milliseconds; 0 never writes one. */
    this.flushIdleMs =
      typeof opts.flushIdleMs === "number" && Number.isFinite(opts.flushIdleMs) && opts.flushIdleMs > 0
        ? Math.round(opts.flushIdleMs)
        : 0;
    /** @type {"undecided" | "video" | "text"} */
    this.mode = "undecided";
    /** @type {Uint8Array | null} */
    this.pendingHead = null;
    /** @type {Uint8Array} */
    this.textBytes = new Uint8Array(0);
    /** Video bytes forwarded, delimiters excluded. */
    this.videoBytes = 0;
    /** Slice NAL units seen. */
    this.pictures = 0;
    /** Delimiters written. */
    this.flushes = 0;
    /** The last bytes forwarded (up to 3), so a start code cut by a chunk edge is found. @type {Uint8Array} */
    this.carry = new Uint8Array(0);
    this.sliceSinceFlush = false;
    this.flushedThisSilence = false;
    this.expectStart = false;
    /** @type {Uint8Array | null} */
    this.held = null;
    this.lastDataAt = 0;
    /** @type {(() => void) | null} */
    this.cancelTimer = null;
    this.closed = false;
    this.split = false;
  }

  /** Everything that was not video: the error text, or the preamble before the stream. */
  get text() {
    let bytes = this.textBytes;
    if (this.pendingHead && this.mode !== "video") bytes = joinBytes(bytes, this.pendingHead);
    return bytes.length === 0 ? "" : bytesToUtf8(bytes).replace(/\u0000+/g, "");
  }

  /**
   * @param {Uint8Array} chunk
   */
  push(chunk) {
    if (this.closed || this.split || !chunk || chunk.length === 0) return;
    if (this.mode === "video") {
      this.pushVideo(chunk);
      return;
    }
    if (this.mode === "text") {
      this.pushText(chunk);
      return;
    }
    const head = this.pendingHead ? joinBytes(this.pendingHead, chunk) : chunk;
    const verdict = sniffAnnexB(head);
    if (verdict === "undecided" && head.length < H264_SNIFF_BYTES) {
      this.pendingHead = head === chunk ? chunk.slice() : head;
      return;
    }
    this.pendingHead = null;
    if (verdict === "video") {
      this.mode = "video";
      this.pushVideo(head);
      return;
    }
    this.mode = "text";
    this.notify(this.opts.onText);
    this.pushText(head);
  }

  /** Stops the timer; nothing is forwarded afterwards. */
  close() {
    this.closed = true;
    this.held = null;
    this.clearTimer();
  }

  /**
   * @param {(() => void) | undefined} fn
   */
  notify(fn) {
    if (!fn) return;
    try {
      fn();
    } catch {
      // a listener's error must not stop the relay
    }
  }

  /**
   * @param {Uint8Array} chunk
   */
  pushText(chunk) {
    const previous = this.textBytes.length;
    let buf = previous > 0 ? joinBytes(this.textBytes, chunk) : chunk;
    // The real stream may still begin after a text preamble (a linker warning, say).
    const start = findVideoStart(buf, previous - 4);
    if (start >= 0) {
      this.textBytes = buf.slice(0, start);
      this.mode = "video";
      this.pushVideo(buf.subarray(start));
      return;
    }
    if (buf.length > H264_TEXT_MAX_BYTES) buf = buf.subarray(buf.length - H264_TEXT_MAX_BYTES);
    this.textBytes = buf.slice();
  }

  /**
   * @param {Uint8Array} input
   */
  pushVideo(input) {
    let chunk = input;
    if (this.expectStart) {
      const data = this.held ? joinBytes(this.held, chunk) : chunk;
      const verdict = sniffPictureStart(data);
      if (verdict === "undecided" && data.length < H264_HELD_MAX_BYTES) {
        this.held = data === chunk ? chunk.slice() : data;
        return;
      }
      this.held = null;
      this.expectStart = false;
      if (verdict === "split") {
        this.split = true;
        this.clearTimer();
        this.notify(this.opts.onSplit);
        return;
      }
      chunk = data;
    }
    this.flushedThisSilence = false;
    const pictures = this.scanPictures(chunk);
    this.videoBytes += chunk.length;
    if (this.opts.onVideo) {
      try {
        this.opts.onVideo(chunk.length, pictures);
      } catch {
        // a listener's error must not stop the relay
      }
    }
    this.opts.write(chunk);
    this.armTimer();
  }

  /**
   * Counts the slice NAL units (types 1 and 5) whose header byte lies in `chunk`.
   * @param {Uint8Array} chunk
   * @returns {number}
   */
  scanPictures(chunk) {
    let found = 0;
    const carry = this.carry;
    if (carry.length > 0) {
      // Start codes that straddle the previous chunk and this one.
      const joint = joinBytes(carry, chunk.subarray(0, 3));
      let pos = 0;
      for (;;) {
        const at = findStartCode(joint, pos);
        if (at < 0 || at >= carry.length || at + 3 >= joint.length) break;
        const type = joint[at + 3] & 0x1f;
        if (type === 1 || type === 5) found += 1;
        pos = at + 1;
      }
    }
    let pos = 0;
    for (;;) {
      const at = findStartCode(chunk, pos);
      if (at < 0 || at + 3 >= chunk.length) break;
      const type = chunk[at + 3] & 0x1f;
      if (type === 1 || type === 5) found += 1;
      pos = at + 3;
    }
    if (chunk.length >= 3) {
      this.carry = chunk.slice(chunk.length - 3);
    } else {
      const merged = joinBytes(carry, chunk);
      this.carry = merged.slice(Math.max(0, merged.length - 3));
    }
    if (found > 0) {
      this.pictures += found;
      this.sliceSinceFlush = true;
    }
    return found;
  }

  armTimer() {
    if (this.flushIdleMs <= 0 || this.closed || this.split) return;
    // Nothing waits in the decoder unless a picture arrived since the last delimiter.
    if (!this.sliceSinceFlush) return;
    this.lastDataAt = this.opts.now();
    if (!this.cancelTimer) this.startTimer(this.flushIdleMs);
  }

  /**
   * @param {number} ms
   */
  startTimer(ms) {
    this.cancelTimer = this.opts.schedule(ms, () => {
      this.cancelTimer = null;
      this.onIdle();
    });
  }

  clearTimer() {
    const cancel = this.cancelTimer;
    this.cancelTimer = null;
    if (cancel) cancel();
  }

  onIdle() {
    if (this.closed || this.split || this.mode !== "video") return;
    if (!this.sliceSinceFlush || this.flushedThisSilence) return;
    // One timer serves every chunk: when more data came since it was set, wait out the rest.
    const quiet = this.opts.now() - this.lastDataAt;
    if (quiet < this.flushIdleMs - 1) {
      this.startTimer(this.flushIdleMs - quiet);
      return;
    }
    this.sliceSinceFlush = false;
    this.flushedThisSilence = true;
    this.expectStart = true;
    this.carry = new Uint8Array(0);
    this.flushes += 1;
    this.opts.write(new Uint8Array(H264_AUD));
  }
}

const SCREENRECORD_SECURE_PATTERNS = [
  /FLAG_SECURE/i,
  /secure\s+(?:display|surface|screen|layer|content)/i,
  /(?:display|surface|screen|content)\s+(?:is\s+)?secure/i,
  /isSecure/i,
  /not\s+allowed\s+to\s+capture\s+secure/i,
];

/**
 * `screenrecord` messages that mean the display it was told to record is not there
 * (any more): a panel that is powered down has no layer stack, and a stale or foreign
 * id is refused outright.
 */
const SCREENRECORD_DISPLAY_LOST_PATTERNS = [
  /\bUNASSIGNED_LAYER_STACK\b/i,
  /\bINVALID_LAYER_STACK\b/i,
  /invalid\s+physical\s+display\s+id/i,
  /\bERROR:\s*no\s+display\b/i,
  /unable\s+to\s+get\s+display\s+(?:state|config|characteristics|info)/i,
];

const SCREENRECORD_UNKNOWN_OPTION_RE = /(?:unknown|unrecognized|unrecognised|illegal|invalid)\s+option\b[^\r\n]*/i;
const SCREENRECORD_TIME_LIMIT_RE = /time\s+limit\s+-?\d+\s*s?\s+outside\s+acceptable\s+range/i;

/**
 * Sorts the text `screenrecord` printed instead of (or before) video. The verdicts
 * match the server's `classifyScreenrecordOutput`, so both capture paths retry alike.
 * - `secure`: the content is protected (FLAG_SECURE); no option change helps.
 * - `displayLost`: the named display is gone or powered down, as after a fold.
 * - `displayIdRejected`: this build has no `--display-id` (before Android 10): it
 *   names that option, or rejects an option without naming another one.
 * - `timeLimitRejected`: `--time-limit 0` is outside the range this build accepts.
 * - `unsupported`: there is no `screenrecord`, or it cannot write raw H.264.
 * @param {string} text
 * @returns {ScreenrecordVerdict}
 */
function classifyScreenrecordOutput(text) {
  const value = typeof text === "string" ? text : "";
  const found = SCREENRECORD_UNKNOWN_OPTION_RE.exec(value);
  const option = found ? found[0] : "";
  const namesOtherOption = /\b(?:size|bit-rate|time-limit|output-format|rotate|verbose)\b/i.test(option);
  return {
    secure: SCREENRECORD_SECURE_PATTERNS.some((re) => re.test(value)),
    displayLost: SCREENRECORD_DISPLAY_LOST_PATTERNS.some((re) => re.test(value)),
    displayIdRejected: option !== "" && (/display-id/i.test(option) || !namesOtherOption),
    timeLimitRejected: SCREENRECORD_TIME_LIMIT_RE.test(value),
    unsupported:
      (option !== "" && /output-format/i.test(option)) ||
      /screenrecord[^\r\n]*(?:not found|inaccessible|No such file|Permission denied)/i.test(value),
  };
}

/**
 * Whether `screenrecord --help` says `--time-limit 0` removes the three-minute limit.
 * The sentence wraps across lines, so whitespace is normalised first. Undefined when
 * the text is no `screenrecord` usage message at all.
 * @param {string} text
 * @returns {boolean | undefined}
 */
function parseScreenrecordHelp(text) {
  if (typeof text !== "string" || text.length === 0) return undefined;
  const normalized = text.replace(/\s+/g, " ");
  if (!/--time-limit\b/i.test(normalized)) return undefined;
  return /set\s+to\s+0\s+to\s+remove\s+the\s+time\s+limit/i.test(normalized);
}

/**
 * @param {Uint8Array} b
 * @param {number} at
 * @returns {number}
 */
function readU32LE(b, at) {
  return (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
}

/**
 * @param {Uint8Array} buf
 * @param {number} off
 * @param {boolean} exactOnly
 * @returns {{ width: number, height: number, format: number, pixels: Uint8Array } | null}
 */
function parseRawScreencapAt(buf, off, exactOnly) {
  const available = buf.length - off;
  if (available < 12) return null;
  const width = readU32LE(buf, off);
  const height = readU32LE(buf, off + 4);
  const format = readU32LE(buf, off + 8);
  if (width <= 0 || height <= 0 || width > RAW_MAX_DIMENSION || height > RAW_MAX_DIMENSION) return null;
  // 1 is RGBA_8888 and 2 is RGBX_8888: both are four bytes a pixel in RGBA order.
  if (format !== 1 && format !== 2) return null;
  const pixelBytes = width * height * 4;
  if (available < pixelBytes + 12) return null;
  const extra = available - pixelBytes;
  let headerSize = 12;
  if (extra === 16) headerSize = 16;
  else if (extra !== 12) {
    if (exactOnly) return null;
    headerSize = extra >= 16 ? 16 : 12;
  }
  return { width, height, format, pixels: buf.subarray(off + headerSize, off + headerSize + pixelBytes) };
}

/**
 * Parses raw `screencap` output: a 12-byte (width, height, format) or 16-byte (plus
 * colour space) little-endian header, then the pixels. `adb exec-out` merges the
 * device's stderr into stdout, so text such as the "Multiple displays were found"
 * warning can come first: offset 0 is tried, then every offset just after a line
 * feed in the first kilobyte, and an exact-length match wins over a padded one.
 * Only RGBA_8888 and RGBX_8888 are accepted; `pixels` is a view of `input`.
 * @param {Uint8Array} input
 * @returns {{ width: number, height: number, format: number, pixels: Uint8Array } | null}
 */
function parseRawScreencap(input) {
  if (!input || input.length < 12) return null;
  const offsets = [0];
  const limit = Math.min(input.length, RAW_HEADER_SEARCH_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (input[i] === 0x0a) offsets.push(i + 1);
  }
  for (const off of offsets) {
    const parsed = parseRawScreencapAt(input, off, true);
    if (parsed) return parsed;
  }
  for (const off of offsets) {
    const parsed = parseRawScreencapAt(input, off, false);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Makes RGBA pixels opaque in place. A screen has no transparency, but RGBX leaves
 * the fourth byte undefined, and a zero there would draw nothing. A spread of
 * samples is read first, so a frame that is already opaque costs almost nothing.
 * @param {Uint8Array} pixels
 */
function forceOpaque(pixels) {
  const count = pixels.length >> 2;
  if (count === 0) return;
  const step = Math.max(1, Math.floor(count / 256));
  let opaque = true;
  for (let p = 0; p < count; p += step) {
    if (pixels[p * 4 + 3] !== 255) {
      opaque = false;
      break;
    }
  }
  if (opaque && pixels[pixels.length - 1] === 255) return;
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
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
 * A text that changes exactly when a device or AVD list changes in a way worth a
 * redraw. `metadataAt` is left out: it is new on every refresh.
 * @param {DeviceRecord[]} devices
 * @param {AvdRecord[]} avds
 * @returns {string}
 */
function listsKeyOf(devices, avds) {
  try {
    return JSON.stringify([devices, avds], (key, value) => (key === "metadataAt" ? undefined : value));
  } catch {
    return `${devices.length}:${avds.length}:${Math.random()}`;
  }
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

  /**
   * Translates `key`, or returns the English `fallback` when the catalog lacks it.
   * @param {string} key
   * @param {string} fallback
   * @returns {string}
   */
  function trOr(key, fallback) {
    try {
      if (I18n && typeof I18n.T === "function" && (typeof I18n.Has !== "function" || I18n.Has(key))) {
        const value = I18n.T(key);
        if (typeof value === "string" && value && value !== key) return value;
      }
    } catch {
      // fall back to English
    }
    return fallback;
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
  /** What the last refresh listed, to tell a real change from a repeat. */
  let listsKey = "";
  /** AVD names from the last `emulator -list-avds` that answered, and when. @type {string[] | null} */
  let avdNames = null;
  let avdNamesAt = 0;
  /** The `emulator -list-avds` run in flight. @type {Promise<string[] | null> | null} */
  let avdNamesRun = null;
  /** When each serial's `screenrecord` proved unable to write H.264. @type {Map<string, number>} */
  const recordUnsupportedAt = new Map();
  /** Physical display behind each serial's default display, for `screencap -d`. @type {Map<string, string>} */
  const displayIdBySerial = new Map();
  /** Serials whose `cmd display get-displays` answers. @type {Map<string, boolean>} */
  const getDisplaysBySerial = new Map();
  /** Whether each serial's `screenrecord` takes `--time-limit 0`. @type {Map<string, boolean>} */
  const unlimitedRecordBySerial = new Map();
  /** Running local streams. @type {Set<LocalStream>} */
  const activeStreams = new Set();
  /** Every child process this module started and has not seen exit. @type {Set<ProcessHandle>} */
  const liveProcesses = new Set();
  /** One persistent `adb shell` per serial. @type {Map<string, ShellSession>} */
  const shellSessions = new Map();
  /** When each serial's persistent shell last failed. @type {Map<string, number>} */
  const shellFailedAt = new Map();
  /** One display watcher per serial with a local stream. @type {Map<string, DisplayWatch>} */
  const displayWatches = new Map();
  /** Sessions the panel says have a device attached. @type {string[]} */
  let activeSessionIds = [];
  /** Display readings in flight, one per serial. @type {Map<string, Promise<LocalDeviceMetadata | null>>} */
  const reprobes = new Map();

  /**
   * @typedef {{
   *   id: number,
   *   script: string,
   *   timeoutMs: number,
   *   resolve: (out: { code: number, stdout: string }) => void,
   *   reject: (err: unknown) => void,
   *   written: boolean,
   *   lines: string[],
   *   timer: TaskHandle | null,
   * }} ShellJob
   * @typedef {{
   *   serial: string,
   *   handle: ProcessHandle,
   *   ready: boolean,
   *   dead: boolean,
   *   current: ShellJob | null,
   *   queue: ShellJob[],
   *   nextId: number,
   *   partial: string,
   *   usedAt: number,
   *   idle: (() => void) | null,
   * }} ShellSession
   * @typedef {{
   *   serial: string,
   *   stopped: boolean,
   *   restart: (reason: string) => void,
   *   stop: () => void,
   * }} LocalStream
   * @typedef {{
   *   serial: string,
   *   handle: TaskHandle | null,
   *   users: number,
   *   stopped: boolean,
   * }} DisplayWatch
   * @typedef {{
   *   running: boolean,
   *   registered: boolean,
   *   bridgeId: string,
   *   token: string,
   *   lastToken: string,
   *   error: string,
   *   generation: number,
   *   pollHandle: TaskHandle | null,
   *   heartbeatHandle: TaskHandle | null,
   *   retryAt: number,
   *   beatNow: (() => void) | null,
   * }} BridgeState
   */
  /**
   * The bridge worker. `token` is the registration in use; `lastToken` the one last
   * handed out, presented when registering again.
   * @type {BridgeState}
   */
  const bridge = {
    running: false,
    registered: false,
    bridgeId: "",
    token: "",
    lastToken: "",
    error: "",
    generation: 0,
    pollHandle: null,
    heartbeatHandle: null,
    retryAt: 0,
    beatNow: null,
  };
  /** Tail of each bridge command queue (one per device, one for host commands). @type {Map<string, Promise<void>>} */
  const bridgeQueues = new Map();
  /** Bridge commands running or waiting in a queue. */
  let bridgeRunning = 0;
  /** Polls waiting for a command to finish before they take another. @type {Array<() => void>} */
  const bridgeSlotWaiters = [];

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

  // ---------------------------------------------------------------------------
  // Child processes
  // ---------------------------------------------------------------------------

  /**
   * Whether this host can start a child process that can be written to and killed.
   * @returns {boolean}
   */
  function canSpawn() {
    return !disposed && !!Process && typeof Process.Spawn === "function";
  }

  /**
   * Starts a supervised child process. Null when this host cannot: `Process.Spawn`
   * is missing or threw, or the handle lacks what supervising it takes.
   * @param {ProcessSpec} spec
   * @returns {ProcessHandle | null}
   */
  function spawnProcess(spec) {
    if (!canSpawn()) return null;
    /** @type {ProcessHandle | null} */
    let handle = null;
    try {
      handle = Process.Spawn(spec) || null;
    } catch {
      return null;
    }
    if (!handle) return null;
    if (typeof handle.Kill !== "function" || !handle.Exited || typeof handle.Exited.Connect !== "function") {
      try {
        if (typeof handle.Kill === "function") handle.Kill();
      } catch {
        // nothing more can be done with it
      }
      return null;
    }
    const started = handle;
    liveProcesses.add(started);
    try {
      started.Exited.Connect(() => {
        liveProcesses.delete(started);
      });
    } catch {
      // without the signal the handle is forgotten when it is killed
    }
    return started;
  }

  /**
   * @param {ProcessHandle | null} handle
   */
  function killProcess(handle) {
    if (!handle) return;
    liveProcesses.delete(handle);
    try {
      handle.Kill();
    } catch {
      // already exited
    }
  }

  /**
   * Whether a spawned process reports its output as raw bytes.
   * @param {ProcessHandle | null} handle
   * @returns {handle is ProcessHandle}
   */
  function hasByteOutput(handle) {
    return !!handle && !!handle.OutputBytes && typeof handle.OutputBytes.Connect === "function";
  }

  /**
   * Runs `fn` once after `ms` milliseconds. The returned function cancels it.
   * @param {number} ms
   * @param {() => void} fn
   * @returns {() => void}
   */
  function later(ms, fn) {
    let done = false;
    /** @type {TaskHandle | null} */
    let handle = null;
    const run = () => {
      handle = null;
      if (done) return;
      done = true;
      fn();
    };
    try {
      handle = task.delay(Math.max(0, ms) / 1000, run);
    } catch {
      handle = null;
    }
    return () => {
      if (done) return;
      done = true;
      const pending = handle;
      handle = null;
      if (!pending) return;
      try {
        task.cancel(pending);
      } catch {
        // already fired
      }
    };
  }

  /**
   * Appends process output to a short text tail kept for error messages.
   * @param {string} tail
   * @param {Uint8Array} chunk
   * @returns {string}
   */
  function appendTail(tail, chunk) {
    const next = tail + bytesToUtf8(chunk.length > 4096 ? chunk.subarray(chunk.length - 4096) : chunk);
    return next.length > 4096 ? next.slice(next.length - 4096) : next;
  }

  /**
   * Runs a process to its end and returns its raw stdout, like `Process.RunAsync`
   * with `encoding: "bytes"`, but as a child that `kill` really ends. `Exited` may
   * fire before the last output arrived: when `complete` says the output is not
   * whole yet, a short wait gives the rest time to come in. Without `Process.Spawn`
   * this is `RunAsync`, and `kill` then only abandons the run.
   * @param {ProcessSpec} spec
   * @param {number} maxBytes More stdout than this ends the process.
   * @param {(bytes: Uint8Array) => boolean} [complete]
   * @returns {{ promise: Promise<CollectedOutput>, kill: () => void }}
   */
  function runBytes(spec, maxBytes, complete) {
    let settled = false;
    /** @type {(out: CollectedOutput) => void} */
    let settle = () => {};
    /** @type {Promise<CollectedOutput>} */
    const promise = new Promise((resolve) => {
      settle = (out) => {
        if (settled) return;
        settled = true;
        resolve(out);
      };
    });
    /**
     * @param {Partial<CollectedOutput>} fields
     * @returns {CollectedOutput}
     */
    const output = (fields) => ({
      ok: false,
      code: -1,
      stdout: new Uint8Array(0),
      stderr: "",
      timedOut: false,
      killed: false,
      error: "",
      ...fields,
    });
    const byteSpec = { ...spec, encoding: /** @type {"bytes"} */ ("bytes") };
    const handle = spawnProcess(byteSpec);
    if (hasByteOutput(handle)) {
      /** @type {Uint8Array[]} */
      const chunks = [];
      let total = 0;
      let stderr = "";
      let overflow = false;
      /** @type {ProcessExit | null} */
      let exit = null;
      /** @type {(() => void) | null} */
      let cancelDrain = null;
      const finish = () => {
        if (settled) return;
        if (cancelDrain) cancelDrain();
        cancelDrain = null;
        const code = exit && typeof exit.code === "number" ? exit.code : -1;
        const failed = !exit || exit.timedOut === true || exit.killed === true || !!exit.error;
        settle(
          output({
            ok: !overflow && !failed && code === 0,
            code,
            stdout: concatChunks(chunks),
            stderr,
            timedOut: !!(exit && exit.timedOut),
            killed: !!(exit && exit.killed),
            error: overflow ? "output too large" : exit && exit.error ? String(exit.error) : "",
          }),
        );
      };
      try {
        handle.OutputBytes.Connect((stream, chunk) => {
          if (settled || !chunk || chunk.length === 0) return;
          if (stream === "stderr") {
            stderr = appendTail(stderr, chunk);
            return;
          }
          total += chunk.length;
          if (total > maxBytes) {
            overflow = true;
            killProcess(handle);
            return;
          }
          chunks.push(chunk);
          // Output that trails the exit: done as soon as it is whole.
          if (exit && complete && complete(concatChunks(chunks))) finish();
        });
        handle.Exited.Connect((info) => {
          if (settled || exit) return;
          exit = info || { timedOut: false, killed: false };
          const clean = !overflow && !exit.timedOut && !exit.killed && !exit.error;
          if (clean && complete && !complete(concatChunks(chunks))) {
            cancelDrain = later(EXIT_DRAIN_MS, finish);
            return;
          }
          finish();
        });
      } catch (err) {
        killProcess(handle);
        settle(output({ error: errorMessage(err) }));
      }
      return {
        promise,
        kill: () => {
          if (settled) return;
          if (cancelDrain) cancelDrain();
          cancelDrain = null;
          killProcess(handle);
          settle(output({ killed: true }));
        },
      };
    }
    killProcess(handle);
    /** @type {Promise<ProcessOutput>} */
    let run;
    try {
      run = Process.RunAsync(byteSpec);
    } catch (err) {
      run = Promise.reject(err);
    }
    run.then(
      (out) => {
        let stderr = out && typeof out.stderr === "string" ? out.stderr : "";
        if (!stderr && out && out.stderrBytes && out.stderrBytes.length > 0) {
          stderr = appendTail("", out.stderrBytes);
        }
        settle(
          output({
            ok: !!(out && out.ok && !out.timedOut),
            code: out && typeof out.code === "number" ? out.code : -1,
            stdout: (out && out.stdoutBytes) || new Uint8Array(0),
            stderr,
            timedOut: !!(out && out.timedOut),
            error: out && out.error ? String(out.error) : "",
          }),
        );
      },
      (err) => settle(output({ error: errorMessage(err) })),
    );
    return { promise, kill: () => settle(output({ killed: true })) };
  }

  // ---------------------------------------------------------------------------
  // Persistent device shell
  // ---------------------------------------------------------------------------

  /**
   * Fails every command of a shell session and forgets the session. A command that
   * was already written may have run, and says so; one that was still waiting never
   * reached the device, and its caller runs it another way.
   * @param {ShellSession} session
   * @param {string} reason
   */
  function failShell(session, reason) {
    if (session.dead) return;
    session.dead = true;
    if (shellSessions.get(session.serial) === session) shellSessions.delete(session.serial);
    shellFailedAt.set(session.serial, System.Now());
    const jobs = session.current ? [session.current, ...session.queue] : session.queue.slice();
    session.current = null;
    session.queue = [];
    if (session.idle) session.idle();
    session.idle = null;
    killProcess(session.handle);
    for (const job of jobs) {
      if (job.timer) {
        try {
          task.cancel(job.timer);
        } catch {
          // already fired
        }
        job.timer = null;
      }
      job.reject(
        job.written && job.id > 0
          ? makeRpcError(`${tr("error.adbShellFailed")} (${reason})`, "COMMAND_FAILED", 0, true, undefined)
          : makeRpcError(reason, SHELL_NOT_SENT, 0, false, undefined),
      );
    }
  }

  /**
   * Ends a serial's persistent shell, if it has one.
   * @param {string} serial
   */
  function closeShell(serial) {
    const session = shellSessions.get(serial);
    if (!session) return;
    failShell(session, "closed");
    // Closing on purpose is no failure: the next command may open a new shell at once.
    shellFailedAt.delete(serial);
  }

  /**
   * Writes the next waiting command of a shell session, if none is running.
   * @param {ShellSession} session
   */
  function pumpShell(session) {
    if (session.dead || session.current) return;
    const job = session.queue.shift();
    if (!job) return;
    session.current = job;
    job.written = true;
    // The quotes keep the marker out of the command text itself, in case it is echoed.
    const line = `${job.script}\necho "${SHELL_MARK}"_${job.id}_$?\n`;
    let ok = false;
    try {
      ok = session.handle.Write(line) !== false;
    } catch {
      ok = false;
    }
    if (!ok) {
      // Nothing was written: this command and the waiting ones never reached the device.
      job.written = false;
      failShell(session, "stdin closed");
      return;
    }
    job.timer = task.delay(job.timeoutMs / 1000, () => {
      job.timer = null;
      if (session.current === job) failShell(session, "timed out");
    });
  }

  /**
   * Reads one line a shell session printed.
   * @param {ShellSession} session
   * @param {string} line
   */
  function onShellLine(session, line) {
    const job = session.current;
    if (!job) return;
    const mark = line.startsWith(SHELL_MARK) ? SHELL_MARK_RE.exec(line) : null;
    if (!mark || Number(mark[1]) !== job.id) {
      if (job.lines.length < 400) job.lines.push(line);
      return;
    }
    session.current = null;
    if (job.timer) {
      try {
        task.cancel(job.timer);
      } catch {
        // already fired
      }
      job.timer = null;
    }
    if (job.id === 0) session.ready = true;
    session.usedAt = System.Now();
    job.resolve({ code: Number(mark[2]), stdout: job.lines.length > 0 ? `${job.lines.join("\n")}\n` : "" });
    pumpShell(session);
  }

  /**
   * Closes a shell session once nothing has used it for a while. A serial with a
   * running stream keeps its shell: its next tap should not wait for a new one.
   * @param {ShellSession} session
   * @param {number} ms
   */
  function watchShellIdle(session, ms) {
    session.idle = later(ms, () => {
      session.idle = null;
      if (session.dead) return;
      const quiet = System.Now() - session.usedAt;
      const busy = !!session.current || session.queue.length > 0 || hasStream(session.serial);
      if (!busy && quiet >= SHELL_IDLE_MS) {
        closeShell(session.serial);
        return;
      }
      watchShellIdle(session, busy ? SHELL_IDLE_MS : Math.max(1000, SHELL_IDLE_MS - quiet));
    });
  }

  /**
   * @param {string} serial
   * @returns {boolean}
   */
  function hasStream(serial) {
    for (const stream of activeStreams) {
      if (stream.serial === serial && !stream.stopped) return true;
    }
    return false;
  }

  /**
   * @param {ShellSession} session
   * @param {string} text
   */
  function onShellOutput(session, text) {
    if (session.dead || !text) return;
    const data = session.partial + text;
    const lines = data.split("\n");
    session.partial = lines.pop() || "";
    // A command that printed megabytes without a line feed is not one this shell is for.
    if (session.partial.length > 65536) session.partial = session.partial.slice(-4096);
    for (const raw of lines) {
      onShellLine(session, raw.endsWith("\r") ? raw.slice(0, -1) : raw);
      if (session.dead) return;
    }
  }

  /**
   * Queues a command on a shell session.
   * @param {ShellSession} session
   * @param {string} script
   * @param {number} timeoutMs
   * @returns {Promise<{ code: number, stdout: string }>}
   */
  function shellExec(session, script, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (session.dead) {
        reject(makeRpcError("closed", SHELL_NOT_SENT, 0, false, undefined));
        return;
      }
      const id = session.nextId;
      session.nextId += 1;
      session.queue.push({ id, script, timeoutMs, resolve, reject, written: false, lines: [], timer: null });
      pumpShell(session);
    });
  }

  /**
   * The serial's persistent `adb shell`, started when there is none. One long-lived
   * shell answers a tap or a key press in a few milliseconds, where a new `adb`
   * process for each costs tens. Null when this host cannot keep one (or it failed
   * recently): the caller then runs a one-shot `adb shell` instead.
   * @param {string} serial
   * @returns {ShellSession | null}
   */
  function openShell(serial) {
    const existing = shellSessions.get(serial);
    if (existing && !existing.dead) return existing;
    if (!serial || !canSpawn() || !tools.adb.runnable || !tools.adb.path) return null;
    const failedAt = shellFailedAt.get(serial) || 0;
    if (failedAt > 0 && System.Now() - failedAt < SHELL_RETRY_MS) return null;
    const handle = spawnProcess({
      program: tools.adb.path,
      args: ["-s", serial, "shell"],
      keepStdin: true,
      encoding: "utf8",
    });
    if (!handle) {
      shellFailedAt.set(serial, System.Now());
      return null;
    }
    if (typeof handle.Write !== "function" || !handle.Output || typeof handle.Output.Connect !== "function") {
      killProcess(handle);
      shellFailedAt.set(serial, System.Now());
      return null;
    }
    /** @type {ShellSession} */
    const session = {
      serial,
      handle,
      ready: false,
      dead: false,
      current: null,
      queue: [],
      nextId: 0,
      partial: "",
      usedAt: System.Now(),
      idle: null,
    };
    shellSessions.set(serial, session);
    try {
      handle.Output.Connect((stream, text) => {
        // Only stdout carries the markers; a command's error text is kept for its message.
        if (stream === "stderr") {
          const job = session.current;
          if (job && typeof text === "string" && job.lines.length < 400) {
            for (const line of text.split(/\r?\n/)) {
              if (line) job.lines.push(line);
            }
          }
          return;
        }
        onShellOutput(session, typeof text === "string" ? text : "");
      });
      handle.Exited.Connect(() => failShell(session, "exited"));
    } catch {
      failShell(session, "unusable");
      return null;
    }
    // The first command proves the shell answers; until it has, commands go one by one.
    shellExec(session, ":", SHELL_READY_TIMEOUT_MS).catch(() => {});
    if (session.dead) return null;
    watchShellIdle(session, SHELL_IDLE_MS);
    return session;
  }

  /**
   * Runs one device shell command and returns its stdout: through the serial's
   * persistent shell once it has answered, else as `adb -s <serial> shell <args>`,
   * with the very same arguments. A command the persistent shell may already have run
   * is never run a second time.
   * @param {string} serial
   * @param {string[]} args
   * @param {{ timeout?: number, raw?: boolean }} [opts]
   * @returns {Promise<string>}
   */
  async function deviceShell(serial, args, opts) {
    const session = openShell(serial);
    // A shell that has not answered yet is not waited for: this command goes one-shot.
    if (session && session.ready) {
      const raw = !!(opts && opts.raw === true);
      const timeout = opts && typeof opts.timeout === "number" ? opts.timeout : 15;
      const script = (raw ? args : args.map(shellQuote)).join(" ");
      /** @type {{ code: number, stdout: string } | null} */
      let out = null;
      try {
        out = await shellExec(session, script, Math.max(SHELL_COMMAND_TIMEOUT_MS, timeout * 1000));
      } catch (err) {
        if (errorCode(err) !== SHELL_NOT_SENT) throw err;
      }
      if (out) {
        if (out.code !== 0) {
          throw makeRpcError(out.stdout.trim() || tr("error.adbShellFailed"), "COMMAND_FAILED", 0, false, undefined);
        }
        return out.stdout;
      }
    }
    return adbShell(serial, args, opts);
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
   * Re-reads screen power and keyguard state. A change is stored as new metadata
   * (never written into the cached object) and announced like any other.
   * @param {string} serial
   * @param {LocalDeviceMetadata} meta
   * @returns {Promise<LocalDeviceMetadata>}
   */
  async function refreshScreenState(serial, meta) {
    screenStateAt.set(serial, System.Now());
    try {
      const out = await Process.RunAsync({
        program: requireAdb(),
        args: ["-s", serial, "shell", "dumpsys", "window", "policy"],
        timeout: 5,
      });
      if (!out || !out.ok || disposed) return metadataBySerial.get(serial) || meta;
      const latest = metadataBySerial.get(serial);
      // A probe that finished meanwhile read the screen state as well.
      if (latest !== meta) return latest || meta;
      /** @type {LocalDeviceMetadata} */
      const next = { ...meta };
      applyScreenState(next, parseScreenState(out.stdout || ""));
      announceMetadata(serial, storeMetadata(serial, next));
      return next;
    } catch {
      // keep the last known state
      return metadataBySerial.get(serial) || meta;
    }
  }

  /**
   * Runs a probe script on the device and returns its sections, or null when the
   * device gave no answer at all.
   * @param {string} serial
   * @param {string} script
   * @param {number} timeout Seconds.
   * @returns {Promise<{ sections: Record<string, string>, complete: boolean } | null>}
   */
  async function runProbeScript(serial, script, timeout) {
    /** @type {ProcessOutput | null} */
    let out = null;
    try {
      out = await Process.RunAsync({ program: requireAdb(), args: ["-s", serial, "shell", script], timeout });
    } catch {
      return null;
    }
    if (!out || typeof out.stdout !== "string" || out.stdout === "") return null;
    return splitProbeSections(out.stdout);
  }

  /**
   * What a probe's display sections say about the default display. `cmd display
   * get-displays` leads; `dumpsys display` fills in what it left out.
   * @param {Record<string, string>} sections
   * @returns {DisplayReading}
   */
  function readDisplaySections(sections) {
    const shown = parseGetDisplays(sections.displays || "");
    const dumped = sections.dumpsys ? parseDumpsysDisplay(sections.dumpsys) : null;
    /** @type {DisplayReading} */
    const reading = { width: 0, height: 0, rotation: undefined, state: "", displayId: "", density: 0, viaCmd: !!shown };
    for (const info of [shown, dumped ? dumped.info : null]) {
      if (!info) continue;
      if (reading.width === 0 && info.width > 0 && info.height > 0) {
        reading.width = info.width;
        reading.height = info.height;
      }
      if (reading.rotation === undefined) reading.rotation = info.rotation;
      if (!reading.state) reading.state = info.state;
      if (!reading.displayId) reading.displayId = info.uniqueId;
      if (!reading.density) reading.density = info.density;
    }
    if (dumped) {
      if (reading.rotation === undefined) reading.rotation = dumped.rotation;
      if (!reading.displayId) reading.displayId = dumped.activeId;
    }
    return reading;
  }

  /**
   * Reads only the default display from the device: one short command where
   * `cmd display get-displays` answers, a filtered `dumpsys display` elsewhere. Null
   * when the device did not answer or the answer names no display.
   * @param {string} serial
   * @returns {Promise<DisplayReading | null>}
   */
  async function readDisplay(serial) {
    const direct = getDisplaysBySerial.get(serial) === true;
    const probed = await runProbeScript(serial, direct ? DISPLAY_PROBE_SCRIPT : DISPLAY_PROBE_FALLBACK_SCRIPT, 5);
    if (!probed) return null;
    const reading = readDisplaySections(probed.sections);
    if (direct && !reading.viaCmd) {
      // The command stopped answering (another system image behind the same serial).
      getDisplaysBySerial.delete(serial);
      return null;
    }
    if (probed.complete && !direct) getDisplaysBySerial.set(serial, reading.viaCmd);
    if (reading.width <= 0 && reading.rotation === undefined && !reading.displayId) return null;
    return reading;
  }

  /**
   * Builds device metadata from a full probe's sections.
   * @param {string} serial
   * @param {Record<string, string>} sections
   * @returns {{ metadata: LocalDeviceMetadata, sizeKnown: boolean, reading: DisplayReading }}
   */
  function metadataFromSections(serial, sections) {
    /** @param {string} name */
    const prop = (name) => ((sections[name] || "").trim().split(/\r?\n/)[0] || "").trim().slice(0, 120);
    const size = parseWmSize(sections.size || "");
    const densityInfo = parseWmDensity(sections.density || "");
    const reading = readDisplaySections(sections);
    const windows = parseWindowDisplays(sections.window || "");
    // The display manager knows the rotation that is in effect; `user_rotation` is only
    // the last locked one, and says nothing while auto-rotate is on.
    let rotation = reading.rotation;
    if (rotation === undefined) rotation = windows.rotation;
    if (rotation === undefined) rotation = toRotation(sections.urot);
    if (rotation === undefined) rotation = 0;
    const turned = rotation === 1 || rotation === 3;
    const baseWidth = size.overrideWidth || size.physicalWidth;
    const baseHeight = size.overrideHeight || size.physicalHeight;
    let width = reading.width;
    let height = reading.height;
    if (!(width > 0 && height > 0) && windows.width > 0 && windows.height > 0) {
      width = windows.width;
      height = windows.height;
    }
    if (!(width > 0 && height > 0) && baseWidth > 0 && baseHeight > 0) {
      width = turned ? baseHeight : baseWidth;
      height = turned ? baseWidth : baseHeight;
    }
    const sizeKnown = width > 0 && height > 0;
    if (!sizeKnown) {
      width = 1080;
      height = 2400;
    }
    const density = densityInfo.override || densityInfo.physical || reading.density || 420;
    /** @type {DeviceDisplay} */
    const display = {
      physicalWidth: size.physicalWidth || (turned ? height : width),
      physicalHeight: size.physicalHeight || (turned ? width : height),
      width,
      height,
      density,
      scale: density / 160,
      rotation,
      orientation: width > height ? "landscape" : "portrait",
    };
    if (size.overrideWidth) display.overrideWidth = size.overrideWidth;
    if (size.overrideHeight) display.overrideHeight = size.overrideHeight;
    if (densityInfo.physical) display.physicalDensity = densityInfo.physical;
    /** @type {LocalDeviceMetadata} */
    const metadata = {
      model: prop("model") || serial,
      manufacturer: prop("maker"),
      androidRelease: prop("rel"),
      sdkInt: Number.parseInt(prop("sdk") || "0", 10) || 0,
      abi: prop("abi"),
      display,
    };
    if (reading.displayId) metadata.activeDisplayId = reading.displayId;
    // The display's own power state stands in where the keyguard dump says nothing.
    const power = screenStateOfDisplay(reading.state);
    if (power) applyScreenState(metadata, { screenState: power, screenOn: power === "on" });
    applyScreenState(metadata, parseScreenState(sections.policy || ""));
    return { metadata, sizeKnown, reading };
  }

  /**
   * What decides a stream's picture: the panel in use, its size and its rotation.
   * @param {LocalDeviceMetadata | undefined} meta
   * @returns {string}
   */
  function geometryKey(meta) {
    if (!meta || !meta.display) return "";
    const d = meta.display;
    return `${meta.activeDisplayId || ""}|${d.width}x${d.height}|${d.rotation}`;
  }

  /**
   * Keeps fresh metadata for a serial and hands it to the device list. The metadata
   * object is always a new one, so whoever compares by identity sees the change.
   * Returns "geometry" when the picture's shape changed, "screen" when the screen
   * came on, "state" when only something else changed, and "" when nothing did.
   * @param {string} serial
   * @param {LocalDeviceMetadata} metadata
   * @returns {MetadataChange}
   */
  function storeMetadata(serial, metadata) {
    const before = metadataBySerial.get(serial);
    metadataBySerial.set(serial, metadata);
    metadataMissAt.delete(serial);
    if (metadata.activeDisplayId) displayIdBySerial.set(serial, metadata.activeDisplayId);
    else displayIdBySerial.delete(serial);
    let known = false;
    cachedDevices = cachedDevices.map((record) => {
      if (record.serial !== serial) return record;
      known = true;
      return { ...record, metadata, metadataAt: System.Now() };
    });
    if (!before) return known ? "state" : "";
    if (geometryKey(before) !== geometryKey(metadata)) return "geometry";
    if (before.screenOn !== true && metadata.screenOn === true) return "screen";
    return JSON.stringify(before) === JSON.stringify(metadata) ? "" : "state";
  }

  /**
   * Tells the server a device's new metadata through a bridge `state` event, so the
   * lease (and every other viewer of it) follows a rotation or a fold at once instead
   * of at the next heartbeat. Only a registered bridge has a server to tell.
   * @param {string} serial
   */
  function announceToServer(serial) {
    if (disposed || !bridge.token || !bridge.bridgeId) return;
    const metadata = metadataBySerial.get(serial);
    if (!metadata || !cachedDevices.some((record) => record.serial === serial)) return;
    postBridgeEvent({ deviceSerial: serial, kind: "state", metadata, display: metadata.display });
  }

  /**
   * Acts on new metadata: the panel redraws, the server hears of it, and after a
   * change of the picture's shape the serial's streams start again in the new one.
   * A screen that came on gives a stream that fell back to screencap another try
   * at recording.
   * @param {string} serial
   * @param {MetadataChange} change
   */
  function announceMetadata(serial, change) {
    if (!change || disposed) return;
    listsKey = listsKeyOf(cachedDevices, cachedAvds);
    bump();
    if (change === "geometry" || change === "screen") {
      const reason = change === "geometry" ? "display" : "screen";
      for (const stream of Array.from(activeStreams)) {
        if (stream.serial === serial && !stream.stopped) stream.restart(reason);
      }
    }
    announceToServer(serial);
  }

  /**
   * Reads display, build and screen state with one `adb shell` call. Static facts are
   * cached per serial (only when the display's size was read, so a failed probe's
   * 1080x2400 fallback is never kept); screen power and lock state are refreshed
   * every few seconds.
   * @param {string} serial
   * @param {boolean} [force]
   * @returns {Promise<DeviceMetadata | null>}
   */
  async function probeMetadata(serial, force) {
    const cached = metadataBySerial.get(serial);
    if (!force && cached) {
      if (System.Now() - (screenStateAt.get(serial) || 0) > SCREEN_STATE_TTL_MS) {
        return refreshScreenState(serial, cached);
      }
      return cached;
    }
    let probed = null;
    try {
      probed = await runProbeScript(serial, FULL_PROBE_SCRIPT, 10);
    } catch {
      probed = null;
    }
    if (!probed) return metadataBySerial.get(serial) || null;
    const built = metadataFromSections(serial, probed.sections);
    if (!built.sizeKnown) {
      metadataMissAt.set(serial, System.Now());
      return metadataBySerial.get(serial) || built.metadata;
    }
    if (probed.complete || probed.sections.dumpsys !== undefined) {
      getDisplaysBySerial.set(serial, built.reading.viaCmd);
    }
    const unlimited = parseScreenrecordHelp(probed.sections.rec || "");
    if (unlimited !== undefined) unlimitedRecordBySerial.set(serial, unlimited);
    // A probe cut short may lack the sections that name the panel: keep what was known.
    if (!built.metadata.activeDisplayId && !probed.complete) {
      const known = displayIdBySerial.get(serial);
      if (known) built.metadata.activeDisplayId = known;
    }
    screenStateAt.set(serial, System.Now());
    announceMetadata(serial, storeMetadata(serial, built.metadata));
    return built.metadata;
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
   * Puts a fresh display reading into a serial's metadata. A reading that names
   * another panel (a fold or an unfold) calls for a full probe instead, because the
   * panel's own size and density changed with it.
   * @param {string} serial
   * @param {DisplayReading} reading
   * @returns {Promise<LocalDeviceMetadata | null>}
   */
  async function adoptDisplay(serial, reading) {
    const meta = metadataBySerial.get(serial);
    if (!meta) {
      await probeMetadata(serial, true);
      return metadataBySerial.get(serial) || null;
    }
    const knownId = displayIdBySerial.get(serial) || "";
    if (reading.displayId && knownId && reading.displayId !== knownId) {
      await probeMetadata(serial, true);
      return metadataBySerial.get(serial) || null;
    }
    const old = meta.display;
    const width = reading.width > 0 && reading.height > 0 ? reading.width : old.width;
    const height = reading.width > 0 && reading.height > 0 ? reading.height : old.height;
    const rotation = reading.rotation !== undefined ? reading.rotation : old.rotation;
    /** @type {LocalDeviceMetadata} */
    const next = {
      ...meta,
      display: { ...old, width, height, rotation, orientation: width > height ? "landscape" : "portrait" },
    };
    const displayId = reading.displayId || knownId;
    if (displayId) next.activeDisplayId = displayId;
    // Only a change between lit and dark is taken from here: the keyguard dump knows
    // more (dreaming, locked), and a reading that agrees with it must not undo that.
    const power = screenStateOfDisplay(reading.state);
    if (power && (power === "on") !== (meta.screenOn === true)) {
      next.screenState = power;
      next.screenOn = power === "on";
    }
    announceMetadata(serial, storeMetadata(serial, next));
    return next;
  }

  /**
   * Reads the display again now, without waiting for the next watch round or list
   * refresh: after a rotation, a fold, or when the picture and the known size
   * disagree. Updates the cache, redraws the panel and tells the server when
   * something changed. Calls made while one is running share its result. Returns the
   * device's metadata (its `display` is the fresh one), or null when it has none.
   * @param {string} serial
   * @returns {Promise<LocalDeviceMetadata | null>}
   */
  function reprobe(serial) {
    const id = String(serial || "");
    if (!id || disposed) return Promise.resolve(null);
    const running = reprobes.get(id);
    if (running) return running;
    /** @type {Promise<LocalDeviceMetadata | null>} */
    const run = (async () => {
      try {
        await ensureAdb();
        const reading = await readDisplay(id);
        if (disposed) return metadataBySerial.get(id) || null;
        if (reading) return await adoptDisplay(id, reading);
        if (!metadataBySerial.has(id)) await probeMetadata(id, true);
      } catch {
        // the last known metadata is the answer
      }
      return metadataBySerial.get(id) || null;
    })();
    reprobes.set(id, run);
    void run.then(() => {
      if (reprobes.get(id) === run) reprobes.delete(id);
    });
    return run;
  }

  /**
   * One round of a display watch: a changed reading must read the same again a
   * moment later before anything acts on it, so a display caught in the middle of a
   * fold or a rotation never restarts the stream twice.
   * @param {DisplayWatch} watch
   * @returns {Promise<void>}
   */
  async function checkDisplay(watch) {
    const serial = watch.serial;
    const first = await readDisplay(serial);
    if (!first || watch.stopped || disposed) return;
    const meta = metadataBySerial.get(serial);
    /** @param {DisplayReading} r */
    const keyOf = (r) => `${r.displayId}|${r.width}x${r.height}|${r.rotation === undefined ? "" : r.rotation}`;
    // A reading counts only for what it names: one without a size says nothing about the size.
    const sameShape =
      !!meta &&
      (!first.displayId || first.displayId === (displayIdBySerial.get(serial) || "")) &&
      (!(first.width > 0 && first.height > 0) ||
        (first.width === meta.display.width && first.height === meta.display.height)) &&
      (first.rotation === undefined || first.rotation === meta.display.rotation);
    if (meta && sameShape) {
      // Same shape: only the screen's power state may have changed.
      const power = screenStateOfDisplay(first.state);
      if (power && (power === "on") !== (meta.screenOn === true)) await adoptDisplay(serial, first);
      return;
    }
    await task.wait(DISPLAY_SETTLE_SECONDS);
    if (watch.stopped || disposed) return;
    const second = await readDisplay(serial);
    if (!second || watch.stopped || disposed) return;
    if (keyOf(second) !== keyOf(first)) return;
    await adoptDisplay(serial, second);
  }

  /**
   * Watches a serial's display while a local stream shows it. Several streams of one
   * serial share one watch.
   * @param {string} serial
   */
  function watchDisplay(serial) {
    const existing = displayWatches.get(serial);
    if (existing) {
      existing.users += 1;
      return;
    }
    /** @type {DisplayWatch} */
    const watch = { serial, handle: null, users: 1, stopped: false };
    displayWatches.set(serial, watch);
    watch.handle = task.spawn(async () => {
      while (!disposed && !watch.stopped) {
        await task.wait(DISPLAY_WATCH_SECONDS);
        if (disposed || watch.stopped) return;
        try {
          await checkDisplay(watch);
        } catch {
          // the next round reads again
        }
      }
    });
  }

  /**
   * @param {string} serial
   */
  function unwatchDisplay(serial) {
    const watch = displayWatches.get(serial);
    if (!watch) return;
    watch.users -= 1;
    if (watch.users > 0) return;
    watch.stopped = true;
    displayWatches.delete(serial);
    const handle = watch.handle;
    watch.handle = null;
    if (handle) {
      try {
        task.cancel(handle);
      } catch {
        // already finished
      }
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
    displayIdBySerial.delete(serial);
    getDisplaysBySerial.delete(serial);
    unlimitedRecordBySerial.delete(serial);
    recordUnsupportedAt.delete(serial);
    reprobes.delete(serial);
    // The shell belongs to the device that was behind this serial.
    closeShell(serial);
    shellFailedAt.delete(serial);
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
      ...shellSessions.keys(),
      ...shellFailedAt.keys(),
    ]);
    for (const serial of cachedSerials) {
      if (!present.has(serial)) forgetSerial(serial);
    }
  }

  /**
   * Lists the devices `adb devices -l` names. Null when adb gave no usable answer (it
   * timed out, or its server was restarting): the list is unknown then, which is not
   * the same as empty, and the caller keeps what it had.
   * @param {boolean} probe
   * @returns {Promise<DeviceRecord[] | null>}
   */
  async function listDevicesRaw(probe) {
    if (!tools.adb.runnable) {
      await refreshTools();
    }
    if (!tools.adb.runnable || !tools.adb.path) return [];
    const adb = tools.adb.path;
    /** @type {ProcessOutput | null} */
    let out = null;
    try {
      out = await Process.RunAsync({ program: adb, args: ["devices", "-l"], timeout: 8 });
    } catch {
      out = null;
    }
    if (!out || !out.ok || out.timedOut) return null;
    const stdout = out.stdout || "";
    const parsed = parseAdbDevices(stdout);
    // adb always prints its header; output without one is not a device list.
    if (parsed.length === 0 && !/List of devices/i.test(stdout)) return null;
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
   * The names `emulator -list-avds` prints. Starting the emulator binary takes a
   * while, so an answer is reused for a minute, and for a few seconds even when a
   * fresh list is asked for, which makes a burst of forced refreshes cost one run.
   * A run that fails keeps the names known so far. Null when none are known.
   * @param {boolean} fresh
   * @returns {Promise<string[] | null>}
   */
  function readAvdNames(fresh) {
    const emulator = tools.emulator.path || "";
    if (!tools.emulator.runnable || !emulator) return Promise.resolve(null);
    const age = System.Now() - avdNamesAt;
    if (avdNames && avdNamesAt > 0 && age < (fresh ? AVD_LIST_FORCED_TTL_MS : AVD_LIST_TTL_MS)) {
      return Promise.resolve(avdNames);
    }
    if (avdNamesRun) return avdNamesRun;
    /** @type {Promise<string[] | null>} */
    const run = (async () => {
      /** @type {ProcessOutput | null} */
      let out = null;
      try {
        out = await Process.RunAsync({ program: emulator, args: ["-list-avds"], timeout: 8 });
      } catch {
        out = null;
      }
      if (!out || !out.ok || out.timedOut) return avdNames;
      /** @type {string[]} */
      const names = [];
      for (const raw of String(out.stdout || "").split(/\r?\n/)) {
        const name = raw.trim();
        // Log lines ("INFO    | ...", "WARNING | ...") are never valid AVD names.
        if (!name || !AVD_NAME_RE.test(name) || names.includes(name)) continue;
        names.push(name);
      }
      avdNames = names;
      avdNamesAt = System.Now();
      return names;
    })();
    avdNamesRun = run;
    void run.then(
      () => {
        if (avdNamesRun === run) avdNamesRun = null;
      },
      () => {
        if (avdNamesRun === run) avdNamesRun = null;
      },
    );
    return run;
  }

  /**
   * Lists the AVDs of this computer, each marked running when a listed emulator
   * carries its name. Null when the names could not be read and none are remembered.
   * @param {DeviceRecord[]} devices
   * @param {boolean} fresh
   * @returns {Promise<AvdRecord[] | null>}
   */
  async function listAvdsRaw(devices, fresh) {
    if (!tools.emulator.runnable) {
      await refreshTools();
    }
    if (!tools.emulator.runnable || !tools.emulator.path) return [];
    const names = await readAvdNames(fresh);
    if (!names) return null;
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
    for (const name of names) {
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
   * One refresh pass. A list that could not be read keeps its last known content, so
   * a slow adb never makes the devices vanish from the panel (or from the server, by
   * way of the next heartbeat), and the panel redraws only when a list really changed.
   * @param {boolean} fresh
   * @returns {Promise<{ devices: DeviceRecord[], avds: AvdRecord[] }>}
   */
  function runRefresh(fresh) {
    if (disposed) return Promise.resolve(snapshotLists());
    const p = (async () => {
      try {
        await refreshTools();
        const devices = await listDevicesRaw(true);
        const avds = await listAvdsRaw(devices || cachedDevices, fresh);
        if (disposed) return snapshotLists();
        if (devices) cachedDevices = devices;
        if (avds) cachedAvds = avds;
        lastRefreshAt = System.Now();
        const key = listsKeyOf(cachedDevices, cachedAvds);
        if (key !== listsKey) {
          listsKey = key;
          bump();
        }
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
          return runRefresh(true);
        });
      forcedRefresh = queued;
      return queued;
    }
    if (!force && System.Now() - lastRefreshAt < 1500) {
      return Promise.resolve(snapshotLists());
    }
    return runRefresh(force === true);
  }

  /**
   * @returns {Error}
   */
  function captureCancelled() {
    return makeRpcError(tr("error.screencapFailed"), "OPERATION_CANCELLED", 0, false, undefined);
  }

  /**
   * @param {CollectedOutput | null | undefined} out
   * @returns {string}
   */
  function captureFailure(out) {
    const base = tr("error.screencapFailed");
    if (!out) return base;
    // `adb exec-out` merges the device's stderr into stdout: a short textual answer is the error.
    let printed = "";
    if (out.stdout.length > 0 && out.stdout.length <= 2000 && !out.stdout.includes(0)) {
      printed = bytesToUtf8(out.stdout).trim();
    }
    const parts = [out.stderr.trim(), printed, out.error.trim(), out.timedOut ? "timed out" : ""];
    const detail = parts.filter((p) => p).join(" ").replace(/\s+/g, " ").slice(0, 400);
    return detail ? `${base} ${detail}` : base;
  }

  /**
   * The display facts a capture needs. `known` is false while the device's display
   * has never been read.
   * @param {string} serial
   * @returns {{ width: number, height: number, rotation: Rotation, known: boolean }}
   */
  function captureDisplay(serial) {
    const meta = metadataBySerial.get(serial);
    if (meta && meta.display && meta.display.width > 0 && meta.display.height > 0) {
      return { width: meta.display.width, height: meta.display.height, rotation: meta.display.rotation, known: true };
    }
    return { width: 0, height: 0, rotation: 0, known: false };
  }

  /**
   * The physical display to name in `screencap -d` and `screenrecord --display-id`,
   * or "". On a device with several panels (a foldable) a capture without it takes
   * whichever panel comes first. Before Android 10 neither command takes such an id.
   * @param {string} serial
   * @returns {string}
   */
  function captureDisplayId(serial) {
    const id = displayIdBySerial.get(serial) || "";
    if (!/^\d{1,24}$/.test(id)) return "";
    const meta = metadataBySerial.get(serial);
    if (meta && meta.sdkInt > 0 && meta.sdkInt < 29) return "";
    return id;
  }

  /**
   * Captures one `adb exec-out screencap -p` frame with all of its output, returning
   * the complete PNG and its IHDR size. A truncated PNG is rejected. The panel in use
   * is named (`-d`); when that brings no picture, the display is read again and the
   * capture repeated once, with the panel found then. `kill` ends the adb process.
   * @param {string} serial
   * @param {number} [timeoutSec]
   * @returns {CaptureHandle}
   */
  function startCapture(serial, timeoutSec) {
    const adb = requireAdb();
    const timeout = typeof timeoutSec === "number" && timeoutSec > 0 ? timeoutSec : 12;
    let cancelled = false;
    /** @type {{ kill: () => void } | null} */
    let inFlight = null;
    /**
     * @param {string} displayId
     * @returns {Promise<{ out: CollectedOutput, png: { bytes: Uint8Array, width: number, height: number } | null }>}
     */
    const attempt = async (displayId) => {
      const args = ["-s", serial, "exec-out", "screencap", "-p"];
      if (displayId) args.push("-d", displayId);
      const run = runBytes({ program: adb, args, timeout }, PNG_CAPTURE_MAX_BYTES, (bytes) => findPngBytes(bytes) !== null);
      inFlight = run;
      const out = await run.promise;
      if (inFlight === run) inFlight = null;
      if (cancelled || out.killed) throw captureCancelled();
      return { out, png: out.stdout.length > 0 ? findPngBytes(out.stdout) : null };
    };
    const run = (async () => {
      const displayId = captureDisplayId(serial);
      let result = await attempt(displayId);
      if (!result.png && displayId) {
        // The panel may have changed (a fold): ask which one is in use now.
        await reprobe(serial);
        if (cancelled) throw captureCancelled();
        const fresh = captureDisplayId(serial);
        result = await attempt(fresh !== displayId ? fresh : "");
      }
      const out = result.out;
      if (!out.ok || out.timedOut || out.stdout.length === 0) {
        throw makeRpcError(captureFailure(out), "COMMAND_FAILED", 0, false, undefined);
      }
      if (!result.png) {
        throw makeRpcError(tr("error.screencapNoPng"), "COMMAND_FAILED", 0, false, undefined);
      }
      return result.png;
    })();
    /** @type {CaptureHandle | null} */
    let capture = null;
    const promise = run.finally(() => {
      if (capture) activeCaptures.delete(capture);
    });
    // Nobody may await a killed capture; keep its rejection from surfacing as unhandled.
    promise.catch(() => {});
    capture = {
      promise,
      kill: () => {
        if (cancelled) return;
        cancelled = true;
        const current = inFlight;
        inFlight = null;
        if (current) current.kill();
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
   * Streams a device's screen to `opts.onFrame` until the returned handle's `stop()`,
   * which ends the child processes for real. There are three ways to capture, and the
   * stream uses the best one that works:
   *
   * 1. `screenrecord`: the device encodes H.264 and a local ffmpeg turns each picture
   *    into a JPEG. Only what changed crosses the cable, so this follows the screen
   *    at full frame rate. Needs ffmpeg, and `opts.mode` other than "screencap".
   * 2. Raw `screencap`: RGBA pixels that go to the screen surface as they are, with
   *    no PNG encoding on the device and no decoding here. Used when a frame is
   *    below 16 MiB.
   * 3. `screencap -p`: one PNG per frame.
   *
   * A recording that fails before its first picture is tried again without the option
   * the device refused, and then screencap takes over; when the reason may pass
   * (protected content, a display that is off) the recording is tried again later.
   * The display is watched meanwhile: a rotation or a fold restarts the capture in
   * the new shape within about a second.
   * @param {string} serial
   * @param {LocalStreamOptions} opts
   * @returns {LocalStreamHandle}
   */
  function startStream(serial, opts) {
    const options = opts;
    let stopped = false;
    /** Set once adb and the display are known; until then there is nothing to restart. */
    let started = false;
    /** Identifies the capture in flight; a callback from an older one is ignored. */
    let epoch = 0;
    /** Ends the processes and timers of the capture in flight. @type {(() => void) | null} */
    let teardown = null;
    /** @type {LocalStreamBackend} */
    let backend = "screencap-png";
    const rec = {
      useDisplayId: true,
      droppedDisplayId: false,
      useSize: true,
      droppedSize: false,
      flushIdleMs: H264_FLUSH_SILENCE_MS,
      splits: 0,
      /** Recordings in a row that failed. */
      failures: 0,
      displayLost: 0,
      rapid: 0,
      /** While above zero screencap stands in, and the recording is tried again at this time. */
      retryAt: 0,
      retryWaitMs: SCREENRECORD_RETRY_MS,
      /** This stream will not record again. */
      off: false,
    };
    let rawCapture = options.rgba !== false;
    let captureWithDisplayId = true;

    /**
     * @param {number} mine
     * @returns {boolean}
     */
    const current = (mine) => !stopped && !disposed && epoch === mine;

    /** @returns {number} */
    const frameRate = () => {
      const value = Number(typeof options.fps === "function" ? options.fps() : options.fps);
      return Number.isFinite(value) && value > 0 ? Math.min(60, Math.max(1, value)) : 15;
    };

    /**
     * @param {unknown} err
     * @param {boolean} fatal
     */
    const report = (err, fatal) => {
      if (stopped || !options.onError) return;
      try {
        options.onError(err, { fatal, backend });
      } catch {
        // a listener's error must not stop the stream
      }
    };

    /** @param {LocalStreamFrame} frame */
    const deliver = (frame) => {
      if (stopped) return;
      backend = frame.backend;
      try {
        options.onFrame(frame);
      } catch {
        // a listener's error must not stop the stream
      }
    };

    const endCapture = () => {
      const end = teardown;
      teardown = null;
      if (!end) return;
      try {
        end();
      } catch {
        // already ended
      }
    };

    /**
     * Ends the capture in flight and starts `next`, at once or after `delayMs`.
     * @param {(mine: number) => void} next
     * @param {number} delayMs
     */
    const switchTo = (next, delayMs) => {
      endCapture();
      epoch += 1;
      const mine = epoch;
      if (stopped || disposed) return;
      if (!(delayMs > 0)) {
        next(mine);
        return;
      }
      teardown = later(delayMs, () => {
        if (!current(mine)) return;
        teardown = null;
        next(mine);
      });
    };

    /** @returns {boolean} */
    const recordPossible = () => {
      if (options.mode === "screencap" || rec.off) return false;
      if (!tools.ffmpeg.runnable || !tools.ffmpeg.path || !canSpawn()) return false;
      const unsupportedAt = recordUnsupportedAt.get(serial) || 0;
      return !(unsupportedAt > 0 && System.Now() - unsupportedAt < SCREENRECORD_UNSUPPORTED_TTL_MS);
    };

    /** Screencap stands in for a while; the recording is tried again after it. */
    const standIn = () => {
      rec.retryAt = System.Now() + rec.retryWaitMs;
      rec.retryWaitMs = Math.min(SCREENRECORD_RETRY_MAX_MS, rec.retryWaitMs * 2);
      switchTo(startScreencap, 0);
    };

    /**
     * Decides what follows a recording that ended.
     * @param {{
     *   cause: "exit" | "stall" | "split" | "silent" | "ffmpeg" | "backlog",
     *   gotVideo: boolean,
     *   gotFrame: boolean,
     *   text: string,
     *   detail: string,
     *   elapsed: number,
     *   exit: ProcessExit | null,
     *   sized: boolean,
     *   displayId: string,
     *   timeLimit: number,
     * }} r
     */
    const afterRecord = (r) => {
      if (stopped || disposed) return;
      if (r.cause === "split") {
        // A delimiter landed inside a picture: the link pauses in mid-frame. Record
        // afresh (for a new key frame) and wait longer before the next delimiter.
        rec.splits += 1;
        rec.flushIdleMs =
          rec.splits > H264_FLUSH_MAX_SPLITS
            ? 0
            : Math.min(H264_FLUSH_SILENCE_MAX_MS, Math.max(H264_FLUSH_SILENCE_MS, rec.flushIdleMs * 2));
        switchTo(startRecord, 100);
        return;
      }
      const verdict = classifyScreenrecordOutput(r.text);
      if (verdict.timeLimitRejected && r.timeLimit === 0) {
        // The help text promised more than this build accepts.
        unlimitedRecordBySerial.set(serial, false);
        switchTo(startRecord, 100);
        return;
      }
      if (verdict.secure) {
        report(
          makeRpcError(
            trOr("error.secureContent", "The screen shows protected content that cannot be recorded."),
            "CAPTURE_BLOCKED",
            0,
            false,
            undefined,
          ),
          false,
        );
        standIn();
        return;
      }
      if (verdict.unsupported) {
        recordUnsupportedAt.set(serial, System.Now());
        rec.off = true;
        switchTo(startScreencap, 0);
        return;
      }
      if (verdict.displayLost) {
        // The named panel is gone (a fold) or powered down. Recording without naming
        // one would take whichever panel comes first, so ask which is in use now.
        rec.displayLost += 1;
        const lost = rec.displayLost;
        endCapture();
        epoch += 1;
        const mine = epoch;
        void reprobe(serial).then(() => {
          // A changed panel restarted this stream already, and with it the epoch.
          if (!current(mine)) return;
          report(
            makeRpcError(
              trOr("error.displayUnavailable", "The device display is off or not available."),
              "CAPTURE_BLOCKED",
              0,
              false,
              undefined,
            ),
            false,
          );
          if (lost >= SCREENRECORD_START_ATTEMPTS) {
            rec.displayLost = 0;
            standIn();
            return;
          }
          switchTo(startRecord, Math.min(8000, 500 * 2 ** Math.min(lost - 1, 4)));
        });
        return;
      }
      const cleanExit = r.cause === "exit" && !!r.exit && r.exit.code === 0 && !r.exit.error && !r.exit.timedOut;
      // `adb exec-out` exits 0 whatever the device command did. Any other status is
      // adb's own failure (device offline, transport closed), which no option can fix.
      const deviceSide = cleanExit || r.cause === "stall" || (r.cause === "silent" && !r.gotVideo);
      if (cleanExit && !r.gotVideo && r.displayId && !rec.droppedDisplayId && (verdict.displayIdRejected || r.text === "")) {
        // No `--display-id` on this build: it says so, or says nothing at all.
        rec.droppedDisplayId = true;
        rec.useDisplayId = false;
        switchTo(startRecord, 100);
        return;
      }
      if (cleanExit) {
        const limitMs = r.timeLimit > 0 ? r.timeLimit * 1000 : 0;
        const planned = limitMs > 0 && r.elapsed >= limitMs - Math.min(15000, limitMs * 0.1);
        if (planned && !r.gotFrame) {
          // A whole recording without one picture: the screen is off or capture is blocked.
          report(
            makeRpcError(
              trOr("error.noFrames", "The device sent no frames. It may be asleep, locked, or showing secure content."),
              "CAPTURE_BLOCKED",
              0,
              false,
              undefined,
            ),
            false,
          );
          standIn();
          return;
        }
        if (planned || r.gotFrame) {
          // The time limit was reached, or a working recording ended: start the next one.
          rec.rapid = r.elapsed < 1500 ? rec.rapid + 1 : 0;
          if (rec.rapid <= 4) {
            switchTo(startRecord, r.elapsed < 1500 ? 200 : 50);
            return;
          }
          rec.rapid = 0;
        }
      }
      if (deviceSide && !r.gotVideo && r.sized && !rec.droppedSize) {
        // The encoder may refuse the requested size: record at the device's own.
        rec.droppedSize = true;
        rec.useSize = false;
        switchTo(startRecord, 100);
        return;
      }
      rec.failures += 1;
      /** @type {string} */
      let reason;
      if (r.cause === "silent") reason = "screenrecord produced no picture";
      else if (r.cause === "stall") reason = "screenrecord printed an error and produced no video";
      else if (r.cause === "ffmpeg") reason = "ffmpeg stopped";
      else if (r.cause === "backlog") reason = "ffmpeg stopped decoding";
      else if (cleanExit) reason = "screenrecord exited without producing video";
      else reason = "screenrecord was interrupted";
      const tail = (r.text || r.detail).replace(/\s+/g, " ").trim().slice(0, 300);
      report(makeRpcError(tail ? `${reason}: ${tail}` : reason, "COMMAND_FAILED", 0, false, undefined), false);
      // A recording that stays silent costs seconds each time: screencap takes over at once.
      if (r.cause === "silent" || rec.failures >= SCREENRECORD_START_ATTEMPTS) {
        standIn();
        return;
      }
      switchTo(startRecord, Math.min(5000, 500 * 2 ** Math.min(rec.failures - 1, 4)));
    };

    /**
     * Records the screen as H.264 and has ffmpeg turn each picture into a JPEG.
     * @param {number} mine
     */
    function startRecord(mine) {
      const display = captureDisplay(serial);
      const target = Number(options.maxWidth);
      const out = mirrorSize(display.width, display.height, Number.isFinite(target) && target > 0 ? target : 540);
      // Without a known display there is nothing to size the recording by.
      const sized = rec.useSize && display.known;
      const recSize = alignScreenrecordSize(out.width, out.height);
      // `screenrecord` fits the display into the 16-aligned video and pads the rest:
      // the bars are cut off again, so a tap lands where it was aimed.
      const crop = sized ? screenrecordContentRect(recSize.width, recSize.height, display.width, display.height) : null;
      const displayId = rec.useDisplayId ? captureDisplayId(serial) : "";
      const timeLimit = unlimitedRecordBySerial.get(serial) === true ? 0 : SCREENRECORD_TIME_LIMIT_SECONDS;
      const quality = Number(options.quality);
      backend = "screenrecord";

      const ff = spawnProcess({
        program: tools.ffmpeg.path || "",
        args: buildH264ToMjpegArgs({
          width: out.width,
          quality: Number.isFinite(quality) && quality > 0 ? quality : MJPEG_QUALITY,
          crop,
        }),
        encoding: "bytes",
        keepStdin: true,
      });
      if (!hasByteOutput(ff) || typeof ff.WriteBytes !== "function") {
        // This host cannot pipe bytes through a child process.
        killProcess(ff);
        rec.off = true;
        startScreencap(mine);
        return;
      }
      const adbProc = spawnProcess({
        program: tools.adb.path || "",
        args: buildScreenrecordArgs(serial, {
          displayId,
          width: sized ? recSize.width : 0,
          height: sized ? recSize.height : 0,
          timeLimit,
        }),
        encoding: "bytes",
      });
      if (!hasByteOutput(adbProc)) {
        killProcess(ff);
        killProcess(adbProc);
        rec.off = true;
        startScreencap(mine);
        return;
      }

      const extractor = new MpjpegExtractor();
      const startedAt = System.Now();
      let ended = false;
      let gotFrame = false;
      /** @type {ProcessExit | null} */
      let adbExit = null;
      let adbErr = "";
      let ffErr = "";
      /** H.264 written to ffmpeg since it last returned a picture. */
      let backlog = 0;
      /** The newest picture, waiting for the frame interval to pass. @type {Uint8Array | null} */
      let held = null;
      let lastEmitAt = 0;
      /** @type {Record<"stall" | "first" | "drain" | "held", (() => void) | null>} */
      const timers = { stall: null, first: null, drain: null, held: null };
      /** @param {"stall" | "first" | "drain" | "held"} name */
      const clear = (name) => {
        const cancel = timers[name];
        timers[name] = null;
        if (cancel) cancel();
      };

      /** @type {(cause: "exit" | "stall" | "split" | "silent" | "ffmpeg" | "backlog") => void} */
      let conclude = () => {};

      const relay = new H264Relay({
        flushIdleMs: rec.flushIdleMs,
        now: () => System.Now(),
        schedule: later,
        write: (bytes) => {
          if (ended) return;
          try {
            ff.WriteBytes(bytes);
          } catch {
            // ffmpeg is gone; its exit ends this recording
            return;
          }
          backlog += bytes.length;
          if (backlog > FFMPEG_BACKLOG_MAX_BYTES) conclude("backlog");
        },
        onText: () => {
          // Text instead of video: if neither video nor an exit follows, that was the answer.
          if (!timers.stall) timers.stall = later(SCREENRECORD_TEXT_STALL_MS, () => conclude("stall"));
        },
        onVideo: () => clear("stall"),
        onSplit: () => conclude("split"),
      });

      const finish = () => {
        if (ended) return;
        ended = true;
        relay.close();
        clear("stall");
        clear("first");
        clear("drain");
        clear("held");
        held = null;
        killProcess(adbProc);
        killProcess(ff);
      };

      conclude = (cause) => {
        if (ended || !current(mine)) return;
        const gotVideo = relay.videoBytes > 0;
        // Text printed before a stream that did start (a preamble) is not an error.
        const text = gotVideo ? "" : `${relay.text}\n${adbErr}`.trim();
        const result = {
          cause,
          gotVideo,
          gotFrame,
          text,
          detail: ffErr || adbErr,
          elapsed: System.Now() - startedAt,
          exit: adbExit,
          sized,
          displayId,
          timeLimit,
        };
        finish();
        afterRecord(result);
      };
      teardown = finish;

      /** @param {Uint8Array} jpeg */
      const emit = (jpeg) => {
        const size = parseJpegSize(jpeg);
        if (!size) return;
        lastEmitAt = System.Now();
        deliver({
          kind: "encoded",
          bytes: jpeg,
          mime: "image/jpeg",
          width: size.width,
          height: size.height,
          deviceWidth: display.width,
          deviceHeight: display.height,
          rotation: display.rotation,
          backend: "screenrecord",
        });
      };

      /**
       * Hands on a picture no faster than the frame rate asked for. The newest one
       * always gets through in the end, so the screen never stops a picture short.
       * @param {Uint8Array} jpeg
       */
      const offer = (jpeg) => {
        const wait = lastEmitAt + 1000 / frameRate() - System.Now();
        if (wait <= 2) {
          clear("held");
          held = null;
          emit(jpeg);
          return;
        }
        held = jpeg;
        if (timers.held) return;
        timers.held = later(wait, () => {
          timers.held = null;
          const next = held;
          held = null;
          if (next && !ended && current(mine)) emit(next);
        });
      };

      try {
        ff.OutputBytes.Connect((stream, chunk) => {
          if (ended || !current(mine) || !chunk || chunk.length === 0) return;
          if (stream === "stderr") {
            ffErr = appendTail(ffErr, chunk);
            return;
          }
          const frames = extractor.push(chunk);
          if (frames.length === 0) return;
          backlog = 0;
          if (!gotFrame) {
            gotFrame = true;
            clear("first");
            rec.failures = 0;
            rec.displayLost = 0;
            rec.retryWaitMs = SCREENRECORD_RETRY_MS;
          }
          // Only the newest of a burst is worth showing.
          offer(frames[frames.length - 1]);
        });
        ff.Exited.Connect(() => {
          if (ended || !current(mine)) return;
          // With the recording over, ffmpeg ending is part of it; otherwise it failed.
          if (!adbExit) conclude("ffmpeg");
        });
        adbProc.OutputBytes.Connect((stream, chunk) => {
          if (ended || !current(mine) || !chunk || chunk.length === 0) return;
          if (stream === "stderr") {
            adbErr = appendTail(adbErr, chunk);
            return;
          }
          relay.push(chunk);
        });
        adbProc.Exited.Connect((exit) => {
          if (ended || !current(mine) || adbExit) return;
          adbExit = exit || { timedOut: false, killed: false };
          // The last output can trail the exit: give it a moment before judging.
          timers.drain = later(EXIT_DRAIN_MS, () => conclude("exit"));
        });
      } catch {
        finish();
        rec.off = true;
        if (current(mine)) startScreencap(mine);
        return;
      }
      timers.first = later(SCREENRECORD_FIRST_FRAME_MS, () => {
        timers.first = null;
        if (!gotFrame) conclude("silent");
      });
    }

    /**
     * Captures frame after frame with `screencap`: raw pixels when they fit, else PNG.
     * @param {number} mine
     */
    function startScreencap(mine) {
      const adbPath = tools.adb.path || "";
      backend = rawCapture ? "screencap-rgba" : "screencap-png";
      let over = false;
      /** @type {{ kill: () => void } | null} */
      let inFlight = null;
      /** @type {(() => void) | null} */
      let wake = null;
      teardown = () => {
        over = true;
        const run = inFlight;
        inFlight = null;
        if (run) run.kill();
        if (wake) wake();
      };
      /**
       * @param {number} ms
       * @returns {Promise<void>}
       */
      const pause = (ms) =>
        new Promise((resolve) => {
          if (over || !current(mine)) {
            resolve();
            return;
          }
          const cancel = later(ms, () => {
            wake = null;
            resolve();
          });
          wake = () => {
            wake = null;
            cancel();
            resolve();
          };
        });
      const loop = async () => {
        let failures = 0;
        while (!over && current(mine)) {
          if (rec.retryAt > 0 && System.Now() >= rec.retryAt && recordPossible()) {
            // Screencap was only standing in: try the recording once more.
            rec.retryAt = 0;
            rec.failures = SCREENRECORD_START_ATTEMPTS - 1;
            switchTo(startRecord, 0);
            return;
          }
          const startedAt = System.Now();
          const display = captureDisplay(serial);
          const raw = rawCapture && !(display.known && display.width * display.height * 4 >= RAW_FRAME_MAX_BYTES);
          const displayId = captureWithDisplayId ? captureDisplayId(serial) : "";
          const args = ["-s", serial, "exec-out", "screencap"];
          if (!raw) args.push("-p");
          if (displayId) args.push("-d", displayId);
          const run = raw
            ? runBytes({ program: adbPath, args, timeout: 12 }, RAW_FRAME_MAX_BYTES + 65536, (bytes) => parseRawScreencap(bytes) !== null)
            : runBytes({ program: adbPath, args, timeout: 12 }, PNG_CAPTURE_MAX_BYTES, (bytes) => findPngBytes(bytes) !== null);
          inFlight = run;
          const out = await run.promise;
          if (inFlight === run) inFlight = null;
          if (over || !current(mine)) return;
          let shown = false;
          if (raw) {
            const parsed = out.stdout.length > 0 ? parseRawScreencap(out.stdout) : null;
            if (parsed && parsed.pixels.length < RAW_FRAME_MAX_BYTES) {
              // RGBX leaves the fourth byte undefined; a screen is opaque either way.
              forceOpaque(parsed.pixels);
              deliver({
                kind: "rgba",
                bytes: parsed.pixels,
                width: parsed.width,
                height: parsed.height,
                deviceWidth: parsed.width,
                deviceHeight: parsed.height,
                rotation: display.rotation,
                backend: "screencap-rgba",
              });
              shown = true;
            } else if (parsed || out.stdout.length > RAW_HEADER_SEARCH_BYTES) {
              // The device answered, but not with pixels this path can show (another
              // pixel format, or a frame too large): PNG from here on.
              rawCapture = false;
              continue;
            }
          } else {
            const png = out.stdout.length > 0 ? findPngBytes(out.stdout) : null;
            if (png) {
              deliver({
                kind: "encoded",
                bytes: png.bytes,
                mime: "image/png",
                width: png.width,
                height: png.height,
                deviceWidth: png.width,
                deviceHeight: png.height,
                rotation: display.rotation,
                backend: "screencap-png",
              });
              shown = true;
            }
          }
          if (!shown) {
            failures += 1;
            if (displayId && failures === 2) {
              // The named panel brings no picture: ask which one is in use now, and
              // capture without naming one when the answer stays the same.
              await reprobe(serial);
              if (over || !current(mine)) return;
              if (captureDisplayId(serial) === displayId) captureWithDisplayId = false;
            }
            report(makeRpcError(captureFailure(out), "COMMAND_FAILED", 0, false, undefined), false);
            await pause(Math.min(2000, 250 * failures));
            continue;
          }
          failures = 0;
          // Always let go of the thread between frames, however slow the capture was.
          await pause(Math.max(4, 1000 / frameRate() - (System.Now() - startedAt)));
        }
      };
      void loop().catch(() => {});
    }

    /**
     * @param {number} mine
     */
    const choose = (mine) => {
      if (recordPossible() && !(rec.retryAt > System.Now())) startRecord(mine);
      else startScreencap(mine);
    };

    const stop = () => {
      if (stopped) return;
      stopped = true;
      stream.stopped = true;
      epoch += 1;
      endCapture();
      activeStreams.delete(stream);
      unwatchDisplay(serial);
    };

    /** @type {LocalStream} */
    const stream = {
      serial,
      stopped: false,
      stop,
      restart: (reason) => {
        if (stopped || !started) return;
        if (reason === "screen") {
          // The screen came on: worth another try only while the recording is not running.
          if (!(rec.retryAt > 0)) return;
        }
        rec.useDisplayId = true;
        rec.droppedDisplayId = false;
        rec.useSize = true;
        rec.droppedSize = false;
        rec.failures = 0;
        rec.displayLost = 0;
        rec.rapid = 0;
        rec.retryAt = 0;
        rec.retryWaitMs = SCREENRECORD_RETRY_MS;
        captureWithDisplayId = true;
        switchTo(choose, 0);
      },
    };
    activeStreams.add(stream);
    watchDisplay(serial);

    epoch += 1;
    const first = epoch;
    void (async () => {
      try {
        await ensureAdb();
      } catch (err) {
        if (current(first)) report(err, true);
        return;
      }
      if (!current(first)) return;
      // The first tap should not wait for a shell to start.
      openShell(serial);
      await ensureMetadata(serial);
      if (!current(first)) return;
      started = true;
      choose(first);
    })();

    return {
      stop,
      restart: () => stream.restart("display"),
      backend: () => backend,
      running: () => !stopped,
    };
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

  /** Key presses one batched `key` command may ask for. */
  const KEY_BATCH_MAX = 100;
  /** Swipes one batched `scroll` command may ask for. */
  const SCROLL_STEPS_MAX = 50;
  /** How long a rotation is given to show on the display before the reading is taken as it is. */
  const ROTATION_SETTLE_MS = 1500;
  /** A device shell answer that means `wm` does not know the command. */
  const WM_REFUSED_RE = /unknown\s+command|bad\s+command|usage:|error:|exception/i;

  /**
   * The `input keyevent` name of a panel key, or "".
   * @param {string} key
   * @returns {string}
   */
  function keyName(key) {
    if (Object.prototype.hasOwnProperty.call(KEY_NAMES, key)) return KEY_NAMES[key];
    if (/^KEYCODE_[A-Z0-9_]+$/.test(key)) return key;
    if (/^\d+$/.test(key)) return key;
    if (/^[A-Za-z0-9_]+$/.test(key)) return `KEYCODE_${key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()}`;
    return "";
  }

  /**
   * Presses a key `count` times: one `input keyevent` with the key repeated, which the
   * device runs as one process.
   * @param {string} serial
   * @param {string} key
   * @param {number} [count]
   * @returns {Promise<void>}
   */
  async function keyEvent(serial, key, count) {
    const times = Math.round(clampNumber(Number.isFinite(Number(count)) && Number(count) > 0 ? count : 1, 1, KEY_BATCH_MAX));
    const combo = key === "selectAll" ? ["113", "29"] : key === "undo" ? ["113", "54"] : null;
    if (combo) {
      for (let i = 0; i < times; i += 1) await deviceShell(serial, ["input", "keycombination", ...combo]);
      return;
    }
    const name = keyName(key);
    if (!name) {
      throw makeRpcError(tr("error.unknownKey", { key }), "INVALID_ARGUMENT", 0, false, undefined);
    }
    await deviceShell(serial, ["input", "keyevent", ...Array.from({ length: times }, () => name)]);
  }

  /**
   * The rotation the display shows now: the display manager's own reading, else the
   * cached metadata. Never `user_rotation`, which is only the last locked rotation and
   * says nothing while auto-rotate is on.
   * @param {string} serial
   * @returns {Promise<Rotation>}
   */
  async function currentRotation(serial) {
    try {
      const reading = await readDisplay(serial);
      if (reading && reading.rotation !== undefined) {
        await adoptDisplay(serial, reading);
        return reading.rotation;
      }
    } catch {
      // the metadata answers instead
    }
    let meta = metadataBySerial.get(serial) || null;
    if (!meta) {
      try {
        meta = await probeMetadata(serial, true);
      } catch {
        meta = null;
      }
    }
    return meta && meta.display ? meta.display.rotation : 0;
  }

  /**
   * Reads the display until it shows `wanted` (or `ROTATION_SETTLE_MS` passed, as when
   * the app on screen is locked to one orientation), and reports what it really shows.
   * The reading updates the cache, the panel, the server and running streams.
   * @param {string} serial
   * @param {Rotation | undefined} wanted
   * @returns {Promise<{ ok: true, rotation: Rotation, display?: DeviceDisplay }>}
   */
  async function settleRotation(serial, wanted) {
    const deadline = System.Now() + ROTATION_SETTLE_MS;
    /** @type {LocalDeviceMetadata | null} */
    let meta = null;
    for (;;) {
      await task.wait(0.2);
      /** @type {DisplayReading | null} */
      let reading = null;
      try {
        reading = await readDisplay(serial);
      } catch {
        reading = null;
      }
      // A device that cannot say where its display stands is not asked again.
      if (!reading) break;
      meta = await adoptDisplay(serial, reading);
      if (wanted === undefined || reading.rotation === wanted || System.Now() >= deadline) break;
    }
    if (!meta) {
      try {
        meta = /** @type {LocalDeviceMetadata | null} */ (await probeMetadata(serial, true));
      } catch {
        meta = metadataBySerial.get(serial) || null;
      }
    }
    const display = meta && meta.display ? meta.display : undefined;
    const rotation = display ? display.rotation : wanted !== undefined ? wanted : 0;
    return display ? { ok: true, rotation, display } : { ok: true, rotation };
  }

  /**
   * Turns the display a quarter to the right (`direction` > 0) or left, from the
   * rotation it shows now.
   * @param {string} serial
   * @param {number} direction
   * @returns {Promise<{ ok: true, rotation: Rotation, display?: DeviceDisplay }>}
   */
  async function rotate(serial, direction) {
    const base = await currentRotation(serial);
    return rotateTo(serial, (base + (direction < 0 ? 3 : 1)) % 4);
  }

  /**
   * Locks the display in `target` (0-3) and waits for it to get there. Rotation stays
   * the user's: no `wm fixed-to-user-rotation`, which would force every app into it
   * and outlive the session.
   * @param {string} serial
   * @param {number} target
   * @returns {Promise<{ ok: true, rotation: Rotation, display?: DeviceDisplay }>}
   */
  async function rotateTo(serial, target) {
    const rotation = /** @type {Rotation} */ (((Math.round(Number(target) || 0) % 4) + 4) % 4);
    let locked = false;
    try {
      const out = await deviceShell(serial, ["wm", "user-rotation", "lock", String(rotation)], { timeout: 10 });
      locked = !WM_REFUSED_RE.test(out);
    } catch {
      locked = false;
    }
    if (!locked) {
      // Before Android 10 `wm` has no `user-rotation`: the settings do the same.
      await deviceShell(serial, ["settings", "put", "system", "accelerometer_rotation", "0"]);
      await deviceShell(serial, ["settings", "put", "system", "user_rotation", String(rotation)]);
    }
    return settleRotation(serial, rotation);
  }

  /**
   * Gives rotation back to the sensor.
   * @param {string} serial
   * @returns {Promise<{ ok: true, rotation: Rotation, display?: DeviceDisplay }>}
   */
  async function rotateAuto(serial) {
    // Undoes what earlier versions of this panel set. Android 12 and later reset it
    // with "default"; Android 10 and 11 know only "enabled" and "disabled".
    for (const value of ["default", "disabled"]) {
      try {
        const out = await deviceShell(serial, ["wm", "fixed-to-user-rotation", value], { timeout: 10 });
        if (!WM_REFUSED_RE.test(out)) break;
      } catch {
        // try the older value, or there is nothing to undo
      }
    }
    try {
      const out = await deviceShell(serial, ["wm", "user-rotation", "free"], { timeout: 10 });
      if (WM_REFUSED_RE.test(out)) throw makeRpcError(out.trim(), "COMMAND_FAILED", 0, false, undefined);
    } catch {
      // the setting below frees it everywhere
    }
    await deviceShell(serial, ["settings", "put", "system", "accelerometer_rotation", "1"]);
    return settleRotation(serial, undefined);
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
      await deviceShell(serial, ["input", "keycombination", "113", "29"]);
      await deviceShell(serial, ["input", "keyevent", "67"]);
      return;
    } catch {
      // fall back below
    }
    await deviceShell(serial, ["input", "keyevent", "KEYCODE_MOVE_END"]);
    await deviceShell(serial, ["input", "keyevent", ...Array.from({ length: 64 }, () => "67")]);
  }

  /**
   * Types `text`; `commit` presses Enter after it.
   * @param {string} serial
   * @param {string} text
   * @param {boolean} [commit]
   * @returns {Promise<void>}
   */
  async function typeText(serial, text, commit) {
    for (const step of escapeInputText(text)) {
      if (step.kind === "key") {
        await deviceShell(serial, ["input", "keyevent", step.keycode]);
      } else {
        // Already escaped for the device shell, which parses it the same either way.
        await deviceShell(serial, ["input", "text", step.text], { raw: true });
      }
    }
    if (commit === true) await deviceShell(serial, ["input", "keyevent", "KEYCODE_ENTER"]);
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
        await deviceShell(serial, ["input", "swipe", String(x), String(y), String(x), String(y), String(clamped)]);
      } else {
        await deviceShell(serial, ["input", "tap", String(x), String(y)]);
      }
      return { ok: true, x, y };
    }
    if (kind === "swipe") {
      const x1 = Math.round(Number(p.x1) || 0);
      const y1 = Math.round(Number(p.y1) || 0);
      const x2 = Math.round(Number(p.x2) || 0);
      const y2 = Math.round(Number(p.y2) || 0);
      const durationMs = Math.round(clampNumber(p.durationMs === undefined ? 250 : p.durationMs, 50, 5000));
      await deviceShell(serial, ["input", "swipe", String(x1), String(y1), String(x2), String(y2), String(durationMs)]);
      return { ok: true };
    }
    if (kind === "longPress" || kind === "long-press" || kind === "longpress") {
      const x = Math.round(Number(p.x) || 0);
      const y = Math.round(Number(p.y) || 0);
      const durationMs = Math.round(clampNumber(p.durationMs === undefined ? 650 : p.durationMs, 400, 5000));
      await deviceShell(serial, ["input", "swipe", String(x), String(y), String(x), String(y), String(durationMs)]);
      return { ok: true };
    }
    if (kind === "type") {
      const text = String(p.text === undefined || p.text === null ? "" : p.text);
      if (p.clear === true) await clearFocusedText(serial);
      await typeText(serial, text, p.commit === true);
      return { ok: true };
    }
    if (kind === "key") {
      await keyEvent(serial, String(p.key || ""), p.count);
      return { ok: true };
    }
    if (kind === "rotate") {
      if (p.orientation === "auto") return rotateAuto(serial);
      if (p.orientation === "landscape") return rotateTo(serial, 1);
      if (p.orientation === "portrait") return rotateTo(serial, 0);
      if (typeof p.rotation === "number" && Number.isFinite(p.rotation)) return rotateTo(serial, p.rotation);
      return rotate(serial, p.direction === "left" ? -1 : 1);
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
    const devices = (await listDevicesRaw(false)) || [];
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
      // A list that could not be read says nothing about whether it is gone.
      if (devices && !devices.some((d) => d.serial === serial)) break;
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
   * The sessions this window has open, those with a device attached first, so the
   * 64-id cap never leaves one of them out: the server keeps those sessions' leases
   * of this bridge's devices from idling out.
   * @returns {string[]}
   */
  function safeSessionIds() {
    /** @type {string[]} */
    const out = activeSessionIds.slice();
    try {
      const ids = env.getSessionIds();
      if (Array.isArray(ids)) {
        for (const id of ids) {
          if (typeof id === "string" && id && !out.includes(id)) out.push(id);
        }
      }
    } catch {
      // the attached sessions alone
    }
    return out.slice(0, 64);
  }

  /**
   * Hears which sessions have a device attached. A change reaches the server with the
   * next heartbeat, which is sent at once.
   * @param {unknown} sessionIds
   */
  function setActiveSessions(sessionIds) {
    /** @type {string[]} */
    const next = [];
    if (Array.isArray(sessionIds)) {
      for (const id of sessionIds) {
        if (typeof id === "string" && id && !next.includes(id)) next.push(id);
      }
    }
    if (next.join("\n") === activeSessionIds.join("\n")) return;
    activeSessionIds = next;
    if (bridge.token && bridge.beatNow) bridge.beatNow();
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
    // One swipe's worth: `steps` repeats it (see the `scroll` command).
    const baseAmount =
      args.amount !== undefined
        ? scale(args.amount, minDim)
        : args.distance !== undefined
          ? scale(args.distance, minDim)
          : minDim * 0.4;
    const amount = Math.max(10, Math.min(minDim * 0.75, baseAmount));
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
        // `steps` swipes of `amount` each (the `input.batch` capability).
        const scroll = await bridgeScrollParams(args, serial);
        const info = displayInfo(serial);
        const x2 = Math.max(0, Math.min(info.width - 1, scroll.x + scroll.dx));
        const y2 = Math.max(0, Math.min(info.height - 1, scroll.y + scroll.dy));
        const steps = Math.round(clampNumber(Number(args.steps) > 0 ? args.steps : 1, 1, SCROLL_STEPS_MAX));
        const swipe = {
          x1: scroll.x,
          y1: scroll.y,
          x2,
          y2,
          durationMs: args.durationMs !== undefined ? args.durationMs : 260,
        };
        // One place in the device's input queue for all of them.
        await serialized(serial, async () => {
          for (let i = 0; i < steps; i += 1) await runInput(serial, "swipe", swipe);
        });
        return { ok: true, result: { ok: true, steps } };
      }
      if (op === "type") {
        return {
          ok: true,
          result: await input(serial, "type", {
            text: String(args.text === undefined || args.text === null ? "" : args.text),
            clear: args.clear === true,
            commit: args.commit === true,
          }),
        };
      }
      if (op === "key") {
        const count = Math.round(clampNumber(Number(args.count) > 0 ? args.count : 1, 1, KEY_BATCH_MAX));
        const result = await input(serial, "key", { key: String(args.key || args.keycode || args.name || ""), count });
        return { ok: true, result: { ...result, count } };
      }
      if (op === "rotate") {
        /** @type {Record<string, any>} */
        const params = {};
        if (args.orientation === "landscape" || args.orientation === "portrait" || args.orientation === "auto") {
          params.orientation = args.orientation;
        } else if (typeof args.rotation === "number" && Number.isFinite(args.rotation)) {
          params.rotation = args.rotation;
        } else {
          params.direction = args.direction === "left" ? "left" : "right";
        }
        // The rotation reads the display itself once it settled: no second probe.
        const turned = await input(serial, "rotate", params);
        return { ok: true, result: turned };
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
   * Answers the server refusing this bridge's credentials, and says whether `err` was
   * such a refusal. Anything else (a timeout, a plain HTTP 401 or 404 from a proxy, a
   * server error) says nothing about the token, which is kept.
   * - "unknown_bridge": the registration expired or the server restarted. Registering
   *   again within a second keeps the device leases the server holds for a bridge
   *   that comes back.
   * - "token_mismatch": another holder (a second window) has this bridge id. It is
   *   left alone until its registration lapses: `retryAfterMs` says when.
   * @param {unknown} err
   * @param {string} tokenUsed The token the refused call presented.
   * @returns {boolean}
   */
  function onBridgeRefused(err, tokenUsed) {
    const reason = bridgeAuthFailure(err);
    if (!reason) return false;
    // A newer registration already replaced the token that was refused.
    if (!tokenUsed || bridge.token !== tokenUsed) return true;
    const now = System.Now();
    bridge.token = "";
    bridge.registered = false;
    bridge.error = errorMessage(err);
    if (reason === "unknown_bridge") {
      const spread = BRIDGE_REREGISTER_MAX_MS - BRIDGE_REREGISTER_MIN_MS;
      bridge.retryAt = now + BRIDGE_REREGISTER_MIN_MS + Math.floor(Math.random() * spread);
    } else {
      const hint = retryAfterHint(err);
      const wait = Math.min(BRIDGE_RETRY_AFTER_MAX_MS, hint > 0 ? hint : BRIDGE_MISMATCH_RETRY_MS);
      bridge.retryAt = now + wait + Math.floor(Math.random() * 1000);
    }
    bump();
    return true;
  }

  /**
   * Reports a command result, retrying transient failures up to three times
   * (0.5 s, 1 s, 1.5 s apart). A refused token stops it: the server failed the
   * command with the registration it belonged to.
   * @param {number} generation
   * @param {BridgeCommand} cmd
   * @param {CommandOutcome} outcome
   * @returns {Promise<void>}
   */
  async function submitBridgeResult(generation, cmd, outcome) {
    const token = bridge.token;
    if (!token) return;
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
        if (onBridgeRefused(err, token)) return;
        if (attempt >= BRIDGE_RESULT_RETRIES || !isTransientError(err)) return;
        await task.wait(0.5 * (attempt + 1));
        if (!bridgeAlive(generation) || bridge.token !== token) return;
      }
    }
  }

  /**
   * The queue a bridge command waits in: commands for one device run in the order
   * they came, commands for different devices side by side.
   * @param {BridgeCommand} cmd
   * @returns {string}
   */
  function bridgeQueueKey(cmd) {
    const op = normalizeOp(cmd && cmd.op);
    if (op.startsWith("avd.") || op.startsWith("wireless.")) return "host";
    const args = cmd && cmd.args && typeof cmd.args === "object" ? cmd.args : {};
    const serial =
      (typeof cmd.deviceSerial === "string" && cmd.deviceSerial.trim()) ||
      (typeof args.deviceSerial === "string" && args.deviceSerial.trim()) ||
      (typeof args.serial === "string" && args.serial.trim()) ||
      "";
    return `device:${serial}`;
  }

  /**
   * Resolves once fewer than `BRIDGE_MAX_CONCURRENT_COMMANDS` commands run.
   * @returns {Promise<void>}
   */
  function bridgeSlot() {
    if (bridgeRunning < BRIDGE_MAX_CONCURRENT_COMMANDS) return Promise.resolve();
    return new Promise((resolve) => {
      bridgeSlotWaiters.push(resolve);
    });
  }

  /**
   * Runs a polled command in its queue and reports its result, without holding up
   * the next poll: a three-minute install on one device never keeps a tap on another
   * waiting, and the heartbeat runs on its own loop either way.
   * @param {number} generation
   * @param {BridgeCommand} cmd
   */
  function runBridgeCommand(generation, cmd) {
    const key = bridgeQueueKey(cmd);
    bridgeRunning += 1;
    const previous = bridgeQueues.get(key) || Promise.resolve();
    const run = previous.then(async () => {
      if (!bridgeAlive(generation)) return;
      const outcome = await executeBridgeCommand(cmd);
      if (!bridgeAlive(generation)) return;
      await submitBridgeResult(generation, cmd, outcome);
    });
    /** @type {Promise<void>} */
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    bridgeQueues.set(key, tail);
    void tail.then(() => {
      if (bridgeQueues.get(key) === tail) bridgeQueues.delete(key);
      bridgeRunning = Math.max(0, bridgeRunning - 1);
      const next = bridgeSlotWaiters.shift();
      if (next) next();
    });
  }

  /**
   * Registers this bridge. The device list is the one known now (a refresh follows
   * in the background), so registering again after the server forgot this bridge
   * takes one round trip instead of a whole adb scan. The token of the last
   * registration goes along: a server that still holds it hands the id over at once.
   * @param {number} generation
   * @returns {Promise<void>}
   */
  async function registerBridge(generation) {
    const lists = lastRefreshAt > 0 ? snapshotLists() : await refresh(true);
    if (!bridgeAlive(generation)) return;
    if (lastRefreshAt > 0) void refresh(false).catch(() => {});
    const res = await env.rpc("bridgeRegister", {
      bridgeId: bridge.bridgeId,
      platform: String(App.Platform || "linux"),
      ...(bridge.lastToken ? { bridgeToken: bridge.lastToken } : {}),
      sessionIDs: safeSessionIds(),
      tools: toolsSummary(),
      devices: lists.devices,
      avds: lists.avds,
      capabilities: BRIDGE_CAPABILITIES.slice(),
    });
    if (!bridgeAlive(generation)) return;
    const token = extractBridgeToken(res);
    if (!token) {
      throw makeRpcError(tr("error.bridgeNoToken"), "COMMAND_FAILED", 0, false, undefined);
    }
    bridge.token = token;
    bridge.lastToken = token;
    bridge.registered = true;
    bridge.retryAt = 0;
    bridge.error = "";
    bump();
    // The server may have missed metadata changes while this bridge was away.
    for (const record of cachedDevices) {
      if (metadataBySerial.has(record.serial)) announceToServer(record.serial);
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
          await task.wait(Math.min(1, waitMs / 1000));
          continue;
        }
        try {
          await registerBridge(generation);
          if (!bridgeAlive(generation)) return;
          backoff = 500;
        } catch (err) {
          if (!bridgeAlive(generation)) return;
          bridge.registered = false;
          bridge.error = errorMessage(err);
          if (bridgeAuthFailure(err) === "token_mismatch") {
            // Another holder has this id: wait until its registration may lapse.
            const hint = retryAfterHint(err);
            const wait = Math.min(BRIDGE_RETRY_AFTER_MAX_MS, hint > 0 ? hint : BRIDGE_MISMATCH_RETRY_MS);
            bridge.retryAt = System.Now() + wait + Math.floor(Math.random() * 1000);
          } else {
            bridge.retryAt = System.Now() + Math.min(10000, backoff) * (0.75 + Math.random() * 0.5);
            backoff = Math.min(10000, backoff * 2);
          }
          bump();
        }
        continue;
      }
      await bridgeSlot();
      if (!bridgeAlive(generation)) return;
      const tokenUsed = bridge.token;
      if (!tokenUsed) continue;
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
          if (System.Now() - pollStartedAt < 150) await task.wait(0.15);
          continue;
        }
        runBridgeCommand(generation, cmd);
      } catch (err) {
        if (!bridgeAlive(generation)) return;
        if (onBridgeRefused(err, tokenUsed)) continue;
        if (errorCode(err) === "BRIDGE_OFFLINE") {
          // The registration this poll waited on ended; the next call says why.
          await task.wait(0.2);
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
   * Waits up to `seconds`, or until `bridge.beatNow()` asks for a heartbeat at once.
   * @param {number} seconds
   * @returns {Promise<void>}
   */
  function waitForBeat(seconds) {
    return new Promise((resolve) => {
      let done = false;
      /** @type {() => void} */
      let cancel = () => {};
      const finish = () => {
        if (done) return;
        done = true;
        if (bridge.beatNow === finish) bridge.beatNow = null;
        cancel();
        resolve();
      };
      cancel = later(seconds * 1000, finish);
      bridge.beatNow = finish;
    });
  }

  /**
   * Heartbeats every 5 s with the device list known now, then refreshes that list in
   * the background, so a slow adb can never push a heartbeat past the server's 20 s
   * TTL. A heartbeat that hangs is given up after 8 s, so the next one is never late.
   * @param {number} generation
   */
  async function bridgeHeartbeatLoop(generation) {
    let lastRefreshKick = 0;
    while (bridgeAlive(generation)) {
      await waitForBeat(BRIDGE_HEARTBEAT_SECONDS);
      if (!bridgeAlive(generation)) return;
      const token = bridge.token;
      if (!token) continue;
      try {
        await env.rpc(
          "bridgeHeartbeat",
          {
            bridgeId: bridge.bridgeId,
            bridgeToken: token,
            sessionIDs: safeSessionIds(),
            devices: cachedDevices.slice(),
            avds: cachedAvds.slice(),
          },
          { timeoutMs: BRIDGE_HEARTBEAT_TIMEOUT_MS },
        );
      } catch (err) {
        if (!bridgeAlive(generation)) return;
        onBridgeRefused(err, token);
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
    const generation = ++bridge.generation;
    const pollHandle = task.spawn(() => bridgePollLoop(generation));
    const heartbeatHandle = task.spawn(() => bridgeHeartbeatLoop(generation));
    bridge.pollHandle = pollHandle;
    bridge.heartbeatHandle = heartbeatHandle;
    bump();
  }

  /**
   * Stops the bridge. `unregister` tells the server it is gone; `keepLeases` asks the
   * server to hold its device leases for the reconnect grace window, for a window
   * that reloads and registers again in a moment.
   * @param {boolean} unregister
   * @param {boolean} [keepLeases]
   */
  function stopBridge(unregister, keepLeases) {
    if (!bridge.running && !bridge.token) return;
    bridge.generation += 1;
    bridge.running = false;
    for (const handle of [bridge.pollHandle, bridge.heartbeatHandle]) {
      if (!handle) continue;
      try {
        task.cancel(handle);
      } catch {
        // already finished
      }
    }
    bridge.pollHandle = null;
    bridge.heartbeatHandle = null;
    if (bridge.beatNow) bridge.beatNow();
    bridge.beatNow = null;
    // Commands waiting for a slot belong to the old generation, which ignores them.
    for (const wake of bridgeSlotWaiters.splice(0)) wake();
    const token = bridge.token;
    const bridgeId = bridge.bridgeId;
    bridge.token = "";
    bridge.lastToken = "";
    bridge.registered = false;
    bridge.retryAt = 0;
    if (token && unregister !== false) {
      void env
        .rpc("bridgeUnregister", { bridgeId, bridgeToken: token, ...(keepLeases === true ? { keepLeases: true } : {}) })
        .catch(() => {});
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
    const token = bridge.token;
    if (!token || !bridge.bridgeId) return;
    const payload = { ...data, bridgeId: bridge.bridgeId, bridgeToken: token };
    void env.rpc("bridgeEvent", payload).catch((/** @type {unknown} */ err) => {
      onBridgeRefused(err, token);
    });
  }

  function dispose() {
    if (disposed) return;
    // A window that goes away may be reloading: the server holds its leases a moment.
    stopBridge(true, true);
    disposed = true;
    for (const cap of Array.from(activeCaptures)) {
      try {
        cap.kill();
      } catch {
        // already exited
      }
    }
    activeCaptures.clear();
    for (const stream of Array.from(activeStreams)) {
      try {
        stream.stop();
      } catch {
        // already stopped
      }
    }
    activeStreams.clear();
    for (const watch of Array.from(displayWatches.values())) {
      watch.users = 1;
      unwatchDisplay(watch.serial);
    }
    for (const serial of Array.from(shellSessions.keys())) closeShell(serial);
    for (const handle of Array.from(liveProcesses)) killProcess(handle);
    inputQueues.clear();
    reprobes.clear();
    bridgeQueues.clear();
  }

  return {
    configure,
    refreshTools,
    refresh,
    reprobe,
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
    setActiveSessions,
    startBridge,
    stopBridge,
    startStream,
    startCapture,
    captureFrame,
    input,
    rotate,
    rotateTo,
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
