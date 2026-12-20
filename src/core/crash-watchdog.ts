import type { CrashReport } from "../types.ts";

export interface CrashWatchdogConfig {
  sessionID: string;
  deviceId: string;
  pollIntervalMs?: number;
  fetchCrash: (signal: AbortSignal) => Promise<CrashReport | null>;
  onCrash: (crash: CrashReport) => void | Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 5000;
const MAX_SEEN_KEYS = 256;

/**
 * Periodically polls for a crash report on a device. Polls never overlap,
 * identical crashes fire `onCrash` once, and fetch/listener failures are
 * swallowed so the watchdog keeps running.
 */
export class CrashWatchdog {
  readonly sessionID: string;
  readonly deviceId: string;
  private readonly pollIntervalMs: number;
  private readonly fetchCrash: (signal: AbortSignal) => Promise<CrashReport | null>;
  private readonly onCrash: (crash: CrashReport) => void | Promise<void>;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private controller: AbortController | null = null;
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
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const controller = this.controller;
    this.controller = null;
    try {
      controller?.abort();
    } catch {
      // Ignore abort errors.
    }
  }

  checkNow(): Promise<CrashReport | null> {
    if (this.inFlight) return this.inFlight;

    const signal = this.running && this.controller ? this.controller.signal : new AbortController().signal;
    const token = Symbol("crash-watchdog-poll");
    this.inFlightToken = token;

    const run = (async (): Promise<CrashReport | null> => {
      try {
        const crash = await Promise.resolve().then(() => this.fetchCrash(signal));
        if (!crash) return null;
        this.latest = crash;
        const key = CrashWatchdog.crashKey(crash);
        if (!this.seen.has(key)) {
          this.seen.add(key);
          this.seenOrder.push(key);
          if (this.seenOrder.length > MAX_SEEN_KEYS) {
            const oldest = this.seenOrder.shift();
            if (oldest !== undefined) this.seen.delete(oldest);
          }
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
}
