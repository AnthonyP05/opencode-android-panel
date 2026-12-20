import { randomUUID } from "node:crypto";
import { AndroidPanelError } from "../util/errors.ts";

export type OperationActor = "agent" | "human" | "system";

export interface BusyState {
  opId: string;
  actor: OperationActor;
  action: string;
  since: number;
}

export interface OperationQueueCallbacks {
  onBusyChange?: (deviceId: string, sessionID: string, busy: BusyState | null) => void;
}

export interface EnqueueOptions<T> {
  deviceId: string;
  sessionID: string;
  actor: OperationActor;
  action: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  run: (signal: AbortSignal, markDispatched: () => void) => Promise<T>;
}

interface QueueEntry {
  opId: string;
  deviceId: string;
  sessionID: string;
  actor: OperationActor;
  action: string;
  timeoutMs?: number;
  run: EnqueueOptions<unknown>["run"];
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  controller: AbortController;
  dispatched: boolean;
  settled: boolean;
  released: boolean;
  startedAt: number;
  timer: NodeJS.Timeout | null;
  externalSignal?: AbortSignal;
  onAbort: (() => void) | null;
}

interface DeviceQueue {
  running: QueueEntry | null;
  waiting: QueueEntry[];
}

type FailureKind = "timeout" | "cancel";

/**
 * Per-device FIFO actor queue. Ensures only one device operation executes at a time
 * while giving humans priority over queued/active agent work (humans are rejected
 * with DEVICE_BUSY rather than racing the agent).
 */
export class OperationQueue {
  private readonly callbacks: OperationQueueCallbacks;
  private readonly devices = new Map<string, DeviceQueue>();

  constructor(callbacks: OperationQueueCallbacks = {}) {
    this.callbacks = callbacks;
  }

