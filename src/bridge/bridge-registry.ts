import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { basename } from "node:path";
import {
  formatAvdId,
  formatDeviceId,
  parseDeviceId,
  type AvdRecord,
  type BridgeCommand,
  type BridgeCommandResult,
  type DeviceRecord,
} from "../types.ts";
import { AndroidPanelError, type AndroidErrorCode } from "../util/errors.ts";

export const BRIDGE_TTL_MS = 20_000;
/**
 * How long a lost bridge (missed heartbeats, or an unregister that asked to keep
 * its leases) may register again under the same id before its leases are dropped.
 */
export const BRIDGE_RECONNECT_GRACE_MS = 15_000;
export const BRIDGE_MAX_BLOB_BYTES = 48 * 1024 * 1024;
export const BRIDGE_BLOB_TTL_MS = 5 * 60_000;
export const BRIDGE_BLOB_CHUNK_MAX_BYTES = 512 * 1024;
const DEFAULT_COMMAND_DEADLINE_MS = 30_000;
const DEFAULT_SWEEP_INTERVAL_MS = 1000;

/**
 * Why bridge credentials were refused (`details.reason` of `BRIDGE_UNAUTHORIZED`):
 * - `unknown_bridge`: no live registration under this id (expired, unregistered or
 *   the server restarted). Registering again is the fix.
 * - `token_mismatch`: the id is registered to another holder. `details.retryAfterMs`
 *   says when that registration lapses unless its holder keeps heartbeating.
 */
export type BridgeAuthFailureReason = "unknown_bridge" | "token_mismatch";

export type BridgeLossReason = "expired" | "unregistered";

export type BridgeLifecycleEvent =
  /** A bridge registered. `resumed`: it returned within the grace window or re-registered live. */
  | { type: "registered"; bridgeId: string; platform: string; resumed: boolean }
  /** A bridge was lost but may still return; its leases are kept for `graceMs`. */
  | { type: "reconnecting"; bridgeId: string; reason: BridgeLossReason; graceMs: number }
  /** A bridge is gone for good: its leases must be released. */
  | { type: "gone"; bridgeId: string; reason: BridgeLossReason }
  /** A caller presented credentials the registry refused. */
  | { type: "auth_failed"; bridgeId: string; reason: BridgeAuthFailureReason };

export interface BridgeStatus {
  status: "online" | "reconnecting" | "offline";
  /** `reconnecting` only: when the grace window ends (ms epoch). */
  graceEndsAt?: number;
}

/**
 * Capability a bridge advertises at registration (`capabilities`) when it runs a
 * repeated input as one command:
 * - `key` presses the key `count` times;
 * - `scroll` performs `steps` separate swipes of `amount` each;
 * - `type` presses Enter after the text when `commit` is true.
 * A bridge that does not advertise it gets one command per key press and per
 * swipe, and a separate `key: "enter"` after `type`, as bridges always did: it
 * would ignore `count` and `commit`, and read `steps` as one longer swipe.
 */
export const BRIDGE_CAPABILITY_INPUT_BATCH = "input.batch";

export interface BridgeUnregisterOptions {
  /**
   * Keep the bridge's device leases for the reconnect grace window instead of
   * releasing them at once (a Desktop window reloading, not going away).
   */
  keepLeases?: boolean;
}

export interface BridgeRegisterInput {
  bridgeId: string;
  platform: string;
  /** Current token of a live registration; required to take over a live bridgeId. */
  bridgeToken?: string;
  sessionIDs?: string[];
  tools?: Record<string, unknown>;
  devices?: unknown[];
  avds?: unknown[];
  /** What this bridge supports beyond the base protocol (see `BRIDGE_CAPABILITY_*`). */
  capabilities?: string[];
}

export interface BridgeHeartbeatInput {
  bridgeId: string;
  bridgeToken: string;
  sessionIDs?: string[];
  devices?: unknown[];
  avds?: unknown[];
}

export interface BridgeRegistryOptions {
  bridgeTtlMs?: number;
  blobTtlMs?: number;
  sweepIntervalMs?: number;
  defaultCommandDeadlineMs?: number;
  /** Reconnect grace window; defaults to `BRIDGE_RECONNECT_GRACE_MS`, 0 disables it. */
  reconnectGraceMs?: number;
}

