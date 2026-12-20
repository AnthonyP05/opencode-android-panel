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

function processMatchesPackage(processName: string | undefined, packageName: string): boolean {
  if (!processName) return false;
  return (
    processName === packageName ||
    processName.startsWith(`${packageName}:`) ||
    processName.startsWith(`${packageName}.`)
  );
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

function extractAndroidRuntimeCrashes(lines: ParsedLine[], packageName?: string): CrashReport[] {
  const crashes: CrashReport[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as ParsedLine;
    if (!/FATAL EXCEPTION/i.test(line.message)) continue;
    if (line.parsed && line.tag && !/AndroidRuntime/i.test(line.tag)) continue;

    const block: ParsedLine[] = [line];
    const basePid = line.pid;
    const baseTag = line.tag;

    for (let j = i + 1; j < lines.length && block.length < 200; j += 1) {
      const next = lines[j] as ParsedLine;
      if (/FATAL EXCEPTION/i.test(next.message)) break;
      if (basePid !== undefined) {
        if (next.pid !== basePid) break;
        if (baseTag && next.tag && next.tag !== baseTag && !/AndroidRuntime/i.test(next.tag)) {
          break;
        }
        block.push(next);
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
      }
    }
    i += block.length - 1;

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
        : block.some((entry) => entry.message.includes(packageName));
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

    crashes.push(
      buildCrashReport({
        timestamp,
        ...(processName ? { processName } : {}),
        ...(pid !== undefined ? { pid } : {}),
        exception,
        stackTrace,
        ...(packageName !== undefined ? { packageName } : {}),
      }),
    );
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

function extractNativeCrash(lines: ParsedLine[], packageName?: string): CrashReport | null {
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

    let start = marker;
    while (start > 0 && marker - start < 60) {
      const prev = lines[start - 1] as ParsedLine;
      const sameTagPid =
        prev.parsed &&
        markerLine.parsed &&
        prev.pid === markerLine.pid &&
        prev.tag === markerLine.tag;
      if (!isNativeishMessage(prev.message) && !sameTagPid) break;
      start -= 1;
    }

    const block: ParsedLine[] = [];
    for (let k = start; k < lines.length && block.length < 200; k += 1) {
      const current = lines[k] as ParsedLine;
      if (k > marker && !isNativeishMessage(current.message)) {
        const sameTagPid =
          current.parsed &&
          markerLine.parsed &&
          current.pid === markerLine.pid &&
          current.tag === markerLine.tag;
        if (!sameTagPid) break;
      }
      block.push(current);
    }

    let processName: string | undefined;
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
      if (!processName) {
        const nameMatch = /\bname:\s*([^\s,]+)/.exec(msg);
        if (nameMatch && nameMatch[1]) {
          processName = nameMatch[1].trim();
        } else {
          const arrowMatch = />>>\s*([^<]+?)\s*<<</.exec(msg);
          if (arrowMatch && arrowMatch[1]) {
            processName = arrowMatch[1].trim();
          } else {
            const tidMatch = /in tid \d+ \(([^)]+)\)/.exec(msg);
            if (tidMatch && tidMatch[1]) {
              processName = tidMatch[1].trim();
            } else {
              const cmdMatch = /^Cmdline:\s*(\S+)/i.exec(msg);
              if (cmdMatch && cmdMatch[1]) processName = cmdMatch[1];
            }
          }
        }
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
        : block.some((entry) => entry.message.includes(packageName));
      if (!matches) continue;
    }

    const stackStart =
      backtraceStart >= 0 && backtraceStart + 1 < block.length ? backtraceStart + 1 : 0;
    const stackTrace = block
      .slice(stackStart)
      .map((entry) => entry.message.replace(/\s+$/, ""))
      .join("\n")
      .trim();

    return buildCrashReport({
      timestamp,
      ...(processName ? { processName } : {}),
      ...(pid !== undefined ? { pid } : {}),
      exception,
      stackTrace,
      ...(packageName !== undefined ? { packageName } : {}),
    });
  }
  return null;
}

export function extractLatestCrash(stdout: string, packageName?: string): CrashReport | null {
  const lines = stdout.split(/\r?\n/).map(parseAnyLine);
  const crashes = extractAndroidRuntimeCrashes(lines, packageName);
  if (crashes.length > 0) return crashes[crashes.length - 1] as CrashReport;
  return extractNativeCrash(lines, packageName);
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
    signal?: AbortSignal;
  } = {},
): Promise<{ entries: LogcatEntry[]; text: string; pid?: number; processRunning?: boolean }> {
  const signal = opts.signal;
  const packageName =
    opts.packageName !== undefined ? validatePackageName(opts.packageName) : undefined;
  const level = validateLogLevel(opts.level);
  const buffer = validateLogBuffer(opts.buffer);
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
      : undefined;
  const fetchTail =
    tail !== undefined ? (pid !== undefined ? Math.min(5000, tail * 5) : tail) : undefined;

  const args = ["logcat", "-d", "-v", "threadtime"];
  if (buffer === "all") {
    args.push("-b", "all");
  } else {
    args.push("-b", buffer);
  }
  if (fetchTail !== undefined) args.push("-t", String(fetchTail));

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
    entries = entries.filter(
      (entry) =>
        entry.tag.includes(packageName) ||
        entry.message.includes(packageName) ||
        entry.raw.includes(packageName),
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
  if (tail !== undefined && entries.length > tail) {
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
  opts: { packageName?: string; signal?: AbortSignal } = {},
): Promise<CrashReport | null> {
  const signal = opts.signal;
  const packageName =
    opts.packageName !== undefined ? validatePackageName(opts.packageName) : undefined;

  const crashResult = await adb.exec(["logcat", "-d", "-b", "crash", "-v", "threadtime"], {
    serial,
    timeoutMs: 10_000,
    maxOutputBytes: 4 * 1024 * 1024,
    signal,
  });
  if (crashResult.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Fetch crash log cancelled");
  }
  if (crashResult.ok) {
    const report = extractLatestCrash(crashResult.stdout, packageName);
    if (report) return report;
  }

  const mainResult = await adb.exec(
    ["logcat", "-d", "-b", "main", "-v", "threadtime", "-t", "3000"],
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
