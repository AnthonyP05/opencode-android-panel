import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type {
  DeviceConnection,
  DeviceState,
} from "../../types";
import { runCommand } from "../process-runner";
import type { AdbClient } from "./client";

export interface AdbDeviceRow {
  serial: string;
  state: DeviceState;
  rawState: string;
  modelHint?: string;
  product?: string;
  device?: string;
  transportId?: string;
  usb?: string;
  connection: DeviceConnection;
  isEmulator: boolean;
}

function mapAdbState(rawState: string): DeviceState {
  switch (rawState.toLowerCase()) {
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
    case "no permissions":
    case "no-permissions":
      return "no-permissions";
    default:
      return "unknown";
  }
}

function classifyConnection(
  serial: string,
  modelHint?: string,
): { connection: DeviceConnection; isEmulator: boolean } {
  if (serial.startsWith("emulator-")) {
    return { connection: "emulator", isEmulator: true };
  }
  if (serial.includes("._adb-tls-") || serial.includes("._tcp")) {
    return { connection: "mdns", isEmulator: false };
  }
  // `[addr%zone]:port` covers IPv6 link-local zone IDs such as `[fe80::1%wlan0]:5555`.
  if (/^\[[^\]]+\]:\d+$/.test(serial) || /^[^:\s]+:\d+$/.test(serial)) {
    return { connection: "network", isEmulator: false };
  }
  if (modelHint !== undefined && /sdk_gphone|emulator/i.test(modelHint)) {
    return { connection: "emulator", isEmulator: true };
  }
  return { connection: "usb", isEmulator: false };
}

/**
 * Parse the output of `adb devices` / `adb devices -l`.
 * Handles multi-word states (`no permissions`), mDNS serials, IPv6/host:port
 * network serials, emulator serials and USB devices.
 */
export function parseAdbDevicesOutput(stdout: string): AdbDeviceRow[] {
  const rows: AdbDeviceRow[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("*")) continue;
    if (/^List of devices attached/i.test(line)) continue;
    if (/^adb server/i.test(line)) continue;
    if (/^adb:/i.test(line)) continue;
    if (/^daemon\b/i.test(line)) continue;

    const tokens = line.split(/\s+/);
    const serial = tokens[0];
    if (!serial || tokens.length < 2) continue;

    let rawState: string;
    let extraStart: number;
    if (tokens[1] === "no" && tokens[2]?.startsWith("permissions")) {
      rawState = "no permissions";
      extraStart = 3;
    } else {
      rawState = tokens[1] as string;
      extraStart = 2;
    }

    let modelHint: string | undefined;
    let product: string | undefined;
    let device: string | undefined;
    let transportId: string | undefined;
    let usb: string | undefined;

    for (let i = extraStart; i < tokens.length; i += 1) {
      const token = tokens[i] as string;
      const m = /^([A-Za-z_][A-Za-z0-9_]*):(.+)$/.exec(token);
      if (!m) continue;
      const key = (m[1] as string).toLowerCase();
      const value = m[2] as string;
      if (key === "model") modelHint = value;
      else if (key === "product") product = value;
      else if (key === "device") device = value;
      else if (key === "transport_id") transportId = value;
      else if (key === "usb") usb = value;
    }

    const { connection, isEmulator } = classifyConnection(serial, modelHint);
    rows.push({
      serial,
      state: mapAdbState(rawState),
      rawState,
      ...(modelHint !== undefined ? { modelHint } : {}),
      ...(product !== undefined ? { product } : {}),
      ...(device !== undefined ? { device } : {}),
      ...(transportId !== undefined ? { transportId } : {}),
      ...(usb !== undefined ? { usb } : {}),
      connection,
      isEmulator,
    });
  }

  return rows;
}

export async function listAdbDevices(
  adb: AdbClient,
  signal?: AbortSignal,
): Promise<AdbDeviceRow[]> {
  const result = await adb.exec(["devices", "-l"], { timeoutMs: 10_000, signal });
  const stdout = adb.assertSuccess(result, "List Android devices");
  return parseAdbDevicesOutput(stdout);
}

