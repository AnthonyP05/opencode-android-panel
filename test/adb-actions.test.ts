import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolvePluginOptions } from "../src/options.ts";
import { discoverTools } from "../src/core/tool-discovery.ts";
import { AdbClient, type AdbShellOptions } from "../src/core/adb/client.ts";
import type { RunCommandResult } from "../src/core/process-runner.ts";
import { computeDeviceDisplay } from "../src/core/adb/metadata.ts";
import {
  ALLOWLISTED_SHELL_COMMANDS,
  NAMED_KEYCODES,
  captureScreenshotPng,
  launchApp,
  openUrl,
  planScrollSwipe,
  pressKey,
  runAllowlistedShell,
  scroll,
  setAppearance,
  setRotation,
  swipe,
  tap,
  typeText,
  validatePackageName,
  validateUrl,
} from "../src/core/adb/input.ts";
import {
  applyFormFactor,
  detectActiveFormFactor,
  resolveFormFactorPreset,
} from "../src/core/adb/form-factor.ts";
import { dumpUiHierarchyXml } from "../src/core/adb/ui-dump.ts";
import {
  SNAPSHOT_TTL_MS,
  SnapshotStore,
  buildUiMarks,
  formatUiSnapshot,
  parseUiHierarchyXml,
} from "../src/core/adb/accessibility.ts";
import { AvdManager, validateAvdName, validateSnapshotName } from "../src/core/adb/avd.ts";
import {
  connectWirelessDevice,
  disconnectWirelessDevice,
  discoverWirelessMdns,
  pairWirelessDevice,
  parseMdnsServicesOutput,
  validatePairingCode,
  validateWirelessAddress,
} from "../src/core/adb/wireless.ts";
import {
  discoverWorkspaceApks,
  installApk,
  parseAaptBadging,
  resolveWorkspaceApkPath,
  uninstallApp,
} from "../src/core/adb/apk.ts";
import {
  clearLogcat,
  extractLatestCrash,
  fetchLatestCrash,
  fetchLogcat,
  parseLogcatThreadtime,
} from "../src/core/adb/logcat.ts";
import {
  FORM_FACTOR_PRESETS,
  type CrashReport,
  type DeviceDisplay,
  type ResolvedTools,
  type SnapshotCache,
  type UiMark,
  type UiNode,
} from "../src/types.ts";
import { createFakeAndroidEnv, type FakeAndroidEnv } from "./helpers/fake-adb.ts";

const SERIAL = "SER123456";
const envs: FakeAndroidEnv[] = [];

async function makeNodeBinDir(rootDir: string): Promise<string> {
  const dir = path.join(rootDir, "node-bin");
  await fs.mkdir(dir, { recursive: true });
  const dest = path.join(dir, "node");
  try {
    await fs.symlink(process.execPath, dest);
  } catch {
    await fs.copyFile(process.execPath, dest);
    await fs.chmod(dest, 0o755);
  }
  return dir;
}

