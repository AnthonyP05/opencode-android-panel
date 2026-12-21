import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { ApkCandidate, ResolvedTools } from "../../types";
import { mapWithConcurrency } from "../../util/async";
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
  if (rel.length === 0 || path.isAbsolute(rel)) return false;
  // Compare the first segment, so a folder literally named "..foo" still counts as inside.
  const firstSegment = rel.split(/[\\/]/, 1)[0];
  return firstSegment !== "..";
}

/** Stop walking a workspace after this many directory entries (huge monorepos, home dirs). */
const MAX_WORKSPACE_ENTRIES = 50_000;
/** Concurrent `aapt dump badging` processes while enriching candidates. */
const BADGING_CONCURRENCY = 4;

interface WalkBudget {
  remaining: number;
}

/**
 * True when the quote at `pos - 1` closes the value: it is followed by the end
 * of the line, or by whitespace and the next `key=` attribute. aapt's
 * `normalizeForOutput` escapes `\`, `"` and newlines but not `'`, so a quote
 * followed by anything else is part of the value (e.g. `label='Bob's App'`).
 */
function closesAaptValue(text: string, pos: number): boolean {
  if (pos >= text.length) return true;
  const rest = text.slice(pos);
  return /^\s*$/.test(rest) || /^\s+[A-Za-z_][A-Za-z0-9_.:-]*=/.test(rest);
}

/** Read a quoted aapt value starting at the opening quote, decoding `\x` escapes. */
function readAaptQuotedValue(text: string, start: number): { value: string; end: number } | undefined {
  const quote = text[start];
  if (quote !== "'" && quote !== '"') return undefined;
  let value = "";
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1] as string;
      value += next === "n" ? "\n" : next === "t" ? "\t" : next;
      i += 2;
      continue;
    }
    if (ch === quote && closesAaptValue(text, i + 1)) {
      return { value, end: i + 1 };
    }
    value += ch;
    i += 1;
  }
  // Unterminated (truncated output): keep what was read.
  return { value, end: text.length };
}

/** Parse `key='value' key2="value2"` attribute lists, scanning left to right. */
function parseAaptAttrs(body: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const keyRe = /([A-Za-z_][A-Za-z0-9_.:-]*)=/y;
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i] as string)) i += 1;
    if (i >= body.length) break;
    keyRe.lastIndex = i;
    const match = keyRe.exec(body);
    const parsed = match ? readAaptQuotedValue(body, i + match[0].length) : undefined;
    if (!match || !parsed) {
      while (i < body.length && !/\s/.test(body[i] as string)) i += 1;
      continue;
    }
    const key = match[1] as string;
    if (!(key in attrs)) attrs[key] = parsed.value;
    i = parsed.end;
  }
  return attrs;
}

/** Value of a `prefix:'value'` line (e.g. `sdkVersion:'24'`). */
function readAaptLineValue(line: string, prefix: string): string | undefined {
  let i = prefix.length;
  while (i < line.length && /\s/.test(line[i] as string)) i += 1;
  return readAaptQuotedValue(line, i)?.value;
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
      const attrs = parseAaptAttrs(line.slice("package:".length));
      if (attrs["name"] !== undefined) result.packageName = attrs["name"];
      if (attrs["versionCode"] !== undefined) result.versionCode = attrs["versionCode"];
      if (attrs["versionName"] !== undefined) result.versionName = attrs["versionName"];
      continue;
    }

    if (line.startsWith("application-label:") && result.label === undefined) {
      const label = readAaptLineValue(line, "application-label:");
      if (label !== undefined) result.label = label;
      continue;
    }

    if (line.startsWith("launchable-activity:") && result.launchableActivity === undefined) {
      const attrs = parseAaptAttrs(line.slice("launchable-activity:".length));
      if (attrs["name"] !== undefined) result.launchableActivity = attrs["name"];
      if (result.label === undefined) {
        const label = attrs["label"];
        if (label !== undefined && label.length > 0) result.label = label;
      }
      continue;
    }

    if (line.startsWith("application:") && result.label === undefined) {
      const label = parseAaptAttrs(line.slice("application:".length))["label"];
      if (label !== undefined && label.length > 0) result.label = label;
      continue;
    }

    if (line.startsWith("sdkVersion:") && result.sdkVersion === undefined) {
      const value = readAaptLineValue(line, "sdkVersion:");
      if (value !== undefined) result.sdkVersion = value;
      continue;
    }

    if (line.startsWith("targetSdkVersion:") && result.targetSdkVersion === undefined) {
      const value = readAaptLineValue(line, "targetSdkVersion:");
      if (value !== undefined) result.targetSdkVersion = value;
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
  budget: WalkBudget,
): Promise<void> {
  if (depth > maxDepth || budget.remaining <= 0) return;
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
    if (budget.remaining <= 0) return;
    budget.remaining -= 1;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
      await collectApkTree(root, full, out, signal, depth + 1, maxDepth, budget);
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
  budget: WalkBudget,
): Promise<void> {
  const gradleApkDir = path.join(buildDir, "outputs", "apk");
  if (await existsAsDirectory(gradleApkDir)) {
    await collectApkTree(root, gradleApkDir, out, signal, 0, 8, budget);
  }
  const flutterDir = path.join(buildDir, "app", "outputs", "flutter-apk");
  if (await existsAsDirectory(flutterDir)) {
    await collectApkTree(root, flutterDir, out, signal, 0, 4, budget);
  }
}

