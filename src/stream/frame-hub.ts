import { createHash } from "node:crypto";
import type { ResolvedPluginOptions } from "../options.ts";
import type {
  EncodedFrame,
  FrameBackend,
  FrameHubState,
  FramePayload,
  FramePollResult,
  Rotation,
} from "../types.ts";
import { AndroidPanelError } from "../util/errors.ts";
import { computeEvenMirrorSize } from "./ffmpeg.ts";
import { ScreenrecordSource, type FrameSource } from "./screenrecord-source.ts";
import { ScreencapFfmpegSource, ScreencapPngSource } from "./screencap-source.ts";

export type StreamMode = "auto" | "mjpeg" | "screencap";

export interface FrameHubSettings {
  width: number;
  jpegQuality: number;
  maxFps: number;
  mode: StreamMode;
}

export interface FrameHubConfig {
  deviceId: string;
  serial: string;
  adbPath: string;
  ffmpegPath?: string;
  ffmpegCaps?: {
    h264Decode: boolean;
    mjpegEncode: boolean;
    rawvideoDemux: boolean;
  };
  getDisplay: () => { width: number; height: number; rotation: Rotation };
  options: ResolvedPluginOptions;
}

export interface FrameHubUpdateSettingsPatch {
  width?: number;
  jpegQuality?: number;
  maxFps?: number;
  mode?: StreamMode;
}

interface SourceFrameData {
  bytes: Buffer;
  mime: "image/jpeg" | "image/png";
  width: number;
  height: number;
  etag: string;
  capturedAt: number;
  backend: FrameBackend;
  deviceWidth: number;
  deviceHeight: number;
  rotation: Rotation;
}

interface FrameWaiter {
  cursor: number;
  settled: boolean;
  resolve: (result: FramePollResult) => void;
  finish: (fn: () => void) => void;
}

const VIEWER_TTL_MS = 30_000;
const ACTIVITY_HOLD_MS = 2000;
const FPS_WINDOW_MS = 2000;
const SWEEP_INTERVAL_MS = 1000;

/**
 * Owns live frame capture for a single server-side device. Handles automatic
 * 3-tier backend selection/fallback, deduplication, adaptive throttling,
 * dynamic frame budget shrinking, viewer lifecycle, and long-poll frame waiters.
 */
export class FrameHub {
  readonly deviceId: string;
  readonly serial: string;

  private readonly adbPath: string;
  private readonly ffmpegPath: string | undefined;
  private readonly ffmpegCaps: { h264Decode: boolean; mjpegEncode: boolean; rawvideoDemux: boolean };
  private readonly getDisplayFn: () => { width: number; height: number; rotation: Rotation };
  private readonly options: ResolvedPluginOptions;

  private settings: FrameHubSettings;
  private adaptiveWidth: number;
  private adaptiveQuality: number;

  private latest: EncodedFrame | null = null;
  private pendingFrame: SourceFrameData | null = null;
  private publishTimer: NodeJS.Timeout | null = null;
  private lastPublishAt = 0;
  private frameTimes: number[] = [];

  private source: FrameSource | null = null;
  private sourceBackend: FrameBackend | null = null;
  private sourceTierIndex = -1;
  private active = false;
  private starting = false;
  private generation = 0;
  private lastError: string | undefined;
  private consecutiveFailures = 0;
  private gotFrameOnBackend = false;
  private startedDisplaySignature = "";

  private readonly viewers = new Map<string, number>();
  private noViewersSince: number | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private displayRestartTimer: NodeJS.Timeout | null = null;
  private adaptiveTimer: NodeJS.Timeout | null = null;

  private lastActivityAt = 0;
  private lastViewerPollAt = 0;

  private readonly subscribers = new Set<(frame: EncodedFrame) => void>();
  private readonly waiters = new Set<FrameWaiter>();

