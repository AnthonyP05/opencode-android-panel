import type { DeviceDisplay, Rotation } from "../../types";
import { sleep } from "../../util/async";
import { extractPng } from "../../util/binary";
import { AndroidPanelError } from "../../util/errors";
import type { AdbClient } from "./client";
import { quotePosixArg } from "./client";

export const NAMED_KEYCODES: Readonly<Record<string, number>> = Object.freeze({
  back: 4,
  home: 3,
  recents: 187,
  power: 26,
  wakeup: 224,
  sleep: 223,
  volume_up: 24,
  volume_down: 25,
  mute: 164,
  enter: 66,
  tab: 61,
  backspace: 67,
  delete: 112,
  escape: 111,
  dpad_up: 19,
  dpad_down: 20,
  dpad_left: 21,
  dpad_right: 22,
  dpad_center: 23,
  menu: 82,
  search: 84,
  space: 62,
  page_up: 92,
  page_down: 93,
  move_home: 122,
  move_end: 123,
  camera: 27,
  media_play_pause: 85,
  media_next: 87,
  media_previous: 88,
  media_stop: 86,
  copy: 278,
  cut: 277,
  paste: 279,
});

/** Base commands allowed through `runAllowlistedShell` (read-only / diagnostic). */
const ALLOWLISTED_SHELL_COMMAND_LIST: readonly string[] = Object.freeze([
  "getprop",
  "dumpsys",
  "wm",
  "pm",
  "cmd",
  "settings",
  "pidof",
  "uname",
  "date",
  "logcat",
  "df",
  "ps",
]);
const ALLOWLISTED_SHELL_COMMAND_SET = new Set(ALLOWLISTED_SHELL_COMMAND_LIST);
export const ALLOWLISTED_SHELL_COMMANDS: ReadonlyArray<string> & {
  has(command: string): boolean;
  readonly size: number;
} = (() => {
  const hybrid = [...ALLOWLISTED_SHELL_COMMAND_LIST] as string[] & {
    has(command: string): boolean;
    readonly size: number;
  };
  Object.defineProperty(hybrid, "has", {
    value: (command: string) => ALLOWLISTED_SHELL_COMMAND_SET.has(command),
    enumerable: false,
  });
  Object.defineProperty(hybrid, "size", {
    get: () => ALLOWLISTED_SHELL_COMMAND_SET.size,
    enumerable: false,
  });
  return Object.freeze(hybrid);
})();

const BLOCKED_VERBS = new Set([
  "rm",
  "rmdir",
  "reboot",
  "su",
  "sudo",
  "kill",
  "killall",
  "pkill",
  "chmod",
  "chown",
  "mv",
  "cp",
  "dd",
  "mkfs",
  "format",
  "wipe",
  "sideload",
  "remount",
  "root",
  "unroot",
  "force-stop",
  "force_stop",
  "delete",
  "uninstall",
  "clear",
  "disable",
  "disable-user",
  "enable",
  "install",
  "install-existing",
  "uninstall-system-updates",
  "delete-package",
  "move-package",
  "set-installer",
  "remove-user",
  "create-user",
  "reset",
  "put",
]);

const BLOCKED_PM_SUBCOMMANDS = new Set([
  "uninstall",
  "clear",
  "disable",
  "disable-user",
  "enable",
  "install",
  "install-existing",
  "uninstall-system-updates",
  "delete-package",
  "move-package",
  "set-installer",
  "grant",
  "revoke",
  "reset-permission-flags",
  "set-permission-flags",
  "create-user",
  "remove-user",
  "set-user-restriction",
  "compile",
  "bg-dexopt-job",
  "trim-caches",
  "hide",
  "unhide",
  "suspend",
  "unsuspend",
  "stop-app",
]);

const BLOCKED_SETTINGS_SUBCOMMANDS = new Set(["delete", "put", "reset"]);
const ALLOWED_SETTINGS_SUBCOMMANDS = new Set(["get", "list"]);

