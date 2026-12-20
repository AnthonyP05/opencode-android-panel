import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { ResolvedPluginOptions } from "../options";
import type { ResolvedTools, ToolInfo } from "../types";
import { runCommand, spawnBatWrapper } from "./process-runner";

type ToolKind = "adb" | "emulator" | "avdmanager" | "sdkmanager" | "aapt" | "aapt2" | "ffmpeg";

interface FoundCandidate {
  path?: string;
  source: ToolInfo["source"];
}

interface FfmpegCapabilities {
  h264Decode: boolean;
  mjpegEncode: boolean;
  rawvideoDemux: boolean;
}

interface ProbeResult {
  runnable: boolean;
  version?: string;
  capabilities?: FfmpegCapabilities;
}

const probeCache = new Map<string, Promise<ProbeResult>>();

function lookupEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[key];
  if (direct !== undefined && direct.length > 0) return direct;
  if (platform === "win32") {
    const target = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === target && v !== undefined && v.length > 0) return v;
    }
  }
  return undefined;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await stat(dirPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

function exeName(name: string, platform: NodeJS.Platform, bat = false): string {
  if (platform !== "win32") return name;
  return `${name}${bat ? ".bat" : ".exe"}`;
}

function parseVersionParts(name: string): number[] | null {
  const m = /^(\d+(?:\.\d+)*)/.exec(name);
  if (!m || !m[1]) return null;
  return m[1].split(".").map((part) => Number.parseInt(part, 10));
}

/** Sort version-like directory names highest-first; numeric names before non-numeric. */
function compareVersionNamesDesc(a: string, b: string): number {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  if (pa && pb) {
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i += 1) {
      const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
      if (diff !== 0) return diff;
    }
    return b.localeCompare(a);
  }
  if (pa) return -1;
  if (pb) return 1;
  if (a === "latest" && b !== "latest") return -1;
  if (b === "latest" && a !== "latest") return 1;
  return b.localeCompare(a);
}

