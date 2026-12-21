import { spawn } from "node:child_process";
import net from "node:net";
import type { ResolvedPluginOptions } from "../../options";
import type { ResolvedTools } from "../../types";
import { sleep } from "../../util/async";
import { AndroidPanelError } from "../../util/errors";
import { killProcessTree, spawnBatWrapper } from "../process-runner";
import { buildSdkEnv } from "../tool-discovery";
import { AdbClient } from "./client";
import { getEmulatorAvdName, listAdbDevices } from "./discovery";

const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

function validateSafeName(kind: string, name: string): string {
  if (typeof name !== "string" || !NAME_RE.test(name) || name === "." || name === "..") {
    throw new AndroidPanelError("INVALID_ARGUMENT", `Invalid ${kind} name`);
  }
  return name;
}

export function validateAvdName(name: string): string {
  return validateSafeName("AVD", name);
}

export function validateSnapshotName(name: string): string {
  return validateSafeName("snapshot", name);
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (free: boolean) => {
      if (settled) return;
      settled = true;
      try {
        server.close();
      } catch {
        // Ignore close errors.
      }
      resolve(free);
    };
    server.unref();
    server.once("error", () => finish(false));
    server.once("listening", () => {
      try {
        server.close(() => finish(true));
      } catch {
        finish(true);
      }
    });
    try {
      server.listen({ port, host: "127.0.0.1", exclusive: true });
    } catch {
      finish(false);
    }
  });
}

export async function allocateEvenEmulatorPort(excludePorts?: Set<number>): Promise<number> {
  for (let port = 5554; port <= 5682; port += 2) {
    if (excludePorts?.has(port) || excludePorts?.has(port + 1)) continue;
    if ((await isPortFree(port)) && (await isPortFree(port + 1))) return port;
  }
  throw new AndroidPanelError(
    "BOOT_FAILED",
    "No free emulator port available between 5554 and 5682",
  );
}

const GPU_MODES = new Set(["auto", "host", "swiftshader_indirect", "angle_indirect"]);

function normalizeGpuModes(
  gpu?: string[],
  fallback?: ResolvedPluginOptions["emulator"]["gpu"],
): string[] {
  const source =
    gpu && gpu.length > 0
      ? gpu
      : fallback && fallback.length > 0
        ? fallback
        : ["auto", "swiftshader_indirect", "host"];
  const modes: string[] = [];
  for (const value of source) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    const normalized = trimmed === "swiftshader" ? "swiftshader_indirect" : trimmed;
    if (GPU_MODES.has(normalized) && !modes.includes(normalized)) modes.push(normalized);
  }
  return modes.length > 0 ? modes : ["auto", "swiftshader_indirect", "host"];
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/** SIGTERM the emulator's process group (POSIX only; Windows has no catchable equivalent). */
function sendTerminate(pid: number): void {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
  return true;
}

/**
 * Terminate an emulator process we own: SIGTERM first so it can release its
 * AVD lock files and flush disk images, then a forced kill of the whole tree.
 */
async function terminatePid(pid: number, graceMs = 3_000): Promise<void> {
  if (!isPidAlive(pid)) return;
  sendTerminate(pid);
  if (process.platform !== "win32" && (await waitForPidExit(pid, graceMs))) return;
  killProcessTree(pid);
  await waitForPidExit(pid, 3_000);
}

interface TrackedEmulator {
  pid: number;
  avdName: string;
  serial: string;
  launchedByUs: boolean;
}

interface SpawnedEmulatorProcess {
  pid: number;
  exited(): boolean;
  exitCode(): number | null;
  error(): Error | undefined;
  stderrTail(): string;
  exitPromise: Promise<void>;
}