async function setupEnv(): Promise<{
  env: FakeAndroidEnv;
  adb: AdbClient;
  tools: ResolvedTools;
  options: ReturnType<typeof resolvePluginOptions>;
}> {
  const env = await createFakeAndroidEnv();
  envs.push(env);
  const nodeBin = await makeNodeBinDir(env.rootDir);
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${nodeBin}:${process.env.PATH ?? ""}`,
    ...env.sdkEnv,
  };
  const options = resolvePluginOptions({
    sdkPath: env.sdkRoot,
    adbPath: env.adbPath,
    emulatorPath: env.emulatorPath,
    avdmanagerPath: env.avdmanagerPath,
    aapt2Path: env.aapt2Path,
    ffmpegPath: env.ffmpegPath,
    emulator: { headless: true, bootTimeoutMs: 15_000, gpu: ["auto"] },
  });
  const tools = await discoverTools(options, {
    platform: "linux",
    env: childEnv,
    homeDir: env.rootDir,
  });
  const adb = new AdbClient(env.adbPath, childEnv);
  return { env, adb, tools, options };
}

function adbLog(env: FakeAndroidEnv): string[] {
  return env
    .getLog()
    .filter((entry) => entry.tool === "adb")
    .map((entry) => entry.args.join(" "));
}

function hasAdbCommand(env: FakeAndroidEnv, fragment: string): boolean {
  return adbLog(env).some((line) => line.includes(fragment));
}

function countAdbCommands(env: FakeAndroidEnv, fragment: string): number {
  return adbLog(env).filter((line) => line.includes(fragment)).length;
}

function cmdResult(stdout: string, ok = true, stderr = ""): RunCommandResult {
  return {
    ok,
    code: ok ? 0 : 1,
    stdout,
    stderr,
    stdoutBuffer: Buffer.from(stdout),
    stderrBuffer: Buffer.from(stderr),
    timedOut: false,
    aborted: false,
  };
}

/**
 * Wraps a real AdbClient so selected `shell` / `shellRaw` calls get a canned
 * answer; an override returning undefined passes the call through to the device.
 */
function proxyAdb(
  adb: AdbClient,
  overrides: {
    shell?: (serial: string, args: string[], opts?: AdbShellOptions) => Promise<RunCommandResult> | undefined;
    shellRaw?: (
      serial: string,
      command: string,
      opts?: AdbShellOptions,
    ) => Promise<RunCommandResult> | undefined;
  },
): AdbClient {
  return new Proxy(adb, {
    get(target, prop) {
      if (prop === "shell" && overrides.shell) {
        const override = overrides.shell;
        return (serial: string, args: string[], opts?: AdbShellOptions) =>
          override(serial, args, opts) ?? target.shell(serial, args, opts);
      }
      if (prop === "shellRaw" && overrides.shellRaw) {
        const override = overrides.shellRaw;
        return (serial: string, command: string, opts?: AdbShellOptions) =>
          override(serial, command, opts) ?? target.shellRaw(serial, command, opts);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function makeDevice(env: FakeAndroidEnv, extra: Record<string, unknown> = {}): void {
  env.setState({
    devices: [
      {
        serial: SERIAL,
        kind: "physical",
        state: "device",
        model: "Pixel 8",
        manufacturer: "Google",
        androidRelease: "15",
        sdkInt: 35,
        abi: "arm64-v8a",
        ...extra,
      },
    ],
    foreground: { packageName: "com.example.app", activity: ".MainActivity" },
  });
}

afterEach(() => {
  while (envs.length > 0) {
    envs.pop()?.cleanup();
  }
});

// ---------------------------------------------------------------------------
// input.ts
// ---------------------------------------------------------------------------

describe("adb input actions", () => {
  it("taps, long-presses, swipes and validates coordinates", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);

    await tap(adb, SERIAL, 100, 200);
    expect(hasAdbCommand(env, "shell input tap 100 200")).toBe(true);

    await tap(adb, SERIAL, 10, 20, { durationMs: 650 });
    expect(hasAdbCommand(env, "shell input swipe 10 20 10 20 650")).toBe(true);

    await swipe(adb, SERIAL, 10, 20, 30, 40, { durationMs: 500 });
    expect(hasAdbCommand(env, "shell input swipe 10 20 30 40 500")).toBe(true);
    await swipe(adb, SERIAL, 0, 0, 100, 100);
    expect(hasAdbCommand(env, "shell input swipe 0 0 100 100 300")).toBe(true);

    await expect(tap(adb, SERIAL, -1, 0)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(tap(adb, SERIAL, 0, 0, { durationMs: -5 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(swipe(adb, SERIAL, 0, 0, 10, 10, { durationMs: 0 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("scrolls in all directions with planned swipes and step validation", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);
    const display = computeDeviceDisplay(
      { physicalWidth: 1080, physicalHeight: 2400 },
      { physicalDensity: 420 },
      0,
    );

    expect(planScrollSwipe(display, "down", 600)).toEqual({
      x1: 540,
      y1: 1500,
      x2: 540,
      y2: 900,
    });
    expect(planScrollSwipe(display, "up", 600)).toEqual({
      x1: 540,
      y1: 900,
      x2: 540,
      y2: 1500,
    });
    expect(planScrollSwipe(display, "right", 600)).toEqual({
      x1: 840,
      y1: 1200,
      x2: 240,
      y2: 1200,
    });
    expect(planScrollSwipe(display, "left", 600)).toEqual({
      x1: 240,
      y1: 1200,
      x2: 840,
      y2: 1200,
    });

    const result = await scroll(adb, SERIAL, display, "down", {
      steps: 2,
      distance: 600,
      durationMs: 250,
    });
    expect(result).toEqual({ x1: 540, y1: 1500, x2: 540, y2: 900, steps: 2 });
    expect(countAdbCommands(env, "shell input swipe 540 1500 540 900 250")).toBe(2);

    await expect(
      scroll(adb, SERIAL, display, "down", { steps: 0 }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      scroll(adb, SERIAL, display, "down", { distance: 0 }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      scroll(adb, SERIAL, display, "sideways" as "up"),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("types ASCII text with %s escaping, newlines, tabs, clear and commit", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);

    const ascii = await typeText(adb, SERIAL, "Hello world & 'friends'");
    expect(ascii.method).toBe("input-text");
    expect(
      adbLog(env).some(
        (line) => line.includes("input text") && line.includes("Hello%sworld%s&%s'\\''friends'\\'''"),
      ),
    ).toBe(true);

    const newline = await typeText(adb, SERIAL, "a\nb\tc");
    expect(newline.method).toBe("input-text");
    expect(hasAdbCommand(env, "shell input keyevent 66")).toBe(true);
    expect(hasAdbCommand(env, "shell input keyevent 61")).toBe(true);
    expect(countAdbCommands(env, "input text")).toBeGreaterThanOrEqual(3);

    const cleared = await typeText(adb, SERIAL, "replace", { clear: true, commit: true });
    expect(cleared.method).toBe("input-text");
    expect(hasAdbCommand(env, "shell input keycombination 113 29")).toBe(true);
    expect(hasAdbCommand(env, "shell input keyevent 67")).toBe(true);
    expect(countAdbCommands(env, "shell input keyevent 66")).toBeGreaterThanOrEqual(2);

    await expect(typeText(adb, SERIAL, "bad\0text")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("types a literal %s with split input text calls and never touches the clipboard", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);

    // `input text` decodes every %s as a space, so "100%s" is typed as "100%" then "s".
    const literalPercentS = await typeText(adb, SERIAL, "100%s sure");
    expect(literalPercentS.method).toBe("input-text");
    expect(adbLog(env).filter((line) => line.includes("shell input text"))).toEqual([
      `-s ${SERIAL} shell input text '100%'`,
      `-s ${SERIAL} shell input text 's%ssure'`,
    ]);
    expect(hasAdbCommand(env, "clipboard")).toBe(false);
    expect(hasAdbCommand(env, "keyevent 279")).toBe(false);
    expect(hasAdbCommand(env, "ADB_INPUT_B64")).toBe(false);
  });

  it("types Unicode through the ADB IME and restores the previous keyboard in finally", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);
    const PREVIOUS_IME = "com.example.keyboard/.LatinIME";
    const isRestore = (line: string) => line.includes("ime set") && line.includes(PREVIOUS_IME);
    // The fake device reports `null` for default_input_method; report a real keyboard instead.
    const withKeyboard = (
      broadcast?: (command: string) => Promise<RunCommandResult>,
    ): AdbClient =>
      proxyAdb(adb, {
        shell: (_serial, args) =>
          args.join(" ") === "settings get secure default_input_method"
            ? Promise.resolve(cmdResult(`${PREVIOUS_IME}\n`))
            : undefined,
        shellRaw: (_serial, command) =>
          broadcast && command.startsWith("am broadcast -a ADB_INPUT_B64")
            ? broadcast(command)
            : undefined,
      });

    const text = "héllo 世界 🚀";
    const unicode = await typeText(withKeyboard(), SERIAL, text);
    expect(unicode.method).toBe("adb-ime");
    const log = adbLog(env);
    const b64 = Buffer.from(text, "utf8").toString("base64");
    const switchAt = log.findIndex(
      (line) => line.includes("ime set") && line.includes("com.android.adbkeyboard/.AdbIME"),
    );
    const broadcastAt = log.findIndex(
      (line) => line.includes("am broadcast -a ADB_INPUT_B64 --es msg") && line.includes(b64),
    );
    const restoreAt = log.findIndex(isRestore);
    expect(switchAt).toBeGreaterThanOrEqual(0);
    expect(broadcastAt).toBeGreaterThan(switchAt);
    expect(restoreAt).toBeGreaterThan(broadcastAt);
    expect(hasAdbCommand(env, "clipboard")).toBe(false);

    // A failed broadcast still gives the user their keyboard back.
    await expect(
      typeText(
        withKeyboard(() => Promise.resolve(cmdResult("", false, "Error: broadcast failed"))),
        SERIAL,
        "naïve",
      ),
    ).rejects.toMatchObject({ code: "TEXT_INPUT_UNSUPPORTED" });
    expect(adbLog(env).filter(isRestore)).toHaveLength(2);

    // So does a cancellation in the middle of typing.
    const controller = new AbortController();
    await expect(
      typeText(
        withKeyboard(() => {
          controller.abort();
          return Promise.resolve({ ...cmdResult("", false), aborted: true });
        }),
        SERIAL,
        "日本語",
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    expect(adbLog(env).filter(isRestore)).toHaveLength(3);

    // Without ADBKeyboard installed the IME is never switched and the error is typed.
    const imeCommandsBefore = countAdbCommands(env, "shell ime ");
    const noKeyboard = proxyAdb(adb, {
      shell: (_serial, args) =>
        args[0] === "pm" && args[1] === "path" ? Promise.resolve(cmdResult("")) : undefined,
    });
    await expect(typeText(noKeyboard, SERIAL, "日本語")).rejects.toMatchObject({
      code: "TEXT_INPUT_UNSUPPORTED",
    });
    expect(countAdbCommands(env, "shell ime ")).toBe(imeCommandsBefore);
  });

  it("presses named, numeric and repeated keys and rejects invalid ones", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);

    expect(NAMED_KEYCODES.home).toBe(3);
    await expect(pressKey(adb, SERIAL, "home")).resolves.toEqual({ keycode: 3, count: 1 });
    expect(hasAdbCommand(env, "shell input keyevent 3")).toBe(true);

    await expect(pressKey(adb, SERIAL, "KEYCODE_BACK")).resolves.toEqual({
      keycode: 4,
      count: 1,
    });
    await expect(pressKey(adb, SERIAL, "backspace")).resolves.toEqual({
      keycode: 67,
      count: 1,
    });
    await expect(pressKey(adb, SERIAL, 66)).resolves.toEqual({ keycode: 66, count: 1 });
    await expect(pressKey(adb, SERIAL, "66")).resolves.toEqual({ keycode: 66, count: 1 });
    await expect(pressKey(adb, SERIAL, "home", { count: 3 })).resolves.toEqual({
      keycode: 3,
      count: 3,
    });
    expect(hasAdbCommand(env, "shell input keyevent 3 3 3")).toBe(true);

    await expect(pressKey(adb, SERIAL, "bogus")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(pressKey(adb, SERIAL, 1001)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(pressKey(adb, SERIAL, "")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(pressKey(adb, SERIAL, "home", { count: 0 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("sets rotation, appearance, launches apps and opens URLs", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);

    await expect(setRotation(adb, SERIAL, { direction: "right" })).resolves.toEqual({
      rotation: 1,
    });
    expect(hasAdbCommand(env, "shell wm user-rotation lock 1")).toBe(true);
    await expect(setRotation(adb, SERIAL, { direction: "left" })).resolves.toEqual({
      rotation: 0,
    });
    await expect(setRotation(adb, SERIAL, { orientation: "landscape" })).resolves.toEqual({
      rotation: 1,
    });
    await expect(setRotation(adb, SERIAL, { orientation: "portrait" })).resolves.toEqual({
      rotation: 0,
    });
    // The device is at rotation 0: a direction turn steps from the rotation read
    // fresh from the device, never from a stale remembered `currentRotation`.
    await expect(setRotation(adb, SERIAL, { direction: "right", currentRotation: 3 })).resolves.toEqual({
      rotation: 1,
    });
    await expect(setRotation(adb, SERIAL, { orientation: "auto" })).resolves.toEqual({
      rotation: "auto",
    });
    expect(hasAdbCommand(env, "shell wm user-rotation free")).toBe(true);
    expect(hasAdbCommand(env, "shell settings put system accelerometer_rotation 1")).toBe(true);
    await expect(
      setRotation(adb, SERIAL, { direction: "up" as "left" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(setRotation(adb, SERIAL, {})).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });

    await setAppearance(adb, SERIAL, "dark");
    expect(hasAdbCommand(env, "shell cmd uimode night yes")).toBe(true);
    await setAppearance(adb, SERIAL, "light");
    expect(hasAdbCommand(env, "shell cmd uimode night no")).toBe(true);
    await expect(setAppearance(adb, SERIAL, "sepia" as "dark")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });

    const launched = await launchApp(adb, SERIAL, "com.example.app");
    expect(launched.component).toBe("com.example.app/.MainActivity");
    expect(hasAdbCommand(env, "shell am start -W -n com.example.app/.MainActivity")).toBe(true);
    expect(
      env.getState().devices.find((device) => device.serial === SERIAL)?.foreground,
    ).toMatchObject({
      packageName: "com.example.app",
      activity: ".MainActivity",
    });

    const other = await launchApp(adb, SERIAL, "com.example.app", {
      activity: ".OtherActivity",
      stopFirst: true,
    });
    expect(other.component).toBe("com.example.app/.OtherActivity");
    expect(hasAdbCommand(env, "shell am force-stop com.example.app")).toBe(true);
    await expect(launchApp(adb, SERIAL, "not a package")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(
      launchApp(adb, SERIAL, "com.example.app", { activity: " " }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    await openUrl(adb, SERIAL, "https://example.com/path?q=1&x=2");
    expect(
      adbLog(env).some(
        (line) =>
          line.includes("shell am start -a android.intent.action.VIEW -d") &&
          line.includes("https://example.com/path?q=1&x=2"),
      ),
    ).toBe(true);
    await expect(openUrl(adb, SERIAL, "no-scheme")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    expect(() => validateUrl("https://example.com")).not.toThrow();
    expect(() => validateUrl("https://example.com/a b")).toThrow();
    expect(() => validatePackageName("com.example.app")).not.toThrow();
    expect(() => validatePackageName("com..bad")).toThrow();
  });

  it("runs allowlisted shell commands and blocks destructive ones", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);

    expect(ALLOWLISTED_SHELL_COMMANDS.has("getprop")).toBe(true);
    expect(ALLOWLISTED_SHELL_COMMANDS.has("rm")).toBe(false);
    expect(ALLOWLISTED_SHELL_COMMANDS.size).toBe(12);

    const model = await runAllowlistedShell(adb, SERIAL, "getprop", ["ro.product.model"]);
    expect(model.trim()).toBe("Pixel 8");
    const rotation = await runAllowlistedShell(adb, SERIAL, "settings", [
      "get",
      "system",
      "user_rotation",
    ]);
    expect(rotation.trim()).toBe("0");
    const dumpsys = await runAllowlistedShell(adb, SERIAL, "dumpsys", ["activity"]);
    expect(dumpsys).toContain("ACTIVITY MANAGER");

    await expect(runAllowlistedShell(adb, SERIAL, "rm", ["-rf", "/data"])).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(
      runAllowlistedShell(adb, SERIAL, "getprop", ["ro.product.model; rm -rf /"]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      runAllowlistedShell(adb, SERIAL, "settings", ["put", "system", "user_rotation", "1"]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      runAllowlistedShell(adb, SERIAL, "pm", ["uninstall", "com.example.app"]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      runAllowlistedShell(adb, SERIAL, "cmd", ["package", "clear", "com.example.app"]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(runAllowlistedShell(adb, SERIAL, "reboot", [])).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("rejects smuggled subcommands, lock screen changes and unredacted dumps before adb runs", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);
    env.setState({ installedPackages: ["com.example.app"] });
    const commandsBefore = adbLog(env).length;

    // One argument that the device shell would split into `pm uninstall com.example.app`.
    await expect(
      runAllowlistedShell(adb, SERIAL, "pm", ["uninstall com.example.app"]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      runAllowlistedShell(adb, SERIAL, "pm", ["path com.example.app;uninstall"]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    // Changing the lock screen credential.
    await expect(
      runAllowlistedShell(adb, SERIAL, "cmd", ["lock_settings", "set-pin", "1234"]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      runAllowlistedShell(adb, SERIAL, "cmd", ["lock_settings", "clear", "--old", "1234"]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    // Notification dumps keep message contents redacted, whatever the case.
    await expect(
      runAllowlistedShell(adb, SERIAL, "dumpsys", ["notification", "--noredact"]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      runAllowlistedShell(adb, SERIAL, "DUMPSYS", ["notification", "--NoRedact"]),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    expect(adbLog(env)).toHaveLength(commandsBefore);
    expect(env.getState().installedPackages).toContain("com.example.app");

    // The redacted dump is still allowed (every word is single-quoted for the device shell).
    await expect(runAllowlistedShell(adb, SERIAL, "dumpsys", ["notification"])).resolves.toBeTypeOf(
      "string",
    );
    const ran = adbLog(env).slice(commandsBefore);
    expect(ran.some((line) => line.includes("shell 'dumpsys' 'notification'"))).toBe(true);
    expect(ran.some((line) => /noredact/i.test(line))).toBe(false);
  });

  it("rotates with wm user-rotation or the rotation settings, never wm rotation or fixed-to-user-rotation", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);

    await expect(setRotation(adb, SERIAL, { direction: "right" })).resolves.toEqual({ rotation: 1 });
    await setRotation(adb, SERIAL, { direction: "left" });
    await setRotation(adb, SERIAL, { orientation: "landscape" });
    await setRotation(adb, SERIAL, { orientation: "portrait" });
    await setRotation(adb, SERIAL, { orientation: "auto" });
    expect(hasAdbCommand(env, "shell wm user-rotation lock 1")).toBe(true);
    expect(hasAdbCommand(env, "shell wm user-rotation free")).toBe(true);

    // Releases without `wm user-rotation` print "Unknown command" (exit 0): use the settings.
    const legacy = proxyAdb(adb, {
      shell: (_serial, args) =>
        args[0] === "wm" && args[1] === "user-rotation"
          ? Promise.resolve(cmdResult("Unknown command: user-rotation\n"))
          : undefined,
    });
    await expect(setRotation(legacy, SERIAL, { orientation: "landscape" })).resolves.toEqual({
      rotation: 1,
    });
    expect(hasAdbCommand(env, "shell settings put system accelerometer_rotation 0")).toBe(true);
    expect(hasAdbCommand(env, "shell settings put system user_rotation 1")).toBe(true);

    const log = adbLog(env);
    expect(log.some((line) => /\bwm rotation\b/.test(line))).toBe(false);
    expect(log.some((line) => /fixed-to-user-rotation|fix-to-user-rotation/.test(line))).toBe(false);
  });

  it("steps a direction turn from the device's live rotation through every rotation source", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);
    const rotationReads = () =>
      adbLog(env).filter(
        (line) =>
          line.includes("shell cmd display get-displays") ||
          line.includes("shell dumpsys display") ||
          line.includes("shell dumpsys window displays"),
      );

    // 1. `cmd display get-displays` (Android 13+): the device is turned by hand
    //    to 3 behind the panel's back; the remembered 1 is ignored.
    env.setState({ display: { rotation: 3 } });
    await expect(setRotation(adb, SERIAL, { direction: "right", currentRotation: 1 })).resolves.toEqual({
      rotation: 0,
    });
    expect(hasAdbCommand(env, "shell wm user-rotation lock 0")).toBe(true);
    // One cheap command answered: no dumps were needed.
    expect(rotationReads().every((line) => line.includes("get-displays"))).toBe(true);

    // 2. No get-displays (Android 12): the DisplayInfo of display 0 in `dumpsys
    //    display` (mOverrideDisplayInfo, not the natural mBaseDisplayInfo's 0).
    env.setState({ getDisplaysUnsupported: true, display: { rotation: 1 } });
    await expect(setRotation(adb, SERIAL, { direction: "right", currentRotation: 3 })).resolves.toEqual({
      rotation: 2,
    });
    expect(hasAdbCommand(env, "shell dumpsys display")).toBe(true);

    // 3. Neither answers: the line-leading `mRotation=` of display 0 in `dumpsys
    //    window displays`, never the TaskSnapshot{… mRotation=0 …} decoy before it.
    const displayDump = await adb.shell(SERIAL, ["dumpsys", "window", "displays"]);
    expect(displayDump.stdout).toMatch(/TaskSnapshot\{[^\n]*mRotation=0[^\n]*\}/);
    expect(displayDump.stdout.indexOf("mRotation=0")).toBeLessThan(displayDump.stdout.indexOf("      mRotation=2"));
    env.setState({ dumpsys: { display: "DISPLAY MANAGER (dumpsys display)\n  (nothing)\n" } });
    await expect(setRotation(adb, SERIAL, { direction: "left", currentRotation: 0 })).resolves.toEqual({
      rotation: 1,
    });
    expect(hasAdbCommand(env, "shell dumpsys window displays")).toBe(true);

    // 4. The device reports nothing at all: only then is `currentRotation` used.
    env.setState({ dumpsys: { display: "nothing\n", window: "nothing\n" } });
    await expect(setRotation(adb, SERIAL, { direction: "right", currentRotation: 2 })).resolves.toEqual({
      rotation: 3,
    });
    await expect(setRotation(adb, SERIAL, { direction: "right" })).resolves.toEqual({ rotation: 1 });
  });

  it("captures PNG screenshots and strips warning noise", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);
    env.setState({ pngWidth: 12, pngHeight: 20 });

    const shot = await captureScreenshotPng(adb, SERIAL);
    expect(shot.width).toBe(12);
    expect(shot.height).toBe(20);
    expect([...shot.png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    env.setState({ pngWarning: "WARNING: linker noise\n" });
    const noisy = await captureScreenshotPng(adb, SERIAL);
    expect(noisy.width).toBe(12);
    expect(noisy.height).toBe(20);
    expect(noisy.png.equals(shot.png)).toBe(true);

    env.setState({ screencapFailure: "screencap: failed" });
    await expect(captureScreenshotPng(adb, SERIAL)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
    });
  });
});

