import { randomUUID } from "node:crypto";
import { AndroidPanelError } from "../util/errors";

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

export interface OperationQueueOptions extends OperationQueueCallbacks {
  /**
   * How long a cancelled or timed-out operation may keep the device slot while
   * its `run()` winds down (ADB children being killed). The next operation on
   * that device starts when the run settles or this grace period ends,
   * whichever comes first, so commands never overlap on one serial.
   */
  abortGraceMs?: number;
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
  /** Cancelled/timed-out entry whose run() has not settled yet; blocks the slot. */
  draining: QueueEntry | null;
  drainTimer: NodeJS.Timeout | null;
  waiting: QueueEntry[];
}

type FailureKind = "timeout" | "cancel";

const DEFAULT_ABORT_GRACE_MS = 2000;

/**
 * Per-device FIFO actor queue. Ensures only one device operation executes at a time
 * while giving humans priority over queued/active agent work (humans are rejected
 * with DEVICE_BUSY rather than racing the agent).
 *
 * Cancelling or timing out a running operation rejects its caller immediately
 * (with `mayHaveExecuted` reflecting `markDispatched`), but the device slot is
 * only freed once the aborted run settles (bounded by `abortGraceMs`).
 */
export class OperationQueue {
  private readonly callbacks: OperationQueueCallbacks;
  private readonly abortGraceMs: number;
  private readonly devices = new Map<string, DeviceQueue>();

  constructor(options: OperationQueueOptions = {}) {
    this.callbacks = options;
    this.abortGraceMs =
      typeof options.abortGraceMs === "number" && Number.isFinite(options.abortGraceMs) && options.abortGraceMs >= 0
        ? options.abortGraceMs
        : DEFAULT_ABORT_GRACE_MS;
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
      device = { running: null, draining: null, drainTimer: null, waiting: [] };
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
        entry.timer.unref?.();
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

    this.deleteIfIdle(deviceId, device);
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

      this.deleteIfIdle(deviceId, device);
    }
  }

  /** Cancels every queued and running operation on every device (plugin dispose). */
  cancelAll(reason?: string): void {
    for (const deviceId of Array.from(this.devices.keys())) {
      this.cancelDevice(deviceId, reason);
    }
  }

  private deleteIfIdle(deviceId: string, device: DeviceQueue): void {
    if (!device.running && !device.draining && device.waiting.length === 0 && this.devices.get(deviceId) === device) {
      this.devices.delete(deviceId);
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
    // The caller is released now, but the slot stays blocked until run() settles.
    device.running = null;
    device.draining = entry;
    entry.settled = true;
    this.cleanupEntry(entry);
    const err = this.makeError(entry, kind, reason);
    if (device.drainTimer) clearTimeout(device.drainTimer);
    device.drainTimer = setTimeout(() => {
      this.finishDrain(deviceId, device, entry);
    }, this.abortGraceMs);
    device.drainTimer.unref?.();
    try {
      entry.controller.abort(err);
    } catch {
      // Ignore abort listener errors.
    }
    this.emitBusy(deviceId, entry.sessionID, null);
    entry.reject(err);
  }

  private finishDrain(deviceId: string, device: DeviceQueue, entry: QueueEntry): void {
    if (device.draining !== entry) return;
    device.draining = null;
    if (device.drainTimer) {
      clearTimeout(device.drainTimer);
      device.drainTimer = null;
    }
    entry.released = true;
    if (this.devices.get(deviceId) !== device) return;
    this.pump(deviceId);
    this.deleteIfIdle(deviceId, device);
  }

  private failEntry(deviceId: string, entry: QueueEntry, kind: FailureKind, reason?: string): void {
    if (entry.settled) return;
    const device = this.devices.get(deviceId);
    if (!device) return;

    if (device.running === entry) {
      this.abortRunning(deviceId, device, entry, kind, reason);
      this.deleteIfIdle(deviceId, device);
      return;
    }

    const idx = device.waiting.indexOf(entry);
    if (idx >= 0) device.waiting.splice(idx, 1);
    this.rejectQueued(entry, kind, reason);
    this.deleteIfIdle(deviceId, device);
  }

  private pump(deviceId: string): void {
    const device = this.devices.get(deviceId);
    if (!device || device.running || device.draining) return;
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
    const device = this.devices.get(deviceId);
    if (device && device.draining === entry) {
      // An aborted run finally settled: free the slot for the next operation.
      this.finishDrain(deviceId, device, entry);
      return;
    }
    if (entry.released) return;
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
    this.deleteIfIdle(deviceId, device);
  }
}
