import { randomUUID } from "node:crypto";
import type { BridgeRegistry } from "../bridge/bridge-registry";
import type { ResolvedPluginOptions } from "../options";
import { FrameHub, type ScreenStateProbe } from "../stream/frame-hub";
import { LocalWsServer } from "../stream/local-ws";
import {
  parseDeviceId,
  type AvdRecord,
  type CrashReport,
  type DeviceKey,
  type DeviceMetadata,
  type DeviceRecord,
  type FilmstripEntry,
  type FormFactorPresetId,
  type ResolvedTools,
} from "../types";
import { sleep } from "../util/async";
import { AndroidPanelError } from "../util/errors";
import type { SnapshotStore } from "./adb/accessibility";
import type { AdbClient } from "./adb/client";
import type { AvdManager } from "./adb/avd";
import { detectActiveFormFactor } from "./adb/form-factor";
import { captureScreenshotPng } from "./adb/input";
import { fetchLatestCrash } from "./adb/logcat";
import { computeDeviceDisplay } from "./adb/metadata";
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

export type PanelEventName = "changed" | "activity" | "touch" | "crash" | "filmstrip";
export type PanelEventEmitter = (name: PanelEventName, data: Record<string, unknown>) => void;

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
}

export interface AttachTarget {
  deviceId?: string;
  serial?: string;
  avdName?: string;
  boot?: boolean;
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
  private readonly now: () => number;
  private readonly bySession = new Map<string, SessionLease>();
  private readonly byDevice = new Map<string, string>();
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
  ): Promise<SessionLease> {
    if (typeof sessionID !== "string" || sessionID.trim().length === 0) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "sessionID is required");
    }
    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Attach cancelled");
    }
    // One attach/detach at a time per session: no duplicate leases or orphan hubs.
    return this.withLock(this.sessionLocks, sessionID, () => this.attachLocked(sessionID, target, signal));
  }

  private async attachLocked(
    sessionID: string,
    target: AttachTarget,
    signal?: AbortSignal,
  ): Promise<SessionLease> {
    if (this.disposed) {
      throw new AndroidPanelError("COMMAND_FAILED", "Android panel is shutting down");
    }
    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Attach cancelled");
    }

    const initial = await this.registry.listAll({
      refresh: false,
      leases: this.getLeaseMap(),
      signal,
    });
    let tools = initial.tools;
    const devices = [...initial.devices];
    const avds = [...initial.avds];

    let device: DeviceRecord | undefined;
    let avdHint: { name: string; source?: "server" | "desktop"; hostId?: string } | undefined;

    if (target.avdName) {
      avdHint = { name: target.avdName };
    }

    if (target.deviceId) {
      const parsed = parseDeviceId(target.deviceId);
      if (parsed?.avdName) {
        avdHint = {
          name: parsed.avdName,
          source: parsed.source,
          hostId: parsed.hostId,
        };
      } else if (parsed?.serial) {
        device =
          devices.find((d) => d.id === target.deviceId) ??
          devices.find(
            (d) =>
              d.source === parsed.source &&
              d.serial === parsed.serial &&
              (!parsed.hostId || d.key.hostId === parsed.hostId),
          );
        if (!device) {
          const refreshed = await this.registry.listAll({
            refresh: true,
            leases: this.getLeaseMap(),
            signal,
          });
          tools = refreshed.tools;
          devices.splice(0, devices.length, ...refreshed.devices);
          avds.splice(0, avds.length, ...refreshed.avds);
          device =
            devices.find((d) => d.id === target.deviceId) ??
            devices.find(
              (d) =>
                d.source === parsed.source &&
                d.serial === parsed.serial &&
                (!parsed.hostId || d.key.hostId === parsed.hostId),
            );
        }
      } else {
        device =
          devices.find((d) => d.id === target.deviceId) ??
          devices.find((d) => d.serial === target.deviceId);
        if (!device) {
          const refreshed = await this.registry.listAll({
            refresh: true,
            leases: this.getLeaseMap(),
            signal,
          });
          tools = refreshed.tools;
          devices.splice(0, devices.length, ...refreshed.devices);
          avds.splice(0, avds.length, ...refreshed.avds);
          device =
            devices.find((d) => d.id === target.deviceId) ??
            devices.find((d) => d.serial === target.deviceId);
        }
      }
    } else if (!avdHint && target.serial) {
      device =
        devices.find((d) => d.serial === target.serial) ??
        devices.find((d) => d.id === target.serial);
      if (!device) {
        const refreshed = await this.registry.listAll({
          refresh: true,
          leases: this.getLeaseMap(),
          signal,
        });
        tools = refreshed.tools;
        devices.splice(0, devices.length, ...refreshed.devices);
        avds.splice(0, avds.length, ...refreshed.avds);
        device =
          devices.find((d) => d.serial === target.serial) ??
          devices.find((d) => d.id === target.serial);
      }
    }

    if (!device && avdHint) {
      const hint = avdHint;
      let avd = avds.find(
        (candidate) =>
          candidate.name === hint.name &&
          (!hint.source || candidate.source === hint.source) &&
          (!hint.hostId || candidate.hostId === hint.hostId),
      );
      if (!avd) {
        const refreshed = await this.registry.listAll({
          refresh: true,
          leases: this.getLeaseMap(),
          signal,
        });
        tools = refreshed.tools;
        devices.splice(0, devices.length, ...refreshed.devices);
        avds.splice(0, avds.length, ...refreshed.avds);
        avd = avds.find(
          (candidate) =>
            candidate.name === hint.name &&
            (!hint.source || candidate.source === hint.source) &&
            (!hint.hostId || candidate.hostId === hint.hostId),
        );
      }
      if (!avd) {
        throw new AndroidPanelError("AVD_NOT_FOUND", `AVD "${hint.name}" was not found`);
      }
      device = await this.resolveAvdDevice(
        sessionID,
        avd,
        target.boot,
        tools,
        this.getLeaseMap(),
        signal,
      );
    }

    if (!device) {
      if (!target.deviceId && !target.avdName && !target.serial) {
        throw new AndroidPanelError(
          "INVALID_ARGUMENT",
          "deviceId, serial, or avdName is required",
        );
      }
      throw new AndroidPanelError(
        "DEVICE_NOT_FOUND",
        `Android device not found: ${target.deviceId ?? target.serial ?? target.avdName ?? ""}`,
      );
    }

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

    const resolved = device;
    // One session at a time may bind a device: the ownership check and the lease
    // registration below must not interleave with another session's attach.
    return this.withLock(this.deviceLocks, resolved.id, () => this.bindLease(sessionID, resolved, signal));
  }

  private async bindLease(sessionID: string, device: DeviceRecord, signal?: AbortSignal): Promise<SessionLease> {
    if (this.disposed) {
      throw new AndroidPanelError("COMMAND_FAILED", "Android panel is shutting down");
    }
    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Attach cancelled");
    }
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
      await this.detachInternal(sessionID);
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
      ...(bridgeId ? { bridgeId } : {}),
    };

    if (device.source === "server") {
      const currentTools = await this.registry.getTools();
      const adb = await this.registry.getAdbClient();
      const adbPath = currentTools.adb.path;
      if (!adbPath) {
        throw new AndroidPanelError("ADB_NOT_FOUND", "Android Debug Bridge (adb) was not found");
      }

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
        env: buildSdkEnv(currentTools),
        getDisplayId: () =>
          (lease.device.metadata as (DeviceMetadata & { activeDisplayId?: string }) | undefined)?.activeDisplayId,
        checkScreenState: async () => {
          if (this.bySession.get(sessionID)?.leaseId !== lease.leaseId) return null;
          const metadata = await this.registry.refreshDeviceMetadata(device.id, AbortSignal.timeout(10_000));
          if (!metadata) return null;
          if (this.bySession.get(sessionID)?.leaseId === lease.leaseId) {
            lease.device = this.registry.applyMetadata(lease.device, metadata);
          }
          return screenStateFromMetadata(metadata);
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
    this.notifyChanged(sessionID);
    return lease;
  }

  async detach(sessionID: string): Promise<void> {
    if (!this.bySession.has(sessionID) && !this.sessionLocks.has(sessionID)) return;
    await this.withLock(this.sessionLocks, sessionID, () => this.detachInternal(sessionID));
  }

  private async detachInternal(sessionID: string): Promise<void> {
    const lease = this.bySession.get(sessionID);
    if (!lease) return;
    this.bySession.delete(sessionID);
    if (this.byDevice.get(lease.deviceId) === sessionID) {
      this.byDevice.delete(lease.deviceId);
    }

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
    await this.detach(sessionID);
  }

  async onBridgeExpired(bridgeId: string): Promise<void> {
    const sessions: string[] = [];
    for (const lease of this.bySession.values()) {
      if (
        lease.bridgeId === bridgeId ||
        (lease.device.source === "desktop" && lease.device.key.hostId === bridgeId)
      ) {
        sessions.push(lease.sessionID);
      }
    }
    await Promise.all(sessions.map((sessionID) => this.detach(sessionID)));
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
        void this.detach(lease.sessionID).catch(() => {});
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

  private async resolveAvdDevice(
    sessionID: string,
    avd: AvdRecord,
    boot: boolean | undefined,
    tools: ResolvedTools,
    leases: Map<string, { sessionID: string; leaseId: string }>,
    signal?: AbortSignal,
  ): Promise<DeviceRecord> {
    const findRunningDevice = async (refresh: boolean): Promise<DeviceRecord | undefined> => {
      if (avd.source === "desktop") {
        const list = this.bridgeRegistry.listDevices();
        const currentAvd = this.bridgeRegistry
          .listAvds()
          .find(
            (candidate) =>
              candidate.source === "desktop" &&
              candidate.hostId === avd.hostId &&
              candidate.name === avd.name,
          );
        const serial = currentAvd?.serial ?? avd.serial;
        return (
          list.find(
            (candidate) =>
              candidate.source === "desktop" &&
              candidate.key.hostId === avd.hostId &&
              candidate.avdName === avd.name,
          ) ??
          (serial
            ? list.find(
                (candidate) =>
                  candidate.source === "desktop" &&
                  candidate.key.hostId === avd.hostId &&
                  candidate.serial === serial,
              )
            : undefined)
        );
      }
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
      const devices = this.bridgeRegistry.listDevices();
      const currentAvd = this.bridgeRegistry
        .listAvds()
        .find(
          (candidate) =>
            candidate.source === "desktop" &&
            candidate.hostId === avd.hostId &&
            candidate.name === avd.name,
        );
      const serial = currentAvd?.serial ?? avd.serial;
      const match =
        devices.find(
          (device) =>
            device.source === "desktop" &&
            device.key.hostId === avd.hostId &&
            device.avdName === avd.name,
        ) ??
        (serial
          ? devices.find(
              (device) =>
                device.source === "desktop" &&
                device.key.hostId === avd.hostId &&
                device.serial === serial,
            )
          : undefined);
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