// ---------------------------------------------------------------------------
// client.ts error mapping
// ---------------------------------------------------------------------------

describe("AdbClient.assertSuccess", () => {
  const codeOf = (adb: AdbClient, result: RunCommandResult): string => {
    try {
      adb.assertSuccess(result, "Run");
    } catch (err) {
      return String((err as { code?: unknown }).code);
    }
    return "ok";
  };

  it("never treats device output mentioning not found or offline as a transport error", () => {
    const adb = new AdbClient("adb");
    const failed = (stdout: string, stderr = "") => cmdResult(stdout, false, stderr);

    // Device stdout.
    expect(codeOf(adb, failed("cat: /sdcard/missing.txt: No such file or directory\nservice 'foo' not found\n"))).toBe(
      "COMMAND_FAILED",
    );
    expect(codeOf(adb, failed("device 'SER123456' not found\n"))).toBe("COMMAND_FAILED");
    expect(codeOf(adb, failed("Bluetooth adapter is offline\nerror: device offline\n"))).toBe(
      "COMMAND_FAILED",
    );
    // Device stderr relayed through adb shell.
    expect(codeOf(adb, failed("", "/system/bin/sh: wm: not found\n"))).toBe("COMMAND_FAILED");
    expect(codeOf(adb, failed("", "cmd: Can't find service: offline_mode\n"))).toBe("COMMAND_FAILED");

    // adb's own lines are still classified.
    expect(codeOf(adb, failed("", "adb: device 'SER123456' not found\n"))).toBe("DEVICE_NOT_FOUND");
    expect(codeOf(adb, failed("", "adb: no devices/emulators found\n"))).toBe("DEVICE_NOT_FOUND");
    expect(codeOf(adb, failed("", "error: device offline\n"))).toBe("DEVICE_OFFLINE");
    expect(
      codeOf(adb, failed("", "error: device unauthorized.\nThis adb server's $ADB_VENDOR_KEYS is not set\n")),
    ).toBe("DEVICE_UNAUTHORIZED");
    expect(codeOf(adb, { ...failed(""), aborted: true })).toBe("OPERATION_CANCELLED");
    expect(codeOf(adb, { ...failed(""), timedOut: true })).toBe("OPERATION_TIMEOUT");
    expect(adb.assertSuccess(cmdResult("fine\n"), "Run")).toBe("fine\n");
  });

  it("maps a missing device from the real adb binary to DEVICE_NOT_FOUND", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);
    const missing = await adb.shell("MISSING01", ["getprop", "ro.product.model"]);
    expect(missing.ok).toBe(false);
    expect(codeOf(adb, missing)).toBe("DEVICE_NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------
// form-factor.ts
// ---------------------------------------------------------------------------

describe("form factor presets", () => {
  it("applies every preset, detects it, and resets to native", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);

    for (const preset of FORM_FACTOR_PRESETS) {
      if (preset.id === "native") continue;
      const res = await applyFormFactor(adb, SERIAL, { preset: preset.id });
      expect(res.applied).toBe(preset.id);
      expect(res.display.width).toBe(preset.width);
      expect(res.display.height).toBe(preset.height);
      expect(res.display.density).toBe(preset.density);
      expect(res.display.overrideWidth).toBe(preset.width);
      expect(res.display.overrideHeight).toBe(preset.height);
      expect(detectActiveFormFactor(res.display)).toBe(preset.id);
      expect(resolveFormFactorPreset(preset.id)?.name).toBe(preset.name);
    }

    const native = await applyFormFactor(adb, SERIAL, { preset: "native" });
    expect(native.applied).toBe("native");
    expect(native.display).toMatchObject({
      width: 1080,
      height: 2400,
      density: 420,
      physicalWidth: 1080,
      physicalHeight: 2400,
      rotation: 0,
      orientation: "portrait",
    });
    expect(native.display.overrideWidth).toBeUndefined();
    expect(native.display.overrideHeight).toBeUndefined();
    expect(detectActiveFormFactor(native.display)).toBe("native");
    expect(hasAdbCommand(env, "shell wm size reset")).toBe(true);
    expect(hasAdbCommand(env, "shell wm density reset")).toBe(true);
  });

  it("supports custom sizes, the custom preset alias and validates ranges", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);

    const custom = await applyFormFactor(adb, SERIAL, { width: 800, height: 1280, density: 280 });
    expect(custom.applied).toBe("custom");
    expect(custom.display).toMatchObject({ width: 800, height: 1280, density: 280 });
    expect(detectActiveFormFactor(custom.display)).toBe("custom");

    const alias = await applyFormFactor(adb, SERIAL, {
      preset: "custom",
      width: 900,
      height: 1600,
      density: 300,
    });
    expect(alias.applied).toBe("custom");
    expect(alias.display).toMatchObject({ width: 900, height: 1600, density: 300 });

    await applyFormFactor(adb, SERIAL, { preset: "native" });
    const noDensity = await applyFormFactor(adb, SERIAL, { width: 1000, height: 2000 });
    expect(noDensity.applied).toBe("custom");
    expect(noDensity.display.density).toBe(420);
    expect(detectActiveFormFactor(noDensity.display)).toBe("custom");

    for (const input of [
      { width: 319, height: 1280 },
      { width: 800, height: 3841 },
      { width: 800, height: 1280, density: 119 },
      { width: 800, height: 1280, density: 641 },
      { width: 800.5, height: 1280 },
      { width: 800 },
      { preset: "bogus" },
    ]) {
      await expect(applyFormFactor(adb, SERIAL, input)).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
    }
  });

  it("detects native, preset and custom displays directly", () => {
    const native = computeDeviceDisplay(
      { physicalWidth: 1080, physicalHeight: 2400 },
      { physicalDensity: 420 },
      0,
    );
    expect(detectActiveFormFactor(native)).toBe("native");

    const tablet = computeDeviceDisplay(
      {
        physicalWidth: 1080,
        physicalHeight: 2400,
        overrideWidth: 1600,
        overrideHeight: 2560,
      },
      { physicalDensity: 420, overrideDensity: 320 },
      0,
    );
    expect(detectActiveFormFactor(tablet)).toBe("tablet");

    const customSize = computeDeviceDisplay(
      {
        physicalWidth: 1080,
        physicalHeight: 2400,
        overrideWidth: 1000,
        overrideHeight: 2000,
      },
      { physicalDensity: 420, overrideDensity: 420 },
      0,
    );
    expect(detectActiveFormFactor(customSize)).toBe("custom");

    const densityOnly = computeDeviceDisplay(
      { physicalWidth: 1080, physicalHeight: 2400 },
      { physicalDensity: 420, overrideDensity: 480 },
      0,
    );
    expect(detectActiveFormFactor(densityOnly)).toBe("custom");
  });
});

