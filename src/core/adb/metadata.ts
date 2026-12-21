import type {
  DeviceBattery,
  DeviceDisplay,
  DeviceMetadata,
  ForegroundApp,
  Rotation,
} from "../../types";
import type { AdbClient } from "./client";
import { getEmulatorAvdName } from "./discovery";

// ---------------------------------------------------------------------------
// Pure parsers
// ---------------------------------------------------------------------------

/** Parse `adb shell getprop` output (`[key]: [value]` lines). */
export function parseGetpropOutput(stdout: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^\[([^\]]+)\]\s*:\s*\[(.*)\]\s*$/.exec(line);
    if (!m || !m[1]) continue;
    props[m[1]] = m[2] ?? "";
  }
  return props;
}

export function parseWmSize(stdout: string): {
  physicalWidth: number;
  physicalHeight: number;
  overrideWidth?: number;
  overrideHeight?: number;
} | null {
  const physical = /Physical size:\s*(\d+)\s*x\s*(\d+)/i.exec(stdout);
  if (!physical || !physical[1] || !physical[2]) return null;
  const physicalWidth = Number.parseInt(physical[1], 10);
  const physicalHeight = Number.parseInt(physical[2], 10);
  if (physicalWidth <= 0 || physicalHeight <= 0) return null;

  const result: {
    physicalWidth: number;
    physicalHeight: number;
    overrideWidth?: number;
    overrideHeight?: number;
  } = { physicalWidth, physicalHeight };

  const override = /Override size:\s*(\d+)\s*x\s*(\d+)/i.exec(stdout);
  if (override && override[1] && override[2]) {
    const overrideWidth = Number.parseInt(override[1], 10);
    const overrideHeight = Number.parseInt(override[2], 10);
    if (overrideWidth > 0 && overrideHeight > 0) {
      result.overrideWidth = overrideWidth;
      result.overrideHeight = overrideHeight;
    }
  }
  return result;
}

export function parseWmDensity(stdout: string): {
  physicalDensity: number;
  overrideDensity?: number;
} | null {
  const physical = /Physical density:\s*(\d+)/i.exec(stdout);
  if (!physical || !physical[1]) return null;
  const physicalDensity = Number.parseInt(physical[1], 10);
  if (physicalDensity <= 0) return null;

  const result: { physicalDensity: number; overrideDensity?: number } = { physicalDensity };
  const override = /Override density:\s*(\d+)/i.exec(stdout);
  if (override && override[1]) {
    const overrideDensity = Number.parseInt(override[1], 10);
    if (overrideDensity > 0) result.overrideDensity = overrideDensity;
  }
  return result;
}

function toRotation(value: string): Rotation | undefined {
  switch (value.trim()) {
    case "0":
      return 0;
    case "1":
      return 1;
    case "2":
      return 2;
    case "3":
      return 3;
    default:
      return undefined;
  }
}

export function parseRotation(wmRotationStdout: string, dumpsysStdout?: string): Rotation {
  const text = wmRotationStdout.trim();
  if (text) {
    if (/^[0-3]$/.test(text)) {
      const direct = toRotation(text);
      if (direct !== undefined) return direct;
    }
    const labeled = /(?:rotation|orientation)\s*[:=]?\s*([0-3])\b/i.exec(text);
    if (labeled && labeled[1]) {
      const parsed = toRotation(labeled[1]);
      if (parsed !== undefined) return parsed;
    }
    const bare = /\b([0-3])\b/.exec(text);
    if (bare && bare[1]) {
      const parsed = toRotation(bare[1]);
      if (parsed !== undefined) return parsed;
    }
  }

  if (dumpsysStdout) {
    const patterns: RegExp[] = [
      /SurfaceOrientation:\s*([0-3])\b/,
      /\bmCurrentOrientation\s*[=:]\s*([0-3])\b/,
      /\bmRotation\s*[=:]\s*([0-3])\b/,
      /\bcurRotation\s*[=:]\s*([0-3])\b/i,
      /\brotation\s*[=:]\s*([0-3])\b/i,
    ];
    for (const pattern of patterns) {
      const m = pattern.exec(dumpsysStdout);
      if (m && m[1]) {
        const parsed = toRotation(m[1]);
        if (parsed !== undefined) return parsed;
      }
    }
  }
  return 0;
}