function spawnEmulatorProcess(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): SpawnedEmulatorProcess {
  const child = spawn(program, args, {
    env,
    shell: false,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "ignore", "pipe"],
  });

  let exited = false;
  let code: number | null = null;
  let spawnError: Error | undefined;
  let stderrText = "";
  let resolveExit: () => void = () => {};
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  let exitResolved = false;
  const markExit = () => {
    if (exitResolved) return;
    exitResolved = true;
    resolveExit();
  };

  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderrText += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (stderrText.length > 4096) stderrText = stderrText.slice(-4096);
  });
  child.on("error", (err: Error) => {
    spawnError = err;
    exited = true;
    markExit();
  });
  child.on("exit", (exitCode: number | null) => {
    exited = true;
    code = exitCode;
    markExit();
  });

  try {
    child.unref();
  } catch {
    // Ignore.
  }
  const stderrStream = child.stderr as unknown as { unref?: () => void } | null;
  try {
    stderrStream?.unref?.();
  } catch {
    // Ignore.
  }

  return {
    pid: child.pid ?? -1,
    exited: () => exited,
    exitCode: () => code,
    error: () => spawnError,
    stderrTail: () => stderrText.trim(),
    exitPromise,
  };
}

export interface StartAvdOptions {
  avdName: string;
  tools: ResolvedTools;
  adb: AdbClient;
  options: ResolvedPluginOptions;
  headless?: boolean;
  gpu?: string[];
  coldBoot?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface StartedAvd {
  serial: string;
  pid: number;
  avdName: string;
  gpuMode: string;
}

interface LaunchParams {
  avdName: string;
  emulatorPath: string;
  adb: AdbClient;
  options: ResolvedPluginOptions;
  headless: boolean;
  gpuModes: string[];
  coldBoot: boolean;
  extraArgs?: string[];
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  track: boolean;
  acceptCleanExit?: boolean;
  excludePorts?: Set<number>;
}

interface LaunchResult {
  serial: string;
  pid: number;
  avdName: string;
  gpuMode: string;
  exitedEarly?: boolean;
}

async function waitForAttemptExit(attempt: SpawnedEmulatorProcess, timeoutMs: number): Promise<boolean> {
  if (attempt.exited()) return true;
  await Promise.race([attempt.exitPromise, sleep(timeoutMs)]);
  return attempt.exited();
}

export class AvdManager {
  private readonly launched = new Map<string, TrackedEmulator>();

  /**
   * Stop an emulator attempt this manager spawned (boot cancelled or timed
   * out), escalating gently: console `emu kill`, then SIGTERM, then a forced
   * kill of the process tree. `attempt.exited()` is authoritative. Waits are
   * not tied to the caller's abort signal so cleanup always completes.
   */
  private async terminateAttempt(
    adb: AdbClient,
    serial: string,
    attempt: SpawnedEmulatorProcess,
  ): Promise<void> {
    try {
      if (attempt.exited()) {
        killProcessTree(attempt.pid);
        return;
      }
      let consoleKill = false;
      try {
        const result = await adb.exec(["emu", "kill"], { serial, timeoutMs: 3_000 });
        consoleKill = result.ok && !/\bKO\b/.test(`${result.stdout}\n${result.stderr}`);
      } catch {
        // Best effort: the emulator console may not be up yet.
      }
      if (consoleKill && (await waitForAttemptExit(attempt, 5_000))) return;
      sendTerminate(attempt.pid);
      if (process.platform !== "win32" && (await waitForAttemptExit(attempt, 3_000))) return;
      killProcessTree(attempt.pid);
      await waitForAttemptExit(attempt, 2_000);
    } finally {
      this.launched.delete(serial);
    }
  }

  private checkNotAlreadyRunning(avdName: string): void {
    for (const [serial, entry] of this.launched) {
      if (entry.avdName !== avdName) continue;
      if (isPidAlive(entry.pid)) {
        throw new AndroidPanelError(
          "AVD_ALREADY_RUNNING",
          `AVD "${avdName}" is already running (${serial})`,
        );
      }
      this.launched.delete(serial);
    }
  }

  private killOurProcess(pid: number, serial: string): void {
    if (pid > 0) {
      try {
        killProcessTree(pid);
      } catch {
        // Best effort.
      }
    }
    this.launched.delete(serial);
  }

