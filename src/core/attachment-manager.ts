import { randomUUID } from "node:crypto";
import type { BridgeRegistry } from "../bridge/bridge-registry";
import type { ResolvedPluginOptions } from "../options";
import { FrameHub, type ScreenStateProbe } from "../stream/frame-hub";
import { LocalWsServer } from "../stream/local-ws";
import {
  parseDeviceId,
  type AvdRecord,
  type CrashReport,
  type DeviceDisplay,
  type DeviceKey,
  type DeviceMetadata,
  type DeviceRecord,
  type FilmstripEntry,
  type FormFactorPresetId,
  type ResolvedTools,
  type Rotation,
} from "../types";
import { sleep } from "../util/async";
import { AndroidPanelError } from "../util/errors";
import type { SnapshotStore } from "./adb/accessibility";
import type { AdbClient } from "./adb/client";
import type { AvdManager } from "./adb/avd";
import { detectActiveFormFactor } from "./adb/form-factor";
import { captureScreenshotPng } from "./adb/input";
import { fetchLatestCrash } from "./adb/logcat";
import { computeDeviceDisplay, probeDisplayQuick } from "./adb/metadata";
import { CrashWatchdog } from "./crash-watchdog";
import type { DeviceRegistry } from "./device-registry";
import type { FilmstripStore } from "./filmstrip";
import type { OperationQueue } from "./operation-queue";
import { buildSdkEnv } from "./tool-discovery";

/** Optional 4th `displayId` parameter of `captureScreenshotPng` (multi-display devices). */
type CaptureScreenshotFn = (
  adb: AdbClient,
  serial: string,
  signal?: AbortSignal,
  displayId?: string,
) => ReturnType<typeof captureScreenshotPng>;

/** Screenshot of the active display, passing `-d <displayId>` when the display is known. */
export function captureDisplayScreenshot(
  adb: AdbClient,
  device: DeviceRecord,
  signal?: AbortSignal,
): ReturnType<typeof captureScreenshotPng> {
  const displayId = (device.metadata as (DeviceMetadata & { activeDisplayId?: string }) | undefined)
    ?.activeDisplayId;
  return (captureScreenshotPng as CaptureScreenshotFn)(adb, device.serial, signal, displayId);
}

/** Maps device metadata to the FrameHub screen-state probe. */
export function screenStateFromMetadata(metadata: DeviceMetadata | undefined): ScreenStateProbe | null {
  if (!metadata) return null;
  const meta = metadata as DeviceMetadata & {
    screenState?: "on" | "off" | "doze" | "dreaming";
    screenLocked?: boolean;
    lockSecure?: boolean;
  };
  const screenOn =
    meta.screenState !== undefined ? meta.screenState === "on" || meta.screenState === "dreaming" : meta.screenOn;
  return {
    ...(screenOn !== undefined ? { screenOn } : {}),
    ...(typeof meta.screenLocked === "boolean" ? { screenLocked: meta.screenLocked } : {}),
    ...(typeof meta.lockSecure === "boolean" ? { lockSecure: meta.lockSecure } : {}),
  };
}

/** Filmstrip entry as broadcast in events: metadata and id only, never image data. */
export function filmstripEventEntry(entry: FilmstripEntry): Omit<FilmstripEntry, "dataBase64"> {
  const { dataBase64: _data, ...rest } = entry;
  return rest;
}

/** Hub frames younger than this are reused instead of taking a fresh screenshot. */
const FRESH_FRAME_MS = 2000;

/** How often the display of a device somebody is watching is checked. */
const DISPLAY_WATCH_INTERVAL_MS = 750;
/** A display change must hold this long before capture is restarted for it. */
const DISPLAY_SETTLE_MS = 250;
/** Capture is restarted after this long even if the display keeps changing. */
const DISPLAY_SETTLE_MAX_MS = 1500;
/** Reading all metadata takes eleven shell calls, the quick probe one: full reads stay rare. */
const DISPLAY_FULL_PROBE_INTERVAL_MS = 3000;
const DISPLAY_PROBE_TIMEOUT_MS = 4000;
/** A device that did not answer the quick probe is asked again after this long. */
const DISPLAY_QUICK_RETRY_MS = 60_000;

/**
 * What one look at a device's display found. A field that is absent was not
 * read: it says nothing, and the value already known is kept.
 */
export interface DisplayReading {
  displayId?: string;
  /** Size of the active display as currently rotated, in pixels. */
  width?: number;
  height?: number;
  rotation?: Rotation;
  screenOn?: boolean;
  screenState?: "on" | "off" | "doze" | "dreaming";
  screenLocked?: boolean;
}

/** `fold`: another display became active or the active one changed size. */
export type DisplayChange = "fold" | "rotate" | "screen" | "lock";

/** What one look at a display found: the reading, and all metadata when all of it was read. */
interface DisplaySighting {
  reading: DisplayReading;
  metadata?: DeviceMetadata;
}

/** How one look at a display is taken. */
interface DisplayLook {
  /** Read all metadata instead of asking the quick probe. */
  full?: boolean;
  /**
   * When the quick probe has no answer, read all metadata at once. Otherwise
   * that waits until a full read is due again.
   */
  eager?: boolean;
  /** Have the quick probe read the keyguard as well. */
  keyguard?: boolean;
}

function displayReadingOf(metadata: DeviceMetadata): DisplayReading {
  return {
    width: metadata.display.width,
    height: metadata.display.height,
    rotation: metadata.display.rotation,
    ...(metadata.activeDisplayId !== undefined ? { displayId: metadata.activeDisplayId } : {}),
    ...(metadata.screenOn !== undefined ? { screenOn: metadata.screenOn } : {}),
    ...(metadata.screenState !== undefined ? { screenState: metadata.screenState } : {}),
    ...(metadata.screenLocked !== undefined ? { screenLocked: metadata.screenLocked } : {}),
  };
}

