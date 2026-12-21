import { createHash } from "node:crypto";
import type { ResolvedPluginOptions } from "../options.ts";
import type {
  DeviceConnection,
  EncodedFrame,
  FrameBackend,
  FrameHubState,
  FramePayload,
  FramePollResult,
  Rotation,
} from "../types.ts";
import { AndroidPanelError } from "../util/errors.ts";
import { computeMirrorSizeForDisplay } from "./ffmpeg.ts";
import {
  ScreenrecordSource,
  type FrameSource,
  type FrameSourceErrorMeta,
  type SourceFrame,
} from "./screenrecord-source.ts";
import { captureScreencapPosterFrame, ScreencapFfmpegSource, ScreencapPngSource } from "./screencap-source.ts";

export type StreamMode = "auto" | "mjpeg" | "screencap";

export interface FrameHubSettings {
  width: number;
  jpegQuality: number;
  maxFps: number;
  mode: StreamMode;
}

/** Result of a lightweight power/keyguard probe used to explain a stalled stream. */
export interface ScreenStateProbe {
  screenOn?: boolean;
  screenLocked?: boolean;
  lockSecure?: boolean;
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
  /** Device transport. Network/mDNS devices skip raw screencap (~10 MB per frame). */
  connection?: DeviceConnection;
  /** SurfaceFlinger display ID for `screencap -d`; read whenever a source starts. */
  getDisplayId?: () => string | undefined;
  /** Called when no frame arrives within 5 s, to tell "screen off" from "locked". */
  checkScreenState?: () => Promise<ScreenStateProbe | null>;
  /**
   * Called when capture reports that its display is gone or powered down (a
   * foldable switched panels, an external display was unplugged). It should
   * refresh whatever `getDisplay` / `getDisplayId` read; the hub then calls
   * `notifyDisplayChanged()` itself. Rate-limited to one call per second.
   * Without it the hub falls back to `checkScreenState`.
   */
  onDisplayLost?: () => void | Promise<void>;
  /** Environment for adb/ffmpeg child processes (see `buildSdkEnv`). */
  env?: NodeJS.ProcessEnv;
}

export interface FrameHubUpdateSettingsPatch {
  width?: number;
  jpegQuality?: number;
  maxFps?: number;
  mode?: StreamMode;
}

/** Internal capture tiers; two of them report the `screencap-ffmpeg` backend. */
type CaptureTier = "screenrecord" | "screencap-raw" | "screencap-png-jpeg" | "screencap-png";

const TIER_BACKEND: Readonly<Record<CaptureTier, FrameBackend>> = Object.freeze({
  screenrecord: "screenrecord",
  "screencap-raw": "screencap-ffmpeg",
  "screencap-png-jpeg": "screencap-ffmpeg",
  "screencap-png": "screencap-png",
});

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
  /** Called when a frame newer than `cursor` is published. */
  wake: () => void;
}

/** A screenrecord source being tried in the background while a screencap tier keeps the stream alive. */
interface RecoveryCandidate {
  source: FrameSource;
  /** Display signature the candidate was created for. */
  signature: string;
  timer: NodeJS.Timeout | null;
  /** Generation its callbacks forward to once it has been promoted; -1 before. */
  boundGen: number;
}

const VIEWER_TTL_MS = 30_000;
const ACTIVITY_HOLD_MS = 2000;
const FPS_WINDOW_MS = 2000;
const SWEEP_INTERVAL_MS = 1000;
const MAX_WAIT_MS = 10_000;
const FIRST_FRAME_TIMEOUT_MS = 5000;
const POSTER_SEED_DELAY_MS = 400;
const BLOCKED_RECHECK_MS = 2500;
/** Coalesces bursts of display updates (rotation changes several fields) into one restart. */
const DISPLAY_RESTART_DELAY_MS = 80;
/** screenrecord delivers pictures but ffmpeg decodes none: give up after this many 5 s checks. */
const DECODE_STALL_TICKS = 3;
/** A "display lost" report triggers at most one display re-probe per interval. */
const DISPLAY_REPROBE_MIN_INTERVAL_MS = 1000;
/** Consecutive "display lost" reports before screenrecord gives way to screencap. */
const DISPLAY_LOST_FALLBACK_COUNT = 3;

// Recovery from a screencap fallback back to screenrecord.
const RECOVERY_BASE_DELAY_MS = 30_000;
const RECOVERY_MAX_DELAY_MS = 5 * 60_000;
/** How long a background screenrecord probe may take to produce its first frame. */
const RECOVERY_PROBE_TIMEOUT_MS = 8000;

// Recovery of a frame budget shrink (see `triggerAdaptiveShrink`).
/** Frames at or below this share of `maxFrameBytes` leave room for one step back up. */
const ADAPTIVE_COMFORT_RATIO = 0.55;
const ADAPTIVE_RECOVER_HOLD_MS = 10_000;
const ADAPTIVE_RECOVER_HOLD_MAX_MS = 5 * 60_000;
/** While the user is interacting a restart is visible, so wait this much longer. */
const ADAPTIVE_RECOVER_ACTIVE_FACTOR = 6;
/** A shrink this soon after a recovery means the recovery was wrong: back off. */
const ADAPTIVE_RECOVER_UNDO_WINDOW_MS = 60_000;

export const STREAM_BLOCKED_CODE = "STREAM_BLOCKED_SECURE_OR_SCREEN_OFF";
export const SCREEN_OFF_MESSAGE = "Device screen is off — tap Wake";
export const SCREEN_LOCKED_MESSAGE = "Device is locked — unlock on phone";
const SECURE_BLOCKED_MESSAGE = "Screen is secure or off (FLAG_SECURE); capture may be blocked";

function blockedMessage(probe: ScreenStateProbe | null | undefined): string | undefined {
  if (!probe) return undefined;
  if (probe.screenOn === false) return SCREEN_OFF_MESSAGE;
  if (probe.screenLocked === true) return SCREEN_LOCKED_MESSAGE;
  return undefined;
}

/**
 * Owns live frame capture for a single server-side device. Handles automatic
 * tiered backend selection/fallback, deduplication, adaptive throttling,
 * dynamic frame budget shrinking, viewer lifecycle, and long-poll frame waiters.
 */
export class FrameHub {
  readonly deviceId: string;
  readonly serial: string;

