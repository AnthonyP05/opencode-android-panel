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
export const BRIDGE_MAX_BLOB_BYTES = 48 * 1024 * 1024;
export const BRIDGE_BLOB_TTL_MS = 5 * 60_000;
export const BRIDGE_BLOB_CHUNK_MAX_BYTES = 512 * 1024;
const DEFAULT_COMMAND_DEADLINE_MS = 30_000;
const DEFAULT_SWEEP_INTERVAL_MS = 1000;

export interface BridgeRegisterInput {
  bridgeId: string;
  platform: string;
  /** Current token of a live registration; required to take over a live bridgeId. */
  bridgeToken?: string;
  sessionIDs?: string[];
  tools?: Record<string, unknown>;
  devices?: unknown[];
  avds?: unknown[];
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
  devices: DeviceRecord[];
  avds: AvdRecord[];
  registeredAt: number;
  lastHeartbeatAt: number;
  expiresAt: number;
  commands: BridgeCommand[];
  waiters: PollWaiter[];
  pending: Map<string, PendingCommand>;
}

interface BlobRecord {
  id: string;
  filePath: string;
  size: number;
  filename: string;
  createdAt: number;
  expiresAt: number;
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
 */
export class BridgeRegistry {
  private readonly bridgeTtlMs: number;
  private readonly blobTtlMs: number;
  private readonly defaultCommandDeadlineMs: number;
  private readonly bridges = new Map<string, BridgeRecord>();
  private readonly blobs = new Map<string, BlobRecord>();
  private readonly expiryCallbacks = new Set<(bridgeId: string) => void>();
  private readonly sweepTimer: NodeJS.Timeout;
  private disposed = false;

  constructor(options: BridgeRegistryOptions = {}) {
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
    if (existing) {
      // A live bridgeId may only be taken over by its current holder; anyone
      // else has to wait for the registration to expire.
      const presented = typeof input.bridgeToken === "string" ? input.bridgeToken : "";
      if (!presented || !safeEqualToken(existing.bridgeToken, presented)) {
        const retryAfterMs = Math.max(0, existing.expiresAt - Date.now()) + 1;
        throw new AndroidPanelError(
          "BRIDGE_UNAUTHORIZED",
          `Bridge ${input.bridgeId} is already registered; retry after it expires`,
          { details: { bridgeId: input.bridgeId, retryAfterMs } },
        );
      }
      this.bridges.delete(input.bridgeId);
      this.failBridge(existing, `Bridge ${input.bridgeId} re-registered`);
    }
    const now = Date.now();
    const bridgeToken = randomBytes(32).toString("hex");
    const record: BridgeRecord = {
      bridgeId: input.bridgeId,
      bridgeToken,
      platform: input.platform ?? "unknown",
      sessionIDs: Array.isArray(input.sessionIDs) ? [...input.sessionIDs] : [],
      tools: input.tools,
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
    return { bridgeId: record.bridgeId, bridgeToken, expiresInMs: this.bridgeTtlMs };
  }

  heartbeat(input: BridgeHeartbeatInput): { ok: true; expiresInMs: number } {
    const record = this.authenticate(input.bridgeId, input.bridgeToken);
    const now = Date.now();
    record.lastHeartbeatAt = now;
    record.expiresAt = now + this.bridgeTtlMs;
    if (input.sessionIDs !== undefined) {
      record.sessionIDs = Array.isArray(input.sessionIDs) ? [...input.sessionIDs] : [];
    }
    if (input.devices !== undefined) {
      record.devices = stampDevices(input.devices, record.bridgeId);
    }
    if (input.avds !== undefined) {
      record.avds = stampAvds(input.avds, record.bridgeId);
    }
    return { ok: true, expiresInMs: this.bridgeTtlMs };
  }

  unregister(bridgeId: string, bridgeToken: string): void {
    const record = this.authenticate(bridgeId, bridgeToken);
    this.bridges.delete(bridgeId);
    this.failBridge(record, `Bridge ${bridgeId} unregistered`);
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
      return Promise.reject(new AndroidPanelError("BRIDGE_OFFLINE", `Bridge ${bridgeId} is offline`));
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

  onBridgeExpired(cb: (bridgeId: string) => void): () => void {
    this.expiryCallbacks.add(cb);
    return () => {
      this.expiryCallbacks.delete(cb);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.sweepTimer);
    for (const record of Array.from(this.bridges.values())) {
      this.failBridge(record, "Bridge registry disposed");
    }
    this.bridges.clear();
    this.blobs.clear();
    this.expiryCallbacks.clear();
  }

  // ---------------------------------------------------------------------------

  private authenticate(bridgeId: string, bridgeToken: string): BridgeRecord {
    this.pruneExpired();
    const record = this.bridges.get(bridgeId);
    if (!record || typeof bridgeToken !== "string" || !safeEqualToken(record.bridgeToken, bridgeToken)) {
      throw new AndroidPanelError("BRIDGE_UNAUTHORIZED", "Invalid bridge credentials", {
        details: { bridgeId },
      });
    }
    return record;
  }

  private pruneExpired(now: number = Date.now()): void {
    for (const [bridgeId, record] of Array.from(this.bridges.entries())) {
      if (now > record.expiresAt) {
        this.bridges.delete(bridgeId);
        this.failBridge(record, `Bridge ${bridgeId} expired`);
        for (const cb of Array.from(this.expiryCallbacks)) {
          try {
            cb(bridgeId);
          } catch {
            // Ignore listener errors.
          }
        }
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
