import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { ApkCandidate, ResolvedTools } from "../../types";
import { AndroidPanelError } from "../../util/errors";
import { runCommand } from "../process-runner";
import type { AdbClient } from "./client";
import { launchApp, validatePackageName } from "./input";

const SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  ".gradle",
  ".dart_tool",
  ".idea",
  ".kotlin",
  ".cxx",
  ".expo",
  ".hg",
  ".svn",
  "Pods",
  "intermediates",
]);

const APK_OUTPUT_SEGMENTS_RE = /(?:^|\/)build\/outputs\/apk(?:\/|$)/;
const FLUTTER_OUTPUT_RE = /(?:^|\/)build\/app\/outputs\/flutter-apk(?:\/|$)/;
const RN_OUTPUT_RE = /^android\/app\/build\/outputs\/apk(?:\/|$)/;

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function isPathInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function unescapeAaptValue(value: string): string {
  return value.replace(/\\(['"\\])/g, "$1");
}

function extractQuotedAttr(line: string, name: string): string | undefined {
  const pattern = new RegExp(`(?:^|\\s)${name}=(?:'([^']*)'|"([^"]*)")`);
  const match = pattern.exec(line);
  if (!match) return undefined;
  return match[1] ?? match[2];
}

export function parseAaptBadging(stdout: string): {
  packageName?: string;
  versionCode?: string;
  versionName?: string;
  launchableActivity?: string;
  label?: string;
  sdkVersion?: string;
  targetSdkVersion?: string;
} {
  const result: {
    packageName?: string;
    versionCode?: string;
    versionName?: string;
    launchableActivity?: string;
    label?: string;
    sdkVersion?: string;
    targetSdkVersion?: string;
  } = {};

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("package:") && result.packageName === undefined) {
      const body = line.slice("package:".length);
      const name = extractQuotedAttr(body, "name");
      if (name !== undefined) result.packageName = unescapeAaptValue(name);
      const versionCode = extractQuotedAttr(body, "versionCode");
      if (versionCode !== undefined) result.versionCode = unescapeAaptValue(versionCode);
      const versionName = extractQuotedAttr(body, "versionName");
      if (versionName !== undefined) result.versionName = unescapeAaptValue(versionName);
      continue;
    }

    if (line.startsWith("application-label:") && result.label === undefined) {
      const match = /^application-label:\s*(?:'([^']*)'|"([^"]*)")/.exec(line);
      const label = match ? (match[1] ?? match[2]) : undefined;
      if (label !== undefined) result.label = unescapeAaptValue(label);
      continue;
    }

    if (line.startsWith("launchable-activity:") && result.launchableActivity === undefined) {
      const body = line.slice("launchable-activity:".length);
      const name = extractQuotedAttr(body, "name");
      if (name !== undefined) result.launchableActivity = unescapeAaptValue(name);
      if (result.label === undefined) {
        const label = extractQuotedAttr(body, "label");
        if (label !== undefined && label.length > 0) result.label = unescapeAaptValue(label);
      }
      continue;
    }

    if (line.startsWith("application:") && result.label === undefined) {
      const body = line.slice("application:".length);
      const label = extractQuotedAttr(body, "label");
      if (label !== undefined && label.length > 0) result.label = unescapeAaptValue(label);
      continue;
    }

    if (line.startsWith("sdkVersion:") && result.sdkVersion === undefined) {
      const match = /^sdkVersion:\s*(?:'([^']*)'|"([^"]*)")/.exec(line);
      if (match) result.sdkVersion = match[1] ?? match[2];
      continue;
    }

    if (line.startsWith("targetSdkVersion:") && result.targetSdkVersion === undefined) {
      const match = /^targetSdkVersion:\s*(?:'([^']*)'|"([^"]*)")/.exec(line);
      if (match) result.targetSdkVersion = match[1] ?? match[2];
      continue;
    }
  }

  return result;
}

function classifyVariant(relativePath: string): ApkCandidate["variant"] {
  const lower = relativePath.toLowerCase();
  if (/(^|[\/_.-])release([\/_.-]|$)/.test(lower)) return "release";
  if (/(^|[\/_.-])profile([\/_.-]|$)/.test(lower)) return "profile";
  if (/(^|[\/_.-])debug([\/_.-]|$)/.test(lower)) return "debug";
  return "unknown";
}

