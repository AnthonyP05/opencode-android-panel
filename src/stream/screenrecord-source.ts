import { spawn, type ChildProcess } from "node:child_process";
import type { FrameBackend } from "../types.ts";
import { buildH264ToMjpegArgs, MjpegFrameExtractor, readJpegDimensions } from "./ffmpeg.ts";

export interface FrameSource {
  readonly backend: FrameBackend;
  start(
    emit: (frame: {
      bytes: Buffer;
      mime: "image/jpeg" | "image/png";
      width: number;
      height: number;
    }) => void,
    onError: (err: Error, meta?: { beforeFirstFrame?: boolean; secureBlocked?: boolean }) => void,
  ): Promise<void>;
  stop(): Promise<void>;
}

export interface ScreenrecordSourceOptions {
  adbPath: string;
  serial: string;
  ffmpegPath: string;
  width: number;
  height: number;
  fps?: number;
  quality?: number;
  bitrate?: number;
  timeLimitSec?: number;
  restartDelayMs?: number;
}

export function killProcessTree(child: ChildProcess | null | undefined): void {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const pid = child.pid;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {});
    } catch {
      // Ignore taskkill spawn errors.
    }
    try {
      child.kill();
    } catch {
      // Ignore kill errors.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore kill errors.
    }
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill errors.
        }
      }
    }
  }, 750);
  timer.unref?.();
}

export function waitForExit(child: ChildProcess | null | undefined, timeoutMs = 1000): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.removeListener("exit", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    child.once("exit", finish);
  });
}

const SECURE_PATTERNS: RegExp[] = [
  /FLAG_SECURE/i,
  /secure\s+(?:display|surface|screen|layer|content)/i,
  /(?:display|surface|screen|content)\s+(?:is\s+)?secure/i,
  /isSecure/i,
  /not\s+allowed\s+to\s+capture\s+secure/i,
];

function detectSecureBlocked(stderr: string): boolean {
  return SECURE_PATTERNS.some((re) => re.test(stderr));
}

/**
 * H.264 screenrecord -> ffmpeg MJPEG frame source.
 *
 * - Automatically recycles when `screenrecord` exits cleanly around its time limit
 *   without reporting an error (planned recycle).
 * - One-shot retry without `--size` when the encoder rejects custom dimensions
 *   before producing the first frame.
 * - Detects FLAG_SECURE / secure-display failures from stderr.
 * - Tears down full process trees on stop (`-pid` on Unix, taskkill on Windows).
 */
export class ScreenrecordSource implements FrameSource {
  readonly backend: FrameBackend = "screenrecord";

  private readonly adbPath: string;
  private readonly serial: string;
  private readonly ffmpegPath: string;
  private readonly width: number;
  private readonly height: number;
  private readonly fps: number;
  private readonly quality: number;
  private readonly bitrate: number;
  private readonly timeLimitSec: number;
  private readonly restartDelayMs: number;

  private stopped = true;
  private emitFn: ((frame: { bytes: Buffer; mime: "image/jpeg" | "image/png"; width: number; height: number }) => void) | null =
    null;
  private onErrorFn:
    | ((err: Error, meta?: { beforeFirstFrame?: boolean; secureBlocked?: boolean }) => void)
    | null = null;

  private generation = 0;
  private restartSeq = 0;
  private restartTimer: NodeJS.Timeout | null = null;

  private adb: ChildProcess | null = null;
  private ffmpeg: ChildProcess | null = null;
  private adbExited = true;
  private extractor: MjpegFrameExtractor = new MjpegFrameExtractor();

  private useSize = true;
  private retriedWithoutSize = false;
  private receivedFirstFrame = false;
  private errorReported = false;
  private attemptStartedAt = 0;
  private stderrTail = "";
  private rapidCleanRestarts = 0;
  private consecutiveErrors = 0;

  constructor(opts: ScreenrecordSourceOptions) {
    this.adbPath = opts.adbPath;
    this.serial = opts.serial;
    this.ffmpegPath = opts.ffmpegPath;
    this.width = Math.max(2, Math.round(opts.width / 2) * 2);
    this.height = Math.max(2, Math.round(opts.height / 2) * 2);
    this.fps = typeof opts.fps === "number" && opts.fps > 0 ? opts.fps : 20;
    this.quality = typeof opts.quality === "number" && opts.quality > 0 ? opts.quality : 5;
    this.bitrate = typeof opts.bitrate === "number" && opts.bitrate > 0 ? opts.bitrate : 4_000_000;
    this.timeLimitSec = typeof opts.timeLimitSec === "number" && opts.timeLimitSec > 0 ? opts.timeLimitSec : 170;
    this.restartDelayMs =
      typeof opts.restartDelayMs === "number" && opts.restartDelayMs >= 0 ? opts.restartDelayMs : 100;
  }

