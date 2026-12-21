import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface FakeDisplayState {
  physicalWidth: number;
  physicalHeight: number;
  overrideWidth?: number | null;
  overrideHeight?: number | null;
  physicalDensity: number;
  overrideDensity?: number | null;
  rotation?: number;
  /** SurfaceFlinger ID of the panel (`uniqueId "local:<id>"`); a realistic default when unset. */
  physicalDisplayId?: string | null;
}

/**
 * One logical display listed by `cmd display get-displays` / `dumpsys display`.
 * `width`/`height` are the panel's natural (rotation 0) size.
 */
export interface FakeListedDisplay {
  id?: number;
  /** null: no local panel (virtual/overlay display). */
  physicalId?: string | null;
  name?: string;
  type?: "INTERNAL" | "EXTERNAL" | "VIRTUAL" | "OVERLAY" | "WIFI" | string;
  width?: number;
  height?: number;
  density?: number;
  rotation?: number;
  state?: "ON" | "OFF" | "DOZE" | "DOZE_SUSPEND" | string;
}

/** Fake `screenrecord` streaming behaviour (device fields win over state fields). */
export interface FakeScreenrecordOptions {
  /** Silence before the first bytes. */
  screenrecordDelayMs?: number | null;
  /** Coded pictures sent before going quiet (0: codec configuration only); null: forever. */
  screenrecordFrames?: number | null;
  /** Send no bytes at all but stay alive. */
  screenrecordSilent?: boolean | null;
  /** Interval between pictures (default 100 ms). */
  screenrecordIntervalMs?: number | null;
  /** `screenrecord --help`: "unlimited" (default, documents `--time-limit 0`), "limited" or "binary". */
  screenrecordHelp?: "unlimited" | "limited" | "binary" | null;
  /** A build before Android 10: `--display-id` is an unknown option. */
  screenrecordNoDisplayId?: boolean | null;
}

export interface FakeBatteryState {
  level: number;
  scale?: number;
  status?: "charging" | "discharging" | "not-charging" | "full" | "unknown" | number;
  temperatureC?: number;
}

export interface FakeForegroundState {
  packageName: string;
  activity?: string;
  component?: string;
}

export interface FakeDeviceState extends FakeScreenrecordOptions {
  serial: string;
  /** Replaces the default single built-in display in `cmd display get-displays` / `dumpsys display`. */
  displays?: FakeListedDisplay[];
  physicalDisplayId?: string | null;
  /** `cmd display get-displays` is missing (Android 12 and older). */
  getDisplaysUnsupported?: boolean | null;
  state?: string;
  kind?: "physical" | "emulator";
  type?: "physical" | "emulator" | string;
  isEmulator?: boolean;
  connection?: string;
  model?: string;
  manufacturer?: string;
  androidRelease?: string;
  androidVersion?: string;
  sdkInt?: number;
  sdk?: number;
  abi?: string;
  product?: string;
  device?: string;
  transportId?: string | number;
  usb?: string;
  avdName?: string;
  avd?: string;
  width?: number;
  height?: number;
  density?: number;
  overrideWidth?: number | null;
  overrideHeight?: number | null;
  overrideDensity?: number | null;
  rotation?: number;
  display?: Partial<FakeDisplayState>;
  screenshot?: {
    pngBase64?: string;
    width?: number;
    height?: number;
    warning?: string | null;
    rawScreencapHex?: string;
  };
  uiautomator?: {
    xml?: string;
    hierarchy?: string;
    failure?: string | boolean | null;
    exitCode?: number;
    stderr?: string;
    delayMs?: number;
    notice?: boolean;
  };
  battery?: Partial<FakeBatteryState>;
  foreground?: FakeForegroundState | null;
  screenOn?: boolean;
  bootCompleted?: boolean;
  darkMode?: boolean;
  props?: Record<string, string>;
  dumpsys?: Record<string, string>;
  logcat?: string | string[];
  crashLogcat?: string | string[];
  uiXml?: string;
  uiHierarchy?: string;
  uiFailure?: string | boolean | null;
  uiautomatorFailure?: string | boolean | null;
  uiError?: string | boolean | null;
  uiExitCode?: number;
  uiStderr?: string;
  uiDelayMs?: number;
  uiNotice?: boolean;
  pngBase64?: string;
  screenshotBase64?: string;
  pngWidth?: number;
  pngHeight?: number;
  screenshotWidth?: number;
  screenshotHeight?: number;
  pngWarning?: string | null;
  screenshotWarning?: string | null;
  rawScreencapHex?: string;
  screencapFailure?: string | boolean | null;
  installFailure?: string | boolean | null;
  amFailure?: string | boolean | null;
  pid?: number;
}

export interface FakeAvdState {
  name: string;
  apiLevel?: number;
  target?: string;
  deviceProfile?: string;
  abi?: string;
  tag?: string;
  tagDisplay?: string;
  manufacturer?: string;
  state?: "stopped" | "booting" | "running" | string;
  serial?: string;
  width?: number;
  height?: number;
  density?: number;
  display?: Partial<FakeDisplayState>;
  model?: string;
  androidRelease?: string;
  product?: string;
  device?: string;
  config?: Record<string, string>;
  snapshot?: boolean;
  protected?: boolean;
  error?: string;
}

export interface FakeApkInfo {
  packageName?: string;
  package?: string;
  launchableActivity?: string;
  activity?: string;
  versionName?: string;
  versionCode?: string | number;
  label?: string;
  minSdk?: number;
  targetSdk?: number;
  compileSdk?: number;
}

export interface FakeApkOptions extends FakeApkInfo {
  mtimeMs?: number;
  sizeBytes?: number;
}

export interface FakeAndroidState extends FakeScreenrecordOptions {
  devices: FakeDeviceState[];
  displays?: FakeListedDisplay[];
  getDisplaysUnsupported?: boolean | null;
  /** Fake ffmpeg emits one JPEG per H.264 picture on stdin (nothing for config/AUD only) instead of on a timer. */
  ffmpegFramesFromInput?: boolean | null;
  avds: FakeAvdState[];
  display: FakeDisplayState;
  battery: FakeBatteryState;
  foreground: FakeForegroundState | null;
  screenOn: boolean;
  bootCompleted: boolean;
  darkMode: boolean;
  props?: Record<string, string>;
  dumpsys?: Record<string, string>;
  uiXml: string;
  uiHierarchy?: string;
  ui?: string;
  hierarchy?: string;
  uiautomator?: {
    xml?: string;
    hierarchy?: string;
    failure?: string | boolean | null;
    exitCode?: number;
    stderr?: string;
    delayMs?: number;
    notice?: boolean;
  };
  uiFailure?: string | boolean | null;
  uiautomatorFailure?: string | boolean | null;
  uiError?: string | boolean | null;
  uiDumpFailure?: string | boolean | null;
  uiExitCode?: number;
  uiStderr?: string;
  uiDelayMs?: number;
  uiNotice?: boolean;
  uiDumpedPath?: string;
  files: Record<string, string>;
  filesBase64: Record<string, string>;
  pngBase64?: string | null;
  screenshotBase64?: string | null;
  pngWidth?: number;
  pngHeight?: number;
  screenshotWidth?: number;
  screenshotHeight?: number;
  pngWarning?: string | null;
  pngPrefix?: string | null;
  screenshotWarning?: string | null;
  screencapWarning?: string | null;
  rawScreencapHex?: string | null;
  rawScreencapBase64?: string | null;
  screenshot?: {
    pngBase64?: string | null;
    width?: number;
    height?: number;
    warning?: string | null;
    rawScreencapHex?: string | null;
  };
  screencapFailure?: string | boolean | null;
  logcat:
    | string
    | string[]
    | {
        main?: string | string[];
        crash?: string | string[];
        system?: string | string[];
      };
  crashLogcat: string | string[];
  crashBuffer?: string | string[];
  logcatCrash?: string | string[];
  aapt2Badging?: string | Record<string, string | FakeApkInfo> | null;
  aaptBadging?: string | Record<string, string | FakeApkInfo> | null;
  apkBadging?: string | Record<string, string | FakeApkInfo> | null;
  badging?: string | Record<string, string | FakeApkInfo> | null;
  apkInfo?: Record<string, string | FakeApkInfo>;
  apkMetadata: Record<string, FakeApkInfo>;
  installedPackages: string[];
  aapt2Failure?: string | boolean | null;
  avdmanagerFailure?: string | boolean | null;
  emulatorFailure?: string | boolean | null;
  installFailure?: string | boolean | null;
  amFailure?: string | boolean | null;
  bootDelayMs?: number;
  emulator?: {
    bootDelayMs?: number;
    failure?: string | boolean | null;
  };
  ffmpegCapabilities?: {
    h264Decode?: boolean;
    mjpegEncode?: boolean;
    rawvideoDemux?: boolean;
  };
  ffmpegCaps?: {
    h264Decode?: boolean;
    mjpegEncode?: boolean;
    rawvideoDemux?: boolean;
  };
  ffmpegIntervalMs?: number;
  ffmpegMaxFrames?: number | null;
  ffmpegWidth?: number | null;
  ffmpegHeight?: number | null;
  wirelessPairFailure?: string | boolean | null;
  wirelessConnectFailure?: string | boolean | null;
  pairingCode?: string | null;
  mdnsServices?: string[];
  snapshots?: Record<string, string[]>;
  [key: string]: unknown;
}

export interface FakeCommandLogEntry {
  ts: number;
  tool: string;
  argv: string[];
  args: string[];
  cwd: string;
}

export type DeepPartial<T> = T extends ReadonlyArray<infer U>
  ? Array<DeepPartial<U>>
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> | null }
    : T;

export interface FakeAndroidEnv {
  readonly rootDir: string;
  readonly sdkRoot: string;
  readonly adbPath: string;
  readonly emulatorPath: string;
  readonly aapt2Path: string;
  readonly avdmanagerPath: string;
  readonly ffmpegPath: string;
  readonly avdHome: string;
  readonly statePath: string;
  readonly logPath: string;
  readonly sdkEnv: {
    readonly ANDROID_HOME: string;
    readonly ANDROID_SDK_ROOT: string;
    readonly ANDROID_AVD_HOME: string;
  };
  setState(patch: DeepPartial<FakeAndroidState>): FakeAndroidState;
  getState(): FakeAndroidState;
  getLog(): FakeCommandLogEntry[];
  createFakeApk(dir: string, relPath: string, options?: FakeApkOptions): string;
  cleanup(): void;
}

// ---------------------------------------------------------------------------
// Defaults (generic, personal-data-free)
// ---------------------------------------------------------------------------

const DEFAULT_UI_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Hello Android" resource-id="com.example.app:id/title" class="android.widget.TextView" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[80,200][1000,320]" />
    <node index="1" text="Continue" resource-id="com.example.app:id/continue" class="android.widget.Button" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[80,400][1000,560]" />
    <node index="2" text="" resource-id="com.example.app:id/password" class="android.widget.EditText" package="com.example.app" content-desc="Password" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="true" selected="false" bounds="[80,600][1000,760]" />
  </node>
</hierarchy>`;

const DEFAULT_LOGCAT = `01-15 12:34:50.100  1200  1200 I ActivityManager: Start proc 4321:com.example.app/u0a101 for activity com.example.app/.MainActivity
01-15 12:34:51.200  4321  4321 I ExampleApp: App started
01-15 12:34:52.300  4321  4321 W ExampleApp: Slow frame detected (16ms)`;

const DEFAULT_CRASH_LOGCAT = `01-15 12:35:10.456  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main
01-15 12:35:10.456  4321  4321 E AndroidRuntime: Process: com.example.app, PID: 4321
01-15 12:35:10.456  4321  4321 E AndroidRuntime: java.lang.IllegalStateException: Example crash
01-15 12:35:10.456  4321  4321 E AndroidRuntime: \tat com.example.app.MainActivity.onCreate(MainActivity.kt:42)
01-15 12:35:10.456  4321  4321 E AndroidRuntime: \tat android.app.Activity.performCreate(Activity.java:8591)`;

function createDefaultState(): FakeAndroidState {
  return {
    devices: [],
    avds: [
      {
        name: "Pixel_8_API_35",
        apiLevel: 35,
        target: "android-35",
        deviceProfile: "pixel_8",
        abi: "x86_64",
        state: "stopped",
        width: 1080,
        height: 2400,
        density: 420,
      },
    ],
    display: {
      physicalWidth: 1080,
      physicalHeight: 2400,
      physicalDensity: 420,
      rotation: 0,
    },
    battery: { level: 87, status: "charging", temperatureC: 29.5, scale: 100 },
    foreground: { packageName: "com.example.app", activity: ".MainActivity" },
    screenOn: true,
    bootCompleted: true,
    darkMode: false,
    uiXml: DEFAULT_UI_XML,
    uiFailure: null,
    uiExitCode: 1,
    uiStderr: undefined,
    uiDelayMs: 0,
    uiNotice: true,
    files: {},
    filesBase64: {},
    pngBase64: null,
    pngWidth: 1,
    pngHeight: 1,
    pngWarning: null,
    rawScreencapHex: null,
    screencapFailure: null,
    logcat: DEFAULT_LOGCAT,
    crashLogcat: DEFAULT_CRASH_LOGCAT,
    aapt2Badging: null,
    apkMetadata: {},
    installedPackages: [],
    aapt2Failure: null,
    avdmanagerFailure: null,
    emulatorFailure: null,
    installFailure: null,
    amFailure: null,
    bootDelayMs: 0,
    ffmpegCapabilities: { h264Decode: true, mjpegEncode: true, rawvideoDemux: true },
    ffmpegIntervalMs: 50,
    ffmpegMaxFrames: null,
    ffmpegWidth: null,
    ffmpegHeight: null,
    wirelessPairFailure: null,
    wirelessConnectFailure: null,
    pairingCode: null,
    mdnsServices: [],
    snapshots: {},
  };
}

// ---------------------------------------------------------------------------
// Node-backed shim runtime (written to <temp>/shims/runtime.cjs)
// ---------------------------------------------------------------------------

const RUNTIME_SOURCE = String.raw`"use strict";
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const ROOT = path.dirname(__dirname);
const STATE_PATH = path.join(ROOT, "state.json");
const LOG_PATH = path.join(ROOT, "commands.jsonl");
const AVD_HOME = path.join(ROOT, "avd");

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (err) {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function appendLog(tool, argv) {
  try {
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
    const entry = { ts: Date.now(), tool: tool, argv: argv, args: argv, cwd: process.cwd() };
    fs.appendFileSync(LOG_PATH, JSON.stringify(entry) + "\n");
  } catch (err) {}
}

function readRawState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch (err) {
    return null;
  }
}

function writeRawState(state) {
  const text = JSON.stringify(state, null, 2);
  const tmp = STATE_PATH + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
  try {
    fs.writeFileSync(tmp, text);
    try {
      fs.renameSync(tmp, STATE_PATH);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (e) {}
      fs.writeFileSync(STATE_PATH, text);
    }
  } catch (err) {
    try { fs.writeFileSync(STATE_PATH, text); } catch (e) {}
  }
}

function acquireLock() {
  const lockPath = STATE_PATH + ".lock";
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return lockPath;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      if (Date.now() > deadline) {
        try { fs.unlinkSync(lockPath); } catch (e) {}
        continue;
      }
      sleepSync(5 + Math.floor(Math.random() * 10));
    }
  }
}

function withState(fn) {
  const lockPath = acquireLock();
  try {
    const state = readRawState();
    if (!state) throw new Error("Fake Android state missing");
    const result = fn(state);
    writeRawState(state);
    return result;
  } finally {
    try { fs.unlinkSync(lockPath); } catch (e) {}
  }
}

function isPidAlive(pid) {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === "EPERM");
  }
}

function pruneDeadDevices(state) {
  let changed = false;
  if (!Array.isArray(state.devices)) return false;
  const kept = [];
  for (const dev of state.devices) {
    if (dev && typeof dev.pid === "number" && !isPidAlive(dev.pid)) {
      changed = true;
      if (Array.isArray(state.avds)) {
        for (const avd of state.avds) {
          if (avd && avd.name === dev.avdName && (avd.state === "running" || avd.state === "booting")) {
            avd.state = "stopped";
            delete avd.serial;
          }
        }
      }
      continue;
    }
    kept.push(dev);
  }
  state.devices = kept;
  return changed;
}

function loadState() {
  const state = readRawState();
  if (!state) throw new Error("Fake Android state missing");
  let stale = false;
  if (Array.isArray(state.devices)) {
    for (const dev of state.devices) {
      if (dev && typeof dev.pid === "number" && !isPidAlive(dev.pid)) {
        stale = true;
        break;
      }
    }
  }
  if (!stale) return state;
  return withState(function (s) {
    pruneDeadDevices(s);
    return s;
  });
}

function writeStdout(data) {
  if (Buffer.isBuffer(data)) process.stdout.write(data);
  else if (typeof data === "string" && data.length > 0) process.stdout.write(data);
}

function writeStderr(data) {
  if (Buffer.isBuffer(data)) process.stderr.write(data);
  else if (typeof data === "string" && data.length > 0) process.stderr.write(data);
}

function emitResult(result) {
  if (!result) return;
  if (result.stderr) writeStderr(result.stderr);
  if (result.stdout !== undefined && result.stdout !== null) writeStdout(result.stdout);
  process.exitCode = typeof result.code === "number" ? result.code : 0;
}