export async function getEmulatorAvdName(
  adb: AdbClient,
  serial: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const result = await adb.exec(["emu", "avd", "name"], {
    serial,
    timeoutMs: 5_000,
    signal,
  });
  if (!result.ok) return undefined;
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === "OK") continue;
    if (/^KO\b/i.test(line)) return undefined;
    return line;
  }
  return undefined;
}

function dedupeStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * Parse either `avdmanager list avd` output (extracting `Name:` lines) or a
 * plain newline-separated list such as `emulator -list-avds`.
 */
export function parseAvdListOutput(stdout: string): string[] {
  const lines = stdout.split(/\r?\n/);

  const named: string[] = [];
  for (const line of lines) {
    const m = /^\s*Name:\s*(.+?)\s*$/.exec(line);
    if (m && m[1]) named.push(m[1]);
  }
  if (named.length > 0) return dedupeStrings(named);

  const plain: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^-{3,}$/.test(line)) continue;
    if (/^Available Android Virtual Devices:?$/i.test(line)) continue;
    if (/^Based on:/i.test(line)) continue;
    if (line.includes(":")) continue;
    if (!/^[A-Za-z0-9._ -]+$/.test(line)) continue;
    plain.push(line);
  }
  return dedupeStrings(plain);
}

function envValue(env: NodeJS.ProcessEnv | undefined, key: string): string | undefined {
  const value = env?.[key]?.trim();
  return value ? value : undefined;
}

/**
 * Directories that hold `<name>.ini` / `<name>.avd`, in the emulator's lookup
 * order: `ANDROID_AVD_HOME`, `ANDROID_EMULATOR_HOME/avd`, `ANDROID_USER_HOME/avd`,
 * `ANDROID_SDK_HOME/.android/avd` (deprecated) and finally `~/.android/avd`.
 */
function resolveAvdHomeCandidates(env?: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  const push = (dir: string | undefined) => {
    if (dir && !out.includes(dir)) out.push(dir);
  };
  push(envValue(env, "ANDROID_AVD_HOME"));
  const emulatorHome = envValue(env, "ANDROID_EMULATOR_HOME");
  if (emulatorHome) push(path.join(emulatorHome, "avd"));
  const userHome = envValue(env, "ANDROID_USER_HOME");
  if (userHome) push(path.join(userHome, "avd"));
  const sdkHome = envValue(env, "ANDROID_SDK_HOME");
  if (sdkHome) push(path.join(sdkHome, ".android", "avd"));
  const home = envValue(env, "HOME") ?? envValue(env, "USERPROFILE") ?? homedir();
  push(path.join(home, ".android", "avd"));
  return out;
}

function resolveAvdHome(env?: NodeJS.ProcessEnv): string {
  return resolveAvdHomeCandidates(env)[0] as string;
}

function parseIni(content: string): Record<string, string> {
  const ini: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    ini[key] = value;
  }
  return ini;
}