const BLOCKED_CMD_PACKAGE_SUBCOMMANDS = new Set([
  "uninstall",
  "clear",
  "disable",
  "disable-user",
  "enable",
  "install",
  "install-existing",
  "uninstall-system-updates",
  "delete-package",
  "move-package",
  "set-installer",
  "grant",
  "revoke",
  "suspend",
  "unsuspend",
  "stop-app",
  "reset-permission-flags",
  "set-permission-flags",
  "compile",
]);

const SAFE_SHELL_ARG_RE = /^[A-Za-z0-9._:/@=+,% -]*$/;

const PACKAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const COMPONENT_CLASS_REL_RE = /^\.[A-Za-z][A-Za-z0-9_$]*(\.[A-Za-z][A-Za-z0-9_$]*)*$/;
const COMPONENT_CLASS_FULL_RE = /^[A-Za-z][A-Za-z0-9_$]*(\.[A-Za-z][A-Za-z0-9_$]*)+$/;
const COMPONENT_CLASS_SIMPLE_RE = /^[A-Za-z][A-Za-z0-9_$]*$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function assertAllowlistedShell(command: string, args: string[]): { command: string; args: string[] } {
  if (typeof command !== "string") {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Shell command must be a string");
  }
  const cmd = command.trim().toLowerCase();
  if (!ALLOWLISTED_SHELL_COMMANDS.has(cmd)) {
    throw new AndroidPanelError("INVALID_ARGUMENT", `Shell command is not allowlisted: ${command}`);
  }
  if (!Array.isArray(args)) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Shell arguments must be an array");
  }
  const safeArgs: string[] = [];
  for (const arg of args) {
    if (typeof arg !== "string") {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Shell arguments must be strings");
    }
    if (!SAFE_SHELL_ARG_RE.test(arg)) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Shell argument contains disallowed characters");
    }
    safeArgs.push(arg);
  }

  const lowerArgs = safeArgs.map((a) => a.trim().toLowerCase()).filter((a) => a.length > 0);
  for (const token of lowerArgs) {
    if (BLOCKED_VERBS.has(token)) {
      throw new AndroidPanelError("INVALID_ARGUMENT", `Shell subcommand is blocked: ${token}`);
    }
  }

  if (cmd === "pm") {
    const sub = lowerArgs[0];
    if (!sub || BLOCKED_PM_SUBCOMMANDS.has(sub)) {
      throw new AndroidPanelError("INVALID_ARGUMENT", `Blocked pm subcommand: ${sub ?? "(missing)"}`);
    }
  } else if (cmd === "settings") {
    const sub = lowerArgs[0];
    if (!sub || BLOCKED_SETTINGS_SUBCOMMANDS.has(sub) || !ALLOWED_SETTINGS_SUBCOMMANDS.has(sub)) {
      throw new AndroidPanelError("INVALID_ARGUMENT", `Blocked settings subcommand: ${sub ?? "(missing)"}`);
    }
  } else if (cmd === "cmd") {
    if (lowerArgs[0] === "package") {
      const sub = lowerArgs[1];
      if (!sub || BLOCKED_CMD_PACKAGE_SUBCOMMANDS.has(sub)) {
        throw new AndroidPanelError(
          "INVALID_ARGUMENT",
          `Blocked cmd package subcommand: ${sub ?? "(missing)"}`,
        );
      }
    }
    if (lowerArgs[0] === "activity") {
      const sub = lowerArgs[1] ?? "";
      if (/stop|clear|force|kill|restart/.test(sub)) {
        throw new AndroidPanelError("INVALID_ARGUMENT", `Blocked cmd activity subcommand: ${sub}`);
      }
    }
  }

  return { command: cmd, args: safeArgs };
}