function classifyFramework(relativePath: string): ApkCandidate["framework"] {
  if (FLUTTER_OUTPUT_RE.test(relativePath) || relativePath.includes("flutter-apk")) return "flutter";
  if (RN_OUTPUT_RE.test(relativePath)) return "react-native";
  if (APK_OUTPUT_SEGMENTS_RE.test(relativePath)) return "gradle";
  return "unknown";
}

async function collectApkTree(
  root: string,
  dir: string,
  out: Map<string, string>,
  signal: AbortSignal | undefined,
  depth: number,
  maxDepth: number,
): Promise<void> {
  if (depth > maxDepth) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "APK discovery cancelled");
    }
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
      await collectApkTree(root, full, out, signal, depth + 1, maxDepth);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".apk")) {
      const rel = toPosix(path.relative(root, full));
      if (rel.length > 0 && !out.has(rel)) out.set(rel, full);
    }
  }
}

async function existsAsDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function collectKnownBuildOutputs(
  root: string,
  buildDir: string,
  out: Map<string, string>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const gradleApkDir = path.join(buildDir, "outputs", "apk");
  if (await existsAsDirectory(gradleApkDir)) {
    await collectApkTree(root, gradleApkDir, out, signal, 0, 8);
  }
  const flutterDir = path.join(buildDir, "app", "outputs", "flutter-apk");
  if (await existsAsDirectory(flutterDir)) {
    await collectApkTree(root, flutterDir, out, signal, 0, 4);
  }
}

async function walkWorkspace(
  root: string,
  dir: string,
  out: Map<string, string>,
  signal: AbortSignal | undefined,
  depth: number,
): Promise<void> {
  if (depth > 12) return;
  if (signal?.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "APK discovery cancelled");
  }
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "APK discovery cancelled");
    }
    if (entry.isSymbolicLink()) continue;
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (SKIP_DIR_NAMES.has(name) || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (name === "build") {
      await collectKnownBuildOutputs(root, full, out, signal);
      continue;
    }
    await walkWorkspace(root, full, out, signal, depth + 1);
  }
}

async function readApkBadging(
  absApkPath: string,
  tools: ResolvedTools | undefined,
  signal?: AbortSignal,
): Promise<ReturnType<typeof parseAaptBadging> | null> {
  if (!tools) return null;
  const candidates: string[] = [];
  if (tools.aapt2?.path) candidates.push(tools.aapt2.path);
  if (tools.aapt?.path) candidates.push(tools.aapt.path);
  for (const toolPath of candidates) {
    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "APK inspection cancelled");
    }
    try {
      const result = await runCommand(toolPath, {
        args: ["dump", "badging", absApkPath],
        timeoutMs: 15_000,
        maxOutputBytes: 1024 * 1024,
        signal,
      });
      if (result.aborted) {
        throw new AndroidPanelError("OPERATION_CANCELLED", "APK inspection cancelled");
      }
      if (result.ok) {
        const parsed = parseAaptBadging(result.stdout);
        if (
          parsed.packageName !== undefined ||
          parsed.launchableActivity !== undefined ||
          parsed.label !== undefined
        ) {
          return parsed;
        }
      }
    } catch (err) {
      if (err instanceof AndroidPanelError && err.code === "OPERATION_CANCELLED") throw err;
      // Try the next tool.
    }
  }
  return null;
}