// ---------------------------------------------------------------------------
// ui-dump.ts + accessibility.ts
// ---------------------------------------------------------------------------

const SAMPLE_UI_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Tom &amp; Jerry &lt;3 &#x1F600; &#65;" resource-id="com.example.app:id/title" class="android.widget.TextView" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[80,200][1000,320]" />
    <node index="1" text="Continue" resource-id="com.example.app:id/continue" class="android.widget.Button" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[80,400][1000,560]" />
    <node index="2" text="secret123" resource-id="com.example.app:id/password" class="android.widget.EditText" package="com.example.app" content-desc="Password" checkable="false" checked="false" clickable="true" enabled="false" focusable="true" focused="false" scrollable="false" long-clickable="false" password="true" selected="false" bounds="[80,600][1000,760]" />
    <node index="3" text="hidden" resource-id="" class="android.widget.TextView" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="true" selected="false" bounds="[80,800][1000,900]" />
  </node>
</hierarchy>`;

const DEFAULT_DISPLAY: DeviceDisplay = computeDeviceDisplay(
  { physicalWidth: 1080, physicalHeight: 2400 },
  { physicalDensity: 420 },
  0,
);

describe("UI hierarchy dump and accessibility snapshots", () => {
  it("dumps XML, retries with --compressed and cleans up remote files", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);
    env.setState({ uiXml: SAMPLE_UI_XML });

    const dump = await dumpUiHierarchyXml(adb, SERIAL);
    expect(dump.ok).toBe(true);
    if (!dump.ok) return;
    expect(dump.compressed).toBe(false);
    expect(dump.xml).toContain("Tom &amp; Jerry");
    const files = env.getState().files ?? {};
    expect(Object.keys(files).some((key) => key.includes("/data/local/tmp/opencode_ui_"))).toBe(false);

    let dumpCalls = 0;
    const retryAdb = new Proxy(adb, {
      get(target, prop) {
        if (prop === "shell") {
          return async (serial: string, args: string[], opts?: any) => {
            if (args[0] === "uiautomator" && args[1] === "dump") {
              dumpCalls += 1;
              if (!args.includes("--compressed")) {
                const stderr = "ERROR: could not get idle state.";
                return {
                  ok: false,
                  code: 1,
                  stdout: "",
                  stderr,
                  stdoutBuffer: Buffer.alloc(0),
                  stderrBuffer: Buffer.from(stderr),
                  timedOut: false,
                  aborted: false,
                };
              }
            }
            return target.shell(serial, args, opts);
          };
        }
        const value = (target as any)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as AdbClient;

    const compressed = await dumpUiHierarchyXml(retryAdb, SERIAL);
    expect(compressed.ok).toBe(true);
    if (compressed.ok) {
      expect(compressed.compressed).toBe(true);
      expect(compressed.xml).toContain("Continue");
    }
    expect(dumpCalls).toBeGreaterThanOrEqual(2);
  });

  it("returns degraded failure reasons for dump failures and invalid XML", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);
    env.setState({ uiFailure: "ERROR: could not get idle state." });

    const failed = await dumpUiHierarchyXml(adb, SERIAL);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.reason).toContain("could not get idle state");

    env.setState({ uiFailure: null, uiXml: "not xml at all" });
    const invalid = await dumpUiHierarchyXml(adb, SERIAL);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.reason).toContain("not valid XML");
  });

  it("parses nodes, entities, bounds, flags and masks password text", () => {
    const nodes = parseUiHierarchyXml(SAMPLE_UI_XML);
    expect(nodes).toHaveLength(5);
    expect(nodes[0]).toMatchObject({
      index: 0,
      depth: 0,
      className: "android.widget.FrameLayout",
      shortClass: "FrameLayout",
      bounds: { x1: 0, y1: 0, x2: 1080, y2: 2400 },
      clickable: false,
      enabled: true,
    });
    expect(nodes[1]).toMatchObject({
      depth: 1,
      text: "Tom & Jerry <3 😀 A",
      resourceId: "com.example.app:id/title",
      shortClass: "TextView",
      bounds: { x1: 80, y1: 200, x2: 1000, y2: 320 },
    });
    expect(nodes[2]).toMatchObject({ text: "Continue", clickable: true });
    expect(nodes[3]).toMatchObject({
      text: "••••",
      desc: "Password",
      password: true,
      editable: true,
      enabled: false,
      clickable: true,
    });
    expect(nodes[4]).toMatchObject({ text: "••••", password: true, editable: false });
    expect(JSON.stringify(nodes)).not.toContain("secret123");
    expect(JSON.stringify(nodes)).not.toContain("hidden");
    expect(parseUiHierarchyXml("")).toEqual([]);
  });

  it("builds marks with center coordinates, deduplication and password masking", () => {
    const nodes = parseUiHierarchyXml(SAMPLE_UI_XML);
    const marks = buildUiMarks(nodes, DEFAULT_DISPLAY);
    expect(marks).toHaveLength(3);
    expect(marks[0]).toMatchObject({
      label: 1,
      role: "Text",
      center: { x: 540, y: 260 },
    });
    expect(marks[0]!.node.text).toBe("Tom & Jerry <3 😀 A");
    expect(marks[1]).toMatchObject({
      label: 2,
      role: "Button",
      center: { x: 540, y: 480 },
    });
    expect(marks[1]!.node.text).toBe("Continue");
    expect(marks[2]).toMatchObject({
      label: 3,
      role: "Input",
      center: { x: 540, y: 680 },
    });
    expect(marks[2]!.node.text).toBe("••••");
    expect(JSON.stringify(marks)).not.toContain("secret123");
    expect(JSON.stringify(marks)).not.toContain("hidden");

    const dedupXml = `<?xml version='1.0'?>