  private readonly adbPath: string;
  private readonly ffmpegPath: string | undefined;
  private readonly ffmpegCaps: { h264Decode: boolean; mjpegEncode: boolean; rawvideoDemux: boolean };
  private readonly getDisplayFn: () => { width: number; height: number; rotation: Rotation };
  private readonly getDisplayIdFn: (() => string | undefined) | undefined;
  private readonly checkScreenStateFn: (() => Promise<ScreenStateProbe | null>) | undefined;
  private readonly onDisplayLostFn: (() => void | Promise<void>) | undefined;
  private readonly options: ResolvedPluginOptions;
  private readonly isNetwork: boolean;
  private readonly env: NodeJS.ProcessEnv | undefined;

  private settings: FrameHubSettings;
  private adaptiveWidth: number;
  private adaptiveQuality: number;
  /** Since when every frame has been comfortably inside the byte budget (null: not currently). */
  private adaptiveComfortSince: number | null = null;
  private adaptiveRecoverHoldMs = ADAPTIVE_RECOVER_HOLD_MS;
  private adaptiveLastRecoveryAt = 0;

  private latest: EncodedFrame | null = null;
  /** Display signature `latest` was captured for; a frame of another geometry is not "current". */
  private latestSignature = "";
  private pendingFrame: SourceFrameData | null = null;
  private publishTimer: NodeJS.Timeout | null = null;
  /** When `publishTimer` fires (ms epoch); lets a raised frame rate pull it forward. */
  private publishTimerDueAt = 0;
  private lastPublishAt = 0;
  private frameTimes: number[] = [];

  private source: FrameSource | null = null;
  private sourceBackend: FrameBackend | null = null;
  private sourceTier: CaptureTier | null = null;
  private sourceTierIndex = -1;
  private active = false;
  private starting = false;
  private disposed = false;
  private generation = 0;
  private lastError: string | undefined;
  private lastErrorKind: "error" | "blocked" | undefined;
  private lastErrorCode: string | undefined;
  private consecutiveFailures = 0;
  private gotFrameOnBackend = false;
  private startedDisplaySignature = "";
  /** 5 s checks in a row where screenrecord delivered pictures but nothing was decoded. */
  private decodeStallTicks = 0;
  /** First-frame checks that found screenrecord healthy but silent (static screen). */
  private quietChecks = 0;
  private displayLostCount = 0;
  private displayReprobeInFlight = false;
  private lastDisplayReprobeAt = 0;

  /**
   * The screencap tier capture fell back to while screenrecord is the preferred
   * tier, or null. Falling back is never permanent: a background screenrecord
   * probe (`recoveryCandidate`) runs next to the fallback and takes over on its
   * first frame. Remembered across idle stops so the next start shows a frame
   * from the fallback at once instead of waiting on screenrecord again.
   */
  private demotedTier: CaptureTier | null = null;
  private recoveryDueAt = 0;
  private recoveryDelayMs = RECOVERY_BASE_DELAY_MS;
  private recoveryCandidate: RecoveryCandidate | null = null;
  private recoveryTeardown: Promise<void> = Promise.resolve();

  private awaitingFirstFrame = false;
  private firstFrameTimer: NodeJS.Timeout | null = null;
  private posterTimer: NodeJS.Timeout | null = null;
  private posterAbort: AbortController | null = null;
  private blockedCheckInFlight = false;
  private lastBlockedCheckAt = 0;

