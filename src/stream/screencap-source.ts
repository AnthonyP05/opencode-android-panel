import { spawn, type ChildProcess } from "node:child_process";
import type { FrameBackend } from "../types.ts";
import { buildRawRgbaToMjpegArgs, MjpegFrameExtractor, readJpegDimensions } from "./ffmpeg.ts";
import { killProcessTree, waitForExit, type FrameSource } from "./screenrecord-source.ts";

const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const DEFAULT_FRAME_TIMEOUT_MS = 10_000;

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => finish();
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function runExecOut(
  adbPath: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: Buffer; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(adbPath, args, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      killProcessTree(child);
      reject(err);
    };
    const onAbort = () => fail(new Error("aborted"));

    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => fail(new Error("adb screencap timed out")), timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_CAPTURE_BYTES) {
        fail(new Error("screencap output exceeded size limit"));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-8192);
    });
    child.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ stdout: Buffer.concat(chunks), stderr, code });
    });
  });
}

/**
 * Parses the raw `screencap` output: 12-byte (width, height, format) or 16-byte
 * (width, height, format, colorspace) little-endian header followed by RGBA_8888 pixels.
 */
export function parseRawScreencap(buf: Buffer): { width: number; height: number; rgba: Buffer } | null {
  if (!buf || buf.length < 12) return null;
  const width = buf.readUInt32LE(0);
  const height = buf.readUInt32LE(4);
  const format = buf.readUInt32LE(8);
  if (width <= 0 || height <= 0 || width > 20000 || height > 20000) return null;
  if (format !== 1) return null; // RGBA_8888
  const pixelBytes = width * height * 4;
  if (!Number.isSafeInteger(pixelBytes) || pixelBytes <= 0) return null;
  if (buf.length < pixelBytes + 12) return null;
  const diff = buf.length - pixelBytes;
  let headerSize: number;
  if (diff === 16) headerSize = 16;
  else if (diff === 12) headerSize = 12;
  else headerSize = buf.length >= pixelBytes + 16 ? 16 : 12;
  return { width, height, rgba: buf.subarray(headerSize, headerSize + pixelBytes) };
}

export interface ScreencapFfmpegSourceOptions {
  adbPath: string;
  serial: string;
  ffmpegPath: string;
  outWidth: number;
  quality?: number;
  activeIntervalMs?: number;
  idleIntervalMs?: number;
  isActive?: () => boolean;
  frameTimeoutMs?: number;
}

/**
 * Polls raw `adb exec-out screencap`, pipes RGBA_8888 frames into a persistent
 * ffmpeg rawvideo->MJPEG encoder (restarting ffmpeg when dimensions change), and
 * adapts polling between active/idle intervals.
 */
export class ScreencapFfmpegSource implements FrameSource {
  readonly backend: FrameBackend = "screencap-ffmpeg";

  private readonly adbPath: string;
  private readonly serial: string;
  private readonly ffmpegPath: string;
  private readonly outWidth: number;
  private readonly quality: number;
  private readonly activeIntervalMs: number;
  private readonly idleIntervalMs: number;
  private readonly isActiveFn: (() => boolean) | undefined;
  private readonly frameTimeoutMs: number;

  private running = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private emitFn: ((frame: { bytes: Buffer; mime: "image/jpeg" | "image/png"; width: number; height: number }) => void) | null =
    null;
  private onErrorFn:
    | ((err: Error, meta?: { beforeFirstFrame?: boolean; secureBlocked?: boolean }) => void)
    | null = null;

  private ffmpeg: ChildProcess | null = null;
  private ffmpegW = 0;
  private ffmpegH = 0;
  private extractor: MjpegFrameExtractor = new MjpegFrameExtractor();
  private emittedAny = false;

