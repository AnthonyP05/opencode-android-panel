import { AndroidPanelError } from "../../util/errors";
import { runCommand, type RunCommandResult } from "../process-runner";

/**
 * Quote a single argument for a POSIX shell (e.g. the device shell reached via
 * `adb shell`). Wraps in single quotes and escapes embedded single quotes.
 */
export function quotePosixArg(value: string): string {
  if (value.includes("\0")) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Shell argument must not contain a NUL byte");
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Characters that never trigger splitting, globbing, expansion or redirection in sh/mksh. */
const SHELL_SAFE_WORD_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Quote one argument for the device shell, leaving words made only of inert
 * characters bare (like Python's `shlex.quote`) so logs stay readable. The
 * first word is always quoted when it contains `=`, so it can never be parsed
 * as a variable assignment.
 */
export function quoteShellArg(value: string, isCommandWord = false): string {
  if (typeof value !== "string") {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Shell arguments must be strings");
  }
  if (value.includes("\0")) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Shell argument must not contain a NUL byte");
  }
  if (SHELL_SAFE_WORD_RE.test(value) && !(isCommandWord && value.includes("="))) return value;
  return quotePosixArg(value);
}

/**
 * Build a single device-shell command line from an argv array. `adb shell` and
 * `adb exec-out` join their arguments with spaces and hand the result to
 * `sh -c` on the device, so every argument must be quoted to keep it one word
 * and to stop `$`, `;`, `&`, `|`, globs or spaces from being interpreted.
 */
export function buildShellCommand(args: readonly string[]): string {
  return args.map((arg, index) => quoteShellArg(arg, index === 0)).join(" ");
}

/**
 * Validate an adb device serial before passing it to `-s`.
 */
export function validateSerial(serial: string): string {
  if (typeof serial !== "string" || serial.length === 0) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Device serial must not be empty");
  }
  if (serial.startsWith("-")) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Device serial must not start with '-'");
  }
  if (/\s/.test(serial)) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Device serial must not contain whitespace");
  }
  if (/[\u0000-\u001f\u007f]/.test(serial)) {
    throw new AndroidPanelError(
      "INVALID_ARGUMENT",
      "Device serial must not contain control characters",
    );
  }
  return serial;
}

export interface AdbExecOptions {
  serial?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  stdin?: string | Buffer;
}

export interface AdbOutputOptions {
  serial: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export interface AdbShellOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

/** Lines adb itself prints (as opposed to output relayed from the device). */
const ADB_OWN_LINE_RE = /^(?:error|adb(?:\.exe)?):/i;
const ADB_CONNECTION_PHRASE_RE =
  /device '[^']*' not found|no devices\/emulators found|device offline|error: closed|device unauthorized/i;
const MAX_ERROR_DETAIL_CHARS = 1_000;

type AdbFailureCode =
  | "OPERATION_CANCELLED"
  | "OPERATION_TIMEOUT"
  | "DEVICE_UNAUTHORIZED"
  | "DEVICE_OFFLINE"
  | "DEVICE_NOT_FOUND"
  | "ADB_NOT_FOUND"
  | "COMMAND_FAILED";

/**
 * Classify a failed adb invocation. Connection states are derived only from
 * adb's own stderr lines; device output (stdout, or stderr relayed from a
 * device command such as `cat: x: not found`) can never masquerade as an adb
 * transport error.
 */
function classifyAdbFailure(result: RunCommandResult): AdbFailureCode {
  if (result.aborted) return "OPERATION_CANCELLED";
  if (result.timedOut) return "OPERATION_TIMEOUT";
  if (result.code === null && /\bENOENT\b/.test(result.stderr)) return "ADB_NOT_FOUND";

  const adbLines = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && (ADB_OWN_LINE_RE.test(line) || ADB_CONNECTION_PHRASE_RE.test(line)));
  if (adbLines.length === 0) return "COMMAND_FAILED";
  const text = adbLines.join("\n").toLowerCase();

  if (/device unauthorized|\bunauthorized\b/.test(text)) return "DEVICE_UNAUTHORIZED";
  if (/device offline|error: closed|\boffline\b/.test(text)) return "DEVICE_OFFLINE";
  if (/device '[^']*' not found|device not found|no devices\/emulators found/.test(text)) {
    return "DEVICE_NOT_FOUND";
  }
  return "COMMAND_FAILED";
}

