import type { CrashReport, LogcatEntry } from "../../types";
import { AndroidPanelError } from "../../util/errors";
import type { AdbClient } from "./client";
import { validatePackageName } from "./input";

const LEVEL_RANK: Record<LogcatEntry["level"], number> = {
  V: 0,
  D: 1,
  I: 2,
  W: 3,
  E: 4,
  F: 5,
};

const THREADTIME_RE =
  /^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.*)$/;

interface ParsedLine {
  raw: string;
  timestamp: string;
  pid?: number;
  tid?: number;
  level?: LogcatEntry["level"];
  tag?: string;
  message: string;
  parsed: boolean;
}

function parseThreadtimeLine(rawLine: string): ParsedLine | null {
  const line = rawLine.replace(/\r$/, "");
  const match = THREADTIME_RE.exec(line);
  if (!match) return null;
  const timestamp = match[1] as string;
  const pid = Number.parseInt(match[2] as string, 10);
  const tid = Number.parseInt(match[3] as string, 10);
  const rawLevel = match[4] as string;
  const level = (rawLevel === "A" ? "F" : rawLevel) as LogcatEntry["level"];
  if (!Number.isFinite(pid) || !Number.isFinite(tid)) return null;

  const rest = match[5] ?? "";
  let tag = "";
  let message = rest;
  const colonSpace = rest.indexOf(": ");
  if (colonSpace >= 0) {
    tag = rest.slice(0, colonSpace);
    message = rest.slice(colonSpace + 2);
  } else {
    const colon = rest.indexOf(":");
    if (colon >= 0) {
      tag = rest.slice(0, colon);
      message = rest.slice(colon + 1).replace(/^ /, "");
    } else {
      tag = rest;
      message = "";
    }
  }
  return {
    raw: line,
    timestamp,
    pid,
    tid,
    level,
    tag: tag.trim(),
    message,
    parsed: true,
  };
}

function parseAnyLine(rawLine: string): ParsedLine {
  const line = rawLine.replace(/\r$/, "");
  const parsed = parseThreadtimeLine(line);
  if (parsed) return parsed;
  return { raw: line, timestamp: "", message: line, parsed: false };
}

export function parseLogcatThreadtime(stdout: string): LogcatEntry[] {
  const entries: LogcatEntry[] = [];
  let ordinal = 0;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^-{3,}\s*beginning of/i.test(trimmed)) continue;
    const parsed = parseThreadtimeLine(rawLine);
    if (!parsed) continue;
    entries.push({
      id: `log-${parsed.timestamp}-${parsed.pid}-${parsed.tid}-${ordinal}`,
      timestamp: parsed.timestamp,
      pid: parsed.pid as number,
      tid: parsed.tid as number,
      level: parsed.level as LogcatEntry["level"],
      tag: parsed.tag ?? "",
      message: parsed.message,
      raw: parsed.raw,
    });
    ordinal += 1;
  }
  return entries;
}

function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function crashId(timestamp: string, pid: number | undefined, stackTrace: string): string {
  return `crash-${pid ?? 0}-${fnv1a(`${timestamp}\n${stackTrace}`)}`;
}

/**
 * A process belongs to a package when it is the package's main process or one
 * of its `pkg:suffix` sub-processes. `com.example.app.debug` is a different
 * package and must not match `com.example.app`.
 */
function processMatchesPackage(processName: string | undefined, packageName: string): boolean {
  if (!processName) return false;
  return processName === packageName || processName.startsWith(`${packageName}:`);
}

/**
 * Matches a package name mentioned in free text on exact boundaries:
 * `com.example.app/.Main` and `com.example.app:remote` match, while
 * `com.example.app.debug` and `com.example.application` do not.
 */