  constructor(opts: ScreencapFfmpegSourceOptions) {
    this.adbPath = opts.adbPath;
    this.serial = opts.serial;
    this.ffmpegPath = opts.ffmpegPath;
    this.outWidth = Math.max(2, Math.round(opts.outWidth / 2) * 2);
    this.quality = typeof opts.quality === "number" && opts.quality > 0 ? opts.quality : 5;
    this.activeIntervalMs =
      typeof opts.activeIntervalMs === "number" && opts.activeIntervalMs > 0 ? opts.activeIntervalMs : 150;
    this.idleIntervalMs =
      typeof opts.idleIntervalMs === "number" && opts.idleIntervalMs > 0 ? opts.idleIntervalMs : 900;
    this.isActiveFn = opts.isActive;
    this.frameTimeoutMs =
      typeof opts.frameTimeoutMs === "number" && opts.frameTimeoutMs > 0 ? opts.frameTimeoutMs : DEFAULT_FRAME_TIMEOUT_MS;
  }

  async start(
    emit: (frame: { bytes: Buffer; mime: "image/jpeg" | "image/png"; width: number; height: number }) => void,
    onError: (err: Error, meta?: { beforeFirstFrame?: boolean; secureBlocked?: boolean }) => void,
  ): Promise<void> {
    if (this.running) await this.stop();
    this.emitFn = emit;
    this.onErrorFn = onError;
    this.running = true;
    this.emittedAny = false;
    this.abortController = new AbortController();
    this.loopPromise = this.runLoop();
  }

  async stop(): Promise<void> {
    this.running = false;
    try {
      this.abortController?.abort();
    } catch {
      // Ignore abort errors.
    }
    this.abortController = null;
    const loop = this.loopPromise;
    this.loopPromise = null;
    if (loop) {
      try {
        await loop;
      } catch {
        // Loop errors are handled internally.
      }
    }
    await this.stopFfmpeg();
    this.emitFn = null;
    this.onErrorFn = null;
  }

  private async runLoop(): Promise<void> {
    let consecutiveErrors = 0;
    while (this.running && this.abortController && !this.abortController.signal.aborted) {
      const signal = this.abortController.signal;
      const started = Date.now();
      let succeeded = false;
      try {
        const result = await runExecOut(
          this.adbPath,
          ["-s", this.serial, "exec-out", "screencap"],
          this.frameTimeoutMs,
          signal,
        );
        if (!this.running || signal.aborted) break;
        if (result.code !== 0) {
          throw new Error(result.stderr.trim() || `adb screencap exited with code ${result.code}`);
        }
        const parsed = parseRawScreencap(result.stdout);
        if (!parsed) throw new Error("Invalid raw screencap output");
        await this.ensureFfmpeg(parsed.width, parsed.height);
        if (!this.running || signal.aborted) break;
        await this.writeFrame(parsed.rgba, signal);
        succeeded = true;
        consecutiveErrors = 0;
      } catch (err) {
        if (!this.running || signal.aborted) break;
        consecutiveErrors++;
        const error = err instanceof Error ? err : new Error(String(err));
        try {
          this.onErrorFn?.(error, { beforeFirstFrame: !this.emittedAny });
        } catch {
          // Ignore listener errors.
        }
      }
      if (!this.running || signal.aborted) break;
      if (!succeeded) {
        const backoff = Math.min(5000, 250 * Math.pow(2, Math.min(consecutiveErrors - 1, 5)));
        await delay(backoff, signal);
        continue;
      }
      const active = this.isActiveFn ? this.isActiveFn() : true;
      const interval = active ? this.activeIntervalMs : this.idleIntervalMs;
      const elapsed = Date.now() - started;
      await delay(Math.max(0, interval - elapsed), signal);
    }
  }