<hierarchy rotation="0">
  <node text="" class="android.widget.FrameLayout" package="com.example.app" clickable="true" enabled="true" bounds="[0,0][100,100]">
    <node text="Label" class="android.widget.TextView" package="com.example.app" clickable="false" enabled="true" bounds="[0,0][100,100]" />
    <node text="Label" class="android.widget.Button" package="com.example.app" clickable="true" enabled="true" bounds="[0,0][100,100]" />
  </node>
</hierarchy>`;
    const dedupMarks = buildUiMarks(parseUiHierarchyXml(dedupXml), {
      width: 100,
      height: 100,
    });
    expect(dedupMarks).toHaveLength(1);
    expect(dedupMarks[0]).toMatchObject({
      label: 1,
      center: { x: 50, y: 50 },
    });
    expect(dedupMarks[0]!.node.text).toBe("Label");
  });

  it("formats compact snapshots with limits and details", () => {
    const marks = buildUiMarks(parseUiHierarchyXml(SAMPLE_UI_XML), DEFAULT_DISPLAY);
    const text = formatUiSnapshot({
      deviceName: "Pixel 8",
      serial: SERIAL,
      display: DEFAULT_DISPLAY,
      foreground: "com.example.app/.MainActivity",
      snapshotNumber: 2,
      marks,
    });
    expect(text).toContain("Snapshot #2 - Pixel 8 (SER123456)");
    expect(text).toContain(
      "Display 1080x2400 @ 420dpi portrait rot=0 | Foreground: com.example.app/.MainActivity",
    );
    expect(text).toContain('[2] Button "Continue" (80,400)-(1000,560) id=continue');
    expect(text).toContain('[3] Input "••••" (80,600)-(1000,760) id=password disabled desc="Password"');

    const limited = formatUiSnapshot({
      deviceName: "Pixel 8",
      serial: SERIAL,
      display: DEFAULT_DISPLAY,
      snapshotNumber: 1,
      marks,
      limit: 1,
    });
    expect(limited).toContain("… +2 more elements");
    expect(limited).not.toContain("Continue");

    const tiny = formatUiSnapshot({
      deviceName: "Pixel 8",
      serial: SERIAL,
      display: DEFAULT_DISPLAY,
      snapshotNumber: 1,
      marks,
      maxChars: 220,
    });
    expect(tiny.length).toBeLessThanOrEqual(220);
  });

  it("stores snapshots with TTL, label/text resolution and invalidation", () => {
    const store = new SnapshotStore();
    const now = 1_700_000_000_000;
    const nodes = parseUiHierarchyXml(SAMPLE_UI_XML);
    const marks = buildUiMarks(nodes, DEFAULT_DISPLAY);
    const cache = (sessionID: string, deviceId: string, capturedAt: number): SnapshotCache => ({
      snapshotId: `snap_${sessionID}_${deviceId}`,
      deviceId,
      sessionID,
      capturedAt,
      display: DEFAULT_DISPLAY,
      rotation: 0,
      marks: new Map(marks.map((mark) => [mark.label, mark])),
      text: "snapshot",
      rawBytes: 100,
    });

    store.save(cache("s1", "d1", now));
    expect(store.get("s1", "d1", now + 10)?.snapshotId).toBe("snap_s1_d1");
    expect(store.get("s1", "d1", now + SNAPSHOT_TTL_MS)).not.toBeNull();
    expect(store.get("s1", "d1", now + SNAPSHOT_TTL_MS + 1)).toBeNull();
    expect(store.get("s1", "d1", now + SNAPSHOT_TTL_MS + 2)).toBeNull();

    store.save(cache("s1", "d1", Date.now()));
    expect(store.resolveLabel("s1", "d1", 2).node.text).toBe("Continue");
    expect(() => store.resolveLabel("s1", "d1", 0)).toThrowError(
      expect.objectContaining({ code: "INVALID_ARGUMENT" }),
    );
    expect(() => store.resolveLabel("s1", "d1", 99)).toThrowError(
      expect.objectContaining({ code: "SNAPSHOT_STALE" }),
    );
    expect(() => store.resolveLabel("missing", "d1", 1)).toThrowError(
      expect.objectContaining({ code: "SNAPSHOT_STALE" }),
    );
    expect(store.resolveText("s1", "d1", "continue").node.text).toBe("Continue");
    expect(store.resolveText("s1", "d1", "tom & jerry").label).toBe(1);
    expect(() => store.resolveText("s1", "d1", "nonexistent")).toThrowError(
      expect.objectContaining({ code: "SNAPSHOT_STALE" }),
    );

    // Exact matches win ties on equal area.
    const tieMark = (label: number, text: string): UiMark => ({
      label,
      role: "Button",
      center: { x: 50, y: 50 },
      node: {
        index: label,
        depth: 1,
        className: "android.widget.Button",
        shortClass: "Button",
        text,
        desc: "",
        resourceId: "",
        packageName: "com.example.app",
        bounds: { x1: 0, y1: 0, x2: 100, y2: 100 },
        clickable: true,
        longClickable: false,
        scrollable: false,
        checkable: false,
        checked: false,
        editable: false,
        enabled: true,
        focused: false,
        selected: false,
        password: false,
      },
    });
    const tieCache: SnapshotCache = {
      ...cache("s2", "d2", Date.now()),
      marks: new Map<number, UiMark>([
        [1, tieMark(1, "Continue anyway")],
        [2, tieMark(2, "Continue")],
      ]),
    };
    store.save(tieCache);
    expect(store.resolveText("s2", "d2", "continue").label).toBe(2);

    const liveNow = Date.now();
    store.save(cache("s1", "d1", liveNow));
    store.save(cache("s2", "d2", liveNow));
    store.save(cache("s3", "d2", liveNow));
    store.invalidateDevice("d2");
    expect(store.get("s2", "d2", liveNow)).toBeNull();
    expect(store.get("s3", "d2", liveNow)).toBeNull();
    expect(store.get("s1", "d1", liveNow)).not.toBeNull();
    store.invalidateSession("s1");
    expect(store.get("s1", "d1", liveNow)).toBeNull();
  });

  it("resolves text by match quality first, so an exact OK beats a smaller Look", () => {
    const store = new SnapshotStore();
    const mark = (
      label: number,
      text: string,
      bounds: { x1: number; y1: number; x2: number; y2: number },
      desc = "",
    ): UiMark => ({
      label,
      role: "Button",
      center: { x: Math.round((bounds.x1 + bounds.x2) / 2), y: Math.round((bounds.y1 + bounds.y2) / 2) },
      node: {
        index: label,
        depth: 1,
        className: "android.widget.Button",
        shortClass: "Button",
        text,
        desc,
        resourceId: "",
        packageName: "com.example.app",
        bounds,
        clickable: true,
        longClickable: false,
        scrollable: false,
        checkable: false,
        checked: false,
        editable: false,
        enabled: true,
        focused: false,
        selected: false,
        password: false,
      },
    });
    store.save({
      snapshotId: "snap_text",
      deviceId: "d1",
      sessionID: "s1",
      capturedAt: Date.now(),
      display: DEFAULT_DISPLAY,
      rotation: 0,
      marks: new Map<number, UiMark>([
        [1, mark(1, "Look", { x1: 0, y1: 0, x2: 40, y2: 40 })],
        [2, mark(2, "OK", { x1: 0, y1: 1000, x2: 1080, y2: 1200 })],
        [3, mark(3, "OK Google", { x1: 0, y1: 500, x2: 300, y2: 600 })],
        [4, mark(4, "", { x1: 1000, y1: 0, x2: 1080, y2: 80 }, "Close")],
      ]),
      text: "snapshot",
      rawBytes: 100,
    });

    // Exact beats prefix ("OK Google") and substring ("Look"), whatever their size.
    expect(store.resolveText("s1", "d1", "OK").label).toBe(2);
    expect(store.resolveText("s1", "d1", "  ok ").label).toBe(2);
    // Among equal-quality matches the smaller element wins.
    expect(store.resolveText("s1", "d1", "o").label).toBe(3);
    // Substring matches still resolve when nothing better exists.
    expect(store.resolveText("s1", "d1", "oo").label).toBe(1);
    // Content descriptions count like text.
    expect(store.resolveText("s1", "d1", "close").label).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// avd.ts
// ---------------------------------------------------------------------------

describe("AvdManager", () => {
  it("starts a headless AVD, allocates ports, boots, and stops it", async () => {
    const { env, adb, tools, options } = await setupEnv();
    const manager = new AvdManager();
    try {
      const started = await manager.startAvd({
        avdName: "Pixel_8_API_35",
        tools,
        adb,
        options,
        headless: true,
      });
      expect(started.serial).toMatch(/^emulator-\d+$/);
      expect(started.avdName).toBe("Pixel_8_API_35");
      expect(started.gpuMode).toBe("auto");
      expect(started.pid).toBeGreaterThan(0);
      const state = env.getState();
      expect(state.devices.some((d) => d.serial === started.serial && d.kind === "emulator")).toBe(
        true,
      );
      const avd = state.avds.find((a) => a.name === "Pixel_8_API_35");
      expect(avd).toMatchObject({ state: "running", serial: started.serial });
      const emulatorLog = env
        .getLog()
        .find((entry) => entry.tool === "emulator" && entry.args.includes("-avd"));
      expect(emulatorLog?.args).toEqual(
        expect.arrayContaining([
          "-avd",
          "Pixel_8_API_35",
          "-port",
          started.serial.split("-")[1],
          "-gpu",
          "auto",
          "-no-window",
          "-no-audio",
          "-no-boot-anim",
        ]),
      );

      await expect(
        manager.startAvd({ avdName: "Pixel_8_API_35", tools, adb, options, headless: true }),
      ).rejects.toMatchObject({ code: "AVD_ALREADY_RUNNING" });

      await manager.stopAvd(adb, started.serial);
      expect(hasAdbCommand(env, `-s ${started.serial} emu kill`)).toBe(true);
      expect(env.getState().devices.some((d) => d.serial === started.serial)).toBe(false);
      expect(env.getState().avds.find((a) => a.name === "Pixel_8_API_35")?.state).toBe("stopped");
    } finally {
      manager.dispose();
    }
  });

  it("skips occupied emulator ports and waits for boot_completed", async () => {
    const { env, adb, tools, options } = await setupEnv();
    env.setState({
      devices: [
        {
          serial: "emulator-5554",
          kind: "emulator",
          state: "device",
          avdName: "Other_AVD",
          model: "Pixel 8",
        },
      ],
      bootDelayMs: 120,
    });
    const manager = new AvdManager();
    try {
      const started = await manager.startAvd({
        avdName: "Pixel_8_API_35",
        tools,
        adb,
        options,
        headless: true,
      });
      expect(started.serial).not.toBe("emulator-5554");
      const allocatedPort = Number.parseInt(started.serial.split("-")[1] ?? "", 10);
      expect(allocatedPort).toBeGreaterThanOrEqual(5556);
      expect(allocatedPort % 2).toBe(0);
      expect(env.getState().devices.some((d) => d.serial === started.serial)).toBe(true);
      await manager.stopAvd(adb, started.serial);
      expect(env.getState().devices.some((d) => d.serial === started.serial)).toBe(false);
    } finally {
      manager.dispose();
    }
  });

  it("surfaces emulator failures and unknown AVDs", async () => {
    const { env, adb, tools, options } = await setupEnv();
    const manager = new AvdManager();
    try {
      env.setState({ emulatorFailure: "GPU initialization failed" });
      await expect(
        manager.startAvd({ avdName: "Pixel_8_API_35", tools, adb, options }),
      ).rejects.toMatchObject({ code: "BOOT_FAILED" });

      env.setState({ emulatorFailure: null });
      await expect(
        manager.startAvd({ avdName: "Missing_AVD", tools, adb, options }),
      ).rejects.toMatchObject({ code: "AVD_NOT_FOUND" });

      await expect(
        manager.startAvd({ avdName: "../evil", tools, adb, options }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    } finally {
      manager.dispose();
    }
  });

  it("wipes and deletes AVDs only with confirmation", async () => {
    const { env, adb, tools, options } = await setupEnv();
    const manager = new AvdManager();
    try {
      await expect(
        manager.wipeAvd({ avdName: "Pixel_8_API_35", tools, adb, options, confirm: false }),
      ).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
      await manager.wipeAvd({
        avdName: "Pixel_8_API_35",
        tools,
        adb,
        options,
        confirm: true,
      });
      expect(
        env
          .getLog()
          .some((entry) => entry.tool === "emulator" && entry.args.includes("-wipe-data")),
      ).toBe(true);
      expect(env.getState().avds.find((a) => a.name === "Pixel_8_API_35")?.state).toBe("stopped");

      await expect(
        manager.deleteAvd({ avdName: "Pixel_8_API_35", tools, confirm: false }),
      ).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
      await manager.deleteAvd({ avdName: "Pixel_8_API_35", tools, confirm: true });
      expect(env.getState().avds.find((a) => a.name === "Pixel_8_API_35")).toBeUndefined();
      expect(
        env
          .getLog()
          .some(
            (entry) =>
              entry.tool === "avdmanager" &&
              entry.args.join(" ") === "delete avd -n Pixel_8_API_35",
          ),
      ).toBe(true);

      expect(() => validateAvdName("Pixel_8_API_35")).not.toThrow();
      for (const bad of ["", "../x", "a b", ".", "..", "a/b", "x".repeat(65)]) {
        expect(() => validateAvdName(bad)).toThrow();
      }
      expect(() => validateSnapshotName("snap-1")).not.toThrow();
      expect(() => validateSnapshotName("../snap")).toThrow();
    } finally {
      manager.dispose();
    }
  });

  it("lists, saves, loads and deletes snapshots on a running emulator", async () => {
    const { env, adb } = await setupEnv();
    env.setState({
      devices: [
        {
          serial: "emulator-5554",
          kind: "emulator",
          state: "device",
          avdName: "Pixel_8_API_35",
          model: "Pixel 8",
        },
      ],
      snapshots: { Pixel_8_API_35: ["existing"] },
    });
    const manager = new AvdManager();
    try {
      expect(await manager.listSnapshots(adb, "emulator-5554")).toEqual(["existing"]);
      await manager.saveSnapshot(adb, "emulator-5554", "snap1");
      expect(await manager.listSnapshots(adb, "emulator-5554")).toEqual(["existing", "snap1"]);
      await manager.loadSnapshot(adb, "emulator-5554", "snap1");
      await expect(
        manager.deleteSnapshot(adb, "emulator-5554", "snap1", false),
      ).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
      await manager.deleteSnapshot(adb, "emulator-5554", "snap1", true);
      expect(await manager.listSnapshots(adb, "emulator-5554")).toEqual(["existing"]);
      await expect(manager.saveSnapshot(adb, "emulator-5554", "../bad")).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
      await expect(manager.listSnapshots(adb, "emulator-9999")).rejects.toMatchObject({
        code: "AVD_NOT_RUNNING",
      });
      expect(hasAdbCommand(env, "emu avd snapshot save snap1")).toBe(true);
      expect(hasAdbCommand(env, "emu avd snapshot load snap1")).toBe(true);
      expect(hasAdbCommand(env, "emu avd snapshot del snap1")).toBe(true);
    } finally {
      manager.dispose();
    }
  });

  it("parses the emulator console's ID TAG VM SIZE DATE VM CLOCK snapshot table", async () => {
    let stdout = "";
    const calls: Array<{ args: string[]; serial?: string }> = [];
    const consoleAdb = {
      exec: async (args: string[], opts?: { serial?: string }) => {
        calls.push({ args, serial: opts?.serial });
        return cmdResult(stdout);
      },
      assertSuccess: (result: RunCommandResult, context: string) =>
        new AdbClient("adb").assertSuccess(result, context),
    } as unknown as AdbClient;
    const manager = new AvdManager();
    try {
      stdout = [
        "List of snapshots present on all disks:",
        "ID        TAG                 VM SIZE                DATE       VM CLOCK",
        "--        default_boot           269M 2024-01-01 12:00:00   00:01:23.456",
        "--        before-login           301M 2024-02-03 09:15:42   00:12:01.002",
        "2         clean_state            188M 2024-02-04 10:00:00   00:00:30.000",
        "OK",
        "",
      ].join("\r\n");
      expect(await manager.listSnapshots(consoleAdb, "emulator-5554")).toEqual([
        "default_boot",
        "before-login",
        "clean_state",
      ]);
      expect(calls[0]).toEqual({ args: ["emu", "avd", "snapshot", "list"], serial: "emulator-5554" });

      // A table with only its header has no snapshots (not "ID", "TAG" or "OK").
      stdout = "List of snapshots present on all disks:\nID        TAG                 VM SIZE                DATE       VM CLOCK\nOK\n";
      expect(await manager.listSnapshots(consoleAdb, "emulator-5554")).toEqual([]);

      // The console refusing the command means the emulator is not running it.
      stdout = "KO: snapshot list unavailable\n";
      await expect(manager.listSnapshots(consoleAdb, "emulator-5554")).rejects.toMatchObject({
        code: "AVD_NOT_RUNNING",
      });
    } finally {
      manager.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// wireless.ts
// ---------------------------------------------------------------------------

describe("wireless ADB", () => {
  it("validates addresses and pairing codes", () => {
    for (const addr of [
      "192.168.1.10:5555",
      "host.local:37000",
      "[::1]:5555",
      "[fe80::1]:5555",
    ]) {
      expect(validateWirelessAddress(addr)).toBe(addr);
    }
    for (const bad of [
      "",
      "host",
      "host:0",
      "host:65536",
      "host:abc",
      "http://x:80",
      "::1:5555",
      "-host:5555",
      "host name:5555",
      "host:5555\n",
      "[bad]:5555",
    ]) {
      expect(() => validateWirelessAddress(bad)).toThrowError(
        expect.objectContaining({ code: "INVALID_ARGUMENT" }),
      );
    }
    expect(validatePairingCode("123456")).toBe("123456");
    for (const bad of ["", "12345", "1234567", "abcdef", "12345a"]) {
      expect(() => validatePairingCode(bad)).toThrowError(
        expect.objectContaining({ code: "INVALID_ARGUMENT" }),
      );
    }
  });

  it("pairs devices, redacts the pairing code from failures, and validates input", async () => {
    const { env, adb } = await setupEnv();
    env.setState({ pairingCode: "123456" });
    const ok = await pairWirelessDevice(adb, "192.168.1.10:37000", "123456");
    expect(ok.ok).toBe(true);
    expect(ok.message).toContain("Successfully paired");
    expect(hasAdbCommand(env, "pair 192.168.1.10:37000 123456")).toBe(true);

    const code = "654321";
    env.setState({ wirelessPairFailure: `rejected pairing code ${code} for security` });
    let caught: unknown;
    try {
      await pairWirelessDevice(adb, "192.168.1.10:37000", code);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ code: "WIRELESS_FAILED" });
    const message = (caught as Error).message;
    expect(message).not.toContain(code);
    expect(message).toContain("******");

    await expect(
      pairWirelessDevice(adb, "bad-address", "123456"),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      pairWirelessDevice(adb, "192.168.1.10:37000", "12ab"),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    // Transport-level errors must also redact the code.
    const throwingAdb = {
      exec: () => Promise.reject(new Error(`adb failed while pairing with ${code}`)),
    } as unknown as AdbClient;
    let thrown: unknown;
    try {
      await pairWirelessDevice(throwingAdb, "192.168.1.10:37000", code);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toMatchObject({ code: "WIRELESS_FAILED" });
    expect((thrown as Error).message).not.toContain(code);
  });

  it("connects, discovers and disconnects wireless devices", async () => {
    const { env, adb } = await setupEnv();
    env.setState({ devices: [] });

    const connected = await connectWirelessDevice(adb, "192.0.2.10:5555");
    expect(connected).toMatchObject({ ok: true, serial: "192.0.2.10:5555" });
    expect(connected.message).toContain("connected to 192.0.2.10:5555");
    expect(env.getState().devices.some((d) => d.serial === "192.0.2.10:5555")).toBe(true);

    env.setState({
      mdnsServices: [
        "adb-abc123\t_adb-tls-connect._tcp\t192.168.1.20:5555",
        "adb-def456\t_adb-tls-pairing._tcp\t192.168.1.20:37000",
        "noise line without address",
      ],
    });
    const services = await discoverWirelessMdns(adb);
    expect(services).toEqual([
      {
        serviceName: "adb-abc123",
        type: "connect",
        address: "192.168.1.20:5555",
      },
      {
        serviceName: "adb-def456",
        type: "pairing",
        address: "192.168.1.20:37000",
      },
    ]);

    const parsed = parseMdnsServicesOutput(
      [
        "List of discovered mdns services",
        "adb-abc123\t_adb-tls-connect._tcp\t192.168.1.20:5555",
        "adb-abc123\t_adb-tls-connect._tcp\t192.168.1.20:5555",
        "adb-v6\t_adb-tls-connect._tcp\t[fe80::1]:5555",
      ].join("\n"),
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toMatchObject({ address: "[fe80::1]:5555", type: "connect" });

    const disconnected = await disconnectWirelessDevice(adb, "192.0.2.10:5555");
    expect(disconnected.ok).toBe(true);
    expect(disconnected.message).toContain("disconnected");
    expect(env.getState().devices.some((d) => d.serial === "192.0.2.10:5555")).toBe(false);

    env.setState({ wirelessConnectFailure: "Connection refused" });
    await expect(connectWirelessDevice(adb, "192.0.2.11:5555")).rejects.toMatchObject({
      code: "WIRELESS_FAILED",
    });
    await expect(connectWirelessDevice(adb, "not-an-address")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(disconnectWirelessDevice(adb, "not-an-address")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });

    env.setState({ mdnsServices: [] });
    expect(await discoverWirelessMdns(adb)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// apk.ts
// ---------------------------------------------------------------------------

describe("APK discovery, resolution and installation", () => {
  async function setupWorkspace(): Promise<{
    env: FakeAndroidEnv;
    adb: AdbClient;
    tools: ResolvedTools;
    workspace: string;
  }> {
    const base = await setupEnv();
    const workspace = path.join(base.env.rootDir, "workspace");
    await fs.mkdir(workspace, { recursive: true });
    return { ...base, workspace };
  }

  it("discovers Gradle, Flutter and React Native APKs sorted by mtime with badging", async () => {
    const { env, tools, workspace } = await setupWorkspace();
    env.createFakeApk(workspace, "app/build/outputs/apk/debug/app-debug.apk", {
      packageName: "com.example.debug",
      launchableActivity: "com.example.debug.MainActivity",
      versionName: "1.2.3",
      versionCode: "7",
      label: "Debug App",
      mtimeMs: 1_000_000,
      sizeBytes: 2048,
    });
    env.createFakeApk(workspace, "build/app/outputs/flutter-apk/app-release.apk", {
      packageName: "com.example.flutter",
      versionName: "2.0.0",
      label: "Flutter App",
      mtimeMs: 3_000_000,
    });
    env.createFakeApk(workspace, "android/app/build/outputs/apk/release/app-release.apk", {
      packageName: "com.example.rn",
      versionName: "3.0.0",
      label: "RN App",
      mtimeMs: 2_000_000,
    });
    env.createFakeApk(workspace, "node_modules/pkg/build/outputs/apk/debug/skip.apk", {
      packageName: "com.example.skip",
      mtimeMs: 9_000_000,
    });
    env.createFakeApk(workspace, "other/other.apk", {
      packageName: "com.example.other",
      mtimeMs: 8_000_000,
    });

    const candidates = await discoverWorkspaceApks(workspace, { tools });
    expect(candidates.map((c) => c.relativePath)).toEqual([
      "build/app/outputs/flutter-apk/app-release.apk",
      "android/app/build/outputs/apk/release/app-release.apk",
      "app/build/outputs/apk/debug/app-debug.apk",
    ]);
    expect(candidates[0]).toMatchObject({
      variant: "release",
      framework: "flutter",
      packageName: "com.example.flutter",
      versionName: "2.0.0",
      label: "Flutter App",
    });
    expect(candidates[1]).toMatchObject({
      variant: "release",
      framework: "react-native",
      packageName: "com.example.rn",
      versionName: "3.0.0",
      label: "RN App",
    });
    expect(candidates[2]).toMatchObject({
      variant: "debug",
      framework: "gradle",
      packageName: "com.example.debug",
      launchableActivity: "com.example.debug.MainActivity",
      versionName: "1.2.3",
      versionCode: "7",
      label: "Debug App",
      sizeBytes: 2048,
    });

    const releaseOnly = await discoverWorkspaceApks(workspace, { tools, variant: "release" });
    expect(releaseOnly).toHaveLength(2);
    expect(releaseOnly.every((c) => c.variant === "release")).toBe(true);
    const limited = await discoverWorkspaceApks(workspace, { tools, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0]!.framework).toBe("flutter");
    await expect(
      discoverWorkspaceApks(workspace, { tools, variant: "bogus" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      discoverWorkspaceApks(path.join(workspace, "missing"), { tools }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    env.setState({ aapt2Failure: "error: failed to open APK" });
    const noBadging = await discoverWorkspaceApks(workspace, { tools });
    expect(noBadging).toHaveLength(3);
    expect(noBadging[0]!.packageName).toBeUndefined();

    const parsed = parseAaptBadging(
      [
        "package: name='com.example.parsed' versionCode='9' versionName='9.9.9'",
        "sdkVersion:'24'",
        "targetSdkVersion:'35'",
        "application-label:'Parsed App'",
        "launchable-activity: name='com.example.parsed.MainActivity' label='Parsed App'",
      ].join("\n"),
    );
    expect(parsed).toMatchObject({
      packageName: "com.example.parsed",
      versionCode: "9",
      versionName: "9.9.9",
      label: "Parsed App",
      launchableActivity: "com.example.parsed.MainActivity",
      sdkVersion: "24",
      targetSdkVersion: "35",
    });
  });

  it("resolves APK paths inside the workspace and rejects traversal", async () => {
    const { env, workspace } = await setupWorkspace();
    const rel = "app/build/outputs/apk/debug/app-debug.apk";
    const abs = env.createFakeApk(workspace, rel, {
      packageName: "com.example.demo",
      sizeBytes: 1024,
      mtimeMs: 1000,
    });
    const resolved = await resolveWorkspaceApkPath(workspace, rel);
    expect(resolved.relativePath).toBe(rel);
    expect(resolved.sizeBytes).toBeGreaterThanOrEqual(1024);
    expect(resolved.absPath).toBe(await fs.realpath(abs));
    const byAbs = await resolveWorkspaceApkPath(workspace, abs);
    expect(byAbs.relativePath).toBe(rel);

    env.createFakeApk(env.rootDir, "outside.apk", { packageName: "com.example.outside" });
    await expect(
      resolveWorkspaceApkPath(workspace, "../outside.apk"),
    ).rejects.toMatchObject({ code: "APK_OUTSIDE_WORKSPACE" });
    await expect(
      resolveWorkspaceApkPath(workspace, path.join(env.rootDir, "outside.apk")),
    ).rejects.toMatchObject({ code: "APK_OUTSIDE_WORKSPACE" });
    await expect(
      resolveWorkspaceApkPath(workspace, "missing.apk"),
    ).rejects.toMatchObject({ code: "APK_NOT_FOUND" });

    await fs.writeFile(path.join(workspace, "readme.txt"), "hi", "utf8");
    await expect(
      resolveWorkspaceApkPath(workspace, "readme.txt"),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      resolveWorkspaceApkPath(workspace, "bad\0path.apk"),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("installs APKs with flags and launch, maps INSTALL_FAILED errors and uninstalls", async () => {
    const { env, adb, tools, workspace } = await setupWorkspace();
    makeDevice(env);
    const rel = "app/build/outputs/apk/debug/app-debug.apk";
    env.createFakeApk(workspace, rel, {
      packageName: "com.example.demo",
      launchableActivity: "com.example.demo.MainActivity",
      versionName: "1.2.3",
      mtimeMs: 1000,
    });
    const resolved = await resolveWorkspaceApkPath(workspace, rel);

    const installed = await installApk(adb, SERIAL, resolved.absPath, { tools });
    expect(installed).toMatchObject({
      packageName: "com.example.demo",
      launchableActivity: "com.example.demo.MainActivity",
      versionName: "1.2.3",
      launched: false,
    });
    expect(env.getState().installedPackages).toContain("com.example.demo");
    expect(hasAdbCommand(env, `install -r ${resolved.absPath}`)).toBe(true);

    const launched = await installApk(adb, SERIAL, resolved.absPath, {
      tools,
      launch: true,
      allowDowngrade: true,
      grantPermissions: true,
    });
    expect(launched.launched).toBe(true);
    expect(
      adbLog(env).some(
        (line) =>
          line.includes("install -r -d -g") && line.includes(resolved.absPath),
      ),
    ).toBe(true);
    expect(
      env.getState().devices.find((device) => device.serial === SERIAL)?.foreground?.packageName,
    ).toBe("com.example.demo");

    env.setState({ installFailure: "INSTALL_FAILED_VERSION_DOWNGRADE" });
    await expect(installApk(adb, SERIAL, resolved.absPath, { tools })).rejects.toMatchObject({
      code: "INSTALL_FAILED",
      mayHaveExecuted: true,
      details: { installFailure: "INSTALL_FAILED_VERSION_DOWNGRADE" },
    });
    try {
      await installApk(adb, SERIAL, resolved.absPath, { tools });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toContain("INSTALL_FAILED_VERSION_DOWNGRADE");
      expect((err as Error).message).toContain("Installed version is newer");
    }
    env.setState({ installFailure: "INSTALL_PARSE_FAILED_NO_CERTIFICATES" });
    await expect(installApk(adb, SERIAL, resolved.absPath, { tools })).rejects.toMatchObject({
      code: "INSTALL_FAILED",
      details: { installFailure: "INSTALL_PARSE_FAILED_NO_CERTIFICATES" },
    });

    await expect(installApk(adb, SERIAL, path.join(workspace, "missing.apk"))).rejects.toMatchObject({
      code: "APK_NOT_FOUND",
    });
    await expect(installApk(adb, SERIAL, path.join(workspace, "readme.txt"))).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });

    await uninstallApp(adb, SERIAL, "com.example.demo");
    expect(env.getState().installedPackages).not.toContain("com.example.demo");
    expect(hasAdbCommand(env, "uninstall com.example.demo")).toBe(true);
    await expect(uninstallApp(adb, SERIAL, "bad package")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });
});

// ---------------------------------------------------------------------------
// logcat.ts
// ---------------------------------------------------------------------------

describe("logcat parsing, fetching, crash extraction and clearing", () => {
  const LOGCAT = [
    "01-15 12:34:50.100  1200  1200 I ActivityManager: Start proc 4321:com.example.app/u0a101 for activity com.example.app/.MainActivity",
    "01-15 12:34:51.200  4321  4321 I ExampleApp: App started",
    "01-15 12:34:52.300  4321  4321 W ExampleApp: Slow frame detected (16ms)",
  ].join("\n");

  const CRASH_LOGCAT = [
    "01-15 12:35:10.456  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main",
    "01-15 12:35:10.456  4321  4321 E AndroidRuntime: Process: com.example.app, PID: 4321",
    "01-15 12:35:10.456  4321  4321 E AndroidRuntime: java.lang.IllegalStateException: Example crash",
    "01-15 12:35:10.456  4321  4321 E AndroidRuntime: \tat com.example.app.MainActivity.onCreate(MainActivity.kt:42)",
    "01-15 12:35:10.456  4321  4321 E AndroidRuntime: \tat android.app.Activity.performCreate(Activity.java:8591)",
  ].join("\n");

  it("parses threadtime log lines and maps level aliases", () => {
    const entries = parseLogcatThreadtime(
      [
        "01-15 12:34:50.100  1200  1200 I ActivityManager: Start proc 4321",
        "01-15 12:34:51.200  4321  4321 W ExampleApp: Slow frame detected",
        "01-15 12:34:52.300  4321  4321 E ExampleApp: Boom: with colon",
        "01-15 12:34:53.400  4321  4321 A ExampleApp: Fatal alias",
        "01-15 12:34:54.500  4321  4321 F ExampleApp: Fatal",
        "continuation line",
        "--------- beginning of main",
      ].join("\n"),
    );
    expect(entries).toHaveLength(5);
    expect(entries[0]).toMatchObject({
      timestamp: "01-15 12:34:50.100",
      pid: 1200,
      tid: 1200,
      level: "I",
      tag: "ActivityManager",
      message: "Start proc 4321",
    });
    expect(entries[2]).toMatchObject({
      level: "E",
      tag: "ExampleApp",
      message: "Boom: with colon",
    });
    expect(entries[3]).toMatchObject({ level: "F", message: "Fatal alias" });
    expect(entries[4]).toMatchObject({ level: "F", message: "Fatal" });
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(5);
  });

  it("extracts FATAL EXCEPTION and native crash reports with package filtering", () => {
    const crash = extractLatestCrash(CRASH_LOGCAT);
    expect(crash).toMatchObject({
      timestamp: "01-15 12:35:10.456",
      processName: "com.example.app",
      packageName: "com.example.app",
      pid: 4321,
      exception: "java.lang.IllegalStateException: Example crash",
    });
    expect(crash?.summary).toContain("com.example.app crashed");
    expect(crash?.stackTrace).toContain("com.example.app.MainActivity.onCreate(MainActivity.kt:42)");
    expect(crash?.stackTrace).toContain("android.app.Activity.performCreate");
    expect(extractLatestCrash(CRASH_LOGCAT, "com.example.app")).not.toBeNull();
    expect(extractLatestCrash(CRASH_LOGCAT, "com.other.app")).toBeNull();
    expect(extractLatestCrash(LOGCAT)).toBeNull();

    const secondCrash = CRASH_LOGCAT.replaceAll("12:35:10.456", "12:36:10.456")
      .replaceAll("4321  4321", "5000  5000")
      .replaceAll("com.example.app", "com.other.app")
      .replaceAll("IllegalStateException: Example crash", "NullPointerException: Second crash");
    const latest = extractLatestCrash(`${CRASH_LOGCAT}\n${secondCrash}`);
    expect(latest).toMatchObject({
      processName: "com.other.app",
      packageName: "com.other.app",
      pid: 5000,
      exception: "java.lang.NullPointerException: Second crash",
    });

    const native = extractLatestCrash(
      [
        "01-15 12:40:00.000  5000  5000 F DEBUG   : *** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***",
        "01-15 12:40:00.000  5000  5000 F DEBUG   : Build fingerprint: 'google/pixel/shiba:15/AP3A/1:userdebug/test-keys'",
        "01-15 12:40:00.000  5000  5000 F DEBUG   : Revision: '0'",
        "01-15 12:40:00.000  5000  5000 F DEBUG   : ABI: 'arm64'",
        "01-15 12:40:00.000  5000  5000 F DEBUG   : pid: 5000, tid: 5000, name: com.example.native  >>> com.example.native <<<",
        "01-15 12:40:00.000  5000  5000 F DEBUG   : signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0",
        "01-15 12:40:00.000  5000  5000 F DEBUG   : backtrace:",
        "01-15 12:40:00.000  5000  5000 F DEBUG   :       #00 pc 0000000000012345  /data/app/lib/arm64/libfoo.so (bar+12)",
        "01-15 12:40:00.000  5000  5000 F DEBUG   :       #01 pc 0000000000067890  /data/app/lib/arm64/libfoo.so (baz+34)",
      ].join("\n"),
    );
    expect(native).toMatchObject({
      processName: "com.example.native",
      packageName: "com.example.native",
      pid: 5000,
    });
    expect(native?.exception).toContain("SIGSEGV");
    expect(native?.stackTrace).toContain("#00 pc");
  });

  it("fetches filtered logcat, extracts latest crashes and clears buffers", async () => {
    const { env, adb } = await setupEnv();
    makeDevice(env);
    env.setState({ logcat: LOGCAT, crashLogcat: CRASH_LOGCAT });

    const all = await fetchLogcat(adb, SERIAL);
    expect(all.entries).toHaveLength(3);
    expect(all.entries[0]).toMatchObject({ pid: 1200, tag: "ActivityManager" });
    expect(all.text).toContain("Slow frame detected");

    expect((await fetchLogcat(adb, SERIAL, { level: "W" })).entries).toHaveLength(1);
    expect((await fetchLogcat(adb, SERIAL, { filter: "slow" })).entries).toHaveLength(1);
    expect((await fetchLogcat(adb, SERIAL, { tail: 2 })).entries.map((e) => e.message)).toEqual([
      "App started",
      "Slow frame detected (16ms)",
    ]);

    const app = await fetchLogcat(adb, SERIAL, { packageName: "com.example.app" });
    expect(app.pid).toBe(4321);
    expect(app.processRunning).toBe(true);
    expect(app.entries).toHaveLength(2);

    const stopped = await fetchLogcat(adb, SERIAL, { packageName: "com.missing.app" });
    expect(stopped.processRunning).toBe(false);
    expect(stopped.pid).toBeUndefined();
    expect(stopped.entries).toEqual([]);

    const crashBuffer = await fetchLogcat(adb, SERIAL, { buffer: "crash" });
    expect(crashBuffer.entries).toHaveLength(5);
    expect(crashBuffer.text).toContain("FATAL EXCEPTION");

    await expect(fetchLogcat(adb, SERIAL, { level: "X" as "E" })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    await expect(
      fetchLogcat(adb, SERIAL, { buffer: "bogus" as "main" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(fetchLogcat(adb, SERIAL, { packageName: "not a pkg" })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });

    const latest = await fetchLatestCrash(adb, SERIAL);
    expect(latest).toMatchObject({
      packageName: "com.example.app",
      exception: "java.lang.IllegalStateException: Example crash",
    });
    expect(await fetchLatestCrash(adb, SERIAL, { packageName: "com.other.app" })).toBeNull();

    env.setState({ crashLogcat: "", logcat: CRASH_LOGCAT });
    const fromMain = await fetchLatestCrash(adb, SERIAL);
    expect(fromMain).toMatchObject({ packageName: "com.example.app" });

    env.setState({ logcat: LOGCAT, crashLogcat: CRASH_LOGCAT });
    await clearLogcat(adb, SERIAL);
    expect(hasAdbCommand(env, "logcat -b all -c")).toBe(true);
    expect((await fetchLogcat(adb, SERIAL)).entries).toEqual([]);
    expect((await fetchLogcat(adb, SERIAL, { buffer: "crash" })).entries).toEqual([]);
    expect(await fetchLatestCrash(adb, SERIAL)).toBeNull();
  });
});

// Keep unused type imports referenced for strict compilation checks.
export type _AdbActionsTypes = {
  crash: CrashReport;
  mark: UiMark;
  node: UiNode;
};
