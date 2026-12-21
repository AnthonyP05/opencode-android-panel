import { Plugin } from "@opencode/plugin/tui";
import { AndroidPanelRpc } from "./rpc";
import { FORM_FACTOR_PRESETS, type FormFactorPresetId } from "./types";

type TuiContext = Plugin.Context;

type ThemeToken = "primary" | "muted" | "warning" | "error" | "success";

type MenuAction =
  | "devices"
  | "detach"
  | "screenshot"
  | "install-latest"
  | "form-factor"
  | "crash"
  | "logcat"
  | "avd"
  | "wireless";

type AttachChoice =
  | { kind: "device"; deviceId: string; serial: string; name: string }
  | { kind: "avd"; avdName: string; avdId?: string; boot: boolean; name: string };

type InstallChoice =
  | { kind: "latest"; relativePath: string }
  | { kind: "candidate"; relativePath: string; label?: string };

type AvdChoice = { action: "start" | "stop" | "snapshot"; name: string; avdId?: string };

type WirelessChoice = { action: "pair" | "connect" };

function asRecord(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const PANEL_KEYS = [
  "sessionID",
  "attached",
  "device",
  "activeFormFactor",
  "agentAccess",
  "busy",
  "stream",
  "latestCrash",
  "filmstripCount",
  "tools",
  "streamSettings",
] as const;

function unwrapPanel(raw: unknown, depth = 0): Record<string, any> | undefined {
  const rec = asRecord(raw);
  if (!rec || depth > 3) return undefined;
  if (PANEL_KEYS.some((key) => key in rec)) return rec;
  for (const key of ["state", "panel", "result", "data"]) {
    if (key in rec) {
      const nested = unwrapPanel(rec[key], depth + 1);
      if (nested) return nested;
    }
  }
  return undefined;
}

function findCollection(raw: unknown, keys: readonly string[], depth = 0): any[] | undefined {
  if (Array.isArray(raw)) return raw;
  const rec = asRecord(raw);
  if (!rec || depth > 3) return undefined;
  for (const key of keys) {
    if (Array.isArray(rec[key])) return rec[key] as any[];
  }
  for (const key of ["result", "data", "state", "payload"]) {
    const nested = rec[key];
    if (nested && typeof nested === "object") {
      const found = findCollection(nested, keys, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function deviceDisplayName(device: unknown): string {
  const rec = asRecord(device);
  if (!rec) return "";
  const meta = asRecord(rec.metadata);
  return asString(rec.name) ?? asString(meta?.model) ?? asString(rec.serial) ?? "";
}

function errorMessage(err: unknown): string {
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const message = asString(rec.message);
    const type = asString(rec.type);
    const data = asRecord(rec.data);
    const code = asString(data?.code);
    if (message) return code && !message.includes(code) ? `${code}: ${message}` : message;
    if (type) return type;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

function extractDimensions(raw: unknown): { width?: number; height?: number } {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): { width?: number; height?: number } => {
    if (value === null || typeof value !== "object" || depth > 4 || seen.has(value)) return {};
    seen.add(value);
    const rec = value as Record<string, unknown>;
    const width = asNumber(rec.width ?? rec.deviceWidth);
    const height = asNumber(rec.height ?? rec.deviceHeight);
    if (width !== undefined && height !== undefined) return { width, height };
    for (const key of ["frame", "screenshot", "image", "result", "data", "payload", "capture"]) {
      if (key in rec) {
        const found = visit(rec[key], depth + 1);
        if (found.width !== undefined || found.height !== undefined) return found;
      }
    }
    return {};
  };
  return visit(raw, 0);
}

function extractInstallInfo(raw: unknown): { packageName?: string; launched?: boolean } {
  const rec = asRecord(raw);
  if (!rec) return {};
  const nested = asRecord(rec.result) ?? asRecord(rec.data);
  const installed =
    asRecord(rec.installed) ?? asRecord(rec.apk) ?? asRecord(rec.app) ?? undefined;
  const nestedInstalled =
    asRecord(nested?.installed) ?? asRecord(nested?.apk) ?? asRecord(nested?.app) ?? undefined;
  const packageName =
    asString(rec.packageName) ??
    asString(installed?.packageName) ??
    asString(nested?.packageName) ??
    asString(nestedInstalled?.packageName) ??
    asString(asRecord(rec.app)?.packageName);
  const launchedRaw =
    rec.launched ??
    installed?.launched ??
    nested?.launched ??
    nestedInstalled?.launched ??
    rec.launch ??
    nested?.launch;
  return {
    ...(packageName ? { packageName } : {}),
    launched: typeof launchedRaw === "boolean" ? launchedRaw : undefined,
  };
}

function extractFilmstrip(raw: unknown): { recorded: boolean; count?: number } {
  const rec = asRecord(raw);
  if (!rec) return { recorded: false };
  const nested = asRecord(rec.filmstrip);
  const direct = rec.filmstrip;
  const count =
    asNumber(rec.filmstripCount) ??
    asNumber(nested?.count) ??
    asNumber(asRecord(rec.result)?.filmstripCount) ??
    asNumber(asRecord(rec.data)?.filmstripCount);
  if (direct === false) return { recorded: false };
  if (direct === true || nested) return { recorded: true, count };
  if (typeof rec.recorded === "boolean") return { recorded: rec.recorded, count };
  if (asString(rec.entryId) ?? asString(asRecord(rec.filmstrip)?.entryId)) {
    return { recorded: true, count };
  }
  if (count !== undefined) return { recorded: true, count };
  return { recorded: true, count };
}

function formatBytes(bytes: unknown): string {
  const n = asNumber(bytes);
  if (n === undefined) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * A usable color value: a non-empty string or a color object (RGBA). Token
 * groups such as `{ base, hover }` resolve to their `base` color.
 */
function colorValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 2) return undefined;
  if ("base" in value) return colorValue((value as { base?: unknown }).base, depth + 1);
  return value;
}

/**
 * Resolves a footer color from the active theme: `text.muted`,
 * `text.action.primary.base` and `text.feedback.<kind>.base`, falling back to
 * flat `text.<token>` / `<token>` keys. Undefined uses the default color.
 */
function themeColor(context: TuiContext, token: ThemeToken): any {
  try {
    const theme = context.theme as Record<string, any> | undefined;
    const text = theme?.text as Record<string, any> | undefined;
    const structured =
      token === "muted"
        ? text?.muted
        : token === "primary"
          ? text?.action?.primary?.base
          : text?.feedback?.[token]?.base;
    return colorValue(structured) ?? colorValue(text?.[token]) ?? colorValue(theme?.[token]);
  } catch {
    return undefined;
  }
}

/**
 * Conditional rendering that stays reactive under the TUI's Solid renderer
 * (the returned accessor re-runs when `when` changes) without importing
 * solid-js, which is only a peer dependency.
 */
function Show(props: { when: unknown; children?: unknown }): unknown {
  return () => (props.when ? props.children : null);
}

function formatLogcatResponse(raw: unknown): string {
  if (typeof raw === "string") return raw;
  const rec = asRecord(raw);
  if (!rec) return "";
  if (typeof rec.text === "string") return rec.text;
  if (typeof rec.output === "string") return rec.output;
  const entries =
    findCollection(rec, ["entries", "lines", "logs"]) ??
    (Array.isArray(rec.logcat) ? (rec.logcat as any[]) : undefined);
  if (entries && entries.length > 0) {
    return entries
      .map((entry) => {
        if (typeof entry === "string") return entry;
        const e = asRecord(entry);
        if (!e) return "";
        if (typeof e.raw === "string") return e.raw;
        const ts = asString(e.timestamp) ?? "";
        const level = asString(e.level) ?? "";
        const tag = asString(e.tag) ?? "";
        const message = asString(e.message) ?? "";
        const prefix = [ts, level && tag ? `${level}/${tag}` : level || tag].filter(Boolean).join(" ");
        return prefix ? `${prefix}: ${message}` : message;
      })
      .filter((line) => line.length > 0)
      .join("\n");
  }
  if (typeof rec.logcat === "string") return rec.logcat;
  return "";
}

function eventData(event: unknown): Record<string, any> {
  const rec = asRecord(event);
  const data = asRecord(rec?.data);
  return data ?? rec ?? {};
}

function extractCrash(raw: unknown): Record<string, any> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const looksLikeCrash = (value: unknown): boolean => {
    const candidate = asRecord(value);
    return Boolean(
      candidate &&
        (asString(candidate.stackTrace) ??
          asString(candidate.exception) ??
          asString(candidate.summary)),
    );
  };
  for (const key of ["crash", "latestCrash", "report", "latest"]) {
    const candidate = rec[key];
    if (looksLikeCrash(candidate)) return asRecord(candidate);
    if (Array.isArray(candidate) && candidate.length > 0) {
      const last = candidate[candidate.length - 1];
      if (looksLikeCrash(last)) return asRecord(last);
    }
  }
  const list = findCollection(rec, ["crashes", "reports"]);
  if (list && list.length > 0) {
    const last = list[list.length - 1];
    if (looksLikeCrash(last)) return asRecord(last);
  }
  if (looksLikeCrash(rec)) return rec;
  for (const key of ["text", "raw", "output", "logcat"]) {
    const value = rec[key];
    if (typeof value === "string" && /FATAL EXCEPTION/.test(value)) {
      const firstLine = value.split(/\r?\n/).find((line) => line.trim().length > 0);
      return {
        exception: firstLine?.trim() ?? "FATAL EXCEPTION",
        summary: "FATAL EXCEPTION",
        stackTrace: value,
      };
    }
  }
  return undefined;
}

function formatCrashReport(crash: Record<string, any>): string {
  const lines: string[] = [];
  const header = asString(crash.exception) ?? asString(crash.summary) ?? "Android crash";
  lines.push(header);
  const packageName = asString(crash.packageName);
  const processName = asString(crash.processName);
  if (packageName) lines.push(`Package: ${packageName}`);
  if (processName && processName !== packageName) lines.push(`Process: ${processName}`);
  const pid = asNumber(crash.pid);
  if (pid !== undefined) lines.push(`PID: ${pid}`);
  const timestamp = asString(crash.timestamp);
  if (timestamp) lines.push(`Time: ${timestamp}`);
  const summary = asString(crash.summary);
  if (summary && summary !== header) lines.push(summary);
  const stackTrace = asString(crash.stackTrace);
  if (stackTrace) {
    lines.push("");
    lines.push(stackTrace);
  }
  return lines.join("\n");
}

function formFactorOptionTitle(preset: (typeof FORM_FACTOR_PRESETS)[number]): string {
  if (preset.width && preset.height) {
    return `${preset.name} (${preset.width}×${preset.height} @ ${preset.density}dpi)`;
  }
  return preset.name;
}

export default Plugin.define({
  id: "opencode-android-panel.tui",
  setup(context) {
    const rpc = context.client.rpc(AndroidPanelRpc);
    /** Routes every call to the server instance serving this TUI's directory. */
    const rpcOptions = () => (context.location ? { location: context.location } : undefined);
    const [state, setState] = context.storage.memory("android-panel-tui", {
      initial: {
        attachedName: "",
        deviceCount: 0,
        crashCount: 0,
        activeFormFactor: "native",
        busy: false,
        lastSessionID: "",
      },
    });

    /**
     * The session the footer and commands are about: the open session, or the
     * last one opened while none is. Opening another session clears what the
     * footer showed for the previous one and loads the new one's state.
     */
    function activeSessionID(): string {
      let route: ReturnType<typeof context.ui.router.current> | undefined;
      try {
        route = context.ui.router.current();
      } catch {
        route = undefined;
      }
      if (route?.type === "session") {
        if (state.lastSessionID !== route.sessionID) switchSession(route.sessionID);
        return route.sessionID;
      }
      return state.lastSessionID;
    }

    function switchSession(sessionID: string): void {
      setState((draft) => {
        draft.lastSessionID = sessionID;
        draft.attachedName = "";
        draft.deviceCount = 0;
        draft.crashCount = 0;
        draft.activeFormFactor = "native";
        draft.busy = false;
      });
      void refreshState(sessionID);
    }

    function requireSession(): string | undefined {
      const sessionID = activeSessionID();
      if (sessionID) return sessionID;
      context.ui.toast.show({
        title: "Android Panel",
        message: "Open a session before using Android controls.",
        variant: "warning",
      });
      return undefined;
    }

    function toastError(title: string, err: unknown): void {
      context.ui.toast.show({
        title,
        message: errorMessage(err),
        variant: "error",
        duration: 8000,
      });
    }

    function toastSuccess(title: string, message: string, sessionID?: string): void {
      context.ui.toast.show({
        title,
        message,
        variant: "success",
        ...(sessionID ? { sessionID } : {}),
      });
    }

    function applyPanel(sessionID: string, panel: Record<string, any>): void {
      // A reply or event about a session that is no longer the active one (the
      // user switched while it was on its way) must not take over the footer.
      const active = activeSessionID();
      if (!active || (sessionID && sessionID !== active)) return;
      const hasDeviceField = "device" in panel;
      const attached = typeof panel.attached === "boolean" ? panel.attached : Boolean(panel.device);
      const nextName = attached ? deviceDisplayName(panel.device) : "";
      const deviceCount = asNumber(panel.deviceCount) ??
        (Array.isArray(panel.devices) ? panel.devices.length : undefined);
      const formFactor = asString(panel.activeFormFactor);

      setState((draft) => {
        if (hasDeviceField) draft.attachedName = nextName;
        else if ("attached" in panel && !attached) draft.attachedName = "";
        if ("busy" in panel) draft.busy = Boolean(panel.busy);
        if (formFactor) draft.activeFormFactor = formFactor;
        if (deviceCount !== undefined) draft.deviceCount = deviceCount;
        if (typeof panel.crashCount === "number") {
          draft.crashCount = Math.max(0, panel.crashCount);
        } else if (Array.isArray(panel.crashes)) {
          draft.crashCount = panel.crashes.length;
        } else if ("latestCrash" in panel) {
          draft.crashCount = panel.latestCrash ? Math.max(1, draft.crashCount) : 0;
        }
      });
    }

    async function refreshState(sessionID: string): Promise<void> {
      if (!sessionID) return;
      try {
        const res = await rpc.state({ sessionID }, rpcOptions());
        const panel = unwrapPanel(res);
        if (panel) applyPanel(sessionID, panel);
      } catch {
        // Footer keeps the last known state when a background refresh fails.
      }
    }

    function applySessionResponse(sessionID: string, res: unknown, fallbackName?: string): void {
      const panel = unwrapPanel(res);
      if (panel) {
        applyPanel(sessionID, panel);
      } else if (fallbackName && sessionID === activeSessionID()) {
        setState((draft) => {
          draft.attachedName = fallbackName;
        });
      }
      void refreshState(sessionID);
    }

    /**
     * Whether an event is about the active session. With no session open (and
     * none opened before) nothing is: an event never makes some other client's
     * session the one this footer follows.
     */
    function eventSessionRelevant(sessionID: string | undefined): boolean {
      const active = activeSessionID();
      if (!active) return false;
      return !sessionID || sessionID === active;
    }

    // ------------------------------------------------------------------
    // Commands
    // ------------------------------------------------------------------

    async function pickAndAttach(): Promise<void> {
      const sessionID = requireSession();
      if (!sessionID) return;
      const res = await rpc.devices({ sessionID, refresh: true }, rpcOptions());
      const devices = findCollection(res, ["devices"]) ?? [];
      const avds = findCollection(res, ["avds"]) ?? [];
      setState((draft) => {
        draft.deviceCount = devices.length;
      });

      const options: Array<{
        title: string;
        value: AttachChoice;
        description?: string;
        category?: string;
        disabled?: boolean;
      }> = [];

      for (const rawDevice of devices) {
        const device = asRecord(rawDevice);
        if (!device) continue;
        const serial = asString(device.serial) ?? "";
        const deviceId = asString(device.id) ?? serial;
        const name = deviceDisplayName(device) || serial || "Android device";
        const rawState = asString(device.state) ?? "unknown";
        const kind = asString(device.kind) ?? "device";
        const connection = asString(device.connection) ?? "unknown";
        const attachable =
          device.attachable !== undefined ? Boolean(device.attachable) : rawState === "device";
        const isProtected = Boolean(device.protected);
        const details = [`${kind}`, connection, rawState];
        if (isProtected) details.push("protected (read-only for agents)");
        if (!attachable && rawState !== "device") {
          if (rawState === "unauthorized") details.push("authorize USB debugging on the device");
          else if (rawState === "offline") details.push("device is offline");
          else if (rawState === "no-permissions") details.push("check host USB permissions");
        }
        options.push({
          title: `${name} (${serial || "unknown serial"})`,
          value: { kind: "device", deviceId, serial, name },
          description: details.join(" · "),
          category: "Connected devices",
          disabled: !attachable || !serial && !deviceId,
        });
      }

      for (const rawAvd of avds) {
        const avd = asRecord(rawAvd);
        if (!avd) continue;
        const avdName = asString(avd.name);
        if (!avdName) continue;
        const avdState = asString(avd.state) ?? "stopped";
        if (avdState === "running") continue;
        const details: string[] = [];
        const target = asString(avd.target) ?? (asNumber(avd.apiLevel) ? `API ${avd.apiLevel}` : undefined);
        if (target) details.push(target);
        if (asString(avd.abi)) details.push(asString(avd.abi)!);
        if (asString(avd.deviceProfile)) details.push(asString(avd.deviceProfile)!);
        if (Boolean(avd.protected)) details.push("protected (read-only for agents)");
        const avdId = asString(avd.id);
        const source = asString(avd.source);
        if (source === "desktop") details.push("on the Desktop");
        options.push({
          title: `Boot AVD: ${avdName}`,
          // The id picks this very AVD when the server and a Desktop both have one by this name.
          value: { kind: "avd", avdName, ...(avdId ? { avdId } : {}), boot: true, name: avdName },
          description: details.join(" · ") || "Stopped AVD",
          category: "Stopped AVDs",
          disabled: avdState === "booting",
        });
      }

      if (options.length === 0) {
        context.ui.toast.show({
          title: "Android Panel",
          message: "No Android devices or AVDs found.",
          variant: "info",
        });
        return;
      }

      const choice = await context.ui.dialog.select<AttachChoice>({
        title: "Android: Attach Device or AVD",
        placeholder: "Choose a connected device or stopped AVD...",
        options,
      });
      if (!choice) return;

      setState((draft) => {
        draft.busy = true;
      });
      try {
        const res =
          choice.kind === "device"
            ? await rpc.attach({
                sessionID,
                ...(choice.deviceId ? { deviceId: choice.deviceId } : {}),
              }, rpcOptions())
            : await rpc.attach({
                sessionID,
                // An AVD id as deviceId wins over avdName, which stays for the activity label.
                ...(choice.avdId ? { deviceId: choice.avdId } : {}),
                avdName: choice.avdName,
                boot: choice.boot,
              }, rpcOptions());
        applySessionResponse(sessionID, res, choice.name);
        toastSuccess(
          choice.kind === "avd" ? "Booting AVD" : "Device attached",
          choice.name,
          sessionID,
        );
      } catch (err) {
        toastError("Attach failed", err);
      } finally {
        setState((draft) => {
          draft.busy = false;
        });
      }
    }

    async function detachDevice(): Promise<void> {
      const sessionID = requireSession();
      if (!sessionID) return;
      try {
        const res = await rpc.detach({ sessionID }, rpcOptions());
        setState((draft) => {
          draft.attachedName = "";
          draft.crashCount = 0;
          draft.busy = false;
          draft.activeFormFactor = "native";
        });
        applySessionResponse(sessionID, res);
        context.ui.toast.show({
          title: "Android Panel",
          message: "Device detached.",
          variant: "info",
          sessionID,
        });
      } catch (err) {
        toastError("Detach failed", err);
      }
    }

    async function captureScreenshot(): Promise<void> {
      const sessionID = requireSession();
      if (!sessionID) return;
      try {
        const res = await rpc.screenshot({
          sessionID,
          recordFilmstrip: true,
          label: "TUI screenshot",
        }, rpcOptions());
        const { width, height } = extractDimensions(res);
        const film = extractFilmstrip(res);
        const parts: string[] = [];
        if (width !== undefined && height !== undefined) parts.push(`${width}×${height}`);
        else parts.push("Screenshot captured");
        if (film.recorded) {
          parts.push(
            film.count !== undefined && film.count > 0
              ? `added to filmstrip (${film.count})`
              : "added to filmstrip",
          );
        } else {
          parts.push("filmstrip unchanged");
        }
        context.ui.toast.show({
          title: "Screenshot captured",
          message: parts.join(" · "),
          variant: "success",
          sessionID,
        });
      } catch (err) {
        toastError("Screenshot failed", err);
      }
    }

    async function installLatestAndLaunch(): Promise<void> {
      const sessionID = requireSession();
      if (!sessionID) return;
      try {
        const res = await rpc.apk({
          sessionID,
          action: "install",
          latest: true,
          launch: true,
        }, rpcOptions());
        const info = extractInstallInfo(res);
        const launched = info.launched !== false;
        const label = info.packageName
          ? `Installed ${info.packageName}${launched ? " and launched" : ""}`
          : launched
            ? "Latest APK installed and launched"
            : "Latest APK installed";
        toastSuccess("APK installed", label, sessionID);
        void refreshState(sessionID);
      } catch (err) {
        toastError("Install failed", err);
      }
    }

    async function pickAndInstall(): Promise<void> {
      const sessionID = requireSession();
      if (!sessionID) return;
      let res: unknown;
      try {
        res = await rpc.apk({ sessionID, action: "list" }, rpcOptions());
      } catch (err) {
        toastError("APK list failed", err);
        return;
      }
      const candidates = findCollection(res, ["apks", "candidates", "files", "items"]) ?? [];
      if (candidates.length === 0) {
        context.ui.toast.show({
          title: "Android: Install APK",
          message: "No APK files found in the workspace.",
          variant: "warning",
          sessionID,
        });
        return;
      }
      const sorted = [...candidates]
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, any> => Boolean(item))
        .sort((a, b) => (asNumber(b.mtimeMs) ?? 0) - (asNumber(a.mtimeMs) ?? 0));
      const latestPath = asString(sorted[0]?.relativePath) ?? asString(sorted[0]?.path) ?? "";

      const options: Array<{
        title: string;
        value: InstallChoice;
        description?: string;
        category?: string;
      }> = [];
      if (latestPath) {
        options.push({
          title: "Install latest APK & launch",
          value: { kind: "latest", relativePath: latestPath },
          description: `${latestPath}${asString(sorted[0]?.variant) ? ` · ${asString(sorted[0]?.variant)}` : ""}`,
          category: "Quick action",
        });
      }
      for (const candidate of sorted) {
        const relativePath = asString(candidate.relativePath) ?? asString(candidate.path);
        if (!relativePath) continue;
        const details: string[] = [];
        const size = formatBytes(candidate.sizeBytes);
        if (size) details.push(size);
        if (asString(candidate.variant)) details.push(asString(candidate.variant)!);
        if (asString(candidate.framework)) details.push(asString(candidate.framework)!);
        if (asString(candidate.packageName)) details.push(asString(candidate.packageName)!);
        if (asString(candidate.versionName)) details.push(`v${asString(candidate.versionName)}`);
        options.push({
          title: relativePath,
          value: {
            kind: "candidate",
            relativePath,
            label: asString(candidate.label) ?? asString(candidate.packageName),
          },
          description: details.join(" · "),
          category: "Workspace APKs",
        });
      }

      if (options.length === 0) {
        context.ui.toast.show({
          title: "Android: Install APK",
          message: "No installable APK paths were returned.",
          variant: "warning",
          sessionID,
        });
        return;
      }

      const choice = await context.ui.dialog.select<InstallChoice>({
        title: "Android: Install APK",
        placeholder: "Choose an APK to install and launch...",
        options,
      });
      if (!choice) return;

      try {
        const input =
          choice.kind === "latest"
            ? { sessionID, action: "install", latest: true, launch: true }
            : { sessionID, action: "install", path: choice.relativePath, launch: true };
        const result = await rpc.apk(input, rpcOptions());
        const info = extractInstallInfo(result);
        const fallbackLabel = choice.kind === "candidate" ? choice.label : undefined;
        const target = info.packageName ?? fallbackLabel ?? choice.relativePath;
        const launched = info.launched !== false;
        toastSuccess(
          "APK installed",
          `Installed ${target}${launched ? " and launched" : ""}`,
          sessionID,
        );
        void refreshState(sessionID);
      } catch (err) {
        toastError("Install failed", err);
      }
    }

    async function pickFormFactor(): Promise<void> {
      const sessionID = requireSession();
      if (!sessionID) return;
      const current = FORM_FACTOR_PRESETS.some((preset) => preset.id === state.activeFormFactor)
        ? (state.activeFormFactor as FormFactorPresetId)
        : undefined;
      const choice = await context.ui.dialog.select<FormFactorPresetId>({
        title: "Android: Form Factor Preset",
        placeholder: "Choose a display form factor...",
        current,
        options: FORM_FACTOR_PRESETS.map((preset) => ({
          title: formFactorOptionTitle(preset),
          value: preset.id,
          description: preset.description,
          category:
            preset.category === "native"
              ? "Reset"
              : preset.category.charAt(0).toUpperCase() + preset.category.slice(1),
        })),
      });
      if (!choice) return;
      const preset = FORM_FACTOR_PRESETS.find((item) => item.id === choice);
      setState((draft) => {
        draft.busy = true;
      });
      try {
        const res = await rpc.formFactor({ sessionID, preset: choice }, rpcOptions());
        const panel = unwrapPanel(res);
        if (panel) applyPanel(sessionID, panel);
        else {
          setState((draft) => {
            draft.activeFormFactor = choice;
          });
        }
        void refreshState(sessionID);
        toastSuccess(
          "Form factor changed",
          preset ? `${preset.name}${preset.width && preset.height ? ` · ${preset.width}×${preset.height}` : ""}` : choice,
          sessionID,
        );
      } catch (err) {
        toastError("Form factor failed", err);
      } finally {
        setState((draft) => {
          draft.busy = false;
        });
      }
    }

    async function showCrashReport(): Promise<void> {
      const sessionID = requireSession();
      if (!sessionID) return;
      try {
        const res = await rpc.logcat({ sessionID, action: "crash" }, rpcOptions());
        const crash = extractCrash(res);
        if (!crash) {
          context.ui.toast.show({
            title: "Android: Latest Crash Report",
            message: "No crashes recorded for this session.",
            variant: "info",
            sessionID,
          });
          return;
        }
        const pkg = asString(crash.packageName) ?? asString(crash.processName);
        await context.ui.dialog.alert({
          title: pkg ? `Android Crash: ${pkg}` : "Android: Latest Crash Report",
          message: formatCrashReport(crash),
        });
      } catch (err) {
        toastError("Crash report failed", err);
      }
    }

    async function showRecentLogcat(): Promise<void> {
      const sessionID = requireSession();
      if (!sessionID) return;
      try {
        const res: unknown = await rpc.logcat({ sessionID, action: "recent", tail: 200 }, rpcOptions());
        const text = formatLogcatResponse(res).trim();
        if (!text) {
          context.ui.toast.show({
            title: "Android: Recent Logcat",
            message: "No recent logcat output.",
            variant: "info",
            sessionID,
          });
          return;
        }
        const lines = text.split(/\r?\n/);
        const trimmed = lines.length > 200 ? lines.slice(-200).join("\n") : text;
        await context.ui.dialog.alert({
          title: "Android: Recent Logcat",
          message: trimmed,
        });
      } catch (err) {
        toastError("Logcat failed", err);
      }
    }

    async function manageAvd(): Promise<void> {
      const sessionID = requireSession();
      if (!sessionID) return;
      const res = await rpc.devices({ sessionID, refresh: true }, rpcOptions());
      const avds = findCollection(res, ["avds"]) ?? [];
      const options: Array<{
        title: string;
        value: AvdChoice;
        description?: string;
        category?: string;
      }> = [];
      for (const rawAvd of avds) {
        const avd = asRecord(rawAvd);
        if (!avd) continue;
        const name = asString(avd.name);
        if (!name) continue;
        const avdState = asString(avd.state) ?? "stopped";
        const serial = asString(avd.serial);
        // The id pins the host when the server and a Desktop have same-named AVDs.
        const avdId = asString(avd.id);
        const target = asString(avd.target) ?? (asNumber(avd.apiLevel) ? `API ${avd.apiLevel}` : "");
        if (avdState === "stopped") {
          options.push({
            title: `Start ${name}`,
            value: { action: "start", name, ...(avdId ? { avdId } : {}) },
            description: target || "Stopped AVD",
            category: "Start AVD",
          });
        }
        if (avdState === "running" || avdState === "booting") {
          options.push({
            title: `Stop ${name}`,
            value: { action: "stop", name, ...(avdId ? { avdId } : {}) },
            description: [avdState, serial ? `serial ${serial}` : "", target].filter(Boolean).join(" · "),
            category: "Stop AVD",
          });
        }
        if (avdState === "running") {
          options.push({
            title: `Save snapshot of ${name}`,
            value: { action: "snapshot", name, ...(avdId ? { avdId } : {}) },
            description: "Prompt for a snapshot name",
            category: "Snapshot",
          });
        }
      }
      if (options.length === 0) {
        context.ui.toast.show({
          title: "Android: AVDs",
          message: "No AVDs found.",
          variant: "info",
          sessionID,
        });
        return;
      }
      const choice = await context.ui.dialog.select<AvdChoice>({
        title: "Android: Start / Stop / Snapshot AVD",
        placeholder: "Choose an AVD action...",
        options,
      });
      if (!choice) return;

      try {
        if (choice.action === "start") {
          const result = await rpc.avd(
            {
              sessionID,
              action: "start",
              name: choice.name,
              ...(choice.avdId ? { avdId: choice.avdId } : {}),
            },
            rpcOptions(),
          );
          applySessionResponse(sessionID, result);
          toastSuccess("AVD starting", choice.name, sessionID);
          return;
        }
        if (choice.action === "stop") {
          const confirmed = await context.ui.dialog.confirm({
            title: "Stop AVD",
            message: `Stop ${choice.name}? Unsaved app state on the emulator will be lost.`,
            label: { confirm: "Stop", cancel: "Cancel" },
          });
          if (!confirmed) return;
          const result = await rpc.avd({
            sessionID,
            action: "stop",
            name: choice.name,
            ...(choice.avdId ? { avdId: choice.avdId } : {}),
            confirm: true,
          }, rpcOptions());
          applySessionResponse(sessionID, result);
          toastSuccess("AVD stopped", choice.name, sessionID);
          return;
        }
        const snapshot = await context.ui.dialog.prompt({
          title: "Save AVD Snapshot",
          description: `Snapshot name for ${choice.name}`,
          placeholder: "quick-snapshot",
          value: "quick-snapshot",
        });
        if (!snapshot || !snapshot.trim()) return;
        // One request only: retrying a mutation under another alias could save twice.
        await rpc.avd({
          sessionID,
          action: "snapshot_save",
          name: choice.name,
          ...(choice.avdId ? { avdId: choice.avdId } : {}),
          snapshot: snapshot.trim(),
        }, rpcOptions());
        toastSuccess("Snapshot saved", `${choice.name} · ${snapshot.trim()}`, sessionID);
      } catch (err) {
        toastError("AVD action failed", err);
      }
    }

    async function wirelessMenu(): Promise<void> {
      const sessionID = requireSession();
      if (!sessionID) return;
      const choice = await context.ui.dialog.select<WirelessChoice>({
        title: "Android: Wireless ADB",
        placeholder: "Choose a wireless ADB action...",
        options: [
          {
            title: "Pair with code",
            value: { action: "pair" },
            description: "Pair using the address and 6-digit code from Wireless debugging",
            category: "Pair",
          },
          {
            title: "Connect to address",
            value: { action: "connect" },
            description: "Connect to an already paired device at ip:port",
            category: "Connect",
          },
        ],
      });
      if (!choice) return;

      try {
        if (choice.action === "pair") {
          const address = await context.ui.dialog.prompt({
            title: "Wireless ADB Pair",
            description: "Pairing address shown on the device (ip:port)",
            placeholder: "192.0.2.10:37000",
          });
          if (!address || !address.trim()) return;
          const code = await context.ui.dialog.prompt({
            title: "Wireless ADB Pair",
            description: "Pairing code shown on the device",
            placeholder: "123456",
          });
          if (!code || !code.trim()) return;
          const result = await rpc.wireless({
            sessionID,
            action: "pair",
            address: address.trim(),
            code: code.trim(),
          }, rpcOptions());
          const rec = asRecord(result);
          const message = asString(rec?.message) ?? `Paired with ${address.trim()}`;
          toastSuccess("Wireless ADB paired", message, sessionID);
          void refreshState(sessionID);
          return;
        }
        const address = await context.ui.dialog.prompt({
          title: "Wireless ADB Connect",
          description: "Device address (ip:port)",
          placeholder: "192.0.2.10:5555",
        });
        if (!address || !address.trim()) return;
        const result = await rpc.wireless({
          sessionID,
          action: "connect",
          address: address.trim(),
        }, rpcOptions());
        const rec = asRecord(result);
        const message = asString(rec?.message) ?? `Connected to ${address.trim()}`;
        toastSuccess("Wireless ADB connected", message, sessionID);
        void refreshState(sessionID);
      } catch (err) {
        toastError("Wireless ADB failed", err);
      }
    }

    async function openMenu(): Promise<void> {
      const choice = await context.ui.dialog.select<MenuAction>({
        title: "Android: Device & Controls",
        placeholder: "Select an Android action...",
        options: [
          {
            title: "Attach / Switch Device or Boot AVD",
            value: "devices",
            description: "Pick a connected device or boot a stopped AVD",
            category: "Device",
          },
          {
            title: "Detach Device",
            value: "detach",
            description: "Release the current Android device from this session",
            category: "Device",
          },
          {
            title: "Take Screenshot",
            value: "screenshot",
            description: "Capture the current screen and record it in the filmstrip",
            category: "Capture",
          },
          {
            title: "Install Latest Workspace APK & Launch",
            value: "install-latest",
            description: "Install the newest APK in the workspace and launch it",
            category: "Build",
          },
          {
            title: "Switch Form Factor Preset",
            value: "form-factor",
            description: "Native, Compact Phone, Standard Phone, Large Phone, Foldable Cover, Foldable Unfolded, Tablet",
            category: "Display",
          },
          {
            title: "View Latest Crash Report",
            value: "crash",
            description: "Show the latest crash stack trace from logcat",
            category: "Diagnostics",
          },
          {
            title: "View Recent Logcat",
            value: "logcat",
            description: "Show recent logcat output",
            category: "Diagnostics",
          },
          {
            title: "Start / Stop / Snapshot AVD",
            value: "avd",
            description: "Manage local Android Virtual Devices",
            category: "AVD",
          },
          {
            title: "Wireless ADB Pair / Connect",
            value: "wireless",
            description: "Pair or connect to a device over wireless debugging",
            category: "Device",
          },
        ],
      });
      if (!choice) return;
      switch (choice) {
        case "devices":
          await pickAndAttach();
          break;
        case "detach":
          await detachDevice();
          break;
        case "screenshot":
          await captureScreenshot();
          break;
        case "install-latest":
          await installLatestAndLaunch();
          break;
        case "form-factor":
          await pickFormFactor();
          break;
        case "crash":
          await showCrashReport();
          break;
        case "logcat":
          await showRecentLogcat();
          break;
        case "avd":
          await manageAvd();
          break;
        case "wireless":
          await wirelessMenu();
          break;
      }
    }

    function command(run: () => Promise<void>): () => Promise<void> {
      return async () => {
        try {
          await run();
        } catch (err) {
          toastError("Android Panel", err);
        }
      };
    }

    // ------------------------------------------------------------------
    // RPC event subscriptions
    // ------------------------------------------------------------------

    const disposeChanged = rpc.events.on("changed", (event) => {
      const data = eventData(event);
      const sessionID = asString(data.sessionID);
      if (!eventSessionRelevant(sessionID)) return;
      const panel = unwrapPanel(data.state);
      if (panel) applyPanel(sessionID ?? "", panel);
    });

    const disposeActivity = rpc.events.on("activity", (event) => {
      const data = eventData(event);
      const sessionID = asString(data.sessionID);
      if (!eventSessionRelevant(sessionID)) return;
      setState((draft) => {
        draft.busy = Boolean(data.active);
        if (sessionID) draft.lastSessionID = sessionID;
      });
    });

    const disposeCrash = rpc.events.on("crash", (event) => {
      const data = eventData(event);
      const sessionID = asString(data.sessionID);
      // Crashes on other sessions' devices are theirs to report.
      if (!eventSessionRelevant(sessionID)) return;
      const crash = asRecord(data.crash);
      const summary =
        asString(crash?.summary) ??
        asString(crash?.exception) ??
        "An Android app crashed.";
      const title = asString(crash?.packageName)
        ? `Android crash: ${asString(crash?.packageName)}`
        : "Android crash detected";
      context.ui.toast.show({
        title,
        message: summary,
        variant: "error",
        duration: 8000,
        ...(sessionID ? { sessionID } : {}),
      });
      setState((draft) => {
        draft.crashCount += 1;
        if (sessionID) draft.lastSessionID = sessionID;
      });
    });

    // ------------------------------------------------------------------
    // Footer slot
    // ------------------------------------------------------------------

    // The slot renders once; every state read sits inside JSX/<Show> so the
    // footer follows attach/detach, busy and crash changes afterwards.
    const disposeSlot = context.ui.slot({
      append: "home.footer.status",
      render: () => (
        <Show when={state.attachedName}>
          <box flexDirection="row">
            <text fg={themeColor(context, "muted")}>Android: </text>
            <text fg={themeColor(context, "primary")}>{state.attachedName}</text>
            <Show when={state.activeFormFactor !== "native"}>
              <text fg={themeColor(context, "muted")}> · {state.activeFormFactor}</text>
            </Show>
            <Show when={state.busy}>
              <text fg={themeColor(context, "warning")}> · busy</text>
            </Show>
            <Show when={state.crashCount > 0}>
              <text fg={themeColor(context, "error")}> [CRASH]</text>
            </Show>
          </box>
        </Show>
      ),
    });

    // ------------------------------------------------------------------
    // Keymap commands
    // ------------------------------------------------------------------

    context.keymap.layer(() => ({
      commands: [
        {
          id: "android.menu",
          title: "Android: Device & Controls",
          description: "Open the Android device and controls menu",
          group: "Android",
          palette: true,
          slash: { name: "android" },
          run: command(openMenu),
        },
        {
          id: "android.devices",
          title: "Android: Attach Device or AVD",
          description: "Pick a connected Android device or boot a stopped AVD",
          group: "Android",
          palette: true,
          slash: { name: "android-devices" },
          run: command(pickAndAttach),
        },
        {
          id: "android.screenshot",
          title: "Android: Capture Screenshot",
          description: "Capture the attached Android screen into the filmstrip",
          group: "Android",
          palette: true,
          slash: { name: "android-screenshot" },
          run: command(captureScreenshot),
        },
        {
          id: "android.install",
          title: "Android: Install Latest Workspace APK",
          description: "List workspace APKs and install one with launch",
          group: "Android",
          palette: true,
          slash: { name: "android-install" },
          run: command(pickAndInstall),
        },
        {
          id: "android.form-factor",
          title: "Android: Form Factor Preset",
          description: "Switch the attached device to a responsive form factor preset",
          group: "Android",
          palette: true,
          slash: { name: "android-form-factor" },
          run: command(pickFormFactor),
        },
        {
          id: "android.crash",
          title: "Android: Latest Crash Report",
          description: "Show the latest Android crash stack trace",
          group: "Android",
          palette: true,
          slash: { name: "android-crash" },
          run: command(showCrashReport),
        },
      ],
    }));

    // Populate the footer immediately when the plugin loads inside a session
    // (opening a session the footer did not follow already loads it).
    const previousSession = state.lastSessionID;
    const initialSession = activeSessionID();
    if (initialSession && initialSession === previousSession) void refreshState(initialSession);

    // The router has no change event: look for a session switch once a second
    // (a local read) so the footer never shows the previous session's device.
    const sessionWatch = setInterval(() => {
      try {
        activeSessionID();
      } catch {
        // Ignore router errors; the next tick looks again.
      }
    }, 1000);
    (sessionWatch as { unref?: () => void }).unref?.();

    return () => {
      clearInterval(sessionWatch);
      try {
        disposeSlot();
      } catch {
        // Ignore slot disposal errors during teardown.
      }
      try {
        disposeChanged();
      } catch {
        // Ignore listener disposal errors during teardown.
      }
      try {
        disposeActivity();
      } catch {
        // Ignore listener disposal errors during teardown.
      }
      try {
        disposeCrash();
      } catch {
        // Ignore listener disposal errors during teardown.
      }
    };
  },
});