  private async ensureFfmpeg(inWidth: number, inHeight: number): Promise<void> {
    if (this.ffmpeg && this.ffmpeg.exitCode === null && this.ffmpegW === inWidth && this.ffmpegH === inHeight) {
      return;
    }
    await this.stopFfmpeg();
    const args = buildRawRgbaToMjpegArgs({
      inWidth,
      inHeight,
      outWidth: this.outWidth,
      quality: this.quality,
    });
    const ff = spawn(this.ffmpegPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.ffmpeg = ff;
    this.ffmpegW = inWidth;
    this.ffmpegH = inHeight;
    this.extractor = new MjpegFrameExtractor();
    const extractor = this.extractor;

    ff.stdin?.on("error", () => {});
    ff.stderr?.on("data", () => {});
    ff.stdout?.on("data", (chunk: Buffer) => {
      if (!this.running || this.ffmpeg !== ff) return;
      const frames = extractor.push(chunk);
      for (const bytes of frames) {
        if (!this.running || this.ffmpeg !== ff) return;
        const dims = readJpegDimensions(bytes) ?? {
          width: this.outWidth,
          height: Math.max(2, Math.round((this.outWidth * inHeight) / inWidth / 2) * 2),
        };
        this.emittedAny = true;
        try {
          this.emitFn?.({ bytes, mime: "image/jpeg", width: dims.width, height: dims.height });
        } catch {
          // Ignore consumer errors.
        }
      }
    });
    ff.on("error", (err) => {
      if (!this.running || this.ffmpeg !== ff) return;
      try {
        this.onErrorFn?.(new Error(`ffmpeg failed: ${err.message}`), { beforeFirstFrame: !this.emittedAny });
      } catch {
        // Ignore listener errors.
      }
    });
    ff.on("exit", () => {
      if (this.ffmpeg === ff) {
        this.ffmpeg = null;
        this.ffmpegW = 0;
        this.ffmpegH = 0;
      }
    });
  }

  private writeFrame(rgba: Buffer, signal: AbortSignal): Promise<void> {
    const ff = this.ffmpeg;
    const stdin = ff?.stdin;
    if (!ff || !stdin || ff.exitCode !== null || stdin.destroyed) {
      return Promise.reject(new Error("ffmpeg encoder is not running"));
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        stdin.removeListener("error", onError);
        if (err) reject(err);
        else resolve();
      };
      const onError = (err: Error) => finish(err);
      const onAbort = () => finish(new Error("aborted"));
      const timer = setTimeout(() => finish(new Error("ffmpeg write timed out")), 5000);
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
      stdin.once("error", onError);
      try {
        stdin.write(rgba, (err) => {
          if (err) finish(err);
          else finish();
        });
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async stopFfmpeg(): Promise<void> {
    const ff = this.ffmpeg;
    this.ffmpeg = null;
    this.ffmpegW = 0;
    this.ffmpegH = 0;
    if (!ff) return;
    try {
      ff.stdin?.end();
    } catch {
      // Ignore stream end errors.
    }
    killProcessTree(ff);
    await waitForExit(ff, 750);
  }
}

export interface ScreencapPngSourceOptions {
  adbPath: string;
  serial: string;
  activeIntervalMs?: number;
  idleIntervalMs?: number;
  isActive?: () => boolean;
  frameTimeoutMs?: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Locates the PNG signature and reads IHDR width/height. Returns a view starting
 * at the signature so leading junk (e.g. Windows line-ending conversion) is skipped.
 */
export function parsePngScreencap(buf: Buffer): { bytes: Buffer; width: number; height: number } | null {
  if (!buf || buf.length < 24) return null;
  const offset = buf.indexOf(PNG_SIGNATURE);
  if (offset === -1) return null;
  const png = offset === 0 ? buf : buf.subarray(offset);
  if (png.length < 24) return null;
  // IHDR chunk must be the first chunk: length(4) + "IHDR"(4) + width(4) + height(4)
  if (png.readUInt32BE(8) !== 13) return null;
  if (png[12] !== 0x49 || png[13] !== 0x48 || png[14] !== 0x44 || png[15] !== 0x52) return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > 20000 || height > 20000) return null;
  return { bytes: png, width, height };
}

/**
 * Zero-extra-dependency fallback: polls `adb exec-out screencap -p` (PNG), adapts
 * polling between active/idle intervals, and backs off exponentially (250ms -> 5000ms)
 * on consecutive errors.
 */
export class ScreencapPngSource implements FrameSource {
  readonly backend: FrameBackend = "screencap-png";

  private readonly adbPath: string;
  private readonly serial: string;
  private readonly activeIntervalMs: number;
  private readonly idleIntervalMs: number;
  private readonly isActiveFn: (() => boolean) | undefined;
  private readonly frameTimeoutMs: number;

  private running = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private emitFn: ((frame: { bytes: Buffer; mime: "image/jpeg" | "image/png"; width: number; height: number }) => void) | null =
    null;
  private onErrorFn:
    | ((err: Error, meta?: { beforeFirstFrame?: boolean; secureBlocked?: boolean }) => void)
    | null = null;
  private emittedAny = false;

  constructor(opts: ScreencapPngSourceOptions) {
    this.adbPath = opts.adbPath;
    this.serial = opts.serial;
    this.activeIntervalMs =
      typeof opts.activeIntervalMs === "number" && opts.activeIntervalMs > 0 ? opts.activeIntervalMs : 250;
    this.idleIntervalMs =
      typeof opts.idleIntervalMs === "number" && opts.idleIntervalMs > 0 ? opts.idleIntervalMs : 1000;
    this.isActiveFn = opts.isActive;
    this.frameTimeoutMs =
      typeof opts.frameTimeoutMs === "number" && opts.frameTimeoutMs > 0 ? opts.frameTimeoutMs : DEFAULT_FRAME_TIMEOUT_MS;
  }

  async start(
    emit: (frame: { bytes: Buffer; mime: "image/jpeg" | "image/png"; width: number; height: number }) => void,
    onError: (err: Error, meta?: { beforeFirstFrame?: boolean; secureBlocked?: boolean }) => void,
  ): Promise<void> {
    if (this.running) await this.stop();
    this.emitFn = emit;
    this.onErrorFn = onError;
    this.running = true;
    this.emittedAny = false;
    this.abortController = new AbortController();
    this.loopPromise = this.runLoop();
  }

  async stop(): Promise<void> {
    this.running = false;
    try {
      this.abortController?.abort();
    } catch {
      // Ignore abort errors.
    }
    this.abortController = null;
    const loop = this.loopPromise;
    this.loopPromise = null;
    if (loop) {
      try {
        await loop;
      } catch {
        // Loop errors are handled internally.
      }
    }
    this.emitFn = null;
    this.onErrorFn = null;
  }

  private async runLoop(): Promise<void> {
    let backoffMs = 250;
    while (this.running && this.abortController && !this.abortController.signal.aborted) {
      const signal = this.abortController.signal;
      const started = Date.now();
      try {
        const result = await runExecOut(
          this.adbPath,
          ["-s", this.serial, "exec-out", "screencap", "-p"],
          this.frameTimeoutMs,
          signal,
        );
        if (!this.running || signal.aborted) break;
        if (result.code !== 0) {
          throw new Error(result.stderr.trim() || `adb screencap exited with code ${result.code}`);
        }
        const parsed = parsePngScreencap(result.stdout);
        if (!parsed) throw new Error("Invalid PNG screencap output");
        this.emittedAny = true;
        backoffMs = 250;
        try {
          this.emitFn?.({ bytes: parsed.bytes, mime: "image/png", width: parsed.width, height: parsed.height });
        } catch {
          // Ignore consumer errors.
        }
        const active = this.isActiveFn ? this.isActiveFn() : true;
        const interval = active ? this.activeIntervalMs : this.idleIntervalMs;
        const elapsed = Date.now() - started;
        await delay(Math.max(0, interval - elapsed), signal);
      } catch (err) {
        if (!this.running || signal.aborted) break;
        const error = err instanceof Error ? err : new Error(String(err));
        try {
          this.onErrorFn?.(error, { beforeFirstFrame: !this.emittedAny });
        } catch {
          // Ignore listener errors.
        }
        await delay(backoffMs, signal);
        backoffMs = Math.min(5000, backoffMs * 2);
      }
    }
  }
}