async function listVersionedSubdirs(parent: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(parent, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .filter((name) => !name.startsWith("."))
    .sort(compareVersionNamesDesc);
  return names.map((name) => path.join(parent, name));
}

async function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const pathValue = lookupEnv(env, "PATH", platform);
  if (!pathValue) return undefined;
  const delimiter = platform === "win32" ? ";" : ":";
  const dirs = pathValue
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter((dir) => dir.length > 0);

  let fileNames: string[];
  if (platform === "win32") {
    const pathextRaw = lookupEnv(env, "PATHEXT", platform) ?? ".COM;.EXE;.BAT;.CMD";
    const exts = pathextRaw
      .split(";")
      .map((ext) => ext.trim())
      .filter((ext) => ext.length > 0);
    const lower = name.toLowerCase();
    if (exts.some((ext) => lower.endsWith(ext.toLowerCase()))) {
      fileNames = [name];
    } else {
      const variants: string[] = [];
      for (const ext of exts) {
        variants.push(`${name}${ext}`);
        const lowerExt = ext.toLowerCase();
        if (lowerExt !== ext) variants.push(`${name}${lowerExt}`);
      }
      variants.push(name);
      fileNames = [...new Set(variants)];
    }
  } else {
    fileNames = [name];
  }

  for (const dir of dirs) {
    for (const fileName of fileNames) {
      const candidate = path.join(dir, fileName);
      if (await isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function standardSdkRoots(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string[] {
  if (platform === "win32") {
    const localAppData =
      lookupEnv(env, "LOCALAPPDATA", platform) ?? path.join(homeDir, "AppData", "Local");
    const userProfile = lookupEnv(env, "USERPROFILE", platform) ?? homeDir;
    return [
      path.join(localAppData, "Android", "Sdk"),
      path.join(userProfile, "AppData", "Local", "Android", "Sdk"),
      path.join(homeDir, "AppData", "Local", "Android", "Sdk"),
    ];
  }
  if (platform === "darwin") {
    return [path.join(homeDir, "Library", "Android", "sdk")];
  }
  return [
    path.join(homeDir, "Android", "Sdk"),
    path.join(homeDir, ".bubblewrap", "android_sdk"),
    "/opt/android-sdk",
    "/opt/android",
    "/usr/local/android-sdk",
    "/usr/lib/android-sdk",
  ];
}

async function pickFirst(
  candidates: Array<{ path: string; source: ToolInfo["source"] }>,
): Promise<FoundCandidate> {
  for (const candidate of candidates) {
    if (await isFile(candidate.path)) {
      return { path: candidate.path, source: candidate.source };
    }
  }
  return { source: "missing" };
}

function runProbeCommand(
  program: string,
  args: string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<Awaited<ReturnType<typeof runCommand>>> {
  const shared = {
    env,
    timeoutMs: 5_000,
    maxOutputBytes: 1024 * 1024,
  };
  if (platform === "win32" && /\.(bat|cmd)$/i.test(program)) {
    return spawnBatWrapper(program, args, shared);
  }
  return runCommand(program, { ...shared, args });
}

function parseAdbVersion(output: string): string | undefined {
  const m =
    /Android Debug Bridge version\s+([0-9][^\s]*)/i.exec(output) ??
    /version\s+([0-9][^\s]*)/i.exec(output);
  return m?.[1];
}

function parseEmulatorVersion(output: string): string | undefined {
  const m =
    /Android emulator version\s+([0-9][^\s(]*)/i.exec(output) ??
    /version\s+([0-9][^\s(]*)/i.exec(output);
  return m?.[1];
}

function parseFfmpegVersion(output: string): string | undefined {
  const m = /ffmpeg version\s+([^\s,]+)/i.exec(output);
  return m?.[1];
}

async function probeAdb(
  program: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<ProbeResult> {
  try {
    const result = await runProbeCommand(program, ["version"], platform, env);
    if (!result.ok) return { runnable: false };
    const version = parseAdbVersion(`${result.stdout}\n${result.stderr}`);
    return version !== undefined ? { runnable: true, version } : { runnable: true };
  } catch {
    return { runnable: false };
  }
}

async function probeEmulator(
  program: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<ProbeResult> {
  try {
    const result = await runProbeCommand(program, ["-version"], platform, env);
    if (!result.ok) return { runnable: false };
    const version = parseEmulatorVersion(`${result.stdout}\n${result.stderr}`);
    return version !== undefined ? { runnable: true, version } : { runnable: true };
  } catch {
    return { runnable: false };
  }
}

async function probeFfmpeg(
  program: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<ProbeResult> {
  const none: FfmpegCapabilities = {
    h264Decode: false,
    mjpegEncode: false,
    rawvideoDemux: false,
  };
  try {
    const [versionRes, decodersRes, encodersRes, formatsRes] = await Promise.all([
      runProbeCommand(program, ["-version"], platform, env),
      runProbeCommand(program, ["-hide_banner", "-decoders"], platform, env),
      runProbeCommand(program, ["-hide_banner", "-encoders"], platform, env),
      runProbeCommand(program, ["-hide_banner", "-formats"], platform, env),
    ]);
    if (!versionRes.ok) return { runnable: false, capabilities: none };
    const version = parseFfmpegVersion(`${versionRes.stdout}\n${versionRes.stderr}`);
    const decodersText = `${decodersRes.stdout}\n${decodersRes.stderr}`;
    const encodersText = `${encodersRes.stdout}\n${encodersRes.stderr}`;
    const formatsText = `${formatsRes.stdout}\n${formatsRes.stderr}`;
    const capabilities: FfmpegCapabilities = {
      h264Decode: decodersRes.ok && /(^|\s)h264(\s|$)/m.test(decodersText),
      mjpegEncode: encodersRes.ok && /\bmjpeg\b/.test(encodersText),
      rawvideoDemux: formatsRes.ok && /\brawvideo\b/.test(formatsText),
    };
    return version !== undefined
      ? { runnable: true, version, capabilities }
      : { runnable: true, capabilities };
  } catch {
    return { runnable: false, capabilities: none };
  }
}

function probeTool(
  kind: "adb" | "emulator" | "ffmpeg",
  program: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<ProbeResult> {
  const key = `${kind}:${platform}:${program}`;
  const cached = probeCache.get(key);
  if (cached) return cached;
  const promise =
    kind === "adb"
      ? probeAdb(program, platform, env)
      : kind === "emulator"
        ? probeEmulator(program, platform, env)
        : probeFfmpeg(program, platform, env);
  probeCache.set(key, promise);
  return promise;
}

async function resolveToolInfo(
  kind: ToolKind,
  found: FoundCandidate,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  probe: boolean,
): Promise<ToolInfo> {
  if (!found.path) return { source: "missing", runnable: false };
  const base: ToolInfo = {
    path: found.path,
    source: found.source,
    runnable: true,
  };
  if (!probe) return base;
  if (kind === "adb" || kind === "emulator" || kind === "ffmpeg") {
    const probed = await probeTool(kind, found.path, platform, env);
    return {
      ...base,
      runnable: probed.runnable,
      ...(probed.version !== undefined ? { version: probed.version } : {}),
    };
  }
  return base;
}

export async function discoverTools(
  options: ResolvedPluginOptions,
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    probe?: boolean;
  } = {},
): Promise<ResolvedTools> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const probe = opts.probe !== false;
  const homeDir =
    opts.homeDir ??
    (platform === "win32"
      ? lookupEnv(env, "USERPROFILE", platform)
      : lookupEnv(env, "HOME", platform)) ??
    homedir();

  // --- Resolve SDK root: option -> env -> standard locations ---
  let sdkRoot: string | undefined;
  if (options.sdkPath && (await isDirectory(options.sdkPath))) {
    sdkRoot = options.sdkPath;
  }
  if (!sdkRoot) {
    for (const key of ["ANDROID_HOME", "ANDROID_SDK_ROOT", "ANDROID_SDK"]) {
      const value = lookupEnv(env, key, platform);
      if (value && (await isDirectory(value))) {
        sdkRoot = value;
        break;
      }
    }
  }
  if (!sdkRoot) {
    for (const root of standardSdkRoots(platform, env, homeDir)) {
      if (await isDirectory(root)) {
        sdkRoot = root;
        break;
      }
    }
  }

  // --- ADB: option -> env ADB_PATH -> SDK platform-tools -> PATH ---
  const adbCandidates: Array<{ path: string; source: ToolInfo["source"] }> = [];
  if (options.adbPath) adbCandidates.push({ path: options.adbPath, source: "option" });
  const envAdb = lookupEnv(env, "ADB_PATH", platform);
  if (envAdb) adbCandidates.push({ path: envAdb, source: "env" });
  if (sdkRoot) {
    adbCandidates.push({
      path: path.join(sdkRoot, "platform-tools", exeName("adb", platform)),
      source: "sdk",
    });
  }
  const pathAdb = await findOnPath("adb", env, platform);
  if (pathAdb) adbCandidates.push({ path: pathAdb, source: "path" });
  const adbFound = await pickFirst(adbCandidates);

  // Infer the SDK root from an adb located under <sdk>/platform-tools.
  if (!sdkRoot && adbFound.path) {
    const dir = path.dirname(adbFound.path);
    if (path.basename(dir).toLowerCase() === "platform-tools") {
      sdkRoot = path.dirname(dir);
    }
  }

  // --- Emulator: option -> SDK emulator -> PATH ---
  const emulatorCandidates: Array<{ path: string; source: ToolInfo["source"] }> = [];
  if (options.emulatorPath) {
    emulatorCandidates.push({ path: options.emulatorPath, source: "option" });
  }
  if (sdkRoot) {
    emulatorCandidates.push({
      path: path.join(sdkRoot, "emulator", exeName("emulator", platform)),
      source: "sdk",
    });
  }
  const pathEmulator = await findOnPath("emulator", env, platform);
  if (pathEmulator) emulatorCandidates.push({ path: pathEmulator, source: "path" });
  const emulatorFound = await pickFirst(emulatorCandidates);

  // --- cmdline-tools: <sdk>/cmdline-tools/<ver>/bin, then legacy <sdk>/tools/bin ---
  const cmdlineToolCandidates = async (tool: "avdmanager" | "sdkmanager") => {
    const list: Array<{ path: string; source: ToolInfo["source"] }> = [];
    if (sdkRoot) {
      const cmdlineRoot = path.join(sdkRoot, "cmdline-tools");
      const dirs = await listVersionedSubdirs(cmdlineRoot);
      const fileName = exeName(tool, platform, true);
      for (const dir of dirs) {
        list.push({ path: path.join(dir, "bin", fileName), source: "sdk" });
        if (platform === "win32") {
          list.push({ path: path.join(dir, "bin", exeName(tool, platform, false)), source: "sdk" });
        }
      }
      list.push({
        path: path.join(sdkRoot, "tools", "bin", fileName),
        source: "sdk",
      });
      if (platform === "win32") {
        list.push({
          path: path.join(sdkRoot, "tools", "bin", exeName(tool, platform, false)),
          source: "sdk",
        });
      }
    }
    return list;
  };

  const avdmanagerCandidates: Array<{ path: string; source: ToolInfo["source"] }> = [];
  if (options.avdmanagerPath) {
    avdmanagerCandidates.push({ path: options.avdmanagerPath, source: "option" });
  }
  avdmanagerCandidates.push(...(await cmdlineToolCandidates("avdmanager")));
  const pathAvdmanager = await findOnPath("avdmanager", env, platform);
  if (pathAvdmanager) avdmanagerCandidates.push({ path: pathAvdmanager, source: "path" });
  const avdmanagerFound = await pickFirst(avdmanagerCandidates);

  const sdkmanagerCandidates: Array<{ path: string; source: ToolInfo["source"] }> = [];
  sdkmanagerCandidates.push(...(await cmdlineToolCandidates("sdkmanager")));
  const pathSdkmanager = await findOnPath("sdkmanager", env, platform);
  if (pathSdkmanager) sdkmanagerCandidates.push({ path: pathSdkmanager, source: "path" });
  const sdkmanagerFound = await pickFirst(sdkmanagerCandidates);

  // --- build-tools: <sdk>/build-tools/<ver> highest-first ---
  const buildToolCandidates = async (tool: "aapt" | "aapt2") => {
    const list: Array<{ path: string; source: ToolInfo["source"] }> = [];
    if (sdkRoot) {
      const buildToolsRoot = path.join(sdkRoot, "build-tools");
      const dirs = await listVersionedSubdirs(buildToolsRoot);
      for (const dir of dirs) {
        list.push({ path: path.join(dir, exeName(tool, platform)), source: "sdk" });
      }
    }
    return list;
  };

  const aaptCandidates: Array<{ path: string; source: ToolInfo["source"] }> = [];
  if (options.aaptPath) aaptCandidates.push({ path: options.aaptPath, source: "option" });
  aaptCandidates.push(...(await buildToolCandidates("aapt")));
  const pathAapt = await findOnPath("aapt", env, platform);
  if (pathAapt) aaptCandidates.push({ path: pathAapt, source: "path" });
  const aaptFound = await pickFirst(aaptCandidates);

  const aapt2Candidates: Array<{ path: string; source: ToolInfo["source"] }> = [];
  if (options.aapt2Path) aapt2Candidates.push({ path: options.aapt2Path, source: "option" });
  aapt2Candidates.push(...(await buildToolCandidates("aapt2")));
  const pathAapt2 = await findOnPath("aapt2", env, platform);
  if (pathAapt2) aapt2Candidates.push({ path: pathAapt2, source: "path" });
  const aapt2Found = await pickFirst(aapt2Candidates);

  // --- FFmpeg: option -> env FFMPEG_PATH -> PATH ---
  const ffmpegCandidates: Array<{ path: string; source: ToolInfo["source"] }> = [];
  if (options.ffmpegPath) ffmpegCandidates.push({ path: options.ffmpegPath, source: "option" });
  const envFfmpeg = lookupEnv(env, "FFMPEG_PATH", platform);
  if (envFfmpeg) ffmpegCandidates.push({ path: envFfmpeg, source: "env" });
  const pathFfmpeg = await findOnPath("ffmpeg", env, platform);
  if (pathFfmpeg) ffmpegCandidates.push({ path: pathFfmpeg, source: "path" });
  const ffmpegFound = await pickFirst(ffmpegCandidates);

  // --- Build ToolInfo objects (with optional probing) ---
  const [adb, emulator, avdmanager, sdkmanager, aapt, aapt2] = await Promise.all([
    resolveToolInfo("adb", adbFound, platform, env, probe),
    resolveToolInfo("emulator", emulatorFound, platform, env, probe),
    resolveToolInfo("avdmanager", avdmanagerFound, platform, env, probe),
    resolveToolInfo("sdkmanager", sdkmanagerFound, platform, env, probe),
    resolveToolInfo("aapt", aaptFound, platform, env, probe),
    resolveToolInfo("aapt2", aapt2Found, platform, env, probe),
  ]);

  const ffmpegBase = await resolveToolInfo("ffmpeg", ffmpegFound, platform, env, probe);
  let ffmpegCapabilities: FfmpegCapabilities = {
    h264Decode: false,
    mjpegEncode: false,
    rawvideoDemux: false,
  };
  if (ffmpegFound.path && probe) {
    const probed = await probeTool("ffmpeg", ffmpegFound.path, platform, env);
    if (probed.capabilities) ffmpegCapabilities = probed.capabilities;
  }
  const ffmpeg: ResolvedTools["ffmpeg"] = {
    ...ffmpegBase,
    capabilities: ffmpegCapabilities,
  };

  return {
    ...(sdkRoot ? { sdkRoot } : {}),
    adb,
    emulator,
    avdmanager,
    sdkmanager,
    aapt,
    aapt2,
    ffmpeg,
  };
}

/**
 * Build an environment for Android SDK tools with ANDROID_HOME and
 * ANDROID_SDK_ROOT set and any ANDROID_SERIAL override removed.
 */
export function buildSdkEnv(
  tools: ResolvedTools,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "ANDROID_SERIAL") delete env[key];
  }
  if (tools.sdkRoot) {
    env.ANDROID_HOME = tools.sdkRoot;
    env.ANDROID_SDK_ROOT = tools.sdkRoot;
  }
  return env;
}