export async function discoverWorkspaceApks(
  workspaceDir: string,
  opts: { tools?: ResolvedTools; limit?: number; variant?: string; signal?: AbortSignal } = {},
): Promise<ApkCandidate[]> {
  if (typeof workspaceDir !== "string" || workspaceDir.trim().length === 0) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Workspace directory is required");
  }
  let root: string;
  try {
    root = await realpath(workspaceDir);
  } catch {
    throw new AndroidPanelError("INVALID_ARGUMENT", `Workspace directory not found: ${workspaceDir}`);
  }
  const rootStat = await stat(root).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new AndroidPanelError("INVALID_ARGUMENT", `Workspace path is not a directory: ${workspaceDir}`);
  }

  const found = new Map<string, string>();
  await walkWorkspace(root, root, found, opts.signal, 0);

  const candidates: ApkCandidate[] = [];
  for (const [relativeKey, absPath] of found) {
    if (opts.signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "APK discovery cancelled");
    }
    let realFile: string;
    let fileStat;
    try {
      realFile = await realpath(absPath);
      fileStat = await stat(realFile);
    } catch {
      continue;
    }
    if (!fileStat.isFile()) continue;
    if (!isPathInside(root, realFile)) continue;
    if (!realFile.toLowerCase().endsWith(".apk")) continue;
    const rel = toPosix(path.relative(root, realFile)) || relativeKey;
    candidates.push({
      relativePath: rel,
      sizeBytes: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
      variant: classifyVariant(rel),
      framework: classifyFramework(rel),
    });
  }

  candidates.sort(
    (a, b) => b.mtimeMs - a.mtimeMs || a.relativePath.localeCompare(b.relativePath),
  );

  let filtered = candidates;
  if (opts.variant !== undefined && opts.variant.trim().length > 0) {
    const wanted = opts.variant.trim().toLowerCase();
    if (!["debug", "release", "profile", "unknown"].includes(wanted)) {
      throw new AndroidPanelError("INVALID_ARGUMENT", `Unknown APK variant: ${opts.variant}`);
    }
    filtered = candidates.filter((candidate) => candidate.variant === wanted);
  }

  const limit =
    opts.limit !== undefined && Number.isFinite(opts.limit)
      ? Math.max(1, Math.min(100, Math.floor(opts.limit)))
      : 25;
  const limited = filtered.slice(0, limit);

  const enrichCount = Math.min(limited.length, 25);
  for (let i = 0; i < enrichCount; i += 1) {
    if (opts.signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "APK discovery cancelled");
    }
    const candidate = limited[i] as ApkCandidate;
    const absPath = path.join(root, candidate.relativePath);
    const badging = await readApkBadging(absPath, opts.tools, opts.signal);
    if (!badging) continue;
    if (badging.packageName !== undefined) candidate.packageName = badging.packageName;
    if (badging.launchableActivity !== undefined) {
      candidate.launchableActivity = badging.launchableActivity;
    }
    if (badging.versionName !== undefined) candidate.versionName = badging.versionName;
    if (badging.versionCode !== undefined) candidate.versionCode = badging.versionCode;
    if (badging.label !== undefined) candidate.label = badging.label;
  }

  return limited;
}

export async function resolveWorkspaceApkPath(
  workspaceDir: string,
  relativeOrAbsPath: string,
): Promise<{ absPath: string; relativePath: string; sizeBytes: number }> {
  if (typeof workspaceDir !== "string" || workspaceDir.trim().length === 0) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Workspace directory is required");
  }
  if (typeof relativeOrAbsPath !== "string" || relativeOrAbsPath.trim().length === 0) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "APK path is required");
  }
  if (relativeOrAbsPath.includes("\0")) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "APK path must not contain NUL bytes");
  }
  let root: string;
  try {
    root = await realpath(workspaceDir);
  } catch {
    throw new AndroidPanelError("INVALID_ARGUMENT", `Workspace directory not found: ${workspaceDir}`);
  }
  const rootStat = await stat(root).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new AndroidPanelError("INVALID_ARGUMENT", `Workspace path is not a directory: ${workspaceDir}`);
  }

  const requested = path.isAbsolute(relativeOrAbsPath)
    ? path.normalize(relativeOrAbsPath)
    : path.resolve(root, relativeOrAbsPath);
  let realFile: string;
  try {
    realFile = await realpath(requested);
  } catch {
    throw new AndroidPanelError("APK_NOT_FOUND", `APK not found: ${relativeOrAbsPath}`);
  }
  if (!isPathInside(root, realFile)) {
    throw new AndroidPanelError("APK_OUTSIDE_WORKSPACE", "APK path must be inside the workspace");
  }
  if (!realFile.toLowerCase().endsWith(".apk")) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "APK path must point to a .apk file");
  }
  let fileStat;
  try {
    fileStat = await stat(realFile);
  } catch {
    throw new AndroidPanelError("APK_NOT_FOUND", `APK not found: ${relativeOrAbsPath}`);
  }
  if (!fileStat.isFile()) {
    throw new AndroidPanelError(
      "APK_NOT_FOUND",
      `APK path is not a regular file: ${relativeOrAbsPath}`,
    );
  }
  return {
    absPath: realFile,
    relativePath: toPosix(path.relative(root, realFile)),
    sizeBytes: fileStat.size,
  };
}

