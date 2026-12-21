import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { AdbClient } from "../src/core/adb/client.ts";
import { captureScreenshotPng, tap } from "../src/core/adb/input.ts";
import { dumpUiHierarchyXml } from "../src/core/adb/ui-dump.ts";
import { installApk } from "../src/core/adb/apk.ts";
import type { ResolvedTools } from "../src/types.ts";
import { POST_ATTACH_CRASH_LOGCAT, trackCrashWatchdogs } from "./helpers/crash-watchdog.ts";
import { createFakeAndroidEnv, type FakeAndroidEnv } from "./helpers/fake-adb.ts";
import {
  createPluginHost,
  extractToolError,
  waitFor,
  type PluginHost,
} from "./helpers/mock-opencode.ts";

const SERIAL = "SER123456";
const envs: FakeAndroidEnv[] = [];
const hosts: PluginHost[] = [];
const restores: Array<() => void> = [];

const SECRET_UI_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Hello Android" resource-id="com.example.app:id/title" class="android.widget.TextView" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[80,200][1000,320]" />
    <node index="1" text="Continue" resource-id="com.example.app:id/continue" class="android.widget.Button" package="com.example.app" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[80,400][1000,560]" />
    <node index="2" text="supersecret" resource-id="com.example.app:id/password" class="android.widget.EditText" package="com.example.app" content-desc="Password" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="true" selected="false" bounds="[80,600][1000,760]" />
  </node>