function hasOwn(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeDeviceState(raw) {
  const s = String(raw == null ? "device" : raw).trim().toLowerCase();
  if (s === "no-permissions" || s === "no permissions" || s === "no_permissions") return "no permissions";
  return s || "device";
}

function deviceKind(dev) {
  if (dev && (dev.kind === "emulator" || dev.kind === "physical")) return dev.kind;
  if (dev && (dev.type === "emulator" || dev.type === "physical")) return dev.type;
  if (dev && dev.isEmulator === true) return "emulator";
  if (dev && dev.isEmulator === false) return "physical";
  const serial = String((dev && dev.serial) || "");
  if (serial.indexOf("emulator-") === 0) return "emulator";
  if (dev && dev.connection === "emulator") return "emulator";
  return "physical";
}

function deviceConnection(dev) {
  if (dev && dev.connection) return String(dev.connection);
  const serial = String((dev && dev.serial) || "");
  if (serial.indexOf("emulator-") === 0) return "emulator";
  if (serial.indexOf("._adb-tls-") >= 0 || serial.indexOf("._tcp") >= 0) return "mdns";
  if (/^\[[0-9a-fA-F:%]+\]:\d+$/.test(serial) || /^[^:\s]+:\d+$/.test(serial)) return "network";
  return "usb";
}

function deviceDefaults(dev, state) {
  const emu = deviceKind(dev) === "emulator";
  return {
    model: (dev && dev.model) || "Pixel 8",
    manufacturer: (dev && dev.manufacturer) || "Google",
    androidRelease: (dev && (dev.androidRelease || dev.androidVersion)) || "15",
    sdkInt: dev && dev.sdkInt != null ? dev.sdkInt : (dev && dev.sdk != null ? dev.sdk : 35),
    abi: (dev && dev.abi) || (emu ? "x86_64" : "arm64-v8a"),
    product: (dev && dev.product) || (emu ? "sdk_gphone64_x86_64" : "pixel_8"),
    device: (dev && dev.device) || (emu ? "emu64xa" : "pixel_8"),
  };
}

function mergeDisplay(base, over) {
  const b = base && typeof base === "object" ? base : {};
  const o = over && typeof over === "object" ? over : {};
  function pick(key, fallback) {
    if (hasOwn(o, key)) return o[key];
    if (hasOwn(b, key)) return b[key];
    return fallback;
  }
  const physicalWidth = pick("physicalWidth", 1080);
  const physicalHeight = pick("physicalHeight", 2400);
  const physicalDensity = pick("physicalDensity", 420);
  const overrideWidth = pick("overrideWidth", null);
  const overrideHeight = pick("overrideHeight", null);
  const overrideDensity = pick("overrideDensity", null);
  const rotation = pick("rotation", 0);
  const physicalDisplayId = pick("physicalDisplayId", null);
  return {
    physicalWidth: Number(physicalWidth) || 1080,
    physicalHeight: Number(physicalHeight) || 2400,
    physicalDensity: Number(physicalDensity) || 420,
    overrideWidth: overrideWidth == null ? null : Number(overrideWidth),
    overrideHeight: overrideHeight == null ? null : Number(overrideHeight),
    overrideDensity: overrideDensity == null ? null : Number(overrideDensity),
    rotation: Number(rotation) || 0,
    physicalDisplayId: physicalDisplayId == null ? null : String(physicalDisplayId),
  };
}

/** SurfaceFlinger ID of the built-in panel when a test names none. */
const DEFAULT_PHYSICAL_DISPLAY_ID = "4619827259835644672";

/**
 * The logical displays the fake device lists in "cmd display get-displays" and
 * "dumpsys display". A device or state "displays" array replaces the default:
 * one built-in display (logical id 0) showing effectiveDisplay().
 */
function listedDisplays(state, dev) {
  const custom = dev && Array.isArray(dev.displays) ? dev.displays : (state && Array.isArray(state.displays) ? state.displays : null);
  const screenOn = dev && dev.screenOn != null ? dev.screenOn : (state && state.screenOn != null ? state.screenOn : true);
  if (custom) {
    return custom.filter(function (d) { return d && typeof d === "object"; }).map(function (d, index) {
      const rotation = Number(d.rotation) || 0;
      let width = Number(d.width) || 1080;
      let height = Number(d.height) || 2400;
      // width/height are the panel's natural size; DisplayInfo reports the rotated one.
      if (rotation === 1 || rotation === 3) { const t = width; width = height; height = t; }
      return {
        id: d.id != null ? Number(d.id) : index,
        physicalId: d.physicalId === null ? null : (d.physicalId != null ? String(d.physicalId) : (d.type === "VIRTUAL" ? null : DEFAULT_PHYSICAL_DISPLAY_ID)),
        name: d.name || (d.type === "VIRTUAL" ? "Virtual Display" : "Built-in Screen"),
        type: d.type || "INTERNAL",
        width: width,
        height: height,
        naturalWidth: Number(d.width) || 1080,
        naturalHeight: Number(d.height) || 2400,
        density: Number(d.density) || 420,
        rotation: rotation,
        state: d.state || (screenOn ? "ON" : "OFF"),
      };
    });
  }
  const disp = effectiveDisplay(state, dev);
  const naturalWidth = disp.overrideWidth != null ? disp.overrideWidth : disp.physicalWidth;
  const naturalHeight = disp.overrideHeight != null ? disp.overrideHeight : disp.physicalHeight;
  const odd = disp.rotation === 1 || disp.rotation === 3;
  const physicalId = disp.physicalDisplayId != null
    ? disp.physicalDisplayId
    : (dev && dev.physicalDisplayId != null ? String(dev.physicalDisplayId) : DEFAULT_PHYSICAL_DISPLAY_ID);
  return [{
    id: 0,
    physicalId: physicalId,
    name: "Built-in Screen",
    type: "INTERNAL",
    width: odd ? naturalHeight : naturalWidth,
    height: odd ? naturalWidth : naturalHeight,
    naturalWidth: naturalWidth,
    naturalHeight: naturalHeight,
    density: disp.overrideDensity != null ? disp.overrideDensity : disp.physicalDensity,
    rotation: disp.rotation,
    state: screenOn ? "ON" : "OFF",
  }];
}

/** One DisplayInfo{...} as Android 14 prints it (fields abridged, order kept). */
function formatDisplayInfo(d, opts) {
  const natural = opts && opts.natural;
  const width = natural ? d.naturalWidth : d.width;
  const height = natural ? d.naturalHeight : d.height;
  const rotation = natural ? 0 : d.rotation;
  const fields = [
    "\"" + d.name + "\"",
    "displayId " + d.id,
    "displayGroupId 0",
    "FLAG_SECURE, FLAG_SUPPORTS_PROTECTED_BUFFERS, FLAG_TRUSTED",
    "real " + width + " x " + height,
    "largest app " + Math.max(width, height) + " x " + Math.max(width, height),
    "smallest app " + Math.min(width, height) + " x " + Math.min(width, height),
    "appVsyncOff 7500000",
    "presDeadline 11666666",
    "mode 1",
    "defaultMode 1",
    "modes [{id=1, width=" + d.naturalWidth + ", height=" + d.naturalHeight + ", fps=60.000004, vsync=60.000004, synthetic=false}]",
    "rotation " + rotation,
    "state " + d.state,
    "committedState " + d.state,
    "type " + d.type,
  ];
  if (d.physicalId != null) fields.push("uniqueId \"local:" + d.physicalId + "\"");
  else fields.push("uniqueId \"virtual:com.example.app," + d.id + "\"");
  fields.push(
    "app " + width + " x " + height,
    "density " + d.density + " (" + d.density + ".0 x " + d.density + ".0) dpi",
    "layerStack " + d.id,
    "colorMode 0",
    "installOrientation ORIENTATION_0"
  );
  return "DisplayInfo{" + fields.join(", ") + "}";
}

function cmdDisplay(state, dev, args) {
  const unsupported = dev && dev.getDisplaysUnsupported != null ? dev.getDisplaysUnsupported : state.getDisplaysUnsupported;
  if (args[0] === "get-displays") {
    if (unsupported) return { code: 255, stderr: "Unknown command: get-displays\n" };
    const lines = ["Displays:"];
    for (const d of listedDisplays(state, dev)) lines.push("  Display id " + d.id + ": " + formatDisplayInfo(d));
    return { code: 0, stdout: lines.join("\n") + "\n" };
  }
  return { code: 255, stderr: "Unknown command: " + (args[0] || "") + "\n" };
}

function effectiveDisplay(state, dev) {
  const base = state && state.display && typeof state.display === "object" ? state.display : {};
  let over = dev && dev.display && typeof dev.display === "object" ? dev.display : {};
  if (dev && (!dev.display || typeof dev.display !== "object")) {
    const fallback = {};
    if (dev.width != null) fallback.physicalWidth = dev.width;
    if (dev.height != null) fallback.physicalHeight = dev.height;
    if (dev.density != null) fallback.physicalDensity = dev.density;
    if (dev.overrideWidth != null) fallback.overrideWidth = dev.overrideWidth;
    if (dev.overrideHeight != null) fallback.overrideHeight = dev.overrideHeight;
    if (dev.overrideDensity != null) fallback.overrideDensity = dev.overrideDensity;
    if (dev.rotation != null) fallback.rotation = dev.rotation;
    over = fallback;
  }
  return mergeDisplay(base, over);
}

function updateDisplay(state, dev, updater) {
  if (dev && dev.display && typeof dev.display === "object") {
    updater(dev.display);
    return;
  }
  if (!state.display || typeof state.display !== "object") state.display = {};
  updater(state.display);
}

function resetDisplayKeys(state, dev, keys) {
  const target = findDevice(state, dev.serial);
  if (target && target.display && typeof target.display === "object") {
    for (const key of keys) target.display[key] = null;
    return;
  }
  if (!state.display || typeof state.display !== "object") state.display = {};
  for (const key of keys) delete state.display[key];
}

function findDevice(state, serial) {
  const list = Array.isArray(state.devices) ? state.devices : [];
  if (serial) return list.find(function (d) { return d && d.serial === serial; });
  return list.length === 1 ? list[0] : undefined;
}

function selectDevice(state, opts) {
  const list = Array.isArray(state.devices) ? state.devices : [];
  if (opts.serial) {
    const found = list.find(function (d) { return d && d.serial === opts.serial; });
    if (!found) return { error: "adb: device '" + opts.serial + "' not found", code: 1 };
    return { device: found };
  }
  if (opts.usb) {
    const found = list.find(function (d) { return d && deviceConnection(d) !== "emulator"; });
    if (!found) return { error: "adb: no devices/emulators found", code: 1 };
    return { device: found };
  }
  if (opts.emulator) {
    const found = list.find(function (d) { return d && deviceConnection(d) === "emulator"; });
    if (!found) return { error: "adb: no devices/emulators found", code: 1 };
    return { device: found };
  }
  if (list.length === 0) return { error: "adb: no devices/emulators found", code: 1 };
  if (list.length > 1) return { error: "adb: more than one device/emulator", code: 1 };
  return { device: list[0] };
}

function deviceUsableError(dev) {
  const st = normalizeDeviceState(dev.state);
  if (st === "device") return null;
  if (st === "unauthorized") {
    return {
      code: 1,
      stderr: "adb: device unauthorized.\nThis adb server's $ADB_VENDOR_KEYS is not set\nTry 'adb kill-server' if that seems wrong.\nOtherwise check for a confirmation dialog on your device.\n"
    };
  }
  if (st === "offline") return { code: 1, stderr: "error: device offline\n" };
  if (st === "no permissions") {
    return { code: 1, stderr: "adb: error: insufficient permissions for device '" + dev.serial + "': user in plugdev group; are your udev rules wrong?\n" };
  }
  if (st === "authorizing" || st === "connecting") return { code: 1, stderr: "error: device offline\n" };
  return { code: 1, stderr: "adb: device '" + dev.serial + "' not found\n" };
}

function formatAdbDevices(state, long) {
  const lines = ["List of devices attached"];
  const devices = Array.isArray(state.devices) ? state.devices : [];
  for (let i = 0; i < devices.length; i++) {
    const dev = devices[i];
    if (!dev || !dev.serial) continue;
    const serial = String(dev.serial);
    const rawState = normalizeDeviceState(dev.state);
    if (!long) {
      lines.push(serial + "\t" + rawState);
      continue;
    }
    const defaults = deviceDefaults(dev, state);
    const conn = deviceConnection(dev);
    const extras = [];
    extras.push("product:" + defaults.product);
    extras.push("model:" + String(defaults.model).replace(/\s+/g, "_"));
    extras.push("device:" + defaults.device);
    if (conn === "usb" || rawState === "no permissions") {
      extras.push("usb:" + (dev.usb || "1-1"));
    }
    extras.push("transport_id:" + (dev.transportId != null ? dev.transportId : String(i + 1)));
    let line = serial + "\t" + rawState;
    if (rawState === "no permissions") line += " (user in plugdev group; are your udev rules wrong?)";
    line += " " + extras.join(" ");
    lines.push(line);
  }
  return lines.join("\n") + "\n";
}

function tokenizeShell(line) {
  const out = [];
  let cur = "";
  let quote = null;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === "\\" && quote === '"' && i + 1 < line.length) { cur += line[++i]; continue; }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; has = true; continue; }
    if (ch === "\\" && i + 1 < line.length) { cur += line[++i]; has = true; continue; }
    if (/\s/.test(ch)) {
      if (cur.length > 0 || has) { out.push(cur); cur = ""; has = false; }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (cur.length > 0 || has) out.push(cur);
  return out;
}

function shellTokens(args) {
  if (args.length === 1) return tokenizeShell(args[0]);
  return args;
}

function releaseForApi(api) {
  switch (Number(api)) {
    case 35: return "15";
    case 34: return "14";
    case 33: return "13";
    case 32: return "12";
    case 31: return "12";
    case 30: return "11";
    case 29: return "10";
    case 28: return "9";
    default: return "15";
  }
}

// ---------------------------------------------------------------------------
// CRC32 / PNG / JPEG / ZIP helpers
// ---------------------------------------------------------------------------

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(width, height) {
  const w = Math.max(1, Math.floor(Number(width) || 1));
  const h = Math.max(1, Math.floor(Number(height) || 1));
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const rowLen = 1 + w * 4;
  const raw = Buffer.alloc(rowLen * h);
  for (let y = 0; y < h; y++) {
    raw[y * rowLen] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * rowLen + 1 + x * 4;
      raw[o] = 0x33;
      raw[o + 1] = 0x66;
      raw[o + 2] = 0x99;
      raw[o + 3] = 0xff;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

function makeJpeg(width, height) {
  const w = Math.max(1, Math.min(4096, Math.floor(Number(width) || 8)));
  const h = Math.max(1, Math.min(4096, Math.floor(Number(height) || 8)));
  const parts = [];
  // SOI
  parts.push(Buffer.from([0xff, 0xd8]));
  // APP0 JFIF
  parts.push(Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]));
  // DQT table 0, all ones
  const dqt = Buffer.alloc(2 + 2 + 1 + 64);
  dqt[0] = 0xff;
  dqt[1] = 0xdb;
  dqt.writeUInt16BE(67, 2);
  dqt[4] = 0x00;
  for (let i = 0; i < 64; i++) dqt[5 + i] = 1;
  parts.push(dqt);
  // SOF0, single grayscale component
  const sof = Buffer.alloc(2 + 2 + 6 + 3);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(11, 2);
  sof[4] = 8;
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  sof[9] = 1;
  sof[10] = 1;
  sof[11] = 0x11;
  sof[12] = 0;
  parts.push(sof);
  // DHT: DC table 0 (one 1-bit code for symbol 0) and AC table 0 (one 1-bit code for EOB 0)
  const dht = Buffer.alloc(2 + 2 + 18 + 18);
  dht[0] = 0xff;
  dht[1] = 0xc4;
  dht.writeUInt16BE(38, 2);
  let o = 4;
  dht[o++] = 0x00;
  dht[o++] = 1;
  for (let i = 1; i < 16; i++) dht[o++] = 0;
  dht[o++] = 0;
  dht[o++] = 0x10;
  dht[o++] = 1;
  for (let i = 1; i < 16; i++) dht[o++] = 0;
  dht[o++] = 0x00;
  parts.push(dht);
  // SOS: 1 component, DC/AC table 0
  parts.push(Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]));
  // Entropy data: each 8x8 MCU is DC=0 (code 0) + AC=EOB (code 0) = two zero bits.
  const blocks = Math.ceil(w / 8) * Math.ceil(h / 8);
  const totalBits = blocks * 2;
  const fullBytes = Math.floor(totalBits / 8);
  const rem = totalBits % 8;
  const entropy = Buffer.alloc(fullBytes + (rem ? 1 : 0));
  if (rem) entropy[fullBytes] = (1 << (8 - rem)) - 1;
  parts.push(entropy);
  // EOI
  parts.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// AVD config files
// ---------------------------------------------------------------------------

function syncAvdFilesInShim(state) {
  const avds = Array.isArray(state.avds) ? state.avds : [];
  try { fs.mkdirSync(AVD_HOME, { recursive: true }); } catch (err) { return; }
  const keep = {};
  for (const avd of avds) {
    if (!avd || !avd.name) continue;
    keep[avd.name] = true;
    const dir = path.join(AVD_HOME, avd.name + ".avd");
    try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { continue; }
    const api = avd.apiLevel != null ? Number(avd.apiLevel) : 35;
    const release = releaseForApi(api);
    const abi = avd.abi || "x86_64";
    const arch = abi.indexOf("arm") === 0 ? "arm64" : "x86_64";
    const deviceProfile = avd.deviceProfile || "pixel_8";
    const width = avd.width || 1080;
    const height = avd.height || 2400;
    const density = avd.density || 420;
    const target = avd.target || ("android-" + api);
    const tag = avd.tag || "google_apis";
    const config = {
      "AvdId": avd.name,
      "PlayStore.enabled": "false",
      "abi.type": abi,
      "avd.ini.displayname": avd.name,
      "avd.ini.encoding": "UTF-8",
      "disk.dataPartition.size": "6G",
      "fastboot.chosenSnapshotFile": "",
      "fastboot.forceChosenSnapshotBoot": "no",
      "fastboot.forceColdBoot": "no",
      "fastboot.forceFastBoot": "yes",
      "hw.accelerometer": "yes",
      "hw.audioInput": "yes",
      "hw.battery": "yes",
      "hw.camera.back": "virtualscene",
      "hw.camera.front": "emulated",
      "hw.cpu.arch": arch,
      "hw.cpu.ncore": "4",
      "hw.dPad": "no",
      "hw.device.manufacturer": avd.manufacturer || "Google",
      "hw.device.name": deviceProfile,
      "hw.gps": "yes",
      "hw.keyboard": "yes",
      "hw.lcd.density": String(density),
      "hw.lcd.height": String(height),
      "hw.lcd.width": String(width),
      "hw.mainKeys": "no",
      "hw.ramSize": "2048",
      "hw.sdCard": "yes",
      "hw.sensors.orientation": "yes",
      "hw.sensors.proximity": "yes",
      "hw.trackBall": "no",
      "image.sysdir.1": "system-images;" + target + ";" + tag + ";" + abi + "/",
      "runtime.network.latency": "none",
      "runtime.network.speed": "full",
      "tag.display": avd.tagDisplay || "Google APIs",
      "tag.id": tag,
      "target": target,
      "vm.heapSize": "256"
    };
    if (avd.config && typeof avd.config === "object") {
      for (const k of Object.keys(avd.config)) config[k] = String(avd.config[k]);
    }
    const lines = [];
    const keys = Object.keys(config).sort();
    for (const k of keys) lines.push(k + "=" + config[k]);
    try { fs.writeFileSync(path.join(dir, "config.ini"), lines.join("\n") + "\n"); } catch (err) {}
    const iniLines = [
      "avd.ini.encoding=UTF-8",
      "path=" + dir,
      "path.rel=avd/" + avd.name + ".avd",
      "target=" + target
    ];
    try { fs.writeFileSync(path.join(AVD_HOME, avd.name + ".ini"), iniLines.join("\n") + "\n"); } catch (err) {}
  }
  let entries = [];
  try { entries = fs.readdirSync(AVD_HOME); } catch (err) { entries = []; }
  for (const entry of entries) {
    if (entry.endsWith(".avd")) {
      const name = entry.slice(0, -4);
      if (!keep[name]) {
        try { fs.rmSync(path.join(AVD_HOME, entry), { recursive: true, force: true }); } catch (err) {}
      }
    } else if (entry.endsWith(".ini")) {
      const name = entry.slice(0, -4);
      if (!keep[name]) {
        try { fs.unlinkSync(path.join(AVD_HOME, entry)); } catch (err) {}
      }
    }
  }
}