  private async launchAndWait(params: LaunchParams): Promise<LaunchResult> {
    const {
      avdName,
      emulatorPath,
      adb,
      options,
      headless,
      gpuModes,
      coldBoot,
      extraArgs = [],
      env,
      signal,
      track,
      acceptCleanExit,
      excludePorts,
    } = params;

    // Ports already in use plus every port a previous GPU attempt used: a
    // crashed attempt can leave its console/adb sockets bound for a while, so
    // each retry reserves a fresh pair.
    const unavailablePorts = new Set<number>(excludePorts ?? []);
    const configuredTimeout = options.emulator.bootTimeoutMs;
    const bootTimeoutMs =
      typeof configuredTimeout === "number" &&
      Number.isFinite(configuredTimeout) &&
      configuredTimeout > 0
        ? Math.floor(configuredTimeout)
        : 180_000;
    let lastFailure = "Emulator failed to boot";

    for (const gpuMode of gpuModes) {
      if (signal?.aborted) {
        throw new AndroidPanelError("BOOT_CANCELLED", "Emulator boot cancelled");
      }
      const port = await allocateEvenEmulatorPort(unavailablePorts);
      unavailablePorts.add(port);
      const serial = `emulator-${port}`;
      const args = ["-avd", avdName, "-port", String(port), "-gpu", gpuMode];
      if (headless) args.push("-no-window");
      if (!options.emulator.audio) args.push("-no-audio");
      if (options.emulator.noBootAnim) args.push("-no-boot-anim");
      if (coldBoot) args.push("-no-snapshot-load");
      for (const extra of extraArgs) args.push(extra);

      const attempt = spawnEmulatorProcess(emulatorPath, args, env);
      const pid = attempt.pid;
      if (pid <= 0) {
        await attempt.exitPromise;
        const err = attempt.error();
        if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          throw new AndroidPanelError(
            "EMULATOR_NOT_FOUND",
            `Failed to start emulator: ${err?.message ?? "ENOENT"}`,
          );
        }
        lastFailure = err?.message ?? "Emulator process failed to start";
        continue;
      }

      if (track) {
        this.launched.set(serial, { pid, avdName, serial, launchedByUs: true });
      }

      const startedAt = Date.now();
      let booted = false;
      let earlyExit = false;
      let earlyExitCode: number | null = null;
      let outcome: "abort" | "timeout" | null = null;

      while (true) {
        if (signal?.aborted) {
          outcome = "abort";
          break;
        }
        const spawnError = attempt.error();
        if (spawnError) {
          if ((spawnError as NodeJS.ErrnoException).code === "ENOENT") {
            this.killOurProcess(pid, serial);
            throw new AndroidPanelError(
              "EMULATOR_NOT_FOUND",
              `Failed to start emulator: ${spawnError.message}`,
            );
          }
          earlyExit = true;
          lastFailure = spawnError.message;
          break;
        }
        if (attempt.exited()) {
          earlyExit = true;
          earlyExitCode = attempt.exitCode();
          const tail = attempt.stderrTail();
          lastFailure = tail
            ? `Emulator exited before boot completed (GPU ${gpuMode}): ${tail.slice(-400)}`
            : `Emulator exited before boot completed (GPU ${gpuMode})`;
          break;
        }

        let deviceReady = false;
        try {
          const rows = await listAdbDevices(adb, signal);
          deviceReady = rows.some((row) => row.serial === serial && row.state === "device");
        } catch {
          if (signal?.aborted) {
            outcome = "abort";
            break;
          }
        }
        if (signal?.aborted) {
          outcome = "abort";
          break;
        }
        if (deviceReady) {
          try {
            const prop = await adb.shell(serial, ["getprop", "sys.boot_completed"], {
              timeoutMs: 5_000,
              signal,
            });
            if (signal?.aborted) {
              outcome = "abort";
              break;
            }
            if (prop.ok && prop.stdout.trim() === "1") {
              booted = true;
              break;
            }
          } catch {
            if (signal?.aborted) {
              outcome = "abort";
              break;
            }
          }
        }

        const elapsed = Date.now() - startedAt;
        if (elapsed >= bootTimeoutMs) {
          outcome = "timeout";
          break;
        }
        const waitMs = Math.max(10, Math.min(250, bootTimeoutMs - elapsed));
        try {
          await Promise.race([
            attempt.exitPromise.then(() => "exit" as const),
            sleep(waitMs, signal).then(() => "tick" as const),
          ]);
        } catch {
          if (signal?.aborted) {
            outcome = "abort";
            break;
          }
        }
      }

      if (outcome === "abort") {
        await this.terminateAttempt(adb, serial, attempt);
        throw new AndroidPanelError("BOOT_CANCELLED", "Emulator boot cancelled");
      }
      if (outcome === "timeout") {
        await this.terminateAttempt(adb, serial, attempt);
        throw new AndroidPanelError(
          "BOOT_TIMEOUT",
          `Emulator ${serial} did not finish booting within ${bootTimeoutMs}ms`,
        );
      }
      if (booted) {
        if (!track) this.launched.delete(serial);
        return { serial, pid, avdName, gpuMode };
      }
      if (acceptCleanExit && earlyExit && earlyExitCode === 0) {
        this.killOurProcess(pid, serial);
        return { serial, pid, avdName, gpuMode, exitedEarly: true };
      }
      // Early exit: kill our process tree and try the next GPU mode.
      this.killOurProcess(pid, serial);
    }