async function readTextFile(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

export interface AvdConfigInfo {
  apiLevel?: number;
  target?: string;
  deviceProfile?: string;
  abi?: string;
}

/**
 * Locate and read an AVD's `config.ini`. The `<name>.ini` pointer file's
 * `path=` (absolute) / `path.rel=` entries are honoured, so AVDs whose
 * `.avd` directory lives outside the AVD home are still described.
 */
async function loadAvdIni(
  avdName: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ config: Record<string, string>; pointer: Record<string, string> } | undefined> {
  let pointer: Record<string, string> = {};
  for (const avdHome of resolveAvdHomeCandidates(env)) {
    const pointerText = await readTextFile(path.join(avdHome, `${avdName}.ini`));
    const currentPointer = pointerText !== undefined ? parseIni(pointerText) : {};
    if (pointerText !== undefined && Object.keys(pointer).length === 0) pointer = currentPointer;

    const avdDirs: string[] = [];
    const absolute = currentPointer["path"];
    if (absolute && path.isAbsolute(absolute)) avdDirs.push(absolute);
    const relative = currentPointer["path.rel"];
    if (relative && !path.isAbsolute(relative)) {
      // `path.rel` is relative to the parent of the AVD home (the `.android` dir).
      avdDirs.push(path.resolve(path.dirname(avdHome), relative));
    }
    avdDirs.push(path.join(avdHome, `${avdName}.avd`));

    for (const avdDir of avdDirs) {
      const configText = await readTextFile(path.join(avdDir, "config.ini"));
      if (configText !== undefined) return { config: parseIni(configText), pointer: currentPointer };
    }
  }
  return Object.keys(pointer).length > 0 ? { config: {}, pointer } : undefined;
}

export async function readAvdConfig(
  avdName: string,
  env?: NodeJS.ProcessEnv,
): Promise<AvdConfigInfo> {
  if (!avdName || avdName.includes("/") || avdName.includes("\\") || avdName.includes("..")) {
    return {};
  }
  const loaded = await loadAvdIni(avdName, env);
  if (!loaded) return {};
  const ini: Record<string, string> = { ...loaded.config };
  if (!ini["target"] && loaded.pointer["target"]) ini["target"] = loaded.pointer["target"];

  const sysdir = ini["image.sysdir.1"] ?? ini["image.sysdir.2"] ?? "";
  let apiLevel: number | undefined;
  for (const candidate of [ini["target"], sysdir, ini["image.android.version"], ini["ro.build.version.sdk"]]) {
    if (!candidate) continue;
    const m = /android[-_ ]?(\d+)/i.exec(candidate) ?? /^(\d+)$/.exec(candidate);
    if (m && m[1]) {
      const parsed = Number.parseInt(m[1], 10);
      if (Number.isFinite(parsed)) {
        apiLevel = parsed;
        break;
      }
    }
  }

  const rawTarget = ini["target"]?.trim();
  const target = rawTarget || (apiLevel !== undefined ? `android-${apiLevel}` : undefined);

  const deviceProfile = ini["hw.device.name"]?.trim() || undefined;

  let abi = ini["abi.type"]?.trim() || undefined;
  if (!abi && sysdir) {
    const cleaned = sysdir.replace(/[\\/]+$/, "");
    const parts = cleaned.split(/[;\\/]/).filter((part) => part.length > 0);
    const last = parts[parts.length - 1];
    if (last && !/^\d+$/.test(last) && !/^android-\d+$/i.test(last)) abi = last;
  }
  if (!abi) abi = ini["hw.cpu.arch"]?.trim() || undefined;

  return {
    ...(apiLevel !== undefined ? { apiLevel } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(deviceProfile !== undefined ? { deviceProfile } : {}),
    ...(abi !== undefined ? { abi } : {}),
  };
}

async function scanAvdHome(env?: NodeJS.ProcessEnv): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(resolveAvdHome(env), { withFileTypes: true });
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.endsWith(".avd")) {
      names.add(entry.name.slice(0, -4));
    } else if (entry.isFile() && entry.name.endsWith(".ini")) {
      names.add(entry.name.slice(0, -4));
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

export async function listLocalAvds(
  emulatorPath: string | undefined,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Array<{ name: string } & AvdConfigInfo>> {
  let names: string[] = [];
  let usedEmulator = false;

  if (emulatorPath) {
    const result = await runCommand(emulatorPath, {
      args: ["-list-avds"],
      env,
      timeoutMs: 10_000,
      maxOutputBytes: 256 * 1024,
      signal,
    });
    if (result.ok) {
      names = parseAvdListOutput(result.stdout);
      usedEmulator = true;
    }
  }
  if (!usedEmulator) {
    names = await scanAvdHome(env);
  }

  const out: Array<{ name: string } & AvdConfigInfo> = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const config = await readAvdConfig(name, env);
    out.push({ name, ...config });
  }
  return out;
}