// ---------------------------------------------------------------------------
// APK badging / metadata helpers
// ---------------------------------------------------------------------------

function canonicalPathKey(p) {
  let s = String(p || "");
  if (s.indexOf("\\\\?\\") === 0) s = s.slice(4);
  s = s.replace(/\\/g, "/").replace(/\/+/g, "/");
  if (process.platform === "win32") s = s.toLowerCase();
  return s;
}

function realPathVariants(p) {
  const out = [];
  try { out.push(fs.realpathSync(p)); } catch (err) {}
  try { if (fs.realpathSync.native) out.push(fs.realpathSync.native(p)); } catch (err) {}
  return out;
}

function lookupInMap(map, apkPath) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return undefined;
  const raw = String(apkPath || "");
  const base = path.basename(raw);
  const variants = [raw];
  if (raw) {
    const norm = raw.replace(/\\/g, "/");
    if (norm !== raw) variants.push(norm);
    const rv = realPathVariants(raw);
    for (const r of rv) {
      variants.push(r);
      const rn = r.replace(/\\/g, "/");
      if (rn !== r) variants.push(rn);
    }
  }
  const exact = [];
  for (const v of variants) {
    exact.push(v);
    const c = canonicalPathKey(v);
    if (c) exact.push(c);
  }
  for (const key of exact) {
    if (key && hasOwn(map, key)) return map[key];
  }
  const wanted = new Set();
  for (const v of variants) {
    const c = canonicalPathKey(v);
    if (c) wanted.add(c);
  }
  for (const key of Object.keys(map)) {
    if (key === base) continue;
    const c = canonicalPathKey(key);
    if (c && wanted.has(c)) return map[key];
  }
  for (const key of Object.keys(map)) {
    if (key === base) continue;
    const kn = key.replace(/\\/g, "/");
    if (kn && variants.some(function (v) { return v.replace(/\\/g, "/").endsWith("/" + kn); })) return map[key];
  }
  if (base && hasOwn(map, base)) return map[base];
  for (const key of Object.keys(map)) {
    if (key === base) return map[key];
    const kn = key.replace(/\\/g, "/");
    if (kn && base && (kn.endsWith("/" + base))) return map[key];
  }
  return undefined;
}

function parseBadgingString(text) {
  const out = {};
  const pkg = /package:\s+name='([^']+)'(?:\s+versionCode='([^']*)')?(?:\s+versionName='([^']*)')?/.exec(String(text));
  if (pkg) {
    out.packageName = pkg[1];
    if (pkg[2] != null) out.versionCode = pkg[2];
    if (pkg[3] != null) out.versionName = pkg[3];
  }
  const label = /application-label:'([^']*)'/.exec(String(text));
  if (label) out.label = label[1];
  const launch = /launchable-activity:\s+name='([^']+)'/.exec(String(text));
  if (launch) out.launchableActivity = launch[1];
  return out;
}

function findBadgingConfig(state, apkPath) {
  const badging = state.aapt2Badging;
  if (typeof badging === "string" && badging.trim()) return badging;
  const maps = [badging, state.aaptBadging, state.apkBadging, state.badging, state.apkInfo, state.apkMetadata];
  for (const map of maps) {
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    const val = lookupInMap(map, apkPath);
    if (val != null) return val;
  }
  return null;
}

function normalizeApkMeta(meta, apkPath) {
  const m = meta && typeof meta === "object" && !Array.isArray(meta) ? meta : {};
  const base = path.basename(apkPath || "app.apk").replace(/\.apk$/i, "");
  const safe = base.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "app";
  const pkg = String(m.packageName || m.package || ("com.example." + safe));
  return {
    packageName: pkg,
    launchableActivity: String(m.launchableActivity || m.activity || (pkg + ".MainActivity")),
    versionName: m.versionName != null ? String(m.versionName) : "1.0",
    versionCode: m.versionCode != null ? String(m.versionCode) : "1",
    label: m.label != null ? String(m.label) : base,
    minSdk: m.minSdk != null ? m.minSdk : (m.sdkVersion != null ? m.sdkVersion : 24),
    targetSdk: m.targetSdk != null ? m.targetSdk : (m.targetSdkVersion != null ? m.targetSdkVersion : 35),
    compileSdk: m.compileSdk != null ? m.compileSdk : 35
  };
}

function resolveApkMeta(state, apkPath) {
  const cfg = findBadgingConfig(state, apkPath);
  if (typeof cfg === "string") return normalizeApkMeta(parseBadgingString(cfg), apkPath);
  if (cfg && typeof cfg === "object") return normalizeApkMeta(cfg, apkPath);
  return normalizeApkMeta({}, apkPath);
}