interface PendingCommand {
  commandId: string;
  delivered: boolean;
  settled: boolean;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

interface PollWaiter {
  settled: boolean;
  resolve: (result: { command: BridgeCommand | null }) => void;
  reject: (err: unknown) => void;
  finish: (fn: () => void) => void;
}

interface BridgeRecord {
  bridgeId: string;
  bridgeToken: string;
  platform: string;
  sessionIDs: string[];
  tools?: Record<string, unknown>;
  capabilities: Set<string>;
  devices: DeviceRecord[];
  avds: AvdRecord[];
  registeredAt: number;
  lastHeartbeatAt: number;
  expiresAt: number;
  commands: BridgeCommand[];
  waiters: PollWaiter[];
  pending: Map<string, PendingCommand>;
}

/** A lost bridge inside its reconnect grace window. */
interface ReconnectRecord {
  bridgeId: string;
  reason: BridgeLossReason;
  until: number;
  timer: NodeJS.Timeout;
}

interface BlobRecord {
  id: string;
  filePath: string;
  size: number;
  filename: string;
  createdAt: number;
  expiresAt: number;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function safeEqualToken(expected: string, candidate: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function normalizeRecords<T>(list: unknown[] | undefined): T[] {
  if (!Array.isArray(list)) return [];
  return list.filter((item): item is T => !!item && typeof item === "object" && !Array.isArray(item));
}

/**
 * Bridge devices always belong to the bridge that reported them: the server
 * stamps `source: "desktop"` and `hostId = bridgeId` (and rebuilds the id) so a
 * bridge can never impersonate another host's devices.
 */
function stampDevices(list: unknown[] | undefined, bridgeId: string): DeviceRecord[] {
  return normalizeRecords<DeviceRecord>(list).map((device) => {
    const raw = device as Partial<DeviceRecord>;
    const parsed = typeof raw.id === "string" ? parseDeviceId(raw.id) : null;
    const serial =
      typeof raw.serial === "string" && raw.serial.length > 0
        ? raw.serial
        : typeof raw.key?.serial === "string" && raw.key.serial.length > 0
          ? raw.key.serial
          : parsed?.serial;
    if (!serial) {
      return { ...device, source: "desktop" } as DeviceRecord;
    }
    const key = { source: "desktop" as const, hostId: bridgeId, serial };
    return { ...device, id: formatDeviceId(key), key, source: "desktop", serial } as DeviceRecord;
  });
}

function stampAvds(list: unknown[] | undefined, bridgeId: string): AvdRecord[] {
  return normalizeRecords<AvdRecord>(list).map((avd) => {
    const raw = avd as Partial<AvdRecord>;
    const name = typeof raw.name === "string" && raw.name.length > 0 ? raw.name : undefined;
    return {
      ...avd,
      source: "desktop",
      hostId: bridgeId,
      ...(name ? { id: formatAvdId("desktop", bridgeId, name) } : {}),
    } as AvdRecord;
  });
}

/**
 * Registry for Desktop-local bridges used when OpenCode Desktop is connected to
 * a remote server. Bridges register with a random token, heartbeat to stay alive
 * (expiring after 20s without heartbeat), poll commands, submit results, and
 * fetch staged blobs in chunks.
 *
 * A bridge that stops heartbeating is dropped at once: its token is void, its
 * devices are no longer listed and its pending commands fail with
 * `BRIDGE_OFFLINE`. It then has a grace window to register again under the same
 * id, during which its device leases are kept (see `onLifecycle`).
 */
export class BridgeRegistry {
  private readonly bridgeTtlMs: number;
  private readonly blobTtlMs: number;
  private readonly defaultCommandDeadlineMs: number;
  private readonly reconnectGraceMs: number;
  private readonly bridges = new Map<string, BridgeRecord>();
  private readonly reconnecting = new Map<string, ReconnectRecord>();
  private readonly blobs = new Map<string, BlobRecord>();
  private readonly expiryCallbacks = new Set<(bridgeId: string) => void>();
  private readonly lifecycleCallbacks = new Set<(event: BridgeLifecycleEvent) => void>();
  private readonly sessionCallbacks = new Set<(bridgeId: string, sessionIDs: string[]) => void>();
  private readonly sweepTimer: NodeJS.Timeout;
  private disposed = false;

  constructor(options: BridgeRegistryOptions = {}) {
    this.reconnectGraceMs =
      typeof options.reconnectGraceMs === "number" &&
      Number.isFinite(options.reconnectGraceMs) &&
      options.reconnectGraceMs >= 0
        ? options.reconnectGraceMs
        : BRIDGE_RECONNECT_GRACE_MS;
    this.bridgeTtlMs =
      typeof options.bridgeTtlMs === "number" && options.bridgeTtlMs > 0 ? options.bridgeTtlMs : BRIDGE_TTL_MS;
    this.blobTtlMs =
      typeof options.blobTtlMs === "number" && options.blobTtlMs > 0 ? options.blobTtlMs : BRIDGE_BLOB_TTL_MS;
    this.defaultCommandDeadlineMs =
      typeof options.defaultCommandDeadlineMs === "number" && options.defaultCommandDeadlineMs > 0
        ? options.defaultCommandDeadlineMs
        : DEFAULT_COMMAND_DEADLINE_MS;
    const sweepInterval =
      typeof options.sweepIntervalMs === "number" && options.sweepIntervalMs > 0
        ? options.sweepIntervalMs
        : DEFAULT_SWEEP_INTERVAL_MS;
    this.sweepTimer = setInterval(() => {
      this.pruneExpired();
      this.pruneBlobs();
    }, sweepInterval);
    this.sweepTimer.unref?.();
  }

  register(input: BridgeRegisterInput): { bridgeId: string; bridgeToken: string; expiresInMs: number } {
    if (!input.bridgeId || typeof input.bridgeId !== "string") {
      throw new AndroidPanelError("INVALID_ARGUMENT", "bridgeId is required");
    }
    this.pruneExpired();
    const existing = this.bridges.get(input.bridgeId);
    let resumed = false;
    if (existing) {
      // A live bridgeId may only be taken over by its current holder; anyone
      // else has to wait for the registration to expire.
      const presented = typeof input.bridgeToken === "string" ? input.bridgeToken : "";
      if (!presented || !safeEqualToken(existing.bridgeToken, presented)) {
        const retryAfterMs = Math.max(0, existing.expiresAt - Date.now()) + 1;
        this.emitLifecycle({ type: "auth_failed", bridgeId: input.bridgeId, reason: "token_mismatch" });
        throw new AndroidPanelError(
          "BRIDGE_UNAUTHORIZED",
          `Bridge ${input.bridgeId} is already registered; retry after it expires`,
          { details: { bridgeId: input.bridgeId, reason: "token_mismatch", retryAfterMs } },
        );
      }
      this.bridges.delete(input.bridgeId);
      this.failBridge(existing, `Bridge ${input.bridgeId} re-registered`);
      resumed = true;
    }
    // A bridge returning inside its grace window resumes: the lost registration
    // has no token left to present, so the id alone identifies it (exactly as
    // for any id that is not currently registered).
    if (this.clearReconnecting(input.bridgeId)) resumed = true;
    const now = Date.now();
    const bridgeToken = randomBytes(32).toString("hex");
    const record: BridgeRecord = {
      bridgeId: input.bridgeId,
      bridgeToken,
      platform: input.platform ?? "unknown",
      sessionIDs: stringList(input.sessionIDs),
      tools: input.tools,
      capabilities: new Set(stringList(input.capabilities)),
      devices: stampDevices(input.devices, input.bridgeId),
      avds: stampAvds(input.avds, input.bridgeId),
      registeredAt: now,
      lastHeartbeatAt: now,
      expiresAt: now + this.bridgeTtlMs,
      commands: [],
      waiters: [],
      pending: new Map(),
    };
    this.bridges.set(record.bridgeId, record);
    this.emitLifecycle({ type: "registered", bridgeId: record.bridgeId, platform: record.platform, resumed });
    this.emitActiveSessions(record);
    return { bridgeId: record.bridgeId, bridgeToken, expiresInMs: this.bridgeTtlMs };
  }

  heartbeat(input: BridgeHeartbeatInput): { ok: true; expiresInMs: number } {
    const record = this.authenticate(input.bridgeId, input.bridgeToken);
    const now = Date.now();
    record.lastHeartbeatAt = now;
    record.expiresAt = now + this.bridgeTtlMs;
    if (input.devices !== undefined) {
      record.devices = stampDevices(input.devices, record.bridgeId);
    }
    if (input.avds !== undefined) {
      record.avds = stampAvds(input.avds, record.bridgeId);
    }
    // A heartbeat without `sessionIDs` (one that only authenticates a bridge
    // event) says nothing about which sessions the Desktop has open.
    if (input.sessionIDs !== undefined) {
      record.sessionIDs = stringList(input.sessionIDs);
      this.emitActiveSessions(record);
    }
    return { ok: true, expiresInMs: this.bridgeTtlMs };
  }

  /**
   * Drops a registration. Its device leases are released at once, unless
   * `keepLeases` asks for the reconnect grace window (see `onLifecycle`).
   */
  unregister(bridgeId: string, bridgeToken: string, options: BridgeUnregisterOptions = {}): void {
    const record = this.authenticate(bridgeId, bridgeToken);
    this.bridges.delete(bridgeId);
    this.failBridge(record, `Bridge ${bridgeId} unregistered`);
    this.bridgeLost(bridgeId, "unregistered", options.keepLeases === true);
  }

  /** Whether a bridge is registered, inside its reconnect grace window, or unknown. */
  getBridgeStatus(bridgeId: string): BridgeStatus {
    this.pruneExpired();
    if (this.bridges.has(bridgeId)) return { status: "online" };
    const grace = this.reconnecting.get(bridgeId);
    if (grace) return { status: "reconnecting", graceEndsAt: grace.until };
    return { status: "offline" };
  }

  /** Whether a registered bridge advertised `capability` when it registered. */
  hasCapability(bridgeId: string, capability: string): boolean {
    return this.bridges.get(bridgeId)?.capabilities.has(capability) === true;
  }

  /** Whether a registered bridge currently reports a device with this serial. */
  hasDevice(bridgeId: string, serial: string): boolean {
    this.pruneExpired();
    const record = this.bridges.get(bridgeId);
    return !!record && record.devices.some((device) => device.serial === serial);
  }

  listDevices(): DeviceRecord[] {
    this.pruneExpired();
    const out: DeviceRecord[] = [];
    for (const record of this.bridges.values()) {
      for (const device of record.devices) out.push(device);
    }
    return out;
  }

  listAvds(): AvdRecord[] {
    this.pruneExpired();
    const out: AvdRecord[] = [];
    for (const record of this.bridges.values()) {
      for (const avd of record.avds) out.push(avd);
    }
    return out;
  }

  dispatchCommand<T = unknown>(
    bridgeId: string,
    cmd: Omit<BridgeCommand, "commandId">,
    signal?: AbortSignal,
  ): Promise<T> {
    this.pruneExpired();
    const record = this.bridges.get(bridgeId);
    if (!record) {
      const grace = this.reconnecting.get(bridgeId);
      return Promise.reject(
        grace
          ? new AndroidPanelError("BRIDGE_OFFLINE", `Bridge ${bridgeId} is reconnecting`, {
              details: { bridgeId, reconnecting: true, retryAfterMs: Math.max(0, grace.until - Date.now()) },
            })
          : new AndroidPanelError("BRIDGE_OFFLINE", `Bridge ${bridgeId} is offline`),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new AndroidPanelError("OPERATION_CANCELLED", `Bridge command "${cmd.op}" cancelled`, {
          mayHaveExecuted: false,
        }),
      );
    }

    const commandId = `cmd_${randomUUID()}`;
    const command: BridgeCommand = {
      commandId,
      sessionID: cmd.sessionID,
      ...(cmd.deviceSerial !== undefined ? { deviceSerial: cmd.deviceSerial } : {}),
      op: cmd.op,
      args: cmd.args ?? {},
      ...(cmd.blob !== undefined ? { blob: cmd.blob } : {}),
      deadlineMs: cmd.deadlineMs,
    };
    const timeoutMs =
      typeof cmd.deadlineMs === "number" && Number.isFinite(cmd.deadlineMs) && cmd.deadlineMs > 0
        ? cmd.deadlineMs
        : this.defaultCommandDeadlineMs;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      let onAbort: (() => void) | null = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      };

      const finish = (ok: boolean, value: unknown) => {
        if (settled) return;
        settled = true;
        pending.settled = true;
        cleanup();
        record.pending.delete(commandId);
        if (ok) resolve(value as T);
        else reject(value);
      };

      const pending: PendingCommand = {
        commandId,
        delivered: false,
        settled: false,
        resolve: (value: unknown) => finish(true, value),
        reject: (err: unknown) => finish(false, err),
        cleanup,
      };

      onAbort = () => {
        const idx = record.commands.findIndex((c) => c.commandId === commandId);
        if (idx >= 0) record.commands.splice(idx, 1);
        const err = new AndroidPanelError("OPERATION_CANCELLED", `Bridge command "${cmd.op}" cancelled`, {
          mayHaveExecuted: pending.delivered,
        });
        finish(false, err);
      };

      record.pending.set(commandId, pending);
      timer = setTimeout(() => {
        const idx = record.commands.findIndex((c) => c.commandId === commandId);
        if (idx >= 0) record.commands.splice(idx, 1);
        const err = new AndroidPanelError(
          "OPERATION_TIMEOUT",
          `Bridge command "${cmd.op}" timed out after ${timeoutMs}ms`,
          { mayHaveExecuted: pending.delivered },
        );
        finish(false, err);
      }, timeoutMs);
      timer.unref?.();

      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      record.commands.push(command);
      this.wakeWaiters(record);
    });
  }