  private readonly viewers = new Map<string, number>();
  /** Last time each RPC viewer received a frame (remoteMaxFps throttle). */
  private readonly rpcSentAt = new Map<string, number>();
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
    this.getDisplayIdFn = config.getDisplayId;
    this.checkScreenStateFn = config.checkScreenState;
    this.onDisplayLostFn = config.onDisplayLost;
    this.options = config.options;
    this.isNetwork = config.connection === "network" || config.connection === "mdns";
    this.env = config.env;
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
    if (this.disposed) return;
    const now = Date.now();
    const existed = this.viewers.has(viewerId);
    this.viewers.set(viewerId, now);
    this.noViewersSince = null;
    if (!existed) this.lastViewerPollAt = now;
    this.ensureSweepTimer();
    this.ensureStarted();
  }

  heartbeatViewer(viewerId: string): void {
    if (this.disposed) return;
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
    this.rpcSentAt.delete(viewerId);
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
    const waitMs =
      typeof opts.waitMs === "number" && Number.isFinite(opts.waitMs)
        ? Math.max(0, Math.min(MAX_WAIT_MS, opts.waitMs))
        : 0;

    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Frame poll cancelled");
    }
    if (this.disposed) {
      return this.buildPollResult(true);
    }

    const now = Date.now();
    this.lastViewerPollAt = now;
    if (viewerId) {
      if (!this.viewers.has(viewerId)) this.noViewersSince = null;
      this.viewers.set(viewerId, now);
    }
    this.ensureSweepTimer();
    this.ensureStarted();
    // This poll made the hub "active": a frame parked for the idle frame rate is due now.
    this.flushPendingIfAllowed();

    const latest = this.latest;
    const notBefore = this.rpcNotBefore(viewerId);
    let waiterCursor = cursor ?? latest?.seq ?? 0;
    if (latest && cursor !== latest.seq) {
      if (waitMs <= 0 || now >= notBefore) {
        this.markRpcSent(viewerId);
        return this.buildPollResult(false);
      }
      // Too soon for this viewer's remoteMaxFps budget: wait, then deliver the latest frame.
      waiterCursor = cursor ?? -1;
    } else {
      if (!latest && cursor !== undefined && cursor !== 0) {
        return this.buildPollResult(true);
      }
      if (waitMs <= 0) {
        return this.buildPollResult(true);
      }
    }

    return new Promise<FramePollResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      let throttleTimer: NodeJS.Timeout | null = null;
      let onAbort: (() => void) | null = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (throttleTimer) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      };
      const waiter: FrameWaiter = {
        cursor: waiterCursor,
        settled: false,
        resolve,
        finish: () => {},
        wake: () => {},
      };
      waiter.finish = (fn: () => void) => {
        if (waiter.settled) return;
        waiter.settled = true;
        cleanup();
        this.waiters.delete(waiter);
        fn();
      };
      const deliver = () => {
        waiter.finish(() => {
          const current = this.latest;
          const unchanged = !current || current.seq === waiter.cursor;
          if (!unchanged) this.markRpcSent(viewerId);
          resolve(this.buildPollResult(unchanged));
        });
      };
      waiter.wake = () => {
        if (waiter.settled) return;
        const delayMs = notBefore - Date.now();
        if (delayMs <= 0) {
          deliver();
          return;
        }
        if (!throttleTimer) {
          throttleTimer = setTimeout(deliver, delayMs);
          throttleTimer.unref?.();
        }
      };

      timer = setTimeout(deliver, waitMs);
      timer.unref?.();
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
        waiter.wake();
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

  /** Machine-readable code for the current `lastError`, when it has one. */
  getLastErrorCode(): string | undefined {
    return this.lastErrorCode;
  }

  getState(): FrameHubState {
    const now = Date.now();
    this.pruneFrameTimes(now);
    const state: FrameHubState & { lastErrorCode?: string } = {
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
    if (this.lastError !== undefined && this.lastErrorCode !== undefined) state.lastErrorCode = this.lastErrorCode;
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
      this.adaptiveComfortSince = null;
      this.adaptiveRecoverHoldMs = ADAPTIVE_RECOVER_HOLD_MS;
      this.adaptiveLastRecoveryAt = 0;
    }
    if (this.disposed) return;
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
    if (this.disposed) return;
    await this.restartCapture(false);
  }

  /**
   * Tells the hub that what `getDisplay` / `getDisplayId` return has changed:
   * rotation, a size override, or a different active panel after a fold or
   * unfold. Cheap and safe to call on every display poll.
   *
   * - A running capture whose geometry or display ID no longer matches is
   *   restarted on its current tier (calls within ~80 ms coalesce).
   * - If capture had fallen back from screenrecord, screenrecord is tried again
   *   right away instead of at the next scheduled recovery.
   *
   * Unlike `restart()` it does nothing when the display is unchanged and
   * screenrecord is already in use.
   */
  notifyDisplayChanged(): void {
    if (this.disposed) return;
    // Whatever broke screenrecord may have gone with the old display.
    this.displayLostCount = 0;
    if (this.demotedTier) {
      this.recoveryDelayMs = RECOVERY_BASE_DELAY_MS;
      this.recoveryDueAt = Date.now();
    }
    if (!this.active && !this.starting && !this.source) return;
    if (this.displaySignature() !== this.startedDisplaySignature) {
      this.scheduleDisplayRestart();
      return;
    }
    this.maybeRecoverScreenrecord(Date.now());
  }

  /** Stops capture for good: later viewers/polls never restart this hub. */
  async stop(): Promise<void> {
    this.disposed = true;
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
    this.clearFirstFrameTimer();
    this.cancelPosterSeed();
    this.rpcSentAt.clear();
    await this.stopCaptureInternal(true, true);
  }

  // ---------------------------------------------------------------------------
  // Tier selection and capture lifecycle
  // ---------------------------------------------------------------------------

  private getTiers(): CaptureTier[] {
    const tiers: CaptureTier[] = [];
    const hasFfmpeg = this.ffmpegPath !== undefined;
    const caps = this.ffmpegCaps;
    const canH264 = hasFfmpeg && caps.h264Decode && caps.mjpegEncode;
    // Raw frames are ~10 MB each; never pull them over Wi-Fi/mDNS transports.
    const canRaw = hasFfmpeg && caps.rawvideoDemux && caps.mjpegEncode && !this.isNetwork;
    const canPngJpeg = hasFfmpeg && caps.mjpegEncode;
    const mode = this.settings.mode;
    if ((mode === "auto" || mode === "mjpeg") && canH264) tiers.push("screenrecord");
    if (canRaw) tiers.push("screencap-raw");
    if (canPngJpeg) tiers.push("screencap-png-jpeg");
    tiers.push("screencap-png");
    return tiers;
  }

  private currentDisplayId(): string | undefined {
    try {
      const id = this.getDisplayIdFn?.();
      return typeof id === "string" && id.length > 0 ? id : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Output size for the current display. Keyed on the display's short edge so
   * portrait, landscape and both panels of a foldable get the same pixel
   * density (`adaptiveWidth` is the configured width after budget shrinking).
   */
  private mirrorSize(): { width: number; height: number } {
    const display = this.getDisplayFn();
    return computeMirrorSizeForDisplay(display.width, display.height, this.adaptiveWidth);
  }

  private createSource(tier: CaptureTier): FrameSource {
    const display = this.getDisplayFn();
    const mirror = computeMirrorSizeForDisplay(display.width, display.height, this.adaptiveWidth);
    const displayId = this.currentDisplayId();
    const env = this.env ? { env: this.env } : {};
    const ffmpegPath = this.ffmpegPath ?? "ffmpeg";
    if (tier === "screenrecord") {
      return new ScreenrecordSource({
        adbPath: this.adbPath,
        serial: this.serial,
        ffmpegPath,
        width: mirror.width,
        height: mirror.height,
        displayWidth: display.width,
        displayHeight: display.height,
        fps: this.settings.maxFps,
        quality: this.adaptiveQuality,
        ...(displayId ? { displayId } : {}),
        ...env,
      });
    }
    if (tier === "screencap-raw") {
      return new ScreencapFfmpegSource({
        adbPath: this.adbPath,
        serial: this.serial,
        ffmpegPath,
        outWidth: mirror.width,
        quality: this.adaptiveQuality,
        activeIntervalMs: 150,
        idleIntervalMs: 900,
        isActive: () => this.isActiveNow(),
        ...(displayId ? { displayId } : {}),
        ...env,
      });
    }
    return new ScreencapPngSource({
      adbPath: this.adbPath,
      serial: this.serial,
      activeIntervalMs: 250,
      idleIntervalMs: 1000,
      isActive: () => this.isActiveNow(),
      ...(displayId ? { displayId } : {}),
      ...env,
      ...(tier === "screencap-png-jpeg"
        ? { transcode: { ffmpegPath, outWidth: mirror.width, quality: this.adaptiveQuality } }
        : {}),
    });
  }

  private ensureStarted(): void {
    if (this.disposed) return;
    if (this.active || this.starting || this.source) return;
    void this.startFresh();
  }

  private async startFresh(): Promise<void> {
    if (this.disposed) return;
    if (this.active || this.starting || this.source) return;
    this.ensureSweepTimer();
    const gen = ++this.generation;
    this.starting = true;
    this.active = false;
    this.lastActivityAt = Date.now();
    if (this.viewers.size === 0 && this.noViewersSince === null) this.noViewersSince = Date.now();
    this.armFirstFrameTimer();
    // screenrecord had given way to a screencap tier when capture last stopped:
    // show a frame from that tier at once and try screenrecord next to it.
    let tierIndex = 0;
    if (this.demotedTier) {
      const tiers = this.getTiers();
      const index = tiers.indexOf(this.demotedTier);
      if (tiers[0] === "screenrecord" && index > 0) {
        tierIndex = index;
        this.recoveryDueAt = Date.now();
      } else {
        this.clearDemotion();
      }
    }
    await this.launchTier(gen, tierIndex);
    if (gen === this.generation) this.maybeRecoverScreenrecord(Date.now());
  }

  private async launchTier(gen: number, tierIndex: number): Promise<void> {
    if (gen !== this.generation || this.disposed) return;
    const tiers = this.getTiers();
    if (tierIndex >= tiers.length) {
      this.active = false;
      this.starting = false;
      if (this.lastError === undefined) this.lastError = "No frame source available";
      return;
    }
    const tier = tiers[tierIndex]!;
    // A background screenrecord probe belongs to the capture being replaced.
    this.cancelRecoveryCandidate();
    const old = this.source;
    this.source = null;
    if (old) {
      try {
        await old.stop();
      } catch {
        // Ignore source stop errors.
      }
    }
    if (tier === "screenrecord") {
      // Never run two screenrecord sessions at once: wait for a probe to exit.
      await this.recoveryTeardown;
    }
    if (gen !== this.generation || this.disposed) return;

    if (tiers[0] === "screenrecord" && tier !== "screenrecord") {
      if (!this.demotedTier) {
        this.recoveryDelayMs = RECOVERY_BASE_DELAY_MS;
        this.recoveryDueAt = Date.now() + this.recoveryDelayMs;
      }
      this.demotedTier = tier;
    } else {
      this.clearDemotion();
    }
    this.decodeStallTicks = 0;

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
    this.sourceTier = tier;
    this.sourceBackend = TIER_BACKEND[tier];
    this.gotFrameOnBackend = false;
    this.startedDisplaySignature = this.displaySignature();
    this.starting = true;
    this.active = false;

    const emit = (frame: SourceFrame) => {
      this.handleSourceFrame(gen, tier, frame);
    };
    const onError = (err: Error, meta?: FrameSourceErrorMeta) => {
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
    if (gen !== this.generation || this.source !== source || this.disposed) {
      try {
        await source.stop();
      } catch {
        // Ignore source stop errors.
      }
      return;
    }
    this.active = true;
    this.starting = false;
    if (tier === "screenrecord" && !this.hasCurrentFrame()) {
      this.schedulePosterSeed(gen);
    }
  }

  /** True when `latest` shows the display as it is now (not a pre-rotation / pre-fold frame). */
  private hasCurrentFrame(): boolean {
    return this.latest !== null && this.latestSignature === this.displaySignature();
  }

  private async restartCapture(keepBackend: boolean): Promise<void> {
    if (this.disposed) return;
    const gen = ++this.generation;
    const prevTier = keepBackend ? this.sourceTier : null;
    this.active = false;
    this.starting = false;
    this.clearPublishTimer();
    this.cancelPosterSeed();
    this.cancelRecoveryCandidate();
    this.pendingFrame = null;
    if (this.displayRestartTimer) {
      clearTimeout(this.displayRestartTimer);
      this.displayRestartTimer = null;
    }
    // A full restart starts over from the preferred tier.
    if (!keepBackend) this.clearDemotion();
    const old = this.source;
    this.source = null;
    if (old) {
      try {
        await old.stop();
      } catch {
        // Ignore source stop errors.
      }
    }
    if (gen !== this.generation || this.disposed) return;
    this.consecutiveFailures = 0;
    this.displayLostCount = 0;
    const tiers = this.getTiers();
    let tierIndex = 0;
    if (prevTier) {
      const idx = tiers.indexOf(prevTier);
      if (idx >= 0) tierIndex = idx;
    }
    this.starting = true;
    this.lastActivityAt = Date.now();
    if (this.viewers.size === 0 && this.noViewersSince === null) this.noViewersSince = Date.now();
    this.ensureSweepTimer();
    this.armFirstFrameTimer();
    await this.launchTier(gen, tierIndex);
    if (gen === this.generation) this.maybeRecoverScreenrecord(Date.now());
  }

  private async stopCaptureInternal(clearViewers: boolean, resolveWaiters: boolean): Promise<void> {
    this.generation++;
    this.active = false;
    this.starting = false;
    this.clearPublishTimer();
    this.clearFirstFrameTimer();
    this.cancelPosterSeed();
    this.cancelRecoveryCandidate();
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
    await this.recoveryTeardown;
  }

  // ---------------------------------------------------------------------------
  // First-frame watchdog: explain a silent stream (screen off / locked)
  // ---------------------------------------------------------------------------

  private armFirstFrameTimer(): void {
    this.awaitingFirstFrame = true;
    this.quietChecks = 0;
    this.clearFirstFrameTimer();
    if (this.disposed) return;
    this.firstFrameTimer = setTimeout(() => {
      this.firstFrameTimer = null;
      void this.onFirstFrameTimeout();
    }, FIRST_FRAME_TIMEOUT_MS);
    this.firstFrameTimer.unref?.();
  }

  private clearFirstFrameTimer(): void {
    if (this.firstFrameTimer) {
      clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = null;
    }
  }

  /**
   * Seeds one screencap frame when screenrecord has not delivered its first
   * frame after 400 ms. Also used after a rotation or fold, where the frame on
   * screen still shows the old geometry.
   */
  private schedulePosterSeed(gen: number): void {
    this.cancelPosterSeed();
    if (this.disposed || this.hasCurrentFrame()) return;
    this.posterTimer = setTimeout(() => {
      this.posterTimer = null;
      if (gen !== this.generation || this.disposed || this.gotFrameOnBackend || this.hasCurrentFrame()) return;
      if (this.sourceTier !== "screenrecord") return;
      void this.captureAndPublishPoster(gen);
    }, POSTER_SEED_DELAY_MS);
    this.posterTimer.unref?.();
  }

  private cancelPosterSeed(): void {
    if (this.posterTimer) {
      clearTimeout(this.posterTimer);
      this.posterTimer = null;
    }
    if (this.posterAbort) {
      try {
        this.posterAbort.abort();
      } catch {
        // Ignore abort errors.
      }
      this.posterAbort = null;
    }
  }

  private async captureAndPublishPoster(gen: number): Promise<void> {
    if (gen !== this.generation || this.disposed || this.gotFrameOnBackend || this.hasCurrentFrame()) return;
    const controller = new AbortController();
    this.posterAbort = controller;
    try {
      const signature = this.displaySignature();
      const mirror = this.mirrorSize();
      const displayId = this.currentDisplayId();
      const canJpeg = this.ffmpegPath !== undefined && this.ffmpegCaps.mjpegEncode;
      const frame = await captureScreencapPosterFrame({
        adbPath: this.adbPath,
        serial: this.serial,
        ...(displayId ? { displayId } : {}),
        ...(this.env ? { env: this.env } : {}),
        timeoutMs: 4000,
        signal: controller.signal,
        ...(canJpeg && this.ffmpegPath
          ? { transcode: { ffmpegPath: this.ffmpegPath, outWidth: mirror.width, quality: this.adaptiveQuality } }
          : {}),
      });
      if (!frame || gen !== this.generation || this.disposed || this.gotFrameOnBackend || this.hasCurrentFrame()) return;
      // The display changed while the screenshot was taken: it shows neither geometry reliably.
      if (signature !== this.displaySignature()) return;
      const now = Date.now();
      const latestDisplay = this.getDisplayFn();
      const etag = createHash("sha256").update(frame.bytes).digest("hex").slice(0, 16);
      this.publishFrame({
        bytes: frame.bytes,
        mime: frame.mime,
        width: frame.width,
        height: frame.height,
        etag,
        capturedAt: now,
        backend: frame.mime === "image/jpeg" ? "screencap-ffmpeg" : "screencap-png",
        deviceWidth: latestDisplay.width,
        deviceHeight: latestDisplay.height,
        rotation: latestDisplay.rotation,
      });
    } catch {
      // Poster capture is best-effort; screenrecord and fallback handle errors.
    } finally {
      if (this.posterAbort === controller) this.posterAbort = null;
    }
  }

  private async onFirstFrameTimeout(): Promise<void> {
    if (this.disposed || !this.awaitingFirstFrame) return;
    if (!this.active && !this.starting && !this.source) return;
    const gen = this.generation;
    const probe = await this.probeScreenState();
    if (this.disposed || !this.awaitingFirstFrame || gen !== this.generation) return;
    if (!this.active && !this.starting && !this.source) return;
    const message = blockedMessage(probe);
    let recheckMs = FIRST_FRAME_TIMEOUT_MS;
    if (message) {
      // Screen off or locked: no frames are expected. Keep the source (it
      // resumes by itself when the screen wakes) and explain the silence.
      this.setBlockedError(message);
      this.decodeStallTicks = 0;
    } else {
      if (probe && this.hasScreenStateHint()) {
        // The screen is usable again; keep waiting for frames without a stale hint.
        this.clearLastError();
        this.nudgeScreenrecordRecovery();
      }
      const tiers = this.getTiers();
      const nextIndex = this.sourceTierIndex + 1;
      let stalled = false;
      if (this.sourceTier === "screenrecord" && !this.gotFrameOnBackend) {
        const silence = this.screenrecordSilence();
        if (silence === "undecodable") this.decodeStallTicks++;
        else this.decodeStallTicks = 0;
        stalled = silence === "dead" || this.decodeStallTicks >= DECODE_STALL_TICKS;
        if (silence === "quiet") {
          // Healthy and waiting for the screen to change: check less and less often.
          this.quietChecks++;
          recheckMs = Math.min(30_000, FIRST_FRAME_TIMEOUT_MS * Math.pow(2, Math.min(this.quietChecks, 3)));
        }
      }
      if (stalled && nextIndex < tiers.length) {
        this.cancelPosterSeed();
        const newGen = ++this.generation;
        this.consecutiveFailures = 0;
        this.active = false;
        this.starting = true;
        this.clearPublishTimer();
        this.pendingFrame = null;
        const old = this.source;
        this.source = null;
        if (old) {
          try {
            await old.stop();
          } catch {
            // Ignore source stop errors.
          }
        }
        if (newGen !== this.generation || this.disposed) return;
        this.armFirstFrameTimer();
        await this.launchTier(newGen, nextIndex);
        return;
      }
    }
    // Keep re-checking until the first frame arrives.
    if (!this.firstFrameTimer) {
      this.firstFrameTimer = setTimeout(() => {
        this.firstFrameTimer = null;
        void this.onFirstFrameTimeout();
      }, recheckMs);
      this.firstFrameTimer.unref?.();
    }
  }

  /**
   * Why a screenrecord session has produced no frame, 5 s in with the screen on
   * and unlocked. Silence alone is not a failure: a static screen legitimately
   * produces nothing after the first picture.
   *
   * - `dead`: no encoded bytes at all, the recording never started. Fall back.
   * - `quiet`: only codec configuration so far. The encoder is up and waits for
   *   the screen to change (the poster frame covers the static screen). Keep it.
   * - `undecodable`: pictures arrived but ffmpeg decoded none. Fall back once
   *   that has held for three checks in a row.
   */
  private screenrecordSilence(): "dead" | "quiet" | "undecodable" {
    const health = this.source?.health?.();
    if (!health || health.videoBytes <= 0) return "dead";
    if (health.pictures <= 0 || health.frames > 0) return "quiet";
    return "undecodable";
  }

  private hasScreenStateHint(): boolean {
    return (
      this.lastErrorKind === "blocked" &&
      (this.lastError === SCREEN_OFF_MESSAGE || this.lastError === SCREEN_LOCKED_MESSAGE)
    );
  }

  private async probeScreenState(): Promise<ScreenStateProbe | null> {
    const fn = this.checkScreenStateFn;
    if (!fn) return null;
    try {
      return (await fn()) ?? null;
    } catch {
      return null;
    }
  }

  private setBlockedError(message: string): void {
    this.lastError = message;
    this.lastErrorKind = "blocked";
    this.lastErrorCode = STREAM_BLOCKED_CODE;
  }

  private clearLastError(): void {
    this.lastError = undefined;
    this.lastErrorKind = undefined;
    this.lastErrorCode = undefined;
  }

  /**
   * Frames arrived. Ordinary errors clear right away; a blocked/degraded error
   * only clears once the device confirms the screen is on and unlocked (frames
   * captured while it is off or locked are not "real" frames).
   */
  private clearErrorOnFrame(): void {
    if (this.lastError === undefined) return;
    if (this.lastErrorKind !== "blocked" || !this.checkScreenStateFn) {
      this.clearLastError();
      return;
    }
    const now = Date.now();
    if (this.blockedCheckInFlight || now - this.lastBlockedCheckAt < BLOCKED_RECHECK_MS) return;
    this.blockedCheckInFlight = true;
    this.lastBlockedCheckAt = now;
    void this.probeScreenState().then((probe) => {
      this.blockedCheckInFlight = false;
      if (this.disposed || this.lastErrorKind !== "blocked") return;
      const message = blockedMessage(probe);
      if (message) {
        this.setBlockedError(message);
        return;
      }
      const screenWoke = this.hasScreenStateHint();
      this.clearLastError();
      // The screen came back on: screenrecord can work again.
      if (screenWoke) this.nudgeScreenrecordRecovery();
    });
  }

  // ---------------------------------------------------------------------------
  // Frame handling: dedup, throttling, budget, publishing
  // ---------------------------------------------------------------------------

  private handleSourceFrame(gen: number, tier: CaptureTier, frame: SourceFrame): void {
    if (gen !== this.generation || this.disposed) return;
    if (this.sourceTier !== tier) return;

    if (this.startedDisplaySignature && this.displaySignature() !== this.startedDisplaySignature) {
      // The display rotated, resized or switched panel since this source
      // started: restart it for the new geometry.
      this.scheduleDisplayRestart();
      // A screenrecord stream keeps its original size and letterboxes the new
      // content inside it; published with the new geometry it would be shown
      // distorted and map touches to the wrong place. (screencap frames always
      // have the display's current shape, only at the old scale.)
      if (tier === "screenrecord") return;
    }

    this.gotFrameOnBackend = true;
    this.consecutiveFailures = 0;
    this.displayLostCount = 0;
    this.decodeStallTicks = 0;
    this.cancelPosterSeed();
    if (this.awaitingFirstFrame) {
      this.awaitingFirstFrame = false;
      this.clearFirstFrameTimer();
    }
    this.clearErrorOnFrame();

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

    // Frame budget: oversized JPEGs shrink the encoder; while a smaller encoder
    // restarts they are dropped (the first frame is always shown).
    const maxFrameBytes = this.options.stream.maxFrameBytes;
    if (frame.bytes.length > maxFrameBytes) {
      this.adaptiveComfortSince = null;
      const shrinking = this.triggerAdaptiveShrink(tier);
      if (shrinking && this.latest) return;
    } else if (frame.bytes.length > maxFrameBytes * ADAPTIVE_COMFORT_RATIO) {
      // Fits, but one step up in size or quality would not.
      this.adaptiveComfortSince = null;
    } else if (this.adaptiveComfortSince === null) {
      this.adaptiveComfortSince = now;
    }

    const backend = TIER_BACKEND[tier];
    const data: SourceFrameData = {
      bytes: frame.bytes,
      mime: frame.mime,
      width: frame.width,
      height: frame.height,
      etag,
      capturedAt: now,
      backend,
      deviceWidth: display.width,
      deviceHeight: display.height,
      rotation: display.rotation,
    };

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
    this.latestSignature = this.displaySignature();
    const now = Date.now();
    this.lastPublishAt = now;
    this.frameTimes.push(now);
    this.pruneFrameTimes(now);
    // A pushed frame is a consumed frame. RPC viewers show interest by polling
    // again; push (WebSocket) subscribers never poll, so without this the hub
    // would drop to the idle frame rate two seconds after they connect and
    // stay there, however much the screen changes.
    if (this.subscribers.size > 0) this.lastViewerPollAt = now;

    for (const waiter of Array.from(this.waiters)) {
      if (waiter.cursor !== frame.seq) waiter.wake();
    }
    for (const cb of Array.from(this.subscribers)) {
      try {
        cb(frame);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  private rpcNotBefore(viewerId: string | undefined): number {
    if (!viewerId) return 0;
    const last = this.rpcSentAt.get(viewerId);
    if (last === undefined) return 0;
    const remoteFps = Math.max(1, this.options.stream.remoteMaxFps || 1);
    return last + Math.floor(1000 / remoteFps);
  }

  private markRpcSent(viewerId: string | undefined): void {
    if (viewerId) this.rpcSentAt.set(viewerId, Date.now());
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

  /**
   * Frame rate cap right now. The idle rate exists to keep screencap polling
   * cheap while nobody interacts; it never applies to screenrecord, which only
   * emits a frame when the screen actually changed (an idle cap there would
   * just hold the first frames of new motion back by up to a second).
   */
  private targetFpsNow(now: number): number {
    const maxFps = this.settings.maxFps;
    if (this.sourceTier === "screenrecord" || this.isActiveNow(now)) return maxFps;
    return Math.max(1, Math.min(maxFps, this.options.stream.idleFps));
  }

  private publishIntervalMs(now: number): number {
    return 1000 / this.targetFpsNow(now);
  }

  private schedulePublish(now: number): void {
    const interval = this.publishIntervalMs(now);
    const wait = Math.max(1, Math.ceil(interval - (now - this.lastPublishAt)));
    const dueAt = now + wait;
    if (this.publishTimer) {
      // A timer armed under the idle rate would hold the pending frame for up
      // to a second after the rate went back up: pull it forward.
      if (this.publishTimerDueAt <= dueAt + 1) return;
      clearTimeout(this.publishTimer);
      this.publishTimer = null;
    }
    this.publishTimerDueAt = dueAt;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      this.publishTimerDueAt = 0;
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
    } else {
      // Arms the timer, or pulls an existing one forward if the rate went up.
      this.schedulePublish(now);
    }
  }

  private clearPublishTimer(): void {
    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
      this.publishTimer = null;
    }
    this.publishTimerDueAt = 0;
  }

  private pruneFrameTimes(now: number): void {
    const cutoff = now - FPS_WINDOW_MS;
    while (this.frameTimes.length > 0 && this.frameTimes[0]! < cutoff) {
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

  /**
   * Lowers JPEG quality, then width, and restarts the current tier (including
   * the PNG->JPEG transcode tier). Returns true while a smaller encoder is
   * pending, false when nothing can shrink further (plain PNG, minimum size).
   */
  private triggerAdaptiveShrink(tier: CaptureTier): boolean {
    if (tier === "screencap-png") return false;
    if (this.adaptiveTimer) return true;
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
    if (!changed) return false;
    // A shrink right after a recovery undoes it: this content does not fit the
    // larger settings, so wait twice as long before trying again.
    const now = Date.now();
    if (this.adaptiveLastRecoveryAt > 0 && now - this.adaptiveLastRecoveryAt < ADAPTIVE_RECOVER_UNDO_WINDOW_MS) {
      this.adaptiveRecoverHoldMs = Math.min(ADAPTIVE_RECOVER_HOLD_MAX_MS, this.adaptiveRecoverHoldMs * 2);
    } else {
      this.adaptiveRecoverHoldMs = ADAPTIVE_RECOVER_HOLD_MS;
    }
    this.adaptiveComfortSince = null;
    this.scheduleAdaptiveRestart();
    return true;
  }

  private scheduleAdaptiveRestart(): void {
    if (this.adaptiveTimer) return;
    const gen = this.generation;
    this.adaptiveTimer = setTimeout(() => {
      this.adaptiveTimer = null;
      if (gen !== this.generation || this.disposed) return;
      if (!this.active && !this.starting && !this.source) return;
      void this.restartCapture(true).catch(() => {});
    }, 300);
    this.adaptiveTimer.unref?.();
  }

  /**
   * Undoes frame budget shrinking one step at a time once frames have stayed
   * comfortably small: width first (it costs the most legibility), then JPEG
   * quality. Without this a single busy screen would leave the stream small
   * and blurry for the rest of the session.
   *
   * Every step restarts the encoder, so it waits for a quiet moment: frames at
   * or below 55 % of the budget for 10 s while idle (60 s during interaction).
   * A step that is undone by a new shrink doubles that wait, up to 5 minutes.
   */
  private maybeRecoverAdaptive(now: number): void {
    if (this.disposed || this.adaptiveTimer || this.displayRestartTimer) return;
    if (!this.active || !this.source || !this.gotFrameOnBackend) return;
    if (this.sourceTier === "screencap-png") return;
    const widthShrunk = this.adaptiveWidth < this.settings.width;
    const qualityShrunk = this.adaptiveQuality > this.settings.jpegQuality;
    if (!widthShrunk && !qualityShrunk) return;
    if (this.adaptiveComfortSince === null) return;
    const hold = this.isActiveNow(now)
      ? this.adaptiveRecoverHoldMs * ADAPTIVE_RECOVER_ACTIVE_FACTOR
      : this.adaptiveRecoverHoldMs;
    if (now - this.adaptiveComfortSince < hold) return;

    if (widthShrunk) {
      // Inverse of the 0.85 shrink step, never past the configured width.
      const next = Math.ceil(this.adaptiveWidth / 0.85 / 2) * 2;
      this.adaptiveWidth = Math.min(this.settings.width, Math.max(this.adaptiveWidth + 2, next));
    } else {
      this.adaptiveQuality = Math.max(this.settings.jpegQuality, this.adaptiveQuality - 2);
    }
    this.adaptiveLastRecoveryAt = now;
    // Frames of the larger encoder have to prove themselves again.
    this.adaptiveComfortSince = null;
    this.scheduleAdaptiveRestart();
  }

  // ---------------------------------------------------------------------------
  // Errors / fallback
  // ---------------------------------------------------------------------------

  private displaySignature(): string {
    try {
      const d = this.getDisplayFn();
      const id = this.currentDisplayId() ?? "";
      return `${d.width}x${d.height}@${d.rotation}#${id}`;
    } catch {
      return "";
    }
  }

  /** Restarts capture on its current tier once the display has settled (calls coalesce). */
  private scheduleDisplayRestart(): void {
    if (this.displayRestartTimer || this.disposed) return;
    this.displayRestartTimer = setTimeout(() => {
      this.displayRestartTimer = null;
      if (this.disposed) return;
      if (!this.active && !this.starting) return;
      // A launch in the meantime may already have picked the new geometry up.
      if (this.displaySignature() === this.startedDisplaySignature) return;
      void this.restartCapture(true).catch(() => {});
    }, DISPLAY_RESTART_DELAY_MS);
    this.displayRestartTimer.unref?.();
  }

  /**
   * The source lost its display. Find out which display is active now (and
   * whether the screen is simply off, which looks the same to screenrecord),
   * then restart capture if the answer differs from what the source was given.
   */
  private reprobeDisplay(): void {
    if (this.displayReprobeInFlight || this.disposed) return;
    if (!this.onDisplayLostFn && !this.checkScreenStateFn) return;
    const now = Date.now();
    if (now - this.lastDisplayReprobeAt < DISPLAY_REPROBE_MIN_INTERVAL_MS) return;
    this.displayReprobeInFlight = true;
    this.lastDisplayReprobeAt = now;
    void (async () => {
      try {
        if (this.onDisplayLostFn) await this.onDisplayLostFn();
        const message = blockedMessage(await this.probeScreenState());
        if (message && !this.disposed) this.setBlockedError(message);
      } catch {
        // Best effort: the source keeps retrying on its own.
      } finally {
        this.displayReprobeInFlight = false;
      }
      if (this.disposed) return;
      if (!this.active && !this.starting && !this.source) return;
      if (this.displaySignature() !== this.startedDisplaySignature) this.scheduleDisplayRestart();
    })();
  }

  private handleSourceError(
    gen: number,
    tier: CaptureTier,
    source: FrameSource | null,
    err: Error,
    meta?: FrameSourceErrorMeta,
  ): void {
    if (gen !== this.generation || this.disposed) return;
    if (source && this.source !== source) return;

    const blocked = meta?.secureBlocked === true || meta?.degraded === true;
    const displayLost = meta?.displayLost === true;
    const beforeFirst = meta?.beforeFirstFrame ?? !this.gotFrameOnBackend;
    const message = meta?.secureBlocked ? SECURE_BLOCKED_MESSAGE : err.message || `Frame source error (${tier})`;
    if (blocked) {
      // Keep a more specific screen-off/locked hint from the probe.
      if (this.lastErrorKind !== "blocked" || this.lastError === undefined) this.setBlockedError(message);
    } else if (this.lastErrorKind !== "blocked") {
      this.lastError = message;
      this.lastErrorKind = "error";
      this.lastErrorCode = undefined;
    }

    if (displayLost) {
      // Usually a stale display ID (fold/unfold) that a re-probe fixes, or a
      // screen that is off. Neither is a reason to give up on this tier: only
      // fall back when the same display keeps failing with the screen on.
      this.displayLostCount++;
      this.reprobeDisplay();
      if (
        this.displayReprobeInFlight ||
        this.hasScreenStateHint() ||
        this.displayLostCount < DISPLAY_LOST_FALLBACK_COUNT
      ) {
        return;
      }
      this.displayLostCount = 0;
    }
    this.consecutiveFailures++;

    const tiers = this.getTiers();
    const currentIndex = this.sourceTierIndex;
    const nextIndex = currentIndex + 1;
    let shouldFallback = false;
    if (blocked || displayLost) shouldFallback = true;
    else if (!this.gotFrameOnBackend && beforeFirst) shouldFallback = true;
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
        if (newGen !== this.generation || this.disposed) return;
        await this.launchTier(newGen, nextIndex);
      })();
    }
  }

  // ---------------------------------------------------------------------------
  // Recovery: from a screencap fallback back to screenrecord
  // ---------------------------------------------------------------------------

  private clearDemotion(): void {
    this.demotedTier = null;
    this.recoveryDueAt = 0;
    this.recoveryDelayMs = RECOVERY_BASE_DELAY_MS;
  }

  /** Something changed that may have fixed screenrecord (screen woke, display changed): try now. */
  private nudgeScreenrecordRecovery(): void {
    if (!this.demotedTier) return;
    const now = Date.now();
    this.recoveryDelayMs = RECOVERY_BASE_DELAY_MS;
    this.recoveryDueAt = now;
    this.maybeRecoverScreenrecord(now);
  }

  /**
   * Starts a background screenrecord probe when one is due. The fallback tier
   * keeps running and publishing meanwhile (make-before-break), so a failed
   * probe costs nothing visible. Attempts are spaced 30 s apart, doubling up to
   * 5 minutes while they keep failing.
   */
  private maybeRecoverScreenrecord(now: number): void {
    if (this.disposed || !this.demotedTier || this.recoveryCandidate) return;
    if (now < this.recoveryDueAt) return;
    if (!this.active || !this.source || this.sourceTier === null || this.sourceTier === "screenrecord") return;
    if (this.getTiers()[0] !== "screenrecord") {
      this.clearDemotion();
      return;
    }
    // Nobody is watching: capture is about to idle-stop anyway.
    if (this.viewers.size === 0 && this.subscribers.size === 0) return;
    // A screen that is off or locked produces no video; wait until it wakes.
    if (this.hasScreenStateHint()) return;
    // A restart of the fallback is pending; probe after it.
    if (this.adaptiveTimer || this.displayRestartTimer) return;
    this.startRecoveryCandidate();
  }

  private startRecoveryCandidate(): void {
    let source: FrameSource;
    try {
      source = this.createSource("screenrecord");
    } catch {
      this.recoveryDelayMs = Math.min(RECOVERY_MAX_DELAY_MS, this.recoveryDelayMs * 2);
      this.recoveryDueAt = Date.now() + this.recoveryDelayMs;
      return;
    }
    const candidate: RecoveryCandidate = {
      source,
      signature: this.displaySignature(),
      timer: null,
      boundGen: -1,
    };
    this.recoveryCandidate = candidate;

    const emit = (frame: SourceFrame) => {
      if (candidate.boundGen >= 0) {
        this.handleSourceFrame(candidate.boundGen, "screenrecord", frame);
        return;
      }
      if (this.recoveryCandidate !== candidate || this.disposed) return;
      this.promoteRecoveryCandidate(candidate, frame);
    };
    const onError = (err: Error, meta?: FrameSourceErrorMeta) => {
      if (candidate.boundGen >= 0) {
        this.handleSourceError(candidate.boundGen, "screenrecord", source, err, meta);
        return;
      }
      // Quietly: the fallback is serving frames and its state is what viewers see.
      this.failRecoveryCandidate(candidate);
    };
    candidate.timer = setTimeout(() => {
      candidate.timer = null;
      this.failRecoveryCandidate(candidate);
    }, RECOVERY_PROBE_TIMEOUT_MS);
    candidate.timer.unref?.();
    source.start(emit, onError).catch(() => {
      this.failRecoveryCandidate(candidate);
    });
  }

  /** The probe produced a frame: it becomes the capture source and the fallback is retired. */
  private promoteRecoveryCandidate(candidate: RecoveryCandidate, frame: SourceFrame): void {
    if (candidate.signature !== this.displaySignature()) {
      // The display changed while probing, so this recording has the wrong
      // size. Drop it; the display restart that is on its way probes again.
      this.cancelRecoveryCandidate();
      this.recoveryDueAt = Date.now();
      return;
    }
    if (candidate.timer) {
      clearTimeout(candidate.timer);
      candidate.timer = null;
    }
    this.recoveryCandidate = null;

    const gen = ++this.generation;
    const old = this.source;
    this.cancelPosterSeed();
    this.clearPublishTimer();
    this.pendingFrame = null;
    this.source = candidate.source;
    this.sourceTier = "screenrecord";
    this.sourceTierIndex = 0;
    this.sourceBackend = TIER_BACKEND.screenrecord;
    this.gotFrameOnBackend = false;
    this.startedDisplaySignature = candidate.signature;
    this.active = true;
    this.starting = false;
    this.consecutiveFailures = 0;
    this.decodeStallTicks = 0;
    this.displayLostCount = 0;
    this.clearDemotion();
    candidate.boundGen = gen;
    if (old) void old.stop().catch(() => {});
    this.handleSourceFrame(gen, "screenrecord", frame);
  }

  private failRecoveryCandidate(candidate: RecoveryCandidate): void {
    if (this.recoveryCandidate !== candidate) return;
    this.cancelRecoveryCandidate();
    // Still not working: try again later, less and less often.
    this.recoveryDelayMs = Math.min(RECOVERY_MAX_DELAY_MS, this.recoveryDelayMs * 2);
    this.recoveryDueAt = Date.now() + this.recoveryDelayMs;
  }

  /** Stops a probe in flight without counting it as a failure. */
  private cancelRecoveryCandidate(): void {
    const candidate = this.recoveryCandidate;
    if (!candidate) return;
    this.recoveryCandidate = null;
    if (candidate.timer) {
      clearTimeout(candidate.timer);
      candidate.timer = null;
    }
    const stopped = candidate.source.stop().catch(() => {});
    this.recoveryTeardown = Promise.all([this.recoveryTeardown, stopped]).then(() => undefined);
  }

  // ---------------------------------------------------------------------------
  // Viewer sweep / idle stop
  // ---------------------------------------------------------------------------

  private ensureSweepTimer(): void {
    if (this.sweepTimer || this.disposed) return;
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  private sweep(): void {
    const now = Date.now();
    for (const [viewerId, lastSeen] of Array.from(this.viewers.entries())) {
      if (now - lastSeen > VIEWER_TTL_MS) {
        this.viewers.delete(viewerId);
        this.rpcSentAt.delete(viewerId);
      }
    }
    for (const viewerId of Array.from(this.rpcSentAt.keys())) {
      if (!this.viewers.has(viewerId)) this.rpcSentAt.delete(viewerId);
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
    this.maybeRecoverAdaptive(now);
    this.maybeRecoverScreenrecord(now);

    if (!this.active && !this.starting && !this.source && this.waiters.size === 0 && this.viewers.size === 0) {
      if (this.sweepTimer) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
    }
  }
}