function formatBadging(meta, apkPath) {
  const m = normalizeApkMeta(meta, apkPath);
  return [
    "package: name='" + m.packageName + "' versionCode='" + m.versionCode + "' versionName='" + m.versionName + "' compileSdkVersion='" + m.compileSdk + "' platformBuildVersionName='15'",
    "minSdkVersion:'" + m.minSdk + "'",
    "sdkVersion:'" + m.minSdk + "'",
    "targetSdkVersion:'" + m.targetSdk + "'",
    "uses-permission: name='android.permission.INTERNET'",
    "application-label:'" + m.label + "'",
    "application: label='" + m.label + "' icon=''",
    "launchable-activity: name='" + m.launchableActivity + "'  label='" + m.label + "'  icon=''",
    ""
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Device shell commands
// ---------------------------------------------------------------------------

function buildProps(state, dev) {
  const d = deviceDefaults(dev, state);
  const emu = deviceKind(dev) === "emulator";
  const boot = dev && dev.bootCompleted != null ? dev.bootCompleted : (state.bootCompleted != null ? state.bootCompleted : true);
  let avdName = dev && (dev.avdName || dev.avd) ? (dev.avdName || dev.avd) : null;
  if (!avdName && emu) {
    const first = Array.isArray(state.avds) ? state.avds.find(function (a) { return a && a.name; }) : null;
    avdName = first ? first.name : "Pixel_8_API_35";
  }
  const props = {
    "ro.product.model": d.model,
    "ro.product.vendor.model": d.model,
    "ro.product.system.model": d.model,
    "ro.product.manufacturer": d.manufacturer,
    "ro.product.vendor.manufacturer": d.manufacturer,
    "ro.product.system.manufacturer": d.manufacturer,
    "ro.build.version.release": String(d.androidRelease),
    "ro.build.version.sdk": String(d.sdkInt),
    "ro.build.version.codename": "REL",
    "ro.build.version.incremental": "10000001",
    "ro.product.cpu.abi": d.abi,
    "ro.product.cpu.abilist": d.abi,
    "ro.product.name": d.product,
    "ro.product.device": d.device,
    "ro.product.board": d.device,
    "ro.hardware": emu ? "ranchu" : d.device,
    "ro.kernel.qemu": emu ? "1" : "0",
    "sys.boot_completed": boot ? "1" : "0",
    "dev.bootcomplete": boot ? "1" : "0",
    "ro.debuggable": "1"
  };
  if (emu && avdName) {
    props["ro.boot.qemu.avd_name"] = avdName;
    props["ro.kernel.qemu.avd_name"] = avdName;
  }
  if (state.props && typeof state.props === "object") {
    for (const k of Object.keys(state.props)) props[k] = String(state.props[k]);
  }
  if (dev && dev.props && typeof dev.props === "object") {
    for (const k of Object.keys(dev.props)) props[k] = String(dev.props[k]);
  }
  return props;
}

function cmdGetprop(state, dev, args) {
  const props = buildProps(state, dev);
  if (args.length > 0 && !args[0].startsWith("-")) {
    return { code: 0, stdout: (props[args[0]] != null ? String(props[args[0]]) : "") + "\n" };
  }
  const lines = [];
  const keys = Object.keys(props).sort();
  for (const k of keys) lines.push("[" + k + "]: [" + props[k] + "]");
  return { code: 0, stdout: lines.join("\n") + (lines.length ? "\n" : "") };
}

function cmdWm(state, dev, args) {
  if (args.length === 0) return { code: 0, stdout: "" };
  const sub = args[0];
  if (sub === "size") {
    if (args.length === 1) {
      const d = effectiveDisplay(state, dev);
      let out = "Physical size: " + d.physicalWidth + "x" + d.physicalHeight + "\n";
      if (d.overrideWidth != null && d.overrideHeight != null) {
        out += "Override size: " + d.overrideWidth + "x" + d.overrideHeight + "\n";
      }
      return { code: 0, stdout: out };
    }
    const arg = args[1];
    if (arg === "reset") {
      withState(function (s) {
        resetDisplayKeys(s, dev, ["overrideWidth", "overrideHeight"]);
      });
      return { code: 0, stdout: "" };
    }
    const m = /^(\d+)\s*x\s*(\d+)$/i.exec(arg);
    if (m) {
      const w = parseInt(m[1], 10);
      const h = parseInt(m[2], 10);
      withState(function (s) {
        const target = findDevice(s, dev.serial);
        updateDisplay(s, target, function (d) { d.overrideWidth = w; d.overrideHeight = h; });
      });
      return { code: 0, stdout: "" };
    }
    return { code: 1, stderr: "Invalid arguments for wm size\n" };
  }
  if (sub === "density") {
    if (args.length === 1) {
      const d = effectiveDisplay(state, dev);
      let out = "Physical density: " + d.physicalDensity + "\n";
      if (d.overrideDensity != null) out += "Override density: " + d.overrideDensity + "\n";
      return { code: 0, stdout: out };
    }
    const arg = args[1];
    if (arg === "reset") {
      withState(function (s) {
        resetDisplayKeys(s, dev, ["overrideDensity"]);
      });
      return { code: 0, stdout: "" };
    }
    if (/^\d+$/.test(arg)) {
      const n = parseInt(arg, 10);
      withState(function (s) {
        const target = findDevice(s, dev.serial);
        updateDisplay(s, target, function (d) { d.overrideDensity = n; });
      });
      return { code: 0, stdout: "" };
    }
    return { code: 1, stderr: "Invalid arguments for wm density\n" };
  }
  if (sub === "rotation") {
    const d = effectiveDisplay(state, dev);
    return { code: 0, stdout: String(d.rotation) + "\n" };
  }
  if (sub === "user-rotation") {
    if (args.length === 1) {
      const d = effectiveDisplay(state, dev);
      return { code: 0, stdout: "Rotation: " + d.rotation + "\n" };
    }
    const rest = args.slice(1);
    if (rest[0] === "free") return { code: 0, stdout: "" };
    const numTok = rest[0] === "lock" ? rest[1] : rest[0];
    if (numTok != null && /^[0-3]$/.test(numTok)) {
      const rot = parseInt(numTok, 10);
      withState(function (s) {
        const target = findDevice(s, dev.serial);
        updateDisplay(s, target, function (d) { d.rotation = rot; });
      });
      return { code: 0, stdout: "" };
    }
    return { code: 1, stderr: "Invalid arguments for wm user-rotation\n" };
  }
  return { code: 0, stdout: "" };
}

function cmdSettings(state, dev, args) {
  const action = args[0];
  if (action === "get") {
    const key = args[2];
    if (key === "user_rotation") return { code: 0, stdout: String(effectiveDisplay(state, dev).rotation) + "\n" };
    if (key === "accelerometer_rotation") return { code: 0, stdout: "0\n" };
    if (key === "ui_night_mode") {
      const dark = dev && dev.darkMode != null ? dev.darkMode : (state.darkMode != null ? state.darkMode : false);
      return { code: 0, stdout: (dark ? "2" : "1") + "\n" };
    }
    if (key === "screen_off_timeout") return { code: 0, stdout: "600000\n" };
    if (key === "adb_enabled") return { code: 0, stdout: "1\n" };
    return { code: 0, stdout: "null\n" };
  }
  if (action === "put") {
    const key = args[2];
    const value = args[3];
    if (key === "user_rotation" && value != null && /^[0-3]$/.test(value)) {
      const rot = parseInt(value, 10);
      withState(function (s) {
        const target = findDevice(s, dev.serial);
        updateDisplay(s, target, function (d) { d.rotation = rot; });
      });
      return { code: 0, stdout: "" };
    }
    if (key === "ui_night_mode" && value != null) {
      const dark = value === "2" || value === "yes" || value === "true";
      withState(function (s) {
        const target = findDevice(s, dev.serial);
        if (target) target.darkMode = dark;
        else s.darkMode = dark;
      });
      return { code: 0, stdout: "" };
    }
    return { code: 0, stdout: "" };
  }
  return { code: 0, stdout: "" };
}

function cmdCmd(state, dev, args) {
  if (args[0] === "display") return cmdDisplay(state, dev, args.slice(1));
  if (args[0] === "uimode" && args[1] === "night") {
    if (args.length <= 2) {
      const dark = dev && dev.darkMode != null ? dev.darkMode : (state.darkMode != null ? state.darkMode : false);
      return { code: 0, stdout: "Night mode: " + (dark ? "yes" : "no") + "\n" };
    }
    const dark = args[2] === "yes" || args[2] === "true";
    withState(function (s) {
      const target = findDevice(s, dev.serial);
      if (target) target.darkMode = dark;
      else s.darkMode = dark;
    });
    return { code: 0, stdout: "Night mode: " + (dark ? "yes" : "no") + "\n" };
  }
  if (args[0] === "window" && args[1] === "user-rotation") {
    const rest = args.slice(2);
    if (rest[0] === "free") return { code: 0, stdout: "" };
    const tok = rest[0] === "lock" ? rest[1] : rest[0];
    if (tok != null && /^[0-3]$/.test(tok)) {
      const rot = parseInt(tok, 10);
      withState(function (s) {
        const target = findDevice(s, dev.serial);
        updateDisplay(s, target, function (d) { d.rotation = rot; });
      });
      return { code: 0, stdout: "" };
    }
    return { code: 0, stdout: String(effectiveDisplay(state, dev).rotation) + "\n" };
  }
  if (args[0] === "package" && args[1] === "resolve-activity") {
    let pkg = null;
    for (let i = 2; i < args.length; i++) {
      const a = args[i];
      if (!a.startsWith("-") && a.indexOf("/") < 0) pkg = a;
    }
    if (pkg) {
      return {
        code: 0,
        stdout: "priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\n" + pkg + "/.MainActivity\n"
      };
    }
  }
  return { code: 0, stdout: "" };
}

function effectiveForeground(state, dev) {
  if (dev && dev.foreground !== undefined) return dev.foreground;
  return state.foreground != null ? state.foreground : null;
}

function foregroundParts(fg) {
  const pkg = String(fg.packageName);
  let activity = fg.activity || ".MainActivity";
  if (fg.component && String(fg.component).indexOf("/") >= 0) {
    activity = String(fg.component).split("/").slice(1).join("/") || activity;
  }
  const fullActivity = activity.indexOf(".") === 0
    ? pkg + activity
    : (activity.indexOf(pkg) === 0 ? activity : pkg + "." + activity);
  return { pkg: pkg, activity: activity, fullActivity: fullActivity };
}

function formatBattery(state, dev) {
  const b = Object.assign({ level: 87, status: "charging", temperatureC: 29.5, scale: 100 }, state.battery || {}, (dev && dev.battery) || {});
  const statusMap = { charging: 2, discharging: 3, "not-charging": 4, full: 5, unknown: 1 };
  const statusCode = typeof b.status === "number" ? b.status : (statusMap[b.status] != null ? statusMap[b.status] : 1);
  const temp = Math.round((typeof b.temperatureC === "number" ? b.temperatureC : 29.5) * 10);
  const level = Math.max(0, Math.min(100, Number(b.level) || 0));
  return [
    "Current Battery Service state:",
    "  AC powered: false",
    "  USB powered: true",
    "  Wireless powered: false",
    "  status: " + statusCode,
    "  health: 2",
    "  present: true",
    "  level: " + level,
    "  scale: " + (b.scale != null ? b.scale : 100),
    "  voltage: 4000",
    "  temperature: " + temp,
    "  technology: Li-ion",
    ""
  ].join("\n");
}

function formatActivity(state, dev) {
  const fg = effectiveForeground(state, dev);
  if (!fg || !fg.packageName) {
    return "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)\n  (nothing resumed)\n";
  }
  const p = foregroundParts(fg);
  const comp = p.pkg + "/" + p.activity;
  return [
    "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
    "Display #0 (activities from top to bottom):",
    "  mResumedActivity: ActivityRecord{1a2b3c u0 " + comp + " t1}",
    "  topResumedActivity=ActivityRecord{1a2b3c u0 " + comp + " t1}",
    ""
  ].join("\n");
}

/**
 * "dumpsys window" as a current release prints it, abridged: the display block
 * of logical display 0 carries a recents TaskSnapshot whose mid-line
 * "mRotation=0" is the rotation that thumbnail was taken at (a decoy), BEFORE
 * the window manager's own line-leading "mRotation=N".
 */
function formatWindow(state, dev) {
  const fg = effectiveForeground(state, dev);
  const d = effectiveDisplay(state, dev);
  const w = d.overrideWidth != null ? d.overrideWidth : d.physicalWidth;
  const h = d.overrideHeight != null ? d.overrideHeight : d.physicalHeight;
  const odd = d.rotation === 1 || d.rotation === 3;
  const cur = (odd ? h : w) + "x" + (odd ? w : h);
  const lines = ["WINDOW MANAGER WINDOWS (dumpsys window windows)"];
  if (!fg || !fg.packageName) {
    lines.push("  mCurrentFocus=null");
  } else {
    const p = foregroundParts(fg);
    lines.push(
      "  mCurrentFocus=Window{1a2b3c u0 " + p.pkg + "/" + p.fullActivity + "}",
      "  mFocusedApp=ActivityRecord{1a2b3c u0 " + p.pkg + "/" + p.activity + " t1}"
    );
  }
  lines.push(
    "",
    "WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)",
    "  Display: mDisplayId=0 rootTasks=2",
    "    init=" + w + "x" + h + " " + d.physicalDensity + "dpi cur=" + cur + " app=" + cur,
    "    mLastOrientation=" + (odd ? 0 : 1),
    "    SnapshotCache",
    "      Entry taskId=42",
    "        snapshot=TaskSnapshot{ mId=1734567890123 mTopActivityComponent=com.example.recent/.RecentActivity mSnapshot=HardwareBuffer w=" + w + " h=" + h + " mOrientation=1 mRotation=0 mTaskSize=Point(" + w + ", " + h + ") mIsTranslucent=false}",
    "    DisplayFrames w=" + (odd ? h : w) + " h=" + (odd ? w : h) + " r=" + d.rotation,
    "    DisplayRotation",
    "      mCurrentAppOrientation=SCREEN_ORIENTATION_UNSPECIFIED",
    "      mRotation=" + d.rotation + " mDeferredRotationPauseCount=0",
    "      mUserRotationMode=USER_ROTATION_LOCKED mUserRotation=ROTATION_" + (d.rotation * 90),
    ""
  );
  return lines.join("\n");
}

function formatPower(state, dev) {
  const on = dev && dev.screenOn != null ? dev.screenOn : (state.screenOn != null ? state.screenOn : true);
  return [
    "POWER MANAGER (dumpsys power)",
    "  mWakefulness=" + (on ? "Awake" : "Asleep"),
    "  Display Power: state=" + (on ? "ON" : "OFF"),
    "  mScreenOn=" + (on ? "true" : "false"),
    ""
  ].join("\n");
}

/**
 * "dumpsys display" abridged: the display device (panel), then per logical
 * display the natural-orientation mBaseDisplayInfo (always rotation 0, a decoy)
 * and the current mOverrideDisplayInfo. The legacy orientation lines that old
 * releases print on their own are kept at the end.
 */
function formatDisplayDump(state, dev) {
  const d = effectiveDisplay(state, dev);
  const lines = ["DISPLAY MANAGER (dumpsys display)", "  mOnlyCore=false", "", "Display Devices: size=" + listedDisplays(state, dev).length];
  for (const disp of listedDisplays(state, dev)) {
    if (disp.physicalId == null) continue;
    lines.push(
      "  DisplayDeviceInfo{\"" + disp.name + "\": uniqueId=\"local:" + disp.physicalId + "\", " + disp.naturalWidth + " x " + disp.naturalHeight + ", modeId 1, renderFrameRate 60.0, defaultModeId 1, density " + disp.density + ", " + disp.density + ".0 x " + disp.density + ".0 dpi, appVsyncOff 7500000, presDeadline 11666666, touch INTERNAL, rotation 0, type " + disp.type + ", address {port=0}, state " + disp.state + ", committedState " + disp.state + ", FLAG_ALLOWED_TO_BE_DEFAULT_DISPLAY, FLAG_ROTATES_WITH_CONTENT, FLAG_SECURE}"
    );
  }
  lines.push("", "Logical Displays: size=" + listedDisplays(state, dev).length);
  for (const disp of listedDisplays(state, dev)) {
    lines.push(
      "  Display " + disp.id + ":",
      "    mDisplayId=" + disp.id,
      "    mLayerStack=" + disp.id,
      "    mHasContent=true",
      "    mBaseDisplayInfo=" + formatDisplayInfo(disp, { natural: true }),
      "    mOverrideDisplayInfo=" + formatDisplayInfo(disp)
    );
  }
  lines.push(
    "",
    "  mCurrentOrientation=" + d.rotation,
    "  SurfaceOrientation: " + d.rotation,
    ""
  );
  return lines.join("\n");
}

function cmdDumpsys(state, dev, args) {
  const service = args[0] || "";
  const key = args.join(" ");
  const devDumpsys = dev && dev.dumpsys && typeof dev.dumpsys === "object" ? dev.dumpsys : null;
  const stateDumpsys = state.dumpsys && typeof state.dumpsys === "object" ? state.dumpsys : null;
  let custom;
  if (devDumpsys) {
    if (typeof devDumpsys[key] === "string") custom = devDumpsys[key];
    else if (typeof devDumpsys[service] === "string") custom = devDumpsys[service];
  }
  if (custom == null && stateDumpsys) {
    if (typeof stateDumpsys[key] === "string") custom = stateDumpsys[key];
    else if (typeof stateDumpsys[service] === "string") custom = stateDumpsys[service];
  }
  if (typeof custom === "string") {
    return { code: 0, stdout: custom.endsWith("\n") ? custom : custom + "\n" };
  }
  if (service === "battery") return { code: 0, stdout: formatBattery(state, dev) };
  if (service === "activity") return { code: 0, stdout: formatActivity(state, dev) };
  if (service === "window") return { code: 0, stdout: formatWindow(state, dev) };
  if (service === "power") return { code: 0, stdout: formatPower(state, dev) };
  if (service === "display") return { code: 0, stdout: formatDisplayDump(state, dev) };
  if (service === "package") {
    const pkg = args[1];
    if (pkg) {
      const installed = Array.isArray(state.installedPackages) && state.installedPackages.indexOf(pkg) >= 0;
      if (installed) {
        const metaMap = state.apkMetadata && typeof state.apkMetadata === "object" ? state.apkMetadata : {};
        let meta = {};
        for (const key of Object.keys(metaMap)) {
          const m = metaMap[key];
          if (m && (m.packageName === pkg || m.package === pkg)) { meta = m; break; }
        }
        return {
          code: 0,
          stdout: "Packages:\n  Package [" + pkg + "] (fake):\n    versionCode=" + (meta.versionCode != null ? meta.versionCode : "1") + " minSdk=" + (meta.minSdk != null ? meta.minSdk : 24) + " targetSdk=" + (meta.targetSdk != null ? meta.targetSdk : 35) + "\n    versionName=" + (meta.versionName != null ? meta.versionName : "1.0") + "\n"
        };
      }
      return { code: 0, stdout: "" };
    }
  }
  return { code: 0, stdout: "" };
}

function buildScreenshotPng(state, dev) {
  const devShot = dev && dev.screenshot && typeof dev.screenshot === "object" ? dev.screenshot : {};
  const stateShot = state.screenshot && typeof state.screenshot === "object" ? state.screenshot : {};
  const override = (dev && (dev.pngBase64 || dev.screenshotBase64)) || devShot.pngBase64 || state.pngBase64 || state.screenshotBase64 || stateShot.pngBase64;
  let png;
  if (typeof override === "string" && override.length > 0) {
    png = Buffer.from(override, "base64");
  } else {
    const width = Number((dev && (dev.pngWidth || dev.screenshotWidth)) || devShot.width || state.pngWidth || state.screenshotWidth || stateShot.width || 1) || 1;
    const height = Number((dev && (dev.pngHeight || dev.screenshotHeight)) || devShot.height || state.pngHeight || state.screenshotHeight || stateShot.height || 1) || 1;
    png = makePng(width, height);
  }
  let warning = null;
  const warningSources = [
    dev && dev.pngWarning, dev && dev.screenshotWarning, devShot.warning,
    state.pngWarning, state.pngPrefix, state.screenshotWarning, state.screencapWarning, stateShot.warning
  ];
  for (const w of warningSources) {
    if (w != null) { warning = w; break; }
  }
  if (warning) return Buffer.concat([Buffer.from(String(warning), "utf8"), png]);
  return png;
}

function buildRawScreencap(state, dev) {
  const devShot = dev && dev.screenshot && typeof dev.screenshot === "object" ? dev.screenshot : {};
  const stateShot = state.screenshot && typeof state.screenshot === "object" ? state.screenshot : {};
  const hex = (dev && dev.rawScreencapHex) || devShot.rawScreencapHex || state.rawScreencapHex || stateShot.rawScreencapHex;
  if (typeof hex === "string" && hex.length > 0) {
    return Buffer.from(hex.replace(/[^0-9a-fA-F]/g, ""), "hex");
  }
  const b64 = state.rawScreencapBase64;
  if (typeof b64 === "string" && b64.length > 0) {
    return Buffer.from(b64, "base64");
  }
  // Legacy 12-byte header (1x1, RGBA_8888) + 4-byte pixel = 16-byte buffer.
  const buf = Buffer.alloc(16);
  buf.writeUInt32LE(1, 0);
  buf.writeUInt32LE(1, 4);
  buf.writeUInt32LE(1, 8);
  buf[12] = 0x33;
  buf[13] = 0x66;
  buf[14] = 0x99;
  buf[15] = 0xff;
  return buf;
}

function cmdScreencap(state, dev, args) {
  const wantPng = args.indexOf("-p") >= 0 || args.indexOf("--png") >= 0;
  let outPath = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-p" || a === "--png") continue;
    if (a === "-d") { i++; continue; }
    if (a.startsWith("-")) continue;
    outPath = a;
  }
  const failure = dev && dev.screencapFailure != null ? dev.screencapFailure : state.screencapFailure;
  if (failure) {
    return { code: 1, stderr: (typeof failure === "string" ? failure : "screencap: failed") + "\n" };
  }
  if (wantPng) {
    const png = buildScreenshotPng(state, dev);
    if (outPath) {
      withState(function (s) {
        if (!s.filesBase64 || typeof s.filesBase64 !== "object") s.filesBase64 = {};
        s.filesBase64[outPath] = png.toString("base64");
      });
      return { code: 0, stdout: "" };
    }
    return { code: 0, stdout: png };
  }
  const raw = buildRawScreencap(state, dev);
  if (outPath) {
    withState(function (s) {
      if (!s.filesBase64 || typeof s.filesBase64 !== "object") s.filesBase64 = {};
      s.filesBase64[outPath] = raw.toString("base64");
    });
    return { code: 0, stdout: "" };
  }
  return { code: 0, stdout: raw };
}

function cmdUiautomator(state, dev, args) {
  if (args[0] !== "dump") return { code: 0, stdout: "" };
  let target = null;
  for (let i = 1; i < args.length; i++) {
    if (args[i].startsWith("-")) continue;
    target = args[i];
  }
  const devUi = dev && dev.uiautomator && typeof dev.uiautomator === "object" ? dev.uiautomator : {};
  const stateUi = state.uiautomator && typeof state.uiautomator === "object" ? state.uiautomator : {};
  let failure = null;
  const failureSources = [
    dev && dev.uiFailure, dev && dev.uiautomatorFailure, dev && dev.uiError, devUi.failure,
    state.uiFailure, state.uiautomatorFailure, state.uiError, state.uiDumpFailure, stateUi.failure
  ];
  for (const f of failureSources) {
    if (f != null) { failure = f; break; }
  }
  const delayMs = Number(dev && dev.uiDelayMs != null ? dev.uiDelayMs : (devUi.delayMs != null ? devUi.delayMs : (state.uiDelayMs != null ? state.uiDelayMs : stateUi.delayMs)));
  if (Number.isFinite(delayMs) && delayMs > 0) sleepSync(delayMs);
  if (failure) {
    const exitCode = Number(dev && dev.uiExitCode != null ? dev.uiExitCode : (devUi.exitCode != null ? devUi.exitCode : (state.uiExitCode != null ? state.uiExitCode : stateUi.exitCode))) || 1;
    let msg;
    if (typeof failure === "string") {
      msg = failure === "timeout" ? "ERROR: could not get idle state." : failure;
    } else {
      msg = (dev && dev.uiStderr) || devUi.stderr || state.uiStderr || stateUi.stderr || "ERROR: could not get idle state.";
    }
    return { code: exitCode, stderr: msg + "\n" };
  }
  let xml = dev && dev.uiXml != null ? dev.uiXml : (dev && dev.uiHierarchy != null ? dev.uiHierarchy : (devUi.xml != null ? devUi.xml : (devUi.hierarchy != null ? devUi.hierarchy : (state.uiXml != null ? state.uiXml : (state.uiHierarchy != null ? state.uiHierarchy : (state.hierarchy != null ? state.hierarchy : (state.ui != null ? state.ui : (stateUi.xml != null ? stateUi.xml : stateUi.hierarchy))))))));
  if (xml == null) xml = "";
  xml = String(xml);
  const d = effectiveDisplay(state, dev);
  xml = xml.replace(/rotation="\d+"/, 'rotation="' + d.rotation + '"');
  const dumpPath = target || "/sdcard/window_dump.xml";
  const notice = dev && dev.uiNotice != null ? dev.uiNotice : (devUi.notice != null ? devUi.notice : (state.uiNotice != null ? state.uiNotice : stateUi.notice));
  if (dumpPath === "/dev/tty" || dumpPath === "-") {
    let out = xml;
    if (out.length > 0 && !out.endsWith("\n")) out += "\n";
    if (notice !== false) out += "UI hierchary dumped to: /dev/tty\n";
    return { code: 0, stdout: out };
  }
  withState(function (s) {
    if (!s.files || typeof s.files !== "object") s.files = {};
    s.files[dumpPath] = xml;
    s.uiDumpedPath = dumpPath;
  });
  return { code: 0, stdout: "UI hierchary dumped to: " + dumpPath + "\n" };
}

function cmdCat(state, args) {
  let target = null;
  for (const a of args) {
    if (!a.startsWith("-")) { target = a; break; }
  }
  if (!target) return { code: 1, stderr: "cat: missing operand\n" };
  if (state.files && hasOwn(state.files, target)) {
    return { code: 0, stdout: String(state.files[target]) };
  }
  if (state.filesBase64 && hasOwn(state.filesBase64, target)) {
    return { code: 0, stdout: Buffer.from(state.filesBase64[target], "base64") };
  }
  return { code: 1, stderr: "cat: " + target + ": No such file or directory\n" };
}

function cmdLs(state, args) {
  let dir = "/";
  for (const a of args) {
    if (!a.startsWith("-")) { dir = a; break; }
  }
  const files = Object.keys(state.files || {}).concat(Object.keys(state.filesBase64 || {}));
  const prefix = dir.replace(/\/+$/, "") + "/";
  const matches = files.filter(function (p) { return p === dir || p.indexOf(prefix) === 0; });
  return { code: 0, stdout: matches.length ? matches.join("\n") + "\n" : "" };
}

function cmdRm(state, args) {
  let target = null;
  for (const a of args) {
    if (!a.startsWith("-")) { target = a; break; }
  }
  if (target) {
    withState(function (s) {
      if (s.files && hasOwn(s.files, target)) delete s.files[target];
      if (s.filesBase64 && hasOwn(s.filesBase64, target)) delete s.filesBase64[target];
    });
  }
  return { code: 0, stdout: "" };
}

function cmdAm(state, dev, args) {
  const sub = args[0];
  if (sub === "start") {
    let component = null;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "-n" && args[i + 1]) { component = args[i + 1]; break; }
      if (args[i].indexOf("-n") === 0 && args[i].length > 2) { component = args[i].slice(2); break; }
    }
    const failure = dev && dev.amFailure != null ? dev.amFailure : state.amFailure;
    if (failure) {
      return { code: 1, stderr: "Error: Activity not started: " + (typeof failure === "string" ? failure : "failed") + "\n" };
    }
    if (component && component.indexOf("/") >= 0) {
      const parts = component.split("/");
      const pkg = parts[0];
      let activity = parts.slice(1).join("/");
      if (activity.indexOf(".") !== 0 && activity.indexOf(pkg) !== 0) activity = "." + activity;
      withState(function (s) {
        const target = findDevice(s, dev.serial);
        const fg = { packageName: pkg, activity: activity, component: pkg + "/" + activity };
        if (target) target.foreground = fg;
        else s.foreground = fg;
      });
      return { code: 0, stdout: "Starting: Intent { cmp=" + component + " }\n" };
    }
    return { code: 0, stdout: "Starting: Intent { }\n" };
  }
  if (sub === "force-stop") {
    const pkg = args[1];
    if (pkg) {
      withState(function (s) {
        const target = findDevice(s, dev.serial);
        const fg = effectiveForeground(s, target || dev);
        if (fg && fg.packageName === pkg) {
          if (target) target.foreground = null;
          else s.foreground = null;
        }
      });
    }
    return { code: 0, stdout: "" };
  }
  return { code: 0, stdout: "" };
}

function cmdMonkey(state, dev, args) {
  let pkg = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-p" && args[i + 1]) pkg = args[i + 1];
  }
  if (pkg) {
    withState(function (s) {
      const target = findDevice(s, dev.serial);
      const fg = { packageName: pkg, activity: ".MainActivity", component: pkg + "/.MainActivity" };
      if (target) target.foreground = fg;
      else s.foreground = fg;
    });
  }
  return { code: 0, stdout: "Events injected: 1\n" };
}

function cmdPm(state, dev, args) {
  const sub = args[0];
  if (sub === "list" && args[1] === "packages") {
    let filter = null;
    for (let i = 2; i < args.length; i++) {
      if (!args[i].startsWith("-")) { filter = args[i]; break; }
    }
    let pkgs = Array.isArray(state.installedPackages) ? state.installedPackages.slice() : [];
    if (filter) {
      const f = filter.indexOf(":") >= 0 ? filter.split(":")[1] : filter;
      pkgs = pkgs.filter(function (p) { return String(p).indexOf(f) >= 0; });
    }
    return { code: 0, stdout: pkgs.map(function (p) { return "package:" + p; }).join("\n") + (pkgs.length ? "\n" : "") };
  }
  if (sub === "install") return { code: 0, stdout: "Success\n" };
  if (sub === "uninstall") {
    const pkg = args[1];
    if (pkg) {
      withState(function (s) {
        if (Array.isArray(s.installedPackages)) s.installedPackages = s.installedPackages.filter(function (p) { return p !== pkg; });
      });
    }
    return { code: 0, stdout: "Success\n" };
  }
  if (sub === "path") {
    const pkg = args[1] || "com.example.app";
    return { code: 0, stdout: "package:/data/app/" + pkg + "/base.apk\n" };
  }
  if (sub === "clear" || sub === "grant" || sub === "revoke" || sub === "set-home-activity") {
    return { code: 0, stdout: "Success\n" };
  }
  return { code: 0, stdout: "" };
}