  constructor(config: FrameHubConfig) {
    this.deviceId = config.deviceId;
    this.serial = config.serial;
    this.adbPath = config.adbPath;
    this.ffmpegPath = config.ffmpegPath && config.ffmpegPath.length > 0 ? config.ffmpegPath : undefined;
    this.ffmpegCaps = config.ffmpegCaps ?? { h264Decode: true, mjpegEncode: true, rawvideoDemux: true };
    this.getDisplayFn = config.getDisplay;
    this.options = config.options;
    this.settings = {
      width: config.options.stream.width,
      jpegQuality: config.options.stream.jpegQuality,
      maxFps: config.options.stream.localMaxFps,
      mode: config.options.stream.mode,
    };
    this.adaptiveWidth = this.settings.width;
    this.adaptiveQuality = this.settings.jpegQuality;
  }

  // ---------------------------------------------------------------------------
  // Viewer management
  // ---------------------------------------------------------------------------

  addViewer(viewerId: string): void {
    const now = Date.now();
    const existed = this.viewers.has(viewerId);
    this.viewers.set(viewerId, now);
    this.noViewersSince = null;
    if (!existed) this.lastViewerPollAt = now;
    this.ensureSweepTimer();
    this.ensureStarted();
  }

  heartbeatViewer(viewerId: string): void {
    const now = Date.now();
    if (!this.viewers.has(viewerId)) {
      this.viewers.set(viewerId, now);
      this.noViewersSince = null;
    } else {
      this.viewers.set(viewerId, now);
    }
    this.ensureSweepTimer();
    if (!this.active && !this.starting) this.ensureStarted();
  }

  removeViewer(viewerId: string): void {
    if (!this.viewers.delete(viewerId)) return;
    if (this.viewers.size === 0) this.noViewersSince = Date.now();
  }

  /** Marks recent user/agent activity so capture runs at high FPS for 2 seconds. */
  noteActivity(): void {
    this.lastActivityAt = Date.now();
    this.flushPendingIfAllowed();
  }

  isActiveNow(now: number = Date.now()): boolean {
    return now - this.lastActivityAt <= ACTIVITY_HOLD_MS || now - this.lastViewerPollAt <= ACTIVITY_HOLD_MS;
  }

  // ---------------------------------------------------------------------------
  // Polling / subscriptions
  // ---------------------------------------------------------------------------

  async pollFrame(opts: {
    viewerId?: string;
    cursor?: number;
    waitMs?: number;
    signal?: AbortSignal;
  }): Promise<FramePollResult> {
    const { viewerId, cursor, signal } = opts;
    const waitMs = typeof opts.waitMs === "number" && Number.isFinite(opts.waitMs) ? Math.max(0, opts.waitMs) : 0;

    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Frame poll cancelled");
    }

    const now = Date.now();
    this.lastViewerPollAt = now;
    if (viewerId) {
      if (!this.viewers.has(viewerId)) this.noViewersSince = null;
      this.viewers.set(viewerId, now);
    }
    this.ensureSweepTimer();
    this.ensureStarted();

    const latest = this.latest;
    if (latest && cursor !== latest.seq) {
      return this.buildPollResult(false);
    }
    if (!latest && cursor !== undefined && cursor !== 0) {
      return this.buildPollResult(true);
    }
    if (waitMs <= 0) {
      return this.buildPollResult(true);
    }

    return new Promise<FramePollResult>((resolve, reject) => {
      const waiter: FrameWaiter = {
        cursor: cursor ?? latest?.seq ?? 0,
        settled: false,
        resolve,
        finish: () => {},
      };

      let timer: NodeJS.Timeout | null = null;
      let onAbort: (() => void) | null = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      };
      waiter.finish = (fn: () => void) => {
        if (waiter.settled) return;
        waiter.settled = true;
        cleanup();
        this.waiters.delete(waiter);
        fn();
      };

      timer = setTimeout(() => {
        waiter.finish(() => resolve(this.buildPollResult(true)));
      }, waitMs);
      if (signal) {
        onAbort = () => {
          waiter.finish(() => reject(new AndroidPanelError("OPERATION_CANCELLED", "Frame poll cancelled")));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.add(waiter);

      // Re-check in case a frame arrived synchronously before the waiter was registered.
      const current = this.latest;
      if (current && current.seq !== waiter.cursor) {
        waiter.finish(() => resolve(this.buildPollResult(false)));
      }
    });
  }

