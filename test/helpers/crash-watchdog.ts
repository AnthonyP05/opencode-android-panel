import { vi } from "vitest";
import { CrashWatchdog } from "../../src/core/crash-watchdog.ts";

/**
 * A crash that happens after attach: a different time, pid and exception from
 * the fake device's default (pre-attach) crash buffer, so the watchdog treats
 * it as new.
 */
export const POST_ATTACH_CRASH_LOGCAT = [
  "01-15 12:41:07.890  5678  5678 E AndroidRuntime: FATAL EXCEPTION: main",
  "01-15 12:41:07.890  5678  5678 E AndroidRuntime: Process: com.example.app, PID: 5678",
  "01-15 12:41:07.890  5678  5678 E AndroidRuntime: java.lang.NullPointerException: Attempt to read from a null object reference",
  "01-15 12:41:07.890  5678  5678 E AndroidRuntime: \tat com.example.app.DetailActivity.onResume(DetailActivity.kt:57)",
  "01-15 12:41:07.890  5678  5678 E AndroidRuntime: \tat android.app.Activity.performResume(Activity.java:8422)",
].join("\n");

export interface CrashWatchdogTracker {
  /** Every watchdog started since tracking began, oldest first. */
  readonly started: CrashWatchdog[];
  /** The most recently started watchdog; throws when none has started. */
  latest(): CrashWatchdog;
  restore(): void;
}

/**
 * Records each CrashWatchdog as it starts (attach starts one per lease) so a
 * test can run polls with `checkNow()` instead of waiting for the fixed 15 s
 * poll interval. The real `start()` still runs, baseline poll included.
 */
export function trackCrashWatchdogs(): CrashWatchdogTracker {
  const started: CrashWatchdog[] = [];
  const originalStart = CrashWatchdog.prototype.start;
  const spy = vi
    .spyOn(CrashWatchdog.prototype, "start")
    .mockImplementation(function (this: CrashWatchdog) {
      started.push(this);
      originalStart.call(this);
    });
  return {
    started,
    latest() {
      const watchdog = started[started.length - 1];
      if (!watchdog) throw new Error("No CrashWatchdog has been started");
      return watchdog;
    },
    restore() {
      spy.mockRestore();
    },
  };
}