function getLogBuffer(state, dev, kind) {
  let val;
  if (kind === "crash") {
    if (dev && dev.crashLogcat != null) val = dev.crashLogcat;
    else if (state.crashLogcat != null) val = state.crashLogcat;
    else if (state.crashBuffer != null) val = state.crashBuffer;
    else val = state.logcatCrash;
  } else {
    if (dev && dev.logcat != null) val = dev.logcat;
    else val = state.logcat;
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    if (kind === "crash") val = val.crash != null ? val.crash : val.main;
    else val = val.main;
  }
  if (Array.isArray(val)) return val.join("\n");
  return val == null ? "" : String(val);
}

function parseLogLine(line) {
  let m = /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+\s+([VDIWEFS])\s+([^:]+):/.exec(line);
  if (m) return { level: m[1], tag: m[2].trim() };
  m = /^([VDIWEFS])\/([^(]+)\(\s*\d+\):/.exec(line);
  if (m) return { level: m[1], tag: m[2].trim() };
  m = /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+([VDIWEFS])\/([^(]+)\(/.exec(line);
  if (m) return { level: m[1], tag: m[2].trim() };
  return null;
}

function applyLogcatFilters(lines, filters) {
  const specs = [];
  for (const f of filters) {
    const idx = String(f).lastIndexOf(":");
    if (idx > 0) specs.push({ tag: String(f).slice(0, idx) || "*", level: (String(f).slice(idx + 1) || "V").toUpperCase().charAt(0) });
    else specs.push({ tag: String(f), level: "V" });
  }
  const prio = { V: 0, D: 1, I: 2, W: 3, E: 4, F: 5, S: 6 };
  const parsedAny = lines.some(function (l) { return parseLogLine(l) !== null; });
  if (!parsedAny) return lines;
  const out = [];
  for (const line of lines) {
    const info = parseLogLine(line);
    if (!info) continue;
    for (const spec of specs) {
      const level = spec.level === "S" ? 0 : (prio[spec.level] != null ? prio[spec.level] : 0);
      const lineLevel = prio[info.level] != null ? prio[info.level] : 0;
      if ((spec.tag === "*" || spec.tag === info.tag) && lineLevel >= level) {
        out.push(line);
        break;
      }
    }
  }
  return out;
}

function cmdLogcat(state, dev, args) {
  let buffer = "main";
  let clear = false;
  let tail = null;
  let getSize = false;
  const filters = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-d") continue;
    if (a === "-c") { clear = true; continue; }
    if (a === "-g") { getSize = true; continue; }
    if (a === "-b" && args[i + 1]) { buffer = args[++i]; continue; }
    if (a.indexOf("-b") === 0 && a.length > 2) { buffer = a.slice(2); continue; }
    if ((a === "-t" || a === "-T") && args[i + 1]) { tail = parseInt(args[++i], 10); continue; }
    if (a === "-n" || a === "-m" || a === "-G" || a === "-s") {
      if (a === "-s") {
        for (let j = i + 1; j < args.length; j++) filters.push(args[j]);
        break;
      }
      if (args[i + 1] != null) i++;
      continue;
    }
    if (a === "-v" && args[i + 1]) { i++; continue; }
    if (a.indexOf("-v") === 0 && a.length > 2) continue;
    if (a === "--pid" && args[i + 1]) { i++; continue; }
    if (a.indexOf("--pid=") === 0) continue;
    if (a.indexOf("-t") === 0 && a.length > 2) { tail = parseInt(a.slice(2), 10); continue; }
    if (a.indexOf("-") === 0) continue;
    filters.push(a);
  }
  if (getSize) return { code: 0, stdout: "main: 256 KiB\ncrash: 64 KiB\nsystem: 256 KiB\n" };
  if (clear) {
    const b = String(buffer || "main").toLowerCase();
    withState(function (s) {
      const target = findDevice(s, dev.serial);
      if (b === "crash") {
        if (target) target.crashLogcat = "";
        else s.crashLogcat = "";
      } else if (b === "all") {
        if (target) { target.logcat = ""; target.crashLogcat = ""; }
        else { s.logcat = ""; s.crashLogcat = ""; }
      } else {
        if (target) target.logcat = "";
        else s.logcat = "";
      }
    });
    return { code: 0, stdout: "" };
  }
  const b = String(buffer || "main").toLowerCase();
  let content = "";
  if (b === "crash") content = getLogBuffer(state, dev, "crash");
  else if (b === "all") {
    const main = getLogBuffer(state, dev, "main");
    const crash = getLogBuffer(state, dev, "crash");
    content = main + (main && crash && !main.endsWith("\n") ? "\n" : "") + crash;
  } else if (b === "main" || b === "default") {
    content = getLogBuffer(state, dev, "main");
  } else {
    content = "";
  }
  if (content && !content.endsWith("\n")) content += "\n";
  let lines = content.length ? content.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (filters.length > 0) lines = applyLogcatFilters(lines, filters);
  if (tail != null && Number.isFinite(tail) && tail >= 0) lines = lines.slice(-tail);
  return { code: 0, stdout: lines.length ? lines.join("\n") + "\n" : "" };
}

function cmdInput(state, dev, args) {
  return { code: 0, stdout: "" };
}

function runShellCommand(state, dev, tokens, isExecOut) {
  if (tokens.length === 0) return { code: 0, stdout: "" };
  const cmd = tokens[0];
  const args = tokens.slice(1);
  if (cmd === "getprop") return cmdGetprop(state, dev, args);
  if (cmd === "wm") return cmdWm(state, dev, args);
  if (cmd === "settings") return cmdSettings(state, dev, args);
  if (cmd === "cmd") return cmdCmd(state, dev, args);
  if (cmd === "dumpsys") return cmdDumpsys(state, dev, args);
  if (cmd === "screencap") return cmdScreencap(state, dev, args);
  if (cmd === "uiautomator") return cmdUiautomator(state, dev, args);
  if (cmd === "cat") return cmdCat(state, args);
  if (cmd === "ls") return cmdLs(state, args);
  if (cmd === "rm") return cmdRm(state, args);
  if (cmd === "input") return cmdInput(state, dev, args);
  if (cmd === "am") return cmdAm(state, dev, args);
  if (cmd === "monkey") return cmdMonkey(state, dev, args);
  if (cmd === "pm") return cmdPm(state, dev, args);
  if (cmd === "pidof") {
    const pkg = args[0];
    const fg = effectiveForeground(state, dev);
    if (pkg && fg && fg.packageName && (fg.packageName === pkg || fg.packageName.indexOf(pkg + ":") === 0)) {
      return { code: 0, stdout: "4321\n" };
    }
    return { code: 1, stdout: "" };
  }
  if (cmd === "logcat") return cmdLogcat(state, dev, args);
  if (cmd === "echo") return { code: 0, stdout: args.join(" ") + "\n" };
  if (cmd === "true" || cmd === ":") return { code: 0, stdout: "" };
  return { code: 0, stdout: "" };
}

// ---------------------------------------------------------------------------
// ADB
// ---------------------------------------------------------------------------

const SCREENRECORD_HELP = [
  "Usage: screenrecord [options] <filename>",
  "",
  "Android screenrecord v1.3.  Records the device's display to a .mp4 file.",
  "",
  "Options:",
  "--size WIDTHxHEIGHT",
  "    Set the video size, e.g. \"1280x720\".  Default is the device's main",
  "    display resolution (if supported), 1280x720 if not.  For best results,",
  "    use a size supported by the AVC encoder.",
  "--bit-rate RATE",
  "    Set the video bit rate, in bits per second.  Value may be specified as",
  "    bits or megabits, e.g. '4000000' is equivalent to '4M'.  Default 20Mbps.",
  "--bugreport",
  "    Add additional information, such as a timestamp overlay, that is helpful",
  "    in videos captured to illustrate bugs.",
  "--time-limit TIME",
  "    Set the maximum recording time, in seconds.  Default is 180. Set to 0",
  "    to remove the time limit.",
  "--display-id ID",
  "    specify the physical display ID to record. Default is the primary display.",
  "    see \"dumpsys SurfaceFlinger --display-id\" for valid display IDs.",
  "--verbose",
  "    Display interesting information on stdout.",
  "--help",
  "    Show this message.",
  "",
  "Recording continues until Ctrl-C is hit or the time limit is reached.",
  ""
].join("\n");

/** Same text without the "Set to 0 to remove the time limit" sentence (Android 13 and older). */
const SCREENRECORD_HELP_LIMITED = SCREENRECORD_HELP.replace(" Set to 0\n    to remove the time limit.", "");

/** SPS + PPS (codec configuration, no picture). */
const H264_CONFIG = Buffer.from([
  0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f,
  0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80
]);
/** One IDR slice (a coded picture). */
const H264_IDR = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00]);

function screenrecordSetting(state, dev, key) {
  if (dev && dev[key] != null) return dev[key];
  if (state && state[key] != null) return state[key];
  return null;
}

/**
 * Parses screenrecord's command line the way the real tool does: options that
 * take a value consume the next argument, "-" (or "/dev/stdout") is stdout and
 * any other positional argument is the output file.
 */
function parseScreenrecordArgs(args) {
  const out = { timeLimit: 180, outPath: null, displayId: null, help: false, unknown: null, size: null, bitRate: null };
  const withValue = { "--size": "size", "--bit-rate": "bitRate", "--time-limit": "timeLimit", "--display-id": "displayId", "--output-format": "outputFormat" };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") { out.help = true; continue; }
    if (a === "--verbose" || a === "--bugreport" || a === "--rotate") continue;
    let key = null;
    let value = null;
    if (hasOwn(withValue, a)) {
      key = withValue[a];
      value = args[i + 1] != null ? args[++i] : null;
    } else if (a.indexOf("--") === 0 && a.indexOf("=") > 0 && hasOwn(withValue, a.slice(0, a.indexOf("=")))) {
      key = withValue[a.slice(0, a.indexOf("="))];
      value = a.slice(a.indexOf("=") + 1);
    }
    if (key) {
      if (key === "timeLimit") {
        const n = parseFloat(value);
        out.timeLimit = Number.isFinite(n) && n >= 0 ? n : 180;
      } else if (key !== "outputFormat") {
        out[key] = value;
      }
      continue;
    }
    if (a === "-" || a === "/dev/stdout") { out.outPath = "-"; continue; }
    if (a.charAt(0) === "-") { if (!out.unknown) out.unknown = a; continue; }
    out.outPath = a;
  }
  return out;
}

function runScreenrecord(state, dev, args) {
  const opts = parseScreenrecordArgs(args);
  if (opts.help) {
    const mode = screenrecordSetting(state, dev, "screenrecordHelp");
    if (mode === "binary") return { code: 0, stdout: Buffer.concat([H264_CONFIG, H264_IDR]) };
    return { code: 0, stdout: mode === "limited" ? SCREENRECORD_HELP_LIMITED : SCREENRECORD_HELP };
  }
  // adb exec-out merges stderr into stdout and exits 0 whatever screenrecord did.
  if (opts.unknown) {
    return { code: 0, stdout: "screenrecord: unknown option -- " + opts.unknown.replace(/^-+/, "") + "\n" };
  }
  if (opts.displayId != null) {
    // Builds before Android 10 have no --display-id.
    if (screenrecordSetting(state, dev, "screenrecordNoDisplayId") === true) {
      return { code: 0, stdout: "screenrecord: unknown option -- display-id\n" + SCREENRECORD_HELP_LIMITED };
    }
    if (!/^\d+$/.test(String(opts.displayId))) return { code: 0, stdout: "Invalid physical display ID\n" };
    const known = listedDisplays(state, dev)
      .map(function (d) { return d.physicalId; })
      .filter(function (id) { return id != null; });
    if (known.indexOf(String(opts.displayId)) < 0) return { code: 0, stdout: "ERROR: no display\n" };
  }
  // Output files are written into the fake device's file table, never onto the host.
  if (opts.outPath && opts.outPath !== "-") {
    const target = opts.outPath;
    withState(function (s) {
      if (!s.filesBase64 || typeof s.filesBase64 !== "object") s.filesBase64 = {};
      s.filesBase64[target] = Buffer.concat([H264_CONFIG, H264_IDR, H264_IDR]).toString("base64");
    });
    return { code: 0, stdout: "" };
  }
  // Streaming knobs (device first, then state):
  //  - screenrecordDelayMs: silence before the first bytes;
  //  - screenrecordFrames: coded pictures to send, then stay alive silently
  //    (0: only the codec configuration, like a static screen; null: forever);
  //  - screenrecordSilent: send nothing at all but stay alive.
  // Frames/silent are read again on every tick, so a test can make a static
  // screen start changing under a running recording.
  const delayMs = Math.max(0, Number(screenrecordSetting(state, dev, "screenrecordDelayMs")) || 0);
  const intervalMs = Math.max(5, Number(screenrecordSetting(state, dev, "screenrecordIntervalMs")) || 100);
  const serial = dev ? dev.serial : null;
  let maxPictures = null;
  let silent = false;
  function readKnobs() {
    let fresh = state;
    let freshDev = dev;
    try {
      fresh = loadState();
      freshDev = serial ? (findDevice(fresh, serial) || dev) : dev;
    } catch (err) {}
    const framesSetting = screenrecordSetting(fresh, freshDev, "screenrecordFrames");
    maxPictures = framesSetting == null ? null : Math.max(0, Number(framesSetting) || 0);
    silent = screenrecordSetting(fresh, freshDev, "screenrecordSilent") === true;
  }
  readKnobs();
  let stopped = false;
  let timer = null;
  let pictures = 0;
  let sentConfig = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    if (timer) { clearInterval(timer); timer = null; }
    process.exitCode = 0;
  }
  function writeNext() {
    if (stopped) return;
    readKnobs();
    if (silent) return;
    const parts = [];
    if (!sentConfig) { parts.push(H264_CONFIG); sentConfig = true; }
    if (maxPictures == null || pictures < maxPictures) { parts.push(H264_IDR); pictures++; }
    if (parts.length === 0) return;
    try { process.stdout.write(Buffer.concat(parts)); } catch (err) { stop(); }
  }
  process.stdout.on("error", function () { stop(); process.exit(0); });
  process.on("SIGTERM", function () { stop(); process.exit(0); });
  process.on("SIGINT", function () { stop(); process.exit(0); });
  // Keeps the process alive while it has nothing to send.
  const keepAlive = setInterval(function () {}, 1000);
  setTimeout(function () {
    if (stopped) return;
    writeNext();
    timer = setInterval(writeNext, intervalMs);
  }, delayMs);
  // --time-limit 0 removes the limit.
  if (Number.isFinite(opts.timeLimit) && opts.timeLimit > 0) {
    setTimeout(function () { stop(); clearInterval(keepAlive); process.exit(0); }, opts.timeLimit * 1000);
  }
  return undefined;
}

function adbVersion() {
  return "Android Debug Bridge version 1.0.41\nVersion 35.0.2-12414864\nInstalled as " + path.join(ROOT, "sdk", "platform-tools", "adb") + "\nRunning on " + process.platform + " (fake harness)\n";
}