  async start(
    emit: (frame: { bytes: Buffer; mime: "image/jpeg" | "image/png"; width: number; height: number }) => void,
    onError: (err: Error, meta?: { beforeFirstFrame?: boolean; secureBlocked?: boolean }) => void,
  ): Promise<void> {
    if (!this.stopped) {
      await this.stop();
    }
    this.emitFn = emit;
    this.onErrorFn = onError;
    this.stopped = false;
    this.useSize = true;
    this.retriedWithoutSize = false;
    this.rapidCleanRestarts = 0;
    this.consecutiveErrors = 0;
    this.restartSeq++;
    this.launchPipeline();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.restartSeq++;
    this.generation++;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    await this.cleanupCurrent();
    this.emitFn = null;
    this.onErrorFn = null;
  }

  private plannedRecycleThresholdMs(): number {
    const total = this.timeLimitSec * 1000;
    return Math.max(0, total - Math.min(15_000, total * 0.1));
  }

  private launchPipeline(): void {
    if (this.stopped) return;
    const gen = ++this.generation;
    this.stderrTail = "";
    this.receivedFirstFrame = false;
    this.errorReported = false;
    this.attemptStartedAt = Date.now();
    this.adbExited = false;
    this.extractor = new MjpegFrameExtractor();

    const detached = process.platform !== "win32";
    const ffmpegArgs = buildH264ToMjpegArgs({ fps: this.fps, width: this.width, quality: this.quality });
    let ff: ChildProcess;
    try {
      ff = spawn(this.ffmpegPath, ffmpegArgs, {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        detached,
      });
    } catch (err) {
      this.reportError(gen, err instanceof Error ? err : new Error(String(err)), { beforeFirstFrame: true });
      this.scheduleRestart(500);
      return;
    }
    this.ffmpeg = ff;

    const adbArgs = ["-s", this.serial, "exec-out", "screenrecord", "--output-format=h264"];
    if (this.useSize) adbArgs.push("--size", `${this.width}x${this.height}`);
    adbArgs.push("--bit-rate", String(this.bitrate), "--time-limit", String(this.timeLimitSec), "-");

    let adb: ChildProcess;
    try {
      adb = spawn(this.adbPath, adbArgs, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached,
      });
    } catch (err) {
      this.reportError(gen, err instanceof Error ? err : new Error(String(err)), { beforeFirstFrame: true });
      killProcessTree(ff);
      this.scheduleRestart(500);
      return;
    }
    this.adb = adb;