function mapInstallFailure(output: string): AndroidPanelError {
  const match =
    /Failure\s*\[([A-Z0-9_]+)(?::\s*([^\]]*))?\]/i.exec(output) ??
    /\b(INSTALL_(?:PARSE_)?FAILED_[A-Z0-9_]+)\b/.exec(output);
  const code = match?.[1] ?? "INSTALL_FAILED";
  const rawDetail = (match?.[2] ?? "").trim();
  const friendly: Record<string, string> = {
    INSTALL_FAILED_UPDATE_INCOMPATIBLE:
      "App is installed with a different signing key; uninstall it first",
    INSTALL_FAILED_VERSION_DOWNGRADE:
      "Installed version is newer; pass allowDowngrade to install an older version",
    INSTALL_FAILED_INSUFFICIENT_STORAGE: "Not enough storage space on the device",
    INSTALL_FAILED_OLDER_SDK: "This APK requires a newer Android version than the device runs",
    INSTALL_FAILED_NEWER_SDK: "This APK requires an older Android version than the device runs",
    INSTALL_FAILED_ABORTED: "Install was aborted on the device",
    INSTALL_PARSE_FAILED_NO_CERTIFICATES: "APK is not signed or has an invalid signature",
    INSTALL_FAILED_INVALID_APK: "APK is invalid or corrupted",
    INSTALL_FAILED_NO_MATCHING_ABIS:
      "APK does not contain native libraries for this device's CPU architecture",
    INSTALL_FAILED_USER_RESTRICTED:
      "Installation is blocked by the device (check USB/install permissions)",
    INSTALL_FAILED_VERIFICATION_FAILURE: "Install verification failed on the device",
    INSTALL_FAILED_CONFLICTING_PROVIDER: "APK conflicts with an installed content provider",
    INSTALL_FAILED_DUPLICATE_PERMISSION:
      "APK declares a permission already owned by another app",
    INSTALL_FAILED_TEST_ONLY: "APK is test-only and cannot be installed normally",
  };
  const base = friendly[code] ?? "Installation failed";
  const detail =
    rawDetail && rawDetail !== code
      ? `: ${rawDetail.slice(0, 300)}`
      : !match && output.trim().length > 0
        ? `: ${output.trim().slice(0, 200)}`
        : "";
  return new AndroidPanelError("INSTALL_FAILED", `${base} (${code})${detail}`, {
    mayHaveExecuted: true,
    details: { installFailure: code },
  });
}

async function listThirdPartyPackages(
  adb: AdbClient,
  serial: string,
  signal?: AbortSignal,
): Promise<Set<string> | null> {
  try {
    const result = await adb.shell(serial, ["pm", "list", "packages", "-3"], {
      timeoutMs: 10_000,
      maxOutputBytes: 512 * 1024,
      signal,
    });
    if (result.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Install cancelled");
    }
    if (!result.ok) return null;
    const packages = new Set<string>();
    for (const rawLine of result.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("package:")) continue;
      const pkg = line.slice("package:".length).trim();
      if (pkg) packages.add(pkg);
    }
    return packages;
  } catch (err) {
    if (err instanceof AndroidPanelError && err.code === "OPERATION_CANCELLED") throw err;
    return null;
  }
}

async function resolveLauncherActivity(
  adb: AdbClient,
  serial: string,
  packageName: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const result = await adb.shell(
      serial,
      [
        "cmd",
        "package",
        "resolve-activity",
        "--brief",
        "-c",
        "android.intent.category.LAUNCHER",
        packageName,
      ],
      { timeoutMs: 10_000, signal },
    );
    if (result.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Install cancelled");
    }
    if (!result.ok) return undefined;
    for (const rawLine of result.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^(priority=|No activity found|Error)/i.test(line)) continue;
      const match = /([A-Za-z][A-Za-z0-9_.]*\/[A-Za-z0-9_.$]+)\s*$/.exec(line);
      if (match && match[1] && match[1].startsWith(`${packageName}/`)) {
        const activity = match[1].slice(packageName.length + 1);
        return activity.startsWith(".") ? `${packageName}${activity}` : activity;
      }
    }
  } catch (err) {
    if (err instanceof AndroidPanelError && err.code === "OPERATION_CANCELLED") throw err;
  }
  return undefined;
}