function isRotation(value: unknown): value is Rotation {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

/**
 * True when a reading shows the known size with its sides swapped but names no
 * rotation: the device may have turned, or the size may be reported unrotated.
 * Only a full metadata read can tell which.
 */
export function isAmbiguousDisplayReading(metadata: DeviceMetadata, reading: DisplayReading): boolean {
  const width = positiveInt(reading.width);
  const height = positiveInt(reading.height);
  return (
    !isRotation(reading.rotation) &&
    width !== undefined &&
    height !== undefined &&
    width !== height &&
    width === metadata.display.height &&
    height === metadata.display.width
  );
}

/**
 * Folds a display reading into device metadata. Returns the updated metadata
 * and what changed, or `null` when the reading matches what was already known.
 */
export function applyDisplayReading(
  metadata: DeviceMetadata,
  reading: DisplayReading,
): { metadata: DeviceMetadata; changes: DisplayChange[] } | null {
  const before = metadata.display;
  const rotation = isRotation(reading.rotation) ? reading.rotation : before.rotation;
  const displayId =
    typeof reading.displayId === "string" && reading.displayId.length > 0
      ? reading.displayId
      : metadata.activeDisplayId;

  // Sizes are compared without regard to order, so a size reported unrotated is
  // never mistaken for another display; a quarter turn then swaps what is known.
  const readWidth = positiveInt(reading.width);
  const readHeight = positiveInt(reading.height);
  const sameSize =
    readWidth === undefined ||
    readHeight === undefined ||
    (readWidth === before.width && readHeight === before.height) ||
    (readWidth === before.height && readHeight === before.width);
  const quarterTurn = rotation % 2 !== before.rotation % 2;
  const width = !sameSize ? (readWidth as number) : quarterTurn ? before.height : before.width;
  const height = !sameSize ? (readHeight as number) : quarterTurn ? before.width : before.height;

  // A screensaver dream keeps the panel lit: "dreaming" and "on" are one state here.
  const lit = (state: DisplayReading["screenState"]) => state === "on" || state === "dreaming";
  const screenOn =
    typeof reading.screenOn === "boolean"
      ? reading.screenOn
      : reading.screenState !== undefined
        ? lit(reading.screenState)
        : metadata.screenOn;
  let screenState = reading.screenState ?? metadata.screenState;
  if (screenState !== undefined && screenOn !== undefined && lit(screenState) !== screenOn) {
    screenState = screenOn ? "on" : "off";
  }
  if (lit(screenState) && lit(metadata.screenState)) screenState = metadata.screenState;
  const screenLocked =
    typeof reading.screenLocked === "boolean" ? reading.screenLocked : metadata.screenLocked;

  const changes: DisplayChange[] = [];
  // Learning the id of the display for the first time is not a fold.
  if (!sameSize || (metadata.activeDisplayId !== undefined && displayId !== metadata.activeDisplayId)) {
    changes.push("fold");
  }
  if (rotation !== before.rotation) changes.push("rotate");
  if (screenOn !== metadata.screenOn || screenState !== metadata.screenState) changes.push("screen");
  if (screenLocked !== metadata.screenLocked) changes.push("lock");
  if (changes.length === 0 && displayId === metadata.activeDisplayId) return null;

  let display: DeviceDisplay = before;
  if (width !== before.width || height !== before.height || rotation !== before.rotation) {
    display = {
      ...before,
      width,
      height,
      rotation,
      orientation: width > height ? "landscape" : "portrait",
    };
    // With no size override the natural size is the logical size, unrotated.
    if (before.overrideWidth === undefined && before.overrideHeight === undefined) {
      const turned = rotation === 1 || rotation === 3;
      display.physicalWidth = turned ? height : width;
      display.physicalHeight = turned ? width : height;
    }
  }
  return {
    metadata: {
      ...metadata,
      display,
      ...(displayId !== undefined ? { activeDisplayId: displayId } : {}),
      ...(screenOn !== undefined ? { screenOn } : {}),
      ...(screenState !== undefined ? { screenState } : {}),
      ...(screenLocked !== undefined ? { screenLocked } : {}),
    },
    changes,
  };
}

/** What differs between the display of two metadata reads of one device. */
export function displayChanges(before: DeviceMetadata, after: DeviceMetadata): DisplayChange[] {
  return applyDisplayReading(before, displayReadingOf(after))?.changes ?? [];
}

export type PanelEventName = "changed" | "activity" | "touch" | "crash" | "filmstrip";
export type PanelEventEmitter = (name: PanelEventName, data: Record<string, unknown>) => void;

/** Why a lease ended. */
export type DetachReason =
  /** The session asked for it (panel button, `android_attach { detach: true }`). */
  | "requested"
  /** The session attached to another device. */
  | "switched"
  /** Nothing used the lease for `idleDetachMs`. */
  | "idle"
  /** The session was deleted or archived. */
  | "session_removed"
  /** The Desktop bridge hosting the device is gone, or no longer reports it. */
  | "bridge_gone"
  /** The emulator was stopped, restarted, wiped or deleted. */
  | "avd_stopped";

export interface SessionLease {
  leaseId: string;
  sessionID: string;
  deviceId: string;
  deviceKey: DeviceKey;
  device: DeviceRecord;
  agentAccess: boolean;
  activeFormFactor: FormFactorPresetId | "custom";
  acquiredAt: number;
  lastActivityAt: number;
  hub?: FrameHub;
  watchdog?: CrashWatchdog;
  latestCrash: CrashReport | null;
  bridgeId?: string;
  /** Desktop leases: `reconnecting` while the owning bridge is inside its grace window. */
  bridgeStatus?: "online" | "reconnecting";
  /** With `reconnecting`: when the lease is released unless the bridge returns (ms epoch). */
  bridgeGraceEndsAt?: number;
  /** When the display fields of `device.metadata` were last read from the device (ms epoch). */
  displayCheckedAt?: number;
  /** The plugin locked `user_rotation` on this device; `rotationBefore` is restored on detach. */
  rotationLocked?: boolean;
  /**
   * The device's own rotation settings, read before the plugin first locked its
   * rotation during this lease. A field that is absent could not be read.
   */
  rotationBefore?: { autoRotate?: boolean; userRotation?: Rotation };
}

export interface AttachTarget {
  deviceId?: string;
  serial?: string;
  avdName?: string;
  boot?: boolean;
}

export interface AttachOptions {
  /**
   * Called with the AVD whose emulator is about to be launched, right before
   * the launch. Throwing refuses the boot and fails the attach.
   */
  beforeAvdBoot?: (avd: AvdRecord) => void | Promise<void>;
}

/** What attaching to a target would do right now, without doing any of it. */
export interface AttachPlan {
  /** The connected device the target names, when there is one. */
  device?: DeviceRecord;
  /** The AVD the target falls back to when it names no connected device. */
  avd?: AvdRecord;
  /** True when attaching would launch the emulator of `avd`. */
  wouldBoot: boolean;
}

interface ResolvedTarget {
  device?: DeviceRecord;
  avd?: AvdRecord;
  tools: ResolvedTools;
}

interface DisplayWatch {
  timer: NodeJS.Timeout;
  settleTimer: NodeJS.Timeout | null;
  /** A look in flight; later callers share it. Resolves to whether the display was read. */
  inFlight: Promise<boolean> | null;
  lastProbeAt: number;
  /** When all metadata was last read for this watch. */
  lastFullAt: number;
  /** When the change now waiting to settle was first seen (0: none pending). */
  changedSince: number;
  /** A display or size change is waiting for the full metadata read that completes it. */
  reconcile: boolean;
  /**
   * When the quick probe last had no answer on a device that did answer a full
   * read (0: never): the probe needs Android 13. Until it is tried again every
   * look reads all metadata.
   */
  quickFailedAt: number;
  /**
   * Reads the display from the device: with the quick probe, or all metadata
   * when `full`. Resolves to null when the device gave no usable answer.
   */
  probe: (full: boolean, keyguard?: boolean) => Promise<DisplaySighting | null>;
}

export interface AttachmentManagerConfig {
  options: ResolvedPluginOptions;
  registry: DeviceRegistry;
  avdManager: AvdManager;
  bridgeRegistry: BridgeRegistry;
  filmstrip: FilmstripStore;
  snapshotStore: SnapshotStore;
  operationQueue: OperationQueue;
  emitEvent?: PanelEventEmitter;
  onChanged?: (sessionID: string) => void;
  localWs?: LocalWsServer | null;
  now?: () => number;
  /** Per-session agent-access preference applied to new leases (default true). */
  getAgentAccessPreference?: (sessionID: string) => boolean | undefined;
  /** A lease was bound to a session (not called when an existing lease is refreshed). */
  onLeaseAcquired?: (lease: SessionLease) => void;
  /** A lease ended. Not called on `dispose()`. */
  onLeaseReleased?: (lease: SessionLease, reason: DetachReason) => void;
  /** The watched display of a lease folded, rotated or switched on/off. */
  onDisplayChanged?: (lease: SessionLease, changes: DisplayChange[]) => void;
}

const DEFAULT_BOOT_TIMEOUT_MS = 180_000;
const DESKTOP_POLL_INTERVAL_MS = 200;
const SERVER_POLL_INTERVAL_MS = 500;

export class AttachmentManager {
  readonly options: ResolvedPluginOptions;
  readonly registry: DeviceRegistry;
  readonly avdManager: AvdManager;
  readonly bridgeRegistry: BridgeRegistry;
  readonly filmstrip: FilmstripStore;
  readonly snapshotStore: SnapshotStore;
  readonly operationQueue: OperationQueue;

  private readonly emitEvent?: PanelEventEmitter;
  private readonly onChanged?: (sessionID: string) => void;
  private readonly getAgentAccessPreference?: (sessionID: string) => boolean | undefined;
  private readonly onLeaseAcquired?: (lease: SessionLease) => void;
  private readonly onLeaseReleased?: (lease: SessionLease, reason: DetachReason) => void;
  private readonly onDisplayChanged?: (lease: SessionLease, changes: DisplayChange[]) => void;
  private readonly now: () => number;
  private readonly bySession = new Map<string, SessionLease>();
  private readonly byDevice = new Map<string, string>();
  /** Display watchers of server-hosted leases, by lease id. */
  private readonly displayWatches = new Map<string, DisplayWatch>();
  /** Serializes attach/detach per session and lease binding per device. */
  private readonly sessionLocks = new Map<string, Promise<void>>();
  private readonly deviceLocks = new Map<string, Promise<void>>();
  private localWs: LocalWsServer | null;
  private idleTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(config: AttachmentManagerConfig) {
    this.options = config.options;
    this.registry = config.registry;
    this.avdManager = config.avdManager;
    this.bridgeRegistry = config.bridgeRegistry;
    this.filmstrip = config.filmstrip;
    this.snapshotStore = config.snapshotStore;
    this.operationQueue = config.operationQueue;
    this.emitEvent = config.emitEvent;
    this.onChanged = config.onChanged;
    this.getAgentAccessPreference = config.getAgentAccessPreference;
    this.onLeaseAcquired = config.onLeaseAcquired;
    this.onLeaseReleased = config.onLeaseReleased;
    this.onDisplayChanged = config.onDisplayChanged;
    this.now = config.now ?? (() => Date.now());
    this.localWs = config.localWs ?? null;

    if (this.options.idleDetachMs > 0) {
      const interval = Math.max(
        50,
        Math.min(30_000, Math.floor(this.options.idleDetachMs / 2) || 50),
      );
      this.idleTimer = setInterval(() => {
        this.sweepIdle();
      }, interval);
      this.idleTimer.unref?.();
    }
  }

  getLease(sessionID: string): SessionLease | undefined {
    return this.bySession.get(sessionID);
  }

  requireLease(sessionID: string): SessionLease {
    const lease = this.bySession.get(sessionID);
    if (!lease) {
      throw new AndroidPanelError(
        "DEVICE_NOT_ATTACHED",
        "No Android device is attached to this session",
        { details: { sessionID } },
      );
    }
    return lease;
  }

  listLeases(): SessionLease[] {
    return Array.from(this.bySession.values());
  }

  getLeaseMap(): Map<string, { sessionID: string; leaseId: string }> {
    const map = new Map<string, { sessionID: string; leaseId: string }>();
    for (const lease of this.bySession.values()) {
      map.set(lease.deviceId, { sessionID: lease.sessionID, leaseId: lease.leaseId });
    }
    return map;
  }

  noteActivity(sessionID: string): void {
    const lease = this.bySession.get(sessionID);
    if (lease) lease.lastActivityAt = this.now();
  }

  /**
   * A Desktop bridge reported `sessionID` as open. A Desktop renders the devices
   * it hosts by itself, so no viewer or frame poll ever reaches the server for
   * them: this report is all that keeps such a lease from idling out. Leases on
   * devices `bridgeId` does not host are left to their own activity.
   */
  touchSession(sessionID: string, bridgeId?: string): void {
    const lease = this.bySession.get(sessionID);
    if (!lease) return;
    if (bridgeId !== undefined && lease.bridgeId !== bridgeId) return;
    lease.lastActivityAt = this.now();
  }

  /** Runs `fn` after every earlier holder of `key` in `locks` has finished. */
  private async withLock<T>(locks: Map<string, Promise<void>>, key: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(key);
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous ? previous.then(() => mine) : mine;
    locks.set(key, tail);
    try {
      if (previous) await previous;
      return await fn();
    } finally {
      release();
      if (locks.get(key) === tail) locks.delete(key);
    }
  }

  async attach(
    sessionID: string,
    target: AttachTarget,
    signal?: AbortSignal,
    options: AttachOptions = {},
  ): Promise<SessionLease> {
    if (typeof sessionID !== "string" || sessionID.trim().length === 0) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "sessionID is required");
    }
    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Attach cancelled");
    }
    // One attach/detach at a time per session: no duplicate leases or orphan hubs.
    return this.withLock(this.sessionLocks, sessionID, () =>
      this.attachLocked(sessionID, target, signal, options),
    );
  }

  /**
   * What `attach` would do for `target` right now. It only reads: nothing is
   * booted, bound or locked, so the answer can be out of date by the time of the
   * attach (`AttachOptions.beforeAvdBoot` sees what really gets booted).
   */
  async planAttach(target: AttachTarget, signal?: AbortSignal): Promise<AttachPlan> {
    const { device, avd } = await this.resolveTarget(target, signal);
    if (device) return { device, wouldBoot: false };
    if (!avd) return { wouldBoot: false };
    return { avd, wouldBoot: avd.state === "stopped" && target.boot !== false };
  }

  /**
   * Finds what an attach target names. An AVD device id wins over `avdName`; a
   * device id or serial names a connected device, with `avdName` as the fallback
   * when that device is not connected. The lists are refreshed once before a
   * target is given up on.
   */
  private async resolveTarget(target: AttachTarget, signal?: AbortSignal): Promise<ResolvedTarget> {
    const match = (devices: DeviceRecord[], avds: AvdRecord[]) => {
      let hint: { name: string; source?: "server" | "desktop"; hostId?: string } | undefined =
        target.avdName ? { name: target.avdName } : undefined;
      let device: DeviceRecord | undefined;
      let soughtDevice = false;
      if (target.deviceId) {
        const parsed = parseDeviceId(target.deviceId);
        if (parsed?.avdName) {
          hint = { name: parsed.avdName, source: parsed.source, hostId: parsed.hostId };
        } else {
          soughtDevice = true;
          device =
            devices.find((d) => d.id === target.deviceId) ??
            (parsed?.serial
              ? devices.find(
                  (d) =>
                    d.source === parsed.source &&
                    d.serial === parsed.serial &&
                    (!parsed.hostId || d.key.hostId === parsed.hostId),
                )
              : devices.find((d) => d.serial === target.deviceId));
        }
      } else if (!hint && target.serial) {
        soughtDevice = true;
        device =
          devices.find((d) => d.serial === target.serial) ?? devices.find((d) => d.id === target.serial);
      }
      const wanted = hint;
      const avd =
        !device && wanted
          ? avds.find(
              (candidate) =>
                candidate.name === wanted.name &&
                (!wanted.source || candidate.source === wanted.source) &&
                (!wanted.hostId || candidate.hostId === wanted.hostId),
            )
          : undefined;
      return { device, avd, hint, missing: (soughtDevice && !device) || (!device && !!hint && !avd) };
    };

    let listed = await this.registry.listAll({ refresh: false, leases: this.getLeaseMap(), signal });
    let found = match(listed.devices, listed.avds);
    if (found.missing) {
      listed = await this.registry.listAll({ refresh: true, leases: this.getLeaseMap(), signal });
      found = match(listed.devices, listed.avds);
    }
    if (found.device) return { device: found.device, tools: listed.tools };
    if (found.avd) return { avd: found.avd, tools: listed.tools };
    if (found.hint) {
      throw new AndroidPanelError("AVD_NOT_FOUND", `AVD "${found.hint.name}" was not found`);
    }
    if (!target.deviceId && !target.avdName && !target.serial) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "deviceId, serial, or avdName is required");
    }
    throw new AndroidPanelError(
      "DEVICE_NOT_FOUND",
      `Android device not found: ${target.deviceId ?? target.serial ?? target.avdName ?? ""}`,
    );
  }

  private async attachLocked(
    sessionID: string,
    target: AttachTarget,
    signal: AbortSignal | undefined,
    options: AttachOptions,
  ): Promise<SessionLease> {
    if (this.disposed) {
      throw new AndroidPanelError("COMMAND_FAILED", "Android panel is shutting down");
    }
    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Attach cancelled");
    }

    const resolved = await this.resolveTarget(target, signal);
    const device =
      resolved.device ??
      (await this.resolveAvdDevice(
        sessionID,
        resolved.avd as AvdRecord,
        target.boot,
        resolved.tools,
        this.getLeaseMap(),
        signal,
        options.beforeAvdBoot,
      ));

    if (device.state === "unauthorized") {
      throw new AndroidPanelError(
        "DEVICE_UNAUTHORIZED",
        `Device ${device.serial} is unauthorized; accept the USB debugging prompt on the device`,
        { details: { deviceId: device.id } },
      );
    }
    if (device.state !== "device") {
      throw new AndroidPanelError(
        "DEVICE_OFFLINE",
        `Device ${device.serial} is ${device.state}`,
        { details: { deviceId: device.id, state: device.state } },
      );
    }

    // One session at a time may bind a device: the ownership check and the lease
    // registration below must not interleave with another session's attach.
    return this.withLock(this.deviceLocks, device.id, () => this.bindLease(sessionID, device, signal));
  }

  private async bindLease(
    sessionID: string,
    resolved: DeviceRecord,
    signal?: AbortSignal,
  ): Promise<SessionLease> {
    if (this.disposed) {
      throw new AndroidPanelError("COMMAND_FAILED", "Android panel is shutting down");
    }
    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Attach cancelled");
    }
    // Every attach path ends here, so this is where protection is decided: the
    // record's own flags are never taken on trust (see `applyPolicy`).
    const device = this.registry.applyPolicy(resolved);
    const ownerSession = this.byDevice.get(device.id);
    if (ownerSession && ownerSession !== sessionID) {
      throw new AndroidPanelError(
        "DEVICE_IN_USE",
        `Device ${device.name} (${device.serial}) is already attached to another session`,
        { details: { deviceId: device.id } },
      );
    }

    const existing = this.bySession.get(sessionID);
    if (existing) {
      if (existing.deviceId === device.id) {
        existing.device = device;
        existing.deviceKey = device.key;
        existing.lastActivityAt = this.now();
        if (device.metadata?.display) {
          existing.activeFormFactor = detectActiveFormFactor(device.metadata.display);
        }
        this.notifyChanged(sessionID);
        return existing;
      }
      await this.detachInternal(sessionID, "switched");
    }

    const now = this.now();
    const bridgeId = device.source === "desktop" ? device.key.hostId : undefined;
    const fallbackDisplay = computeDeviceDisplay(null, null, 0);
    const display = device.metadata?.display ?? fallbackDisplay;
    const activeFormFactor: FormFactorPresetId | "custom" = device.metadata?.display
      ? detectActiveFormFactor(display)
      : "native";

    let agentAccess = true;
    try {
      const pref = this.getAgentAccessPreference?.(sessionID);
      if (typeof pref === "boolean") agentAccess = pref;
    } catch {
      // Preference lookup failures fall back to the default.
    }
    const lease: SessionLease = {
      leaseId: `lease_${randomUUID()}`,
      sessionID,
      deviceId: device.id,
      deviceKey: device.key,
      device,
      agentAccess,
      activeFormFactor,
      acquiredAt: now,
      lastActivityAt: now,
      latestCrash: null,
      ...(bridgeId ? { bridgeId, bridgeStatus: "online" as const } : {}),
      displayCheckedAt: device.metadataAt ?? 0,
    };

    let probeDisplay: DisplayWatch["probe"] | undefined;
    if (device.source === "server") {
      const currentTools = await this.registry.getTools();
      const adb = await this.registry.getAdbClient();
      const adbPath = currentTools.adb.path;
      if (!adbPath) {
        throw new AndroidPanelError("ADB_NOT_FOUND", "Android Debug Bridge (adb) was not found");
      }
      const sdkEnv = buildSdkEnv(currentTools);
      probeDisplay = async (full, keyguard) => {
        try {
          if (!full) {
            const reading = await probeDisplayQuick(adbPath, device.serial, {
              env: sdkEnv,
              timeoutMs: DISPLAY_PROBE_TIMEOUT_MS,
              ...(keyguard ? { keyguard: true } : {}),
            });
            return reading ? { reading } : null;
          }
          const metadata = await this.registry.refreshDeviceMetadata(device.id, AbortSignal.timeout(10_000));
          return metadata ? { reading: displayReadingOf(metadata), metadata } : null;
        } catch {
          // An unreadable display is no news; the next look tries again.
          return null;
        }
      };

      const hub = new FrameHub({
        deviceId: device.id,
        serial: device.serial,
        adbPath,
        ...(currentTools.ffmpeg.runnable && currentTools.ffmpeg.path
          ? { ffmpegPath: currentTools.ffmpeg.path }
          : {}),
        ffmpegCaps: currentTools.ffmpeg.capabilities,
        getDisplay: () => {
          const currentDisplay = lease.device.metadata?.display;
          return currentDisplay
            ? {
                width: currentDisplay.width,
                height: currentDisplay.height,
                rotation: currentDisplay.rotation,
              }
            : { width: 1080, height: 2400, rotation: 0 };
        },
        options: this.options,
        connection: device.connection,
        env: sdkEnv,
        getDisplayId: () =>
          (lease.device.metadata as (DeviceMetadata & { activeDisplayId?: string }) | undefined)?.activeDisplayId,
        checkScreenState: async () => {
          const watch = this.displayWatches.get(lease.leaseId);
          if (!watch) return null;
          // A look already in flight may not have asked for the keyguard.
          while (watch.inFlight) await watch.inFlight;
          // One shell call answers, keyguard included; all metadata is read
          // only when the quick probe has no answer.
          const read = await this.checkDisplay(lease, { eager: true, keyguard: true });
          return read && this.holds(lease) ? screenStateFromMetadata(lease.device.metadata) : null;
        },
        // Capture lost its display (a fold, most likely): find the active one.
        onDisplayLost: async () => {
          await this.checkDisplay(lease, { eager: true });
        },
      });
      lease.hub = hub;

      const watchdog = new CrashWatchdog({
        sessionID,
        deviceId: device.id,
        fetchCrash: async (sig) => fetchLatestCrash(adb, device.serial, { signal: sig }),
        onCrash: async (crash) => {
          await this.handleCrash(lease, crash, adb);
        },
      });
      lease.watchdog = watchdog;
    }

    if (this.disposed) {
      void lease.hub?.stop().catch(() => {});
      throw new AndroidPanelError("COMMAND_FAILED", "Android panel is shutting down");
    }
    this.bySession.set(sessionID, lease);
    this.byDevice.set(device.id, sessionID);
    try {
      lease.watchdog?.start();
    } catch {
      // Watchdog start failures must not break attachment.
    }
    if (probeDisplay) this.startDisplayWatch(lease, probeDisplay);
    try {
      this.onLeaseAcquired?.(lease);
    } catch {
      // Listener failures must never break attachment.
    }
    this.notifyChanged(sessionID);
    return lease;
  }

  async detach(sessionID: string, reason: DetachReason = "requested"): Promise<void> {
    if (!this.bySession.has(sessionID) && !this.sessionLocks.has(sessionID)) return;
    await this.withLock(this.sessionLocks, sessionID, () => this.detachInternal(sessionID, reason));
  }

  private async detachInternal(sessionID: string, reason: DetachReason): Promise<void> {
    const lease = this.bySession.get(sessionID);
    if (!lease) return;
    this.bySession.delete(sessionID);
    if (this.byDevice.get(lease.deviceId) === sessionID) {
      this.byDevice.delete(lease.deviceId);
    }
    this.stopDisplayWatch(lease.leaseId);

    try {
      this.operationQueue.cancelSession(sessionID, "Device detached");
    } catch {
      // Ignore queue cancellation errors.
    }
    try {
      lease.watchdog?.stop();
    } catch {
      // Ignore watchdog stop errors.
    }
    try {
      this.localWs?.revokeSession(sessionID);
    } catch {
      // Ignore WS revoke errors.
    }
    try {
      this.snapshotStore.invalidateSession(sessionID);
      this.snapshotStore.invalidateDevice(lease.deviceId);
    } catch {
      // Ignore snapshot invalidation errors.
    }

    if (lease.hub) {
      try {
        await lease.hub.stop();
      } catch {
        // Ignore frame hub stop errors.
      }
    }
    try {
      this.onLeaseReleased?.(lease, reason);
    } catch {
      // Listener failures must never break detachment.
    }
    this.notifyChanged(sessionID);
  }

  setAgentAccess(sessionID: string, enabled: boolean): SessionLease {
    const lease = this.requireLease(sessionID);
    lease.agentAccess = enabled === true;
    lease.lastActivityAt = this.now();
    this.notifyChanged(sessionID);
    return lease;
  }

  async issueWsTicket(
    sessionID: string,
    viewerId: string,
  ): Promise<{ url: string; token: string; expiresAt: number }> {
    const lease = this.requireLease(sessionID);
    if (!lease.hub) {
      throw new AndroidPanelError(
        "COMMAND_FAILED",
        "Live WebSocket streaming is only available for server-side devices",
      );
    }
    if (!this.options.stream.localWs) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Local WebSocket streaming is disabled");
    }
    const server = this.ensureLocalWs();
    return server.issueTicket({ sessionID, viewerId, hub: lease.hub });
  }

  revokeViewer(sessionID: string, viewerId: string): void {
    try {
      this.localWs?.revokeViewer(sessionID, viewerId);
    } catch {
      // Ignore WS revoke errors.
    }
  }

  async onSessionRemoved(sessionID: string): Promise<void> {
    await this.detach(sessionID, "session_removed");
  }

  private leasesOfBridge(bridgeId: string): SessionLease[] {
    return Array.from(this.bySession.values()).filter(
      (lease) =>
        lease.bridgeId === bridgeId ||
        (lease.device.source === "desktop" && lease.device.key.hostId === bridgeId),
    );
  }

  /**
   * The bridge hosting these leases was lost but may register again before
   * `graceEndsAt`: the leases are kept and marked `reconnecting`. Commands sent
   * to the device meanwhile fail with `BRIDGE_OFFLINE`.
   */
  onBridgeReconnecting(bridgeId: string, graceEndsAt: number): void {
    for (const lease of this.leasesOfBridge(bridgeId)) {
      lease.bridgeStatus = "reconnecting";
      lease.bridgeGraceEndsAt = graceEndsAt;
      this.notifyChanged(lease.sessionID);
    }
  }

  /**
   * The bridge registered again. A lease goes on if the bridge still reports its
   * device; otherwise the device left with the old registration and the lease
   * is released.
   */
  async onBridgeResumed(bridgeId: string): Promise<void> {
    const lost: string[] = [];
    for (const lease of this.leasesOfBridge(bridgeId)) {
      if (!this.bridgeRegistry.hasDevice(bridgeId, lease.device.serial)) {
        lost.push(lease.sessionID);
        continue;
      }
      lease.bridgeStatus = "online";
      delete lease.bridgeGraceEndsAt;
      lease.lastActivityAt = this.now();
      this.notifyChanged(lease.sessionID);
    }
    await Promise.all(lost.map((sessionID) => this.detach(sessionID, "bridge_gone")));
  }

  /** The bridge is gone for good: release the leases on its devices. */
  async onBridgeGone(bridgeId: string): Promise<void> {
    await Promise.all(
      this.leasesOfBridge(bridgeId).map((lease) => this.detach(lease.sessionID, "bridge_gone")),
    );
  }

  sweepIdle(now: number = this.now()): void {
    if (this.options.idleDetachMs <= 0 || this.disposed) return;
    for (const lease of Array.from(this.bySession.values())) {
      if (this.operationQueue.getBusy(lease.deviceId)) {
        lease.lastActivityAt = now;
        continue;
      }
      const hubState = lease.hub?.getState();
      if (hubState?.active || hubState?.starting) {
        lease.lastActivityAt = now;
        continue;
      }
      if (now - lease.lastActivityAt >= this.options.idleDetachMs) {
        void this.detach(lease.sessionID, "idle").catch(() => {});
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    const leases = Array.from(this.bySession.values());
    this.bySession.clear();
    this.byDevice.clear();
    for (const leaseId of Array.from(this.displayWatches.keys())) this.stopDisplayWatch(leaseId);
    for (const lease of leases) {
      try {
        lease.watchdog?.stop();
      } catch {
        // Ignore.
      }
      try {
        this.operationQueue.cancelSession(lease.sessionID, "Plugin disposed");
      } catch {
        // Ignore.
      }
      try {
        this.snapshotStore.invalidateSession(lease.sessionID);
      } catch {
        // Ignore.
      }
      if (lease.hub) {
        try {
          await lease.hub.stop();
        } catch {
          // Ignore.
        }
      }
    }
    if (this.localWs) {
      const server = this.localWs;
      this.localWs = null;
      try {
        await server.close();
      } catch {
        // Ignore.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Display watcher
  // ---------------------------------------------------------------------------

  /** True while `lease` is still the lease of its session. */
  private holds(lease: SessionLease): boolean {
    return this.bySession.get(lease.sessionID)?.leaseId === lease.leaseId;
  }

  /**
   * The display of a lease as currently known. For a server-hosted device it is
   * read from the device again first when what is known is older than
   * `maxAgeMs`, so callers never plan against the size the device had at attach.
   */
  async currentDisplay(
    lease: SessionLease,
    maxAgeMs: number,
    signal?: AbortSignal,
  ): Promise<DeviceDisplay | undefined> {
    const watch = this.displayWatches.get(lease.leaseId);
    if (watch && this.now() - (lease.displayCheckedAt ?? 0) > maxAgeMs) {
      await this.untilAborted(this.checkDisplay(lease, { eager: true }), signal);
    }
    return lease.device.metadata?.display;
  }

  /**
   * Reads all metadata of a server-hosted lease from the device now (after an
   * action that changed more than the display: an app launch, a resize). A
   * display change it finds is handled as the watcher would. Returns the
   * metadata read, or undefined when it could not be read (the lease then keeps
   * what it had) or the device is not hosted by this server.
   */
  async refreshMetadata(lease: SessionLease, signal?: AbortSignal): Promise<DeviceMetadata | undefined> {
    const watch = this.displayWatches.get(lease.leaseId);
    if (!watch) return undefined;
    // A look already in flight may be a quick one: let it finish, then read everything.
    while (watch.inFlight) await this.untilAborted(watch.inFlight, signal);
    const read = await this.untilAborted(this.checkDisplay(lease, { full: true }), signal);
    return read ? lease.device.metadata : undefined;
  }

  /** Waits for `work`; a caller that aborts stops waiting (the work itself goes on). */
  private async untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return work;
    const cancelled = () => new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
    if (signal.aborted) throw cancelled();
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(cancelled());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([work, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /** Marks what is known about a lease's display as out of date (after a rotation, a resize). */
  invalidateDisplay(lease: SessionLease): void {
    lease.displayCheckedAt = 0;
  }

  private startDisplayWatch(lease: SessionLease, probe: DisplayWatch["probe"]): void {
    const timer = setInterval(() => this.displayWatchTick(lease), DISPLAY_WATCH_INTERVAL_MS);
    timer.unref?.();
    this.displayWatches.set(lease.leaseId, {
      timer,
      settleTimer: null,
      inFlight: null,
      lastProbeAt: 0,
      lastFullAt: 0,
      changedSince: 0,
      reconcile: false,
      quickFailedAt: 0,
      probe,
    });
  }

  private stopDisplayWatch(leaseId: string): void {
    const watch = this.displayWatches.get(leaseId);
    if (!watch) return;
    this.displayWatches.delete(leaseId);
    clearInterval(watch.timer);
    if (watch.settleTimer) clearTimeout(watch.settleTimer);
    watch.settleTimer = null;
  }

  /** True while the device is known not to answer the quick probe. */
  private quickProbeUnanswered(watch: DisplayWatch): boolean {
    return watch.quickFailedAt !== 0 && this.now() - watch.quickFailedAt < DISPLAY_QUICK_RETRY_MS;
  }

  /**
   * True when the quick probe is of no use for the next look: the device does
   * not answer it, or there is no metadata yet for its reading to be folded into.
   */
  private needsFullLook(lease: SessionLease, watch: DisplayWatch): boolean {
    return !lease.device.metadata || this.quickProbeUnanswered(watch);
  }

  /** Checks the display only while somebody is watching the device. */
  private displayWatchTick(lease: SessionLease): void {
    const watch = this.displayWatches.get(lease.leaseId);
    if (!watch || watch.inFlight || watch.settleTimer) return;
    const stream = lease.hub?.getState();
    if (!stream?.active && !stream?.starting) return;
    if (
      this.needsFullLook(lease, watch) &&
      this.now() - watch.lastProbeAt < DISPLAY_FULL_PROBE_INTERVAL_MS
    ) {
      return;
    }
    void this.checkDisplay(lease);
  }

  /**
   * Reads the display of a watched lease from the device once. The quick probe
   * is asked first; all metadata is read when the look calls for it, or when
   * the quick probe has no answer.
   */
  private async lookAtDisplay(
    lease: SessionLease,
    watch: DisplayWatch,
    look: DisplayLook,
  ): Promise<DisplaySighting | null> {
    let seen: DisplaySighting | null = null;
    let readAll = look.full === true || this.needsFullLook(lease, watch);
    if (!readAll) {
      seen = await watch.probe(false, look.keyguard === true);
      if (seen) {
        watch.quickFailedAt = 0;
      } else {
        // No answer: the device predates the probe, or is out of reach. A full
        // read tells which; a routine look waits until one is due.
        readAll =
          look.eager === true ||
          watch.quickFailedAt !== 0 ||
          this.now() - watch.lastFullAt >= DISPLAY_FULL_PROBE_INTERVAL_MS;
        if (readAll) {
          seen = await watch.probe(true);
          // Only a device that answers the full read is known not to answer the probe.
          watch.quickFailedAt = seen ? this.now() : 0;
        }
      }
    } else {
      seen = await watch.probe(true);
      if (seen?.metadata && !this.quickProbeUnanswered(watch)) {
        // The quick probe has the last word on what it reports. Were a full
        // read to overrule it, the two would take turns wherever they see a
        // device differently (a second screen that is on while the first is
        // off), and capture would restart at every turn.
        const quick = await watch.probe(false);
        watch.quickFailedAt = quick ? 0 : this.now();
        const merged = quick ? applyDisplayReading(seen.metadata, quick.reading) : null;
        if (merged) seen = { reading: displayReadingOf(merged.metadata), metadata: merged.metadata };
      }
    }
    const now = this.now();
    watch.lastProbeAt = now;
    if (readAll) watch.lastFullAt = now;
    return seen;
  }

  /**
   * Looks at the display of a server-hosted lease once and folds what it finds
   * into the lease. A change is announced at once (`changed`); capture is told
   * about it only when the display has stopped changing, so a rotation followed
   * by a resize restarts it once. Concurrent callers share one look. Resolves
   * to whether the display could be read.
   */
  private checkDisplay(lease: SessionLease, look: DisplayLook = {}, announce = false): Promise<boolean> {
    const watch = this.displayWatches.get(lease.leaseId);
    if (!watch) return Promise.resolve(false);
    if (watch.inFlight) return watch.inFlight;
    const run: Promise<boolean> = (async () => {
      const seen = await this.lookAtDisplay(lease, watch, look);
      if (this.displayWatches.get(lease.leaseId) !== watch) return false;
      const known = lease.device.metadata;
      const ambiguous =
        !!seen && !seen.metadata && !!known && isAmbiguousDisplayReading(known, seen.reading);
      // A display that could not be read has not been seen to change.
      const changes = seen ? this.adoptDisplay(lease, seen) : [];
      // This look is over: the follow-up looks started below are new ones.
      watch.inFlight = null;
      this.afterDisplayCheck(lease, watch, changes, {
        announce: announce && !!seen,
        full: !!seen?.metadata,
      });
      if (
        ambiguous &&
        !watch.inFlight &&
        this.now() - watch.lastFullAt >= DISPLAY_FULL_PROBE_INTERVAL_MS
      ) {
        void this.checkDisplay(lease, { full: true });
      }
      return !!seen;
    })()
      .catch(() => false)
      .finally(() => {
        if (watch.inFlight === run) watch.inFlight = null;
      });
    watch.inFlight = run;
    return run;
  }

  /** Folds one look at the display into the lease; returns what changed. */
  private adoptDisplay(lease: SessionLease, seen: DisplaySighting): DisplayChange[] {
    const known = lease.device.metadata;
    let changes: DisplayChange[] = [];
    if (seen.metadata) {
      // A full read replaces the metadata; the two display readings tell what changed.
      if (known) changes = displayChanges(known, seen.metadata);
      lease.device = this.registry.applyMetadata(lease.device, seen.metadata);
      lease.activeFormFactor = detectActiveFormFactor(seen.metadata.display);
    } else if (known) {
      const applied = applyDisplayReading(known, seen.reading);
      if (applied) {
        lease.device = this.registry.applyMetadata(
          lease.device,
          applied.metadata,
          lease.device.metadataAt ?? this.now(),
        );
        changes = applied.changes;
      }
    } else {
      return [];
    }
    lease.displayCheckedAt = this.now();
    return changes;
  }

  private afterDisplayCheck(
    lease: SessionLease,
    watch: DisplayWatch,
    changes: DisplayChange[],
    look: { announce: boolean; full: boolean },
  ): void {
    if (changes.length > 0) {
      // A new display or size also changes density and natural size, which only
      // a full read reports.
      if (changes.includes("fold") && !look.full) watch.reconcile = true;
      try {
        this.onDisplayChanged?.(lease, changes);
      } catch {
        // Listener failures must never break the watcher.
      }
    }
    if (changes.length > 0 || look.announce) this.notifyChanged(lease.sessionID);

    const now = this.now();
    // A keyguard change alone leaves the picture as it is.
    if (changes.some((change) => change !== "lock")) {
      if (watch.changedSince === 0) watch.changedSince = now;
      if (now - watch.changedSince < DISPLAY_SETTLE_MAX_MS) {
        if (watch.settleTimer) clearTimeout(watch.settleTimer);
        watch.settleTimer = setTimeout(() => {
          watch.settleTimer = null;
          void this.checkDisplay(lease);
        }, DISPLAY_SETTLE_MS);
        watch.settleTimer.unref?.();
        return;
      }
    }
    if (watch.changedSince === 0) return;

    // Settled (or changing for too long): capture follows the display now.
    watch.changedSince = 0;
    this.notifyHubDisplayChanged(lease);
    if (watch.reconcile) {
      watch.reconcile = false;
      void this.checkDisplay(lease, { full: true }, true);
    }
  }

  private notifyHubDisplayChanged(lease: SessionLease): void {
    try {
      lease.hub?.notifyDisplayChanged();
    } catch {
      // Capture follows on its own next restart.
    }
  }

  private ensureLocalWs(): LocalWsServer {
    if (!this.localWs) this.localWs = new LocalWsServer();
    return this.localWs;
  }

  private notifyChanged(sessionID: string): void {
    try {
      this.onChanged?.(sessionID);
    } catch {
      // Listener failures must never break attachment operations.
    }
  }

  private emit(name: PanelEventName, data: Record<string, unknown>): void {
    try {
      this.emitEvent?.(name, data);
    } catch {
      // Event listener failures must never break operations.
    }
  }

  private bootTimeoutMs(): number {
    const configured = this.options.emulator.bootTimeoutMs;
    return typeof configured === "number" && Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_BOOT_TIMEOUT_MS;
  }

  /**
   * The device an AVD runs as, booting the AVD first when it is stopped and
   * `boot` allows it. The record always carries the AVD's name, so the
   * `protectedAvds` rule applies to it however the emulator was found.
   */
  private async resolveAvdDevice(
    sessionID: string,
    avd: AvdRecord,
    boot: boolean | undefined,
    tools: ResolvedTools,
    leases: Map<string, { sessionID: string; leaseId: string }>,
    signal?: AbortSignal,
    beforeAvdBoot?: AttachOptions["beforeAvdBoot"],
  ): Promise<DeviceRecord> {
    const device = await this.locateAvdDevice(sessionID, avd, boot, tools, leases, signal, beforeAvdBoot);
    return device.avdName === undefined ? { ...device, avdName: avd.name } : device;
  }

  /** The emulator of a Desktop AVD among the devices its bridge reports. */
  private findDesktopAvdDevice(
    avd: AvdRecord,
    leases?: Map<string, { sessionID: string; leaseId: string }>,
  ): DeviceRecord | undefined {
    const hosted = this.registry
      .listBridgeDevices(leases)
      .filter((candidate) => candidate.key.hostId === avd.hostId);
    const serial =
      this.bridgeRegistry
        .listAvds()
        .find(
          (candidate) =>
            candidate.source === "desktop" && candidate.hostId === avd.hostId && candidate.name === avd.name,
        )?.serial ?? avd.serial;
    return (
      hosted.find((candidate) => candidate.avdName === avd.name) ??
      // A serial match is only this AVD while nothing says the emulator is another one.
      (serial
        ? hosted.find((candidate) => candidate.serial === serial && candidate.avdName === undefined)
        : undefined)
    );
  }

  private async locateAvdDevice(
    sessionID: string,
    avd: AvdRecord,
    boot: boolean | undefined,
    tools: ResolvedTools,
    leases: Map<string, { sessionID: string; leaseId: string }>,
    signal?: AbortSignal,
    beforeAvdBoot?: AttachOptions["beforeAvdBoot"],
  ): Promise<DeviceRecord> {
    const findRunningDevice = async (refresh: boolean): Promise<DeviceRecord | undefined> => {
      if (avd.source === "desktop") return this.findDesktopAvdDevice(avd, leases);
      const listed = await this.registry.listAll({ refresh, leases, signal });
      const serial = listed.avds.find(
        (candidate) =>
          candidate.source === "server" &&
          candidate.hostId === avd.hostId &&
          candidate.name === avd.name,
      )?.serial ?? avd.serial;
      return (
        listed.devices.find(
          (candidate) =>
            candidate.source === "server" &&
            candidate.kind === "emulator" &&
            candidate.avdName === avd.name,
        ) ??
        (serial
          ? listed.devices.find(
              (candidate) => candidate.source === "server" && candidate.serial === serial,
            )
          : undefined)
      );
    };

    if (avd.state === "running") {
      let device = await findRunningDevice(false);
      if (!device) device = await findRunningDevice(true);
      if (!device && avd.source === "desktop") {
        device = await this.waitForDesktopAvdDevice(avd, signal);
      }
      if (!device) {
        throw new AndroidPanelError(
          "DEVICE_NOT_FOUND",
          `Running AVD "${avd.name}" is not visible as a device`,
        );
      }
      return device;
    }

    if (avd.state === "booting") {
      if (boot === false) {
        throw new AndroidPanelError("AVD_NOT_RUNNING", `AVD "${avd.name}" is still booting`);
      }
      if (avd.source === "desktop") {
        const existing = await findRunningDevice(false);
        if (existing && existing.state === "device") return existing;
        return this.waitForDesktopAvdDevice(avd, signal);
      }
      return this.waitForServerAvdDevice(avd, leases, signal);
    }

    if (boot === false) {
      throw new AndroidPanelError(
        "AVD_NOT_RUNNING",
        `AVD "${avd.name}" is stopped; pass boot: true to start it`,
      );
    }

    await beforeAvdBoot?.(avd);
    if (signal?.aborted) {
      throw new AndroidPanelError("BOOT_CANCELLED", "Emulator boot cancelled");
    }

    if (avd.source === "desktop") {
      await this.bridgeRegistry.dispatchCommand(
        avd.hostId,
        {
          sessionID,
          op: "avd.start",
          args: { name: avd.name, headless: this.options.emulator.headless },
          deadlineMs: 30_000,
        },
        signal,
      );
      return this.waitForDesktopAvdDevice(avd, signal);
    }

    const adb = await this.registry.getAdbClient();
    const started = await this.avdManager.startAvd({
      avdName: avd.name,
      tools,
      adb,
      options: this.options,
      headless: this.options.emulator.headless,
      signal,
    });

    let device = await this.findServerDeviceBySerial(started.serial, leases, signal);
    if (!device) {
      device = await this.findServerDeviceBySerial(started.serial, leases, signal);
    }
    if (!device) {
      throw new AndroidPanelError(
        "DEVICE_NOT_FOUND",
        `AVD "${avd.name}" started as ${started.serial} but did not appear in adb devices`,
      );
    }
    return device;
  }

  private async findServerDeviceBySerial(
    serial: string,
    leases: Map<string, { sessionID: string; leaseId: string }>,
    signal?: AbortSignal,
  ): Promise<DeviceRecord | undefined> {
    const listed = await this.registry.listAll({ refresh: true, leases, signal });
    return listed.devices.find(
      (device) => device.source === "server" && device.serial === serial,
    );
  }

  private async waitForDesktopAvdDevice(
    avd: AvdRecord,
    signal?: AbortSignal,
  ): Promise<DeviceRecord> {
    const timeoutMs = this.bootTimeoutMs();
    const deadline = this.now() + timeoutMs;
    while (true) {
      if (signal?.aborted) {
        throw new AndroidPanelError("BOOT_CANCELLED", "Emulator boot cancelled");
      }
      const match = this.findDesktopAvdDevice(avd, this.getLeaseMap());
      if (match && match.state === "device") return match;
      if (match && match.state === "unauthorized") {
        throw new AndroidPanelError(
          "DEVICE_UNAUTHORIZED",
          `Device ${match.serial} is unauthorized; accept the USB debugging prompt on the device`,
        );
      }
      if (this.now() >= deadline) {
        throw new AndroidPanelError(
          "BOOT_TIMEOUT",
          `Timed out waiting for Desktop AVD "${avd.name}" to boot`,
        );
      }
      try {
        await sleep(
          Math.min(DESKTOP_POLL_INTERVAL_MS, Math.max(10, deadline - this.now())),
          signal,
        );
      } catch {
        throw new AndroidPanelError("BOOT_CANCELLED", "Emulator boot cancelled");
      }
    }
  }

  private async waitForServerAvdDevice(
    avd: AvdRecord,
    leases: Map<string, { sessionID: string; leaseId: string }>,
    signal?: AbortSignal,
  ): Promise<DeviceRecord> {
    const timeoutMs = this.bootTimeoutMs();
    const deadline = this.now() + timeoutMs;
    while (true) {
      if (signal?.aborted) {
        throw new AndroidPanelError("BOOT_CANCELLED", "Emulator boot cancelled");
      }
      const listed = await this.registry.listAll({ refresh: false, leases, signal });
      const currentAvd = listed.avds.find(
        (candidate) =>
          candidate.source === "server" &&
          candidate.hostId === avd.hostId &&
          candidate.name === avd.name,
      );
      const serial = currentAvd?.serial ?? avd.serial;
      const match =
        listed.devices.find(
          (device) =>
            device.source === "server" &&
            device.kind === "emulator" &&
            device.avdName === avd.name,
        ) ??
        (serial
          ? listed.devices.find(
              (device) => device.source === "server" && device.serial === serial,
            )
          : undefined);
      if (match && match.state === "device") return match;
      if (this.now() >= deadline) {
        throw new AndroidPanelError(
          "BOOT_TIMEOUT",
          `Timed out waiting for AVD "${avd.name}" to boot`,
        );
      }
      try {
        await sleep(
          Math.min(SERVER_POLL_INTERVAL_MS, Math.max(10, deadline - this.now())),
          signal,
        );
      } catch {
        throw new AndroidPanelError("BOOT_CANCELLED", "Emulator boot cancelled");
      }
    }
  }

  private async handleCrash(lease: SessionLease, crash: CrashReport, adb: AdbClient): Promise<void> {
    if (this.bySession.get(lease.sessionID)?.leaseId !== lease.leaseId) return;
    lease.latestCrash = crash;
    this.emit("crash", { sessionID: lease.sessionID, crash });

    try {
      let png: Buffer | null = null;
      let width = 0;
      let height = 0;
      let mime: "image/png" | "image/jpeg" = "image/png";
      const hubFrame = lease.hub?.getLatestFrame() ?? null;
      const hubState = lease.hub?.getState();
      if (hubFrame && (hubState?.active || hubState?.starting) && Date.now() - hubFrame.capturedAt <= FRESH_FRAME_MS) {
        // The live stream already has the crash screen; skip a multi-MB screencap.
        png = hubFrame.bytes;
        width = hubFrame.width;
        height = hubFrame.height;
        mime = hubFrame.mime;
      } else {
        try {
          const shot = await captureDisplayScreenshot(adb, lease.device);
          png = shot.png;
          width = shot.width;
          height = shot.height;
        } catch {
          const latest = lease.hub?.getLatestFrame();
          if (latest) {
            png = latest.bytes;
            width = latest.width;
            height = latest.height;
            mime = latest.mime;
          }
        }
      }
      if (png && width > 0 && height > 0) {
        if (this.bySession.get(lease.sessionID)?.leaseId !== lease.leaseId) return;
        const foreground =
          lease.device.metadata?.foreground?.component ?? crash.packageName ?? undefined;
        const entry: FilmstripEntry = this.filmstrip.record({
          sessionID: lease.sessionID,
          deviceId: lease.deviceId,
          action: "crash",
          label: (crash.summary || crash.exception || "Crash").slice(0, 120),
          actor: "system",
          capturedAt: Date.now(),
          mime,
          dataBase64: png.toString("base64"),
          width,
          height,
          ...(foreground ? { foreground } : {}),
          crashSummary: crash.summary,
        });
        this.emit("filmstrip", {
          sessionID: lease.sessionID,
          count: this.filmstrip.count(lease.sessionID),
          latest: filmstripEventEntry(entry),
        });
      }
    } catch {
      // Crash filmstrip capture is best-effort.
    }
    this.notifyChanged(lease.sessionID);
  }
}