function runAdb(state, argv) {
  if (argv[0] === "--version") {
    return { code: 0, stdout: adbVersion() };
  }
  let i = 0;
  let serial = null;
  let selectUsb = false;
  let selectEmulator = false;
  while (i < argv.length) {
    const a = argv[i];
    if (a === "-s") {
      if (!argv[i + 1]) return { code: 1, stderr: "adb: -s requires an argument\n" };
      serial = argv[i + 1];
      i += 2;
      continue;
    }
    if (a === "-d") { selectUsb = true; i++; continue; }
    if (a === "-e") { selectEmulator = true; i++; continue; }
    if (a === "-t" || a === "-H" || a === "-P" || a === "-L" || a === "--one-device") { i += 2; continue; }
    if (a === "-a" || a === "-x") { i++; continue; }
    if (a.indexOf("-") === 0) { i++; continue; }
    break;
  }
  const cmd = argv[i];
  const rest = argv.slice(i + 1);
  if (!cmd) return { code: 1, stderr: "adb: usage: adb [options] <command>\n" };

  function pick() {
    const selected = selectDevice(state, { serial: serial, usb: selectUsb, emulator: selectEmulator });
    if (selected.error) return { error: selected.error, code: selected.code };
    return { device: selected.device };
  }

  if (cmd === "version") return { code: 0, stdout: adbVersion() };
  if (cmd === "start-server" || cmd === "kill-server") return { code: 0, stdout: "" };
  if (cmd === "devices") {
    const long = rest.indexOf("-l") >= 0;
    return { code: 0, stdout: formatAdbDevices(state, long) };
  }
  if (cmd === "shell" || cmd === "exec-out") {
    const picked = pick();
    if (picked.error) return { code: picked.code, stderr: picked.error + "\n" };
    const usable = deviceUsableError(picked.device);
    if (usable) return usable;
    let tokens;
    if (cmd === "shell") tokens = shellTokens(rest);
    else if (rest.length === 1 && /\s/.test(rest[0])) tokens = tokenizeShell(rest[0]);
    else tokens = rest;
    if (tokens.length > 0 && tokens[0] === "screenrecord") {
      return runScreenrecord(state, picked.device, tokens.slice(1));
    }
    return runShellCommand(state, picked.device, tokens, cmd === "exec-out");
  }
  if (cmd === "screencap" || cmd === "cat" || cmd === "ls" || cmd === "rm") {
    const picked = pick();
    if (picked.error) return { code: picked.code, stderr: picked.error + "\n" };
    const usable = deviceUsableError(picked.device);
    if (usable) return usable;
    return runShellCommand(state, picked.device, argv.slice(i), cmd === "screencap");
  }
  if (cmd === "logcat") {
    const picked = pick();
    if (picked.error) return { code: picked.code, stderr: picked.error + "\n" };
    const usable = deviceUsableError(picked.device);
    if (usable) return usable;
    return cmdLogcat(state, picked.device, rest);
  }
  if (cmd === "emu") {
    const picked = pick();
    if (picked.error) return { code: picked.code, stderr: picked.error + "\n" };
    const usable = deviceUsableError(picked.device);
    if (usable) return usable;
    if (rest[0] === "avd" && rest[1] === "name") {
      let name = picked.device.avdName || picked.device.avd || null;
      if (!name && deviceKind(picked.device) === "emulator") {
        const first = Array.isArray(state.avds) ? state.avds.find(function (a) { return a && a.name; }) : null;
        name = first ? first.name : "Pixel_8_API_35";
      }
      if (name) return { code: 0, stdout: String(name) + "\nOK\n" };
      return { code: 0, stdout: "KO: unknown command\n" };
    }
    if (rest[0] === "avd" && rest[1] === "snapshot") {
      const action = rest[2] || "list";
      const snapName = rest[3];
      const avdName = picked.device.avdName || picked.device.avd || "Pixel_8_API_35";
      if (action === "list") {
        const snaps = state.snapshots && Array.isArray(state.snapshots[avdName]) ? state.snapshots[avdName] : [];
        let out = "List of snapshots present on all disks:\n";
        if (snaps.length > 0) out += snaps.map(function (n) { return "* " + n; }).join("\n") + "\n";
        out += "OK\n";
        return { code: 0, stdout: out };
      }
      if (action === "save" || action === "load" || action === "del") {
        if (!snapName) return { code: 1, stdout: "KO: missing snapshot name\n" };
        withState(function (s) {
          if (!s.snapshots || typeof s.snapshots !== "object") s.snapshots = {};
          if (!Array.isArray(s.snapshots[avdName])) s.snapshots[avdName] = [];
          const list = s.snapshots[avdName];
          if (action === "del") {
            s.snapshots[avdName] = list.filter(function (n) { return n !== snapName; });
          } else if (list.indexOf(snapName) < 0) {
            list.push(snapName);
          }
        });
        return { code: 0, stdout: "OK\n" };
      }
      return { code: 0, stdout: "KO: unknown snapshot command\n" };
    }
    if (rest[0] === "kill") {
      const targetSerial = picked.device.serial;
      const targetPid = picked.device.pid;
      withState(function (s) {
        if (Array.isArray(s.devices)) s.devices = s.devices.filter(function (d) { return d && d.serial !== targetSerial; });
        if (Array.isArray(s.avds)) {
          const target = s.avds.find(function (a) { return a && a.serial === targetSerial; });
          if (target) { target.state = "stopped"; delete target.serial; }
        }
      });
      if (typeof targetPid === "number" && targetPid > 0 && targetPid !== process.pid) {
        try { process.kill(targetPid, "SIGTERM"); } catch (err) {}
      }
      return { code: 0, stdout: "OK\n" };
    }
    return { code: 0, stdout: "KO: unknown command\n" };
  }
  if (cmd === "install") {
    const picked = pick();
    if (picked.error) return { code: picked.code, stderr: picked.error + "\n" };
    const usable = deviceUsableError(picked.device);
    if (usable) return usable;
    let apkPath = null;
    for (let j = rest.length - 1; j >= 0; j--) {
      if (rest[j] && rest[j].charAt(0) !== "-") { apkPath = rest[j]; break; }
    }
    if (!apkPath) return { code: 1, stderr: "adb: install requires an APK path\n" };
    const failure = picked.device.installFailure != null ? picked.device.installFailure : state.installFailure;
    if (failure) {
      const reason = typeof failure === "string" ? failure : "INSTALL_FAILED_INVALID_APK";
      return { code: 1, stderr: "adb: failed to install " + apkPath + ": " + reason + "\n" };
    }
    if (!fs.existsSync(apkPath)) {
      return { code: 1, stderr: "adb: failed to stat " + apkPath + ": No such file or directory\n" };
    }
    const meta = resolveApkMeta(state, apkPath);
    withState(function (s) {
      if (!Array.isArray(s.installedPackages)) s.installedPackages = [];
      if (s.installedPackages.indexOf(meta.packageName) < 0) s.installedPackages.push(meta.packageName);
    });
    return { code: 0, stdout: "Performing Streamed Install\nSuccess\n" };
  }
  if (cmd === "uninstall") {
    const picked = pick();
    if (picked.error) return { code: picked.code, stderr: picked.error + "\n" };
    const usable = deviceUsableError(picked.device);
    if (usable) return usable;
    const pkg = rest[rest.length - 1];
    if (pkg) {
      withState(function (s) {
        if (Array.isArray(s.installedPackages)) s.installedPackages = s.installedPackages.filter(function (p) { return p !== pkg; });
      });
    }
    return { code: 0, stdout: "Success\n" };
  }
  if (cmd === "pull") {
    const picked = pick();
    if (picked.error) return { code: picked.code, stderr: picked.error + "\n" };
    const usable = deviceUsableError(picked.device);
    if (usable) return usable;
    const remote = rest[0];
    let local = rest[1];
    if (!remote) return { code: 1, stderr: "adb: pull requires a remote path\n" };
    let data = null;
    if (state.files && hasOwn(state.files, remote)) data = Buffer.from(String(state.files[remote]), "utf8");
    else if (state.filesBase64 && hasOwn(state.filesBase64, remote)) data = Buffer.from(state.filesBase64[remote], "base64");
    if (!data) return { code: 1, stderr: "adb: error: remote object '" + remote + "' does not exist\n" };
    if (!local) local = path.basename(remote);
    try {
      if (fs.existsSync(local) && fs.statSync(local).isDirectory()) local = path.join(local, path.basename(remote));
      fs.writeFileSync(local, data);
    } catch (err) {
      return { code: 1, stderr: "adb: error: " + (err && err.message ? err.message : String(err)) + "\n" };
    }
    return { code: 0, stdout: "1 file pulled, 0 skipped.\n" };
  }
  if (cmd === "push") {
    const picked = pick();
    if (picked.error) return { code: picked.code, stderr: picked.error + "\n" };
    const usable = deviceUsableError(picked.device);
    if (usable) return usable;
    const local = rest[0];
    const remote = rest[1];
    if (!local || !remote) return { code: 1, stderr: "adb: push requires local and remote paths\n" };
    if (!fs.existsSync(local)) return { code: 1, stderr: "adb: error: cannot stat '" + local + "': No such file or directory\n" };
    const data = fs.readFileSync(local);
    withState(function (s) {
      if (!s.filesBase64 || typeof s.filesBase64 !== "object") s.filesBase64 = {};
      s.filesBase64[remote] = data.toString("base64");
    });
    return { code: 0, stdout: "1 file pushed, 0 skipped.\n" };
  }
  if (cmd === "connect") {
    const addr = rest[0];
    if (!addr) return { code: 1, stderr: "adb: connect requires an address\n" };
    if (state.wirelessConnectFailure) {
      const reason = typeof state.wirelessConnectFailure === "string" ? state.wirelessConnectFailure : "Connection refused";
      return { code: 0, stdout: "failed to connect to '" + addr + "': " + reason + "\n" };
    }
    withState(function (s) {
      if (!Array.isArray(s.devices)) s.devices = [];
      const existing = s.devices.find(function (d) { return d && d.serial === addr; });
      if (existing) {
        existing.state = "device";
        existing.connection = "network";
      } else {
        s.devices.push({
          serial: addr,
          state: "device",
          kind: "physical",
          connection: "network",
          model: "Pixel 8",
          manufacturer: "Google",
          transportId: s.devices.length + 1
        });
      }
    });
    return { code: 0, stdout: "connected to " + addr + "\n" };
  }
  if (cmd === "disconnect") {
    const addr = rest[0];
    withState(function (s) {
      if (!Array.isArray(s.devices)) return;
      s.devices = s.devices.filter(function (d) {
        if (!d) return false;
        if (addr) return d.serial !== addr;
        return deviceConnection(d) !== "network";
      });
    });
    return { code: 0, stdout: (addr ? "disconnected " + addr : "disconnected everything") + "\n" };
  }
  if (cmd === "pair") {
    const addr = rest[0];
    const code = rest[1];
    if (!addr || !code) return { code: 1, stderr: "Usage: adb pair <address> <code>\n" };
    if (state.wirelessPairFailure) {
      const reason = typeof state.wirelessPairFailure === "string" ? state.wirelessPairFailure : "Wrong password or connection was dropped.";
      return { code: 1, stdout: "Failed: " + reason + "\n" };
    }
    if (state.pairingCode != null && String(state.pairingCode) !== String(code)) {
      return { code: 1, stdout: "Failed: Wrong password or connection was dropped.\n" };
    }
    return { code: 0, stdout: "Successfully paired to " + addr + " [guid=adb-fake-harness]\n" };
  }
  if (cmd === "mdns") {
    if (rest[0] === "services") {
      const services = Array.isArray(state.mdnsServices) ? state.mdnsServices : [];
      let out = "List of discovered mdns services\n";
      if (services.length > 0) out += services.join("\n") + "\n";
      return { code: 0, stdout: out };
    }
    return { code: 0, stdout: "" };
  }
  if (cmd === "get-state") {
    const picked = pick();
    if (picked.error) return { code: picked.code, stderr: picked.error + "\n" };
    const usable = deviceUsableError(picked.device);
    if (usable) return usable;
    return { code: 0, stdout: "device\n" };
  }
  if (cmd === "get-serialno") {
    const picked = pick();
    if (picked.error) return { code: picked.code, stderr: picked.error + "\n" };
    return { code: 0, stdout: String(picked.device.serial) + "\n" };
  }
  if (cmd === "wait-for-device") {
    const deadline = Date.now() + 2000;
    for (;;) {
      const current = loadState();
      const list = Array.isArray(current.devices) ? current.devices : [];
      const found = serial
        ? list.find(function (d) { return d && d.serial === serial && normalizeDeviceState(d.state) === "device"; })
        : list.find(function (d) { return d && normalizeDeviceState(d.state) === "device"; });
      if (found) return { code: 0, stdout: "" };
      if (Date.now() > deadline) return { code: 1, stderr: "adb: device offline\n" };
      sleepSync(25);
    }
  }
  if (cmd === "tcpip") {
    return { code: 0, stdout: "restarting in TCP mode port: " + (rest[0] || "5555") + "\n" };
  }
  if (cmd === "forward" || cmd === "reverse" || cmd === "reboot" || cmd === "root" || cmd === "remount" || cmd === "sideload" || cmd === "bugreport") {
    return { code: 0, stdout: cmd === "sideload" ? "Success\n" : "" };
  }
  return { code: 1, stderr: "adb: unknown command " + cmd + "\n" };
}

// ---------------------------------------------------------------------------
// emulator
// ---------------------------------------------------------------------------

function runEmulator(state, argv) {
  if (argv.indexOf("-version") >= 0 || argv.indexOf("--version") >= 0) {
    process.stdout.write("Android emulator version 35.2.10.0 (build_id 12414864) (fake harness)\n");
    process.exitCode = 0;
    return;
  }
  if (argv.length === 0 || argv.indexOf("-help") >= 0 || argv.indexOf("--help") >= 0) {
    process.stdout.write("Android emulator version 35.2.10.0 (build_id 12414864) (fake harness)\nUsage: emulator [options] -avd <name>\n");
    process.exitCode = argv.length === 0 ? 1 : 0;
    return;
  }
  if (argv.indexOf("-list-avds") >= 0) {
    const names = [];
    const seen = {};
    for (const avd of (Array.isArray(state.avds) ? state.avds : [])) {
      if (avd && avd.name && !seen[avd.name]) { seen[avd.name] = true; names.push(avd.name); }
    }
    if (names.length === 0) {
      try {
        for (const entry of fs.readdirSync(AVD_HOME)) {
          if (entry.endsWith(".avd")) {
            const name = entry.slice(0, -4);
            if (!seen[name]) { seen[name] = true; names.push(name); }
          }
        }
      } catch (err) {}
    }
    process.stdout.write(names.length ? names.join("\n") + "\n" : "");
    process.exitCode = 0;
    return;
  }
  let avdName = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-avd" && argv[i + 1]) { avdName = argv[i + 1]; break; }
    if (argv[i].indexOf("-avd=") === 0) { avdName = argv[i].slice(5); break; }
  }
  if (!avdName) {
    process.stderr.write("emulator: ERROR: missing -avd <name>\n");
    process.exitCode = 1;
    return;
  }
  let port = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-port" && argv[i + 1]) { port = parseInt(argv[i + 1], 10); break; }
  }
  const failure = state.emulatorFailure != null ? state.emulatorFailure : (state.emulator && state.emulator.failure);
  if (failure) {
    process.stderr.write((typeof failure === "string" ? failure : "emulator: ERROR: failed to start AVD " + avdName) + "\n");
    process.exitCode = 1;
    return;
  }
  const avd = (Array.isArray(state.avds) ? state.avds : []).find(function (a) { return a && a.name === avdName; });
  if (!avd) {
    process.stderr.write("ERROR   | Unknown AVD name [" + avdName + "], use -list-avds to see valid list.\n");
    process.exitCode = 1;
    return;
  }
  const used = {};
  for (const d of (Array.isArray(state.devices) ? state.devices : [])) {
    const m = /^emulator-(\d+)$/.exec(String((d && d.serial) || ""));
    if (m) used[m[1]] = true;
  }
  if (!port || !Number.isFinite(port)) {
    port = 5554;
    while (used[String(port)]) port += 2;
  }
  const serial = "emulator-" + port;
  const delay = Number(state.bootDelayMs != null ? state.bootDelayMs : (state.emulator && state.emulator.bootDelayMs)) || 0;
  const bootCompleted = state.bootCompleted != null ? state.bootCompleted : true;
  const avdDisplay = avd.display && typeof avd.display === "object" ? avd.display : {};
  const avdWidth = avd.width || avdDisplay.physicalWidth || 1080;
  const avdHeight = avd.height || avdDisplay.physicalHeight || 2400;
  const avdDensity = avd.density || avdDisplay.physicalDensity || 420;
  withState(function (s) {
    if (!Array.isArray(s.devices)) s.devices = [];
    s.devices = s.devices.filter(function (d) { return d && d.serial !== serial; });
    const existingAvd = (Array.isArray(s.avds) ? s.avds : []).find(function (a) { return a && a.name === avdName; }) || avd;
    const api = existingAvd.apiLevel != null ? existingAvd.apiLevel : 35;
    const dev = {
      serial: serial,
      kind: "emulator",
      connection: "emulator",
      state: "device",
      avdName: avdName,
      model: existingAvd.model || "Pixel 8",
      manufacturer: existingAvd.manufacturer || "Google",
      androidRelease: existingAvd.androidRelease || releaseForApi(api),
      sdkInt: api,
      abi: existingAvd.abi || "x86_64",
      product: existingAvd.product || "sdk_gphone64_x86_64",
      device: existingAvd.device || "emu64xa",
      transportId: s.devices.length + 1,
      bootCompleted: delay > 0 ? false : bootCompleted,
      display: {
        physicalWidth: avdWidth,
        physicalHeight: avdHeight,
        physicalDensity: avdDensity,
        rotation: 0
      },
      pid: process.pid
    };
    s.devices.push(dev);
    if (Array.isArray(s.avds)) {
      const target = s.avds.find(function (a) { return a && a.name === avdName; });
      if (target) {
        target.state = "running";
        target.serial = serial;
      }
    }
  });
  let finished = false;
  let bootTimer = null;
  if (delay > 0) {
    bootTimer = setTimeout(function () {
      try {
        withState(function (s) {
          const dev = (Array.isArray(s.devices) ? s.devices : []).find(function (d) { return d && d.serial === serial; });
          if (dev) dev.bootCompleted = bootCompleted;
        });
      } catch (err) {}
    }, delay);
  }
  function cleanup() {
    if (finished) return;
    finished = true;
    if (bootTimer) clearTimeout(bootTimer);
    try {
      withState(function (s) {
        if (Array.isArray(s.devices)) s.devices = s.devices.filter(function (d) { return d && d.serial !== serial; });
        if (Array.isArray(s.avds)) {
          const target = s.avds.find(function (a) { return a && a.name === avdName; });
          if (target) {
            target.state = "stopped";
            delete target.serial;
          }
        }
      });
    } catch (err) {}
  }
  function onSignal() {
    cleanup();
    process.exit(0);
  }
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  process.on("SIGHUP", onSignal);
  process.on("exit", cleanup);
  try {
    fs.appendFileSync(path.join(ROOT, "emulator-pids"), String(process.pid) + "\n");
  } catch (err) {}
  setInterval(function () {
    if (!fs.existsSync(ROOT)) {
      cleanup();
      process.exit(0);
    }
  }, 1500);
  setInterval(function () {}, 60000);
  process.stdout.write("INFO    | Android emulator version 35.2.10.0 (fake harness)\nINFO    | Started AVD " + avdName + " as " + serial + "\n");
}

// ---------------------------------------------------------------------------
// avdmanager
// ---------------------------------------------------------------------------

function formatAvdList(state) {
  const avds = Array.isArray(state.avds) ? state.avds : [];
  const out = ["Available Android Virtual Devices:"];
  for (const avd of avds) {
    if (!avd || !avd.name) continue;
    const api = avd.apiLevel != null ? avd.apiLevel : 35;
    const release = releaseForApi(api);
    const abi = avd.abi || "x86_64";
    const tag = avd.tag || "google_apis";
    const deviceProfile = avd.deviceProfile || "pixel_8";
    const targetLabel = avd.target ? avd.target : ("Android " + release + " (API " + api + ")");
    out.push("    Name: " + avd.name);
    out.push("  Device: " + deviceProfile + " (Google)");
    out.push("    Path: " + path.join(AVD_HOME, avd.name + ".avd"));
    out.push("  Target: " + targetLabel);
    out.push("          Based on: Android " + release + " (API " + api + ") Tag/ABI: " + tag + "/" + abi);
    out.push("    Skin: " + deviceProfile);
    out.push("  Sdcard: 512M");
    out.push("  Snapshot: " + (avd.snapshot ? "yes" : "no"));
    out.push("---------");
  }
  return out.join("\n") + "\n";
}