export class AdbClient {
  private readonly adbPath: string;
  private readonly env?: NodeJS.ProcessEnv;

  constructor(adbPath: string, env?: NodeJS.ProcessEnv) {
    this.adbPath = adbPath;
    this.env = env;
  }

  private async run(
    args: string[],
    opts: AdbExecOptions | undefined,
    binary: boolean,
  ): Promise<RunCommandResult> {
    const fullArgs: string[] = [];
    if (opts?.serial !== undefined) {
      fullArgs.push("-s", validateSerial(opts.serial));
    }
    for (const arg of args) {
      if (typeof arg !== "string") {
        throw new AndroidPanelError("INVALID_ARGUMENT", "ADB arguments must be strings");
      }
      if (arg.includes("\0")) {
        throw new AndroidPanelError("INVALID_ARGUMENT", "ADB argument must not contain a NUL byte");
      }
      fullArgs.push(arg);
    }
    return runCommand(this.adbPath, {
      args: fullArgs,
      env: this.env,
      timeoutMs: opts?.timeoutMs,
      maxOutputBytes: opts?.maxOutputBytes,
      signal: opts?.signal,
      stdin: opts?.stdin,
      binary,
    });
  }

  exec(args: string[], opts?: AdbExecOptions): Promise<RunCommandResult> {
    return this.run(args, opts, false);
  }

  /**
   * Run a device command through `adb exec-out` (raw, binary-safe stdout).
   * `args` is the device argv (e.g. `["screencap", "-p"]`); a leading
   * `"exec-out"` is accepted for backwards compatibility. Arguments are quoted
   * for the device shell exactly like {@link AdbClient.shell}.
   */
  async execOut(args: string[], opts: AdbOutputOptions): Promise<RunCommandResult> {
    const deviceArgs = args[0] === "exec-out" ? args.slice(1) : args;
    if (deviceArgs.length === 0) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "exec-out requires a device command");
    }
    return this.run(["exec-out", buildShellCommand(deviceArgs)], opts, true);
  }

  /**
   * Run a device command through `adb shell`. Every argument is quoted for the
   * device's POSIX shell and sent as one command string, so adb's
   * space-joining can never split an argument or expand metacharacters (for
   * example `$Inner` in an activity name).
   */
  async shell(serial: string, args: string[], opts?: AdbShellOptions): Promise<RunCommandResult> {
    if (!Array.isArray(args) || args.length === 0) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "adb shell requires a device command");
    }
    return this.run(["shell", buildShellCommand(args)], { ...opts, serial }, false);
  }

  /** Run a pre-quoted device shell command line verbatim. The caller owns quoting. */
  async shellRaw(
    serial: string,
    quotedCommand: string,
    opts?: AdbShellOptions,
  ): Promise<RunCommandResult> {
    if (typeof quotedCommand !== "string" || quotedCommand.trim().length === 0) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Shell command must not be empty");
    }
    if (quotedCommand.includes("\0")) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Shell command must not contain a NUL byte");
    }
    return this.run(["shell", quotedCommand], { ...opts, serial }, false);
  }

  /**
   * Return stdout when the command succeeded, otherwise throw a mapped
   * AndroidPanelError for common adb failure modes.
   */
  assertSuccess(result: RunCommandResult, context: string): string {
    if (result.ok) return result.stdout;

    const combined = `${result.stderr}\n${result.stdout}`.trim();
    const detail =
      combined.length > MAX_ERROR_DETAIL_CHARS
        ? `${combined.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
        : combined;
    const message = detail ? `${context}: ${detail}` : `${context}: command failed`;
    const code = classifyAdbFailure(result);

    throw new AndroidPanelError(code, message, {
      details: { exitCode: result.code, timedOut: result.timedOut, aborted: result.aborted },
    });
  }
}
