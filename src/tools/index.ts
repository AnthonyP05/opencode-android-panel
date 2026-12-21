import type { Plugin } from "@opencode/plugin";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import type { Registration } from "@opencode/plugin/promise/registration";
import type {
  AndroidService,
  FilmstripActionOptions,
  FormFactorInput,
} from "../core/android-service";
import path from "node:path";
import { realpathSync } from "node:fs";
import {
  parseDeviceId,
  type ApkCandidate,
  type AvdRecord,
  type CrashReport,
  type DeviceRecord,
  type FilmstripEntry,
} from "../types";
import { AndroidPanelError, isAndroidPanelError } from "../util/errors";

type TextContent = { type: "text"; text: string };
type FileContent = { type: "file"; uri: string; mime: string; name?: string };
type ToolContent = TextContent | FileContent;

interface ToolResultPayload {
  content: ToolContent[];
  metadata: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optString(rec: Record<string, unknown>, key: string): string | undefined {
  const value = rec[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function optNumber(rec: Record<string, unknown>, key: string): number | undefined {
  const value = rec[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optBool(rec: Record<string, unknown>, key: string): boolean | undefined {
  const value = rec[key];
  return typeof value === "boolean" ? value : undefined;
}

function optStringArray(rec: Record<string, unknown>, key: string): string[] | undefined {
  const value = rec[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function objectSchema(
  properties: Record<string, unknown>,
  required?: string[],
): Record<string, unknown> {
  return {
    type: "object",
    properties,
    ...(required && required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

function textContent(text: string): TextContent {
  return { type: "text", text };
}

function fileContent(uri: string, mime: string, name?: string): FileContent {
  return { type: "file", uri, mime, ...(name ? { name } : {}) };
}

function payload(content: ToolContent[], metadata: Record<string, unknown> = {}): ToolResultPayload {
  return { content, metadata };
}

function textPayload(text: string, metadata: Record<string, unknown> = {}): ToolResultPayload {
  return payload([textContent(text)], metadata);
}

async function withAndroidErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isAndroidPanelError(err)) {
      throw new ToolError({
        message: `[${err.code}] ${err.message}`,
        metadata: err.toJSON() as Record<string, unknown>,
      });
    }
    throw err;
  }
}

/**
 * Permission resources for a device-scoped tool: the attached device's id.
 * Without an attachment there is nothing to authorize, so the call fails with
 * DEVICE_NOT_ATTACHED instead of asking about (and saving a rule for) the session.
 */
async function deviceResources(service: AndroidService, sessionID: string): Promise<string[]> {
  return withAndroidErrors(async () => {
    const state = await service.getSessionState(sessionID);
    if (state.device) return [state.device.id];
    throw new AndroidPanelError(
      "DEVICE_NOT_ATTACHED",
      "No Android device is attached to this session; call android_attach first",
    );
  });
}

/** `android_filmstrip list` with includeData attaches at most this many images. */
const FILMSTRIP_LIST_MAX_IMAGES = 6;

function isPathInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Resolves an `apk.directory` override, refusing anything outside the workspace. */
function resolveWorkspaceDirectory(workspaceDir: string, directory: string): string {
  const workspace = path.resolve(workspaceDir);
  const resolved = path.resolve(workspace, directory);
  let realInside = true;
  try {
    realInside = isPathInside(realpathSync.native(workspace), realpathSync.native(resolved));
  } catch {
    // Missing paths are checked lexically.
  }
  if (!isPathInside(workspace, resolved) || !realInside) {
    throw new ToolError({
      message: "[INVALID_ARGUMENT] APK directory must be inside the workspace",
      metadata: { code: "INVALID_ARGUMENT", directory },
    });
  }
  return resolved;
}

async function assertPermission(
  ctx: Plugin.Context,
  context: ToolContext,
  input: {
    action: string;
    resources: string[];
    metadata?: Record<string, unknown>;
    save?: string[];
  },
): Promise<void> {
  await ctx.permission.assert({
    sessionID: context.sessionID,
    agent: context.agent,
    action: input.action,
    resources: input.resources,
    save: input.save ?? input.resources,
    metadata: input.metadata ?? {},
    source: {
      type: "tool",
      messageID: context.messageID,
      id: context.id,
    },
  });
}

function formatBytes(bytes: unknown): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTimestamp(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  try {
    return new Date(ms).toISOString();
  } catch {
    return String(ms);
  }
}

function formatCrash(crash: CrashReport): string {
  const lines: string[] = [];
  lines.push(crash.exception || crash.summary || "Android crash");
  if (crash.packageName) lines.push(`Package: ${crash.packageName}`);
  if (crash.processName && crash.processName !== crash.packageName) {
    lines.push(`Process: ${crash.processName}`);
  }
  if (typeof crash.pid === "number") lines.push(`PID: ${crash.pid}`);
  if (crash.timestamp) lines.push(`Time: ${crash.timestamp}`);
  if (crash.summary && crash.summary !== crash.exception) lines.push(crash.summary);
  if (crash.stackTrace) {
    lines.push("");
    lines.push(crash.stackTrace);
  }
  return lines.join("\n");
}

function normalizeAvdToolAction(raw: string | undefined): string {
  const key = (raw ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  switch (key) {
    case "list":
    case "avds":
      return "list";
    case "start":
      return "start";
    case "stop":
      return "stop";
    case "restart":
      return "restart";
    case "wipe":
      return "wipe";
    case "delete":
    case "remove":
      return "delete";
    case "snapshots":
    case "snapshotlist":
    case "listsnapshots":
      return "snapshot_list";
    case "snapshot":
    case "savesnapshot":
    case "snapshotsave":
    case "snapshotssave":
      return "snapshot_save";
    case "loadsnapshot":
    case "snapshotload":
      return "snapshot_load";
    case "deletesnapshot":
    case "snapshotdelete":
      return "snapshot_delete";
    default:
      return key;
  }
}

function normalizeApkToolAction(raw: string | undefined): string {
  const key = (raw ?? "list").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  switch (key) {
    case "list":
      return "list";
    case "install":
      return "install";
    case "uninstall":
      return "uninstall";
    case "launch":
    case "launchapp":
      return "launch";
    case "openurl":
      return "open_url";
    default:
      return key;
  }
}

function normalizeWirelessToolAction(raw: string | undefined): string {
  const key = (raw ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  switch (key) {
    case "discover":
    case "mdns":
      return "discover";
    case "list":
      return "list";
    case "pair":
      return "pair";
    case "connect":
      return "connect";
    case "disconnect":
      return "disconnect";
    default:
      return key;
  }
}

export async function registerAndroidTools(
  ctx: Plugin.Context,
  service: AndroidService,
): Promise<Registration> {
  const options = { namespace: "android", codemode: true } as const;

  return ctx.tool.transform((editor) => {
    editor.namespace({
      name: "android",
      description:
        "Control Android emulators and physical devices shared with the Desktop side panel",
    });

    editor.add({
      name: "devices",
      description:
        "List connected USB/wireless Android devices, running emulators, stopped AVDs, Desktop-local bridged devices, and the session's active attachment status.",
      input: objectSchema(
        {
          refresh: { type: "boolean", description: "Force-refresh device metadata" },
        },
        [],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const refresh = optBool(rec, "refresh") === true;
        return withAndroidErrors(async () => {
          const listed = await service.listDevices(context.sessionID, refresh);
          const lines: string[] = [];
          lines.push(`Active device: ${listed.activeDeviceId ?? "none"}`);
          lines.push(`Devices (${listed.devices.length}):`);
          if (listed.devices.length === 0) lines.push("- (none)");
          for (const device of listed.devices) {
            const flags = [
              device.source,
              device.kind,
              device.connection,
              device.state,
              device.protected ? "protected" : "",
              listed.activeDeviceId === device.id ? "attached" : "",
            ]
              .filter(Boolean)
              .join(", ");
            lines.push(
              `- ${device.name} (${device.serial}) id=${device.id} [${flags}]${device.avdName ? ` avd=${device.avdName}` : ""}`,
            );
          }
          lines.push(`AVDs (${listed.avds.length}):`);
          if (listed.avds.length === 0) lines.push("- (none)");
          for (const avd of listed.avds) {
            const flags = [
              avd.source,
              avd.state,
              avd.apiLevel !== undefined ? `API ${avd.apiLevel}` : "",
              avd.abi ?? "",
              avd.protected ? "protected" : "",
            ]
              .filter(Boolean)
              .join(", ");
            lines.push(
              `- ${avd.name} id=${avd.id} [${flags}]${avd.serial ? ` serial=${avd.serial}` : ""}`,
            );
          }
          lines.push(
            `Tools: adb=${listed.tools.adb.runnable ? "yes" : "no"} emulator=${listed.tools.emulator.runnable ? "yes" : "no"} ffmpeg=${listed.tools.ffmpeg.runnable ? "yes" : "no"} aapt2=${listed.tools.aapt2.runnable ? "yes" : "no"}`,
          );
          return textPayload(lines.join("\n"), {
            activeDeviceId: listed.activeDeviceId,
            devices: listed.devices,
            avds: listed.avds,
          });
        });
      },
    });

    editor.add({
      name: "attach",
      description:
        "Attach this session to an Android device by deviceId/serial, boot and attach a stopped AVD by avdName, or detach the current device with detach: true. Only one device can be attached per session.",
      input: objectSchema(
        {
          deviceId: { type: "string", description: "Device ID from android_devices" },
          serial: { type: "string", description: "Device serial (alternative to deviceId)" },
          avdName: { type: "string", description: "AVD name to start or attach" },
          boot: {
            type: "boolean",
            description: "Boot a stopped AVD before attaching (default true when avdName is given)",
          },
          detach: { type: "boolean", description: "Detach the current device lease" },
        },
        [],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const detach = optBool(rec, "detach") === true;
        const deviceId = optString(rec, "deviceId");
        const serial = optString(rec, "serial");
        const avdName = optString(rec, "avdName");
        const boot = optBool(rec, "boot");
        if (detach) {
          return withAndroidErrors(async () => {
            const state = await service.detach(context.sessionID);
            return textPayload("Detached from the Android device.", {
              attached: false,
              state,
            });
          });
        }
        // Attaching to a stopped AVD boots it, whether it is named directly or by
        // its AVD device id (`<source>:<hostId>:avd:<name>`).
        const bootTarget = avdName ?? (deviceId ? parseDeviceId(deviceId)?.avdName : undefined);
        if (bootTarget && boot !== false) {
          await assertPermission(ctx, context, {
            action: "android_lifecycle",
            resources: [bootTarget],
            metadata: {
              tool: "android_attach",
              avdName: bootTarget,
              boot: true,
              ...(deviceId ? { deviceId } : {}),
            },
          });
        }
        return withAndroidErrors(async () => {
          const state = await service.attach(
            context.sessionID,
            {
              ...(deviceId ? { deviceId } : {}),
              ...(serial ? { serial } : {}),
              ...(avdName ? { avdName } : {}),
              ...(boot !== undefined ? { boot } : {}),
            },
            "agent",
            context.signal,
          );
          const device = state.device;
          return textPayload(
            state.attached && device
              ? `Attached to ${device.name} (${device.serial}) id=${device.id}`
              : "No Android device is attached.",
            {
              attached: state.attached,
              deviceId: device?.id ?? null,
              deviceName: device?.name ?? null,
              activeFormFactor: state.activeFormFactor,
              agentAccess: state.agentAccess,
              state,
            },
          );
        });
      },
    });

    editor.add({
      name: "screenshot",
      description:
        "Capture a PNG screenshot of the attached Android device. Returns text metadata and the actual PNG image so vision models can inspect the screen. Recorded in the filmstrip by default.",
      input: objectSchema(
        {
          recordFilmstrip: {
            type: "boolean",
            description: "Add this screenshot to the session filmstrip (default true)",
          },
          label: { type: "string", description: "Filmstrip label" },
        },
        [],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const recordFilmstrip = optBool(rec, "recordFilmstrip") !== false;
        const label = optString(rec, "label");
        return withAndroidErrors(async () => {
          const shot = await service.takeScreenshot(context.sessionID, "agent", {
            recordFilmstrip,
            ...(label ? { label } : {}),
            signal: context.signal,
          });
          const details = `${shot.width}x${shot.height}`;
          const text = `Screenshot of ${shot.deviceName} (${shot.serial}) ${details}${shot.foreground ? ` · ${shot.foreground}` : ""}`;
          return payload(
            [
              textContent(text),
              fileContent(
                `data:image/png;base64,${shot.base64}`,
                "image/png",
                "android-screen.png",
              ),
            ],
            {
              width: shot.width,
              height: shot.height,
              deviceName: shot.deviceName,
              serial: shot.serial,
              ...(shot.foreground ? { foreground: shot.foreground } : {}),
              bytes: shot.png.length,
              mime: "image/png",
            },
          );
        });
      },
    });

    editor.add({
      name: "snapshot",
      description:
        "Capture a compact Set-of-Marks accessibility tree of the attached device (numbered interactive elements, ~2 KB) with optional accompanying PNG screenshot. Use labels from the snapshot with android_tap.",
      input: objectSchema(
        {
          limit: { type: "number", description: "Maximum number of marks to include" },
          screenshot: {
            type: "boolean",
            description: "Also capture an accompanying PNG screenshot",
          },
        },
        [],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const limit = optNumber(rec, "limit");
        const screenshot = optBool(rec, "screenshot") === true;
        return withAndroidErrors(async () => {
          const result = await service.takeSnapshot(context.sessionID, "agent", {
            ...(limit !== undefined ? { limit } : {}),
            screenshot,
            signal: context.signal,
          });
          const content: ToolContent[] = [textContent(result.text)];
          if (result.base64) {
            content.push(
              fileContent(
                `data:image/png;base64,${result.base64}`,
                "image/png",
                "android-snapshot.png",
              ),
            );
          }
          const markSummaries = result.marks.map((mark) => ({
            label: mark.label,
            role: mark.role,
            text: mark.node.text,
            desc: mark.node.desc,
            bounds: mark.node.bounds,
            center: mark.center,
            ...(mark.node.resourceId ? { resourceId: mark.node.resourceId } : {}),
          }));
          return payload(content, {
            snapshotId: result.snapshotId,
            snapshotNumber: result.snapshotNumber,
            markCount: result.marks.length,
            marks: markSummaries,
            display: {
              width: result.display.width,
              height: result.display.height,
              density: result.display.density,
              rotation: result.display.rotation,
              orientation: result.display.orientation,
            },
            ...(result.foreground ? { foreground: result.foreground } : {}),
            ...(result.degraded ? { degraded: result.degraded } : {}),
            hasScreenshot: Boolean(result.base64),
          });
        });
      },
    });

    editor.add({
      name: "tap",
      description:
        "Tap or long-press on the attached Android device by Set-of-Marks label from the latest snapshot, visible text, pixel x/y coordinates, or normalized nx/ny coordinates. Requires android_control permission.",
      input: objectSchema(
        {
          label: { type: "number", description: "Numbered mark label from the latest snapshot" },
          text: { type: "string", description: "Visible text or content description to tap" },
          x: { type: "number", description: "Pixel x coordinate" },
          y: { type: "number", description: "Pixel y coordinate" },
          nx: { type: "number", description: "Normalized x coordinate (0..1)" },
          ny: { type: "number", description: "Normalized y coordinate (0..1)" },
          durationMs: { type: "number", description: "Press duration in milliseconds" },
          longPress: { type: "boolean", description: "Long-press instead of a normal tap" },
        },
        [],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const label = optNumber(rec, "label");
        const text = optString(rec, "text");
        const x = optNumber(rec, "x");
        const y = optNumber(rec, "y");
        const nx = optNumber(rec, "nx");
        const ny = optNumber(rec, "ny");
        const longPress = optBool(rec, "longPress") === true;
        const rawDuration = optNumber(rec, "durationMs");
        const durationMs = rawDuration !== undefined ? rawDuration : longPress ? 650 : undefined;
        await assertPermission(ctx, context, {
          action: "android_control",
          resources: await deviceResources(service, context.sessionID),
          metadata: {
            tool: "android_tap",
            ...(label !== undefined ? { label } : {}),
            ...(text ? { text } : {}),
            ...(x !== undefined ? { x } : {}),
            ...(y !== undefined ? { y } : {}),
            ...(nx !== undefined ? { nx } : {}),
            ...(ny !== undefined ? { ny } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
        });
        return withAndroidErrors(async () => {
          const result = await service.performAction(
            context.sessionID,
            "agent",
            {
              kind: "tap",
              ...(label !== undefined ? { label } : {}),
              ...(text ? { text } : {}),
              ...(x !== undefined ? { x } : {}),
              ...(y !== undefined ? { y } : {}),
              ...(nx !== undefined ? { nx } : {}),
              ...(ny !== undefined ? { ny } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            },
            context.signal,
          );
          const target = label !== undefined ? `label [${label}]` : text ?? `(${result.x ?? x ?? 0}, ${result.y ?? y ?? 0})`;
          return textPayload(`Tapped ${target}.`, {
            action: "tap",
            ...(label !== undefined ? { label } : {}),
            ...(text ? { text } : {}),
            ...(result.x !== undefined ? { x: result.x } : {}),
            ...(result.y !== undefined ? { y: result.y } : {}),
            ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
            ...(result.trail ? { trail: result.trail } : {}),
          });
        });
      },
    });

    editor.add({
      name: "swipe",
      description:
        "Swipe or perform a multi-step scroll on the attached Android device by direction (up/down/left/right) or explicit coordinates. Requires android_control permission.",
      input: objectSchema(
        {
          direction: {
            type: "string",
            enum: ["up", "down", "left", "right"],
            description: "Swipe/scroll direction",
          },
          x1: { type: "number" },
          y1: { type: "number" },
          x2: { type: "number" },
          y2: { type: "number" },
          nx1: { type: "number" },
          ny1: { type: "number" },
          nx2: { type: "number" },
          ny2: { type: "number" },
          durationMs: { type: "number" },
          steps: { type: "number", description: "Number of scroll steps" },
          distance: { type: "number", description: "Travel distance in pixels" },
        },
        [],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const direction = optString(rec, "direction");
        const x1 = optNumber(rec, "x1");
        const y1 = optNumber(rec, "y1");
        const x2 = optNumber(rec, "x2");
        const y2 = optNumber(rec, "y2");
        const nx1 = optNumber(rec, "nx1");
        const ny1 = optNumber(rec, "ny1");
        const nx2 = optNumber(rec, "nx2");
        const ny2 = optNumber(rec, "ny2");
        const durationMs = optNumber(rec, "durationMs");
        const steps = optNumber(rec, "steps");
        const distance = optNumber(rec, "distance");
        const hasCoords =
          x1 !== undefined ||
          y1 !== undefined ||
          x2 !== undefined ||
          y2 !== undefined ||
          nx1 !== undefined ||
          ny1 !== undefined ||
          nx2 !== undefined ||
          ny2 !== undefined;
        await assertPermission(ctx, context, {
          action: "android_control",
          resources: await deviceResources(service, context.sessionID),
          metadata: {
            tool: "android_swipe",
            ...(direction ? { direction } : {}),
            ...(steps !== undefined ? { steps } : {}),
          },
        });
        return withAndroidErrors(async () => {
          let action: Record<string, unknown>;
          if (hasCoords) {
            action = {
              kind: "swipe",
              ...(x1 !== undefined ? { x1 } : {}),
              ...(y1 !== undefined ? { y1 } : {}),
              ...(x2 !== undefined ? { x2 } : {}),
              ...(y2 !== undefined ? { y2 } : {}),
              ...(nx1 !== undefined ? { nx1 } : {}),
              ...(ny1 !== undefined ? { ny1 } : {}),
              ...(nx2 !== undefined ? { nx2 } : {}),
              ...(ny2 !== undefined ? { ny2 } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            };
          } else if (direction) {
            if (steps !== undefined) {
              action = {
                kind: "scroll",
                direction,
                steps,
                ...(distance !== undefined ? { distance } : {}),
                ...(durationMs !== undefined ? { durationMs } : {}),
              };
            } else {
              action = {
                kind: "swipe",
                direction,
                ...(distance !== undefined ? { distance } : {}),
                ...(durationMs !== undefined ? { durationMs } : {}),
              };
            }
          } else {
            throw new AndroidPanelError(
              "INVALID_ARGUMENT",
              "Provide direction or explicit coordinates",
            );
          }
          const result = await service.performAction(
            context.sessionID,
            "agent",
            action as { kind: string; [key: string]: unknown },
            context.signal,
          );
          return textPayload(
            direction
              ? `Performed ${action.kind === "scroll" ? "scroll" : "swipe"} ${direction}${result.steps ? ` ×${result.steps}` : ""}.`
              : `Swiped from (${result.x1 ?? 0}, ${result.y1 ?? 0}) to (${result.x2 ?? 0}, ${result.y2 ?? 0}).`,
            {
              action: action.kind,
              ...(direction ? { direction } : {}),
              ...(result.x1 !== undefined ? { x1: result.x1, y1: result.y1, x2: result.x2, y2: result.y2 } : {}),
              ...(result.steps !== undefined ? { steps: result.steps } : {}),
              ...(result.trail ? { trail: result.trail } : {}),
            },
          );
        });
      },
    });

    editor.add({
      name: "type",
      description:
        "Type text into the focused input on the attached Android device (ASCII fast-path, Unicode clipboard fallback). Optionally clear the field first or commit with Enter. Requires android_control permission.",
      input: objectSchema(
        {
          text: { type: "string", description: "Text to type" },
          clear: { type: "boolean", description: "Clear the focused field before typing" },
          commit: { type: "boolean", description: "Press Enter after typing" },
        },
        ["text"],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const text = typeof rec.text === "string" ? rec.text : "";
        const clear = optBool(rec, "clear") === true;
        const commit = optBool(rec, "commit") === true;
        await assertPermission(ctx, context, {
          action: "android_control",
          resources: await deviceResources(service, context.sessionID),
          metadata: {
            tool: "android_type",
            length: text.length,
            clear,
            commit,
          },
        });
        return withAndroidErrors(async () => {
          const result = await service.performAction(
            context.sessionID,
            "agent",
            { kind: "type", text, clear, commit },
            context.signal,
          );
          return textPayload(
            `Typed ${text.length} character${text.length === 1 ? "" : "s"}${clear ? " after clearing" : ""}${commit ? " and pressed Enter" : ""}.`,
            {
              action: "type",
              method: result.method ?? null,
              length: text.length,
              clear,
              commit,
            },
          );
        });
      },
    });

    editor.add({
      name: "key",
      description:
        "Press a hardware/navigation key (back, home, recents, power, enter, volume_up, etc.), rotate the display (portrait/landscape/auto/left/right), or toggle dark/light appearance. Requires android_control permission.",
      input: objectSchema(
        {
          key: { type: "string", description: "Key name or numeric keycode" },
          keycode: {
            anyOf: [{ type: "string" }, { type: "number" }],
            description: "Numeric or string keycode",
          },
          count: { type: "number", description: "Repeat count for the key press" },
          rotate: {
            type: "string",
            enum: ["left", "right", "portrait", "landscape", "auto"],
            description: "Rotate direction or orientation",
          },
          orientation: {
            type: "string",
            enum: ["portrait", "landscape", "auto"],
            description: "Orientation alias",
          },
          appearance: {
            type: "string",
            enum: ["dark", "light", "toggle"],
            description: "Dark/light appearance mode",
          },
          mode: {
            type: "string",
            enum: ["dark", "light", "toggle"],
            description: "Appearance mode alias",
          },
          dark: { type: "boolean", description: "Set dark mode true/false" },
        },
        [],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const rotateValue = optString(rec, "rotate") ?? optString(rec, "orientation");
        const appearanceValue = optString(rec, "appearance") ?? optString(rec, "mode");
        const dark = optBool(rec, "dark");
        const keyValue = rec.key !== undefined ? rec.key : rec.keycode;
        const count = optNumber(rec, "count");

        let action: Record<string, unknown>;
        let description: string;
        try {
          if (rotateValue) {
            if (
              rotateValue !== "left" &&
              rotateValue !== "right" &&
              rotateValue !== "portrait" &&
              rotateValue !== "landscape" &&
              rotateValue !== "auto"
            ) {
              throw new AndroidPanelError(
                "INVALID_ARGUMENT",
                "Rotate must be left, right, portrait, landscape, or auto",
              );
            }
            if (rotateValue === "left" || rotateValue === "right") {
              action = { kind: "rotate", direction: rotateValue };
            } else {
              action = { kind: "rotate", orientation: rotateValue };
            }
            description = `Rotate display (${rotateValue})`;
          } else if (appearanceValue !== undefined || dark !== undefined) {
            const mode = appearanceValue ?? (dark ? "dark" : "light");
            if (mode !== "dark" && mode !== "light" && mode !== "toggle") {
              throw new AndroidPanelError(
                "INVALID_ARGUMENT",
                "Appearance mode must be dark, light, or toggle",
              );
            }
            action = { kind: "appearance", mode };
            description = `Set appearance to ${mode}`;
          } else {
            const validKey =
              (typeof keyValue === "string" && keyValue.trim().length > 0) ||
              (typeof keyValue === "number" && Number.isFinite(keyValue));
            if (!validKey) {
              throw new AndroidPanelError(
                "INVALID_ARGUMENT",
                "Provide key, keycode, rotate, or appearance",
              );
            }
            action = {
              kind: "key",
              key: keyValue,
              ...(count !== undefined ? { count } : {}),
            };
            description = `Press key ${String(keyValue)}`;
          }
        } catch (err) {
          if (isAndroidPanelError(err)) {
            throw new ToolError({
              message: `[${err.code}] ${err.message}`,
              metadata: err.toJSON() as Record<string, unknown>,
            });
          }
          throw err;
        }

        await assertPermission(ctx, context, {
          action: "android_control",
          resources: await deviceResources(service, context.sessionID),
          metadata: {
            tool: "android_key",
            kind: action.kind,
            ...(rotateValue ? { rotate: rotateValue } : {}),
            ...(appearanceValue ? { appearance: appearanceValue } : {}),
            ...(dark !== undefined ? { dark } : {}),
            ...(keyValue !== undefined ? { key: String(keyValue) } : {}),
          },
        });

        return withAndroidErrors(async () => {
          const result = await service.performAction(
            context.sessionID,
            "agent",
            action as { kind: string; [key: string]: unknown },
            context.signal,
          );
          return textPayload(`${description}.`, {
            action: action.kind,
            ...(result.rotation !== undefined ? { rotation: result.rotation } : {}),
            ...(result.method !== undefined ? { method: result.method } : {}),
            ...(result.keycode !== undefined ? { keycode: result.keycode } : {}),
            ...(result.count !== undefined ? { count: result.count } : {}),
            ...(result.trail ? { trail: result.trail } : {}),
          });
        });
      },
    });

    editor.add({
      name: "form_factor",
      description:
        "Switch the attached device to a responsive layout form-factor preset (native, compact-phone, standard-phone, large-phone, foldable-cover, foldable-unfolded, tablet) or custom width/height/density. Requires android_control permission.",
      input: objectSchema(
        {
          preset: {
            type: "string",
            enum: [
              "native",
              "compact-phone",
              "standard-phone",
              "large-phone",
              "foldable-cover",
              "foldable-unfolded",
              "tablet",
            ],
            description: "Form factor preset",
          },
          width: { type: "number", description: "Custom width in pixels" },
          height: { type: "number", description: "Custom height in pixels" },
          density: { type: "number", description: "Custom density in dpi" },
        },
        [],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const preset = optString(rec, "preset");
        const width = optNumber(rec, "width");
        const height = optNumber(rec, "height");
        const density = optNumber(rec, "density");
        await assertPermission(ctx, context, {
          action: "android_control",
          resources: await deviceResources(service, context.sessionID),
          metadata: {
            tool: "android_form_factor",
            ...(preset ? { preset } : {}),
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
            ...(density !== undefined ? { density } : {}),
          },
        });
        return withAndroidErrors(async () => {
          const formInput: FormFactorInput = {
            ...(preset ? { preset } : {}),
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
            ...(density !== undefined ? { density } : {}),
          };
          const state = await service.applyFormFactor(
            context.sessionID,
            "agent",
            formInput,
            context.signal,
          );
          const display = state.device?.metadata?.display;
          const size = display ? ` (${display.width}x${display.height} @ ${display.density}dpi)` : "";
          return textPayload(`Form factor set to ${state.activeFormFactor}${size}.`, {
            activeFormFactor: state.activeFormFactor,
            deviceId: state.device?.id ?? null,
            ...(display
              ? {
                  display: {
                    width: display.width,
                    height: display.height,
                    density: display.density,
                    rotation: display.rotation,
                    orientation: display.orientation,
                  },
                }
              : {}),
          });
        });
      },
    });

    editor.add({
      name: "apk",
      description:
        "Build-to-device loop: list workspace APKs (Gradle/Flutter/React Native), install an APK by path or latest: true (optionally launch), uninstall a package, launch a package, or open a deep link URL. Requires android_install for install/uninstall and android_control for launch/open_url.",
      input: objectSchema(
        {
          action: {
            type: "string",
            enum: ["list", "install", "uninstall", "launch", "open_url", "openUrl"],
          },
          directory: { type: "string", description: "Workspace directory override" },
          path: { type: "string", description: "APK path inside the workspace" },
          latest: { type: "boolean", description: "Install the newest workspace APK" },
          launch: { type: "boolean", description: "Launch after installing" },
          packageName: { type: "string", description: "Android package name" },
          url: { type: "string", description: "Deep link / URL to open" },
          allowDowngrade: { type: "boolean", description: "Allow installing an older version" },
          grantPermissions: { type: "boolean", description: "Grant runtime permissions on install" },
        },
        ["action"],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const actionRaw = optString(rec, "action") ?? "list";
        const action = normalizeApkToolAction(actionRaw);
        const directoryInput = optString(rec, "directory");
        // Confined before anything is authorized: APKs only come from the workspace.
        const directory = directoryInput
          ? resolveWorkspaceDirectory(service.workspaceDir, directoryInput)
          : undefined;
        if (action === "install" || action === "uninstall") {
          await assertPermission(ctx, context, {
            action: "android_install",
            resources: await deviceResources(service, context.sessionID),
            metadata: {
              tool: "android_apk",
              action,
              ...(directory ? { directory } : {}),
              ...(optString(rec, "path") ? { path: optString(rec, "path") } : {}),
              ...(optBool(rec, "latest") ? { latest: true } : {}),
              ...(optString(rec, "packageName")
                ? { packageName: optString(rec, "packageName") }
                : {}),
            },
          });
        } else if (action === "launch" || action === "open_url") {
          await assertPermission(ctx, context, {
            action: "android_control",
            resources: await deviceResources(service, context.sessionID),
            metadata: {
              tool: "android_apk",
              action,
              ...(optString(rec, "packageName")
                ? { packageName: optString(rec, "packageName") }
                : {}),
              ...(optString(rec, "url") ? { url: optString(rec, "url") } : {}),
            },
          });
        }
        return withAndroidErrors(async () => {
          const result = await service.apkAction(
            context.sessionID,
            "agent",
            {
              action: actionRaw,
              ...(directory ? { directory } : {}),
              ...(optString(rec, "path") ? { path: optString(rec, "path") } : {}),
              ...(optBool(rec, "latest") !== undefined ? { latest: optBool(rec, "latest") } : {}),
              ...(optBool(rec, "launch") !== undefined ? { launch: optBool(rec, "launch") } : {}),
              ...(optString(rec, "packageName")
                ? { packageName: optString(rec, "packageName") }
                : {}),
              ...(optString(rec, "url") ? { url: optString(rec, "url") } : {}),
              ...(optBool(rec, "allowDowngrade") !== undefined
                ? { allowDowngrade: optBool(rec, "allowDowngrade") }
                : {}),
              ...(optBool(rec, "grantPermissions") !== undefined
                ? { grantPermissions: optBool(rec, "grantPermissions") }
                : {}),
            },
            context.signal,
          );
          if (action === "list") {
            const apks = Array.isArray(result.apks) ? (result.apks as ApkCandidate[]) : [];
            const lines = [`Workspace APKs (${apks.length}):`];
            if (apks.length === 0) lines.push("- (none found)");
            for (const apk of apks) {
              const details = [
                apk.variant,
                apk.framework,
                apk.packageName ?? "",
                apk.versionName ? `v${apk.versionName}` : "",
                apk.label ?? "",
                formatBytes(apk.sizeBytes),
              ]
                .filter(Boolean)
                .join(", ");
              lines.push(`- ${apk.relativePath}${details ? ` (${details})` : ""}`);
            }
            return textPayload(lines.join("\n"), {
              action: "list",
              count: apks.length,
              apks,
            });
          }
          if (action === "install") {
            const packageName =
              typeof result.packageName === "string" ? result.packageName : undefined;
            const launched = result.launched === true;
            const pathValue = typeof result.path === "string" ? result.path : undefined;
            return textPayload(
              `Installed ${packageName ?? pathValue ?? "APK"}${launched ? " and launched" : ""}.`,
              {
                action: "install",
                ...(packageName ? { packageName } : {}),
                ...(pathValue ? { path: pathValue } : {}),
                launched,
                ...(typeof result.versionName === "string"
                  ? { versionName: result.versionName }
                  : {}),
              },
            );
          }
          if (action === "uninstall") {
            const packageName =
              typeof result.packageName === "string" ? result.packageName : "";
            return textPayload(`Uninstalled ${packageName}.`, {
              action: "uninstall",
              packageName,
            });
          }
          if (action === "launch") {
            const packageName =
              typeof result.packageName === "string" ? result.packageName : "";
            const component = typeof result.component === "string" ? result.component : undefined;
            return textPayload(
              `Launched ${packageName}${component ? ` (${component})` : ""}.`,
              {
                action: "launch",
                packageName,
                ...(component ? { component } : {}),
              },
            );
          }
          const url = typeof result.url === "string" ? result.url : "";
          return textPayload(`Opened ${url}.`, { action: "open_url", url });
        });
      },
    });

    editor.add({
      name: "logcat",
      description:
        "Read filtered structured logcat, extract the latest crash (FATAL EXCEPTION stack trace), or clear the log buffer. Clearing requires android_control permission.",
      input: objectSchema(
        {
          action: {
            type: "string",
            enum: ["read", "list", "crash", "clear"],
            description: "Logcat action (default read)",
          },
          packageName: { type: "string", description: "Filter to an app package" },
          level: { type: "string", description: "Minimum level: V, D, I, W, E, F" },
          filter: { type: "string", description: "Case-insensitive text filter" },
          tail: { type: "number", description: "Number of entries to return" },
          buffer: { type: "string", enum: ["main", "crash", "all"] },
        },
        [],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const actionRaw = optString(rec, "action") ?? "read";
        const actionKey = actionRaw.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
        if (actionKey === "clear") {
          await assertPermission(ctx, context, {
            action: "android_control",
            resources: await deviceResources(service, context.sessionID),
            metadata: { tool: "android_logcat", action: "clear" },
          });
        }
        return withAndroidErrors(async () => {
          const result = await service.logcatAction(
            context.sessionID,
            "agent",
            {
              action: actionRaw,
              ...(optString(rec, "packageName")
                ? { packageName: optString(rec, "packageName") }
                : {}),
              ...(optString(rec, "level") ? { level: optString(rec, "level") } : {}),
              ...(optString(rec, "filter") ? { filter: optString(rec, "filter") } : {}),
              ...(optNumber(rec, "tail") !== undefined ? { tail: optNumber(rec, "tail") } : {}),
              ...(optString(rec, "buffer") ? { buffer: optString(rec, "buffer") } : {}),
            },
            context.signal,
          );
          if (actionKey === "crash") {
            const crash =
              result.crash && typeof result.crash === "object"
                ? (result.crash as CrashReport)
                : null;
            if (!crash) {
              return textPayload("No crash found in the logcat buffer.", {
                action: "crash",
                crash: null,
              });
            }
            return textPayload(formatCrash(crash), {
              action: "crash",
              crash,
            });
          }
          if (actionKey === "clear") {
            return textPayload("Logcat cleared.", { action: "clear", ok: true });
          }
          const entries = Array.isArray(result.entries) ? result.entries : [];
          const text = typeof result.text === "string" ? result.text : "";
          return textPayload(text || "(no logcat output)", {
            action: "read",
            count: entries.length,
            entries,
          });
        });
      },
    });

    editor.add({
      name: "filmstrip",
      description:
        "List or inspect before-and-after action filmstrip frames (inspecting an entry returns the image as PNG/JPEG content) or clear the session filmstrip.",
      input: objectSchema(
        {
          action: {
            type: "string",
            enum: ["list", "get", "clear", "capture"],
            description: "Filmstrip action (default list)",
          },
          entryId: { type: "string", description: "Filmstrip entry ID to inspect" },
          includeData: {
            type: "boolean",
            description: "With list: also attach the images of the latest entries (up to 6)",
          },
          label: { type: "string", description: "Label when capturing a frame" },
        },
        [],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const actionRaw = optString(rec, "action") ?? "list";
        const actionKey = actionRaw.trim().toLowerCase();
        const action = (
          actionKey === "get" || actionKey === "clear" || actionKey === "capture"
            ? actionKey
            : "list"
        ) as NonNullable<FilmstripActionOptions["action"]>;
        // Capturing only reads the screen (like android_screenshot); clearing
        // discards history and works without an attached device.
        if (action === "clear") {
          await assertPermission(ctx, context, {
            action: "android_control",
            resources: [`filmstrip:${context.sessionID}`],
            save: ["filmstrip:*"],
            metadata: { tool: "android_filmstrip", action },
          });
        }
        return withAndroidErrors(async () => {
          const result = await service.filmstripAction(context.sessionID, {
            action,
            ...(optString(rec, "entryId") ? { entryId: optString(rec, "entryId") } : {}),
            ...(optBool(rec, "includeData") !== undefined
              ? { includeData: optBool(rec, "includeData") }
              : {}),
            ...(optString(rec, "label") ? { label: optString(rec, "label") } : {}),
            actor: "agent",
          });

          if (action === "get" || action === "capture") {
            const entry = result.entry as FilmstripEntry | undefined;
            if (!entry) {
              throw new AndroidPanelError("INVALID_ARGUMENT", "Filmstrip entry not found");
            }
            const ext = entry.mime === "image/png" ? "png" : "jpg";
            return payload(
              [
                textContent(
                  `Filmstrip entry ${entry.id}: ${entry.label} (${entry.action}, ${entry.actor}, ${entry.width}x${entry.height}${entry.foreground ? `, ${entry.foreground}` : ""}${entry.crashSummary ? `, crash: ${entry.crashSummary}` : ""})`,
                ),
                fileContent(
                  `data:${entry.mime};base64,${entry.dataBase64}`,
                  entry.mime,
                  `android-filmstrip-${entry.id}.${ext}`,
                ),
              ],
              {
                action,
                entry: {
                  id: entry.id,
                  action: entry.action,
                  label: entry.label,
                  actor: entry.actor,
                  capturedAt: entry.capturedAt,
                  mime: entry.mime,
                  width: entry.width,
                  height: entry.height,
                  ...(entry.foreground ? { foreground: entry.foreground } : {}),
                  ...(entry.crashSummary ? { crashSummary: entry.crashSummary } : {}),
                },
                count: result.count,
              },
            );
          }

          if (action === "clear") {
            return textPayload("Filmstrip cleared.", { action: "clear", count: 0 });
          }

          const rawEntries = Array.isArray(result.entries) ? result.entries : [];
          // Image data never goes into metadata (it is persisted with the message);
          // requested images are attached as file content instead.
          const entries = rawEntries.map((raw) => {
            const { dataBase64: _data, ...rest } = asRecord(raw);
            return rest;
          });
          const images: FileContent[] = [];
          for (const raw of rawEntries.slice(-FILMSTRIP_LIST_MAX_IMAGES)) {
            const entry = asRecord(raw);
            if (typeof entry.dataBase64 !== "string" || entry.dataBase64.length === 0) continue;
            const mime = entry.mime === "image/jpeg" ? "image/jpeg" : "image/png";
            const id = typeof entry.id === "string" ? entry.id : String(images.length);
            images.push(
              fileContent(
                `data:${mime};base64,${entry.dataBase64}`,
                mime,
                `android-filmstrip-${id}.${mime === "image/png" ? "png" : "jpg"}`,
              ),
            );
          }
          const count = typeof result.count === "number" ? result.count : entries.length;
          const lines = [`Filmstrip (${count} entries):`];
          if (entries.length === 0) lines.push("- (empty)");
          for (const raw of entries) {
            const entry = asRecord(raw);
            const id = typeof entry.id === "string" ? entry.id : "";
            const label = typeof entry.label === "string" ? entry.label : "";
            const actionName = typeof entry.action === "string" ? entry.action : "";
            const actor = typeof entry.actor === "string" ? entry.actor : "";
            const when = formatTimestamp(entry.capturedAt);
            const dims =
              typeof entry.width === "number" && typeof entry.height === "number"
                ? `${entry.width}x${entry.height}`
                : "";
            lines.push(
              `- ${id} ${actionName} "${label}" (${actor}${when ? `, ${when}` : ""}${dims ? `, ${dims}` : ""})`,
            );
          }
          if (images.length > 0 && images.length < rawEntries.length) {
            lines.push(`(images attached for the latest ${images.length} entries)`);
          }
          return payload([textContent(lines.join("\n")), ...images], {
            action: "list",
            count,
            entries,
          });
        });
      },
    });

    editor.add({
      name: "avd",
      description:
        "Manage Android Virtual Devices: list, start, stop, restart, wipe, delete, or manage snapshots (snapshot_list, snapshot_save, snapshot_load, snapshot_delete). Mutating actions require android_lifecycle permission; wipe, delete and snapshot_delete require confirm: true. Stop/restart/wipe/delete fail with DEVICE_IN_USE while another session is attached to the emulator. Pass avdId (from android_devices) when AVDs with the same name exist on the server and a Desktop.",
      input: objectSchema(
        {
          action: {
            type: "string",
            enum: [
              "list",
              "start",
              "stop",
              "restart",
              "wipe",
              "delete",
              "snapshot_list",
              "snapshot_save",
              "snapshot_load",
              "snapshot_delete",
            ],
          },
          name: { type: "string", description: "AVD name" },
          avdName: { type: "string", description: "AVD name alias" },
          avdId: {
            type: "string",
            description: "Exact AVD id from android_devices (picks the host when names collide)",
          },
          snapshot: { type: "string", description: "Snapshot name" },
          confirm: {
            type: "boolean",
            description: "Required (true) for wipe, delete and snapshot_delete",
          },
          headless: { type: "boolean", description: "Start the emulator without a window" },
        },
        ["action"],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const actionRaw = optString(rec, "action") ?? "";
        const action = normalizeAvdToolAction(actionRaw);
        const avdId = optString(rec, "avdId");
        const name =
          optString(rec, "name") ??
          optString(rec, "avdName") ??
          (avdId ? parseDeviceId(avdId)?.avdName : undefined);
        const snapshot = optString(rec, "snapshot");
        const mutating =
          action === "start" ||
          action === "stop" ||
          action === "restart" ||
          action === "wipe" ||
          action === "delete" ||
          action === "snapshot_save" ||
          action === "snapshot_load" ||
          action === "snapshot_delete";
        if (mutating) {
          await assertPermission(ctx, context, {
            action: "android_lifecycle",
            resources: [name ?? "avd"],
            metadata: {
              tool: "android_avd",
              action,
              ...(name ? { name } : {}),
              ...(avdId ? { avdId } : {}),
              ...(snapshot ? { snapshot } : {}),
            },
          });
        }
        return withAndroidErrors(async () => {
          const result = await service.avdAction(
            context.sessionID,
            "agent",
            {
              action: actionRaw,
              ...(name ? { name } : {}),
              ...(optString(rec, "avdName") ? { avdName: optString(rec, "avdName") } : {}),
              ...(avdId ? { avdId } : {}),
              ...(snapshot ? { snapshot } : {}),
              ...(optBool(rec, "confirm") !== undefined
                ? { confirm: optBool(rec, "confirm") }
                : {}),
              ...(optBool(rec, "headless") !== undefined
                ? { headless: optBool(rec, "headless") }
                : {}),
            },
            context.signal,
          );
          if (action === "list") {
            const avds = Array.isArray(result.avds) ? (result.avds as AvdRecord[]) : [];
            const lines = [`AVDs (${avds.length}):`];
            if (avds.length === 0) lines.push("- (none)");
            for (const avd of avds) {
              const details = [
                avd.state,
                avd.source,
                avd.apiLevel !== undefined ? `API ${avd.apiLevel}` : "",
                avd.abi ?? "",
                avd.deviceProfile ?? "",
                avd.protected ? "protected" : "",
              ]
                .filter(Boolean)
                .join(", ");
              lines.push(
                `- ${avd.name} [${details}]${avd.serial ? ` serial=${avd.serial}` : ""}`,
              );
            }
            return textPayload(lines.join("\n"), { action: "list", avds });
          }
          if (action === "snapshot_list") {
            const snapshots = Array.isArray(result.snapshots)
              ? result.snapshots.filter((item): item is string => typeof item === "string")
              : [];
            const lines = [`Snapshots for ${name ?? "AVD"} (${snapshots.length}):`];
            if (snapshots.length === 0) lines.push("- (none)");
            for (const snap of snapshots) lines.push(`- ${snap}`);
            return textPayload(lines.join("\n"), {
              action: "snapshot_list",
              avdName: name ?? null,
              snapshots,
            });
          }
          const serial = typeof result.serial === "string" ? result.serial : undefined;
          const snap = typeof result.snapshot === "string" ? result.snapshot : snapshot;
          return textPayload(
            `AVD ${name ?? "operation"}: ${action} completed${serial ? ` (${serial})` : ""}${snap ? ` snapshot=${snap}` : ""}.`,
            {
              action,
              ...(name ? { avdName: name } : {}),
              ...(serial ? { serial } : {}),
              ...(snap ? { snapshot: snap } : {}),
              ok: true,
            },
          );
        });
      },
    });

    editor.add({
      name: "wireless",
      description:
        "Manage Wireless ADB: discover mDNS services, pair with a 6-digit code, connect to host:port, disconnect, or list devices. Pair/connect/disconnect require android_lifecycle permission.",
      input: objectSchema(
        {
          action: {
            type: "string",
            enum: ["discover", "pair", "connect", "disconnect", "list"],
          },
          address: { type: "string", description: "host:port wireless ADB address" },
          code: { type: "string", description: "6-digit pairing code" },
        },
        ["action"],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const actionRaw = optString(rec, "action") ?? "";
        const action = normalizeWirelessToolAction(actionRaw);
        const address = optString(rec, "address");
        const code = optString(rec, "code");
        if (action === "pair" || action === "connect" || action === "disconnect") {
          await assertPermission(ctx, context, {
            action: "android_lifecycle",
            resources: [address ?? "wireless"],
            metadata: {
              tool: "android_wireless",
              action,
              ...(address ? { address } : {}),
            },
          });
        }
        return withAndroidErrors(async () => {
          const result = await service.wirelessAction(
            context.sessionID,
            "agent",
            {
              action: actionRaw,
              ...(address ? { address } : {}),
              ...(code ? { code } : {}),
            },
            context.signal,
          );
          if (action === "discover") {
            const services = Array.isArray(result.services) ? result.services : [];
            const lines = [`Wireless ADB services (${services.length}):`];
            if (services.length === 0) lines.push("- (none discovered)");
            for (const raw of services) {
              const service = asRecord(raw);
              const name =
                typeof service.name === "string"
                  ? service.name
                  : typeof service.serviceName === "string"
                    ? service.serviceName
                    : "";
              const type = typeof service.type === "string" ? service.type : "";
              const addr = typeof service.address === "string" ? service.address : "";
              lines.push(`- ${name || "(service)"}${type ? ` [${type}]` : ""}${addr ? ` ${addr}` : ""}`);
            }
            return textPayload(lines.join("\n"), {
              action: "discover",
              services,
            });
          }
          if (action === "list") {
            // Server results are DeviceRecords; Desktop bridges return their own
            // device shape (sometimes nested under `result`), so read defensively.
            const nested = asRecord(result.result);
            const devices = (
              Array.isArray(result.devices)
                ? result.devices
                : Array.isArray(nested.devices)
                  ? nested.devices
                  : Array.isArray(result.result)
                    ? result.result
                    : []
            ).filter((raw): raw is DeviceRecord => !!raw && typeof raw === "object" && !Array.isArray(raw));
            const lines = [`Wireless/connected devices (${devices.length}):`];
            if (devices.length === 0) lines.push("- (none)");
            for (const raw of devices) {
              const device = asRecord(raw);
              const str = (key: string): string =>
                typeof device[key] === "string" ? (device[key] as string) : "";
              const serial = str("serial") || str("id");
              const name = str("name") || str("model") || serial || "(device)";
              const flags = [
                str("source") || (str("id").startsWith("desktop:") ? "desktop" : ""),
                str("connection") || str("transport"),
                str("state"),
              ]
                .filter(Boolean)
                .join(", ");
              lines.push(`- ${name}${serial && serial !== name ? ` (${serial})` : ""}${flags ? ` [${flags}]` : ""}`);
            }
            return textPayload(lines.join("\n"), {
              action: "list",
              devices,
              ...(Array.isArray(result.avds) ? { avds: result.avds } : {}),
            });
          }
          const message =
            typeof result.message === "string" && result.message
              ? result.message
              : `${action} completed.`;
          return textPayload(message, {
            action,
            ...(typeof result.serial === "string" ? { serial: result.serial } : {}),
            ...(address ? { address } : {}),
            ok: true,
          });
        });
      },
    });

    editor.add({
      name: "shell",
      description:
        "Run an allowlisted read-only diagnostic shell command (getprop, dumpsys, wm, pm, cmd, settings, pidof, uname, date, logcat, df, ps) on the attached Android device. Requires android_shell permission.",
      input: objectSchema(
        {
          command: { type: "string", description: "Allowlisted shell command" },
          args: {
            type: "array",
            items: { type: "string" },
            description: "Command arguments",
          },
        },
        ["command"],
      ),
      options,
      execute: async (input, context) => {
        const rec = asRecord(input);
        const command = optString(rec, "command") ?? "";
        const args = optStringArray(rec, "args") ?? [];
        if (!command) {
          throw new ToolError({
            message: "[INVALID_ARGUMENT] Shell command is required",
            metadata: { code: "INVALID_ARGUMENT" },
          });
        }
        if (Array.isArray(rec.args) && args.length !== rec.args.length) {
          throw new ToolError({
            message: "[INVALID_ARGUMENT] Shell arguments must be strings",
            metadata: { code: "INVALID_ARGUMENT" },
          });
        }
        const [deviceId] = await deviceResources(service, context.sessionID);
        // The exact command line is what gets approved, and never saved as a
        // durable rule: approving `getprop` must not approve `getprop <x>` later.
        await assertPermission(ctx, context, {
          action: "android_shell",
          resources: [[command, ...args].join(" ")],
          save: [],
          metadata: {
            tool: "android_shell",
            command,
            args,
            ...(deviceId ? { deviceId } : {}),
          },
        });
        return withAndroidErrors(async () => {
          const result = await service.shellAction(
            context.sessionID,
            "agent",
            { command, args },
            context.signal,
          );
          return textPayload(result.output || "(no output)", {
            command: result.command,
            args: result.args,
            output: result.output,
          });
        });
      },
    });
  });
}