export function validatePackageName(pkg: string): string {
  if (typeof pkg !== "string" || pkg.length === 0 || pkg.length > 255 || !PACKAGE_NAME_RE.test(pkg)) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Invalid Android package name");
  }
  return pkg;
}

export function validateComponentName(component: string): string {
  if (typeof component !== "string" || component.length === 0 || component.length > 512) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Invalid Android component name");
  }
  const slash = component.indexOf("/");
  if (slash <= 0 || slash !== component.lastIndexOf("/") || slash === component.length - 1) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Component name must be package/activity");
  }
  const pkg = component.slice(0, slash);
  const cls = component.slice(slash + 1);
  validatePackageName(pkg);
  if (
    !COMPONENT_CLASS_REL_RE.test(cls) &&
    !COMPONENT_CLASS_FULL_RE.test(cls) &&
    !COMPONENT_CLASS_SIMPLE_RE.test(cls)
  ) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Invalid Android component activity class");
  }
  return component;
}

export function validateUrl(url: string): string {
  if (typeof url !== "string" || url.length === 0 || url.length > 4096) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "URL must be a non-empty string");
  }
  if (/[\u0000-\u001f\u007f\s]/.test(url)) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "URL must not contain whitespace or control characters");
  }
  if (!URL_SCHEME_RE.test(url)) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "URL must include a valid scheme (e.g. https:)");
  }
  return url;
}

export type ScrollDirection = "up" | "down" | "left" | "right";

export function planScrollSwipe(
  display: DeviceDisplay,
  direction: ScrollDirection,
  distance?: number,
): { x1: number; y1: number; x2: number; y2: number } {
  const width = Math.floor(display.width);
  const height = Math.floor(display.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Display dimensions must be positive");
  }
  if (direction !== "up" && direction !== "down" && direction !== "left" && direction !== "right") {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Invalid scroll direction");
  }
  const vertical = direction === "up" || direction === "down";
  const axis = vertical ? height : width;
  const maxDistance = Math.max(1, Math.floor(axis * 0.8));
  let dist: number;
  if (distance !== undefined) {
    if (typeof distance !== "number" || !Number.isFinite(distance) || distance <= 0) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Scroll distance must be a positive number");
    }
    dist = Math.round(distance);
  } else {
    dist = Math.round(axis * 0.6);
  }
  dist = Math.max(1, Math.min(maxDistance, dist));
  const half = Math.max(1, Math.round(dist / 2));
  const cx = Math.round(width / 2);
  const cy = Math.round(height / 2);

  let x1 = cx;
  let y1 = cy;
  let x2 = cx;
  let y2 = cy;
  switch (direction) {
    case "down":
      // Finger swipes up to scroll content down.
      y1 = cy + half;
      y2 = cy - half;
      break;
    case "up":
      y1 = cy - half;
      y2 = cy + half;
      break;
    case "right":
      // Finger swipes left to scroll content right.
      x1 = cx + half;
      x2 = cx - half;
      break;
    case "left":
      x1 = cx - half;
      x2 = cx + half;
      break;
  }

  const clamp = (value: number, max: number) => Math.max(0, Math.min(max, value));
  return {
    x1: clamp(x1, width - 1),
    y1: clamp(y1, height - 1),
    x2: clamp(x2, width - 1),
    y2: clamp(y2, height - 1),
  };
}

function validateCoordinate(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new AndroidPanelError("INVALID_ARGUMENT", `${label} coordinate must be a non-negative number`);
  }
  return Math.round(value);
}