  enqueue<T>(opts: EnqueueOptions<T>): Promise<T> {
    const { deviceId, sessionID, actor, action } = opts;

    if (opts.signal?.aborted) {
      return Promise.reject(
        new AndroidPanelError("OPERATION_CANCELLED", `Operation "${action}" cancelled`, { mayHaveExecuted: false }),
      );
    }

    let device = this.devices.get(deviceId);
    if (actor === "human") {
      const agentActive = device?.running?.actor === "agent";
      const agentQueued = device?.waiting.some((entry) => entry.actor === "agent") ?? false;
      if (agentActive || agentQueued) {
        return Promise.reject(
          new AndroidPanelError("DEVICE_BUSY", "Agent is currently controlling this device", {
            details: { deviceId, action },
          }),
        );
      }
    }

    if (!device) {
      device = { running: null, waiting: [] };
      this.devices.set(deviceId, device);
    }
    const queue = device;

    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      const entry: QueueEntry = {
        opId: randomUUID(),
        deviceId,
        sessionID,
        actor,
        action,
        timeoutMs: opts.timeoutMs,
        run: opts.run as EnqueueOptions<unknown>["run"],
        resolve: resolve as (value: unknown) => void,
        reject,
        controller,
        dispatched: false,
        settled: false,
        released: false,
        startedAt: 0,
        timer: null,
        externalSignal: opts.signal,
        onAbort: null,
      };

      if (typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.failEntry(deviceId, entry, "timeout");
        }, opts.timeoutMs);
      }

      if (opts.signal) {
        const signal = opts.signal;
        const onAbort = () => {
          const reason = signal.reason;
          const text = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : undefined;
          this.failEntry(deviceId, entry, "cancel", text);
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      queue.waiting.push(entry);
      this.pump(deviceId);
    });
  }

  getBusy(deviceId: string): BusyState | null {
    const running = this.devices.get(deviceId)?.running;
    if (!running) return null;
    return { opId: running.opId, actor: running.actor, action: running.action, since: running.startedAt };
  }

  getDepth(deviceId: string): number {
    const device = this.devices.get(deviceId);
    if (!device) return 0;
    return device.waiting.length + (device.running ? 1 : 0);
  }

  cancelDevice(deviceId: string, reason?: string): void {
    const device = this.devices.get(deviceId);
    if (!device) return;

    const waiting = device.waiting;
    device.waiting = [];
    for (const entry of waiting) {
      this.rejectQueued(entry, "cancel", reason);
    }

    const running = device.running;
    if (running) {
      this.abortRunning(deviceId, device, running, "cancel", reason);
    }

    if (!device.running && device.waiting.length === 0) {
      this.devices.delete(deviceId);
    }
  }

  cancelSession(sessionID: string, reason?: string): void {
    for (const [deviceId, device] of Array.from(this.devices.entries())) {
      const keep: QueueEntry[] = [];
      const cancelled: QueueEntry[] = [];
      for (const entry of device.waiting) {
        if (entry.sessionID === sessionID) cancelled.push(entry);
        else keep.push(entry);
      }
      device.waiting = keep;
      for (const entry of cancelled) {
        this.rejectQueued(entry, "cancel", reason);
      }

      if (device.running && device.running.sessionID === sessionID) {
        this.abortRunning(deviceId, device, device.running, "cancel", reason);
      }

      if (!device.running && device.waiting.length === 0) {
        this.devices.delete(deviceId);
      }
    }
  }

  private emitBusy(deviceId: string, sessionID: string, busy: BusyState | null): void {
    try {
      this.callbacks.onBusyChange?.(deviceId, sessionID, busy);
    } catch {
      // Listener failures must never break queue progress.
    }
  }

  private cleanupEntry(entry: QueueEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.externalSignal && entry.onAbort) {
      entry.externalSignal.removeEventListener("abort", entry.onAbort);
    }
    entry.onAbort = null;
  }

  private makeError(entry: QueueEntry, kind: FailureKind, reason?: string): AndroidPanelError {
    if (kind === "timeout") {
      const suffix = entry.timeoutMs ? ` after ${entry.timeoutMs}ms` : "";
      return new AndroidPanelError("OPERATION_TIMEOUT", `Operation "${entry.action}" timed out${suffix}`, {
        mayHaveExecuted: entry.dispatched,
      });
    }
    const suffix = reason ? `: ${reason}` : "";
    return new AndroidPanelError("OPERATION_CANCELLED", `Operation "${entry.action}" cancelled${suffix}`, {
      mayHaveExecuted: entry.dispatched,
    });
  }

  private rejectQueued(entry: QueueEntry, kind: FailureKind, reason?: string): void {
    if (entry.settled) return;
    entry.settled = true;
    this.cleanupEntry(entry);
    entry.reject(this.makeError(entry, kind, reason));
  }

  private abortRunning(deviceId: string, device: DeviceQueue, entry: QueueEntry, kind: FailureKind, reason?: string): void {
    if (entry.settled) return;
    device.running = null;
    entry.released = true;
    entry.settled = true;
    this.cleanupEntry(entry);
    const err = this.makeError(entry, kind, reason);
    try {
      entry.controller.abort(err);
    } catch {
      // Ignore abort listener errors.
    }
    this.emitBusy(deviceId, entry.sessionID, null);
    entry.reject(err);
    this.pump(deviceId);
  }

  private failEntry(deviceId: string, entry: QueueEntry, kind: FailureKind, reason?: string): void {
    if (entry.settled) return;
    const device = this.devices.get(deviceId);
    if (!device) return;

    if (device.running === entry) {
      this.abortRunning(deviceId, device, entry, kind, reason);
      if (!device.running && device.waiting.length === 0) {
        this.devices.delete(deviceId);
      }
      return;
    }

    const idx = device.waiting.indexOf(entry);
    if (idx >= 0) device.waiting.splice(idx, 1);
    this.rejectQueued(entry, kind, reason);
    if (!device.running && device.waiting.length === 0) {
      this.devices.delete(deviceId);
    }
  }

  private pump(deviceId: string): void {
    const device = this.devices.get(deviceId);
    if (!device || device.running) return;
    const next = device.waiting.shift();
    if (!next) {
      this.devices.delete(deviceId);
      return;
    }

    device.running = next;
    next.startedAt = Date.now();
    this.emitBusy(deviceId, next.sessionID, {
      opId: next.opId,
      actor: next.actor,
      action: next.action,
      since: next.startedAt,
    });

    let runPromise: Promise<unknown>;
    try {
      const markDispatched = () => {
        next.dispatched = true;
      };
      runPromise = Promise.resolve(next.run(next.controller.signal, markDispatched));
    } catch (err) {
      runPromise = Promise.reject(err);
    }

    runPromise.then(
      (value) => this.completeRun(deviceId, next, true, value),
      (err) => this.completeRun(deviceId, next, false, err),
    );
  }

  private completeRun(deviceId: string, entry: QueueEntry, ok: boolean, value: unknown): void {
    if (entry.released) return;
    const device = this.devices.get(deviceId);
    if (!device || device.running !== entry) {
      if (!entry.settled) {
        entry.settled = true;
        this.cleanupEntry(entry);
        if (ok) entry.resolve(value);
        else entry.reject(value);
      }
      return;
    }

    device.running = null;
    entry.released = true;
    this.cleanupEntry(entry);
    const wasSettled = entry.settled;
    entry.settled = true;
    this.emitBusy(deviceId, entry.sessionID, null);
    if (!wasSettled) {
      if (ok) entry.resolve(value);
      else entry.reject(value);
    }
    this.pump(deviceId);
    if (!device.running && device.waiting.length === 0 && this.devices.get(deviceId) === device) {
      this.devices.delete(deviceId);
    }
  }
}
