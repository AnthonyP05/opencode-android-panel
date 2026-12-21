import { spawn, type ChildProcess } from "node:child_process";
import type { FrameBackend } from "../types.ts";
import {
  buildPngToMjpegArgs,
  buildRawRgbaToMjpegArgs,
  MjpegFrameExtractor,
  readJpegDimensions,
  type RawScreencapPixelFormat,
} from "./ffmpeg.ts";
import {
  killProcessTree,
  waitForExit,
  type FrameSource,
  type FrameSourceErrorMeta,
  type SourceFrame,
} from "./screenrecord-source.ts";

const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const DEFAULT_FRAME_TIMEOUT_MS = 10_000;
const TRANSCODE_TIMEOUT_MS = 10_000;
const MAX_RAW_DIMENSION = 20_000;
/** Leading text (e.g. multi-display warnings) is only searched for in this many bytes. */
const RAW_HEADER_SEARCH_BYTES = 1024;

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

/**
 * `screencap` messages meaning the display named with `-d` does not exist (any
 * more): a foldable switched panels or an external display was unplugged.
 */
const SCREENCAP_DISPLAY_LOST_RE =
  /display\s+id\s+'?\d+'?\s+is\s+not\s+valid|invalid\s+(?:physical\s+)?display\s+id|\b(?:UNASSIGNED|INVALID)_LAYER_STACK\b/i;

/**
 * A failed capture. `displayLost` is set when the device said the requested
 * display is gone, so the hub re-resolves the display instead of falling back.
 */
class ScreencapCaptureError extends Error {
  readonly displayLost: boolean;

  constructor(message: string, displayLost: boolean) {
    super(message);
    this.name = "ScreencapCaptureError";
    this.displayLost = displayLost;
  }
}

/**
 * The text `screencap` printed instead of an image (`adb exec-out` merges the
 * device's stderr into stdout), as one short line. Binary output (an image,
 * even a truncated one) contributes nothing.
 */
function screencapOutputText(stdout: Buffer, stderr: string): string {
  const parts: string[] = [];
  if (stderr.trim()) parts.push(stderr);
  const head = stdout.subarray(0, 4096);
  if (head.length > 0 && !head.includes(0x00)) parts.push(head.toString("utf8"));
  const single = parts.join(" ").replace(/\s+/g, " ").trim();
  return single.length > 240 ? `${single.slice(0, 240)}...` : single;
}

function screencapFailure(
  reason: string,
  result: { stdout: Buffer; stderr: string },
  displayId: string | undefined,
): ScreencapCaptureError {
  const text = screencapOutputText(result.stdout, result.stderr);
  const displayLost = displayId !== undefined && SCREENCAP_DISPLAY_LOST_RE.test(text);
  return new ScreencapCaptureError(text ? `${reason}: ${text}` : reason, displayLost);
}

function errorMeta(err: Error, emittedAny: boolean): FrameSourceErrorMeta {
  return {
    beforeFirstFrame: !emittedAny,
    ...(err instanceof ScreencapCaptureError && err.displayLost ? { displayLost: true } : {}),
  };
}

/** Normalizes a SurfaceFlinger physical display ID (decimal, may exceed 2^53). */
export function normalizeDisplayId(id: unknown): string | undefined {
  if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) return String(id);
  if (typeof id !== "string") return undefined;
  const trimmed = id.trim();
  return /^\d{1,24}$/.test(trimmed) ? trimmed : undefined;
}

/** `adb exec-out screencap` arguments, adding `-d <displayId>` when the display is known. */
export function buildScreencapArgs(serial: string, opts: { png?: boolean; displayId?: string } = {}): string[] {
  const args = ["-s", serial, "exec-out", "screencap"];
  if (opts.png) args.push("-p");
  const displayId = normalizeDisplayId(opts.displayId);
  if (displayId) args.push("-d", displayId);
  return args;
}