    const appendStderr = (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-16_384);
    };

    ff.on("error", (err) => {
      if (gen !== this.generation || this.stopped) return;
      this.reportError(gen, new Error(`ffmpeg failed: ${err.message}`), { beforeFirstFrame: !this.receivedFirstFrame });
      this.adbExited = true;
      this.scheduleRestart(500);
    });
    ff.stdin?.on("error", () => {});
    ff.stderr?.on("data", appendStderr);

    adb.on("error", (err) => {
      if (gen !== this.generation || this.stopped) return;
      this.reportError(gen, new Error(`adb failed: ${err.message}`), { beforeFirstFrame: !this.receivedFirstFrame });
      this.adbExited = true;
      this.scheduleRestart(500);
    });
    adb.stderr?.on("data", appendStderr);
    adb.stdout?.on("error", () => {});

    if (adb.stdout && ff.stdin) {
      adb.stdout.pipe(ff.stdin);
    }

    ff.stdout?.on("data", (chunk: Buffer) => {
      if (gen !== this.generation || this.stopped) return;
      const frames = this.extractor.push(chunk);
      for (const bytes of frames) {
        if (gen !== this.generation || this.stopped) return;
        const dims = readJpegDimensions(bytes) ?? { width: this.width, height: this.height };
        this.receivedFirstFrame = true;
        this.consecutiveErrors = 0;
        try {
          this.emitFn?.({ bytes, mime: "image/jpeg", width: dims.width, height: dims.height });
        } catch {
          // Consumer errors must not kill the capture pipeline.
        }
      }
    });

    adb.on("exit", (code, signal) => {
      if (gen !== this.generation || this.stopped) return;
      this.handleAdbExit(gen, code, signal);
    });

    ff.on("exit", (code, signal) => {
      if (gen !== this.generation || this.stopped) return;
      if (this.adbExited) return;
      this.adbExited = true;
      const tail = this.stderrTail.trim();
      this.reportError(
        gen,
        new Error(
          `ffmpeg exited unexpectedly (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""})${tail ? `: ${summarize(tail)}` : ""}`,
        ),
        { beforeFirstFrame: !this.receivedFirstFrame },
      );
      this.scheduleRestart(750);
    });
  }

  private handleAdbExit(gen: number, code: number | null, signal: NodeJS.Signals | null): void {
    if (gen !== this.generation || this.stopped) return;
    this.adbExited = true;
    const elapsed = Date.now() - this.attemptStartedAt;
    const stderr = this.stderrTail.trim();
    const secure = detectSecureBlocked(stderr);
    const beforeFirstFrame = !this.receivedFirstFrame;

    if (secure) {
      this.reportError(gen, new Error("Screen is secure or off (FLAG_SECURE); screenrecord is blocked"), {
        beforeFirstFrame,
        secureBlocked: true,
      });
      this.scheduleRestart(0, { noLaunch: true });
      return;
    }

    if (code === 0 && !signal) {
      const threshold = this.plannedRecycleThresholdMs();
      if (elapsed >= threshold || this.receivedFirstFrame) {
        // Planned recycle (screenrecord time limit reached) or clean rotation exit: restart silently.
        if (elapsed < 1500) this.rapidCleanRestarts++;
        else this.rapidCleanRestarts = 0;
        if (this.rapidCleanRestarts > 4) {
          this.reportError(gen, new Error("screenrecord repeatedly exited immediately"), { beforeFirstFrame });
          this.rapidCleanRestarts = 0;
          this.scheduleRestart(1000);
          return;
        }
        this.scheduleRestart(elapsed < 1500 ? Math.max(this.restartDelayMs, 200) : this.restartDelayMs);
        return;
      }
    }

    // Failure path: before first frame with --size -> one-shot retry without --size.
    if (beforeFirstFrame && this.useSize && !this.retriedWithoutSize) {
      this.retriedWithoutSize = true;
      this.useSize = false;
      this.scheduleRestart(100);
      return;
    }

    this.consecutiveErrors++;
    const tail = stderr ? `: ${summarize(stderr)}` : "";
    const reason =
      code !== null
        ? `screenrecord exited with code ${code}${signal ? ` (signal ${signal})` : ""}`
        : `screenrecord terminated${signal ? ` by signal ${signal}` : ""}`;
    this.reportError(gen, new Error(`${reason}${tail}`), { beforeFirstFrame });
    const backoff = Math.min(5000, 500 * Math.pow(2, Math.min(this.consecutiveErrors - 1, 4)));
    this.scheduleRestart(backoff);
  }

  private reportError(
    gen: number,
    err: Error,
    meta?: { beforeFirstFrame?: boolean; secureBlocked?: boolean },
  ): void {
    if (gen !== this.generation || this.stopped || this.errorReported) return;
    this.errorReported = true;
    try {
      this.onErrorFn?.(err, meta);
    } catch {
      // Ignore listener errors.
    }
  }

  private scheduleRestart(delayMs: number, opts?: { noLaunch?: boolean }): void {
    if (this.stopped) return;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const token = ++this.restartSeq;
    this.generation++; // Invalidate callbacks from the current pipeline immediately.
    void this.cleanupCurrent();
    if (opts?.noLaunch) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopped || token !== this.restartSeq) return;
      this.launchPipeline();
    }, Math.max(0, delayMs));
    this.restartTimer.unref?.();
  }

  private async cleanupCurrent(): Promise<void> {
    const adb = this.adb;
    const ff = this.ffmpeg;
    this.adb = null;
    this.ffmpeg = null;
    this.adbExited = true;
    if (ff) {
      try {
        ff.stdin?.end();
      } catch {
        // Ignore stream end errors.
      }
      killProcessTree(ff);
    }
    if (adb) killProcessTree(adb);
    await Promise.all([waitForExit(adb, 750), waitForExit(ff, 750)]);
  }
}

function summarize(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > 240 ? `${single.slice(0, 240)}...` : single;
}