function validateDuration(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Duration must be a positive number");
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

export async function tap(
  adb: AdbClient,
  serial: string,
  x: number,
  y: number,
  opts: { durationMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const ix = validateCoordinate(x, "x");
  const iy = validateCoordinate(y, "y");
  const durationMs = opts.durationMs;
  if (durationMs !== undefined && (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0)) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Tap duration must be a non-negative number");
  }
  if (durationMs !== undefined && durationMs >= 400) {
    const clamped = validateDuration(durationMs, 400, 400, 10_000);
    const result = await adb.shell(
      serial,
      ["input", "swipe", String(ix), String(iy), String(ix), String(iy), String(clamped)],
      { timeoutMs: 15_000, signal: opts.signal },
    );
    adb.assertSuccess(result, "Long press");
    return;
  }
  const result = await adb.shell(serial, ["input", "tap", String(ix), String(iy)], {
    timeoutMs: 10_000,
    signal: opts.signal,
  });
  adb.assertSuccess(result, "Tap");
}

export async function swipe(
  adb: AdbClient,
  serial: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  opts: { durationMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const ix1 = validateCoordinate(x1, "x1");
  const iy1 = validateCoordinate(y1, "y1");
  const ix2 = validateCoordinate(x2, "x2");
  const iy2 = validateCoordinate(y2, "y2");
  const durationMs = validateDuration(opts.durationMs, 300, 1, 10_000);
  const result = await adb.shell(
    serial,
    ["input", "swipe", String(ix1), String(iy1), String(ix2), String(iy2), String(durationMs)],
    { timeoutMs: 15_000, signal: opts.signal },
  );
  adb.assertSuccess(result, "Swipe");
}

export async function scroll(
  adb: AdbClient,
  serial: string,
  display: DeviceDisplay,
  direction: ScrollDirection,
  opts: { steps?: number; distance?: number; durationMs?: number; signal?: AbortSignal } = {},
): Promise<{ x1: number; y1: number; x2: number; y2: number; steps: number }> {
  const requestedSteps = opts.steps === undefined ? 1 : opts.steps;
  if (typeof requestedSteps !== "number" || !Number.isFinite(requestedSteps) || requestedSteps < 1) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Scroll steps must be a positive integer");
  }
  const steps = Math.max(1, Math.min(50, Math.round(requestedSteps)));
  const durationMs = validateDuration(opts.durationMs, 300, 1, 10_000);
  const plan = planScrollSwipe(display, direction, opts.distance);
  for (let i = 0; i < steps; i += 1) {
    if (opts.signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
    }
    await swipe(adb, serial, plan.x1, plan.y1, plan.x2, plan.y2, {
      durationMs,
      signal: opts.signal,
    });
  }
  return { ...plan, steps };
}

async function clearInputText(adb: AdbClient, serial: string, signal?: AbortSignal): Promise<void> {
  // Select all (CTRL+A) then delete; fall back to move-end + repeated delete.
  const combo = await adb.shell(serial, ["input", "keycombination", "113", "29"], {
    timeoutMs: 10_000,
    signal,
  });
  if (combo.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  if (combo.ok) {
    const del = await adb.shell(serial, ["input", "keyevent", "67"], {
      timeoutMs: 10_000,
      signal,
    });
    if (del.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
    }
    if (del.ok) return;
  }
  await adb.shell(serial, ["input", "keyevent", "123"], { timeoutMs: 10_000, signal });
  const deletes = Array.from({ length: 64 }, () => "67");
  await adb.shell(serial, ["input", "keyevent", ...deletes], { timeoutMs: 15_000, signal });
}

function chunkString(text: string, chunkSize: number): string[] {
  if (text.length <= chunkSize) return [text];
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks;
}

async function typeAsciiText(
  adb: AdbClient,
  serial: string,
  text: string,
  signal?: AbortSignal,
): Promise<void> {
  let segment = "";
  const flush = async () => {
    if (!segment) return;
    for (const chunk of chunkString(segment, 500)) {
      const encoded = chunk.replace(/ /g, "%s");
      const result = await adb.shellRaw(serial, `input text ${quotePosixArg(encoded)}`, {
        timeoutMs: 15_000,
        signal,
      });
      adb.assertSuccess(result, "Type text");
    }
    segment = "";
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      await flush();
      const result = await adb.shell(serial, ["input", "keyevent", "66"], {
        timeoutMs: 10_000,
        signal,
      });
      adb.assertSuccess(result, "Type newline");
    } else if (ch === "\n") {
      await flush();
      const result = await adb.shell(serial, ["input", "keyevent", "66"], {
        timeoutMs: 10_000,
        signal,
      });
      adb.assertSuccess(result, "Type newline");
    } else if (ch === "\t") {
      await flush();
      const result = await adb.shell(serial, ["input", "keyevent", "61"], {
        timeoutMs: 10_000,
        signal,
      });
      adb.assertSuccess(result, "Type tab");
    } else {
      segment += ch;
    }
  }
  await flush();
}

async function tryClipboardText(
  adb: AdbClient,
  serial: string,
  text: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const setResult = await adb.shellRaw(serial, `cmd clipboard set-text ${quotePosixArg(text)}`, {
    timeoutMs: 10_000,
    signal,
  });
  if (setResult.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  const setOut = `${setResult.stdout}\n${setResult.stderr}`;
  if (!setResult.ok || /\b(error|unknown|unsupported|usage|exception)\b/i.test(setOut)) {
    return false;
  }
  const pasteResult = await adb.shell(serial, ["input", "keyevent", "279"], {
    timeoutMs: 10_000,
    signal,
  });
  if (pasteResult.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  return pasteResult.ok;
}

async function tryAdbImeText(
  adb: AdbClient,
  serial: string,
  text: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const pathResult = await adb.shell(serial, ["pm", "path", "com.android.adbkeyboard"], {
    timeoutMs: 5_000,
    signal,
  });
  if (pathResult.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  if (!pathResult.ok || !/package:/i.test(pathResult.stdout)) return false;

  await adb.shell(serial, ["ime", "enable", "com.android.adbkeyboard/.AdbIME"], {
    timeoutMs: 5_000,
    signal,
  });
  const setIme = await adb.shell(serial, ["ime", "set", "com.android.adbkeyboard/.AdbIME"], {
    timeoutMs: 5_000,
    signal,
  });
  if (setIme.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  if (!setIme.ok) return false;

  const b64 = Buffer.from(text, "utf8").toString("base64");
  const broadcast = await adb.shellRaw(
    serial,
    `am broadcast -a ADB_INPUT_B64 --es msg ${quotePosixArg(b64)}`,
    { timeoutMs: 10_000, signal },
  );
  if (broadcast.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  const out = `${broadcast.stdout}\n${broadcast.stderr}`;
  if (!broadcast.ok || /\b(error|exception|failed)\b/i.test(out)) return false;
  return true;
}

export async function typeText(
  adb: AdbClient,
  serial: string,
  text: string,
  opts: { clear?: boolean; commit?: boolean; signal?: AbortSignal } = {},
): Promise<{ method: "input-text" | "clipboard" | "adb-ime" }> {
  if (typeof text !== "string") {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Text to type must be a string");
  }
  if (text.includes("\0")) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Text to type must not contain NUL bytes");
  }
  if (opts.signal?.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  if (opts.clear) {
    await clearInputText(adb, serial, opts.signal);
  }

  let method: "input-text" | "clipboard" | "adb-ime";
  const pureAscii = /^[\x20-\x7E\n\t\r]*$/.test(text) && !text.includes("%s");
  if (pureAscii) {
    await typeAsciiText(adb, serial, text, opts.signal);
    method = "input-text";
  } else {
    if (await tryClipboardText(adb, serial, text, opts.signal)) {
      method = "clipboard";
    } else if (await tryAdbImeText(adb, serial, text, opts.signal)) {
      method = "adb-ime";
    } else {
      throw new AndroidPanelError(
        "TEXT_INPUT_UNSUPPORTED",
        "Device cannot type non-ASCII text; install ADBKeyboard or use ASCII-only input",
      );
    }
  }

  if (opts.commit) {
    await pressKey(adb, serial, 66, { signal: opts.signal });
  }
  return { method };
}

const KEY_ALIASES: Readonly<Record<string, string>> = {
  del: "backspace",
  return: "enter",
  center: "dpad_center",
  up: "dpad_up",
  down: "dpad_down",
  left: "dpad_left",
  right: "dpad_right",
};

function resolveKeycode(keyOrCode: string | number): number {
  if (typeof keyOrCode === "number") {
    if (!Number.isInteger(keyOrCode) || keyOrCode < 0 || keyOrCode > 1000) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Keycode must be an integer between 0 and 1000");
    }
    return keyOrCode;
  }
  if (typeof keyOrCode !== "string" || keyOrCode.trim().length === 0) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Key must be a key name or numeric keycode");
  }
  const raw = keyOrCode.trim();
  if (/^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1000) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Keycode must be an integer between 0 and 1000");
    }
    return parsed;
  }
  let name = raw.toLowerCase().replace(/[\s-]+/g, "_");
  if (name.startsWith("keycode_")) name = name.slice("keycode_".length);
  const alias = KEY_ALIASES[name];
  if (alias) name = alias;
  const code = NAMED_KEYCODES[name];
  if (code === undefined) {
    throw new AndroidPanelError("INVALID_ARGUMENT", `Unknown key name: ${raw}`);
  }
  return code;
}

export async function pressKey(
  adb: AdbClient,
  serial: string,
  keyOrCode: string | number,
  opts: { count?: number; signal?: AbortSignal } = {},
): Promise<{ keycode: number; count: number }> {
  const keycode = resolveKeycode(keyOrCode);
  const requestedCount = opts.count === undefined ? 1 : opts.count;
  if (typeof requestedCount !== "number" || !Number.isFinite(requestedCount) || requestedCount < 1) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Key count must be a positive integer");
  }
  const count = Math.max(1, Math.min(100, Math.round(requestedCount)));
  const codes = Array.from({ length: count }, () => String(keycode));
  const result = await adb.shell(serial, ["input", "keyevent", ...codes], {
    timeoutMs: 10_000,
    signal: opts.signal,
  });
  adb.assertSuccess(result, `Press key ${keycode}`);
  return { keycode, count };
}

export async function setRotation(
  adb: AdbClient,
  serial: string,
  input: {
    direction?: "left" | "right";
    orientation?: "portrait" | "landscape" | "auto";
    currentRotation?: Rotation;
  },
  signal?: AbortSignal,
): Promise<{ rotation: Rotation | "auto" }> {
  if (input.direction !== undefined && input.direction !== "left" && input.direction !== "right") {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Rotation direction must be left or right");
  }
  if (
    input.orientation !== undefined &&
    input.orientation !== "portrait" &&
    input.orientation !== "landscape" &&
    input.orientation !== "auto"
  ) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Orientation must be portrait, landscape or auto");
  }
  if (
    input.currentRotation !== undefined &&
    input.currentRotation !== 0 &&
    input.currentRotation !== 1 &&
    input.currentRotation !== 2 &&
    input.currentRotation !== 3
  ) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Current rotation must be 0, 1, 2 or 3");
  }
  if (input.direction === undefined && input.orientation === undefined) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Rotation requires a direction or orientation");
  }

  if (input.orientation === "auto") {
    const fixed = await adb.shell(serial, ["wm", "fixed-to-user-rotation", "disabled"], {
      timeoutMs: 10_000,
      signal,
    });
    const free = await adb.shell(serial, ["wm", "user-rotation", "free"], {
      timeoutMs: 10_000,
      signal,
    });
    const accel = await adb.shell(
      serial,
      ["settings", "put", "system", "accelerometer_rotation", "1"],
      { timeoutMs: 10_000, signal },
    );
    if (fixed.aborted || free.aborted || accel.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
    }
    if (!free.ok && !accel.ok) {
      adb.assertSuccess(accel.ok ? free : accel, "Enable auto rotation");
    }
    return { rotation: "auto" };
  }

  let target: Rotation;
  if (input.direction !== undefined) {
    let current: Rotation = input.currentRotation ?? 0;
    if (input.currentRotation === undefined) {
      const rotRes = await adb.shell(serial, ["wm", "rotation"], { timeoutMs: 5_000, signal });
      if (rotRes.aborted) {
        throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
      }
      if (rotRes.ok) {
        const match = /\b([0-3])\b/.exec(rotRes.stdout.trim());
        if (match && match[1]) {
          current = Number.parseInt(match[1], 10) as Rotation;
        }
      }
    }
    // "left" rotates counter-clockwise (-90 degrees = +3), "right" clockwise (+1).
    target = ((current + (input.direction === "left" ? 3 : 1)) % 4) as Rotation;
  } else if (input.orientation === "portrait") {
    target = 0;
  } else {
    target = 1;
  }

  const fixed = await adb.shell(serial, ["wm", "fixed-to-user-rotation", "enabled"], {
    timeoutMs: 10_000,
    signal,
  });
  if (fixed.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  const lock = await adb.shell(serial, ["wm", "user-rotation", "lock", String(target)], {
    timeoutMs: 10_000,
    signal,
  });
  if (lock.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  if (!lock.ok) {
    const accel = await adb.shell(
      serial,
      ["settings", "put", "system", "accelerometer_rotation", "0"],
      { timeoutMs: 10_000, signal },
    );
    if (!accel.ok) adb.assertSuccess(accel, "Disable auto rotation");
    const user = await adb.shell(
      serial,
      ["settings", "put", "system", "user_rotation", String(target)],
      { timeoutMs: 10_000, signal },
    );
    if (!user.ok) adb.assertSuccess(user, "Set user rotation");
  }
  return { rotation: target };
}

export async function setAppearance(
  adb: AdbClient,
  serial: string,
  mode: "dark" | "light",
  signal?: AbortSignal,
): Promise<void> {
  if (mode !== "dark" && mode !== "light") {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Appearance mode must be dark or light");
  }
  const primary = await adb.shell(serial, ["cmd", "uimode", "night", mode === "dark" ? "yes" : "no"], {
    timeoutMs: 10_000,
    signal,
  });
  if (primary.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  const primaryOut = `${primary.stdout}\n${primary.stderr}`;
  const primaryOk =
    primary.ok && !/\b(error|unknown|unsupported|usage|exception)\b/i.test(primaryOut);
  if (!primaryOk) {
    const fallback = await adb.shell(
      serial,
      ["settings", "put", "secure", "ui_night_mode", mode === "dark" ? "2" : "1"],
      { timeoutMs: 10_000, signal },
    );
    if (!fallback.ok) {
      adb.assertSuccess(fallback, "Set night mode");
    }
  }
}

function hasAmError(output: string): boolean {
  return (
    /(^|\n)\s*Error(?:\s+type\s+\d+)?\s*:/i.test(output) ||
    /Error type \d+/i.test(output) ||
    /Exception occurred while executing/i.test(output) ||
    /does not exist\.?(\s|$)/i.test(output)
  );
}

async function resolveLauncherComponent(
  adb: AdbClient,
  serial: string,
  packageName: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const result = await adb.shell(
    serial,
    ["cmd", "package", "resolve-activity", "--brief", "-c", "android.intent.category.LAUNCHER", packageName],
    { timeoutMs: 10_000, signal },
  );
  if (result.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  if (!result.ok) return undefined;
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(priority=|No activity found|Error)/i.test(line)) continue;
    const match = /([A-Za-z][A-Za-z0-9_.]*\/[A-Za-z0-9_.$]+)\s*$/.exec(line);
    if (match && match[1] && match[1].startsWith(`${packageName}/`)) {
      try {
        return validateComponentName(match[1]);
      } catch {
        // Keep scanning lines.
      }
    }
  }
  return undefined;
}

export async function launchApp(
  adb: AdbClient,
  serial: string,
  packageName: string,
  opts: { activity?: string; stopFirst?: boolean; signal?: AbortSignal } = {},
): Promise<{ component?: string }> {
  const pkg = validatePackageName(packageName);
  const signal = opts.signal;
  if (opts.stopFirst) {
    const stop = await adb.shell(serial, ["am", "force-stop", pkg], {
      timeoutMs: 10_000,
      signal,
    });
    if (stop.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
    }
  }

  let component: string | undefined;
  if (opts.activity !== undefined) {
    const activity = opts.activity.trim();
    if (!activity) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Activity must not be empty");
    }
    component = validateComponentName(
      activity.includes("/") ? activity : `${pkg}/${activity}`,
    );
  } else {
    component = await resolveLauncherComponent(adb, serial, pkg, signal);
  }

  let startError: string | undefined;
  if (component !== undefined) {
    const start = await adb.shell(serial, ["am", "start", "-W", "-n", component], {
      timeoutMs: 20_000,
      signal,
    });
    if (start.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
    }
    const combined = `${start.stdout}\n${start.stderr}`;
    if (start.ok && !hasAmError(combined)) {
      return { component };
    }
    startError = combined.trim();
  }

  const monkey = await adb.shell(
    serial,
    ["monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"],
    { timeoutMs: 20_000, signal },
  );
  if (monkey.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
  }
  const monkeyOut = `${monkey.stdout}\n${monkey.stderr}`;
  if (
    monkey.ok &&
    !/no activities found|monkey aborted|error|exception|failed/i.test(monkeyOut)
  ) {
    return component !== undefined ? { component } : {};
  }
  if (!monkey.ok) {
    adb.assertSuccess(monkey, `Launch ${pkg}`);
  }
  const detail = monkeyOut.trim() || startError || "unknown error";
  throw new AndroidPanelError("COMMAND_FAILED", `Failed to launch ${pkg}: ${detail.slice(0, 300)}`);
}