function mapBatteryStatus(status: number | undefined): DeviceBattery["status"] {
  switch (status) {
    case 2:
      return "charging";
    case 3:
      return "discharging";
    case 4:
      return "not-charging";
    case 5:
      return "full";
    default:
      return "unknown";
  }
}

/** Parse `adb shell dumpsys battery` output. */
export function parseBattery(stdout: string): DeviceBattery | undefined {
  const levelMatch = /^\s*level:\s*(\d+)\s*$/m.exec(stdout);
  if (!levelMatch || !levelMatch[1]) return undefined;
  const rawLevel = Number.parseInt(levelMatch[1], 10);
  if (!Number.isFinite(rawLevel)) return undefined;

  const scaleMatch = /^\s*scale:\s*(\d+)\s*$/m.exec(stdout);
  const scale = scaleMatch && scaleMatch[1] ? Number.parseInt(scaleMatch[1], 10) : 100;
  let level = rawLevel;
  if (scale > 0 && scale !== 100) level = Math.round((rawLevel / scale) * 100);
  level = Math.max(0, Math.min(100, level));

  const statusMatch = /^\s*status:\s*(\d+)\s*$/m.exec(stdout);
  const statusCode =
    statusMatch && statusMatch[1] ? Number.parseInt(statusMatch[1], 10) : undefined;

  const tempMatch = /^\s*temperature:\s*(-?\d+)\s*$/m.exec(stdout);
  const temperatureC =
    tempMatch && tempMatch[1] ? Number.parseInt(tempMatch[1], 10) / 10 : undefined;

  const battery: DeviceBattery = {
    level,
    status: mapBatteryStatus(statusCode),
    ...(temperatureC !== undefined && Number.isFinite(temperatureC) ? { temperatureC } : {}),
  };
  return battery;
}