  pollCommand(
    bridgeId: string,
    bridgeToken: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<{ command: BridgeCommand | null }> {
    const record = this.authenticate(bridgeId, bridgeToken);
    if (signal?.aborted) {
      return Promise.reject(new AndroidPanelError("OPERATION_CANCELLED", "Bridge command poll cancelled"));
    }

    if (record.commands.length > 0) {
      const command = record.commands.shift()!;
      const pending = record.pending.get(command.commandId);
      if (pending) pending.delivered = true;
      return Promise.resolve({ command });
    }

    const ms = typeof waitMs === "number" && Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0;
    if (ms <= 0) return Promise.resolve({ command: null });

    return new Promise<{ command: BridgeCommand | null }>((resolve, reject) => {
      const waiter: PollWaiter = {
        settled: false,
        resolve,
        reject,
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
        const idx = record.waiters.indexOf(waiter);
        if (idx >= 0) record.waiters.splice(idx, 1);
        fn();
      };

      timer = setTimeout(() => {
        waiter.finish(() => resolve({ command: null }));
      }, ms);
      timer.unref?.();

      if (signal) {
        onAbort = () => {
          waiter.finish(() => reject(new AndroidPanelError("OPERATION_CANCELLED", "Bridge command poll cancelled")));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      record.waiters.push(waiter);
    });
  }

  submitResult(bridgeId: string, bridgeToken: string, result: BridgeCommandResult): { ok: true } {
    const record = this.authenticate(bridgeId, bridgeToken);
    const pending = record.pending.get(result.commandId);
    if (!pending || pending.settled) {
      return { ok: true };
    }
    if (result.ok) {
      pending.resolve(result.result);
    } else {
      const code = (result.error?.code ?? "COMMAND_FAILED") as AndroidErrorCode;
      const message = result.error?.message ?? "Bridge command failed";
      pending.reject(
        new AndroidPanelError(code, message, {
          mayHaveExecuted: result.error?.mayHaveExecuted ?? pending.delivered,
        }),
      );
    }
    return { ok: true };
  }

  async stageBlob(filePath: string, maxBytes?: number): Promise<{ id: string; size: number; filename: string }> {
    let info;
    try {
      info = await stat(filePath);
    } catch (err) {
      throw new AndroidPanelError("APK_NOT_FOUND", `Blob file not found: ${filePath}`, { cause: err });
    }
    if (!info.isFile()) {
      throw new AndroidPanelError("APK_NOT_FOUND", `Blob path is not a file: ${filePath}`);
    }
    const limit =
      typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
        ? Math.min(maxBytes, BRIDGE_MAX_BLOB_BYTES)
        : BRIDGE_MAX_BLOB_BYTES;
    if (info.size > BRIDGE_MAX_BLOB_BYTES) {
      throw new AndroidPanelError(
        "APK_TOO_LARGE_FOR_BRIDGE",
        `Blob is ${info.size} bytes; bridge limit is ${BRIDGE_MAX_BLOB_BYTES} bytes`,
        { details: { size: info.size, limit: BRIDGE_MAX_BLOB_BYTES } },
      );
    }
    if (info.size > limit) {
      throw new AndroidPanelError(
        "APK_TOO_LARGE_FOR_BRIDGE",
        `Blob is ${info.size} bytes; limit is ${limit} bytes`,
        { details: { size: info.size, limit } },
      );
    }
    const now = Date.now();
    this.pruneBlobs(now);
    const id = randomUUID();
    const filename = basename(filePath);
    const record: BlobRecord = {
      id,
      filePath,
      size: info.size,
      filename,
      createdAt: now,
      expiresAt: now + this.blobTtlMs,
    };
    this.blobs.set(id, record);
    return { id, size: record.size, filename };
  }

  async readBlobChunk(
    bridgeId: string,
    bridgeToken: string,
    blobId: string,
    offset: number,
    length: number,
  ): Promise<{ dataBase64: string; eof: boolean; totalSize: number }> {
    this.authenticate(bridgeId, bridgeToken);
    this.pruneBlobs();
    const blob = this.blobs.get(blobId);
    if (!blob) {
      throw new AndroidPanelError("APK_NOT_FOUND", `Blob ${blobId} not found or expired`);
    }
    if (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Invalid blob offset");
    }
    if (typeof length !== "number" || !Number.isFinite(length) || length <= 0) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Invalid blob length");
    }
    const start = Math.floor(offset);
    const requested = Math.min(Math.floor(length), BRIDGE_BLOB_CHUNK_MAX_BYTES);
    if (start >= blob.size) {
      return { dataBase64: "", eof: true, totalSize: blob.size };
    }
    const toRead = Math.min(requested, blob.size - start);
    let handle;
    try {
      handle = await open(blob.filePath, "r");
    } catch (err) {
      throw new AndroidPanelError("APK_NOT_FOUND", "Blob file is no longer available", { cause: err });
    }
    try {
      const buffer = Buffer.allocUnsafe(toRead);
      let bytesRead = 0;
      while (bytesRead < toRead) {
        const { bytesRead: n } = await handle.read(buffer, bytesRead, toRead - bytesRead, start + bytesRead);
        if (n <= 0) break;
        bytesRead += n;
      }
      const data = bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead);
      const eof = start + bytesRead >= blob.size;
      return { dataBase64: data.toString("base64"), eof, totalSize: blob.size };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /**
   * Fires the moment a registration lapses for missed heartbeats. The bridge may
   * still return inside its grace window: release leases on the `gone` event of
   * `onLifecycle`, not here.
   */
  onBridgeExpired(cb: (bridgeId: string) => void): () => void {
    this.expiryCallbacks.add(cb);
    return () => {
      this.expiryCallbacks.delete(cb);
    };
  }

  /**
   * Bridge lifecycle: `registered`, then on loss either `reconnecting` followed
   * by `registered` (resumed) or `gone`, or `gone` straight away when there is
   * no grace window. Device leases of a bridge are released on `gone` only.
   */
  onLifecycle(cb: (event: BridgeLifecycleEvent) => void): () => void {
    this.lifecycleCallbacks.add(cb);
    return () => {
      this.lifecycleCallbacks.delete(cb);
    };
  }

  /**
   * Fires with the sessions a bridge reports as open on its Desktop, on
   * registration and on every heartbeat that carries `sessionIDs`. The Desktop
   * renders its own devices locally, so this is the only sign the server gets
   * that somebody is still looking at one.
   */
  onActiveSessions(cb: (bridgeId: string, sessionIDs: string[]) => void): () => void {
    this.sessionCallbacks.add(cb);
    return () => {
      this.sessionCallbacks.delete(cb);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.sweepTimer);
    for (const grace of this.reconnecting.values()) clearTimeout(grace.timer);
    this.reconnecting.clear();
    for (const record of Array.from(this.bridges.values())) {
      this.failBridge(record, "Bridge registry disposed");
    }
    this.bridges.clear();
    this.blobs.clear();
    this.expiryCallbacks.clear();
    this.lifecycleCallbacks.clear();
    this.sessionCallbacks.clear();
  }

  // ---------------------------------------------------------------------------

  private authenticate(bridgeId: string, bridgeToken: string): BridgeRecord {
    this.pruneExpired();
    const record = this.bridges.get(bridgeId);
    if (!record) {
      // Expired, unregistered, or registered with a server that has restarted:
      // the caller holds a token for a registration that no longer exists.
      this.emitLifecycle({ type: "auth_failed", bridgeId, reason: "unknown_bridge" });
      throw new AndroidPanelError(
        "BRIDGE_UNAUTHORIZED",
        `Bridge ${bridgeId} is not registered; register again`,
        { details: { bridgeId, reason: "unknown_bridge" } },
      );
    }
    if (typeof bridgeToken !== "string" || !safeEqualToken(record.bridgeToken, bridgeToken)) {
      const retryAfterMs = Math.max(0, record.expiresAt - Date.now()) + 1;
      this.emitLifecycle({ type: "auth_failed", bridgeId, reason: "token_mismatch" });
      throw new AndroidPanelError("BRIDGE_UNAUTHORIZED", "Invalid bridge credentials", {
        details: { bridgeId, reason: "token_mismatch", retryAfterMs },
      });
    }
    return record;
  }

  private pruneExpired(now: number = Date.now()): void {
    for (const [bridgeId, record] of Array.from(this.bridges.entries())) {
      // A listener below may call back into the registry and prune again: an
      // entry of this snapshot may already have been handled.
      if (now > record.expiresAt && this.bridges.get(bridgeId) === record) {
        this.bridges.delete(bridgeId);
        this.failBridge(record, `Bridge ${bridgeId} expired`);
        for (const cb of Array.from(this.expiryCallbacks)) {
          try {
            cb(bridgeId);
          } catch {
            // Ignore listener errors.
          }
        }
        this.bridgeLost(bridgeId, "expired", true);
      }
    }
  }

  /**
   * A registration ended. With `grace` the bridge is held as `reconnecting` and
   * reported `gone` only if it has not registered again when the window closes.
   */
  private bridgeLost(bridgeId: string, reason: BridgeLossReason, grace: boolean): void {
    this.clearReconnecting(bridgeId);
    if (!grace || this.reconnectGraceMs <= 0 || this.disposed) {
      this.emitLifecycle({ type: "gone", bridgeId, reason });
      return;
    }
    const timer = setTimeout(() => {
      if (this.reconnecting.get(bridgeId)?.timer !== timer) return;
      this.reconnecting.delete(bridgeId);
      this.emitLifecycle({ type: "gone", bridgeId, reason });
    }, this.reconnectGraceMs);
    timer.unref?.();
    this.reconnecting.set(bridgeId, {
      bridgeId,
      reason,
      until: Date.now() + this.reconnectGraceMs,
      timer,
    });
    this.emitLifecycle({ type: "reconnecting", bridgeId, reason, graceMs: this.reconnectGraceMs });
  }

  private clearReconnecting(bridgeId: string): boolean {
    const grace = this.reconnecting.get(bridgeId);
    if (!grace) return false;
    clearTimeout(grace.timer);
    this.reconnecting.delete(bridgeId);
    return true;
  }

  private emitLifecycle(event: BridgeLifecycleEvent): void {
    for (const cb of Array.from(this.lifecycleCallbacks)) {
      try {
        cb(event);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  private emitActiveSessions(record: BridgeRecord): void {
    if (this.sessionCallbacks.size === 0) return;
    const sessionIDs = [...record.sessionIDs];
    for (const cb of Array.from(this.sessionCallbacks)) {
      try {
        cb(record.bridgeId, sessionIDs);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  private pruneBlobs(now: number = Date.now()): void {
    for (const [id, blob] of Array.from(this.blobs.entries())) {
      if (now > blob.expiresAt) this.blobs.delete(id);
    }
  }

  private failBridge(record: BridgeRecord, message: string): void {
    for (const waiter of record.waiters.splice(0)) {
      if (!waiter.settled) {
        waiter.finish(() => waiter.reject(new AndroidPanelError("BRIDGE_OFFLINE", message)));
      }
    }
    record.commands.length = 0;
    for (const pending of Array.from(record.pending.values())) {
      if (!pending.settled) {
        pending.reject(
          new AndroidPanelError("BRIDGE_OFFLINE", message, { mayHaveExecuted: pending.delivered }),
        );
      }
    }
    record.pending.clear();
  }

  private wakeWaiters(record: BridgeRecord): void {
    while (record.waiters.length > 0 && record.commands.length > 0) {
      const waiter = record.waiters.shift()!;
      if (waiter.settled) continue;
      const command = record.commands.shift()!;
      const pending = record.pending.get(command.commandId);
      if (pending && !pending.settled) pending.delivered = true;
      waiter.finish(() => waiter.resolve({ command }));
    }
  }
}