  subscribeFrames(cb: (frame: EncodedFrame) => void): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }

  getLatestFrame(): EncodedFrame | null {
    return this.latest;
  }

  getState(): FrameHubState {
    const now = Date.now();
    this.pruneFrameTimes(now);
    const state: FrameHubState = {
      active: this.active,
      starting: this.starting,
      targetFps: this.targetFpsNow(now),
      fps: this.computeFps(now),
      consecutiveFailures: this.consecutiveFailures,
    };
    const backend = this.sourceBackend ?? this.latest?.backend;
    if (backend) state.backend = backend;
    if (this.latest) {
      state.width = this.latest.width;
      state.height = this.latest.height;
      state.lastFrameAt = this.latest.capturedAt;
    }
    if (this.lastError !== undefined) state.lastError = this.lastError;
    return state;
  }

  // ---------------------------------------------------------------------------
  // Settings / lifecycle
  // ---------------------------------------------------------------------------

  async updateSettings(patch: FrameHubUpdateSettingsPatch): Promise<void> {
    const prev = this.settings;
    const next: FrameHubSettings = { ...prev };
    if (typeof patch.width === "number" && Number.isFinite(patch.width)) {
      let w = Math.max(240, Math.min(1080, Math.round(patch.width)));
      if (w % 2 !== 0) w -= 1;
      next.width = w;
    }
    if (typeof patch.jpegQuality === "number" && Number.isFinite(patch.jpegQuality)) {
      next.jpegQuality = Math.max(2, Math.min(20, Math.round(patch.jpegQuality)));
    }
    if (typeof patch.maxFps === "number" && Number.isFinite(patch.maxFps)) {
      next.maxFps = Math.max(1, Math.min(30, Math.round(patch.maxFps)));
    }
    if (patch.mode === "auto" || patch.mode === "mjpeg" || patch.mode === "screencap") {
      next.mode = patch.mode;
    }
    this.settings = next;

    const encoderChanged = next.width !== prev.width || next.jpegQuality !== prev.jpegQuality;
    const modeChanged = next.mode !== prev.mode;
    if (encoderChanged || modeChanged) {
      this.adaptiveWidth = next.width;
      this.adaptiveQuality = next.jpegQuality;
    }
    if (encoderChanged || modeChanged) {
      if (this.active || this.starting || this.source) {
        // Mode changes restart from the top preference; encoder changes keep the current backend.
        await this.restartCapture(!modeChanged);
      }
    } else {
      this.flushPendingIfAllowed();
    }
  }

  async restart(): Promise<void> {
    await this.restartCapture(false);
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.adaptiveTimer) {
      clearTimeout(this.adaptiveTimer);
      this.adaptiveTimer = null;
    }
    if (this.displayRestartTimer) {
      clearTimeout(this.displayRestartTimer);
      this.displayRestartTimer = null;
    }
    await this.stopCaptureInternal(true, true);
  }

  // ---------------------------------------------------------------------------
  // Tier selection and capture lifecycle
  // ---------------------------------------------------------------------------

  private getTiers(): FrameBackend[] {
    const tiers: FrameBackend[] = [];
    const hasFfmpeg = this.ffmpegPath !== undefined;
    const caps = this.ffmpegCaps;
    const canH264 = hasFfmpeg && caps.h264Decode && caps.mjpegEncode;
    const canRaw = hasFfmpeg && caps.rawvideoDemux && caps.mjpegEncode;
    const mode = this.settings.mode;
    if (mode === "auto" || mode === "mjpeg") {
      if (canH264) tiers.push("screenrecord");
      if (canRaw) tiers.push("screencap-ffmpeg");
    } else {
      if (canRaw) tiers.push("screencap-ffmpeg");
    }
    tiers.push("screencap-png");
    return tiers;
  }

  private createSource(tier: FrameBackend): FrameSource {
    const display = this.getDisplayFn();
    const mirror = computeEvenMirrorSize(display.width, display.height, this.adaptiveWidth);
    if (tier === "screenrecord") {
      return new ScreenrecordSource({
        adbPath: this.adbPath,
        serial: this.serial,
        ffmpegPath: this.ffmpegPath ?? "ffmpeg",
        width: mirror.width,
        height: mirror.height,
        fps: this.settings.maxFps,
        quality: this.adaptiveQuality,
      });
    }
    if (tier === "screencap-ffmpeg") {
      return new ScreencapFfmpegSource({
        adbPath: this.adbPath,
        serial: this.serial,
        ffmpegPath: this.ffmpegPath ?? "ffmpeg",
        outWidth: mirror.width,
        quality: this.adaptiveQuality,
        activeIntervalMs: 150,
        idleIntervalMs: 900,
        isActive: () => this.isActiveNow(),
      });
    }
    return new ScreencapPngSource({
      adbPath: this.adbPath,
      serial: this.serial,
      activeIntervalMs: 250,
      idleIntervalMs: 1000,
      isActive: () => this.isActiveNow(),
    });
  }

  private ensureStarted(): void {
    if (this.active || this.starting || this.source) return;
    void this.startFresh();
  }

  private async startFresh(): Promise<void> {
    if (this.active || this.starting || this.source) return;
    this.ensureSweepTimer();
    const gen = ++this.generation;
    this.starting = true;
    this.active = false;
    this.lastActivityAt = Date.now();
    if (this.viewers.size === 0 && this.noViewersSince === null) this.noViewersSince = Date.now();
    await this.launchTier(gen, 0);
  }

  private async launchTier(gen: number, tierIndex: number): Promise<void> {
    if (gen !== this.generation) return;
    const tiers = this.getTiers();
    if (tierIndex >= tiers.length) {
      this.active = false;
      this.starting = false;
      if (this.lastError === undefined) this.lastError = "No frame source available";
      return;
    }
    const tier = tiers[tierIndex];
    const old = this.source;
    this.source = null;
    if (old) {
      try {
        await old.stop();
      } catch {
        // Ignore source stop errors.
      }
    }
    if (gen !== this.generation) return;

    this.sourceTierIndex = tierIndex;
    let source: FrameSource;
    try {
      source = this.createSource(tier);
    } catch (err) {
      this.handleSourceError(
        gen,
        tier,
        null,
        err instanceof Error ? err : new Error(String(err)),
        { beforeFirstFrame: true },
      );
      return;
    }

    this.source = source;
    this.sourceBackend = tier;
    this.gotFrameOnBackend = false;
    this.startedDisplaySignature = this.displaySignature();
    this.starting = true;
    this.active = false;

    const emit = (frame: { bytes: Buffer; mime: "image/jpeg" | "image/png"; width: number; height: number }) => {
      this.handleSourceFrame(gen, tier, frame);
    };
    const onError = (err: Error, meta?: { beforeFirstFrame?: boolean; secureBlocked?: boolean }) => {
      this.handleSourceError(gen, tier, source, err, meta);
    };

    try {
      await source.start(emit, onError);
    } catch (err) {
      this.handleSourceError(
        gen,
        tier,
        source,
        err instanceof Error ? err : new Error(String(err)),
        { beforeFirstFrame: true },
      );
      return;
    }
    if (gen !== this.generation || this.source !== source) {
      try {
        await source.stop();
      } catch {
        // Ignore source stop errors.
      }
      return;
    }
    this.active = true;
    this.starting = false;
  }

  private async restartCapture(keepBackend: boolean): Promise<void> {
    const gen = ++this.generation;
    const prevBackend = keepBackend ? this.sourceBackend : null;
    this.active = false;
    this.starting = false;
    this.clearPublishTimer();
    this.pendingFrame = null;
    if (this.displayRestartTimer) {
      clearTimeout(this.displayRestartTimer);
      this.displayRestartTimer = null;
    }
    const old = this.source;
    this.source = null;
    if (old) {
      try {
        await old.stop();
      } catch {
        // Ignore source stop errors.
      }
    }
    if (gen !== this.generation) return;
    this.consecutiveFailures = 0;
    const tiers = this.getTiers();
    let tierIndex = 0;
    if (prevBackend) {
      const idx = tiers.indexOf(prevBackend);
      if (idx >= 0) tierIndex = idx;
    }
    this.starting = true;
    this.lastActivityAt = Date.now();
    if (this.viewers.size === 0 && this.noViewersSince === null) this.noViewersSince = Date.now();
    this.ensureSweepTimer();
    await this.launchTier(gen, tierIndex);
  }

  private async stopCaptureInternal(clearViewers: boolean, resolveWaiters: boolean): Promise<void> {
    this.generation++;
    this.active = false;
    this.starting = false;
    this.clearPublishTimer();
    this.pendingFrame = null;
    if (clearViewers) {
      this.viewers.clear();
      this.noViewersSince = null;
    }
    const old = this.source;
    this.source = null;
    if (resolveWaiters) {
      for (const waiter of Array.from(this.waiters)) {
        waiter.finish(() => waiter.resolve(this.buildPollResult(true)));
      }
    }
    if (old) {
      try {
        await old.stop();
      } catch {
        // Ignore source stop errors.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Frame handling: dedup, throttling, budget, publishing
  // ---------------------------------------------------------------------------

  private handleSourceFrame(
    gen: number,
    tier: FrameBackend,
    frame: { bytes: Buffer; mime: "image/jpeg" | "image/png"; width: number; height: number },
  ): void {
    if (gen !== this.generation) return;
    if (this.sourceBackend !== tier) return;

    this.gotFrameOnBackend = true;
    this.consecutiveFailures = 0;
    this.lastError = undefined;

    const now = Date.now();
    const display = this.getDisplayFn();
    const etag = createHash("sha256").update(frame.bytes).digest("hex").slice(0, 16);

    if (this.latest && this.latest.etag === etag && this.latest.mime === frame.mime) {
      if (this.pendingFrame) {
        this.pendingFrame = null;
        this.clearPublishTimer();
      }
      return;
    }
    if (this.pendingFrame && this.pendingFrame.etag === etag && this.pendingFrame.mime === frame.mime) {
      return;
    }

    const data: SourceFrameData = {
      bytes: frame.bytes,
      mime: frame.mime,
      width: frame.width,
      height: frame.height,
      etag,
      capturedAt: now,
      backend: tier,
      deviceWidth: display.width,
      deviceHeight: display.height,
      rotation: display.rotation,
    };

    if (frame.bytes.length > this.options.stream.maxFrameBytes) {
      this.triggerAdaptiveShrink(tier);
    }

    const sig = `${display.width}x${display.height}@${display.rotation}`;
    if (tier === "screenrecord" && this.startedDisplaySignature && sig !== this.startedDisplaySignature) {
      this.scheduleDisplayRestart();
    }

    const interval = this.publishIntervalMs(now);
    if (this.pendingFrame === null && now - this.lastPublishAt >= interval) {
      this.publishFrame(data);
    } else {
      this.pendingFrame = data;
      this.schedulePublish(now);
    }
  }

  private publishFrame(data: SourceFrameData): void {
    const seq = (this.latest?.seq ?? 0) + 1;
    const frame: EncodedFrame = {
      seq,
      etag: data.etag,
      mime: data.mime,
      bytes: data.bytes,
      width: data.width,
      height: data.height,
      deviceWidth: data.deviceWidth,
      deviceHeight: data.deviceHeight,
      rotation: data.rotation,
      capturedAt: data.capturedAt,
      backend: data.backend,
    };
    this.latest = frame;
    const now = Date.now();
    this.lastPublishAt = now;
    this.frameTimes.push(now);
    this.pruneFrameTimes(now);

    for (const waiter of Array.from(this.waiters)) {
      if (waiter.cursor !== frame.seq) {
        waiter.finish(() => waiter.resolve(this.buildPollResult(false)));
      }
    }
    for (const cb of Array.from(this.subscribers)) {
      try {
        cb(frame);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  private buildPollResult(unchanged: boolean): FramePollResult {
    const stream = this.getState();
    const latest = this.latest;
    if (!latest) {
      return { seq: 0, unchanged: true, stream };
    }
    if (unchanged) {
      return { seq: latest.seq, etag: latest.etag, unchanged: true, stream };
    }
    const frame: FramePayload = {
      seq: latest.seq,
      etag: latest.etag,
      mime: latest.mime,
      dataBase64: latest.bytes.toString("base64"),
      width: latest.width,
      height: latest.height,
      deviceWidth: latest.deviceWidth,
      deviceHeight: latest.deviceHeight,
      rotation: latest.rotation,
      capturedAt: latest.capturedAt,
      backend: latest.backend,
    };
    return { seq: latest.seq, etag: latest.etag, unchanged: false, frame, stream };
  }

  private targetFpsNow(now: number): number {
    const maxFps = this.settings.maxFps;
    if (this.isActiveNow(now)) return maxFps;
    return Math.max(1, Math.min(maxFps, this.options.stream.idleFps));
  }

  private publishIntervalMs(now: number): number {
    return 1000 / this.targetFpsNow(now);
  }

  private schedulePublish(now: number): void {
    if (this.publishTimer) return;
    const interval = this.publishIntervalMs(now);
    const wait = Math.max(1, Math.ceil(interval - (now - this.lastPublishAt)));
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      if (!this.pendingFrame) return;
      const now2 = Date.now();
      const interval2 = this.publishIntervalMs(now2);
      if (now2 - this.lastPublishAt >= interval2) {
        const frame = this.pendingFrame;
        this.pendingFrame = null;
        this.publishFrame(frame);
      } else {
        this.schedulePublish(now2);
      }
    }, wait);
    this.publishTimer.unref?.();
  }

  private flushPendingIfAllowed(): void {
    if (!this.pendingFrame) return;
    const now = Date.now();
    const interval = this.publishIntervalMs(now);
    if (now - this.lastPublishAt >= interval) {
      const frame = this.pendingFrame;
      this.pendingFrame = null;
      this.clearPublishTimer();
      this.publishFrame(frame);
    } else if (!this.publishTimer) {
      this.schedulePublish(now);
    }
  }

  private clearPublishTimer(): void {
    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
      this.publishTimer = null;
    }
  }

  private pruneFrameTimes(now: number): void {
    const cutoff = now - FPS_WINDOW_MS;
    while (this.frameTimes.length > 0 && this.frameTimes[0] < cutoff) {
      this.frameTimes.shift();
    }
  }

  private computeFps(now: number): number {
    this.pruneFrameTimes(now);
    if (this.frameTimes.length === 0) return 0;
    return Math.round((this.frameTimes.length / (FPS_WINDOW_MS / 1000)) * 10) / 10;
  }

  // ---------------------------------------------------------------------------
  // Dynamic frame budget shrinking
  // ---------------------------------------------------------------------------

  private triggerAdaptiveShrink(tier: FrameBackend): void {
    if (tier === "screencap-png") return;
    if (this.adaptiveTimer) return;
    let changed = false;
    if (this.adaptiveQuality < 20) {
      this.adaptiveQuality = Math.min(20, this.adaptiveQuality + 2);
      changed = true;
    } else if (this.adaptiveWidth > 240) {
      const nextWidth = Math.max(240, Math.floor((this.adaptiveWidth * 0.85) / 2) * 2);
      if (nextWidth < this.adaptiveWidth) {
        this.adaptiveWidth = nextWidth;
        changed = true;
      }
    }
    if (!changed) return;
    const gen = this.generation;
    this.adaptiveTimer = setTimeout(() => {
      this.adaptiveTimer = null;
      if (gen !== this.generation) return;
      if (!this.active && !this.starting && !this.source) return;
      void this.restartCapture(true).catch(() => {});
    }, 300);
    this.adaptiveTimer.unref?.();
  }

  // ---------------------------------------------------------------------------
  // Errors / fallback
  // ---------------------------------------------------------------------------

  private displaySignature(): string {
    try {
      const d = this.getDisplayFn();
      return `${d.width}x${d.height}@${d.rotation}`;
    } catch {
      return "";
    }
  }

  private scheduleDisplayRestart(): void {
    if (this.displayRestartTimer) return;
    const gen = this.generation;
    this.displayRestartTimer = setTimeout(() => {
      this.displayRestartTimer = null;
      if (gen !== this.generation) return;
      if (!this.active && !this.starting) return;
      void this.restartCapture(true).catch(() => {});
    }, 150);
    this.displayRestartTimer.unref?.();
  }

  private handleSourceError(
    gen: number,
    tier: FrameBackend,
    source: FrameSource | null,
    err: Error,
    meta?: { beforeFirstFrame?: boolean; secureBlocked?: boolean },
  ): void {
    if (gen !== this.generation) return;
    if (source && this.source !== source) return;

    const beforeFirst = meta?.beforeFirstFrame ?? !this.gotFrameOnBackend;
    const message = meta?.secureBlocked
      ? "Screen is secure or off (FLAG_SECURE); capture may be blocked"
      : err.message || `Frame source error (${tier})`;
    this.lastError = message;
    this.consecutiveFailures++;

    const tiers = this.getTiers();
    const currentIndex = this.sourceTierIndex;
    const nextIndex = currentIndex + 1;
    let shouldFallback = false;
    if (!this.gotFrameOnBackend && beforeFirst) shouldFallback = true;
    else if (this.consecutiveFailures >= 3) shouldFallback = true;

    if (shouldFallback && nextIndex < tiers.length) {
      const newGen = ++this.generation;
      this.consecutiveFailures = 0;
      this.active = false;
      this.starting = true;
      this.clearPublishTimer();
      this.pendingFrame = null;
      const old = this.source;
      this.source = null;
      void (async () => {
        if (old) {
          try {
            await old.stop();
          } catch {
            // Ignore source stop errors.
          }
        }
        if (newGen !== this.generation) return;
        await this.launchTier(newGen, nextIndex);
      })();
    }
  }

  // ---------------------------------------------------------------------------
  // Viewer sweep / idle stop
  // ---------------------------------------------------------------------------

  private ensureSweepTimer(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  private sweep(): void {
    const now = Date.now();
    for (const [viewerId, lastSeen] of Array.from(this.viewers.entries())) {
      if (now - lastSeen > VIEWER_TTL_MS) {
        this.viewers.delete(viewerId);
      }
    }
    if (this.viewers.size === 0) {
      if (this.noViewersSince === null) this.noViewersSince = now;
      if (
        (this.active || this.starting || this.source) &&
        now - this.noViewersSince >= this.options.stream.captureIdleStopMs
      ) {
        void this.stopCaptureInternal(false, true);
      }
    } else {
      this.noViewersSince = null;
    }

    this.flushPendingIfAllowed();

    if (!this.active && !this.starting && !this.source && this.waiters.size === 0 && this.viewers.size === 0) {
      if (this.sweepTimer) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
    }
  }
}