function runAvdmanager(state, argv) {
  if (argv[0] === "-v" || argv[0] === "--version" || argv[0] === "version") {
    return { code: 0, stdout: "Android Command Line Tools 19.0 (fake harness)\n" };
  }
  const failure = state.avdmanagerFailure;
  if (failure) {
    return { code: 1, stderr: (typeof failure === "string" ? failure : "avdmanager: failed") + "\n" };
  }
  const cmd = argv[0];
  if (cmd === "list") {
    const sub = argv[1] || "";
    if (sub === "avd") {
      const compact = argv.indexOf("-c") >= 0;
      if (compact) {
        const names = (Array.isArray(state.avds) ? state.avds : []).filter(function (a) { return a && a.name; }).map(function (a) { return a.name; });
        return { code: 0, stdout: names.length ? names.join("\n") + "\n" : "" };
      }
      return { code: 0, stdout: formatAvdList(state) };
    }
    if (sub === "target") {
      return { code: 0, stdout: "Available Android targets:\n----------\nid: 1 or \"android-35\"\n     Name: Android 15.0\n     Type: Platform\n     API level: 35\n" };
    }
    if (sub === "device") {
      return { code: 0, stdout: "Available devices definitions:\nid: 1 or \"pixel_8\"\n    Name: Pixel 8\n    OEM : Google\n" };
    }
    return { code: 0, stdout: "Available Android Virtual Devices:\n" };
  }
  if (cmd === "create") {
    if (argv[1] !== "avd") return { code: 1, stderr: "avdmanager: unsupported create command\n" };
    let name = null;
    let pkg = null;
    let deviceProfile = null;
    let abi = null;
    for (let i = 2; i < argv.length; i++) {
      const a = argv[i];
      if ((a === "-n" || a === "--name") && argv[i + 1]) { name = argv[++i]; continue; }
      if ((a === "-k" || a === "--package") && argv[i + 1]) { pkg = argv[++i]; continue; }
      if ((a === "-d" || a === "--device") && argv[i + 1]) { deviceProfile = argv[++i]; continue; }
      if (a === "--abi" && argv[i + 1]) { abi = argv[++i]; continue; }
    }
    if (!name) return { code: 1, stderr: "avdmanager: missing -n <name>\n" };
    const parts = pkg ? String(pkg).split(";") : [];
    const apiMatch = /android-(\d+)/.exec(pkg || "");
    const api = apiMatch ? parseInt(apiMatch[1], 10) : 35;
    const tag = parts.length >= 4 ? parts[2] : "google_apis";
    const pkgAbi = parts.length >= 4 ? parts[3] : (abi || "x86_64");
    withState(function (s) {
      if (!Array.isArray(s.avds)) s.avds = [];
      s.avds = s.avds.filter(function (a) { return a && a.name !== name; });
      s.avds.push({
        name: name,
        apiLevel: api,
        target: "android-" + api,
        deviceProfile: deviceProfile || "pixel_8",
        abi: abi || pkgAbi,
        tag: tag,
        state: "stopped",
        width: 1080,
        height: 2400,
        density: 420
      });
      syncAvdFilesInShim(s);
    });
    return { code: 0, stdout: "" };
  }
  if (cmd === "delete") {
    if (argv[1] !== "avd") return { code: 1, stderr: "avdmanager: unsupported delete command\n" };
    let name = null;
    for (let i = 2; i < argv.length; i++) {
      if ((argv[i] === "-n" || argv[i] === "--name") && argv[i + 1]) { name = argv[++i]; continue; }
    }
    if (!name) return { code: 1, stderr: "avdmanager: missing -n <name>\n" };
    withState(function (s) {
      if (Array.isArray(s.avds)) s.avds = s.avds.filter(function (a) { return a && a.name !== name; });
      syncAvdFilesInShim(s);
    });
    return { code: 0, stdout: "" };
  }
  return { code: 0, stdout: "" };
}

// ---------------------------------------------------------------------------
// aapt2
// ---------------------------------------------------------------------------

function runAapt2(state, argv) {
  if (argv[0] === "version" || argv[0] === "--version" || argv[0] === "-v") {
    return { code: 0, stdout: "Android Asset Packaging Tool (aapt) 2.19-12414864\n" };
  }
  const failure = state.aapt2Failure;
  if (failure) {
    return { code: 1, stderr: (typeof failure === "string" ? failure : "error: failed to open APK") + "\n" };
  }
  if (argv[0] === "dump") {
    const sub = argv[1] || "";
    let apk = null;
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] && argv[i].charAt(0) !== "-") apk = argv[i];
    }
    if (sub === "badging") {
      if (!apk) return { code: 1, stderr: "error: no APK specified\n" };
      const cfg = findBadgingConfig(state, apk);
      if (typeof cfg === "string") {
        return { code: 0, stdout: cfg.endsWith("\n") ? cfg : cfg + "\n" };
      }
      if (cfg && typeof cfg === "object") {
        return { code: 0, stdout: formatBadging(cfg, apk) };
      }
      if (!fs.existsSync(apk)) {
        return { code: 1, stderr: "error: failed to open APK: " + apk + ": No such file or directory\n" };
      }
      return { code: 0, stdout: formatBadging({}, apk) };
    }
    if (sub === "packagename") {
      if (!apk) return { code: 1, stderr: "error: no APK specified\n" };
      const meta = resolveApkMeta(state, apk);
      return { code: 0, stdout: meta.packageName + "\n" };
    }
    return { code: 0, stdout: "" };
  }
  return { code: 0, stdout: "" };
}

// ---------------------------------------------------------------------------
// ffmpeg (mock MJPEG generator + capability probes)
// ---------------------------------------------------------------------------

function parseFfmpegDims(state, argv) {
  if (state.ffmpegWidth != null && state.ffmpegHeight != null) {
    return { width: Math.max(1, Number(state.ffmpegWidth) || 8), height: Math.max(1, Number(state.ffmpegHeight) || 8) };
  }
  let inputW = null;
  let inputH = null;
  let outW = null;
  let outH = null;
  const joined = argv.join(" ");
  const sizeRe = /(?:^|\s)(?:-s|-video_size)\s+(\d+)x(\d+)/g;
  let m;
  while ((m = sizeRe.exec(joined)) !== null) {
    inputW = parseInt(m[1], 10);
    inputH = parseInt(m[2], 10);
  }
  const scaleRe = /scale=(?:w=)?(\d+):(?:h=)?(-?\d+)/g;
  let scaleW = null;
  let scaleH = null;
  while ((m = scaleRe.exec(joined)) !== null) {
    scaleW = parseInt(m[1], 10);
    scaleH = parseInt(m[2], 10);
  }
  if (state.ffmpegWidth != null) outW = Number(state.ffmpegWidth);
  else if (scaleW != null) outW = scaleW;
  else if (inputW != null) outW = inputW;
  if (state.ffmpegHeight != null) {
    outH = Number(state.ffmpegHeight);
  } else if (scaleH != null && scaleH > 0) {
    outH = scaleH;
  } else if (scaleW != null) {
    const sd = state.display && typeof state.display === "object" ? state.display : {};
    let baseW = inputW || (sd.overrideWidth != null ? sd.overrideWidth : sd.physicalWidth) || 1080;
    let baseH = inputH || (sd.overrideHeight != null ? sd.overrideHeight : sd.physicalHeight) || 2400;
    if (!inputW && (Number(sd.rotation) === 1 || Number(sd.rotation) === 3)) {
      const tmp = baseW;
      baseW = baseH;
      baseH = tmp;
    }
    outH = Math.max(2, Math.round(scaleW * baseH / baseW));
    if (outH % 2 !== 0) outH += 1;
  } else if (inputH != null) {
    outH = inputH;
  }
  if (outW == null) outW = 8;
  if (outH == null || outH <= 0) outH = 8;
  return { width: Math.max(1, Math.floor(outW)), height: Math.max(1, Math.floor(outH)) };
}

function parseFfmpegMaxFrames(state, argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === "-frames:v" || a === "-vframes" || a === "-frames") && argv[i + 1] != null) {
      const n = parseInt(argv[i + 1], 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
    if (a.indexOf("-frames:v=") === 0 || a.indexOf("-vframes=") === 0) {
      const n = parseInt(a.split("=")[1], 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  if (state.ffmpegMaxFrames != null) {
    const n = Number(state.ffmpegMaxFrames);
    if (Number.isFinite(n) && n > 0) return n;
  }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "-t" && argv[i + 1] != null) {
      const secs = parseFloat(argv[i + 1]);
      if (Number.isFinite(secs) && secs > 0) {
        const interval = Number(state.ffmpegIntervalMs != null ? state.ffmpegIntervalMs : 50) || 50;
        return Math.max(1, Math.ceil(secs * 1000 / interval));
      }
    }
  }
  return null;
}

function parseFfmpegOutputPath(argv) {
  const withValue = {
    "-f": 1, "-pix_fmt": 1, "-s": 1, "-r": 1, "-i": 1, "-vf": 1, "-filter:v": 1,
    "-vcodec": 1, "-c:v": 1, "-q:v": 1, "-b:v": 1, "-frames:v": 1, "-vframes": 1,
    "-t": 1, "-loglevel": 1, "-video_size": 1, "-threads": 1, "-preset": 1,
    "-crf": 1, "-maxrate": 1, "-bufsize": 1, "-g": 1, "-keyint_min": 1,
    "-sc_threshold": 1, "-movflags": 1, "-ss": 1, "-v": 1, "-af": 1
  };
  let out = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (hasOwn(withValue, a)) {
      if (withValue[a] === 1) i++;
      continue;
    }
    if (a.charAt(0) === "-") continue;
    out = a;
  }
  if (!out || out === "-" || out === "pipe:1" || out === "pipe:" || out === "/dev/stdout") return null;
  return out;
}

function runFfmpeg(state, argv) {
  const has = function (flag) { return argv.indexOf(flag) >= 0; };
  const caps = Object.assign({ h264Decode: true, mjpegEncode: true, rawvideoDemux: true }, state.ffmpegCapabilities || state.ffmpegCaps || {});
  if (argv.length === 0 || has("-version") || has("--version")) {
    process.stdout.write("ffmpeg version 7.1-fake Copyright (c) 2000-2024 the FFmpeg developers\nbuilt with fake harness\nconfiguration: --enable-fake\nlibavutil      59. 39.100 / 59. 39.100\n");
    process.exitCode = 0;
    return;
  }
  if (has("-decoders")) {
    let out = "Decoders:\n V..... = Video\n ------\n";
    if (caps.h264Decode !== false) out += " V....D h264                 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10\n";
    if (caps.mjpegEncode !== false) out += " V..... mjpeg                MJPEG (Motion JPEG)\n";
    process.stdout.write(out);
    process.exitCode = 0;
    return;
  }
  if (has("-encoders")) {
    let out = "Encoders:\n V..... = Video\n ------\n";
    if (caps.mjpegEncode !== false) out += " V..... mjpeg                MJPEG (Motion JPEG)\n";
    if (caps.h264Decode !== false) out += " V..... libx264              libx264 H.264 / AVC\n";
    process.stdout.write(out);
    process.exitCode = 0;
    return;
  }
  if (has("-formats")) {
    let out = "File formats:\n D. = Demuxing supported\n .E = Muxing supported\n --\n";
    if (caps.rawvideoDemux !== false) out += " DE rawvideo           raw video\n";
    out += " DE image2pipe         piped image2 sequence\n .E mjpeg              raw MJPEG video\n";
    process.stdout.write(out);
    process.exitCode = 0;
    return;
  }
  if (has("-h") || has("-help") || has("--help")) {
    process.stdout.write("ffmpeg fake harness: mock MJPEG generator\n");
    process.exitCode = 0;
    return;
  }

  const maxFrames = parseFfmpegMaxFrames(state, argv);
  const joinedArgs = argv.join(" ");
  const inputAt = argv.indexOf("-i");
  const outCodecAt = inputAt >= 0 ? argv.indexOf("-c:v", inputAt) : -1;
  // One-shot conversions to PNG (scaled screenshots) really produce a PNG.
  const encodeImage = function (width, height) {
    return maxFrames != null && outCodecAt >= 0 && argv[outCodecAt + 1] === "png"
      ? makePng(width, height)
      : makeJpeg(width, height);
  };
  // A one-shot PNG conversion with no scale filter keeps the PNG's own size, like
  // real ffmpeg: read the whole PNG from stdin first and take IHDR's dimensions.
  if (
    maxFrames != null &&
    /-c:v png -i pipe:0/.test(joinedArgs) &&
    !/scale=/.test(joinedArgs) &&
    state.ffmpegWidth == null &&
    state.ffmpegHeight == null &&
    !parseFfmpegOutputPath(argv)
  ) {
    const chunks = [];
    process.stdin.on("data", function (chunk) { chunks.push(chunk); });
    process.stdin.on("error", function () {});
    process.stdin.on("end", function () {
      const input = Buffer.concat(chunks);
      const sig = input.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      let width = 8;
      let height = 8;
      if (sig >= 0 && input.length >= sig + 24 && input.toString("ascii", sig + 12, sig + 16) === "IHDR") {
        width = input.readUInt32BE(sig + 16) || 8;
        height = input.readUInt32BE(sig + 20) || 8;
      }
      process.stdout.write(encodeImage(width, height));
      process.exitCode = 0;
    });
    process.stdin.resume();
    return;
  }
  const dims = parseFfmpegDims(state, argv);
  const intervalMs = Math.max(1, Number(state.ffmpegIntervalMs != null ? state.ffmpegIntervalMs : 50) || 50);
  const jpeg = encodeImage(dims.width, dims.height);
  const outputPath = parseFfmpegOutputPath(argv);
  if (outputPath) {
    try {
      fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
      fs.writeFileSync(outputPath, jpeg);
      process.exitCode = 0;
    } catch (err) {
      process.exitCode = 1;
    }
    return;
  }
  let sent = 0;
  let timer = null;
  let stopped = false;
  function stop(code) {
    if (stopped) return;
    stopped = true;
    if (timer) { clearInterval(timer); timer = null; }
    process.exitCode = code;
  }
  function writeFrame() {
    if (stopped) return;
    if (maxFrames != null && sent >= maxFrames) { stop(0); return; }
    try {
      process.stdout.write(jpeg);
    } catch (err) {
      stop(0);
      return;
    }
    sent++;
    if (maxFrames != null && sent >= maxFrames) stop(0);
  }
  process.stdout.on("error", function () { stop(0); process.exit(0); });
  process.on("SIGTERM", function () { stop(0); process.exit(0); });
  process.on("SIGINT", function () { stop(0); process.exit(0); });
  let stdinBytes = 0;
  const inputFormat = argv.indexOf("-f") >= 0 ? argv[argv.indexOf("-f") + 1] : null;
  if (state.ffmpegFramesFromInput === true && inputFormat === "h264") {
    // Decoder-faithful mode: one JPEG per coded picture (IDR or non-IDR slice
    // NAL) received on stdin; codec configuration and access unit delimiters
    // alone produce nothing, exactly like a real decoder on a static screen.
    const keepAlive = setInterval(function () {}, 1000);
    let tail = Buffer.alloc(0);
    process.stdin.on("data", function (chunk) {
      stdinBytes += chunk.length;
      const data = Buffer.concat([tail, chunk]);
      let pictures = 0;
      for (let i = 0; i + 3 < data.length; i++) {
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
          const type = data[i + 3] & 0x1f;
          if (type === 1 || type === 5) pictures++;
          i += 2;
        }
      }
      tail = data.subarray(Math.max(0, data.length - 3));
      for (let n = 0; n < pictures; n++) writeFrame();
    });
    process.stdin.on("end", function () { stop(0); clearInterval(keepAlive); });
    process.stdin.on("error", function () {});
    process.stdin.resume();
    return;
  }
  try {
    if (process.stdin && !process.stdin.destroyed) {
      process.stdin.on("data", function (chunk) { stdinBytes += chunk.length; });
      process.stdin.on("end", function () { if (stdinBytes > 0 && maxFrames == null) stop(0); });
      process.stdin.on("error", function () {});
      process.stdin.resume();
    }
  } catch (err) {}
  writeFrame();
  if (!stopped && (maxFrames == null || sent < maxFrames)) {
    timer = setInterval(writeFrame, intervalMs);
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function run(tool) {
  const argv = process.argv.slice(2);
  appendLog(tool, argv);
  let result;
  try {
    const state = loadState();
    if (tool === "adb") result = runAdb(state, argv);
    else if (tool === "aapt2") result = runAapt2(state, argv);
    else if (tool === "avdmanager") result = runAvdmanager(state, argv);
    else if (tool === "emulator") { runEmulator(state, argv); return; }
    else if (tool === "ffmpeg") { runFfmpeg(state, argv); return; }
    else result = { code: 1, stderr: "unknown fake tool: " + tool + "\n" };
  } catch (err) {
    result = { code: 1, stderr: (err && err.stack ? err.stack : String(err)) + "\n" };
  }
  emitResult(result);
}

module.exports = { run: run };
`;

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

function deepMerge(base: unknown, patch: unknown): unknown {
  if (patch === undefined) return base;
  if (patch === null) return null;
  if (Array.isArray(patch)) return patch.map((item) => cloneJson(item));
  if (typeof patch === "object") {
    const out: Record<string, unknown> =
      base && typeof base === "object" && !Array.isArray(base)
        ? { ...(base as Record<string, unknown>) }
        : {};
    for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
      if (value === undefined) continue;
      out[key] = deepMerge(out[key], value);
    }
    return out;
  }
  return patch;
}

function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneJson(item)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = cloneJson(item);
    }
    return out as T;
  }
  return value;
}

function writeStateFile(statePath: string, state: FakeAndroidState): void {
  const text = JSON.stringify(state, null, 2);
  const tmp = `${statePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    fs.writeFileSync(tmp, text, "utf8");
    try {
      fs.renameSync(tmp, statePath);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure.
      }
      fs.writeFileSync(statePath, text, "utf8");
    }
  } catch {
    fs.writeFileSync(statePath, text, "utf8");
  }
}

function releaseForApi(api: number | undefined): string {
  switch (Number(api)) {
    case 35:
      return "15";
    case 34:
      return "14";
    case 33:
      return "13";
    case 32:
    case 31:
      return "12";
    case 30:
      return "11";
    case 29:
      return "10";
    case 28:
      return "9";
    default:
      return "15";
  }
}

