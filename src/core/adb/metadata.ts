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
  const orientation: "portrait" | "landscape" = swapped ? "landscape" : "portrait";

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

function parseScreenOn(powerStdout: string): boolean | undefined {
  const wake = /mWakefulness\s*=\s*(\w+)/i.exec(powerStdout);
  if (wake && wake[1]) {
    const state = wake[1].toLowerCase();
    if (state === "awake") return true;
    if (state === "asleep" || state === "dozing") return false;
  }
  const display = /Display Power:\s*state\s*=\s*(\w+)/i.exec(powerStdout);
  if (display && display[1]) {
    const state = display[1].toUpperCase();
    if (state === "ON") return true;
    if (state === "OFF") return false;
  }
  const screen = /mScreenOn\s*=\s*(true|false)/i.exec(powerStdout);
  if (screen && screen[1]) return screen[1].toLowerCase() === "true";
  return undefined;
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

  const [propsRes, sizeRes, densityRes, rotationRes, batteryRes, activityRes, windowRes, nightRes, powerRes] =
    await Promise.all([
      adb.shell(serial, ["getprop"], shellOpts),
      adb.shell(serial, ["wm", "size"], shellOpts),
      adb.shell(serial, ["wm", "density"], shellOpts),
      adb.shell(serial, ["wm", "rotation"], shellOpts),
      adb.shell(serial, ["dumpsys", "battery"], shellOpts),
      adb.shell(serial, ["dumpsys", "activity", "activities"], {
        ...shellOpts,
        maxOutputBytes: 4 * 1024 * 1024,
      }),
      adb.shell(serial, ["dumpsys", "window", "windows"], {
        ...shellOpts,
        maxOutputBytes: 4 * 1024 * 1024,
      }),
      adb.shell(serial, ["cmd", "uimode", "night"], shellOpts),
      adb.shell(serial, ["dumpsys", "power"], { ...shellOpts, maxOutputBytes: 2 * 1024 * 1024 }),
    ]);

  // getprop is essential: surface mapped adb errors (unauthorized/offline/not found).
  const propsStdout = adb.assertSuccess(propsRes, "Read device properties");
  const props = parseGetpropOutput(propsStdout);

  const model =
    props["ro.product.model"] ??
    props["ro.product.vendor.model"] ??
    props["ro.product.system.model"] ??
    "Unknown Android Device";
  const manufacturer = props["ro.product.manufacturer"] ?? "unknown";
  const androidRelease = props["ro.build.version.release"] ?? "unknown";
  const sdkRaw = Number.parseInt(props["ro.build.version.sdk"] ?? "", 10);
  const sdkInt = Number.isFinite(sdkRaw) ? sdkRaw : 0;
  const abi =
    props["ro.product.cpu.abi"] ??
    props["ro.product.cpu.abilist"]?.split(",")[0]?.trim() ??
    "unknown";

  const size = sizeRes.ok ? parseWmSize(sizeRes.stdout) : null;
  const density = densityRes.ok ? parseWmDensity(densityRes.stdout) : null;
  const rotation = parseRotation(
    rotationRes.ok ? rotationRes.stdout : "",
    windowRes.ok ? windowRes.stdout : undefined,
  );
  const display = computeDeviceDisplay(size, density, rotation);

  const battery = batteryRes.ok ? parseBattery(batteryRes.stdout) : undefined;
  const foreground = parseForeground(
    activityRes.ok ? activityRes.stdout : "",
    windowRes.ok ? windowRes.stdout : undefined,
  );

  let darkMode = nightRes.ok ? parseDarkMode(nightRes.stdout) : undefined;
  if (darkMode === undefined) {
    const nightSetting = await adb.shell(serial, ["settings", "get", "secure", "ui_night_mode"], shellOpts);
    if (nightSetting.ok) darkMode = parseDarkMode(nightSetting.stdout);
  }

  const screenOn = powerRes.ok ? parseScreenOn(powerRes.stdout) : undefined;

  let bootCompleted: boolean | undefined;
  if (props["sys.boot_completed"] === "1" || props["dev.bootcomplete"] === "1") {
    bootCompleted = true;
  } else if (props["sys.boot_completed"] === "0") {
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
  };
  return metadata;
}