const COMPONENT_RE = /([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\/([A-Za-z0-9_.$]+)/;

function extractForegroundFromLine(line: string): ForegroundApp | undefined {
  const m = COMPONENT_RE.exec(line);
  if (!m || !m[1] || !m[2]) return undefined;
  const packageName = m[1];
  const activity = m[2];
  return {
    packageName,
    activity,
    component: `${packageName}/${activity}`,
  };
}

/**
 * Parse the foreground app from `dumpsys activity activities` (with an
 * optional `dumpsys window windows` fallback).
 */
export function parseForeground(
  activitiesStdout: string,
  windowsStdout?: string,
): ForegroundApp | undefined {
  const activityLines = activitiesStdout.split(/\r?\n/);
  const priority = /(mResumedActivity|topResumedActivity|ResumedActivity|mFocusedActivity|FocusedActivity)/;

  for (const line of activityLines) {
    if (!priority.test(line)) continue;
    const app = extractForegroundFromLine(line);
    if (app) return app;
  }
  for (const line of activityLines) {
    if (!line.includes("ActivityRecord")) continue;
    const app = extractForegroundFromLine(line);
    if (app) return app;
  }

  if (windowsStdout) {
    const windowLines = windowsStdout.split(/\r?\n/);
    for (const line of windowLines) {
      if (!/(mCurrentFocus|mFocusedApp|mFocusedWindow)/.test(line)) continue;
      const app = extractForegroundFromLine(line);
      if (app) return app;
    }
    for (const line of windowLines) {
      if (!/Window\{|ActivityRecord/.test(line)) continue;
      const app = extractForegroundFromLine(line);
      if (app) return app;
    }
  }

  return undefined;
}

/**
 * Parse dark mode state from `cmd uimode night`, `settings get secure
 * ui_night_mode`, or `dumpsys uimode` output.
 */
export function parseDarkMode(stdout: string): boolean | undefined {
  const text = stdout.trim();
  if (!text) return undefined;
  const lower = text.toLowerCase();
  if (lower === "null" || lower === "unknown") return undefined;

  const labeled =
    /night\s*mode\s*[:=]\s*(yes|no|auto|true|false|\d+)/.exec(lower) ??
    /m?night_?mode\s*[:=]\s*(yes|no|auto|true|false|\d+)/.exec(lower);
  const token = (labeled?.[1] ?? lower).trim();

  if (token === "yes" || token === "true" || token === "2") return true;
  if (token === "no" || token === "false" || token === "1") return false;
  if (token === "auto" || token === "0" || token === "3") return undefined;

  if (/\bnight\s*mode:\s*yes\b/.test(lower)) return true;
  if (/\bnight\s*mode:\s*no\b/.test(lower)) return false;
  return undefined;
}

/**
 * Combine physical/override size, density and rotation into a logical display
 * description. Rotation 1 (90°) and 3 (270°) swap width and height.
 */
export function computeDeviceDisplay(
  size: {
    physicalWidth: number;
    physicalHeight: number;
    overrideWidth?: number;
    overrideHeight?: number;
  } | null,
  density: { physicalDensity: number; overrideDensity?: number } | null,
  rotation: Rotation,
): DeviceDisplay {
  const physicalWidth = size?.physicalWidth ?? 1080;
  const physicalHeight = size?.physicalHeight ?? 2400;
  const overrideWidth = size?.overrideWidth;
  const overrideHeight = size?.overrideHeight;
  const hasOverride =
    overrideWidth !== undefined &&
    overrideHeight !== undefined &&
    overrideWidth > 0 &&
    overrideHeight > 0;

  const baseWidth = hasOverride ? overrideWidth : physicalWidth;
  const baseHeight = hasOverride ? overrideHeight : physicalHeight;
  const swapped = rotation === 1 || rotation === 3;
  const width = swapped ? baseHeight : baseWidth;
  const height = swapped ? baseWidth : baseHeight;

  const physicalDensity = density?.physicalDensity;
  const densityValue = density?.overrideDensity ?? density?.physicalDensity ?? 420;
  // Derived from the logical size rather than the rotation, so natural-landscape
  // devices (tablets, TVs, Chromebooks) report "landscape" at rotation 0.
  const orientation: "portrait" | "landscape" = width > height ? "landscape" : "portrait";

  return {
    physicalWidth,
    physicalHeight,
    ...(hasOverride ? { overrideWidth, overrideHeight } : {}),
    width,
    height,
    density: densityValue,
    ...(physicalDensity !== undefined ? { physicalDensity } : {}),
    scale: Math.round((densityValue / 160) * 10_000) / 10_000,
    rotation,
    orientation,
  };
}

export type ScreenState = NonNullable<DeviceMetadata["screenState"]>;

function mapDisplayPowerState(state: string | undefined): ScreenState | undefined {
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
 * Parse the screen state from `dumpsys power`: `mWakefulness=Awake|Asleep|Dozing|Dreaming`,
 * refined by `Display Power: state=ON|OFF|DOZE|DOZE_SUSPEND|VR|ON_SUSPEND`, with the
 * legacy `mScreenOn=` as a last resort.
 */
export function parseScreenState(powerStdout: string): ScreenState | undefined {
  if (!powerStdout) return undefined;
  const display = /Display Power:\s*state\s*=\s*(\w+)/i.exec(powerStdout);
  const displayState = display?.[1]?.toUpperCase();
  const fromDisplay = mapDisplayPowerState(displayState);

  const wake = /\bmWakefulness\s*=\s*(\w+)/i.exec(powerStdout);
  switch (wake?.[1]?.toLowerCase()) {
    case "asleep":
      return "off";
    case "dozing":
      return "doze";
    case "dreaming":
      // A dream (screensaver) runs with the display on; an ambient-display
      // "doze dream" runs with the display in a low-power doze state.
      return fromDisplay === "doze" ? "doze" : "dreaming";
    case "awake":
      // Awake with the panel off happens e.g. under the proximity sensor in a call.
      return fromDisplay === "off" ? "off" : "on";
    default:
      break;
  }
  if (fromDisplay) return fromDisplay;

  const screen = /\bmScreenOn\s*=\s*(true|false)/i.exec(powerStdout);
  if (screen?.[1]) return screen[1].toLowerCase() === "true" ? "on" : "off";
  return undefined;
}

function parseBoolToken(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const lower = value.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  return undefined;
}

/**
 * Return the indented block that follows a section header line (e.g.
 * `KeyguardServiceDelegate`) in a dumpsys dump, or `undefined` when absent.
 */
function extractIndentedSection(stdout: string, header: RegExp): string | undefined {
  const lines = stdout.split(/\r?\n/);
  const start = lines.findIndex((line) => header.test(line));
  if (start < 0) return undefined;
  const headerIndent = /^\s*/.exec(lines[start] as string)?.[0].length ?? 0;
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (line.trim().length === 0) continue;
    const indent = /^\s*/.exec(line)?.[0].length ?? 0;
    if (indent <= headerIndent) break;
    body.push(line);
  }
  return body.join("\n");
}

export interface KeyguardInfo {
  /** Keyguard (lock screen) is showing. */
  showing?: boolean;
  /** A show-when-locked activity (camera, call screen) covers the keyguard. */
  occluded?: boolean;
  /** The lock screen is protected by a PIN, pattern or password. */
  secure?: boolean;
  /** Keyguard is showing and not occluded, i.e. the user sees the lock screen. */
  locked?: boolean;
}

/**
 * Parse keyguard state from `dumpsys activity activities` (`mKeyguardShowing=`
 * / per-display `KeyguardShowing=` and `Occluded=` in the KeyguardController
 * section) and `dumpsys window policy` (`showing=`, `occluded=`, `secure=` in
 * the `KeyguardServiceDelegate` section).
 */
export function parseKeyguard(activitiesStdout: string, policyStdout?: string): KeyguardInfo {
  const activities = activitiesStdout ?? "";
  const delegate = policyStdout
    ? extractIndentedSection(policyStdout, /^\s*KeyguardServiceDelegate\b/)
    : undefined;
  const fromDelegate = (key: string): boolean | undefined => {
    if (!delegate) return undefined;
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(true|false)\\b`, "im").exec(delegate);
    return parseBoolToken(m?.[1]);
  };

  const activityShowing = parseBoolToken(
    /(?:^|[\s,{])m?KeyguardShowing\s*[=:]\s*(true|false)\b/m.exec(activities)?.[1],
  );
  const activityOccluded = parseBoolToken(
    /(?:^|[\s,{])m?Occluded\s*[=:]\s*(true|false)\b/m.exec(activities)?.[1],
  );

  const showing = activityShowing ?? fromDelegate("showing");
  const occluded = fromDelegate("occluded") ?? activityOccluded;
  const secure = fromDelegate("secure");

  const info: KeyguardInfo = {};
  if (showing !== undefined) info.showing = showing;
  if (occluded !== undefined) info.occluded = occluded;
  if (secure !== undefined) info.secure = secure;
  if (showing !== undefined) info.locked = showing && occluded !== true;
  return info;
}

const LOCAL_DISPLAY_ID_RE = /\buniqueId\s*=?\s*"local:(\d{1,20})"/;

/**
 * Parse the SurfaceFlinger physical display ID backing the default logical
 * display from `dumpsys display` (`uniqueId "local:<id>"` in the `DisplayInfo`
 * for `displayId 0`). This is the value `screencap -d` expects; on devices with
 * several panels (foldables, desktop mode) omitting it captures an arbitrary
 * display. Returned as a string because it can exceed 2^53.
 */
export function parseActiveDisplayId(displayStdout: string): string | undefined {
  if (!displayStdout) return undefined;
  const lines = displayStdout.split(/\r?\n/);
  let defaultOn: string | undefined;
  let defaultAny: string | undefined;
  for (const line of lines) {
    if (!line.includes("DisplayInfo{") || !/\bdisplayId 0\b/.test(line)) continue;
    const id = LOCAL_DISPLAY_ID_RE.exec(line)?.[1];
    if (!id) continue;
    if (/\bstate ON\b/.test(line)) defaultOn ??= id;
    else defaultAny ??= id;
  }
  if (defaultOn) return defaultOn;
  if (defaultAny) return defaultAny;

  const onDevices = new Set<string>();
  for (const line of lines) {
    if (!line.includes("DisplayDeviceInfo{")) continue;
    const id = LOCAL_DISPLAY_ID_RE.exec(line)?.[1];
    if (id && /\bstate ON\b/.test(line)) onDevices.add(id);
  }
  return onDevices.size === 1 ? [...onDevices][0] : undefined;
}

/**
 * Parse the current rotation from `dumpsys window` output (`mRotation=N`).
 * Only the numeric form is accepted; enum forms such as `mUserRotation=ROTATION_0`
 * are user preferences, not the current rotation.
 */
export function parseWindowRotation(stdout: string): Rotation | undefined {
  if (!stdout) return undefined;
  const m = /(?:^|[\s,{])mRotation\s*=\s*([0-3])\b/m.exec(stdout);
  return m?.[1] ? toRotation(m[1]) : undefined;
}

/**
 * Parse `wm user-rotation` (no arguments): `free`, or `lock N` when rotation is
 * locked to N. A bare `Rotation: N` line is reported as a rotation with an
 * unknown lock mode.
 */
export function parseUserRotation(stdout: string): { locked?: boolean; rotation?: Rotation } | undefined {
  if (!stdout) return undefined;
  if (/^\s*free\s*$/im.test(stdout)) return { locked: false };
  const lock = /^\s*lock\s+([0-3])\s*$/im.exec(stdout);
  if (lock?.[1]) {
    const rotation = toRotation(lock[1]);
    return rotation !== undefined ? { locked: true, rotation } : { locked: true };
  }
  const labeled = /^\s*(?:user\s*)?rotation\s*[:=]\s*([0-3])\s*$/im.exec(stdout);
  if (labeled?.[1]) {
    const rotation = toRotation(labeled[1]);
    if (rotation !== undefined) return { rotation };
  }
  return undefined;
}

/**
 * Current rotation of the default display from `dumpsys display`
 * (`mOverrideDisplayInfo=DisplayInfo{… displayId 0 … rotation N …}`). The
 * `mBaseDisplayInfo` line is skipped: it describes the panel in its natural
 * orientation and always reports rotation 0.
 */
export function parseDisplayRotation(displayStdout: string): Rotation | undefined {
  if (!displayStdout) return undefined;
  const lines = displayStdout.split(/\r?\n/);
  const rotationOf = (line: string): Rotation | undefined => {
    if (!line.includes("DisplayInfo{") || !/\bdisplayId 0\b/.test(line)) return undefined;
    const m = /,\s*rotation\s+([0-3])\b/.exec(line);
    return m?.[1] ? toRotation(m[1]) : undefined;
  };
  for (const line of lines) {
    if (!line.includes("mOverrideDisplayInfo=")) continue;
    const rotation = rotationOf(line);
    if (rotation !== undefined) return rotation;
  }
  for (const line of lines) {
    if (line.includes("mBaseDisplayInfo=")) continue;
    const rotation = rotationOf(line);
    if (rotation !== undefined) return rotation;
  }
  const legacy =
    /\bmCurrentOrientation\s*[=:]\s*([0-3])\b/.exec(displayStdout) ??
    /\bSurfaceOrientation:\s*([0-3])\b/.exec(displayStdout);
  return legacy?.[1] ? toRotation(legacy[1]) : undefined;
}

// ---------------------------------------------------------------------------
// Metadata fetch
// ---------------------------------------------------------------------------

export async function fetchDeviceMetadata(
  adb: AdbClient,
  serial: string,
  opts: { signal?: AbortSignal; isEmulator?: boolean } = {},
): Promise<DeviceMetadata> {
  const shellOpts = { timeoutMs: 10_000, signal: opts.signal };
  const largeDump = { ...shellOpts, maxOutputBytes: 4 * 1024 * 1024 };

  // Note: there is no `wm rotation` command on stock Android; its usage/error
  // text used to be parsed for stray digits. The current rotation comes from
  // the window manager / display manager dumps instead.
  const [
    propsRes,
    sizeRes,
    densityRes,
    userRotationRes,
    batteryRes,
    activityRes,
    windowRes,
    nightRes,
    powerRes,
    policyRes,
    displayRes,
  ] = await Promise.all([
    adb.shell(serial, ["getprop"], shellOpts),
    adb.shell(serial, ["wm", "size"], shellOpts),
    adb.shell(serial, ["wm", "density"], shellOpts),
    adb.shell(serial, ["wm", "user-rotation"], shellOpts),
    adb.shell(serial, ["dumpsys", "battery"], shellOpts),
    adb.shell(serial, ["dumpsys", "activity", "activities"], largeDump),
    adb.shell(serial, ["dumpsys", "window", "windows"], largeDump),
    adb.shell(serial, ["cmd", "uimode", "night"], shellOpts),
    adb.shell(serial, ["dumpsys", "power"], { ...shellOpts, maxOutputBytes: 2 * 1024 * 1024 }),
    adb.shell(serial, ["dumpsys", "window", "policy"], { ...shellOpts, maxOutputBytes: 2 * 1024 * 1024 }),
    adb.shell(serial, ["dumpsys", "display"], largeDump),
  ]);

  // getprop is essential: surface mapped adb errors (unauthorized/offline/not found).
  const propsStdout = adb.assertSuccess(propsRes, "Read device properties");
  const props = parseGetpropOutput(propsStdout);
  // Empty or whitespace-only properties are as good as missing.
  const prop = (key: string): string | undefined => {
    const value = props[key]?.trim();
    return value ? value : undefined;
  };

  const model =
    prop("ro.product.model") ||
    prop("ro.product.vendor.model") ||
    prop("ro.product.system.model") ||
    "Unknown Android Device";
  const manufacturer =
    prop("ro.product.manufacturer") || prop("ro.product.vendor.manufacturer") || "unknown";
  const androidRelease = prop("ro.build.version.release") || "unknown";
  const sdkRaw = Number.parseInt(prop("ro.build.version.sdk") ?? "", 10);
  const sdkInt = Number.isFinite(sdkRaw) ? sdkRaw : 0;
  const abi =
    prop("ro.product.cpu.abi") ||
    prop("ro.product.cpu.abilist")?.split(",")[0]?.trim() ||
    "unknown";
  const rawHardwareSerial = prop("ro.serialno") || prop("ro.boot.serialno");
  const hardwareSerial =
    rawHardwareSerial && rawHardwareSerial.toLowerCase() !== "unknown" ? rawHardwareSerial : undefined;

  const windowStdout = windowRes.ok ? windowRes.stdout : "";
  const displayStdout = displayRes.ok ? displayRes.stdout : "";
  const size = sizeRes.ok ? parseWmSize(sizeRes.stdout) : null;
  const density = densityRes.ok ? parseWmDensity(densityRes.stdout) : null;
  // Actual rotation first (window manager, then display manager); the user
  // rotation lock is only a preference an app's requested orientation can override.
  const rotation: Rotation =
    parseWindowRotation(windowStdout) ??
    parseDisplayRotation(displayStdout) ??
    (userRotationRes.ok ? parseUserRotation(userRotationRes.stdout)?.rotation : undefined) ??
    0;
  const display = computeDeviceDisplay(size, density, rotation);
  const activeDisplayId = parseActiveDisplayId(displayStdout);

  const battery = batteryRes.ok ? parseBattery(batteryRes.stdout) : undefined;
  const activitiesStdout = activityRes.ok ? activityRes.stdout : "";
  const foreground = parseForeground(activitiesStdout, windowRes.ok ? windowStdout : undefined);

  let darkMode = nightRes.ok ? parseDarkMode(nightRes.stdout) : undefined;
  if (darkMode === undefined) {
    const nightSetting = await adb.shell(serial, ["settings", "get", "secure", "ui_night_mode"], shellOpts);
    if (nightSetting.ok) darkMode = parseDarkMode(nightSetting.stdout);
  }

  const screenState = powerRes.ok ? parseScreenState(powerRes.stdout) : undefined;
  // Backwards-compatible boolean: a screensaver dream keeps the panel lit.
  const screenOn =
    screenState === undefined ? undefined : screenState === "on" || screenState === "dreaming";

  const keyguard = parseKeyguard(activitiesStdout, policyRes.ok ? policyRes.stdout : undefined);
  const screenLocked = keyguard.locked;
  const lockSecure = keyguard.secure;

  let bootCompleted: boolean | undefined;
  const bootProp = prop("sys.boot_completed");
  if (bootProp === "1" || prop("dev.bootcomplete") === "1") {
    bootCompleted = true;
  } else if (bootProp === "0") {
    bootCompleted = false;
  }

  const isEmulator = opts.isEmulator === true || serial.startsWith("emulator-");
  let emulatorAvd: string | undefined;
  if (isEmulator) {
    try {
      emulatorAvd = await getEmulatorAvdName(adb, serial, opts.signal);
    } catch {
      emulatorAvd = undefined;
    }
  }

  const metadata: DeviceMetadata = {
    model,
    manufacturer,
    androidRelease,
    sdkInt,
    abi,
    display,
    ...(battery !== undefined ? { battery } : {}),
    ...(foreground !== undefined ? { foreground } : {}),
    ...(screenOn !== undefined ? { screenOn } : {}),
    ...(bootCompleted !== undefined ? { bootCompleted } : {}),
    ...(emulatorAvd !== undefined ? { emulatorAvd } : {}),
    ...(darkMode !== undefined ? { darkMode } : {}),
    ...(hardwareSerial !== undefined ? { hardwareSerial } : {}),
    ...(screenState !== undefined ? { screenState } : {}),
    ...(screenLocked !== undefined ? { screenLocked } : {}),
    ...(lockSecure !== undefined ? { lockSecure } : {}),
    ...(activeDisplayId !== undefined ? { activeDisplayId } : {}),
  };
  return metadata;
}