function packageMentionRegExp(packageName: string): RegExp {
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_.])${escaped}(?![A-Za-z0-9_]|\\.[A-Za-z0-9_])`);
}

/**
 * Other processes' lines that may appear inside a multi-chunk stack trace
 * (logd interleaves entries from all writers) before the trace is considered over.
 */
const MAX_INTERLEAVED_FOREIGN_LINES = 40;

const LOG_TIMESTAMP_RE = /^(?:(\d{4})-)?(\d{2})-\d{2}\s+\d{2}:\d{2}:\d{2}/;

/**
 * Compare two logcat timestamps (`MM-DD hh:mm:ss.mmm`, optionally with a year).
 * Threadtime has no year, so a December stamp next to a January one is taken
 * to be the older of the two. Returns 0 when either is unknown or they are equal.
 */
function compareLogTimestamps(a: string, b: string): number {
  const ma = LOG_TIMESTAMP_RE.exec(a);
  const mb = LOG_TIMESTAMP_RE.exec(b);
  if (!ma || !mb) return 0;
  if (!ma[1] && !mb[1]) {
    const monthA = Number.parseInt(ma[2] as string, 10);
    const monthB = Number.parseInt(mb[2] as string, 10);
    if (monthA === 12 && monthB === 1) return -1;
    if (monthA === 1 && monthB === 12) return 1;
  }
  if (Boolean(ma[1]) !== Boolean(mb[1])) return 0;
  return a < b ? -1 : a > b ? 1 : 0;
}

interface LocatedCrash {
  report: CrashReport;
  /** Index of the line that starts the crash, used to break timestamp ties. */
  lineIndex: number;
}

function buildCrashReport(params: {
  timestamp: string;
  processName?: string;
  pid?: number;
  exception: string;
  stackTrace: string;
  packageName?: string;
}): CrashReport {
  const { timestamp, processName, pid, exception, stackTrace } = params;
  const pkg =
    params.packageName ??
    (processName && processName.includes(".") ? processName.split(":")[0] : undefined);
  const summary = `${processName ?? "Process"} crashed: ${exception}`.slice(0, 240);
  return {
    id: crashId(timestamp, pid, stackTrace),
    detectedAt: Date.now(),
    timestamp,
    ...(processName ? { processName } : {}),
    ...(pid !== undefined ? { pid } : {}),
    exception,
    summary,
    stackTrace,
    ...(pkg ? { packageName: pkg } : {}),
  };
}

function extractAndroidRuntimeCrashes(lines: ParsedLine[], packageName?: string): LocatedCrash[] {
  const crashes: LocatedCrash[] = [];
  const mentionsPackage = packageName !== undefined ? packageMentionRegExp(packageName) : undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as ParsedLine;
    if (!/FATAL EXCEPTION/i.test(line.message)) continue;
    if (line.parsed && line.tag && !/AndroidRuntime/i.test(line.tag)) continue;

    const startIndex = i;
    const block: ParsedLine[] = [line];
    const basePid = line.pid;
    const baseTag = line.tag;
    let lastIndex = i;
    let foreignRun = 0;

    for (let j = i + 1; j < lines.length && block.length < 200; j += 1) {
      const next = lines[j] as ParsedLine;
      if (/FATAL EXCEPTION/i.test(next.message)) break;
      if (basePid !== undefined) {
        if (next.pid !== basePid) {
          // Long traces are written in several chunks and other processes'
          // lines can land between them; skip a bounded number of those.
          foreignRun += 1;
          if (foreignRun > MAX_INTERLEAVED_FOREIGN_LINES) break;
          continue;
        }
        if (baseTag && next.tag && next.tag !== baseTag && !/AndroidRuntime/i.test(next.tag)) {
          break;
        }
        foreignRun = 0;
        block.push(next);
        lastIndex = j;
      } else {
        const trimmed = next.message.trim();
        if (!trimmed) break;
        if (next.parsed && next.tag && !/AndroidRuntime/i.test(next.tag)) break;
        if (
          !next.parsed &&
          !/^(Process:|PID:|java\.|javax\.|android\.|androidx\.|kotlin\.|kotlinx\.|Caused by:|Suppressed:|\s*at\s+|\.\.\.\s+\d+\s+more|[A-Za-z_$][\w.$]*(?:Exception|Error|Throwable)|[A-Za-z_$][\w.$]*:\s)/.test(
            trimmed,
          )
        ) {
          break;
        }
        block.push(next);
        lastIndex = j;
      }
    }
    // Resume after the last line that belonged to this trace; skipped foreign
    // lines after it are scanned again for their own crashes.
    i = lastIndex;

    let processName: string | undefined;
    let pid: number | undefined = basePid;
    for (const entry of block) {
      const match = /Process:\s*([^\s,]+)(?:,\s*PID:\s*(\d+))?/.exec(entry.message);
      if (match && match[1]) {
        processName = match[1].trim();
        if (match[2] && pid === undefined) pid = Number.parseInt(match[2], 10);
        break;
      }
    }
    if (pid === undefined) {
      for (const entry of block) {
        const match = /\bPID:\s*(\d+)/.exec(entry.message);
        if (match && match[1]) {
          pid = Number.parseInt(match[1], 10);
          break;
        }
      }
    }

    if (packageName !== undefined) {
      const matches = processName
        ? processMatchesPackage(processName, packageName)
        : block.some((entry) => mentionsPackage?.test(entry.message) === true);
      if (!matches) continue;
    }

    let headlineIdx = -1;
    for (let k = 1; k < block.length; k += 1) {
      const msg = (block[k] as ParsedLine).message.trim();
      if (!msg) continue;
      if (/^Process:/.test(msg) || /^PID:/.test(msg)) continue;
      headlineIdx = k;
      break;
    }
    let exception =
      headlineIdx >= 0 ? (block[headlineIdx] as ParsedLine).message.trim() : "";
    if (!exception) {
      const fatalMatch = /FATAL EXCEPTION[:\s]*(.*)/i.exec(line.message);
      exception =
        fatalMatch && fatalMatch[1] && fatalMatch[1].trim()
          ? fatalMatch[1].trim()
          : "FATAL EXCEPTION";
    }
    const stackStart = headlineIdx >= 0 ? headlineIdx : 0;
    const stackTrace = block
      .slice(stackStart)
      .map((entry) => entry.message.replace(/\s+$/, ""))
      .join("\n")
      .trim();
    const timestamp = line.timestamp || block.find((entry) => entry.timestamp)?.timestamp || "";

    crashes.push({
      report: buildCrashReport({
        timestamp,
        ...(processName ? { processName } : {}),
        ...(pid !== undefined ? { pid } : {}),
        exception,
        stackTrace,
        ...(packageName !== undefined ? { packageName } : {}),
      }),
      lineIndex: startIndex,
    });
  }
  return crashes;
}

function isNativeishMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  return (
    /^\*{3}/.test(trimmed) ||
    /^Build fingerprint:/i.test(trimmed) ||
    /^Revision:/i.test(trimmed) ||
    /^ABI:/i.test(trimmed) ||
    /^pid:\s*\d+,\s*tid:/i.test(trimmed) ||
    /^signal\s+\d+\s*\(/i.test(trimmed) ||
    /^Fatal signal\s+\d+/i.test(trimmed) ||
    /^backtrace:\s*$/i.test(trimmed) ||
    /^#\d+\s+pc\s+[0-9a-fA-F]+/i.test(trimmed) ||
    /^Abort message:/i.test(trimmed) ||
    /^Cause:/i.test(trimmed) ||
    /^Cmdline:/i.test(trimmed) ||
    /^>>>\s*.+\s*<<<$/.test(trimmed) ||
    /^Timestamp:/i.test(trimmed) ||
    /^Tombstone/i.test(trimmed) ||
    /^memory map:/i.test(trimmed) ||
    /^DEBUG\s*:/i.test(trimmed) ||
    /^libc\s*:/i.test(trimmed) ||
    /^[0-9a-fA-F]+-[0-9a-fA-F]+\s+---\s+---/i.test(trimmed)
  );
}

/**
 * Process name of a native crash, most specific source first: tombstone
 * `>>> name <<<`, `Cmdline:`, libc's `pid N (name)`, then the `name:` field and
 * `in tid N (name)`, which name the crashing *thread* (e.g. "RenderThread").
 */
function findNativeProcessName(block: ParsedLine[]): string | undefined {
  const patterns: RegExp[] = [
    />>>\s*([^<]+?)\s*<<</,
    /^Cmdline:\s*(\S+)/i,
    /(?:^|[\s,])pid\s+\d+\s+\(([^)]+)\)/,
    /\bname:\s*([^\s,]+)/,
    /in tid \d+ \(([^)]+)\)/,
  ];
  for (const pattern of patterns) {
    for (const entry of block) {
      const match = pattern.exec(entry.message.trim());
      const name = match?.[1]?.trim();
      if (name) return name;
    }
  }
  return undefined;
}

function extractNativeCrash(lines: ParsedLine[], packageName?: string): LocatedCrash | null {
  const mentionsPackage = packageName !== undefined ? packageMentionRegExp(packageName) : undefined;
  const isMarker = (message: string) => {
    const trimmed = message.trim();
    return (
      /Build fingerprint:/i.test(trimmed) ||
      /^backtrace:\s*$/i.test(trimmed) ||
      /\bpid:\s*\d+,\s*tid:\s*\d+,\s*name:/i.test(trimmed) ||
      /^Fatal signal\s+\d+/i.test(trimmed) ||
      /^signal\s+\d+\s*\(SIG/i.test(trimmed)
    );
  };

  for (let marker = lines.length - 1; marker >= 0; marker -= 1) {
    const markerLine = lines[marker] as ParsedLine;
    if (!isMarker(markerLine.message)) continue;

    const sameTagPid = (line: ParsedLine) =>
      line.parsed && markerLine.parsed && line.pid === markerLine.pid && line.tag === markerLine.tag;
    // Unrelated output from another process that logd interleaved into the dump.
    const isForeign = (line: ParsedLine) =>
      line.parsed &&
      markerLine.parsed &&
      line.pid !== markerLine.pid &&
      !isNativeishMessage(line.message);

    const before: ParsedLine[] = [];
    let foreignRun = 0;
    for (let k = marker - 1; k >= 0 && before.length < 60; k -= 1) {
      const prev = lines[k] as ParsedLine;
      if (isForeign(prev)) {
        foreignRun += 1;
        if (foreignRun > MAX_INTERLEAVED_FOREIGN_LINES) break;
        continue;
      }
      if (!isNativeishMessage(prev.message) && !sameTagPid(prev)) break;
      foreignRun = 0;
      before.push(prev);
    }
    before.reverse();

    const block: ParsedLine[] = [...before, markerLine];
    foreignRun = 0;
    for (let k = marker + 1; k < lines.length && block.length < 200; k += 1) {
      const current = lines[k] as ParsedLine;
      if (isForeign(current)) {
        foreignRun += 1;
        if (foreignRun > MAX_INTERLEAVED_FOREIGN_LINES) break;
        continue;
      }
      if (!isNativeishMessage(current.message) && !sameTagPid(current)) break;
      foreignRun = 0;
      block.push(current);
    }

    const processName = findNativeProcessName(block);
    let pid: number | undefined;
    let exception: string | undefined;
    let backtraceStart = -1;
    const timestamp =
      markerLine.timestamp || block.find((entry) => entry.timestamp)?.timestamp || "";

    for (let k = 0; k < block.length; k += 1) {
      const msg = (block[k] as ParsedLine).message.trim();
      if (pid === undefined) {
        const pidMatch =
          /\bpid:\s*(\d+)/.exec(msg) ??
          /(?:^|[\s,])pid\s+(\d+)\b/.exec(msg);
        if (pidMatch && pidMatch[1]) pid = Number.parseInt(pidMatch[1], 10);
      }
      if (!exception) {
        const sigMatch =
          /\b(signal\s+\d+\s*\([^)]+\)(?:,\s*code\s+-?\d+\s*\([^)]+\))?(?:,\s*fault addr\s+[0-9a-fA-Fx]+)?)/.exec(
            msg,
          );
        if (sigMatch && sigMatch[1]) {
          exception = sigMatch[1].replace(/\s+/g, " ");
        } else {
          const fatalMatch = /^(Fatal signal\s+\d+[^\n]*)/.exec(msg);
          if (fatalMatch && fatalMatch[1]) exception = fatalMatch[1].trim();
        }
      }
      if (backtraceStart < 0 && /^backtrace:\s*$/i.test(msg)) backtraceStart = k;
    }

    if (!exception) {
      for (const entry of block) {
        const abortMatch = /Abort message:\s*'?([^'\n]*)'?/i.exec(entry.message);
        if (abortMatch && abortMatch[1] && abortMatch[1].trim()) {
          exception = `Abort message: ${abortMatch[1].trim()}`;
          break;
        }
      }
    }
    if (!exception) exception = "Native crash";

    if (packageName !== undefined) {
      const matches = processName
        ? processMatchesPackage(processName, packageName)
        : block.some((entry) => mentionsPackage?.test(entry.message) === true);
      if (!matches) continue;
    }

    const stackStart =
      backtraceStart >= 0 && backtraceStart + 1 < block.length ? backtraceStart + 1 : 0;
    const stackTrace = block
      .slice(stackStart)
      .map((entry) => entry.message.replace(/\s+$/, ""))
      .join("\n")
      .trim();

    return {
      report: buildCrashReport({
        timestamp,
        ...(processName ? { processName } : {}),
        ...(pid !== undefined ? { pid } : {}),
        exception,
        stackTrace,
        ...(packageName !== undefined ? { packageName } : {}),
      }),
      lineIndex: marker,
    };
  }
  return null;
}

/**
 * Return the most recent crash in the log: the latest Java (`FATAL EXCEPTION`)
 * crash and the latest native crash are compared by timestamp (falling back
 * to their position in the log), so an older Java crash never hides a newer
 * native one.
 */
export function extractLatestCrash(stdout: string, packageName?: string): CrashReport | null {
  const lines = stdout.split(/\r?\n/).map(parseAnyLine);
  const javaCrashes = extractAndroidRuntimeCrashes(lines, packageName);
  const java = javaCrashes.length > 0 ? javaCrashes[javaCrashes.length - 1] : undefined;
  const native = extractNativeCrash(lines, packageName);
  if (!java) return native?.report ?? null;
  if (!native) return java.report;
  const order = compareLogTimestamps(java.report.timestamp, native.report.timestamp);
  if (order !== 0) return order > 0 ? java.report : native.report;
  return java.lineIndex >= native.lineIndex ? java.report : native.report;
}

function validateLogLevel(level: string | undefined): LogcatEntry["level"] {
  const value = level ?? "V";
  if (value !== "V" && value !== "D" && value !== "I" && value !== "W" && value !== "E" && value !== "F") {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Log level must be one of V, D, I, W, E, F");
  }
  return value;
}

function validateLogBuffer(buffer: string | undefined): "main" | "crash" | "all" {
  const value = buffer ?? "main";
  if (value !== "main" && value !== "crash" && value !== "all") {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Log buffer must be main, crash or all");
  }
  return value;
}

/** Lines fetched when no `tail` is given, so a full ring buffer is never dumped by default. */
const DEFAULT_LOGCAT_TAIL = 2000;

const LOGCAT_SINCE_TIME_RE =
  /^(?:\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$|^\d+(?:\.\d{1,9})?$/;

/**
 * Validate a logcat `-T` start time: `MM-DD hh:mm:ss[.mmm]`,
 * `YYYY-MM-DD hh:mm:ss[.mmm]` or epoch seconds `sssss[.mmm]`. A bare integer
 * would be read by logcat as a line count, so epoch seconds always get a
 * fractional part.
 */
function validateSinceTime(sinceTime: string | undefined): string | undefined {
  if (sinceTime === undefined) return undefined;
  const value = typeof sinceTime === "string" ? sinceTime.trim() : "";
  if (!LOGCAT_SINCE_TIME_RE.test(value)) {
    throw new AndroidPanelError(
      "INVALID_ARGUMENT",
      "sinceTime must be 'MM-DD hh:mm:ss.mmm', 'YYYY-MM-DD hh:mm:ss.mmm' or epoch seconds",
    );
  }
  return /^\d+$/.test(value) ? `${value}.0` : value;
}

export async function fetchLogcat(
  adb: AdbClient,
  serial: string,
  opts: {
    packageName?: string;
    pid?: number;
    level?: "V" | "D" | "I" | "W" | "E" | "F";
    filter?: string;
    tail?: number;
    buffer?: "main" | "crash" | "all";
    /** Only entries at or after this time (logcat `-T`); see {@link validateSinceTime}. */
    sinceTime?: string;
    signal?: AbortSignal;
  } = {},
): Promise<{ entries: LogcatEntry[]; text: string; pid?: number; processRunning?: boolean }> {
  const signal = opts.signal;
  const packageName =
    opts.packageName !== undefined ? validatePackageName(opts.packageName) : undefined;
  const level = validateLogLevel(opts.level);
  const buffer = validateLogBuffer(opts.buffer);
  const sinceTime = validateSinceTime(opts.sinceTime);
  const filter = opts.filter?.trim();

  let pid: number | undefined = opts.pid;
  if (pid !== undefined && (!Number.isInteger(pid) || pid <= 0)) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "PID must be a positive integer");
  }
  let processRunning: boolean | undefined;

  if (packageName !== undefined && pid === undefined) {
    const pidResult = await adb.shell(serial, ["pidof", packageName], {
      timeoutMs: 5_000,
      signal,
    });
    if (pidResult.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Fetch logcat cancelled");
    }
    if (pidResult.ok) {
      const match = /\b(\d+)\b/.exec(pidResult.stdout);
      if (match && match[1]) {
        pid = Number.parseInt(match[1], 10);
        processRunning = true;
      } else {
        processRunning = false;
      }
    } else {
      const combined = `${pidResult.stderr}\n${pidResult.stdout}`;
      if (/device (?:offline|unauthorized|not found)|no devices/i.test(combined)) {
        adb.assertSuccess(pidResult, "Resolve app PID");
      }
      processRunning = false;
    }
  }

  const tail =
    opts.tail !== undefined && Number.isFinite(opts.tail)
      ? Math.max(1, Math.min(5000, Math.floor(opts.tail)))
      : DEFAULT_LOGCAT_TAIL;
  // Client-side filters drop lines, so over-fetch when filtering by PID.
  const fetchTail = pid !== undefined ? Math.min(5000, tail * 5) : tail;

  const args = ["logcat", "-d", "-v", "threadtime"];
  if (buffer === "all") {
    args.push("-b", "all");
  } else {
    args.push("-b", buffer);
  }
  // `-t` and `-T` set the same start point (the last one wins), so with a
  // start time the line limit is applied client-side below.
  if (sinceTime !== undefined) args.push("-T", sinceTime);
  else args.push("-t", String(fetchTail));

  const result = await adb.exec(args, {
    serial,
    timeoutMs: 15_000,
    maxOutputBytes: 4 * 1024 * 1024,
    signal,
  });
  if (result.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Fetch logcat cancelled");
  }
  if (result.timedOut) {
    throw new AndroidPanelError("OPERATION_TIMEOUT", "Fetch logcat timed out");
  }
  if (!result.ok) {
    adb.assertSuccess(result, "Fetch logcat");
  }

  let entries = parseLogcatThreadtime(result.stdout);
  if (pid !== undefined) {
    entries = entries.filter((entry) => entry.pid === pid);
  } else if (packageName !== undefined) {
    const mentionsPackage = packageMentionRegExp(packageName);
    entries = entries.filter(
      (entry) => mentionsPackage.test(entry.tag) || mentionsPackage.test(entry.message),
    );
  }
  if (level !== "V") {
    const minRank = LEVEL_RANK[level];
    entries = entries.filter((entry) => LEVEL_RANK[entry.level] >= minRank);
  }
  if (filter) {
    const needle = filter.toLowerCase();
    entries = entries.filter((entry) =>
      `${entry.tag} ${entry.message}`.toLowerCase().includes(needle),
    );
  }
  if (entries.length > tail) {
    entries = entries.slice(-tail);
  }

  const text = entries.map((entry) => entry.raw).join("\n");
  return {
    entries,
    text,
    ...(pid !== undefined ? { pid } : {}),
    ...(processRunning !== undefined ? { processRunning } : {}),
  };
}

export async function fetchLatestCrash(
  adb: AdbClient,
  serial: string,
  opts: {
    packageName?: string;
    /** Only consider crashes logged at or after this time (logcat `-T`). */
    sinceTime?: string;
    signal?: AbortSignal;
  } = {},
): Promise<CrashReport | null> {
  const signal = opts.signal;
  const packageName =
    opts.packageName !== undefined ? validatePackageName(opts.packageName) : undefined;
  const sinceTime = validateSinceTime(opts.sinceTime);
  const range = (lines: number): string[] =>
    sinceTime !== undefined ? ["-T", sinceTime] : ["-t", String(lines)];

  const crashResult = await adb.exec(
    ["logcat", "-d", "-b", "crash", "-v", "threadtime", ...range(DEFAULT_LOGCAT_TAIL)],
    {
      serial,
      timeoutMs: 10_000,
      maxOutputBytes: 4 * 1024 * 1024,
      signal,
    },
  );
  if (crashResult.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Fetch crash log cancelled");
  }
  if (crashResult.ok) {
    const report = extractLatestCrash(crashResult.stdout, packageName);
    if (report) return report;
  }

  const mainResult = await adb.exec(
    ["logcat", "-d", "-b", "main", "-v", "threadtime", ...range(3000)],
    {
      serial,
      timeoutMs: 15_000,
      maxOutputBytes: 4 * 1024 * 1024,
      signal,
    },
  );
  if (mainResult.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Fetch crash log cancelled");
  }
  if (mainResult.timedOut) {
    throw new AndroidPanelError("OPERATION_TIMEOUT", "Fetch crash log timed out");
  }
  if (!mainResult.ok) {
    if (crashResult.timedOut) {
      throw new AndroidPanelError("OPERATION_TIMEOUT", "Fetch crash log timed out");
    }
    adb.assertSuccess(mainResult, "Fetch crash log");
  }
  return extractLatestCrash(mainResult.stdout, packageName);
}

export async function clearLogcat(
  adb: AdbClient,
  serial: string,
  signal?: AbortSignal,
): Promise<void> {
  const first = await adb.exec(["logcat", "-b", "all", "-c"], {
    serial,
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
    signal,
  });
  if (first.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Clear logcat cancelled");
  }
  if (first.ok) return;
  const second = await adb.exec(["logcat", "-c"], {
    serial,
    timeoutMs: 10_000,
    maxOutputBytes: 64 * 1024,
    signal,
  });
  if (second.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Clear logcat cancelled");
  }
  if (!second.ok) {
    if (second.timedOut) {
      throw new AndroidPanelError("OPERATION_TIMEOUT", "Clear logcat timed out");
    }
    adb.assertSuccess(second, "Clear logcat");
  }
}