export async function installApk(
  adb: AdbClient,
  serial: string,
  absApkPath: string,
  opts: {
    tools?: ResolvedTools;
    allowDowngrade?: boolean;
    grantPermissions?: boolean;
    launch?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<{
  packageName?: string;
  launchableActivity?: string;
  versionName?: string;
  launched: boolean;
}> {
  if (typeof absApkPath !== "string" || absApkPath.trim().length === 0) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "APK path is required");
  }
  if (!absApkPath.toLowerCase().endsWith(".apk")) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "APK path must point to a .apk file");
  }
  let fileStat;
  try {
    fileStat = await stat(absApkPath);
  } catch {
    throw new AndroidPanelError("APK_NOT_FOUND", `APK not found: ${absApkPath}`);
  }
  if (!fileStat.isFile()) {
    throw new AndroidPanelError("APK_NOT_FOUND", `APK path is not a regular file: ${absApkPath}`);
  }

  const badging = await readApkBadging(absApkPath, opts.tools, opts.signal);
  let packageName = badging?.packageName;
  let launchableActivity = badging?.launchableActivity;
  const versionName = badging?.versionName;

  let beforePackages: Set<string> | null = null;
  if (!packageName) {
    beforePackages = await listThirdPartyPackages(adb, serial, opts.signal);
  }

  const installArgs = ["install", "-r"];
  if (opts.allowDowngrade) installArgs.push("-d");
  if (opts.grantPermissions) installArgs.push("-g");
  installArgs.push(absApkPath);

  const result = await adb.exec(installArgs, {
    serial,
    timeoutMs: 120_000,
    maxOutputBytes: 2 * 1024 * 1024,
    signal: opts.signal,
  });
  if (result.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Install cancelled", {
      mayHaveExecuted: true,
    });
  }
  if (result.timedOut) {
    throw new AndroidPanelError("OPERATION_TIMEOUT", "Install timed out", {
      mayHaveExecuted: true,
    });
  }
  const combined = `${result.stdout}\n${result.stderr}`;
  const failureDetected =
    /Failure\s*\[/i.test(combined) ||
    /\bINSTALL_(?:PARSE_)?FAILED_[A-Z0-9_]+/i.test(combined) ||
    /adb:\s*failed to install/i.test(combined);
  if (failureDetected) {
    throw mapInstallFailure(combined);
  }
  if (!result.ok) {
    adb.assertSuccess(result, "Install APK");
  }

  if (!packageName && beforePackages) {
    const afterPackages = await listThirdPartyPackages(adb, serial, opts.signal);
    if (afterPackages) {
      const added = [...afterPackages].filter((pkg) => !beforePackages!.has(pkg));
      if (added.length === 1) packageName = added[0];
    }
  }

  if (packageName && !launchableActivity) {
    launchableActivity = await resolveLauncherActivity(adb, serial, packageName, opts.signal);
  }

  let launched = false;
  if (opts.launch) {
    if (!packageName) {
      throw new AndroidPanelError(
        "COMMAND_FAILED",
        "APK installed but the package name could not be determined; cannot launch",
        { mayHaveExecuted: true },
      );
    }
    await launchApp(adb, serial, packageName, {
      ...(launchableActivity ? { activity: launchableActivity } : {}),
      signal: opts.signal,
    });
    launched = true;
  }

  return {
    ...(packageName ? { packageName } : {}),
    ...(launchableActivity ? { launchableActivity } : {}),
    ...(versionName ? { versionName } : {}),
    launched,
  };
}

export async function uninstallApp(
  adb: AdbClient,
  serial: string,
  packageName: string,
  signal?: AbortSignal,
): Promise<void> {
  const pkg = validatePackageName(packageName);
  const result = await adb.exec(["uninstall", pkg], {
    serial,
    timeoutMs: 60_000,
    maxOutputBytes: 512 * 1024,
    signal,
  });
  if (result.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Uninstall cancelled", {
      mayHaveExecuted: true,
    });
  }
  if (result.timedOut) {
    throw new AndroidPanelError("OPERATION_TIMEOUT", "Uninstall timed out", {
      mayHaveExecuted: true,
    });
  }
  const combined = `${result.stdout}\n${result.stderr}`.trim();
  const failure = /Failure\s*\[([^\]]+)\]/i.exec(combined);
  if (failure) {
    throw new AndroidPanelError(
      "COMMAND_FAILED",
      `Failed to uninstall ${pkg}: ${failure[0].slice(0, 300)}`,
      { mayHaveExecuted: true },
    );
  }
  if (!result.ok) {
    adb.assertSuccess(result, `Uninstall ${pkg}`);
  }
  if (/^\s*error:/im.test(combined) || (/failed/i.test(combined) && !/success/i.test(combined))) {
    throw new AndroidPanelError(
      "COMMAND_FAILED",
      `Failed to uninstall ${pkg}: ${combined.slice(0, 300)}`,
      { mayHaveExecuted: true },
    );
  }
}
