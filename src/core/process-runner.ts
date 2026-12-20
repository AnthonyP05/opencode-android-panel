import { spawn, spawnSync } from "node:child_process";
import { AndroidPanelError } from "../util/errors";

export interface RunCommandOptions {
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  stdin?: string | Buffer;
  binary?: boolean;
}

export interface RunCommandResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  stdoutBuffer: Buffer;
  stderrBuffer: Buffer;
  timedOut: boolean;
  aborted: boolean;
}

const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const BAT_ARG_PATTERN = /^[A-Za-z0-9._:/\\;=+-]+$/;

/**
 * Kill a process and its children. On Unix the child is spawned detached as a
 * process-group leader, so a negative pid targets the whole group. On Windows
 * `taskkill /T /F` walks the tree.
 */
export function killProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // Best effort.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited.
    }
  }
}

export function runCommand(program: string, opts: RunCommandOptions = {}): Promise<RunCommandResult> {
  const args = opts.args ?? [];
  const maxOutputBytes = Math.max(
    0,
    opts.maxOutputBytes !== undefined && Number.isFinite(opts.maxOutputBytes)
      ? Math.floor(opts.maxOutputBytes)
      : DEFAULT_MAX_OUTPUT_BYTES,
  );

  const empty = (partial: Partial<RunCommandResult>): RunCommandResult => ({
    ok: false,
    code: null,
    stdout: "",
    stderr: "",
    stdoutBuffer: Buffer.alloc(0),
    stderrBuffer: Buffer.alloc(0),
    timedOut: false,
    aborted: false,
    ...partial,
  });

  if (opts.signal?.aborted) {
    return Promise.resolve(empty({ aborted: true }));
  }

  return new Promise<RunCommandResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let spawnError: Error | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutSize = 0;
    let stderrSize = 0;

    const collect = (chunk: Buffer, chunks: Buffer[], size: number): number => {
      const remaining = maxOutputBytes - size;
      if (remaining <= 0) return size;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(slice);
      return size + slice.length;
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program, args, {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      resolve(empty({ stderr: message, stderrBuffer: Buffer.from(message, "utf8") }));
      return;
    }

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      if (child.pid !== undefined) killProcessTree(child.pid);
      else {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
      }
    };

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);

      const stdoutBuffer = Buffer.concat(stdoutChunks);
      const stderrBuffer = Buffer.concat(stderrChunks);
      let stderrText = stderrBuffer.toString("utf8");
      if (spawnError && !stderrText) stderrText = spawnError.message;

      const ok = code === 0 && !timedOut && !aborted && spawnError === undefined;
      resolve({
        ok,
        code: spawnError ? null : code,
        stdout: stdoutBuffer.toString("utf8"),
        stderr: stderrText,
        stdoutBuffer,
        stderrBuffer,
        timedOut,
        aborted,
      });
    };

    child.stdout?.on("data", (data: Buffer | string) => {
      const chunk = typeof data === "string" ? Buffer.from(data) : data;
      stdoutSize = collect(chunk, stdoutChunks, stdoutSize);
    });
    child.stderr?.on("data", (data: Buffer | string) => {
      const chunk = typeof data === "string" ? Buffer.from(data) : data;
      stderrSize = collect(chunk, stderrChunks, stderrSize);
    });

    child.on("error", (err: Error) => {
      spawnError = err;
      // `close` may or may not follow; settle defensively on the next tick.
      setImmediate(() => finish(null));
    });

    child.on("close", (code: number | null) => {
      finish(code);
    });

    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        if (child.pid !== undefined) killProcessTree(child.pid);
        else {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
        }
      }, opts.timeoutMs);
    }

    opts.signal?.addEventListener("abort", onAbort, { once: true });

    if (child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when the child exits before consuming stdin.
      });
      if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
      else child.stdin.end();
    }
  });
}

/**
 * Run a Windows `.bat`/`.cmd` tool safely by validating every argument against
 * a strict allowlist and invoking `cmd.exe /d /s /c`. On non-Windows platforms
 * the bat path is executed directly via `runCommand`.
 */
export async function spawnBatWrapper(
  batPath: string,
  args: string[],
  opts: Omit<RunCommandOptions, "args"> = {},
): Promise<RunCommandResult> {
  if (process.platform !== "win32") {
    return runCommand(batPath, { ...opts, args });
  }

  for (const arg of args) {
    if (typeof arg !== "string" || !BAT_ARG_PATTERN.test(arg)) {
      throw new AndroidPanelError(
        "INVALID_ARGUMENT",
        `Unsafe argument for Windows batch wrapper: ${String(arg)}`,
      );
    }
  }
  if (/["%\r\n\0]/.test(batPath)) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Unsafe batch path for Windows wrapper");
  }

  const quotedBat = /\s/.test(batPath) ? `"${batPath}"` : batPath;
  const commandLine = args.length > 0 ? `${quotedBat} ${args.join(" ")}` : quotedBat;
  return runCommand("cmd.exe", {
    ...opts,
    args: ["/d", "/s", "/c", commandLine],
  });
}