/**
 * Walk the workspace looking for `build/` output folders. A shared entry
 * budget bounds the walk, so opening a huge tree (a home directory, a
 * monorepo) cannot stall the tool for minutes.
 */
async function walkWorkspace(
  root: string,
  dir: string,
  out: Map<string, string>,
  signal: AbortSignal | undefined,
  depth: number,
  budget: WalkBudget = { remaining: MAX_WORKSPACE_ENTRIES },
): Promise<void> {
  if (depth > 12 || budget.remaining <= 0) return;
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
    if (budget.remaining <= 0) return;
    budget.remaining -= 1;
    if (entry.isSymbolicLink()) continue;
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (SKIP_DIR_NAMES.has(name) || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (name === "build") {
      await collectKnownBuildOutputs(root, full, out, signal, budget);
      continue;
    }
    await walkWorkspace(root, full, out, signal, depth + 1, budget);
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

  const toEnrich = limited.slice(0, 25);
  await mapWithConcurrency(toEnrich, BADGING_CONCURRENCY, async (candidate) => {
    if (opts.signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "APK discovery cancelled");
    }
    const absPath = path.join(root, candidate.relativePath);
    const badging = await readApkBadging(absPath, opts.tools, opts.signal);
    if (!badging) return;
    if (badging.packageName !== undefined) candidate.packageName = badging.packageName;
    if (badging.launchableActivity !== undefined) {
      candidate.launchableActivity = badging.launchableActivity;
    }
    if (badging.versionName !== undefined) candidate.versionName = badging.versionName;
    if (badging.versionCode !== undefined) candidate.versionCode = badging.versionCode;
    if (badging.label !== undefined) candidate.label = badging.label;
  });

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

  const runInstall = async (allowTestOnly: boolean) => {
    const installArgs = ["install", "-r"];
    if (allowTestOnly) installArgs.push("-t");
    if (opts.allowDowngrade) installArgs.push("-d");
    if (opts.grantPermissions) installArgs.push("-g");
    installArgs.push(absApkPath);

    const installResult = await adb.exec(installArgs, {
      serial,
      timeoutMs: 120_000,
      maxOutputBytes: 2 * 1024 * 1024,
      signal: opts.signal,
    });
    if (installResult.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Install cancelled", {
        mayHaveExecuted: true,
      });
    }
    if (installResult.timedOut) {
      throw new AndroidPanelError("OPERATION_TIMEOUT", "Install timed out", {
        mayHaveExecuted: true,
      });
    }
    return installResult;
  };

  let result = await runInstall(false);
  let combined = `${result.stdout}\n${result.stderr}`;
  // APKs built by Android Studio's Run action are marked android:testOnly and
  // are rejected unless `-t` is passed; retry once with it.
  if (/\bINSTALL_FAILED_TEST_ONLY\b/.test(combined)) {
    result = await runInstall(true);
    combined = `${result.stdout}\n${result.stderr}`;
  }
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
