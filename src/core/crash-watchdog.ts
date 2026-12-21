import type { CrashReport } from "../types";

export interface CrashWatchdogConfig {
  sessionID: string;
  deviceId: string;
  pollIntervalMs?: number;
  fetchCrash: (signal: AbortSignal) => Promise<CrashReport | null>;
  onCrash: (crash: CrashReport) => void | Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const MAX_SEEN_KEYS = 256;

/**
 * Periodically polls for a crash report on a device. Polls never overlap,
 * identical crashes fire `onCrash` once, and fetch/listener failures are
 * swallowed so the watchdog keeps running.
 *
 * The first successful poll after `start()` is a baseline: whatever crash is
 * already in the device's crash buffer (from before the attach) is remembered
 * as seen without alerting, screenshotting or becoming `latest`.
 */
export class CrashWatchdog {
  readonly sessionID: string;
  readonly deviceId: string;
  private readonly pollIntervalMs: number;
  private readonly fetchCrash: (signal: AbortSignal) => Promise<CrashReport | null>;
  private readonly onCrash: (crash: CrashReport) => void | Promise<void>;

  private running = false;
  private baselinePending = false;
  private timer: NodeJS.Timeout | null = null;
  /** Aborted on stop(); signals polls made while running. */
  private controller: AbortController | null = null;
  /** Signals manual checkNow() polls made while not running; also aborted on stop(). */
  private adhocController: AbortController | null = null;
  private inFlight: Promise<CrashReport | null> | null = null;
  private inFlightToken: symbol | null = null;
  private latest: CrashReport | null = null;
  private readonly seen = new Set<string>();
  private readonly seenOrder: string[] = [];

  constructor(config: CrashWatchdogConfig) {
    this.sessionID = config.sessionID;
    this.deviceId = config.deviceId;
    const interval = config.pollIntervalMs;
    this.pollIntervalMs =
      typeof interval === "number" && Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_POLL_INTERVAL_MS;
    this.fetchCrash = config.fetchCrash;
    this.onCrash = config.onCrash;
  }

  static crashKey(crash: CrashReport): string {
    return `${crash.timestamp}|${crash.exception}|${crash.pid ?? ""}`;
  }

  getLatest(): CrashReport | null {
    return this.latest;
  }

  clearLatest(): void {
    this.latest = null;
  }

  isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.baselinePending = true;
    this.controller = new AbortController();
    void this.checkNow();
    this.timer = setInterval(() => {
      if (this.running && !this.inFlight) {
        void this.checkNow();
      }
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    this.baselinePending = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const controller = this.controller;
    const adhoc = this.adhocController;
    this.controller = null;
    this.adhocController = null;
    try {
      controller?.abort();
    } catch {
      // Ignore abort errors.
    }
    try {
      adhoc?.abort();
    } catch {
      // Ignore abort errors.
    }
    // A poll still settling after stop() must not be shared with later callers.
    this.inFlight = null;
    this.inFlightToken = null;
  }

  checkNow(): Promise<CrashReport | null> {
    if (this.inFlight) return this.inFlight;

    let signal: AbortSignal;
    if (this.running && this.controller) {
      signal = this.controller.signal;
    } else {
      if (!this.adhocController || this.adhocController.signal.aborted) {
        this.adhocController = new AbortController();
      }
      signal = this.adhocController.signal;
    }
    const baseline = this.running && this.baselinePending;
    const token = Symbol("crash-watchdog-poll");
    this.inFlightToken = token;

    const run = (async (): Promise<CrashReport | null> => {
      try {
        const crash = await Promise.resolve().then(() => this.fetchCrash(signal));
        if (signal.aborted) return null;
        if (baseline) this.baselinePending = false;
        if (!crash) return null;
        const key = CrashWatchdog.crashKey(crash);
        if (baseline) {
          // Pre-attach crash: remember it so it never alerts later.
          this.remember(key);
          return crash;
        }
        this.latest = crash;
        if (!this.seen.has(key)) {
          this.remember(key);
          try {
            await this.onCrash(crash);
          } catch {
            // Listener failures are ignored so polling continues.
          }
        }
        return crash;
      } catch {
        return null;
      } finally {
        if (this.inFlightToken === token) {
          this.inFlightToken = null;
          this.inFlight = null;
        }
      }
    })();

    this.inFlight = run;
    return run;
  }

  private remember(key: string): void {
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.seenOrder.push(key);
    if (this.seenOrder.length > MAX_SEEN_KEYS) {
      const oldest = this.seenOrder.shift();
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }
}
