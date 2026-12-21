import { spawn, type ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
import type { FrameBackend } from "../types.ts";
import {
  alignScreenrecordSize,
  buildH264ToMjpegArgs,
  computeScreenrecordContentRect,
  MjpegFrameExtractor,
  readJpegDimensions,
} from "./ffmpeg.ts";

export interface SourceFrame {
  bytes: Buffer;
  mime: "image/jpeg" | "image/png";
  width: number;
  height: number;
}

export interface FrameSourceErrorMeta {
  beforeFirstFrame?: boolean;
  /** Capture is blocked by FLAG_SECURE content or a screen that is off. */
  secureBlocked?: boolean;
  /** The source runs but produces no usable frames (e.g. screen off for a whole recording). */
  degraded?: boolean;
  /**
   * The display this source was told to capture is gone or powered down (a
   * foldable switched panels, an external display was unplugged). Retrying with
   * the same display ID cannot succeed: the display must be resolved again.
   */
  displayLost?: boolean;
}

/** Liveness snapshot of a frame source; counters are cumulative since `start()`. */
export interface FrameSourceHealth {
  /** The capture process is running right now (false between automatic restarts). */
  alive: boolean;
  /** Encoded video bytes received from the device. */
  videoBytes: number;
  /** Coded pictures (H.264 slice NAL units) received from the device. */
  pictures: number;
  /** Frames emitted to the consumer. */
  frames: number;
}

export interface FrameSource {
  readonly backend: FrameBackend;
  start(emit: (frame: SourceFrame) => void, onError: (err: Error, meta?: FrameSourceErrorMeta) => void): Promise<void>;
  stop(): Promise<void>;
  /** Optional: lets the hub tell a quiet-but-healthy source (static screen) from a dead one. */
  health?(): FrameSourceHealth;
}

export interface ScreenrecordSourceOptions {
  adbPath: string;
  serial: string;
  ffmpegPath: string;
  /** Output (mirror) size; `screenrecord --size` is this rounded down to multiples of 16. */
  width: number;
  height: number;
  fps?: number;
  quality?: number;
  bitrate?: number;
  /**
   * Recording time limit in seconds. When omitted the source asks the device
   * once (`screenrecord --help`) whether `--time-limit 0` (no limit) is
   * supported and otherwise recycles the recording every 170 s.
   */
  timeLimitSec?: number;
  restartDelayMs?: number;
  /** Display size in the current orientation; used to crop letterbox bars after 16-alignment. */
  displayWidth?: number;
  displayHeight?: number;
  /** Physical display ID passed to `screenrecord --display-id` on multi-display devices (e.g. foldables). */
  displayId?: string;
  /**
   * Silence (ms) after which an access unit delimiter is injected so ffmpeg
   * releases the last frame of a burst immediately instead of when the screen
   * next changes. Default 45; 0 disables the flush.
   */
  flushIdleMs?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolves a Windows system executable to `%SystemRoot%\System32` so a file
 * planted in the working directory can never shadow it.
 */
function resolveWindowsSystemTool(fileName: string): string {
  const systemRoot = process.env.SystemRoot ?? process.env.windir;
  if (systemRoot && /^[A-Za-z]:[\\/]/.test(systemRoot) && !/["\r\n\0]/.test(systemRoot)) {
    return `${systemRoot.replace(/[\\/]+$/, "")}\\System32\\${fileName}`;
  }
  return fileName;
}

export function killProcessTree(child: ChildProcess | null | undefined): void {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const pid = child.pid;
  if (process.platform === "win32") {
    try {
      const killer = spawn(resolveWindowsSystemTool("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {});
      killer.unref();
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

// ---------------------------------------------------------------------------
// screenrecord text output (errors arrive on stdout: `adb exec-out` merges stderr)
// ---------------------------------------------------------------------------

const SECURE_PATTERNS: RegExp[] = [
  /FLAG_SECURE/i,
  /secure\s+(?:display|surface|screen|layer|content)/i,
  /(?:display|surface|screen|content)\s+(?:is\s+)?secure/i,
  /isSecure/i,
  /not\s+allowed\s+to\s+capture\s+secure/i,
];

/**
 * `screenrecord` messages meaning "the display you named is not there (any
 * more)": a powered-down panel has no layer stack, and a stale or foreign ID is
 * rejected outright.
 */
const DISPLAY_LOST_PATTERNS: RegExp[] = [
  /\bUNASSIGNED_LAYER_STACK\b/i,
  /\bINVALID_LAYER_STACK\b/i,
  /invalid\s+physical\s+display\s+id/i,
  /\bERROR:\s*no\s+display\b/i,
  /unable\s+to\s+get\s+display\s+(?:state|config|characteristics|info)/i,
];

const UNKNOWN_OPTION_RE = /(?:unknown|unrecognized|unrecognised|illegal|invalid)\s+option\b[^\r\n]*/i;
const TIME_LIMIT_RANGE_RE = /time\s+limit\s+-?\d+\s*s?\s+outside\s+acceptable\s+range/i;

export interface ScreenrecordOutputVerdict {
  /** Capture is refused because the content or display is secure. */
  secureBlocked: boolean;
  /** The targeted display is gone or powered down. */
  displayLost: boolean;
  /** Some command-line option was rejected by this `screenrecord` build. */
  unknownOption: boolean;
  /**
   * `--display-id` is the rejected option (builds before Android 10), or an
   * option was rejected without any other option being named.
   */
  displayIdUnsupported: boolean;
  /** The requested `--time-limit` is outside the range this build accepts. */
  timeLimitRejected: boolean;
}

/** Classifies the text `screenrecord` printed instead of (or before) video. */
export function classifyScreenrecordOutput(text: string): ScreenrecordOutputVerdict {
  const value = typeof text === "string" ? text : "";
  // bionic: "screenrecord: unknown option -- display-id"
  const option = UNKNOWN_OPTION_RE.exec(value)?.[0];
  const namesOtherOption = option !== undefined && /\b(?:size|bit-rate|time-limit|output-format|rotate|verbose)\b/i.test(option);
  return {
    secureBlocked: SECURE_PATTERNS.some((re) => re.test(value)),
    displayLost: DISPLAY_LOST_PATTERNS.some((re) => re.test(value)),
    unknownOption: option !== undefined,
    displayIdUnsupported: option !== undefined && (/display-id/i.test(option) || !namesOtherOption),
    timeLimitRejected: TIME_LIMIT_RANGE_RE.test(value),
  };
}

// ---------------------------------------------------------------------------
// `--time-limit 0` capability (probed once per device)
// ---------------------------------------------------------------------------

/** `unlimited`: `--time-limit 0` removes the limit. `limited`: 1..180 s only. */
export type ScreenrecordTimeLimitSupport = "unlimited" | "limited";

const DEFAULT_TIME_LIMIT_SEC = 170;
const HELP_PROBE_TIMEOUT_MS = 2000;
const HELP_PROBE_MAX_BYTES = 16_384;
/** How long the first launch waits for the probe before going ahead with a limited recording. */
const HELP_PROBE_LAUNCH_WAIT_MS = 750;
/** `limited` is re-checked now and then: an emulator serial can be reused by a newer system image. */
const HELP_LIMITED_TTL_MS = 10 * 60_000;
const HELP_UNKNOWN_TTL_MS = 60_000;

/**
 * Reads the time-limit capability out of `screenrecord --help`. Newer builds
 * document "Set to 0 to remove the time limit" (the sentence wraps across
 * lines, so whitespace is normalised first). Returns undefined when the text is
 * not a screenrecord usage message at all.
 */
export function parseScreenrecordHelp(text: string): ScreenrecordTimeLimitSupport | undefined {
  if (typeof text !== "string" || text.length === 0) return undefined;
  const normalized = text.replace(/\s+/g, " ");
  if (!/--time-limit\b/i.test(normalized)) return undefined;
  return /set\s+to\s+0\s+to\s+remove\s+the\s+time\s+limit/i.test(normalized) ? "unlimited" : "limited";
}

interface TimeLimitCacheEntry {
  value?: ScreenrecordTimeLimitSupport;
  /** ms epoch after which the entry is probed again; Infinity = never. */
  expiresAt: number;
  pending?: Promise<ScreenrecordTimeLimitSupport | undefined>;
}

const timeLimitCache = new Map<string, TimeLimitCacheEntry>();

function timeLimitCacheKey(adbPath: string, serial: string): string {
  return `${adbPath}\u0000${serial}`;
}

function cachedTimeLimitSupport(key: string, now: number = Date.now()): ScreenrecordTimeLimitSupport | undefined {
  const entry = timeLimitCache.get(key);
  if (!entry || entry.value === undefined) return undefined;
  return now < entry.expiresAt ? entry.value : undefined;
}

function rememberTimeLimitSupport(key: string, value: ScreenrecordTimeLimitSupport | undefined): void {
  const now = Date.now();
  const expiresAt =
    value === "unlimited" ? Number.POSITIVE_INFINITY : now + (value === "limited" ? HELP_LIMITED_TTL_MS : HELP_UNKNOWN_TTL_MS);
  timeLimitCache.set(key, value === undefined ? { expiresAt } : { value, expiresAt });
}

/** Drops the cached `--time-limit 0` capability (all devices, or one serial). For tests and device resets. */
export function resetScreenrecordCapabilityCache(serial?: string): void {
  if (serial === undefined) {
    timeLimitCache.clear();
    return;
  }
  for (const key of Array.from(timeLimitCache.keys())) {
    if (key.endsWith(`\u0000${serial}`)) timeLimitCache.delete(key);
  }
}

function runHelpProbe(
  adbPath: string,
  serial: string,
  env: NodeJS.ProcessEnv | undefined,
): Promise<ScreenrecordTimeLimitSupport | undefined> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(adbPath, ["-s", serial, "exec-out", "screenrecord", "--help"], {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        ...(env ? { env } : {}),
      });
    } catch {
      resolve(undefined);
      return;
    }
    let text = "";
    let bytes = 0;
    let settled = false;
    const finish = (value: ScreenrecordTimeLimitSupport | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killProcessTree(child);
      resolve(value);
    };
    const timer = setTimeout(() => finish(parseScreenrecordHelp(text)), HELP_PROBE_TIMEOUT_MS);
    timer.unref?.();
    const onData = (chunk: Buffer) => {
      if (settled) return;
      // Usage text never contains NUL: binary output means this "screenrecord"
      // started recording instead of printing help. Give up at once.
      if (chunk.includes(0x00)) {
        finish(undefined);
        return;
      }
      bytes += chunk.length;
      text += chunk.toString("utf8");
      if (bytes > HELP_PROBE_MAX_BYTES) finish(parseScreenrecordHelp(text));
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.on("error", () => finish(undefined));
    child.on("close", () => finish(parseScreenrecordHelp(text)));
  });
}

/**
 * Asks the device whether `screenrecord --time-limit 0` removes the 3-minute
 * limit. One probe per adb/serial; concurrent callers share it and the answer
 * is cached (`unlimited` for the process lifetime, the rest with a TTL).
 */
export function probeScreenrecordTimeLimit(
  adbPath: string,
  serial: string,
  env?: NodeJS.ProcessEnv,
): Promise<ScreenrecordTimeLimitSupport | undefined> {
  const key = timeLimitCacheKey(adbPath, serial);
  const now = Date.now();
  const entry = timeLimitCache.get(key);
  if (entry?.pending) return entry.pending;
  if (entry && now < entry.expiresAt) return Promise.resolve(entry.value);
  const pending = runHelpProbe(adbPath, serial, env).then((value) => {
    // A range error seen while the probe ran is more trustworthy than help text.
    const current = timeLimitCache.get(key);
    if (current && current.pending !== pending && current.value === "limited") return current.value;
    rememberTimeLimitSupport(key, value);
    return value;
  });
  timeLimitCache.set(key, { expiresAt: 0, pending });
  return pending;
}

// ---------------------------------------------------------------------------
// H.264 Annex-B relay (adb stdout -> ffmpeg stdin)
// ---------------------------------------------------------------------------

/**
 * Access unit delimiter (NAL type 9, primary_pic_type 7 = any slice type).
 * ffmpeg's H.264 parser only hands an access unit to the decoder once it sees
 * the start of the next one; on a screen that stops changing the next one never
 * comes, so the newest frame would stay inside ffmpeg. An AUD is the cheapest
 * legal "next access unit starts here" marker.
 */
export const H264_AUD_NAL: Buffer = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0xf0]);

const START_CODE_3 = Buffer.from([0x00, 0x00, 0x01]);
const START_CODE_4 = Buffer.from([0x00, 0x00, 0x00, 0x01]);
const EMPTY_BUFFER = Buffer.alloc(0);
/** Zero bytes alone decide nothing (Annex-B allows leading zeros); give up waiting after this many. */
const RELAY_MAX_UNDECIDED_BYTES = 4096;
const RELAY_MAX_TEXT_BYTES = 16_384;
const RELAY_MAX_HELD_BYTES = 64;

/**
 * Looks at the first bytes of a stream: `video` when they are an Annex-B start
 * code (two or more zero bytes, then 0x01), `text` when they cannot be one, and
 * `undecided` while only zero bytes (or nothing) have arrived.
 */
export function sniffAnnexB(head: Buffer): "video" | "text" | "undecided" {
  let zeros = 0;
  while (zeros < head.length && head[zeros] === 0x00) zeros++;
  if (zeros === head.length) return "undecided";
  return head[zeros] === 0x01 && zeros >= 2 ? "video" : "text";
}

/** NAL unit types that can open a screenrecord stream or follow a text preamble. */
function isPlausibleNalHeader(byte: number): boolean {
  if ((byte & 0x80) !== 0) return false; // forbidden_zero_bit
  const type = byte & 0x1f;
  return type === 1 || type === 5 || type === 6 || type === 7 || type === 8 || type === 9;
}

/** Offset of the first 4-byte start code followed by a plausible NAL header at or after `from`, or -1. */
function findVideoStart(buf: Buffer, from: number): number {
  let pos = Math.max(0, from);
  for (;;) {
    const idx = buf.indexOf(START_CODE_4, pos);
    if (idx === -1 || idx + 4 >= buf.length) return -1;
    if (isPlausibleNalHeader(buf[idx + 4]!)) return idx;
    pos = idx + 1;
  }
}

export type H264RelayMode = "undecided" | "video" | "text";

export interface H264RelayOptions {
  /** Destination stream (ffmpeg stdin). */
  sink: Writable;
  /** Silence in ms before an AUD is injected; 0 disables the flush. */
  flushIdleMs: number;
  /** Stop / resume the producer while the sink is saturated. */
  pause?: () => void;
  resume?: () => void;
  /** Video bytes were forwarded to the sink (`pictures`: slice NAL units among them). */
  onVideo?: (bytes: number, pictures: number) => void;
  /** The stream turned out to start with text instead of video (called once). */
  onText?: () => void;
  /**
   * Data that arrived after an injected AUD did not begin with a start code:
   * the AUD landed inside a NAL unit (the device paused mid-frame) and the
   * stream is corrupt until the next IDR. Nothing more is forwarded.
   */
  onSplit?: () => void;
}

/**
 * Forwards an H.264 Annex-B byte stream to ffmpeg, replacing a plain `pipe()`:
 *
 * - **Sniffs the head.** `adb exec-out` merges the device's stderr into stdout,
 *   so a failing `screenrecord` produces text where video is expected. Text is
 *   kept for classification instead of being fed to the decoder; a text
 *   preamble (linker warnings) followed by a real stream is skipped.
 * - **Flushes after silence.** Once the device has been quiet for `flushIdleMs`
 *   and at least one picture is waiting in ffmpeg's parser, an AUD is injected
 *   so that picture is decoded now rather than when the screen next changes.
 * - **Detects a bad flush.** If the next bytes do not start a NAL unit the AUD
 *   split one, and `onSplit` asks the owner to recycle the recording.
 * - Honours sink backpressure by pausing the producer.
 */
export class H264Relay {
  private readonly sink: Writable;
  private readonly flushIdleMs: number;
  private readonly opts: H264RelayOptions;

  private relayMode: H264RelayMode = "undecided";
  private pendingHead: Buffer | null = null;
  private textBytes: Buffer = EMPTY_BUFFER;
  private forwardedBytes = 0;
  private pictureCount = 0;
  private flushCount = 0;

  /** Last bytes forwarded (up to 3) so a start code split across chunks is still found. */
  private carry: Buffer = EMPTY_BUFFER;
  private sliceSinceFlush = false;
  private flushedThisSilence = false;
  private expectStartCode = false;
  private held: Buffer | null = null;
  private saturated = false;
  private timer: NodeJS.Timeout | null = null;
  private streamEnded = false;
  private disposed = false;
  private splitDetected = false;

  constructor(opts: H264RelayOptions) {
    this.opts = opts;
    this.sink = opts.sink;
    this.flushIdleMs =
      typeof opts.flushIdleMs === "number" && Number.isFinite(opts.flushIdleMs) && opts.flushIdleMs > 0
        ? Math.round(opts.flushIdleMs)
        : 0;
  }

  get mode(): H264RelayMode {
    return this.relayMode;
  }

  /** Video bytes forwarded to the sink (injected AUDs excluded). */
  get videoBytes(): number {
    return this.forwardedBytes;
  }

  /** Slice NAL units (coded pictures) seen so far. */
  get pictures(): number {
    return this.pictureCount;
  }

  /** AUDs injected so far. */
  get flushes(): number {
    return this.flushCount;
  }

  get ended(): boolean {
    return this.streamEnded;
  }

  get split(): boolean {
    return this.splitDetected;
  }

  /** Everything that was not video: the error text, or the preamble before the stream. */
  get text(): string {
    const parts: Buffer[] = [];
    if (this.textBytes.length > 0) parts.push(this.textBytes);
    if (this.pendingHead && this.relayMode !== "video") parts.push(this.pendingHead);
    if (parts.length === 0) return "";
    return Buffer.concat(parts).toString("utf8").replace(/\u0000+/g, "");
  }

  push(chunk: Buffer): void {
    if (this.disposed || this.streamEnded || this.splitDetected || !chunk || chunk.length === 0) return;
    if (this.relayMode === "video") {
      this.pushVideo(chunk);
      return;
    }
    if (this.relayMode === "text") {
      this.pushText(chunk);
      return;
    }
    const head = this.pendingHead ? Buffer.concat([this.pendingHead, chunk]) : chunk;
    const verdict = sniffAnnexB(head);
    if (verdict === "undecided" && head.length < RELAY_MAX_UNDECIDED_BYTES) {
      this.pendingHead = head;
      return;
    }
    this.pendingHead = null;
    if (verdict === "video") {
      this.relayMode = "video";
      this.pushVideo(head);
      return;
    }
    this.relayMode = "text";
    try {
      this.opts.onText?.();
    } catch {
      // Listener errors must not break the relay.
    }
    this.pushText(head);
  }

  /** The producer closed its stream: forward what is held and close the sink so ffmpeg drains. */
  end(): void {
    if (this.streamEnded) return;
    this.streamEnded = true;
    this.clearTimer();
    if (this.disposed) return;
    if (this.held && !this.splitDetected) {
      const held = this.held;
      this.held = null;
      this.write(held);
    }
    try {
      if (!this.sink.destroyed && !this.sink.writableEnded) this.sink.end();
    } catch {
      // Ignore stream end errors.
    }
  }

  /** Stops timers and listeners; the sink is left to the owner. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
    this.sink.removeListener("drain", this.onDrain);
    this.held = null;
  }

  private pushText(chunk: Buffer): void {
    const previousLength = this.textBytes.length;
    let buf = previousLength > 0 ? Buffer.concat([this.textBytes, chunk]) : chunk;
    // The real stream may still begin after a text preamble (e.g. linker warnings).
    const start = findVideoStart(buf, previousLength - 4);
    if (start !== -1) {
      this.textBytes = Buffer.from(buf.subarray(0, start));
      this.relayMode = "video";
      this.pushVideo(buf.subarray(start));
      return;
    }
    if (buf.length > RELAY_MAX_TEXT_BYTES) buf = buf.subarray(buf.length - RELAY_MAX_TEXT_BYTES);
    this.textBytes = Buffer.from(buf);
  }

  private pushVideo(input: Buffer): void {
    let chunk = input;
    if (this.expectStartCode) {
      const data = this.held ? Buffer.concat([this.held, chunk]) : chunk;
      const verdict = sniffAnnexB(data);
      if (verdict === "undecided" && data.length < RELAY_MAX_HELD_BYTES) {
        this.held = data;
        return;
      }
      this.held = null;
      this.expectStartCode = false;
      if (verdict === "text") {
        this.splitDetected = true;
        this.clearTimer();
        try {
          this.opts.onSplit?.();
        } catch {
          // Listener errors must not break the relay.
        }
        return;
      }
      chunk = data;
    }

    this.flushedThisSilence = false;
    const pictures = this.scanPictures(chunk);
    this.forwardedBytes += chunk.length;
    try {
      this.opts.onVideo?.(chunk.length, pictures);
    } catch {
      // Listener errors must not break the relay.
    }
    this.write(chunk);
    this.armTimer();
  }

  /** Counts slice NAL units (types 1 and 5) whose header byte lies in `chunk`. */
  private scanPictures(chunk: Buffer): number {
    let found = 0;
    const note = (header: number) => {
      const type = header & 0x1f;
      if (type === 1 || type === 5) found++;
    };
    const carry = this.carry;
    if (carry.length > 0) {
      // Start codes that straddle the previous chunk and this one.
      const joint = Buffer.concat([carry, chunk.subarray(0, 3)]);
      let pos = 0;
      for (;;) {
        const idx = joint.indexOf(START_CODE_3, pos);
        if (idx === -1 || idx >= carry.length || idx + 3 >= joint.length) break;
        note(joint[idx + 3]!);
        pos = idx + 1;
      }
    }
    let pos = 0;
    for (;;) {
      const idx = chunk.indexOf(START_CODE_3, pos);
      if (idx === -1 || idx + 3 >= chunk.length) break;
      note(chunk[idx + 3]!);
      pos = idx + 3;
    }
    if (chunk.length >= 3) {
      this.carry = Buffer.from(chunk.subarray(chunk.length - 3));
    } else {
      const merged = Buffer.concat([carry, chunk]);
      this.carry = Buffer.from(merged.subarray(Math.max(0, merged.length - 3)));
    }
    if (found > 0) {
      this.pictureCount += found;
      this.sliceSinceFlush = true;
    }
    return found;
  }

  private write(chunk: Buffer): void {
    const sink = this.sink;
    if (sink.destroyed || sink.writableEnded) return;
    let accepted = true;
    try {
      accepted = sink.write(chunk);
    } catch {
      return;
    }
    if (!accepted && !this.saturated) {
      this.saturated = true;
      try {
        this.opts.pause?.();
      } catch {
        // Ignore producer errors.
      }
      sink.once("drain", this.onDrain);
    }
  }

  private readonly onDrain = (): void => {
    this.saturated = false;
    if (this.disposed) return;
    try {
      this.opts.resume?.();
    } catch {
      // Ignore producer errors.
    }
    // The silence is measured from the moment ffmpeg has swallowed everything.
    this.armTimer();
  };

  private armTimer(): void {
    if (this.flushIdleMs <= 0 || this.disposed || this.streamEnded || this.splitDetected) return;
    // Nothing is waiting in the parser unless a picture arrived since the last flush.
    if (!this.sliceSinceFlush) return;
    if (this.timer) {
      this.timer.refresh();
      return;
    }
    this.timer = setTimeout(this.onIdle, this.flushIdleMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private readonly onIdle = (): void => {
    if (this.disposed || this.streamEnded || this.splitDetected || this.relayMode !== "video") return;
    // Still feeding ffmpeg: this is not silence. `onDrain` re-arms the timer.
    if (this.saturated) return;
    if (!this.sliceSinceFlush || this.flushedThisSilence) return;
    this.sliceSinceFlush = false;
    this.flushedThisSilence = true;
    this.expectStartCode = true;
    this.carry = EMPTY_BUFFER;
    this.flushCount++;
    this.write(H264_AUD_NAL);
  };
}

// ---------------------------------------------------------------------------
// ScreenrecordSource
// ---------------------------------------------------------------------------

const DEFAULT_FLUSH_IDLE_MS = 45;
const MAX_FLUSH_IDLE_MS = 400;
/** After this many bad flushes the link is too bursty for silence-based flushing. */
const MAX_FLUSH_SPLITS = 4;
/** `exit` can precede the last stdout bytes; wait this long for `close` before classifying. */
const EXIT_DRAIN_GRACE_MS = 150;
/** screenrecord printed text but neither video nor an exit followed. */
const TEXT_STALL_MS = 2500;
/** ffmpeg noise caused by flush AUDs and stream ends; never the reason for a failure. */
const FFMPEG_NOISE_RE = /missing picture in access unit|no frame!|Error submitting packet to decoder/i;

/**
 * H.264 screenrecord -> ffmpeg MJPEG frame source.
 *
 * - Relays the stream through `H264Relay` so the newest frame is released
 *   after ~45 ms of silence instead of waiting for the next screen change.
 * - Records without a time limit when the device supports `--time-limit 0`
 *   (probed once per device); otherwise recycles silently around the limit. A
 *   limited recording that ends without a single frame is reported as degraded.
 * - Classifies text printed instead of video: FLAG_SECURE (`secureBlocked`), a
 *   display that is gone (`displayLost`; `--display-id` is kept, the caller
 *   must resolve the display again), an unsupported `--display-id` (dropped
 *   once) and an unsupported `--time-limit 0` (falls back to 170 s).
 * - One-shot retry without `--size` when the encoder rejects custom dimensions
 *   before producing any video.
 * - Tears down full process trees on stop (`-pid` on Unix, taskkill on Windows)
 *   and waits for the previous pipeline to exit before relaunching.
 */
export class ScreenrecordSource implements FrameSource {
  readonly backend: FrameBackend = "screenrecord";

  private readonly adbPath: string;
  private readonly serial: string;
  private readonly ffmpegPath: string;
  private readonly width: number;
  private readonly height: number;
  private readonly recordWidth: number;
  private readonly recordHeight: number;
  private readonly displayWidth: number | undefined;
  private readonly displayHeight: number | undefined;
  private readonly displayId: string | undefined;
  private readonly fps: number;
  private readonly quality: number;
  private readonly bitrate: number;
  /** Set when the caller pinned `timeLimitSec`; disables the `--help` probe. */
  private readonly explicitTimeLimitSec: number | undefined;
  private readonly restartDelayMs: number;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly capabilityKey: string;

  private stopped = true;
  private emitFn: ((frame: SourceFrame) => void) | null = null;
  private onErrorFn: ((err: Error, meta?: FrameSourceErrorMeta) => void) | null = null;

  /** Bumped by every start()/stop(); an awaiting start() that lost the race must not launch. */
  private lifecycle = 0;
  private generation = 0;
  private restartSeq = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private cleanupPromise: Promise<void> = Promise.resolve();

  private adb: ChildProcess | null = null;
  private ffmpeg: ChildProcess | null = null;
  private relay: H264Relay | null = null;
  private adbExited = true;
  private extractor: MjpegFrameExtractor = new MjpegFrameExtractor();

  private useSize = true;
  private retriedWithoutSize = false;
  private useDisplayId = true;
  private retriedWithoutDisplayId = false;
  private receivedFirstFrame = false;
  private errorReported = false;
  private attemptStartedAt = 0;
  /** `--time-limit` value of the current attempt (0 = unlimited). */
  private attemptTimeLimitSec = DEFAULT_TIME_LIMIT_SEC;
  private adbStderr = "";
  private ffmpegStderr = "";
  private rapidCleanRestarts = 0;
  private consecutiveErrors = 0;
  private secureRetries = 0;
  private displayLostRetries = 0;

  private flushIdleMs: number;
  private flushSplits = 0;

  private totalVideoBytes = 0;
  private totalPictures = 0;
  private totalFrames = 0;

  constructor(opts: ScreenrecordSourceOptions) {
    this.adbPath = opts.adbPath;
    this.serial = opts.serial;
    this.ffmpegPath = opts.ffmpegPath;
    this.width = Math.max(2, Math.round(opts.width / 2) * 2);
    this.height = Math.max(2, Math.round(opts.height / 2) * 2);
    const aligned = alignScreenrecordSize(this.width, this.height);
    this.recordWidth = aligned.width;
    this.recordHeight = aligned.height;
    this.displayWidth =
      typeof opts.displayWidth === "number" && opts.displayWidth > 0 ? opts.displayWidth : undefined;
    this.displayHeight =
      typeof opts.displayHeight === "number" && opts.displayHeight > 0 ? opts.displayHeight : undefined;
    const rawDisplayId = typeof opts.displayId === "string" ? opts.displayId.trim() : "";
    this.displayId = /^\d{1,24}$/.test(rawDisplayId) ? rawDisplayId : undefined;
    this.fps = typeof opts.fps === "number" && opts.fps > 0 ? opts.fps : 20;
    this.quality = typeof opts.quality === "number" && opts.quality > 0 ? opts.quality : 5;
    this.bitrate = typeof opts.bitrate === "number" && opts.bitrate > 0 ? opts.bitrate : 4_000_000;
    this.explicitTimeLimitSec =
      typeof opts.timeLimitSec === "number" && Number.isFinite(opts.timeLimitSec) && opts.timeLimitSec > 0
        ? opts.timeLimitSec
        : undefined;
    this.restartDelayMs =
      typeof opts.restartDelayMs === "number" && opts.restartDelayMs >= 0 ? opts.restartDelayMs : 100;
    this.flushIdleMs =
      typeof opts.flushIdleMs === "number" && Number.isFinite(opts.flushIdleMs) && opts.flushIdleMs >= 0
        ? Math.min(MAX_FLUSH_IDLE_MS, Math.round(opts.flushIdleMs))
        : DEFAULT_FLUSH_IDLE_MS;
    this.env = opts.env;
    this.capabilityKey = timeLimitCacheKey(this.adbPath, this.serial);
  }

  async start(emit: (frame: SourceFrame) => void, onError: (err: Error, meta?: FrameSourceErrorMeta) => void): Promise<void> {
    if (!this.stopped) {
      await this.stop();
    }
    const token = ++this.lifecycle;
    await this.cleanupPromise;
    // stop() (or another start()) ran while the previous pipeline was exiting.
    if (token !== this.lifecycle) return;
    this.emitFn = emit;
    this.onErrorFn = onError;
    this.stopped = false;
    this.useSize = true;
    this.retriedWithoutSize = false;
    this.useDisplayId = this.displayId !== undefined;
    this.retriedWithoutDisplayId = false;
    this.rapidCleanRestarts = 0;
    this.consecutiveErrors = 0;
    this.secureRetries = 0;
    this.displayLostRetries = 0;
    this.flushSplits = 0;
    this.totalVideoBytes = 0;
    this.totalPictures = 0;
    this.totalFrames = 0;
    this.restartSeq++;

    if (this.explicitTimeLimitSec !== undefined || cachedTimeLimitSupport(this.capabilityKey) !== undefined) {
      this.launchPipeline();
      return;
    }
    // First contact with this device: learn whether the recording can run
    // without a time limit. The answer normally arrives within one adb round
    // trip; a slow or silent probe never holds the stream back for long, and
    // start() itself returns at once.
    const probe = probeScreenrecordTimeLimit(this.adbPath, this.serial, this.env).catch(() => undefined);
    const waited = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, HELP_PROBE_LAUNCH_WAIT_MS);
      timer.unref?.();
      void probe.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    void waited.then(() => {
      if (token !== this.lifecycle || this.stopped) return;
      this.launchPipeline();
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.lifecycle++;
    this.restartSeq++;
    this.generation++;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const cleanup = this.chainCleanup();
    await cleanup;
    // A start() issued while this stop() was waiting owns the callbacks now.
    if (this.stopped) {
      this.emitFn = null;
      this.onErrorFn = null;
    }
  }

  health(): FrameSourceHealth {
    return {
      alive: !this.stopped && this.adb !== null && !this.adbExited,
      videoBytes: this.totalVideoBytes,
      pictures: this.totalPictures,
      frames: this.totalFrames,
    };
  }

  /** Tears down the current pipeline and resolves once it and any earlier teardown have exited. */
  private chainCleanup(): Promise<void> {
    const previous = this.cleanupPromise;
    const cleanup = Promise.all([previous, this.cleanupCurrent()]).then(() => undefined);
    this.cleanupPromise = cleanup;
    return cleanup;
  }

  /** `--time-limit` for the next attempt: the pinned value, 0 when unlimited is supported, else 170. */
  private resolveTimeLimitSec(): number {
    if (this.explicitTimeLimitSec !== undefined) return this.explicitTimeLimitSec;
    return cachedTimeLimitSupport(this.capabilityKey) === "unlimited" ? 0 : DEFAULT_TIME_LIMIT_SEC;
  }

  private plannedRecycleThresholdMs(): number {
    if (this.attemptTimeLimitSec <= 0) return Number.POSITIVE_INFINITY;
    const total = this.attemptTimeLimitSec * 1000;
    return Math.max(0, total - Math.min(15_000, total * 0.1));
  }

  private spawnOptions(stdio: ["pipe" | "ignore", "pipe", "pipe"]) {
    return {
      shell: false,
      windowsHide: true,
      stdio,
      detached: process.platform !== "win32",
      ...(this.env ? { env: this.env } : {}),
    };
  }

  private launchPipeline(): void {
    if (this.stopped) return;
    const gen = ++this.generation;
    this.adbStderr = "";
    this.ffmpegStderr = "";
    this.receivedFirstFrame = false;
    this.errorReported = false;
    this.attemptStartedAt = Date.now();
    this.adbExited = false;
    this.extractor = new MjpegFrameExtractor();
    this.attemptTimeLimitSec = this.resolveTimeLimitSec();

    const crop =
      this.useSize && this.displayWidth !== undefined && this.displayHeight !== undefined
        ? computeScreenrecordContentRect(this.recordWidth, this.recordHeight, this.displayWidth, this.displayHeight)
        : undefined;
    const ffmpegArgs = buildH264ToMjpegArgs({
      fps: this.fps,
      width: this.width,
      quality: this.quality,
      ...(crop ? { crop } : {}),
    });
    let ff: ChildProcess;
    try {
      ff = spawn(this.ffmpegPath, ffmpegArgs, this.spawnOptions(["pipe", "pipe", "pipe"]));
    } catch (err) {
      this.reportError(gen, err instanceof Error ? err : new Error(String(err)), { beforeFirstFrame: true });
      this.scheduleRestart(500);
      return;
    }
    this.ffmpeg = ff;

    const adbArgs = ["-s", this.serial, "exec-out", "screenrecord", "--output-format=h264"];
    if (this.useDisplayId && this.displayId) adbArgs.push("--display-id", this.displayId);
    if (this.useSize) adbArgs.push("--size", `${this.recordWidth}x${this.recordHeight}`);
    adbArgs.push("--bit-rate", String(this.bitrate), "--time-limit", String(this.attemptTimeLimitSec), "-");

    let adb: ChildProcess;
    try {
      adb = spawn(this.adbPath, adbArgs, this.spawnOptions(["ignore", "pipe", "pipe"]));
    } catch (err) {
      this.reportError(gen, err instanceof Error ? err : new Error(String(err)), { beforeFirstFrame: true });
      killProcessTree(ff);
      this.scheduleRestart(500);
      return;
    }
    this.adb = adb;

    ff.on("error", (err) => {
      if (gen !== this.generation || this.stopped) return;
      this.reportError(gen, new Error(`ffmpeg failed: ${err.message}`), { beforeFirstFrame: !this.receivedFirstFrame });
      this.adbExited = true;
      this.scheduleRestart(500);
    });
    ff.stdin?.on("error", () => {});
    ff.stderr?.on("data", (chunk: Buffer | string) => {
      if (gen !== this.generation) return;
      this.ffmpegStderr = (this.ffmpegStderr + chunk.toString()).slice(-16_384);
    });

    adb.on("error", (err) => {
      if (gen !== this.generation || this.stopped) return;
      this.reportError(gen, new Error(`adb failed: ${err.message}`), { beforeFirstFrame: !this.receivedFirstFrame });
      this.adbExited = true;
      this.scheduleRestart(500);
    });
    adb.stderr?.on("data", (chunk: Buffer | string) => {
      if (gen !== this.generation) return;
      this.adbStderr = (this.adbStderr + chunk.toString()).slice(-16_384);
    });
    adb.stdout?.on("error", () => {});

    let textStallTimer: NodeJS.Timeout | null = null;
    const clearTextStall = () => {
      if (textStallTimer) {
        clearTimeout(textStallTimer);
        textStallTimer = null;
      }
    };
    const adbStdout = adb.stdout;
    const ffStdin = ff.stdin;
    const relay: H264Relay | null =
      adbStdout && ffStdin
        ? new H264Relay({
            sink: ffStdin,
            flushIdleMs: this.flushIdleMs,
            pause: () => adbStdout.pause(),
            resume: () => adbStdout.resume(),
            onVideo: (bytes, pictures) => {
              if (gen !== this.generation) return;
              clearTextStall();
              this.totalVideoBytes += bytes;
              this.totalPictures += pictures;
            },
            onText: () => {
              if (gen !== this.generation || this.stopped) return;
              // An error message is followed by an exit within milliseconds. If
              // neither an exit nor video follows, treat the text as the outcome.
              textStallTimer = setTimeout(() => {
                textStallTimer = null;
                if (gen !== this.generation || this.stopped || this.adbExited) return;
                if (!this.relay || this.relay.videoBytes > 0) return;
                this.adbExited = true;
                this.handleAdbExit(gen, this.relay, null, null, true);
              }, TEXT_STALL_MS);
              textStallTimer.unref?.();
            },
            onSplit: () => {
              if (gen !== this.generation || this.stopped) return;
              this.handleFlushSplit();
            },
          })
        : null;
    this.relay = relay;

    if (adbStdout && relay) {
      adbStdout.on("data", (chunk: Buffer) => {
        if (gen !== this.generation || this.stopped) return;
        relay.push(chunk);
      });
      adbStdout.on("end", () => {
        if (gen !== this.generation) return;
        relay.end();
      });
    }

    ff.stdout?.on("data", (chunk: Buffer) => {
      if (gen !== this.generation || this.stopped) return;
      const frames = this.extractor.push(chunk);
      for (const bytes of frames) {
        if (gen !== this.generation || this.stopped) return;
        const dims = readJpegDimensions(bytes) ?? { width: this.width, height: this.height };
        this.receivedFirstFrame = true;
        this.totalFrames++;
        this.consecutiveErrors = 0;
        this.secureRetries = 0;
        this.displayLostRetries = 0;
        try {
          this.emitFn?.({ bytes, mime: "image/jpeg", width: dims.width, height: dims.height });
        } catch {
          // Consumer errors must not kill the capture pipeline.
        }
      }
    });

    // `exit` can fire before the last stdout bytes (the error text) were read;
    // `close` fires once the pipes are drained. Classify on `close`, with a
    // short grace after `exit` in case a stray process keeps a pipe open.
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let exitHandled = false;
    let exitGraceTimer: NodeJS.Timeout | null = null;
    const finishExit = () => {
      if (exitHandled || !exitInfo) return;
      exitHandled = true;
      if (exitGraceTimer) {
        clearTimeout(exitGraceTimer);
        exitGraceTimer = null;
      }
      clearTextStall();
      if (gen !== this.generation || this.stopped) return;
      this.handleAdbExit(gen, relay, exitInfo.code, exitInfo.signal, false);
    };
    adb.on("exit", (code, signal) => {
      if (gen !== this.generation || this.stopped) return;
      if (exitInfo) return;
      exitInfo = { code, signal };
      this.adbExited = true;
      exitGraceTimer = setTimeout(finishExit, EXIT_DRAIN_GRACE_MS);
      exitGraceTimer.unref?.();
    });
    adb.on("close", (code, signal) => {
      if (gen !== this.generation || this.stopped) return;
      if (!exitInfo) {
        exitInfo = { code, signal };
        this.adbExited = true;
      }
      finishExit();
    });

    ff.on("exit", (code, signal) => {
      if (gen !== this.generation || this.stopped) return;
      // adb finished first (its stdout end closed ffmpeg's stdin): the adb exit
      // handler decides what happens next.
      if (this.adbExited || relay?.ended) return;
      this.adbExited = true;
      clearTextStall();
      const tail = meaningfulFfmpegStderr(this.ffmpegStderr);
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

  /**
   * An injected AUD split a NAL unit: the device went quiet in the middle of a
   * frame for longer than the flush window (slow or lossy transport). The
   * picture is damaged until the next IDR, so start a fresh recording and wait
   * longer before flushing from now on.
   */
  private handleFlushSplit(): void {
    this.flushSplits++;
    if (this.flushSplits > MAX_FLUSH_SPLITS) {
      this.flushIdleMs = 0;
    } else {
      this.flushIdleMs = Math.min(MAX_FLUSH_IDLE_MS, Math.max(DEFAULT_FLUSH_IDLE_MS, this.flushIdleMs * 2));
    }
    this.adbExited = true;
    this.scheduleRestart(this.restartDelayMs);
  }

  private handleAdbExit(
    gen: number,
    relay: H264Relay | null,
    code: number | null,
    signal: NodeJS.Signals | null,
    stalled: boolean,
  ): void {
    if (gen !== this.generation || this.stopped) return;
    this.adbExited = true;
    const elapsed = Date.now() - this.attemptStartedAt;
    const gotVideo = (relay?.videoBytes ?? 0) > 0;
    const beforeFirstFrame = !this.receivedFirstFrame;
    // Text printed before a stream that did start (a preamble) is not an error.
    const text = [gotVideo ? "" : (relay?.text ?? ""), this.adbStderr].join("\n").trim();
    const verdict = classifyScreenrecordOutput(gotVideo ? "" : text);

    if (verdict.timeLimitRejected && this.attemptTimeLimitSec === 0 && this.explicitTimeLimitSec === undefined) {
      // The help text promised more than this build accepts: remember and use a limited recording.
      rememberTimeLimitSupport(this.capabilityKey, "limited");
      this.scheduleRestart(this.restartDelayMs);
      return;
    }

    if (verdict.secureBlocked) {
      // Report so the hub can fall back to screencap; keep retrying with backoff
      // in case this source stays selected (the hub stops it when it falls back).
      this.reportError(gen, new Error("Screen is secure or off (FLAG_SECURE); screenrecord is blocked"), {
        beforeFirstFrame,
        secureBlocked: true,
      });
      this.secureRetries++;
      this.scheduleRestart(Math.min(10_000, 1000 * Math.pow(2, Math.min(this.secureRetries - 1, 4))));
      return;
    }

    if (verdict.displayLost) {
      // The display ID is stale (fold/unfold, unplugged display) or the panel is
      // powered down. Never fall back to "no --display-id": on a multi-display
      // device that silently records a different panel. The owner re-resolves
      // the display and restarts this source; keep trying meanwhile.
      this.reportError(gen, new Error(`Display is not available for screenrecord: ${summarize(text)}`), {
        beforeFirstFrame,
        displayLost: true,
      });
      this.displayLostRetries++;
      this.scheduleRestart(Math.min(8000, 500 * Math.pow(2, Math.min(this.displayLostRetries - 1, 4))));
      return;
    }

    // `adb exec-out` exits 0 whatever the device command did; any other status
    // means adb itself failed (device offline, transport closed). Dropping
    // options cannot fix that, so the option retries below are device-only.
    const deviceSideOutcome = stalled || (code === 0 && !signal);

    if (deviceSideOutcome && !gotVideo && this.useDisplayId && this.displayId && !this.retriedWithoutDisplayId) {
      // Builds before Android 10 have no --display-id: they print "unknown
      // option" or nothing at all. Any other message keeps the display ID.
      if (verdict.displayIdUnsupported || text.length === 0) {
        this.retriedWithoutDisplayId = true;
        this.useDisplayId = false;
        this.scheduleRestart(100);
        return;
      }
    }

    if (code === 0 && !signal && !stalled) {
      const threshold = this.plannedRecycleThresholdMs();
      if (elapsed >= threshold && !this.receivedFirstFrame) {
        // A whole recording without a single frame: the screen is off or the
        // content is blocked. Report it as degraded so the hub falls back.
        this.reportError(
          gen,
          new Error("screenrecord produced no frames before its time limit (screen off or capture blocked)"),
          { beforeFirstFrame: true, degraded: true },
        );
        this.scheduleRestart(Math.max(this.restartDelayMs, 1000));
        return;
      }
      if (elapsed >= threshold || gotVideo) {
        // Planned recycle (time limit reached) or a clean end of a working recording: restart silently.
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

    // Failure before any video with --size -> one-shot retry without --size
    // (the encoder may reject the custom dimensions).
    if (deviceSideOutcome && !gotVideo && this.useSize && !this.retriedWithoutSize) {
      this.retriedWithoutSize = true;
      this.useSize = false;
      this.scheduleRestart(100);
      return;
    }

    this.consecutiveErrors++;
    const tail = text ? `: ${summarize(text)}` : "";
    let reason: string;
    if (stalled) reason = "screenrecord printed an error and produced no video";
    else if (code === 0 && !signal) reason = "screenrecord exited without producing video";
    else if (code !== null) reason = `screenrecord exited with code ${code}${signal ? ` (signal ${signal})` : ""}`;
    else reason = `screenrecord terminated${signal ? ` by signal ${signal}` : ""}`;
    this.reportError(gen, new Error(`${reason}${tail}`), { beforeFirstFrame });
    const backoff = Math.min(5000, 500 * Math.pow(2, Math.min(this.consecutiveErrors - 1, 4)));
    this.scheduleRestart(backoff);
  }

  private reportError(gen: number, err: Error, meta?: FrameSourceErrorMeta): void {
    if (gen !== this.generation || this.stopped || this.errorReported) return;
    this.errorReported = true;
    try {
      this.onErrorFn?.(err, meta);
    } catch {
      // Ignore listener errors.
    }
  }

  private scheduleRestart(delayMs: number): void {
    if (this.stopped) return;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const token = ++this.restartSeq;
    this.generation++; // Invalidate callbacks from the current pipeline immediately.
    const cleanup = this.chainCleanup();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopped || token !== this.restartSeq) return;
      // Never overlap two screenrecord sessions: wait for the old pipeline to exit.
      void cleanup.then(() => {
        if (this.stopped || token !== this.restartSeq) return;
        this.launchPipeline();
      });
    }, Math.max(0, delayMs));
    this.restartTimer.unref?.();
  }

  private async cleanupCurrent(): Promise<void> {
    const adb = this.adb;
    const ff = this.ffmpeg;
    const relay = this.relay;
    this.adb = null;
    this.ffmpeg = null;
    this.relay = null;
    this.adbExited = true;
    relay?.dispose();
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

/** ffmpeg stderr without the lines produced by flush AUDs and stream ends. */
function meaningfulFfmpegStderr(stderr: string): string {
  return stderr
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0 && !FFMPEG_NOISE_RE.test(line))
    .join("\n")
    .trim();
}

function summarize(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > 240 ? `${single.slice(0, 240)}...` : single;
}