    if (/unknown avd|does not exist|avd .*not found/i.test(lastFailure)) {
      throw new AndroidPanelError("AVD_NOT_FOUND", `AVD "${avdName}" was not found`);
    }
    throw new AndroidPanelError("BOOT_FAILED", lastFailure);
  }

  async startAvd(opts: StartAvdOptions): Promise<StartedAvd> {
    const avdName = validateAvdName(opts.avdName);
    const emulatorPath = opts.tools.emulator.path;
    if (!emulatorPath || opts.tools.emulator.source === "missing") {
      throw new AndroidPanelError("EMULATOR_NOT_FOUND", "Android emulator binary was not found");
    }
    if (opts.signal?.aborted) {
      throw new AndroidPanelError("BOOT_CANCELLED", "Emulator boot cancelled");
    }
    this.checkNotAlreadyRunning(avdName);

    // Best-effort check for an emulator started outside this manager.
    const excludePorts = new Set<number>();
    try {
      const rows = await listAdbDevices(opts.adb, opts.signal);
      for (const row of rows) {
        const emulatorMatch = /^emulator-(\d+)$/.exec(row.serial);
        if (emulatorMatch && emulatorMatch[1]) {
          excludePorts.add(Number.parseInt(emulatorMatch[1], 10));
        }
        if (!row.isEmulator && row.connection !== "emulator") continue;
        const runningName = await getEmulatorAvdName(opts.adb, row.serial, opts.signal);
        if (runningName === avdName) {
          throw new AndroidPanelError(
            "AVD_ALREADY_RUNNING",
            `AVD "${avdName}" is already running (${row.serial})`,
          );
        }
      }
    } catch (err) {
      if (err instanceof AndroidPanelError && err.code === "AVD_ALREADY_RUNNING") throw err;
      if (opts.signal?.aborted) {
        throw new AndroidPanelError("BOOT_CANCELLED", "Emulator boot cancelled");
      }
      // Ignore adb errors here; boot polling will surface real failures.
    }

    const gpuModes = normalizeGpuModes(opts.gpu, opts.options.emulator.gpu);
    const headless = opts.headless ?? opts.options.emulator.headless;
    const coldBoot = opts.coldBoot ?? opts.options.emulator.coldBoot;
    const env = buildSdkEnv(opts.tools, opts.env ?? process.env);
    const result = await this.launchAndWait({
      avdName,
      emulatorPath,
      adb: opts.adb,
      options: opts.options,
      headless,
      gpuModes,
      coldBoot,
      env,
      signal: opts.signal,
      track: true,
      excludePorts,
    });
    return {
      serial: result.serial,
      pid: result.pid,
      avdName: result.avdName,
      gpuMode: result.gpuMode,
    };
  }

  async stopAvd(adb: AdbClient, serial: string, signal?: AbortSignal): Promise<void> {
    const tracked = this.launched.get(serial);
    let emuKillOk = false;
    try {
      const killResult = await adb.exec(["emu", "kill"], { serial, timeoutMs: 5_000, signal });
      emuKillOk = killResult.ok && !/\bKO:/i.test(`${killResult.stdout}\n${killResult.stderr}`);
    } catch {
      // Best effort; device may already be gone or not an emulator console.
    }
    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Stop emulator cancelled");
    }

    // If the console command itself failed and we own the process, don't wait
    // the full grace period before terminating it ourselves (SIGTERM, then a
    // forced kill of the tree).
    if (
      !emuKillOk &&
      tracked &&
      tracked.launchedByUs &&
      isPidAlive(tracked.pid)
    ) {
      await terminatePid(tracked.pid);
      this.launched.delete(serial);
      return;
    }