function syncAvdFiles(avdHome: string, state: FakeAndroidState): void {
  const avds = Array.isArray(state.avds) ? state.avds : [];
  fs.mkdirSync(avdHome, { recursive: true });
  const keep = new Set<string>();
  for (const avd of avds) {
    if (!avd || !avd.name) continue;
    keep.add(avd.name);
    const dir = path.join(avdHome, `${avd.name}.avd`);
    fs.mkdirSync(dir, { recursive: true });
    const api = avd.apiLevel !== undefined ? Number(avd.apiLevel) : 35;
    const abi = avd.abi ?? "x86_64";
    const arch = abi.startsWith("arm") ? "arm64" : "x86_64";
    const deviceProfile = avd.deviceProfile ?? "pixel_8";
    const width = avd.width ?? avd.display?.physicalWidth ?? 1080;
    const height = avd.height ?? avd.display?.physicalHeight ?? 2400;
    const density = avd.density ?? avd.display?.physicalDensity ?? 420;
    const target = avd.target ?? `android-${api}`;
    const tag = avd.tag ?? "google_apis";
    const config: Record<string, string> = {
      AvdId: avd.name,
      "PlayStore.enabled": "false",
      "abi.type": abi,
      "avd.ini.displayname": avd.name,
      "avd.ini.encoding": "UTF-8",
      "disk.dataPartition.size": "6G",
      "fastboot.chosenSnapshotFile": "",
      "fastboot.forceChosenSnapshotBoot": "no",
      "fastboot.forceColdBoot": "no",
      "fastboot.forceFastBoot": "yes",
      "hw.accelerometer": "yes",
      "hw.audioInput": "yes",
      "hw.battery": "yes",
      "hw.camera.back": "virtualscene",
      "hw.camera.front": "emulated",
      "hw.cpu.arch": arch,
      "hw.cpu.ncore": "4",
      "hw.dPad": "no",
      "hw.device.manufacturer": avd.manufacturer ?? "Google",
      "hw.device.name": deviceProfile,
      "hw.gps": "yes",
      "hw.keyboard": "yes",
      "hw.lcd.density": String(density),
      "hw.lcd.height": String(height),
      "hw.lcd.width": String(width),
      "hw.mainKeys": "no",
      "hw.ramSize": "2048",
      "hw.sdCard": "yes",
      "hw.sensors.orientation": "yes",
      "hw.sensors.proximity": "yes",
      "hw.trackBall": "no",
      "image.sysdir.1": `system-images;${target};${tag};${abi}/`,
      "runtime.network.latency": "none",
      "runtime.network.speed": "full",
      "tag.display": avd.tagDisplay ?? "Google APIs",
      "tag.id": tag,
      target,
      "vm.heapSize": "256",
    };
    if (avd.config && typeof avd.config === "object") {
      for (const [key, value] of Object.entries(avd.config)) config[key] = String(value);
    }
    const configText = Object.keys(config)
      .sort()
      .map((key) => `${key}=${config[key]}`)
      .join("\n");
    fs.writeFileSync(path.join(dir, "config.ini"), `${configText}\n`, "utf8");
    const iniText = [
      "avd.ini.encoding=UTF-8",
      `path=${dir}`,
      `path.rel=avd/${avd.name}.avd`,
      `target=${target}`,
    ].join("\n");
    fs.writeFileSync(path.join(avdHome, `${avd.name}.ini`), `${iniText}\n`, "utf8");
  }
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(avdHome);
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (entry.endsWith(".avd")) {
      const name = entry.slice(0, -4);
      if (!keep.has(name)) {
        try {
          fs.rmSync(path.join(avdHome, entry), { recursive: true, force: true });
        } catch {
          // Ignore cleanup failure.
        }
      }
    } else if (entry.endsWith(".ini")) {
      const name = entry.slice(0, -4);
      if (!keep.has(name)) {
        try {
          fs.unlinkSync(path.join(avdHome, entry));
        } catch {
          // Ignore cleanup failure.
        }
      }
    }
  }
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i] as number;
    for (let k = 0; k < 8; k += 1) {
      crc = crc & 1 ? (0xedb88320 ^ (crc >>> 1)) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeMinimalZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const data = entry.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    chunks.push(local, data);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0x21, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    central.push(cd);
    offset += local.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

let windowsShimExeCache: string | null = null;

// C# 5 compatible launcher compiled once per machine with the .NET Framework 4
// csc.exe built into Windows. A native .exe is required because Node's
// child_process.spawn with shell:false rejects .bat/.cmd files with EINVAL.
const WINDOWS_SHIM_CS = [
  "using System;",
  "using System.Diagnostics;",
  "using System.IO;",
  "using System.Text;",
  "",
  "class Program",
  "{",
  "    static string QuoteArg(string arg)",
  "    {",
  "        if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\\t', '\"', '\\n', '\\v' }) < 0)",
  "            return arg;",
  "        StringBuilder sb = new StringBuilder();",
  "        sb.Append('\"');",
  "        int backslashes = 0;",
  "        for (int i = 0; i < arg.Length; i++)",
  "        {",
  "            char c = arg[i];",
  "            if (c == '\\\\')",
  "            {",
  "                backslashes++;",
  "            }",
  "            else if (c == '\"')",
  "            {",
  "                sb.Append('\\\\', backslashes * 2 + 1);",
  "                sb.Append('\"');",
  "                backslashes = 0;",
  "            }",
  "            else",
  "            {",
  "                if (backslashes > 0)",
  "                {",
  "                    sb.Append('\\\\', backslashes);",
  "                    backslashes = 0;",
  "                }",
  "                sb.Append(c);",
  "            }",
  "        }",
  "        if (backslashes > 0)",
  "            sb.Append('\\\\', backslashes * 2);",
  "        sb.Append('\"');",
  "        return sb.ToString();",
  "    }",
  "",
  "    static int Main(string[] args)",
  "    {",
  "        string exePath = System.Reflection.Assembly.GetExecutingAssembly().Location;",
  "        string[] lines = File.ReadAllLines(exePath + \".shim\", Encoding.UTF8);",
  "        string nodePath = lines.Length > 0 ? lines[0] : \"node\";",
  "        string entryPath = lines.Length > 1 ? lines[1] : \"\";",
  "        StringBuilder arguments = new StringBuilder();",
  "        arguments.Append(QuoteArg(entryPath));",
  "        for (int i = 0; i < args.Length; i++)",
  "        {",
  "            arguments.Append(' ');",
  "            arguments.Append(QuoteArg(args[i]));",
  "        }",
  "        ProcessStartInfo psi = new ProcessStartInfo();",
  "        psi.FileName = nodePath;",
  "        psi.Arguments = arguments.ToString();",
  "        psi.UseShellExecute = false;",
  "        psi.WorkingDirectory = Environment.CurrentDirectory;",
  "        Process p = Process.Start(psi);",
  "        p.WaitForExit();",
  "        return p.ExitCode;",
  "    }",
  "}",
  "",
].join("\r\n");

function ensureWindowsShimExe(): string {
  if (windowsShimExeCache && fs.existsSync(windowsShimExeCache)) return windowsShimExeCache;
  const cacheDir = path.join(os.tmpdir(), "android-panel-fake-shim-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const exePath = path.join(cacheDir, "android-panel-shim.exe");
  if (fs.existsSync(exePath)) {
    windowsShimExeCache = exePath;
    return exePath;
  }
  const csName = "android-panel-shim.cs";
  fs.writeFileSync(path.join(cacheDir, csName), WINDOWS_SHIM_CS, "utf8");
  const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  const cscCandidates = [
    path.join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  const csc = cscCandidates.find((candidate) => fs.existsSync(candidate));
  if (!csc) {
    throw new Error("fake-adb: .NET Framework 4 csc.exe is required to compile the Windows fake tool launcher");
  }
  const tmpName = `android-panel-shim.${process.pid}.${Date.now()}.tmp.exe`;
  execFileSync(csc, ["/nologo", "/optimize+", "/target:exe", `/out:${tmpName}`, csName], {
    cwd: cacheDir,
    stdio: "pipe",
  });
  const tmpExe = path.join(cacheDir, tmpName);
  try {
    fs.renameSync(tmpExe, exePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpExe);
    } catch {
      // Ignore cleanup failure.
    }
    if (!fs.existsSync(exePath)) throw err;
  }
  windowsShimExeCache = exePath;
  return exePath;
}

function writeShimFiles(tool: string, basePath: string, shimsDir: string, runtimePath: string): void {
  const entryPath = path.join(shimsDir, `${tool}.cjs`);
  fs.writeFileSync(
    entryPath,
    `"use strict";\nrequire(${JSON.stringify(runtimePath)}).run(${JSON.stringify(tool)});\n`,
    "utf8",
  );
  fs.mkdirSync(path.dirname(basePath), { recursive: true });
  // Always keep the extensionless script so tests that discover SDK tools with
  // platform:"linux" find adb/emulator/avdmanager/aapt2 even on Windows hosts.
  const posixScript = `#!/usr/bin/env node\n"use strict";\nrequire(${JSON.stringify(entryPath)});\n`;
  fs.writeFileSync(basePath, posixScript, "utf8");
  try {
    fs.chmodSync(basePath, 0o755);
  } catch {
    // chmod is best-effort on filesystems without POSIX permissions.
  }
  if (process.platform === "win32") {
    const launcher = ensureWindowsShimExe();
    const exePath = `${basePath}.exe`;
    fs.copyFileSync(launcher, exePath);
    fs.writeFileSync(`${exePath}.shim`, `${process.execPath}\n${entryPath}\n`, "utf8");
    const bat = `@echo off\r\n"${process.execPath}" "${entryPath}" %*\r\n`;
    fs.writeFileSync(`${basePath}.bat`, bat, "utf8");
    fs.writeFileSync(`${basePath}.cmd`, bat, "utf8");
    return;
  }
  const bat = `@echo off\r\n"${process.execPath}" "${entryPath}" %*\r\n`;
  fs.writeFileSync(`${basePath}.bat`, bat, "utf8");
  fs.writeFileSync(`${basePath}.cmd`, bat, "utf8");
}

function exposedPath(basePath: string): string {
  return process.platform === "win32" ? `${basePath}.exe` : basePath;
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

export async function createFakeAndroidEnv(): Promise<FakeAndroidEnv> {
  const rootDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "android-panel-fake-"));
  const sdkRoot = path.join(rootDir, "sdk");
  const avdHome = path.join(rootDir, "avd");
  const shimsDir = path.join(rootDir, "shims");
  const binDir = path.join(rootDir, "bin");
  const statePath = path.join(rootDir, "state.json");
  const logPath = path.join(rootDir, "commands.jsonl");

  fs.mkdirSync(path.join(sdkRoot, "platform-tools"), { recursive: true });
  fs.mkdirSync(path.join(sdkRoot, "emulator"), { recursive: true });
  fs.mkdirSync(path.join(sdkRoot, "build-tools", "35.0.0"), { recursive: true });
  fs.mkdirSync(path.join(sdkRoot, "cmdline-tools", "latest", "bin"), { recursive: true });
  fs.mkdirSync(avdHome, { recursive: true });
  fs.mkdirSync(shimsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const runtimePath = path.join(shimsDir, "runtime.cjs");
  fs.writeFileSync(runtimePath, RUNTIME_SOURCE, "utf8");

  const toolBasePaths = {
    adb: path.join(sdkRoot, "platform-tools", "adb"),
    emulator: path.join(sdkRoot, "emulator", "emulator"),
    aapt2: path.join(sdkRoot, "build-tools", "35.0.0", "aapt2"),
    avdmanager: path.join(sdkRoot, "cmdline-tools", "latest", "bin", "avdmanager"),
    ffmpeg: path.join(binDir, "ffmpeg"),
  } as const;
  for (const [tool, basePath] of Object.entries(toolBasePaths)) {
    writeShimFiles(tool, basePath, shimsDir, runtimePath);
  }

  const initialState = createDefaultState();
  writeStateFile(statePath, initialState);
  syncAvdFiles(avdHome, initialState);

  function readState(): FakeAndroidState {
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<FakeAndroidState>;
      const defaults = createDefaultState();
      return { ...defaults, ...parsed } as FakeAndroidState;
    } catch {
      return createDefaultState();
    }
  }

  function setState(patch: DeepPartial<FakeAndroidState>): FakeAndroidState {
    const current = readState();
    const raw = { ...(patch as Record<string, unknown>) };
    if (raw.uiXml === undefined) {
      const alias = raw.uiHierarchy ?? raw.ui ?? raw.hierarchy;
      if (alias !== undefined) raw.uiXml = alias;
    }
    if (raw.uiFailure === undefined) {
      const alias = raw.uiautomatorFailure ?? raw.uiError ?? raw.uiDumpFailure;
      if (alias !== undefined) raw.uiFailure = alias;
    }
    if (raw.crashLogcat === undefined) {
      const alias = raw.crashBuffer ?? raw.logcatCrash;
      if (alias !== undefined) raw.crashLogcat = alias;
    }
    if (raw.pngBase64 === undefined && raw.screenshotBase64 !== undefined) {
      raw.pngBase64 = raw.screenshotBase64;
    }
    if (raw.pngWidth === undefined && raw.screenshotWidth !== undefined) {
      raw.pngWidth = raw.screenshotWidth;
    }
    if (raw.pngHeight === undefined && raw.screenshotHeight !== undefined) {
      raw.pngHeight = raw.screenshotHeight;
    }
    if (raw.pngWarning === undefined && raw.screenshotWarning !== undefined) {
      raw.pngWarning = raw.screenshotWarning;
    }
    if (raw.ffmpegCapabilities === undefined && raw.ffmpegCaps !== undefined) {
      raw.ffmpegCapabilities = raw.ffmpegCaps;
    }
    const merged = deepMerge(current, raw) as FakeAndroidState;
    writeStateFile(statePath, merged);
    syncAvdFiles(avdHome, merged);
    return merged;
  }

  function getLog(): FakeCommandLogEntry[] {
    let raw = "";
    try {
      raw = fs.readFileSync(logPath, "utf8");
    } catch {
      return [];
    }
    const entries: FakeCommandLogEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Partial<FakeCommandLogEntry>;
        const argv = Array.isArray(parsed.argv) ? parsed.argv.map((item) => String(item)) : [];
        entries.push({
          ts: typeof parsed.ts === "number" ? parsed.ts : 0,
          tool: typeof parsed.tool === "string" ? parsed.tool : "",
          argv,
          args: Array.isArray(parsed.args) ? parsed.args.map((item) => String(item)) : argv,
          cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
        });
      } catch {
        // Ignore malformed log lines.
      }
    }
    return entries;
  }

  function createFakeApk(dir: string, relPath: string, options: FakeApkOptions = {}): string {
    const absPath = path.resolve(dir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const pkgForManifest = options.packageName ?? "com.example.app";
    const manifest = Buffer.from(
      `<?xml version="1.0" encoding="utf-8"?><manifest package="${pkgForManifest}" />`,
      "utf8",
    );
    let zip = makeMinimalZip([
      { name: "AndroidManifest.xml", data: manifest },
      { name: "classes.dex", data: Buffer.from("FAKE_DEX", "utf8") },
    ]);
    if (options.sizeBytes !== undefined && options.sizeBytes > zip.length) {
      const padded = Buffer.alloc(options.sizeBytes, 0);
      zip.copy(padded);
      zip = padded;
    }
    fs.writeFileSync(absPath, zip);
    const mtimeMs = options.mtimeMs ?? Date.now();
    try {
      const date = new Date(mtimeMs);
      fs.utimesSync(absPath, date, date);
    } catch {
      // Ignore mtime failures.
    }
    const metaFields: FakeApkInfo = {};
    const metaKeys = [
      "packageName",
      "package",
      "launchableActivity",
      "activity",
      "versionName",
      "versionCode",
      "label",
      "minSdk",
      "targetSdk",
      "compileSdk",
    ] as const;
    for (const key of metaKeys) {
      const value = options[key];
      if (value !== undefined) {
        (metaFields as Record<string, unknown>)[key] = value;
      }
    }
    if (Object.keys(metaFields).length > 0) {
      const current = readState();
      const metadata: Record<string, FakeApkInfo> = { ...(current.apkMetadata ?? {}) };
      const canonicalKey = (p: string): string => {
        let s = String(p || "");
        if (s.startsWith("\\\\?\\")) s = s.slice(4);
        s = s.replace(/\\/g, "/").replace(/\/+/g, "/");
        if (process.platform === "win32") s = s.toLowerCase();
        return s;
      };
      let realAbsPath = absPath;
      try {
        realAbsPath = fs.realpathSync(absPath);
      } catch {
        realAbsPath = absPath;
      }
      let nativeReal = realAbsPath;
      try {
        if (typeof fs.realpathSync.native === "function") nativeReal = fs.realpathSync.native(absPath);
      } catch {
        nativeReal = realAbsPath;
      }
      const fullKeys = [
        absPath,
        realAbsPath,
        nativeReal,
        absPath.replace(/\\/g, "/"),
        realAbsPath.replace(/\\/g, "/"),
        nativeReal.replace(/\\/g, "/"),
        canonicalKey(absPath),
        canonicalKey(realAbsPath),
        canonicalKey(nativeReal),
      ];
      for (const key of new Set(fullKeys)) {
        if (!key) continue;
        metadata[key] = { ...(metadata[key] ?? {}), ...metaFields };
      }
      // Keep a basename fallback only when unambiguous (two APKs named
      // app-release.apk must resolve by full path, never by basename).
      const base = path.basename(absPath);
      if (metadata[base] === undefined) {
        metadata[base] = { ...metaFields };
      }
      writeStateFile(statePath, { ...current, apkMetadata: metadata });
    }
    return absPath;
  }

  function cleanup(): void {
    try {
      const pidFile = path.join(rootDir, "emulator-pids");
      if (fs.existsSync(pidFile)) {
        const pids = fs
          .readFileSync(pidFile, "utf8")
          .split(/\r?\n/)
          .map((line) => Number(line.trim()))
          .filter((n) => Number.isInteger(n) && n > 0);
        for (const pid of pids) {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            // Already exited.
          }
        }
      }
    } catch {
      // Ignore pid cleanup failures.
    }
    try {
      fs.rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }

  return {
    rootDir,
    sdkRoot,
    adbPath: exposedPath(toolBasePaths.adb),
    emulatorPath: exposedPath(toolBasePaths.emulator),
    aapt2Path: exposedPath(toolBasePaths.aapt2),
    avdmanagerPath: exposedPath(toolBasePaths.avdmanager),
    ffmpegPath: exposedPath(toolBasePaths.ffmpeg),
    avdHome,
    statePath,
    logPath,
    sdkEnv: {
      ANDROID_HOME: sdkRoot,
      ANDROID_SDK_ROOT: sdkRoot,
      ANDROID_AVD_HOME: avdHome,
    },
    setState,
    getState: readState,
    getLog,
    createFakeApk,
    cleanup,
  };
}