function runExecOut(
  adbPath: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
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
        ...(env ? { env } : {}),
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

/** Android `PixelFormat` values `screencap` emits that ffmpeg can ingest as rawvideo. */
const RAW_FORMATS: Readonly<Record<number, { pixelFormat: RawScreencapPixelFormat; bytesPerPixel: number }>> =
  Object.freeze({
    1: { pixelFormat: "rgba", bytesPerPixel: 4 }, // RGBA_8888
    2: { pixelFormat: "rgb0", bytesPerPixel: 4 }, // RGBX_8888
    4: { pixelFormat: "rgb565le", bytesPerPixel: 2 }, // RGB_565
    5: { pixelFormat: "bgra", bytesPerPixel: 4 }, // BGRA_8888
  });

export interface ParsedRawScreencap {
  width: number;
  height: number;
  /** Android pixel format (1 RGBA_8888, 2 RGBX_8888, 4 RGB_565, 5 BGRA_8888). */
  format: number;
  /** ffmpeg rawvideo pixel format matching `format`. */
  pixelFormat: RawScreencapPixelFormat;
  bytesPerPixel: number;
  /** Raw pixel bytes in the device's native layout (RGBA only for format 1). */
  rgba: Buffer;
}

function parseRawScreencapAt(buf: Buffer, off: number, exactOnly: boolean): ParsedRawScreencap | null {
  const available = buf.length - off;
  if (available < 12) return null;
  const width = buf.readUInt32LE(off);
  const height = buf.readUInt32LE(off + 4);
  const format = buf.readUInt32LE(off + 8);
  if (width <= 0 || height <= 0 || width > MAX_RAW_DIMENSION || height > MAX_RAW_DIMENSION) return null;
  const spec = RAW_FORMATS[format];
  if (!spec) return null;
  const pixelBytes = width * height * spec.bytesPerPixel;
  if (!Number.isSafeInteger(pixelBytes) || pixelBytes <= 0) return null;
  if (available < pixelBytes + 12) return null;
  const diff = available - pixelBytes;
  let headerSize: number;
  if (diff === 16) headerSize = 16;
  else if (diff === 12) headerSize = 12;
  else if (exactOnly) return null;
  else headerSize = available >= pixelBytes + 16 ? 16 : 12;
  return {
    width,
    height,
    format,
    pixelFormat: spec.pixelFormat,
    bytesPerPixel: spec.bytesPerPixel,
    rgba: buf.subarray(off + headerSize, off + headerSize + pixelBytes),
  };
}

/**
 * Parses the raw `screencap` output: 12-byte (width, height, format) or 16-byte
 * (width, height, format, colorspace) little-endian header followed by pixels.
 *
 * `adb exec-out` merges the device's stderr into stdout, so text such as the
 * multi-display "[Warning] Multiple displays were found..." notice can precede
 * the header: offset 0 is tried first, then every offset just after a `\n` in
 * the first 1024 bytes. Exact-length matches win over padded ones.
 */
export function parseRawScreencap(buf: Buffer): ParsedRawScreencap | null {
  if (!buf || buf.length < 12) return null;
  const offsets = [0];
  const limit = Math.min(buf.length, RAW_HEADER_SEARCH_BYTES);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0x0a) offsets.push(i + 1);
  }
  for (const off of offsets) {
    const parsed = parseRawScreencapAt(buf, off, true);
    if (parsed) return parsed;
  }
  for (const off of offsets) {
    const parsed = parseRawScreencapAt(buf, off, false);
    if (parsed) return parsed;
  }
  return null;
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
  /** Physical display ID passed to `screencap -d` on multi-display devices. */
  displayId?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Polls raw `adb exec-out screencap`, pipes frames into a persistent ffmpeg
 * rawvideo->MJPEG encoder (restarting ffmpeg when dimensions or pixel format
 * change), and adapts polling between active/idle intervals.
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
  private readonly displayId: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;

  private running = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private emitFn: ((frame: SourceFrame) => void) | null = null;
  private onErrorFn: ((err: Error, meta?: FrameSourceErrorMeta) => void) | null = null;

  private ffmpeg: ChildProcess | null = null;
  private ffmpegW = 0;
  private ffmpegH = 0;
  private ffmpegPixelFormat: RawScreencapPixelFormat | "" = "";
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
    this.displayId = normalizeDisplayId(opts.displayId);
    this.env = opts.env;
  }

  async start(emit: (frame: SourceFrame) => void, onError: (err: Error, meta?: FrameSourceErrorMeta) => void): Promise<void> {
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
    const args = buildScreencapArgs(this.serial, this.displayId ? { displayId: this.displayId } : {});
    while (this.running && this.abortController && !this.abortController.signal.aborted) {
      const signal = this.abortController.signal;
      const started = Date.now();
      let succeeded = false;
      try {
        const result = await runExecOut(this.adbPath, args, this.frameTimeoutMs, signal, this.env);
        if (!this.running || signal.aborted) break;
        if (result.code !== 0) {
          throw screencapFailure(`adb screencap exited with code ${result.code}`, result, this.displayId);
        }
        const parsed = parseRawScreencap(result.stdout);
        if (!parsed) throw screencapFailure("Invalid raw screencap output", result, this.displayId);
        await this.ensureFfmpeg(parsed.width, parsed.height, parsed.pixelFormat);
        if (!this.running || signal.aborted) break;
        await this.writeFrame(parsed.rgba, signal);
        succeeded = true;
        consecutiveErrors = 0;
      } catch (err) {
        if (!this.running || signal.aborted) break;
        consecutiveErrors++;
        const error = err instanceof Error ? err : new Error(String(err));
        try {
          this.onErrorFn?.(error, errorMeta(error, this.emittedAny));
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

  private async ensureFfmpeg(inWidth: number, inHeight: number, pixelFormat: RawScreencapPixelFormat): Promise<void> {
    if (
      this.ffmpeg &&
      this.ffmpeg.exitCode === null &&
      this.ffmpegW === inWidth &&
      this.ffmpegH === inHeight &&
      this.ffmpegPixelFormat === pixelFormat
    ) {
      return;
    }
    await this.stopFfmpeg();
    const args = buildRawRgbaToMjpegArgs({
      inWidth,
      inHeight,
      outWidth: this.outWidth,
      quality: this.quality,
      pixelFormat,
    });
    const ff = spawn(this.ffmpegPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      ...(this.env ? { env: this.env } : {}),
    });
    this.ffmpeg = ff;
    this.ffmpegW = inWidth;
    this.ffmpegH = inHeight;
    this.ffmpegPixelFormat = pixelFormat;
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
        this.ffmpegPixelFormat = "";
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
    this.ffmpegPixelFormat = "";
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

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_MAX_CHUNK_LENGTH = 0x7fffffff;

function isPngChunkTypeByte(byte: number | undefined): boolean {
  return byte !== undefined && ((byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a));
}

/**
 * Locates the PNG signature (skipping leading junk such as device warnings),
 * validates IHDR, then walks every chunk up to and including a complete `IEND`
 * chunk (type + CRC). Truncated captures return null; bytes after IEND are
 * dropped so the result is exactly one image.
 */
export function parsePngScreencap(buf: Buffer): { bytes: Buffer; width: number; height: number } | null {
  if (!buf || buf.length < 24) return null;
  const offset = buf.indexOf(PNG_SIGNATURE);
  if (offset === -1) return null;
  const png = offset === 0 ? buf : buf.subarray(offset);
  // signature (8) + IHDR chunk (length 4 + type 4 + data 13 + CRC 4)
  if (png.length < 33) return null;
  // IHDR chunk must be the first chunk: length(4) + "IHDR"(4) + width(4) + height(4)
  if (png.readUInt32BE(8) !== 13) return null;
  if (png[12] !== 0x49 || png[13] !== 0x48 || png[14] !== 0x44 || png[15] !== 0x52) return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > MAX_RAW_DIMENSION || height > MAX_RAW_DIMENSION) return null;

  let pos = 8;
  for (;;) {
    // Each chunk is length (4) + type (4) + data (len) + CRC (4).
    if (pos + 12 > png.length) return null;
    const len = png.readUInt32BE(pos);
    if (len > PNG_MAX_CHUNK_LENGTH) return null;
    for (let i = 4; i < 8; i++) {
      if (!isPngChunkTypeByte(png[pos + i])) return null;
    }
    const next = pos + 12 + len;
    if (next > png.length) return null;
    if (png[pos + 4] === 0x49 && png[pos + 5] === 0x45 && png[pos + 6] === 0x4e && png[pos + 7] === 0x44) {
      return { bytes: next === png.length ? png : png.subarray(0, next), width, height };
    }
    pos = next;
  }
}

export interface PngTranscodeOptions {
  ffmpegPath: string;
  png: Buffer;
  outWidth: number;
  quality: number;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * One-shot PNG -> scaled JPEG transcode: spawns ffmpeg, writes the PNG to
 * stdin, closes stdin and resolves with the first complete JPEG on stdout.
 */
export function transcodePngToJpeg(
  opts: PngTranscodeOptions,
): Promise<{ bytes: Buffer; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const signal = opts.signal;
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const outWidth = Math.max(2, Math.round(opts.outWidth / 2) * 2);
    const args = buildPngToMjpegArgs({ outWidth, quality: opts.quality });
    let ff: ChildProcess;
    try {
      ff = spawn(opts.ffmpegPath, args, {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        ...(opts.env ? { env: opts.env } : {}),
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const extractor = new MjpegFrameExtractor();
    let stderr = "";
    let settled = false;
    const timeoutMs =
      typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : TRANSCODE_TIMEOUT_MS;

    const finish = (err: Error | null, frame?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      killProcessTree(ff);
      if (err || !frame) {
        reject(err ?? new Error("ffmpeg produced no JPEG frame"));
        return;
      }
      const dims = readJpegDimensions(frame) ?? { width: outWidth, height: outWidth };
      resolve({ bytes: frame, width: dims.width, height: dims.height });
    };
    const onAbort = () => finish(new Error("aborted"));
    const timer = setTimeout(() => finish(new Error("ffmpeg PNG transcode timed out")), timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });

    ff.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      const frames = extractor.push(chunk);
      const first = frames[0];
      if (first) finish(null, first);
    });
    ff.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4096);
    });
    ff.stdin?.on("error", () => {});
    ff.on("error", (err) => finish(new Error(`ffmpeg failed: ${err.message}`)));
    ff.on("close", (code) => {
      const tail = stderr.replace(/\s+/g, " ").trim().slice(0, 240);
      finish(new Error(`ffmpeg PNG transcode exited with code ${code ?? "null"}${tail ? `: ${tail}` : ""}`));
    });
    try {
      ff.stdin?.end(opts.png);
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export interface ScreencapPngSourceOptions {
  adbPath: string;
  serial: string;
  activeIntervalMs?: number;
  idleIntervalMs?: number;
  isActive?: () => boolean;
  frameTimeoutMs?: number;
  /** Physical display ID passed to `screencap -d` on multi-display devices. */
  displayId?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * When set, every PNG is transcoded to a scaled JPEG with ffmpeg before it is
   * emitted (the source then reports the `screencap-ffmpeg` backend), so remote
   * viewers never receive multi-megabyte PNGs.
   */
  transcode?: { ffmpegPath: string; outWidth: number; quality: number };
}

/**
 * Polls `adb exec-out screencap -p` (PNG), optionally transcoding each image to
 * a scaled JPEG, adapts polling between active/idle intervals, and backs off
 * exponentially (250ms -> 5000ms) on consecutive errors.
 */
export class ScreencapPngSource implements FrameSource {
  readonly backend: FrameBackend;

  private readonly adbPath: string;
  private readonly serial: string;
  private readonly activeIntervalMs: number;
  private readonly idleIntervalMs: number;
  private readonly isActiveFn: (() => boolean) | undefined;
  private readonly frameTimeoutMs: number;
  private readonly displayId: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly transcode: { ffmpegPath: string; outWidth: number; quality: number } | undefined;

  private running = false;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private emitFn: ((frame: SourceFrame) => void) | null = null;
  private onErrorFn: ((err: Error, meta?: FrameSourceErrorMeta) => void) | null = null;
  private emittedAny = false;
  private lastPng: Buffer | null = null;
  private lastJpeg: SourceFrame | null = null;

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
    this.displayId = normalizeDisplayId(opts.displayId);
    this.env = opts.env;
    this.transcode =
      opts.transcode && typeof opts.transcode.ffmpegPath === "string" && opts.transcode.ffmpegPath.length > 0
        ? opts.transcode
        : undefined;
    this.backend = this.transcode ? "screencap-ffmpeg" : "screencap-png";
  }

  async start(emit: (frame: SourceFrame) => void, onError: (err: Error, meta?: FrameSourceErrorMeta) => void): Promise<void> {
    if (this.running) await this.stop();
    this.emitFn = emit;
    this.onErrorFn = onError;
    this.running = true;
    this.emittedAny = false;
    this.lastPng = null;
    this.lastJpeg = null;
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
    this.lastPng = null;
    this.lastJpeg = null;
  }

  private async toFrame(
    parsed: { bytes: Buffer; width: number; height: number },
    signal: AbortSignal,
  ): Promise<SourceFrame> {
    const transcode = this.transcode;
    if (!transcode) {
      return { bytes: parsed.bytes, mime: "image/png", width: parsed.width, height: parsed.height };
    }
    // Identical PNG (static screen): reuse the previous JPEG instead of re-encoding.
    if (this.lastPng && this.lastJpeg && this.lastPng.equals(parsed.bytes)) return this.lastJpeg;
    const jpeg = await transcodePngToJpeg({
      ffmpegPath: transcode.ffmpegPath,
      png: parsed.bytes,
      outWidth: Math.min(transcode.outWidth, Math.max(2, parsed.width)),
      quality: transcode.quality,
      ...(this.env ? { env: this.env } : {}),
      signal,
    });
    const frame: SourceFrame = { bytes: jpeg.bytes, mime: "image/jpeg", width: jpeg.width, height: jpeg.height };
    this.lastPng = parsed.bytes;
    this.lastJpeg = frame;
    return frame;
  }

  private async runLoop(): Promise<void> {
    let backoffMs = 250;
    const args = buildScreencapArgs(this.serial, {
      png: true,
      ...(this.displayId ? { displayId: this.displayId } : {}),
    });
    while (this.running && this.abortController && !this.abortController.signal.aborted) {
      const signal = this.abortController.signal;
      const started = Date.now();
      try {
        const result = await runExecOut(this.adbPath, args, this.frameTimeoutMs, signal, this.env);
        if (!this.running || signal.aborted) break;
        if (result.code !== 0) {
          throw screencapFailure(`adb screencap exited with code ${result.code}`, result, this.displayId);
        }
        const parsed = parsePngScreencap(result.stdout);
        if (!parsed) throw screencapFailure("Invalid PNG screencap output", result, this.displayId);
        const frame = await this.toFrame(parsed, signal);
        if (!this.running || signal.aborted) break;
        this.emittedAny = true;
        backoffMs = 250;
        try {
          this.emitFn?.(frame);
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
          this.onErrorFn?.(error, errorMeta(error, this.emittedAny));
        } catch {
          // Ignore listener errors.
        }
        await delay(backoffMs, signal);
        backoffMs = Math.min(5000, backoffMs * 2);
      }
    }
  }
}

export interface ScreencapPosterOptions {
  adbPath: string;
  serial: string;
  displayId?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  transcode?: { ffmpegPath: string; outWidth: number; quality: number };
}

/**
 * One-shot `adb exec-out screencap -p` (transcoded to a scaled JPEG when ffmpeg
 * is available) used to seed an immediate initial frame while `screenrecord` is
 * waiting for a static display to repaint.
 */
export async function captureScreencapPosterFrame(opts: ScreencapPosterOptions): Promise<SourceFrame | null> {
  const signal = opts.signal;
  if (signal?.aborted) return null;
  const displayId = normalizeDisplayId(opts.displayId);
  const args = buildScreencapArgs(opts.serial, {
    png: true,
    ...(displayId ? { displayId } : {}),
  });
  const timeoutMs =
    typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_FRAME_TIMEOUT_MS;
  const result = await runExecOut(opts.adbPath, args, timeoutMs, signal, opts.env);
  if (signal?.aborted || result.code !== 0) return null;
  const parsed = parsePngScreencap(result.stdout);
  if (!parsed) return null;
  if (!opts.transcode) {
    return { bytes: parsed.bytes, mime: "image/png", width: parsed.width, height: parsed.height };
  }
  const jpeg = await transcodePngToJpeg({
    ffmpegPath: opts.transcode.ffmpegPath,
    png: parsed.bytes,
    outWidth: Math.min(opts.transcode.outWidth, Math.max(2, parsed.width)),
    quality: opts.transcode.quality,
    ...(opts.env ? { env: opts.env } : {}),
    ...(signal ? { signal } : {}),
  });
  if (signal?.aborted) return null;
  return { bytes: jpeg.bytes, mime: "image/jpeg", width: jpeg.width, height: jpeg.height };
}
