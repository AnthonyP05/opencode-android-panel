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

  execOut(args: string[], opts: AdbOutputOptions): Promise<RunCommandResult> {
    return this.run(args, opts, true);
  }

  shell(serial: string, args: string[], opts?: AdbShellOptions): Promise<RunCommandResult> {
    return this.run(["shell", ...args], { ...opts, serial }, false);
  }

  async shellRaw(
    serial: string,
    quotedCommand: string,
    opts?: AdbShellOptions,
  ): Promise<RunCommandResult> {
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

    const combined = `${result.stderr}\n${result.stdout}`;
    const lower = combined.toLowerCase();
    const detail = combined.trim();
    const message = detail ? `${context}: ${detail}` : `${context}: command failed`;

    let code: "OPERATION_CANCELLED" | "OPERATION_TIMEOUT" | "DEVICE_UNAUTHORIZED" | "DEVICE_OFFLINE" | "DEVICE_NOT_FOUND" | "COMMAND_FAILED";
    if (result.aborted) {
      code = "OPERATION_CANCELLED";
    } else if (result.timedOut) {
      code = "OPERATION_TIMEOUT";
    } else if (/device unauthorized|\bunauthorized\b/.test(lower)) {
      code = "DEVICE_UNAUTHORIZED";
    } else if (/device offline|\boffline\b|error:\s*closed/.test(lower)) {
      code = "DEVICE_OFFLINE";
    } else if (
      /device\s+['"]?[^'"\n]*['"]?\s+not found|device not found|no devices\/emulators found|\bnot found\b/.test(
        lower,
      )
    ) {
      code = "DEVICE_NOT_FOUND";
    } else {
      code = "COMMAND_FAILED";
    }

    throw new AndroidPanelError(code, message, {
      details: { exitCode: result.code, timedOut: result.timedOut, aborted: result.aborted },
    });
  }
}