    const deadline = Date.now() + 15_000;
    let gone = false;
    while (true) {
      if (signal?.aborted) {
        throw new AndroidPanelError("OPERATION_CANCELLED", "Stop emulator cancelled");
      }
      try {
        const rows = await listAdbDevices(adb, signal);
        gone = !rows.some((row) => row.serial === serial);
      } catch (err) {
        if (signal?.aborted) {
          throw new AndroidPanelError("OPERATION_CANCELLED", "Stop emulator cancelled");
        }
        if (
          err instanceof AndroidPanelError &&
          (err.code === "DEVICE_NOT_FOUND" || /not found|no devices/i.test(err.message))
        ) {
          gone = true;
        } else {
          gone = false;
        }
      }
      if (gone) break;
      if (Date.now() >= deadline) break;
      try {
        await sleep(250, signal);
      } catch {
        throw new AndroidPanelError("OPERATION_CANCELLED", "Stop emulator cancelled");
      }
    }

    let killedOurs = false;
    if (!gone && tracked && tracked.launchedByUs && isPidAlive(tracked.pid)) {
      await terminatePid(tracked.pid);
      killedOurs = true;
    }
    if (tracked) this.launched.delete(serial);
    if (!gone && !killedOurs) {
      throw new AndroidPanelError(
        "COMMAND_FAILED",
        `Emulator ${serial} did not stop within 15 seconds`,
      );
    }
  }

  async wipeAvd(opts: {
    avdName: string;
    tools: ResolvedTools;
    adb: AdbClient;
    options: ResolvedPluginOptions;
    confirm: boolean;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  }): Promise<void> {
    if (opts.confirm !== true) {
      throw new AndroidPanelError("CONFIRMATION_REQUIRED", "Wiping an AVD requires confirmation");
    }
    const avdName = validateAvdName(opts.avdName);
    const emulatorPath = opts.tools.emulator.path;
    if (!emulatorPath || opts.tools.emulator.source === "missing") {
      throw new AndroidPanelError("EMULATOR_NOT_FOUND", "Android emulator binary was not found");
    }
    if (opts.signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Wipe AVD cancelled");
    }
    this.checkNotAlreadyRunning(avdName);

    const rows = await listAdbDevices(opts.adb, opts.signal);
    const excludePorts = new Set<number>();
    for (const row of rows) {
      const emulatorMatch = /^emulator-(\d+)$/.exec(row.serial);
      if (emulatorMatch && emulatorMatch[1]) {
        excludePorts.add(Number.parseInt(emulatorMatch[1], 10));
      }
      if (!row.isEmulator && row.connection !== "emulator") continue;
      try {
        const runningName = await getEmulatorAvdName(opts.adb, row.serial, opts.signal);
        if (runningName === avdName) {
          throw new AndroidPanelError(
            "AVD_ALREADY_RUNNING",
            `AVD "${avdName}" is running (${row.serial}); stop it before wiping`,
          );
        }
      } catch (err) {
        if (err instanceof AndroidPanelError && err.code === "AVD_ALREADY_RUNNING") throw err;
        if (opts.signal?.aborted) {
          throw new AndroidPanelError("OPERATION_CANCELLED", "Wipe AVD cancelled");
        }
      }
    }

    const env = buildSdkEnv(opts.tools, opts.env ?? process.env);
    const result = await this.launchAndWait({
      avdName,
      emulatorPath,
      adb: opts.adb,
      options: opts.options,
      headless: opts.options.emulator.headless,
      gpuModes: normalizeGpuModes(undefined, opts.options.emulator.gpu),
      coldBoot: true,
      extraArgs: ["-wipe-data"],
      env,
      signal: opts.signal,
      track: true,
      acceptCleanExit: true,
      excludePorts,
    });
    if (!result.exitedEarly) {
      await this.stopAvd(opts.adb, result.serial, opts.signal);
    }
  }

  async deleteAvd(opts: {
    avdName: string;
    tools: ResolvedTools;
    confirm: boolean;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    /**
     * Used to detect a running emulator of this AVD that was started outside
     * this manager. Defaults to a client for `tools.adb`.
     */
    adb?: AdbClient;
  }): Promise<void> {
    if (opts.confirm !== true) {
      throw new AndroidPanelError("CONFIRMATION_REQUIRED", "Deleting an AVD requires confirmation");
    }
    const avdName = validateAvdName(opts.avdName);
    const avdmanagerPath = opts.tools.avdmanager.path;
    if (!avdmanagerPath || opts.tools.avdmanager.source === "missing") {
      throw new AndroidPanelError("AVDMANAGER_NOT_FOUND", "Android avdmanager binary was not found");
    }
    this.checkNotAlreadyRunning(avdName);
    if (opts.signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Delete AVD cancelled");
    }

    const env = buildSdkEnv(opts.tools, opts.env ?? process.env);

    // Deleting the files of a running emulator corrupts it, and the `launched`
    // map only knows about emulators this process started.
    const adbPath = opts.tools.adb.path;
    const adb =
      opts.adb ??
      (adbPath && opts.tools.adb.source !== "missing" ? new AdbClient(adbPath, env) : undefined);
    if (adb) {
      try {
        const rows = await listAdbDevices(adb, opts.signal);
        for (const row of rows) {
          if (!row.isEmulator && row.connection !== "emulator") continue;
          let runningName: string | undefined;
          try {
            runningName = await getEmulatorAvdName(adb, row.serial, opts.signal);
          } catch {
            runningName = undefined;
          }
          if (runningName === avdName) {
            throw new AndroidPanelError(
              "AVD_ALREADY_RUNNING",
              `AVD "${avdName}" is running (${row.serial}); stop it before deleting`,
            );
          }
        }
      } catch (err) {
        if (err instanceof AndroidPanelError && err.code === "AVD_ALREADY_RUNNING") throw err;
        if (opts.signal?.aborted) {
          throw new AndroidPanelError("OPERATION_CANCELLED", "Delete AVD cancelled");
        }
        // adb unavailable: fall through to avdmanager, as before.
      }
    }

    let result;
    try {
      result = await spawnBatWrapper(avdmanagerPath, ["delete", "avd", "-n", avdName], {
        env,
        timeoutMs: 30_000,
        maxOutputBytes: 1024 * 1024,
        signal: opts.signal,
      });
    } catch (err) {
      if (err instanceof AndroidPanelError) throw err;
      throw new AndroidPanelError(
        "COMMAND_FAILED",
        `Failed to run avdmanager: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (result.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Delete AVD cancelled");
    }
    if (result.timedOut) {
      throw new AndroidPanelError("OPERATION_TIMEOUT", "avdmanager delete timed out");
    }
    const combined = `${result.stdout}\n${result.stderr}`.trim();
    if (!result.ok) {
      const lower = combined.toLowerCase();
      if (result.code === null && /enoent|not found|no such file/.test(lower)) {
        throw new AndroidPanelError("AVDMANAGER_NOT_FOUND", "Android avdmanager binary was not found");
      }
      if (/does not exist|not found|no avd/.test(lower)) {
        throw new AndroidPanelError("AVD_NOT_FOUND", `AVD "${avdName}" was not found`);
      }
      throw new AndroidPanelError(
        "COMMAND_FAILED",
        `Failed to delete AVD: ${combined.slice(0, 300) || `exit code ${result.code}`}`,
      );
    }
    if (/\berror:/i.test(combined) && !/deleted|done/i.test(combined)) {
      if (/does not exist|not found|no avd/i.test(combined)) {
        throw new AndroidPanelError("AVD_NOT_FOUND", `AVD "${avdName}" was not found`);
      }
      throw new AndroidPanelError("COMMAND_FAILED", `Failed to delete AVD: ${combined.slice(0, 300)}`);
    }
  }

  async listSnapshots(adb: AdbClient, serial: string, signal?: AbortSignal): Promise<string[]> {
    const result = await adb.exec(["emu", "avd", "snapshot", "list"], {
      serial,
      timeoutMs: 10_000,
      maxOutputBytes: 512 * 1024,
      signal,
    });
    if (result.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "List snapshots cancelled");
    }
    if (result.timedOut) {
      throw new AndroidPanelError("OPERATION_TIMEOUT", "List snapshots timed out");
    }
    const combined = `${result.stdout}\n${result.stderr}`;
    if (!result.ok) {
      if (/\bko:|not running|no such device|device .* not found/i.test(combined)) {
        throw new AndroidPanelError(
          "AVD_NOT_RUNNING",
          `Cannot list snapshots for ${serial}: ${combined.trim().slice(0, 200)}`,
        );
      }
      adb.assertSuccess(result, "List AVD snapshots");
    }
    if (/\bKO:/i.test(result.stdout)) {
      throw new AndroidPanelError(
        "AVD_NOT_RUNNING",
        `Cannot list snapshots for ${serial}: ${result.stdout.trim().slice(0, 200)}`,
      );
    }
    const names: string[] = [];
    const add = (candidate: string | undefined) => {
      if (!candidate || !NAME_RE.test(candidate) || candidate === "." || candidate === "..") return;
      if (!names.includes(candidate)) names.push(candidate);
    };
    for (const rawLine of result.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^OK$/i.test(line) || /^KO\b/i.test(line)) continue;
      if (/^List of snapshots/i.test(line)) continue;
      // Table header of the emulator console: "ID  TAG  VM SIZE  DATE  VM CLOCK".
      if (/^ID\s+TAG\b/i.test(line)) continue;
      if (line.startsWith("*")) {
        // "* name" list form.
        add(line.replace(/^\*\s*/, "").split(/\s+/)[0]);
        continue;
      }
      const tokens = line.split(/\s+/);
      if (tokens.length >= 2 && /^(?:--|\d+)$/.test(tokens[0] as string)) {
        // Table row: "--  default_boot  269M  2024-01-01 12:00:00  00:01:23.456".
        add(tokens[1]);
        continue;
      }
      if (tokens.length === 1) add(tokens[0]);
    }
    return names;
  }

  private async runSnapshotCommand(
    adb: AdbClient,
    serial: string,
    snapshotArgs: string[],
    timeoutMs: number,
    action: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const result = await adb.exec(["emu", "avd", "snapshot", ...snapshotArgs], {
      serial,
      timeoutMs,
      maxOutputBytes: 512 * 1024,
      signal,
    });
    if (result.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", `${action} cancelled`);
    }
    if (result.timedOut) {
      throw new AndroidPanelError("OPERATION_TIMEOUT", `${action} timed out`);
    }
    const combined = `${result.stdout}\n${result.stderr}`.trim();
    if (!result.ok) {
      if (/\bKO:|not running|no such device|device .* not found/i.test(combined)) {
        throw new AndroidPanelError("AVD_NOT_RUNNING", `${action} failed: ${combined.slice(0, 200)}`);
      }
      throw new AndroidPanelError(
        "COMMAND_FAILED",
        `${action} failed: ${combined.slice(0, 200) || `exit code ${result.code}`}`,
      );
    }
    if (/\bKO:/i.test(combined)) {
      throw new AndroidPanelError("COMMAND_FAILED", `${action} failed: ${combined.slice(0, 200)}`);
    }
  }

  async saveSnapshot(
    adb: AdbClient,
    serial: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const snapshotName = validateSnapshotName(name);
    await this.runSnapshotCommand(
      adb,
      serial,
      ["save", snapshotName],
      30_000,
      "Save snapshot",
      signal,
    );
  }

  async loadSnapshot(
    adb: AdbClient,
    serial: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const snapshotName = validateSnapshotName(name);
    await this.runSnapshotCommand(
      adb,
      serial,
      ["load", snapshotName],
      60_000,
      "Load snapshot",
      signal,
    );
  }

  async deleteSnapshot(
    adb: AdbClient,
    serial: string,
    name: string,
    confirm: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    if (confirm !== true) {
      throw new AndroidPanelError("CONFIRMATION_REQUIRED", "Deleting a snapshot requires confirmation");
    }
    const snapshotName = validateSnapshotName(name);
    await this.runSnapshotCommand(
      adb,
      serial,
      ["del", snapshotName],
      15_000,
      "Delete snapshot",
      signal,
    );
  }

  /** Kept for API compatibility; the manager holds no timers or handles. */
  dispose(): void {
    // Nothing to release.
  }
}