export async function openUrl(
  adb: AdbClient,
  serial: string,
  url: string,
  signal?: AbortSignal,
): Promise<void> {
  const safeUrl = validateUrl(url);
  const result = await adb.shellRaw(
    serial,
    `am start -a android.intent.action.VIEW -d ${quotePosixArg(safeUrl)}`,
    { timeoutMs: 20_000, signal },
  );
  const stdout = adb.assertSuccess(result, "Open URL");
  const combined = `${stdout}\n${result.stderr}`;
  if (hasAmError(combined)) {
    throw new AndroidPanelError("COMMAND_FAILED", `Open URL failed: ${combined.trim().slice(0, 300)}`);
  }
}

export async function runAllowlistedShell(
  adb: AdbClient,
  serial: string,
  command: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  const safe = assertAllowlistedShell(command, args);
  const result = await adb.shell(serial, [safe.command, ...safe.args], {
    timeoutMs: 10_000,
    maxOutputBytes: 2 * 1024 * 1024,
    signal,
  });
  return adb.assertSuccess(result, `Run ${safe.command}`);
}

export async function captureScreenshotPng(
  adb: AdbClient,
  serial: string,
  signal?: AbortSignal,
): Promise<{ png: Buffer; width: number; height: number }> {
  const result = await adb.execOut(["screencap", "-p"], {
    serial,
    timeoutMs: 15_000,
    maxOutputBytes: 16 * 1024 * 1024,
    signal,
  });
  if (!result.ok) {
    adb.assertSuccess(result, "Capture screenshot");
  }
  const extracted = extractPng(result.stdoutBuffer);
  if (!extracted) {
    throw new AndroidPanelError("COMMAND_FAILED", "screencap did not return a valid PNG image");
  }
  return extracted;
}