</hierarchy>`;

async function waitForAsync(
  cond: () => Promise<boolean>,
  timeoutMs = 5000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await cond()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function setupPlugin(
  extraOptions: Record<string, unknown> = {},
): Promise<{
  env: FakeAndroidEnv;
  workspace: string;
  host: PluginHost;
}> {
  const env = await createFakeAndroidEnv();
  envs.push(env);
  const workspace = path.join(env.rootDir, "workspace");
  await fs.mkdir(workspace, { recursive: true });
  env.createFakeApk(workspace, "app/build/outputs/apk/debug/app-debug.apk", {
    packageName: "com.example.demo",
    launchableActivity: "com.example.demo.MainActivity",
    versionName: "1.2.3",
    versionCode: "7",
    label: "Demo App",
    mtimeMs: Date.now(),
  });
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
      },
    ],
    foreground: { packageName: "com.example.app", activity: ".MainActivity" },
    uiXml: SECRET_UI_XML,
    pngWidth: 108,
    pngHeight: 240,
    ffmpegIntervalMs: 20,
  });
  const pluginOptions: Record<string, unknown> = {
    adbPath: env.adbPath,
    sdkPath: env.sdkRoot,
    emulatorPath: env.emulatorPath,
    avdmanagerPath: env.avdmanagerPath,
    aapt2Path: env.aapt2Path,
    ffmpegPath: env.ffmpegPath,
    stream: { width: 240, jpegQuality: 5, localMaxFps: 10 },
    emulator: { headless: true, gpu: ["auto"], bootTimeoutMs: 15_000 },
    ...extraOptions,
  };
  const host = await createPluginHost({ env, workspaceDir: workspace, pluginOptions });
  hosts.push(host);
  return { env, workspace, host };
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

afterEach(async () => {
  while (restores.length > 0) restores.pop()?.();
  while (hosts.length > 0) {
    const host = hosts.pop();
    if (host) await host.dispose().catch(() => {});
  }
  while (envs.length > 0) {
    envs.pop()?.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe("server plugin registration", () => {
  it("registers RPC methods/events, the android tool namespace and bundled skill", async () => {
    const { host } = await setupPlugin();

    expect(host.rpcDefinition.id).toBe("android-panel");
    const methods = [
      "state",
      "devices",
      "attach",
      "detach",
      "setAgentAccess",
      "viewerOpen",
      "viewerHeartbeat",
      "viewerClose",
      "getFrame",
      "action",
      "screenshot",
      "formFactor",
      "filmstrip",
      "avd",
      "wireless",
      "apk",
      "logcat",
      "setSettings",
      "bridgeRegister",
      "bridgeHeartbeat",
      "bridgeUnregister",
      "bridgeCommandPoll",
      "bridgeCommandResult",
      "bridgeBlobGet",
      "bridgeEvent",
    ];
    for (const method of methods) {
      expect(host.rpcHandlers[method], `RPC handler ${method}`).toBeTypeOf("function");
    }
    expect(Object.keys(host.rpcDefinition.events).sort()).toEqual([
      "activity",
      "changed",
      "crash",
      "filmstrip",
      "touch",
    ]);

    expect(host.namespace).toMatchObject({ name: "android" });
    expect(host.namespace.description).toContain("Android");
    expect(Array.from(host.tools.keys()).sort()).toEqual(
      [
        "devices",
        "attach",
        "screenshot",
        "snapshot",
        "tap",
        "swipe",
        "type",
        "key",
        "form_factor",
        "apk",
        "logcat",
        "filmstrip",
        "avd",
        "wireless",
        "shell",
      ].sort(),
    );
    for (const tool of host.tools.values()) {
      expect(tool.options).toMatchObject({ namespace: "android", codemode: true });
      expect(tool.description.length).toBeGreaterThan(10);
    }

    expect(host.skills).toHaveLength(1);
    const skill = host.skills[0];
    expect(skill.id).toBe("android-panel");
    expect(skill.name).toBe("android-panel");
    expect(skill.autoinvoke).toBe(true);
    const expectedPath = fileURLToPath(new URL("../skills/android-panel/SKILL.md", import.meta.url));
    expect(skill.path).toBe(expectedPath);
    expect(skill.content).toBe(await fs.readFile(expectedPath, "utf8"));
  });
});

// ---------------------------------------------------------------------------
// Full agent loop
// ---------------------------------------------------------------------------

describe("agent tool loop end-to-end", () => {
  it("runs devices → attach → apk → snapshot → tap(label) → screenshot → form_factor → filmstrip → logcat", async () => {
    const { env, host } = await setupPlugin();
    const sessionID = "session-1";
    const watchdogs = trackCrashWatchdogs();
    restores.push(() => watchdogs.restore());

    const devicesRes = await host.callTool("devices", { refresh: true }, sessionID);
    expect(devicesRes.content[0].text).toContain("Active device: none");
    expect(devicesRes.content[0].text).toContain(SERIAL);
    const device = devicesRes.metadata.devices.find((d: any) => d.serial === SERIAL);
    expect(device).toMatchObject({ state: "device", source: "server", kind: "physical" });
    expect(devicesRes.metadata.activeDeviceId).toBeNull();

    const attachRes = await host.callTool("attach", { deviceId: device.id }, sessionID);
    expect(attachRes.metadata).toMatchObject({ attached: true, deviceId: device.id });
    expect(attachRes.metadata.state).toMatchObject({
      sessionID,
      attached: true,
      agentAccess: true,
    });
    expect(attachRes.metadata.state.device.serial).toBe(SERIAL);

    const apkList = await host.callTool("apk", { action: "list" }, sessionID);
    expect(apkList.metadata.action).toBe("list");
    expect(apkList.metadata.apks[0]).toMatchObject({
      relativePath: "app/build/outputs/apk/debug/app-debug.apk",
      packageName: "com.example.demo",
      framework: "gradle",
      variant: "debug",
    });
    expect(apkList.content[0].text).toContain("app/build/outputs/apk/debug/app-debug.apk");

    const installRes = await host.callTool(
      "apk",
      { action: "install", latest: true, launch: true },
      sessionID,
    );
    expect(installRes.metadata).toMatchObject({
      action: "install",
      packageName: "com.example.demo",
      launched: true,
    });
    expect(installRes.content[0].text).toContain("Installed com.example.demo and launched");
    expect(env.getState().installedPackages).toContain("com.example.demo");
    expect(host.permissionCalls.some((call) => call.action === "android_install")).toBe(true);

    const snapRes = await host.callTool("snapshot", {}, sessionID);
    expect(snapRes.metadata.snapshotNumber).toBe(1);
    expect(snapRes.content[0].text).toContain("Snapshot #1");
    const marks = snapRes.metadata.marks as Array<any>;
    const continueMark = marks.find((mark) => mark.text === "Continue");
    expect(continueMark).toMatchObject({
      role: "Button",
      center: { x: 540, y: 480 },
    });
    const passwordMark = marks.find((mark) => mark.role === "Input");
    expect(passwordMark).toMatchObject({ text: "••••", desc: "Password" });
    expect(JSON.stringify(snapRes.metadata)).not.toContain("supersecret");

    const tapRes = await host.callTool("tap", { label: continueMark.label }, sessionID);
    expect(tapRes.content[0].text).toContain(`Tapped label [${continueMark.label}]`);
    expect(tapRes.metadata).toMatchObject({
      action: "tap",
      label: continueMark.label,
      x: 540,
      y: 480,
      trail: { kind: "tap", actor: "agent", nx: 0.5, ny: 0.2 },
    });
    expect(host.permissionCalls.some((call) => call.action === "android_control")).toBe(true);
    expect(hasAdbCommand(env, "shell input tap 540 480")).toBe(true);
    expect(
      host.rpcEvents.some(
        (event) =>
          event.name === "touch" &&
          event.data.sessionID === sessionID &&
          event.data.trail.actor === "agent",
      ),
    ).toBe(true);
    expect(
      host.rpcEvents.some(
        (event) =>
          event.name === "activity" &&
          event.data.sessionID === sessionID &&
          event.data.action === "tap",
      ),
    ).toBe(true);

    await waitForAsync(async () => {
      const list = await host.callRpc("filmstrip", { sessionID, action: "list" });
      return list.count >= 1;
    }, 5000, "tap filmstrip capture");
    expect(
      host.rpcEvents.some((event) => event.name === "filmstrip" && event.data.sessionID === sessionID),
    ).toBe(true);

    // Snapshot was invalidated by the tap.
    let staleError: unknown;
    try {
      await host.callTool("tap", { label: continueMark.label }, sessionID);
    } catch (err) {
      staleError = err;
    }
    expect(extractToolError(staleError).metadata.code).toBe("SNAPSHOT_STALE");

    const shotRes = await host.callTool("screenshot", {}, sessionID);
    expect(shotRes.content).toHaveLength(2);
    expect(shotRes.content[0].type).toBe("text");
    const file = shotRes.content[1];
    expect(file).toMatchObject({
      type: "file",
      mime: "image/png",
      name: "android-screen.png",
    });
    expect(file.uri).toMatch(/^data:image\/png;base64,/);
    const pngBytes = Buffer.from(file.uri.split(",")[1], "base64");
    expect(pngBytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(shotRes.metadata).toMatchObject({ width: 108, height: 240, mime: "image/png" });
    expect(shotRes.metadata.bytes).toBe(pngBytes.length);

    const ff = await host.callTool("form_factor", { preset: "foldable-unfolded" }, sessionID);
    expect(ff.metadata.activeFormFactor).toBe("foldable-unfolded");
    expect(ff.metadata.display).toMatchObject({
      width: 1856,
      height: 2160,
      density: 420,
    });
    expect((await host.callRpc("state", { sessionID })).activeFormFactor).toBe(
      "foldable-unfolded",
    );
    const native = await host.callTool("form_factor", { preset: "native" }, sessionID);
    expect(native.metadata.activeFormFactor).toBe("native");
    expect(native.metadata.display).toMatchObject({
      width: 1080,
      height: 2400,
      density: 420,
    });
    expect((await host.callRpc("state", { sessionID })).activeFormFactor).toBe("native");

    const filmstripList = await host.callTool("filmstrip", { action: "list" }, sessionID);
    expect(filmstripList.metadata.count).toBeGreaterThanOrEqual(2);
    expect(filmstripList.metadata.entries.length).toBeGreaterThanOrEqual(2);
    const entryId = filmstripList.metadata.entries[0].id;
    const filmstripGet = await host.callTool(
      "filmstrip",
      { action: "get", entryId },
      sessionID,
    );
    expect(filmstripGet.content).toHaveLength(2);
    expect(filmstripGet.content[1].type).toBe("file");
    expect(filmstripGet.content[1].uri).toMatch(/^data:image\/(png|jpeg);base64,/);
    expect(filmstripGet.metadata.entry.id).toBe(entryId);

    // The crash already in the buffer at attach time is the watchdog's baseline: no alert.
    const watchdog = watchdogs.latest();
    expect(watchdog.sessionID).toBe(sessionID);
    await watchdog.checkNow();
    await watchdog.checkNow();
    expect(host.rpcEvents.some((event) => event.name === "crash")).toBe(false);
    expect((await host.callRpc("state", { sessionID })).latestCrash).toBeNull();

    // A crash after attach is reported, once.
    env.setState({ crashLogcat: POST_ATTACH_CRASH_LOGCAT });
    await watchdog.checkNow();
    await waitFor(
      () => host.rpcEvents.some((event) => event.name === "crash"),
      5000,
      "watchdog crash event",
    );
    await watchdog.checkNow();
    const crashEvents = host.rpcEvents.filter((event) => event.name === "crash");
    expect(crashEvents).toHaveLength(1);
    expect(crashEvents[0]!.data).toMatchObject({
      sessionID,
      crash: { packageName: "com.example.app", pid: 5678 },
    });
    expect(crashEvents[0]!.data.crash.exception).toContain("NullPointerException");

    const crashRes = await host.callTool("logcat", { action: "crash" }, sessionID);
    expect(crashRes.metadata.action).toBe("crash");
    expect(crashRes.metadata.crash).toMatchObject({
      packageName: "com.example.app",
      pid: 5678,
    });
    expect(crashRes.metadata.crash.exception).toContain("NullPointerException");
    expect(crashRes.metadata.crash.stackTrace).toContain("DetailActivity.onResume");
    expect(crashRes.content[0].text).toContain("NullPointerException");
    expect((await host.callRpc("state", { sessionID })).latestCrash).toMatchObject({
      packageName: "com.example.app",
      pid: 5678,
    });

    const readRes = await host.callTool("logcat", { action: "read", tail: 10 }, sessionID);
    expect(readRes.metadata.entries.length).toBe(3);
    expect(readRes.content[0].text).toContain("Slow frame detected");
  });
});

// ---------------------------------------------------------------------------
// Safety / isolation
// ---------------------------------------------------------------------------

describe("safety and session isolation", () => {
  it("revokes agent access with AGENT_ACCESS_REVOKED", async () => {
    const { host } = await setupPlugin();
    const sessionID = "safety-1";
    await host.callTool("attach", { serial: SERIAL }, sessionID);

    const off = await host.callRpc("setAgentAccess", { sessionID, enabled: false });
    expect(off.agentAccess).toBe(false);

    let shotErr: unknown;
    try {
      await host.callTool("screenshot", {}, sessionID);
    } catch (err) {
      shotErr = err;
    }
    expect(extractToolError(shotErr).metadata.code).toBe("AGENT_ACCESS_REVOKED");

    let tapErr: unknown;
    try {
      await host.callTool("tap", { x: 10, y: 20 }, sessionID);
    } catch (err) {
      tapErr = err;
    }
    expect(extractToolError(tapErr).metadata.code).toBe("AGENT_ACCESS_REVOKED");

    const on = await host.callRpc("setAgentAccess", { sessionID, enabled: true });
    expect(on.agentAccess).toBe(true);
    const shot = await host.callTool("screenshot", {}, sessionID);
    expect(shot.content[1].type).toBe("file");
  });

  it("blocks mutations on protectedModels while allowing read-only tools", async () => {
    const { env, host } = await setupPlugin({ protectedModels: ["Pixel 8"] });
    const sessionID = "protected-1";
    const attach = await host.callTool("attach", { serial: SERIAL }, sessionID);
    expect(attach.metadata.state.device).toMatchObject({
      protected: true,
      agentPolicy: "protected",
    });

    const snap = await host.callTool("snapshot", {}, sessionID);
    expect(snap.metadata.marks.length).toBeGreaterThan(0);
    const shot = await host.callTool("screenshot", {}, sessionID);
    expect(shot.content[1].type).toBe("file");

    let tapErr: unknown;
    try {
      await host.callTool("tap", { x: 10, y: 20 }, sessionID);
    } catch (err) {
      tapErr = err;
    }
    expect(extractToolError(tapErr).metadata.code).toBe("DEVICE_PROTECTED");

    let ffErr: unknown;
    try {
      await host.callTool("form_factor", { preset: "tablet" }, sessionID);
    } catch (err) {
      ffErr = err;
    }
    expect(extractToolError(ffErr).metadata.code).toBe("DEVICE_PROTECTED");
    expect(hasAdbCommand(env, "shell input tap")).toBe(false);

    // Humans are not blocked by the agent protection policy.
    const human = await host.callRpc("action", {
      sessionID,
      kind: "tap",
      x: 20,
      y: 30,
    });
    expect(human.ok).toBe(true);
    expect(hasAdbCommand(env, "shell input tap 20 30")).toBe(true);
  });

  it("protects the device when protectedModels is a single string instead of a list", async () => {
    const { env, host } = await setupPlugin({ protectedModels: "Pixel 8" });
    const sessionID = "protected-string-1";
    const attach = await host.callTool("attach", { serial: SERIAL }, sessionID);
    expect(attach.metadata.state.device).toMatchObject({ protected: true, agentPolicy: "protected" });
    let tapErr: unknown;
    try {
      await host.callTool("tap", { x: 10, y: 20 }, sessionID);
    } catch (err) {
      tapErr = err;
    }
    expect(extractToolError(tapErr).metadata.code).toBe("DEVICE_PROTECTED");
    let swipeErr: unknown;
    try {
      await host.callTool("swipe", { direction: "up", steps: 2 }, sessionID);
    } catch (err) {
      swipeErr = err;
    }
    expect(extractToolError(swipeErr).metadata.code).toBe("DEVICE_PROTECTED");
    expect(hasAdbCommand(env, "shell input tap")).toBe(false);
    expect(hasAdbCommand(env, "shell input swipe")).toBe(false);
    // Reading the screen is still fine.
    const shot = await host.callTool("screenshot", {}, sessionID);
    expect(shot.content[1].type).toBe("file");
  });

  it("propagates permission rejection without executing the action", async () => {
    const { env, host } = await setupPlugin();
    const sessionID = "permission-1";
    await host.callTool("attach", { serial: SERIAL }, sessionID);
    const tapsBefore = adbLog(env).filter((line) => line.includes("shell input tap")).length;
    const eventsBefore = host.rpcEvents.length;

    host.setPermission(async () => {
      throw new Error("User denied android control");
    });

    let caught: unknown;
    try {
      await host.callTool("tap", { x: 10, y: 20 }, sessionID);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("User denied android control");
    expect(adbLog(env).filter((line) => line.includes("shell input tap")).length).toBe(tapsBefore);
    expect(host.rpcEvents.length).toBe(eventsBefore);
  });

  it("rejects a second session with DEVICE_IN_USE and cleans up on session.deleted", async () => {
    const { env, host } = await setupPlugin();
    const first = "session-a";
    const second = "session-b";
    await host.callTool("attach", { serial: SERIAL }, first);
    await host.callTool("screenshot", {}, first);
    expect((await host.callRpc("state", { sessionID: first })).filmstripCount).toBeGreaterThanOrEqual(
      1,
    );

    let inUseErr: unknown;
    try {
      await host.callTool("attach", { serial: SERIAL }, second);
    } catch (err) {
      inUseErr = err;
    }
    expect(extractToolError(inUseErr).metadata.code).toBe("DEVICE_IN_USE");

    const rpcInUse = await host.invokeRpc("attach", { sessionID: second, serial: SERIAL });
    expect(rpcInUse.ok).toBe(false);
    expect(rpcInUse.json?.error?.type).toBe("android_error");
    expect(rpcInUse.json?.error?.data?.code).toBe("DEVICE_IN_USE");
    expect((await host.callRpc("state", { sessionID: first })).attached).toBe(true);

    host.pushSessionEvent({ type: "session.deleted", data: { sessionID: first } });
    await waitForAsync(
      async () => (await host.callRpc("state", { sessionID: first })).attached === false,
      5000,
      "session.deleted detach",
    );
    const cleared = await host.callRpc("state", { sessionID: first });
    expect(cleared.filmstripCount).toBe(0);
    expect(cleared.device).toBeNull();

    const secondAttach = await host.callTool("attach", { serial: SERIAL }, second);
    expect(secondAttach.metadata.attached).toBe(true);
    expect(hasAdbCommand(env, "shell input tap")).toBe(false);
  });

  it("matches protectedSerials against ro.serialno and the serial inside an mDNS name", async () => {
    const { env, host } = await setupPlugin({ protectedSerials: ["HWSERIAL01", "HWSERIAL02"] });
    const sessionID = "protected-serials-1";
    const base = {
      kind: "physical" as const,
      state: "device",
      model: "Pixel 8",
      manufacturer: "Google",
      androidRelease: "15",
      sdkInt: 35,
      abi: "arm64-v8a",
    };
    // One protected phone over USB and over Wi-Fi (same ro.serialno), another over mDNS.
    const usb = "USBSERIAL01";
    const wifi = "192.0.2.10:5555";
    const mdns = "adb-HWSERIAL02-a1B2c3._adb-tls-connect._tcp";
    const unknownWifi = "192.0.2.11:5555";
    const free = "FREESERIAL01";
    env.setState({
      devices: [
        { ...base, serial: usb, props: { "ro.serialno": "HWSERIAL01" } },
        { ...base, serial: wifi, props: { "ro.serialno": "HWSERIAL01" } },
        { ...base, serial: mdns },
        { ...base, serial: unknownWifi },
        { ...base, serial: free, props: { "ro.serialno": "FREESERIAL01" } },
      ],
    });

    const listed = await host.callTool("devices", { refresh: true }, sessionID);
    const policyOf = (serial: string) => {
      const device = listed.metadata.devices.find((entry: any) => entry.serial === serial);
      return device ? { protected: device.protected, agentPolicy: device.agentPolicy } : null;
    };
    expect(policyOf(usb)).toEqual({ protected: true, agentPolicy: "blocked" });
    expect(policyOf(wifi)).toEqual({ protected: true, agentPolicy: "blocked" });
    expect(policyOf(mdns)).toEqual({ protected: true, agentPolicy: "blocked" });
    // Wireless with no known hardware serial stays protected while protectedSerials is set.
    expect(policyOf(unknownWifi)).toEqual({ protected: true, agentPolicy: "protected" });
    expect(policyOf(free)).toEqual({ protected: false, agentPolicy: "allowed" });

    // Reconnecting the protected phone over Wi-Fi does not hand the agent control of it.
    const attached = await host.callTool("attach", { serial: wifi }, sessionID);
    expect(attached.metadata.state.device).toMatchObject({
      serial: wifi,
      protected: true,
      agentPolicy: "blocked",
    });
    const shot = await host.callTool("screenshot", {}, sessionID);
    expect(shot.content[1].type).toBe("file");
    let tapErr: unknown;
    try {
      await host.callTool("tap", { x: 10, y: 20 }, sessionID);
    } catch (err) {
      tapErr = err;
    }
    expect(extractToolError(tapErr).metadata.code).toBe("DEVICE_BLOCKED");
    expect(hasAdbCommand(env, "shell input tap")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Agent tool guards
// ---------------------------------------------------------------------------

describe("agent tool guards", () => {
  it("asks for android_lifecycle before android_attach boots an AVD named by its device id", async () => {
    const { env, host } = await setupPlugin();
    const sessionID = "avd-attach-1";
    const listed = await host.callTool("devices", { refresh: true }, sessionID);
    const avd = listed.metadata.avds.find((entry: any) => entry.name === "Pixel_8_API_35");
    expect(avd).toMatchObject({ id: "server:host:avd:Pixel_8_API_35", state: "stopped" });

    host.setPermission(async (input) => {
      if (input.action === "android_lifecycle") throw new Error("User denied booting the AVD");
    });
    let denied: unknown;
    try {
      await host.callTool("attach", { deviceId: avd.id }, sessionID);
    } catch (err) {
      denied = err;
    }
    expect(denied).toBeInstanceOf(Error);
    expect((denied as Error).message).toBe("User denied booting the AVD");

    const lifecycle = host.permissionCalls.filter((call) => call.action === "android_lifecycle");
    expect(lifecycle).toHaveLength(1);
    expect(lifecycle[0]).toMatchObject({
      sessionID,
      resources: ["Pixel_8_API_35"],
      metadata: {
        tool: "android_attach",
        avdName: "Pixel_8_API_35",
        boot: true,
        deviceId: "server:host:avd:Pixel_8_API_35",
      },
    });
    // Denied before anything started.
    expect(
      env.getLog().some((entry) => entry.tool === "emulator" && entry.args.includes("-avd")),
    ).toBe(false);
    expect((await host.callRpc("state", { sessionID })).attached).toBe(false);
  });

  it("moves the finger the same way for android_swipe with and without steps", async () => {
    const { env, host } = await setupPlugin();
    const sessionID = "swipe-steps-1";
    await host.callTool("attach", { serial: SERIAL }, sessionID);
    const swipesSince = (mark: number) =>
      adbLog(env)
        .slice(mark)
        .map((line) => /shell input swipe (\d+) (\d+) (\d+) (\d+)/.exec(line))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => ({ x1: Number(m[1]), y1: Number(m[2]), x2: Number(m[3]), y2: Number(m[4]) }));

    const cases: Array<{ direction: "up" | "down" | "left" | "right"; axis: "x" | "y"; sign: number }> = [
      // "up": the finger goes up the screen (y shrinks), scrolling a list towards its end.
      { direction: "up", axis: "y", sign: -1 },
      { direction: "down", axis: "y", sign: 1 },
      { direction: "left", axis: "x", sign: -1 },
      { direction: "right", axis: "x", sign: 1 },
    ];
    for (const { direction, axis, sign } of cases) {
      let mark = adbLog(env).length;
      const single = await host.callTool("swipe", { direction }, sessionID);
      const one = swipesSince(mark);
      mark = adbLog(env).length;
      const stepped = await host.callTool("swipe", { direction, steps: 2 }, sessionID);
      const two = swipesSince(mark);

      expect(one, `${direction} single`).toHaveLength(1);
      expect(two, `${direction} ×2`).toHaveLength(2);
      const delta = (s: { x1: number; y1: number; x2: number; y2: number }) =>
        axis === "y" ? s.y2 - s.y1 : s.x2 - s.x1;
      for (const s of [...one, ...two]) {
        expect(Math.sign(delta(s)), `${direction}: ${JSON.stringify(s)}`).toBe(sign);
      }
      expect(single.metadata).toMatchObject({ action: "swipe", direction });
      expect(stepped.metadata).toMatchObject({ direction });
      expect(single.content[0].text).toContain(`finger moved ${direction}`);
      expect(stepped.content[0].text).toContain(`finger moved ${direction}`);
    }
  });

  it("refuses an android_avd name that disagrees with avdId and asks per action and AVD", async () => {
    const { env, host } = await setupPlugin();
    const sessionID = "avd-guard-1";
    const listed = await host.callTool("devices", { refresh: true }, sessionID);
    const avd = listed.metadata.avds.find((entry: any) => entry.name === "Pixel_8_API_35");
    expect(avd).toMatchObject({ id: "server:host:avd:Pixel_8_API_35", state: "stopped" });

    // name and avdId must name the same AVD: checked before any prompt or action.
    const permissionsBefore = host.permissionCalls.length;
    for (const input of [
      { action: "start", name: "Other_AVD", avdId: avd.id },
      { action: "delete", name: "Other_AVD", avdId: avd.id, confirm: true },
      { action: "wipe", avdName: "Other_AVD", avdId: avd.id, confirm: true },
    ]) {
      let caught: unknown;
      try {
        await host.callTool("avd", input, sessionID);
      } catch (err) {
        caught = err;
      }
      const error = extractToolError(caught);
      expect(error.metadata.code, JSON.stringify(input)).toBe("INVALID_ARGUMENT");
      expect(error.message).toContain('avdId names the AVD "Pixel_8_API_35", but name is "Other_AVD"');
    }
    expect(host.permissionCalls.length).toBe(permissionsBefore);

    // Each action asks for its own resource, so "always allow" for start never grants wipe or delete.
    host.setPermission(async (input) => {
      if (input.action === "android_lifecycle") throw new Error("User denied the AVD action");
    });
    const actions: Array<{ action: string; extra: Record<string, unknown> }> = [
      { action: "start", extra: {} },
      { action: "wipe", extra: { confirm: true } },
      { action: "delete", extra: { confirm: true } },
      { action: "snapshot_save", extra: { snapshot: "clean" } },
    ];
    for (const { action, extra } of actions) {
      const before = host.permissionCalls.length;
      let denied: unknown;
      try {
        // Named both ways at once (agreeing): still one AVD.
        await host.callTool("avd", { action, name: "Pixel_8_API_35", avdId: avd.id, ...extra }, sessionID);
      } catch (err) {
        denied = err;
      }
      expect((denied as Error).message).toBe("User denied the AVD action");
      const asked = host.permissionCalls.slice(before);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({
        action: "android_lifecycle",
        resources: [`avd:${action}:Pixel_8_API_35`],
        save: [`avd:${action}:Pixel_8_API_35`],
        metadata: { tool: "android_avd", action, name: "Pixel_8_API_35", avdId: avd.id },
      });
    }
    // Asked by avdId alone: the prompt still names the AVD.
    const before = host.permissionCalls.length;
    await host.callTool("avd", { action: "start", avdId: avd.id }, sessionID).catch(() => {});
    expect(host.permissionCalls.slice(before)[0]).toMatchObject({ resources: ["avd:start:Pixel_8_API_35"] });

    // Nothing ran: no emulator boot, no avdmanager delete.
    expect(env.getLog().some((entry) => entry.tool === "emulator" && entry.args.includes("-avd"))).toBe(false);
    expect(env.getLog().some((entry) => entry.tool === "avdmanager" && entry.args.includes("delete"))).toBe(false);
  });

  it("returns android_screenshot as a scaled JPEG for format: jpeg and maxWidth", async () => {
    const { env, host } = await setupPlugin();
    const sessionID = "screenshot-jpeg-1";
    await host.callTool("attach", { serial: SERIAL }, sessionID);
    const decode = (shot: any) => {
      const url: string = shot.content[1].url ?? shot.content[1].uri ?? shot.content[1].data ?? "";
      const comma = url.indexOf(",");
      return Buffer.from(url.slice(comma + 1), "base64");
    };

    // format: "jpeg" alone: the full-size picture as JPEG.
    const jpeg = await host.callTool("screenshot", { format: "jpeg", recordFilmstrip: false }, sessionID);
    expect(jpeg.content[1]).toMatchObject({ type: "file", mime: "image/jpeg", name: "android-screen.jpg" });
    expect(jpeg.content[1].uri).toMatch(/^data:image\/jpeg;base64,/);
    expect(jpeg.metadata).toMatchObject({ mime: "image/jpeg", width: 108, height: 240, sourceWidth: 108, sourceHeight: 240 });
    expect([...decode(jpeg).subarray(0, 2)]).toEqual([0xff, 0xd8]);

    // format: "jpeg" + maxWidth: scaled (never below 64 px), with the factor to map positions back.
    const small = await host.callTool("screenshot", { format: "jpeg", maxWidth: 54, recordFilmstrip: false }, sessionID);
    expect(small.metadata).toMatchObject({ mime: "image/jpeg", width: 64, height: 142, sourceWidth: 108, sourceHeight: 240 });
    expect(small.content[0].text).toContain("64x142 (scaled from 108x240");
    expect([...decode(small).subarray(0, 2)]).toEqual([0xff, 0xd8]);
    const ffmpegRuns = env.getLog().filter((entry) => entry.tool === "ffmpeg" && entry.args.includes("-frames:v"));
    expect(ffmpegRuns.some((entry) => entry.args.join(" ").includes("scale=64:142"))).toBe(true);

    // maxWidth alone keeps PNG; a maxWidth at or above the capture never upscales.
    const png = await host.callTool("screenshot", { maxWidth: 80, recordFilmstrip: false }, sessionID);
    expect(png.metadata).toMatchObject({ mime: "image/png", width: 80, sourceWidth: 108 });
    expect(decode(png).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    const same = await host.callTool("screenshot", { format: "png", maxWidth: 4000, recordFilmstrip: false }, sessionID);
    expect(same.metadata).toMatchObject({ mime: "image/png", width: 108, height: 240 });

    // Unknown formats are refused before capturing.
    let caught: unknown;
    try {
      await host.callTool("screenshot", { format: "webp" }, sessionID);
    } catch (err) {
      caught = err;
    }
    expect(extractToolError(caught).metadata.code).toBe("INVALID_ARGUMENT");
  });

  it("rejects android_apk directories outside the workspace before any permission prompt", async () => {
    const { env, workspace, host } = await setupPlugin();
    const sessionID = "apk-directory-1";
    await host.callTool("attach", { serial: SERIAL }, sessionID);
    await fs.symlink(env.rootDir, path.join(workspace, "escape-link"));
    const permissionsBefore = host.permissionCalls.length;

    for (const directory of ["/outside/workspace", "../outside", "app/../../outside", "escape-link"]) {
      for (const input of [
        { action: "list", directory },
        { action: "install", latest: true, directory },
      ]) {
        let caught: unknown;
        try {
          await host.callTool("apk", input, sessionID);
        } catch (err) {
          caught = err;
        }
        const error = extractToolError(caught);
        expect(error.message).toBe("[INVALID_ARGUMENT] APK directory must be inside the workspace");
        expect(error.metadata).toMatchObject({ code: "INVALID_ARGUMENT", directory });
      }
    }
    expect(host.permissionCalls.length).toBe(permissionsBefore);
    expect(env.getState().installedPackages).not.toContain("com.example.demo");

    // A directory inside the workspace still works.
    const inside = await host.callTool("apk", { action: "list", directory: "app" }, sessionID);
    expect(inside.metadata.apks.map((apk: any) => apk.packageName)).toContain("com.example.demo");
  });
});

// ---------------------------------------------------------------------------
// Panel RPC contracts
// ---------------------------------------------------------------------------

describe("panel RPC contracts", () => {
  it("accepts setAgentAccess before attach and keeps it across attach and re-attach", async () => {
    const { env, host } = await setupPlugin();
    const sessionID = "agent-access-early";

    const off = await host.invokeRpc("setAgentAccess", { sessionID, enabled: false });
    expect(off.ok).toBe(true);
    expect(off.json.output).toMatchObject({ sessionID, attached: false, agentAccess: false });
    expect((await host.callRpc("state", { sessionID })).agentAccess).toBe(false);

    const attached = await host.callRpc("attach", { sessionID, serial: SERIAL });
    expect(attached).toMatchObject({ attached: true, agentAccess: false });
    let tapErr: unknown;
    try {
      await host.callTool("tap", { x: 10, y: 20 }, sessionID);
    } catch (err) {
      tapErr = err;
    }
    expect(extractToolError(tapErr).metadata.code).toBe("AGENT_ACCESS_REVOKED");
    expect(hasAdbCommand(env, "shell input tap")).toBe(false);

    await host.callRpc("detach", { sessionID });
    expect((await host.callRpc("attach", { sessionID, serial: SERIAL })).agentAccess).toBe(false);

    expect((await host.callRpc("setAgentAccess", { sessionID, enabled: true })).agentAccess).toBe(true);
    await host.callTool("tap", { x: 10, y: 20 }, sessionID);
    expect(hasAdbCommand(env, "shell input tap 10 20")).toBe(true);
  });

  it("returns the screenshot RPC image once, as frame.dataBase64", async () => {
    const { host } = await setupPlugin();
    const sessionID = "rpc-screenshot-1";
    await host.callRpc("attach", { sessionID, serial: SERIAL });

    const response = await host.invokeRpc("screenshot", { sessionID });
    expect(response.ok).toBe(true);
    const shot = response.json.output;
    expect(shot.frame).toMatchObject({
      mime: "image/png",
      width: 108,
      height: 240,
      deviceWidth: 1080,
      deviceHeight: 2400,
      backend: "screencap-png",
    });
    const b64 = shot.frame.dataBase64 as string;
    expect(Buffer.from(b64, "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    // Screenshots run to megabytes: exactly one copy in the serialized response.
    expect(response.text.split(b64).length - 1).toBe(1);
    expect(shot).not.toHaveProperty("dataBase64");
    expect(shot).toMatchObject({ width: 108, height: 240, serial: SERIAL });
    const largeTopLevel = Object.entries(shot).filter(
      ([, value]) => typeof value === "string" && value.length > 256,
    );
    expect(largeTopLevel).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Desktop-local bridge E2E
// ---------------------------------------------------------------------------

describe("Desktop-local bridge end-to-end", () => {
  it("relays attach, tap, screenshot, snapshot, chunked APK install and bridge events", async () => {
    const { env, workspace, host } = await setupPlugin();
    const sessionID = "bridge-session";
    const bridgeId = "bridge-1";

    const apkRel = "app/build/outputs/apk/debug/bridge-app.apk";
    const apkBytesSize = 512 * 1024 + 4096;
    const apkPath = env.createFakeApk(workspace, apkRel, {
      packageName: "com.bridge.app",
      launchableActivity: "com.bridge.app.MainActivity",
      versionName: "9.9.9",
      label: "Bridge App",
      mtimeMs: Date.now() + 60_000,
      sizeBytes: apkBytesSize,
    });
    const originalApk = await fs.readFile(apkPath);
    expect(originalApk.length).toBe(apkBytesSize);

    env.setState({
      devices: [
        {
          serial: "SERBRIDGE",
          kind: "physical",
          state: "device",
          model: "Bridge Pixel",
          manufacturer: "Google",
          androidRelease: "15",
          sdkInt: 35,
          abi: "arm64-v8a",
        },
      ],
      foreground: { packageName: "com.example.app", activity: ".MainActivity" },
      uiXml: SECRET_UI_XML,
      pngWidth: 64,
      pngHeight: 96,
    });

    const display = {
      physicalWidth: 1080,
      physicalHeight: 2400,
      width: 1080,
      height: 2400,
      density: 420,
      physicalDensity: 420,
      scale: 2.625,
      rotation: 0 as const,
      orientation: "portrait" as const,
    };
    const deviceRecord = {
      id: `desktop:${bridgeId}:SERBRIDGE`,
      key: { source: "desktop", hostId: bridgeId, serial: "SERBRIDGE" },
      source: "desktop",
      kind: "physical",
      serial: "SERBRIDGE",
      name: "Bridge Pixel",
      state: "device",
      connection: "usb",
      attachable: true,
      protected: false,
      agentPolicy: "allowed",
      ownedBy: null,
      metadata: {
        model: "Bridge Pixel",
        manufacturer: "Google",
        androidRelease: "15",
        sdkInt: 35,
        abi: "arm64-v8a",
        display,
      },
    };

    const reg = await host.callRpc("bridgeRegister", {
      bridgeId,
      platform: "linux",
      sessionIDs: [sessionID],
      tools: { adb: true },
      devices: [deviceRecord],
      avds: [],
    });
    expect(reg.bridgeId).toBe(bridgeId);
    expect(reg.bridgeToken).toMatch(/^[0-9a-f]{64}$/);
    const bridgeToken = reg.bridgeToken as string;

    const attached = await host.callRpc("attach", {
      sessionID,
      deviceId: deviceRecord.id,
    });
    expect(attached).toMatchObject({
      attached: true,
      agentAccess: true,
      device: { source: "desktop", serial: "SERBRIDGE" },
    });

    const adb = new AdbClient(env.adbPath);
    const tools = {
      sdkRoot: env.sdkRoot,
      adb: { path: env.adbPath, source: "option", runnable: true },
      emulator: { path: env.emulatorPath, source: "option", runnable: true },
      avdmanager: { path: env.avdmanagerPath, source: "option", runnable: true },
      sdkmanager: { source: "missing", runnable: false },
      aapt: { source: "missing", runnable: false },
      aapt2: { path: env.aapt2Path, source: "option", runnable: true },
      ffmpeg: {
        path: env.ffmpegPath,
        source: "option",
        runnable: true,
        capabilities: { h264Decode: true, mjpegEncode: true, rawvideoDemux: true },
      },
    } as unknown as ResolvedTools;

    const seenOps: string[] = [];
    const blobGetCalls: Array<{ offset: number; length: number; bytes: number; eof: boolean }> = [];
    const downloadedChunks: Buffer[] = [];
    let stopped = false;
    const worker = (async () => {
      while (!stopped) {
        let poll: any;
        try {
          poll = await host.callRpc("bridgeCommandPoll", {
            bridgeId,
            bridgeToken,
            waitMs: 100,
          });
        } catch (err) {
          if (stopped) break;
          throw err;
        }
        const cmd = poll.command;
        if (!cmd) continue;
        seenOps.push(cmd.op);
        try {
          let result: any;
          if (cmd.op === "tap") {
            await tap(adb, cmd.deviceSerial || "SERBRIDGE", cmd.args.x, cmd.args.y);
            result = { ok: true, x: cmd.args.x, y: cmd.args.y };
          } else if (cmd.op === "screenshot") {
            const shot = await captureScreenshotPng(adb, cmd.deviceSerial || "SERBRIDGE");
            const frame = {
              seq: 0,
              etag: "bridge",
              mime: "image/png",
              dataBase64: shot.png.toString("base64"),
              width: shot.width,
              height: shot.height,
              deviceWidth: 1080,
              deviceHeight: 2400,
              rotation: 0,
              capturedAt: Date.now(),
              backend: "screencap-png",
            };
            result = { ...frame, frame };
          } else if (cmd.op === "snapshot") {
            const dump = await dumpUiHierarchyXml(adb, cmd.deviceSerial || "SERBRIDGE");
            if (!dump.ok) throw new Error(dump.reason);
            result = { xml: dump.xml, text: dump.xml };
          } else if (cmd.op === "install") {
            const blob = cmd.blob as { id: string; size: number; filename: string };
            const chunks: Buffer[] = [];
            let offset = 0;
            for (;;) {
              const part = await host.callRpc("bridgeBlobGet", {
                bridgeId,
                bridgeToken,
                blobId: blob.id,
                offset,
                length: 256 * 1024,
              });
              const bytes = Buffer.from(part.dataBase64, "base64");
              blobGetCalls.push({
                offset,
                length: 256 * 1024,
                bytes: bytes.length,
                eof: part.eof,
              });
              if (bytes.length > 0) {
                chunks.push(bytes);
                downloadedChunks.push(bytes);
              }
              offset += bytes.length;
              if (part.eof || bytes.length === 0) break;
            }
            const tempDir = await fs.mkdtemp(path.join(env.rootDir, "bridge-tmp-"));
            const tempPath = path.join(tempDir, blob.filename || "bridge-app.apk");
            await fs.writeFile(tempPath, Buffer.concat(chunks));
            const installed = await installApk(adb, cmd.deviceSerial || "SERBRIDGE", tempPath, {
              tools,
              launch: cmd.args.launch === true,
            });
            result = { ok: true, ...installed };
          } else {
            throw new Error(`Unsupported bridge op: ${cmd.op}`);
          }
          await host.callRpc("bridgeCommandResult", {
            bridgeId,
            bridgeToken,
            commandId: cmd.commandId,
            ok: true,
            result,
          });
        } catch (err) {
          await host.callRpc("bridgeCommandResult", {
            bridgeId,
            bridgeToken,
            commandId: cmd.commandId,
            ok: false,
            error: {
              code: (err as any)?.code ?? "COMMAND_FAILED",
              message: err instanceof Error ? err.message : String(err),
              mayHaveExecuted: false,
            },
          });
        }
      }
    })();

    try {
      const tapRes = await host.callTool("tap", { x: 100, y: 200 }, sessionID);
      expect(tapRes.metadata).toMatchObject({ action: "tap", x: 100, y: 200 });
      expect(hasAdbCommand(env, "-s SERBRIDGE shell input tap 100 200")).toBe(true);
      expect(
        host.rpcEvents.some(
          (event) =>
            event.name === "touch" &&
            event.data.sessionID === sessionID &&
            event.data.trail.kind === "tap",
        ),
      ).toBe(true);

      const shotRes = await host.callTool("screenshot", {}, sessionID);
      expect(shotRes.content[1]).toMatchObject({
        type: "file",
        mime: "image/png",
        uri: expect.stringMatching(/^data:image\/png;base64,/),
      });
      const shotBytes = Buffer.from(shotRes.content[1].uri.split(",")[1], "base64");
      expect(shotBytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(shotRes.metadata).toMatchObject({ width: 64, height: 96 });

      const snapRes = await host.callTool("snapshot", {}, sessionID);
      expect(snapRes.metadata.marks.some((mark: any) => mark.text === "Continue")).toBe(true);
      expect(snapRes.metadata.marks.some((mark: any) => mark.text === "••••")).toBe(true);
      expect(JSON.stringify(snapRes.metadata)).not.toContain("supersecret");

      const installRes = await host.callTool(
        "apk",
        { action: "install", latest: true, launch: true },
        sessionID,
      );
      expect(installRes.metadata).toMatchObject({
        action: "install",
        packageName: "com.bridge.app",
        launched: true,
      });
      expect(blobGetCalls.length).toBeGreaterThanOrEqual(2);
      expect(blobGetCalls[0]).toMatchObject({ offset: 0, bytes: 256 * 1024, eof: false });
      expect(blobGetCalls[blobGetCalls.length - 1]!.eof).toBe(true);
      const assembled = Buffer.concat(downloadedChunks);
      expect(assembled.length).toBe(originalApk.length);
      expect(assembled.equals(originalApk)).toBe(true);
      expect(env.getState().installedPackages).toContain("com.bridge.app");
      expect(seenOps).toEqual(
        expect.arrayContaining(["tap", "screenshot", "snapshot", "install"]),
      );

      const trail = {
        id: "human-trail-1",
        sessionID,
        deviceId: deviceRecord.id,
        kind: "tap",
        actor: "human",
        nx: 0.25,
        ny: 0.75,
        at: Date.now(),
      };
      await host.callRpc("bridgeEvent", {
        bridgeId,
        bridgeToken,
        sessionID,
        deviceSerial: "SERBRIDGE",
        kind: "touch",
        trail,
      });
      expect(
        host.rpcEvents.some(
          (event) =>
            event.name === "touch" &&
            event.data.sessionID === sessionID &&
            event.data.trail?.id === "human-trail-1",
        ),
      ).toBe(true);
    } finally {
      stopped = true;
      await host.callRpc("bridgeUnregister", { bridgeId, bridgeToken }).catch(() => {});
      await worker.catch(() => {});
    }
  });
});
