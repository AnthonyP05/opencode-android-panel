import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  BridgeRegistry,
  type BridgeHeartbeatInput,
  type BridgeRegisterInput,
} from "../bridge/bridge-registry";
import type { ResolvedPluginOptions } from "../options";
import {
  assertAgentDeviceAllowed,
  evaluateDevicePolicy,
} from "../config/safety";
import type {
  ApkCandidate,
  AvdRecord,
  BridgeCommand,
  CrashReport,
  DeviceDisplay,
  DeviceMetadata,
  DeviceRecord,
  FilmstripEntry,
  FormFactorPresetId,
  FrameHubState,
  FramePollResult,
  LogcatEntry,
  ResolvedTools,
  Rotation,
  SessionPanelState,
  SnapshotCache,
  TouchTrailEvent,
  UiMark,
} from "../types";
import { parseDeviceId } from "../types";
import { AndroidPanelError } from "../util/errors";
import { extractPng } from "../util/binary";
import {
  SnapshotStore,
  buildUiMarks,
  formatUiSnapshot,
  parseUiHierarchyXml,
} from "./adb/accessibility";
import { discoverWorkspaceApks, installApk, resolveWorkspaceApkPath, uninstallApp } from "./adb/apk";
import { AvdManager, validateAvdName, validateSnapshotName } from "./adb/avd";
import {
  applyFormFactor as applyFormFactorAdb,
  detectActiveFormFactor,
  resolveFormFactorPreset,
} from "./adb/form-factor";
import {
  ALLOWLISTED_SHELL_COMMANDS,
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
} from "./adb/input";
import { clearLogcat, fetchLatestCrash, fetchLogcat, parseLogcatThreadtime } from "./adb/logcat";
import { computeDeviceDisplay } from "./adb/metadata";
import { dumpUiHierarchyXml } from "./adb/ui-dump";
import {
  connectWirelessDevice,
  disconnectWirelessDevice,
  discoverWirelessMdns,
  pairWirelessDevice,
  validatePairingCode,
  validateWirelessAddress,
} from "./adb/wireless";
import {
  AttachmentManager,
  captureDisplayScreenshot,
  filmstripEventEntry,
  type AttachTarget,
  type PanelEventName,
  type SessionLease,
} from "./attachment-manager";
import { DeviceRegistry } from "./device-registry";
import { FilmstripStore, TouchTrailTracker, type FilmstripListEntry } from "./filmstrip";
import { OperationQueue, type OperationActor } from "./operation-queue";

export type AndroidPanelEventName = PanelEventName;
export type AndroidPanelEventEmitter = (
  name: AndroidPanelEventName,
  data: Record<string, unknown>,
) => void | Promise<void>;

export interface AndroidServiceConfig {
  options: ResolvedPluginOptions;
  workspaceDir: string;
  emitEvent?: AndroidPanelEventEmitter;
}

export interface ScreenshotResult {
  png: Buffer;
  base64: string;
  width: number;
  height: number;
  deviceName: string;
  serial: string;
  foreground?: string;
}

export interface SnapshotResult {
  snapshotId: string;
  snapshotNumber: number;
  text: string;
  marks: UiMark[];
  display: DeviceDisplay;
  foreground?: string;
  degraded?: { reason: string; foreground?: string };
  png?: Buffer;
  base64?: string;
  screenshot?: {
    png: Buffer;
    base64: string;
    width: number;
    height: number;
    mime: "image/png";
  };
}

export interface ActionRequest {
  kind: string;
  [key: string]: unknown;
}

export interface ActionResult {
  ok: true;
  kind: string;
  state: SessionPanelState;
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  nx?: number;
  ny?: number;
  nx2?: number;
  ny2?: number;
  durationMs?: number;
  steps?: number;
  method?: string;
  keycode?: number;
  count?: number;
  rotation?: Rotation | "auto";
  component?: string;
  applied?: FormFactorPresetId | "custom";
  display?: DeviceDisplay;
  trail?: TouchTrailEvent;
}

export interface FormFactorInput {
  preset?: string;
  width?: number;
  height?: number;
  density?: number;
}

export interface FilmstripActionOptions {
  action?: "list" | "get" | "clear" | "capture";
  entryId?: string;
  includeData?: boolean;
  label?: string;
  actor?: OperationActor;
}

export interface AvdActionInput {
  action: string;
  name?: string;
  avdName?: string;
  /** Exact AVD id (`<source>:<hostId>:avd:<name>`); wins over name matching. */
  avdId?: string;
  /** Host owning the AVD (`host` for the server, the bridge id for a Desktop). */
  hostId?: string;
  source?: "server" | "desktop";
  snapshot?: string;
  snapshotName?: string;
  confirm?: boolean;
  headless?: boolean;
  [key: string]: unknown;
}

export interface WirelessActionInput {
  action: string;
  address?: string;
  code?: string;
  [key: string]: unknown;
}

export interface ApkActionInput {
  action: string;
  directory?: string;
  path?: string;
  latest?: boolean;
  launch?: boolean;
  packageName?: string;
  url?: string;
  allowDowngrade?: boolean;
  grantPermissions?: boolean;
  activity?: string;
  [key: string]: unknown;
}

export interface LogcatActionInput {
  action?: string;
  packageName?: string;
  level?: string;
  filter?: string;
  tail?: number;
  buffer?: string;
  [key: string]: unknown;
}

export interface ShellActionInput {
  command: string;
  args?: string[];
}

export interface StreamSettingsPatch {
  width?: number;
  jpegQuality?: number;
  maxFps?: number;
  mode?: "auto" | "mjpeg" | "screencap";
}

export interface StreamSettings {
  width: number;
  jpegQuality: number;
  maxFps: number;
  mode: "auto" | "mjpeg" | "screencap";
}

export interface BridgeCommandPollInput {
  bridgeId: string;
  bridgeToken: string;
  waitMs?: number;
}

export interface BridgeCommandResultInput {
  bridgeId: string;
  bridgeToken: string;
  commandId: string;
  ok: boolean;
  result?: unknown;
  error?: { code?: string; message?: string; mayHaveExecuted?: boolean };
}

export interface BridgeBlobGetInput {
  bridgeId: string;
  bridgeToken: string;
  blobId: string;
  offset: number;
  length: number;
}

export interface BridgeEventInput {
  bridgeId: string;
  bridgeToken: string;
  sessionID?: string;
  deviceSerial?: string;
  kind: string;
  [key: string]: unknown;
}

type ActionOutcome = Partial<Omit<ActionResult, "ok" | "kind" | "state">>;

type ActionKind =
  | "tap"
  | "longpress"
  | "swipe"
  | "scroll"
  | "type"
  | "key"
  | "rotate"
  | "appearance"
  | "launch"
  | "openUrl"
  | "formFactor";

type AvdActionName =
  | "list"
  | "start"
  | "stop"
  | "restart"
  | "wipe"
  | "delete"
  | "snapshot_list"
  | "snapshot_save"
  | "snapshot_load"
  | "snapshot_delete";

type WirelessActionName = "discover" | "list" | "pair" | "connect" | "disconnect";

type ApkActionName = "list" | "install" | "uninstall" | "launch" | "open_url";

type LogcatActionName = "read" | "crash" | "clear";

function isPathInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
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

function requireString(rec: Record<string, unknown>, key: string): string {
  const value = optString(rec, key);
  if (!value) throw new AndroidPanelError("INVALID_ARGUMENT", `${key} is required`);
  return value;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function normalizeDirection(value: unknown): "up" | "down" | "left" | "right" {
  if (typeof value !== "string") {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Direction must be up, down, left, or right");
  }
  const dir = value.trim().toLowerCase();
  if (dir === "up" || dir === "down" || dir === "left" || dir === "right") return dir;
  throw new AndroidPanelError("INVALID_ARGUMENT", "Direction must be up, down, left, or right");
}

function normalizeActionKind(raw: string): ActionKind {
  const key = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  switch (key) {
    case "tap":
    case "click":
      return "tap";
    case "longpress":
      return "longpress";
    case "swipe":
      return "swipe";
    case "scroll":
      return "scroll";
    case "type":
    case "text":
      return "type";
    case "key":
    case "keyevent":
      return "key";
    case "rotate":
      return "rotate";
    case "appearance":
    case "darkmode":
      return "appearance";
    case "launch":
    case "launchapp":
      return "launch";
    case "openurl":
      return "openUrl";
    case "formfactor":
      return "formFactor";
    default:
      throw new AndroidPanelError("INVALID_ARGUMENT", `Unknown Android action: ${raw}`);
  }
}

function normalizeFilmstripActor(actor: OperationActor): "agent" | "human" | "system" {
  if (actor === "agent") return "agent";
  if (actor === "human") return "human";
  return "system";
}

function normalizeAvdAction(raw: string): AvdActionName {
  const key = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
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
      throw new AndroidPanelError("INVALID_ARGUMENT", `Unknown AVD action: ${raw}`);
  }
}

function normalizeWirelessAction(raw: string): WirelessActionName {
  const key = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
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
      throw new AndroidPanelError("INVALID_ARGUMENT", `Unknown wireless action: ${raw}`);
  }
}

function normalizeApkAction(raw: string): ApkActionName {
  const key = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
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
      throw new AndroidPanelError("INVALID_ARGUMENT", `Unknown APK action: ${raw}`);
  }
}

function normalizeLogcatAction(raw: string | undefined): LogcatActionName {
  if (!raw || raw.trim().length === 0) return "read";
  const key = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  switch (key) {
    case "read":
    case "list":
    case "recent":
    case "tail":
    case "dump":
      return "read";
    case "crash":
    case "latestcrash":
      return "crash";
    case "clear":
      return "clear";
    default:
      throw new AndroidPanelError("INVALID_ARGUMENT", `Unknown logcat action: ${raw}`);
  }
}

function normalizeLogcatLevel(level: string | undefined): "V" | "D" | "I" | "W" | "E" | "F" {
  if (!level || level.trim().length === 0) return "V";
  const value = level.trim().toLowerCase();
  if (value === "all" || value === "verbose" || value === "v") return "V";
  if (value === "debug" || value === "d") return "D";
  if (value === "info" || value === "i") return "I";
  if (value === "warn" || value === "warning" || value === "w") return "W";
  if (value === "error" || value === "e") return "E";
  if (value === "fatal" || value === "f") return "F";
  throw new AndroidPanelError("INVALID_ARGUMENT", "Log level must be one of V, D, I, W, E, F");
}

const LOGCAT_LEVEL_RANK: Record<string, number> = { V: 0, D: 1, I: 2, W: 3, E: 4, F: 5 };

/**
 * Validates `command args` with exactly the rules `runAllowlistedShell` applies
 * to server devices (allowlisted subcommands, argument characters, blocked
 * verbs) without running anything, so bridged devices are held to the same list.
 */
async function assertShellAllowed(command: string, args: string[]): Promise<void> {
  const dryRun = {
    shellRaw: async () => ({
      ok: true,
      code: 0,
      exitCode: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: false,
    }),
    assertSuccess: (result: { stdout: string }) => result.stdout,
  } as unknown as Parameters<typeof runAllowlistedShell>[0];
  await runAllowlistedShell(dryRun, "validate-only", command, args);
}

function bridgeLogcatLevel(level: "V" | "D" | "I" | "W" | "E" | "F"): string | undefined {
  if (level === "E" || level === "F") return "error";
  if (level === "W") return "warn";
  if (level === "I") return "info";
  return undefined;
}

function normalizeLogcatBuffer(buffer: string | undefined): "main" | "crash" | "all" | undefined {
  if (!buffer || buffer.trim().length === 0) return undefined;
  const value = buffer.trim().toLowerCase();
  if (value === "main" || value === "crash" || value === "all") return value;
  throw new AndroidPanelError("INVALID_ARGUMENT", "Log buffer must be main, crash or all");
}

function defaultStreamState(maxFps: number): FrameHubState {
  return {
    active: false,
    starting: false,
    targetFps: maxFps,
    fps: 0,
    consecutiveFailures: 0,
  };
}

function isBridgeRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class AndroidService {
  readonly options: ResolvedPluginOptions;
  readonly workspaceDir: string;
  readonly bridgeRegistry: BridgeRegistry;
  readonly registry: DeviceRegistry;
  readonly attachments: AttachmentManager;
  readonly filmstrip: FilmstripStore;
  readonly touchTrail: TouchTrailTracker;
  readonly snapshotStore: SnapshotStore;
  readonly operationQueue: OperationQueue;
  readonly avdManager: AvdManager;

  private readonly emitEvent?: AndroidPanelEventEmitter;
  private readonly streamSettings = new Map<string, StreamSettings>();
  private readonly snapshotNumbers = new Map<string, number>();
  private readonly sessionDirs = new Map<string, string>();
  private readonly pendingFilmstripTimers = new Map<string, NodeJS.Timeout>();
  /** Per-session agent-access preference; survives device switches, cleared on session delete. */
  private readonly agentAccessPref = new Map<string, boolean>();
  private readonly unsubscribeBridgeExpiry: () => void;
  private disposed = false;

  constructor(config: AndroidServiceConfig) {
    this.options = config.options;
    this.workspaceDir = config.workspaceDir || process.cwd();
    this.emitEvent = config.emitEvent;
    this.bridgeRegistry = new BridgeRegistry();
    this.registry = new DeviceRegistry(this.options, this.bridgeRegistry);
    this.avdManager = new AvdManager();
    this.filmstrip = new FilmstripStore({ maxEntries: this.options.filmstrip.maxEntries });
    this.touchTrail = new TouchTrailTracker();
    this.snapshotStore = new SnapshotStore();
    this.operationQueue = new OperationQueue({
      onBusyChange: (_deviceId, sessionID) => {
        void this.emitChanged(sessionID);
      },
    });
    this.attachments = new AttachmentManager({
      options: this.options,
      registry: this.registry,
      avdManager: this.avdManager,
      bridgeRegistry: this.bridgeRegistry,
      filmstrip: this.filmstrip,
      snapshotStore: this.snapshotStore,
      operationQueue: this.operationQueue,
      emitEvent: (name, data) => {
        this.safeEmit(name, data);
      },
      onChanged: (sessionID) => {
        void this.emitChanged(sessionID);
      },
      getAgentAccessPreference: (sessionID) => this.agentAccessPref.get(sessionID),
    });
    this.unsubscribeBridgeExpiry = this.bridgeRegistry.onBridgeExpired((bridgeId) => {
      void this.attachments.onBridgeExpired(bridgeId);
    });
  }

  // -------------------------------------------------------------------------
  // Events / state
  // -------------------------------------------------------------------------

  private safeEmit(name: AndroidPanelEventName, data: Record<string, unknown>): void {
    try {
      const result = this.emitEvent?.(name, data);
      if (result && typeof (result as Promise<void>).catch === "function") {
        void (result as Promise<void>).catch(() => {});
      }
    } catch {
      // Event emission must never break operations.
    }
  }

  private async emitChanged(sessionID: string): Promise<void> {
    if (!sessionID) return;
    try {
      const state = await this.getSessionState(sessionID);
      this.safeEmit("changed", { sessionID, state });
    } catch {
      // State refresh failures must not break operations.
    }
  }

  private emitActivity(
    sessionID: string,
    active: boolean,
    actor: OperationActor,
    action: string,
  ): void {
    this.safeEmit("activity", { sessionID, active, actor, action });
  }

  private getStreamSettings(sessionID: string): StreamSettings {
    const existing = this.streamSettings.get(sessionID);
    if (existing) return { ...existing };
    return {
      width: this.options.stream.width,
      jpegQuality: this.options.stream.jpegQuality,
      maxFps: this.options.stream.localMaxFps,
      mode: this.options.stream.mode,
    };
  }

  async getSessionState(sessionID: string): Promise<SessionPanelState> {
    const tools = await this.registry.getTools();
    const lease = this.attachments.getLease(sessionID);
    const settings = this.getStreamSettings(sessionID);
    const busy = lease ? this.operationQueue.getBusy(lease.deviceId) : null;
    const stream = lease?.hub ? lease.hub.getState() : defaultStreamState(settings.maxFps);
    return {
      sessionID,
      attached: Boolean(lease),
      device: lease?.device ?? null,
      activeFormFactor: lease?.activeFormFactor ?? "native",
      agentAccess: lease?.agentAccess ?? this.agentAccessPref.get(sessionID) ?? true,
      busy,
      stream,
      latestCrash: lease?.latestCrash ?? null,
      filmstripCount: this.filmstrip.count(sessionID),
      tools: {
        adb: tools.adb.runnable,
        emulator: tools.emulator.runnable,
        ffmpeg: tools.ffmpeg.runnable,
        aapt2: tools.aapt2.runnable,
        ...(tools.sdkRoot ? { sdkRoot: tools.sdkRoot } : {}),
      },
      streamSettings: settings,
    };
  }

  async listDevices(
    sessionID: string,
    refresh = false,
  ): Promise<{
    devices: DeviceRecord[];
    avds: AvdRecord[];
    tools: ResolvedTools;
    activeDeviceId: string | null;
  }> {
    const listed = await this.registry.listAll({
      refresh: refresh === true,
      leases: this.attachments.getLeaseMap(),
    });
    const activeDeviceId = this.attachments.getLease(sessionID)?.deviceId ?? null;
    return {
      devices: listed.devices,
      avds: listed.avds,
      tools: listed.tools,
      activeDeviceId,
    };
  }

  // -------------------------------------------------------------------------
  // Attachment lifecycle
  // -------------------------------------------------------------------------

  async attach(
    sessionID: string,
    opts: AttachTarget,
    actor: OperationActor,
    signal?: AbortSignal,
  ): Promise<SessionPanelState> {
    const actionLabel = opts.avdName ? `attach ${opts.avdName}` : "attach";
    this.emitActivity(sessionID, true, actor, actionLabel);
    try {
      const lease = await this.attachments.attach(sessionID, opts, signal);
      if (lease.hub) {
        const settings = this.getStreamSettings(sessionID);
        try {
          await lease.hub.updateSettings(settings);
        } catch {
          // Stream settings are best-effort during attach.
        }
      }
      return await this.getSessionState(sessionID);
    } finally {
      this.emitActivity(sessionID, false, actor, actionLabel);
      await this.emitChanged(sessionID);
    }
  }

  async detach(sessionID: string): Promise<SessionPanelState> {
    this.cancelPendingFilmstrip(sessionID);
    await this.attachments.detach(sessionID);
    this.touchTrail.clear(sessionID);
    await this.emitChanged(sessionID);
    return this.getSessionState(sessionID);
  }

  /**
   * Works attached or not: the preference is kept per session, applied to the
   * current lease and to every later attach (device switches included).
   */
  async setAgentAccess(sessionID: string, enabled: boolean): Promise<SessionPanelState> {
    if (typeof sessionID !== "string" || sessionID.trim().length === 0) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "sessionID is required");
    }
    const value = enabled === true;
    this.agentAccessPref.set(sessionID, value);
    if (this.attachments.getLease(sessionID)) {
      this.attachments.setAgentAccess(sessionID, value);
    }
    await this.emitChanged(sessionID);
    return this.getSessionState(sessionID);
  }

  // -------------------------------------------------------------------------
  // Viewer / stream
  // -------------------------------------------------------------------------

  async viewerOpen(
    sessionID: string,
    viewerId: string,
    preferLocalWs = false,
  ): Promise<{ mode: "local" } | { mode: "ws"; ticket: { url: string; token: string; expiresAt: number } } | { mode: "rpc" }> {
    const lease = this.attachments.requireLease(sessionID);
    this.attachments.noteActivity(sessionID);
    lease.hub?.noteActivity();
    if (lease.device.source === "desktop") {
      return { mode: "local" };
    }
    if (!lease.hub) return { mode: "rpc" };
    if (preferLocalWs && this.options.stream.localWs) {
      try {
        const ticket = await this.attachments.issueWsTicket(sessionID, viewerId);
        return { mode: "ws", ticket };
      } catch {
        // Fall back to RPC long-poll.
      }
    }
    lease.hub.addViewer(viewerId);
    return { mode: "rpc" };
  }

  async viewerHeartbeat(sessionID: string, viewerId: string): Promise<{ ok: true }> {
    const lease = this.attachments.requireLease(sessionID);
    this.attachments.noteActivity(sessionID);
    lease.hub?.heartbeatViewer(viewerId);
    return { ok: true };
  }

  async viewerClose(sessionID: string, viewerId: string): Promise<{ ok: true }> {
    const lease = this.attachments.getLease(sessionID);
    lease?.hub?.removeViewer(viewerId);
    this.attachments.revokeViewer(sessionID, viewerId);
    return { ok: true };
  }

  async pollFrame(
    sessionID: string,
    opts: { viewerId?: string; cursor?: number; waitMs?: number; signal?: AbortSignal } = {},
  ): Promise<FramePollResult> {
    const lease = this.attachments.requireLease(sessionID);
    this.attachments.noteActivity(sessionID);
    lease.hub?.noteActivity();
    if (!lease.hub) {
      return {
        seq: 0,
        unchanged: true,
        stream: defaultStreamState(this.getStreamSettings(sessionID).maxFps),
      };
    }
    return lease.hub.pollFrame(opts);
  }

  // -------------------------------------------------------------------------
  // Safety helpers
  // -------------------------------------------------------------------------

  private assertAgentAccess(lease: SessionLease, actor: OperationActor): void {
    if (actor !== "agent") return;
    if (!lease.agentAccess) {
      throw new AndroidPanelError(
        "AGENT_ACCESS_REVOKED",
        "Agent access is disabled for this device; enable it in the Android panel",
        { details: { deviceId: lease.deviceId } },
      );
    }
  }

  private assertAgentMutation(lease: SessionLease, actor: OperationActor): void {
    this.assertAgentAccess(lease, actor);
    if (actor === "agent") {
      assertAgentDeviceAllowed(
        {
          serial: lease.device.serial,
          protected: lease.device.protected,
          agentPolicy: lease.device.agentPolicy,
        },
        this.options,
        true,
      );
    }
  }

  private assertAgentRead(lease: SessionLease, actor: OperationActor): void {
    this.assertAgentAccess(lease, actor);
  }

  private assertAgentSession(sessionID: string, actor: OperationActor): void {
    if (actor !== "agent") return;
    const lease = this.attachments.getLease(sessionID);
    if (lease) this.assertAgentAccess(lease, actor);
  }

  private async ensureDisplay(lease: SessionLease, signal?: AbortSignal): Promise<DeviceDisplay> {
    if (lease.device.metadata?.display) return lease.device.metadata.display;
    if (lease.device.source === "server") {
      try {
        const metadata = await this.registry.refreshDeviceMetadata(lease.deviceId, signal);
        if (metadata) {
          lease.device = this.registry.applyMetadata(lease.device, metadata);
          return metadata.display;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }
    return computeDeviceDisplay(null, null, 0);
  }

  /**
   * Desktop leases: adopt the latest metadata the owning bridge reported (its
   * heartbeats carry re-probed metadata after rotation and form-factor changes).
   * `display` overrides the display when the bridge returned one directly.
   */
  private refreshDesktopLeaseMetadata(
    lease: SessionLease,
    display?: DeviceDisplay,
  ): DeviceMetadata | undefined {
    if (lease.device.source !== "desktop") return lease.device.metadata;
    try {
      const hostId = lease.bridgeId ?? lease.device.key.hostId;
      const fresh = this.bridgeRegistry
        .listDevices()
        .find(
          (candidate) =>
            candidate.key?.hostId === hostId && candidate.serial === lease.device.serial,
        );
      let metadata: DeviceMetadata | undefined =
        fresh?.metadata && typeof fresh.metadata === "object" ? fresh.metadata : lease.device.metadata;
      if (display && metadata) metadata = { ...metadata, display };
      if (metadata) {
        lease.device = this.registry.applyMetadata(lease.device, metadata);
        if (metadata.display) lease.activeFormFactor = detectActiveFormFactor(metadata.display);
      } else if (display && lease.device.metadata) {
        lease.device.metadata = { ...lease.device.metadata, display };
      }
    } catch {
      // Best effort: stale metadata is corrected by the next heartbeat.
    }
    return lease.device.metadata;
  }

  private async refreshLeaseMetadata(
    lease: SessionLease,
    signal?: AbortSignal,
  ): Promise<DeviceMetadata | undefined> {
    if (lease.device.source === "desktop") return this.refreshDesktopLeaseMetadata(lease);
    if (lease.device.source !== "server") return lease.device.metadata;
    try {
      const metadata = await this.registry.refreshDeviceMetadata(lease.deviceId, signal);
      if (metadata) {
        lease.device = this.registry.applyMetadata(lease.device, metadata);
        lease.activeFormFactor = detectActiveFormFactor(metadata.display);
      }
      return lease.device.metadata;
    } catch (err) {
      if (signal?.aborted) throw err;
      return lease.device.metadata;
    }
  }

  // -------------------------------------------------------------------------
  // Capture helpers
  // -------------------------------------------------------------------------

  private async dispatchBridge(
    lease: SessionLease,
    op: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    deadlineMs = 30_000,
    blob?: { id: string; size: number; filename: string },
  ): Promise<unknown> {
    if (lease.device.source !== "desktop") {
      throw new AndroidPanelError(
        "COMMAND_FAILED",
        "Bridge dispatch requested for a non-desktop device",
      );
    }
    const bridgeId = lease.bridgeId ?? lease.device.key.hostId;
    return this.bridgeRegistry.dispatchCommand(
      bridgeId,
      {
        sessionID: lease.sessionID,
        deviceSerial: lease.device.serial,
        op,
        args,
        ...(blob ? { blob } : {}),
        deadlineMs,
      },
      signal,
    );
  }

  private parseBridgePng(result: unknown): { png: Buffer; width: number; height: number } {
    const rec = asRecord(result);
    const frame = isBridgeRecord(rec.frame) ? rec.frame : rec;
    const b64 =
      typeof result === "string"
        ? result
        : typeof frame.dataBase64 === "string"
          ? frame.dataBase64
          : typeof rec.dataBase64 === "string"
            ? rec.dataBase64
            : typeof frame.base64 === "string"
              ? frame.base64
              : "";
    if (!b64) {
      throw new AndroidPanelError("COMMAND_FAILED", "Bridge screenshot returned no image data");
    }
    let png: Buffer = Buffer.from(b64, "base64");
    if (png.length === 0) {
      throw new AndroidPanelError("COMMAND_FAILED", "Bridge screenshot returned empty image data");
    }
    const extracted = extractPng(png);
    if (extracted) png = extracted.png;
    const width =
      typeof frame.width === "number" && frame.width > 0
        ? frame.width
        : extracted?.width ?? 0;
    const height =
      typeof frame.height === "number" && frame.height > 0
        ? frame.height
        : extracted?.height ?? 0;
    if (width <= 0 || height <= 0) {
      throw new AndroidPanelError("COMMAND_FAILED", "Bridge screenshot returned invalid dimensions");
    }
    return { png, width, height };
  }

  private async capturePngForLease(
    lease: SessionLease,
    signal?: AbortSignal,
  ): Promise<{ png: Buffer; width: number; height: number }> {
    if (lease.device.source === "desktop") {
      const result = await this.dispatchBridge(
        lease,
        "screenshot",
        { serial: lease.device.serial },
        signal,
        25_000,
      );
      return this.parseBridgePng(result);
    }
    const adb = await this.registry.getAdbClient();
    return captureDisplayScreenshot(adb, lease.device, signal);
  }

  private recordFilmstripEntry(
    lease: SessionLease,
    input: {
      action: string;
      label: string;
      actor: "agent" | "human" | "system";
      mime: "image/jpeg" | "image/png";
      bytes: Buffer;
      width: number;
      height: number;
      foreground?: string;
      crashSummary?: string;
    },
  ): FilmstripEntry {
    return this.filmstrip.record({
      sessionID: lease.sessionID,
      deviceId: lease.deviceId,
      action: input.action,
      label: input.label,
      actor: input.actor,
      capturedAt: Date.now(),
      mime: input.mime,
      dataBase64: input.bytes.toString("base64"),
      width: input.width,
      height: input.height,
      ...(input.foreground ? { foreground: input.foreground } : {}),
      ...(input.crashSummary ? { crashSummary: input.crashSummary } : {}),
    });
  }

  private emitFilmstrip(sessionID: string, entry: FilmstripEntry): void {
    // Events carry metadata and the id only; viewers fetch image data on demand.
    this.safeEmit("filmstrip", {
      sessionID,
      count: this.filmstrip.count(sessionID),
      latest: filmstripEventEntry(entry),
    });
  }

  private cancelPendingFilmstrip(sessionID: string): void {
    const timer = this.pendingFilmstripTimers.get(sessionID);
    if (timer) {
      clearTimeout(timer);
      this.pendingFilmstripTimers.delete(sessionID);
    }
  }

  private scheduleActionFilmstrip(
    lease: SessionLease,
    input: {
      action: string;
      label: string;
      actor: "agent" | "human" | "system";
      foreground?: string;
    },
  ): void {
    if (!this.options.filmstrip.enabled || this.disposed) return;
    const hub = lease.hub;
    const hubState = hub?.getState();
    if (hub && (hubState?.active || hubState?.starting)) {
      // The live stream is running: record the first frame showing the result of
      // the action instead of competing with the stream for another screencap.
      // An unchanged screen publishes no new frame (dedup), so the timeout falls
      // back to the latest frame, which then already shows the result.
      const beforeSeq = hub.getLatestFrame()?.seq ?? 0;
      let done = false;
      let unsubscribe: () => void = () => {};
      let timer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        unsubscribe();
        if (timer) clearTimeout(timer);
        if (this.disposed) return;
        if (this.attachments.getLease(lease.sessionID)?.leaseId !== lease.leaseId) return;
        const frame = hub.getLatestFrame();
        if (!frame) {
          void this.captureAndRecordFilmstrip(lease, input);
          return;
        }
        const entry = this.recordFilmstripEntry(lease, {
          action: input.action,
          label: input.label,
          actor: input.actor,
          mime: frame.mime,
          bytes: frame.bytes,
          width: frame.width,
          height: frame.height,
          ...(input.foreground ? { foreground: input.foreground } : {}),
        });
        this.emitFilmstrip(lease.sessionID, entry);
      };
      unsubscribe = hub.subscribeFrames((frame) => {
        if (frame.seq > beforeSeq) finish();
      });
      if (!done) {
        timer = setTimeout(finish, 1200);
        timer.unref?.();
      }
      return;
    }
    const latest = hub?.getLatestFrame();
    if (latest && Date.now() - latest.capturedAt <= 2500) {
      const entry = this.recordFilmstripEntry(lease, {
        action: input.action,
        label: input.label,
        actor: input.actor,
        mime: latest.mime,
        bytes: latest.bytes,
        width: latest.width,
        height: latest.height,
        ...(input.foreground ? { foreground: input.foreground } : {}),
      });
      this.emitFilmstrip(lease.sessionID, entry);
      return;
    }
    if (lease.device.source === "desktop") {
      // Give an immediately following operation priority over the background
      // bridge screenshot, and coalesce rapid actions on the same session.
      this.cancelPendingFilmstrip(lease.sessionID);
      const timer = setTimeout(() => {
        this.pendingFilmstripTimers.delete(lease.sessionID);
        if (this.disposed) return;
        if (this.attachments.getLease(lease.sessionID)?.leaseId !== lease.leaseId) return;
        void this.captureAndRecordFilmstrip(lease, input);
      }, 50);
      timer.unref?.();
      this.pendingFilmstripTimers.set(lease.sessionID, timer);
      return;
    }
    void this.captureAndRecordFilmstrip(lease, input);
  }

  private async captureAndRecordFilmstrip(
    lease: SessionLease,
    input: {
      action: string;
      label: string;
      actor: "agent" | "human" | "system";
      foreground?: string;
    },
  ): Promise<void> {
    try {
      if (this.disposed) return;
      if (this.attachments.getLease(lease.sessionID)?.leaseId !== lease.leaseId) return;
      const shot = await this.capturePngForLease(lease);
      if (this.disposed) return;
      if (this.attachments.getLease(lease.sessionID)?.leaseId !== lease.leaseId) return;
      const foreground =
        input.foreground ??
        lease.device.metadata?.foreground?.component ??
        lease.device.metadata?.foreground?.packageName;
      const entry = this.recordFilmstripEntry(lease, {
        action: input.action,
        label: input.label,
        actor: input.actor,
        mime: "image/png",
        bytes: shot.png,
        width: shot.width,
        height: shot.height,
        ...(foreground ? { foreground } : {}),
      });
      this.emitFilmstrip(lease.sessionID, entry);
    } catch {
      // Filmstrip capture is best-effort and must not block actions.
    }
  }

  async takeScreenshot(
    sessionID: string,
    actor: OperationActor,
    opts: { recordFilmstrip?: boolean; label?: string; signal?: AbortSignal } = {},
  ): Promise<ScreenshotResult> {
    this.cancelPendingFilmstrip(sessionID);
    const lease = this.attachments.requireLease(sessionID);
    this.assertAgentRead(lease, actor);
    this.attachments.noteActivity(sessionID);
    lease.hub?.noteActivity();
    const shot = await this.capturePngForLease(lease, opts.signal);
    const foreground =
      lease.device.metadata?.foreground?.component ??
      lease.device.metadata?.foreground?.packageName;
    const result: ScreenshotResult = {
      png: shot.png,
      base64: shot.png.toString("base64"),
      width: shot.width,
      height: shot.height,
      deviceName: lease.device.name,
      serial: lease.device.serial,
      ...(foreground ? { foreground } : {}),
    };
    if (opts.recordFilmstrip === true) {
      const entry = this.recordFilmstripEntry(lease, {
        action: "screenshot",
        label: opts.label ?? "Screenshot",
        actor: normalizeFilmstripActor(actor),
        mime: "image/png",
        bytes: shot.png,
        width: shot.width,
        height: shot.height,
        ...(foreground ? { foreground } : {}),
      });
      this.emitFilmstrip(sessionID, entry);
    }
    return result;
  }

  async takeSnapshot(
    sessionID: string,
    actor: OperationActor,
    opts: { limit?: number; screenshot?: boolean; signal?: AbortSignal } = {},
  ): Promise<SnapshotResult> {
    this.cancelPendingFilmstrip(sessionID);
    const lease = this.attachments.requireLease(sessionID);
    this.assertAgentRead(lease, actor);
    this.attachments.noteActivity(sessionID);
    lease.hub?.noteActivity();
    const display = await this.ensureDisplay(lease, opts.signal);
    const snapshotNumber = (this.snapshotNumbers.get(sessionID) ?? 0) + 1;
    this.snapshotNumbers.set(sessionID, snapshotNumber);
    const snapshotId = `snap_${randomUUID()}`;
    const capturedAt = Date.now();
    const foreground =
      lease.device.metadata?.foreground?.component ??
      lease.device.metadata?.foreground?.packageName;

    let marks: UiMark[] = [];
    let degraded: { reason: string; foreground?: string } | undefined;
    let rawBytes = 0;

    if (lease.device.source === "desktop") {
      try {
        const res = await this.dispatchBridge(
          lease,
          "snapshot",
          { serial: lease.device.serial },
          opts.signal,
          25_000,
        );
        const rec = asRecord(res);
        const xml =
          typeof res === "string"
            ? res
            : typeof rec.xml === "string"
              ? rec.xml
              : typeof rec.text === "string"
                ? rec.text
                : "";
        if (!xml) {
          throw new AndroidPanelError("COMMAND_FAILED", "Bridge snapshot returned no UI hierarchy");
        }
        const nodes = parseUiHierarchyXml(xml);
        marks = buildUiMarks(nodes, display);
        rawBytes = Buffer.byteLength(xml, "utf8");
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        if (err instanceof AndroidPanelError && err.code === "OPERATION_CANCELLED") throw err;
        degraded = {
          reason: err instanceof Error ? err.message : String(err),
          ...(foreground ? { foreground } : {}),
        };
      }
    } else {
      try {
        const adb = await this.registry.getAdbClient();
        const dump = await dumpUiHierarchyXml(adb, lease.device.serial, opts.signal);
        if (dump.ok) {
          const nodes = parseUiHierarchyXml(dump.xml);
          marks = buildUiMarks(nodes, display);
          rawBytes = Buffer.byteLength(dump.xml, "utf8");
        } else {
          degraded = {
            reason: dump.reason,
            ...(foreground ? { foreground } : {}),
          };
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        if (err instanceof AndroidPanelError && err.code === "OPERATION_CANCELLED") throw err;
        degraded = {
          reason: err instanceof Error ? err.message : String(err),
          ...(foreground ? { foreground } : {}),
        };
      }
    }

    let text = formatUiSnapshot({
      deviceName: lease.device.name,
      serial: lease.device.serial,
      display,
      ...(foreground ? { foreground } : {}),
      snapshotNumber,
      marks,
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    });
    if (degraded) text = `${text}\nUI hierarchy unavailable: ${degraded.reason}`;

    const cache: SnapshotCache = {
      snapshotId,
      deviceId: lease.deviceId,
      sessionID,
      capturedAt,
      display,
      rotation: display.rotation,
      ...(foreground ? { foreground } : {}),
      marks: new Map(marks.map((mark) => [mark.label, mark])),
      text,
      rawBytes,
      ...(degraded ? { degraded } : {}),
    };
    this.snapshotStore.save(cache);

    let png: Buffer | undefined;
    let base64: string | undefined;
    let screenshot: SnapshotResult["screenshot"];
    if (opts.screenshot === true) {
      const shot = await this.capturePngForLease(lease, opts.signal);
      png = shot.png;
      base64 = shot.png.toString("base64");
      screenshot = {
        png: shot.png,
        base64,
        width: shot.width,
        height: shot.height,
        mime: "image/png",
      };
    }

    return {
      snapshotId,
      snapshotNumber,
      text,
      marks,
      display,
      ...(foreground ? { foreground } : {}),
      ...(degraded ? { degraded } : {}),
      ...(png ? { png } : {}),
      ...(base64 ? { base64 } : {}),
      ...(screenshot ? { screenshot } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  async performAction(
    sessionID: string,
    actor: OperationActor,
    action: ActionRequest,
    signal?: AbortSignal,
  ): Promise<ActionResult> {
    const rawKind = typeof action.kind === "string" ? action.kind : "";
    const kind = normalizeActionKind(rawKind);
    this.cancelPendingFilmstrip(sessionID);
    const lease = this.attachments.requireLease(sessionID);
    this.assertAgentMutation(lease, actor);
    this.attachments.noteActivity(sessionID);
    lease.hub?.noteActivity();
    const actionLabel = kind === "openUrl" ? "openUrl" : kind;

    const outcome = await this.operationQueue.enqueue<ActionOutcome>({
      deviceId: lease.deviceId,
      sessionID,
      actor,
      action: actionLabel,
      timeoutMs: kind === "type" ? 120_000 : 60_000,
      signal,
      run: async (opSignal) => {
        const current = this.attachments.getLease(sessionID);
        if (!current || current.leaseId !== lease.leaseId) {
          throw new AndroidPanelError(
            "DEVICE_NOT_ATTACHED",
            "No Android device is attached to this session",
          );
        }
        this.assertAgentMutation(current, actor);
        this.emitActivity(sessionID, true, actor, actionLabel);
        try {
          return await this.runAction(current, actor, kind, action, opSignal);
        } finally {
          this.emitActivity(sessionID, false, actor, actionLabel);
        }
      },
    });
    const state = await this.getSessionState(sessionID);
    await this.emitChanged(sessionID);
    return { ok: true, kind, state, ...outcome };
  }

  private async runAction(
    lease: SessionLease,
    actor: OperationActor,
    kind: ActionKind,
    action: ActionRequest,
    signal: AbortSignal,
  ): Promise<ActionOutcome> {
    const display = await this.ensureDisplay(lease, signal);
    const sessionID = lease.sessionID;
    const foreground =
      lease.device.metadata?.foreground?.component ??
      lease.device.metadata?.foreground?.packageName;

    const invalidateSnapshots = () => {
      this.snapshotStore.invalidateSession(sessionID);
      this.snapshotStore.invalidateDevice(lease.deviceId);
    };

    if (kind === "tap" || kind === "longpress") {
      let x: number;
      let y: number;
      let labelText: string | undefined;

      if (action.label !== undefined) {
        const labelNumber =
          typeof action.label === "number"
            ? action.label
            : Number.parseInt(String(action.label), 10);
        const mark = this.snapshotStore.resolveLabel(sessionID, lease.deviceId, labelNumber);
        x = mark.center.x;
        y = mark.center.y;
        labelText = `[${mark.label}] ${mark.node.text || mark.node.desc || mark.role}`.trim();
      } else if (typeof action.text === "string" && action.text.trim().length > 0) {
        const mark = this.snapshotStore.resolveText(sessionID, lease.deviceId, action.text);
        x = mark.center.x;
        y = mark.center.y;
        labelText = action.text.trim();
      } else if (typeof action.nx === "number" || typeof action.ny === "number") {
        const nx = typeof action.nx === "number" && Number.isFinite(action.nx) ? action.nx : 0.5;
        const ny = typeof action.ny === "number" && Number.isFinite(action.ny) ? action.ny : 0.5;
        x = Math.round(clamp01(nx) * display.width);
        y = Math.round(clamp01(ny) * display.height);
      } else if (typeof action.x === "number" || typeof action.y === "number") {
        x = typeof action.x === "number" && Number.isFinite(action.x) ? Math.round(action.x) : 0;
        y = typeof action.y === "number" && Number.isFinite(action.y) ? Math.round(action.y) : 0;
      } else {
        throw new AndroidPanelError(
          "INVALID_ARGUMENT",
          "Tap requires label, text, x/y, or nx/ny",
        );
      }

      let durationMs: number | undefined;
      if (typeof action.durationMs === "number" && Number.isFinite(action.durationMs)) {
        durationMs = Math.max(0, Math.round(action.durationMs));
      }
      if (kind === "longpress" && durationMs === undefined) durationMs = 650;

      invalidateSnapshots();
      if (lease.device.source === "desktop") {
        const op = durationMs !== undefined && durationMs >= 400 ? "longpress" : "tap";
        await this.dispatchBridge(
          lease,
          op,
          { x, y, ...(durationMs !== undefined ? { durationMs } : {}) },
          signal,
        );
      } else {
        const adb = await this.registry.getAdbClient();
        await tap(adb, lease.device.serial, x, y, {
          ...(durationMs !== undefined ? { durationMs } : {}),
          signal,
        });
      }

      const nx = clamp01(display.width > 0 ? x / display.width : 0.5);
      const ny = clamp01(display.height > 0 ? y / display.height : 0.5);
      const trail = this.touchTrail.record({
        sessionID,
        deviceId: lease.deviceId,
        kind: durationMs !== undefined && durationMs >= 400 ? "long-press" : "tap",
        actor: actor === "agent" ? "agent" : "human",
        nx,
        ny,
        ...(labelText ? { label: labelText } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      this.safeEmit("touch", { sessionID, trail });
      this.scheduleActionFilmstrip(lease, {
        action: "tap",
        label: labelText ?? (kind === "longpress" ? "Long press" : "Tap"),
        actor: normalizeFilmstripActor(actor),
        ...(foreground ? { foreground } : {}),
      });
      return {
        x,
        y,
        ...(durationMs !== undefined ? { durationMs } : {}),
        trail,
      };
    }

    if (kind === "swipe") {
      let x1: number;
      let y1: number;
      let x2: number;
      let y2: number;
      const hasCoords =
        action.x1 !== undefined ||
        action.y1 !== undefined ||
        action.x2 !== undefined ||
        action.y2 !== undefined ||
        action.nx1 !== undefined ||
        action.ny1 !== undefined ||
        action.nx2 !== undefined ||
        action.ny2 !== undefined;

      if (
        !hasCoords &&
        typeof action.direction === "string" &&
        action.direction.trim().length > 0
      ) {
        const direction = normalizeDirection(action.direction);
        const width = display.width;
        const height = display.height;
        const cx = Math.round(width / 2);
        const cy = Math.round(height / 2);
        const distance =
          typeof action.distance === "number" && Number.isFinite(action.distance) && action.distance > 0
            ? action.distance
            : undefined;
        const halfV =
          distance !== undefined
            ? Math.max(1, Math.min(height, Math.round(distance))) / 2
            : height * 0.3;
        const halfH =
          distance !== undefined
            ? Math.max(1, Math.min(width, Math.round(distance))) / 2
            : width * 0.3;
        switch (direction) {
          case "up":
            x1 = cx;
            y1 = Math.round(cy + halfV);
            x2 = cx;
            y2 = Math.round(cy - halfV);
            break;
          case "down":
            x1 = cx;
            y1 = Math.round(cy - halfV);
            x2 = cx;
            y2 = Math.round(cy + halfV);
            break;
          case "left":
            x1 = Math.round(cx + halfH);
            y1 = cy;
            x2 = Math.round(cx - halfH);
            y2 = cy;
            break;
          default:
            x1 = Math.round(cx - halfH);
            y1 = cy;
            x2 = Math.round(cx + halfH);
            y2 = cy;
            break;
        }
      } else if (
        action.nx1 !== undefined ||
        action.ny1 !== undefined ||
        action.nx2 !== undefined ||
        action.ny2 !== undefined
      ) {
        const nx1 = typeof action.nx1 === "number" && Number.isFinite(action.nx1) ? action.nx1 : 0.5;
        const ny1 = typeof action.ny1 === "number" && Number.isFinite(action.ny1) ? action.ny1 : 0.5;
        const nx2 = typeof action.nx2 === "number" && Number.isFinite(action.nx2) ? action.nx2 : 0.5;
        const ny2 = typeof action.ny2 === "number" && Number.isFinite(action.ny2) ? action.ny2 : 0.5;
        x1 = Math.round(clamp01(nx1) * display.width);
        y1 = Math.round(clamp01(ny1) * display.height);
        x2 = Math.round(clamp01(nx2) * display.width);
        y2 = Math.round(clamp01(ny2) * display.height);
      } else if (
        typeof action.x1 === "number" &&
        typeof action.y1 === "number" &&
        typeof action.x2 === "number" &&
        typeof action.y2 === "number"
      ) {
        x1 = Math.round(action.x1);
        y1 = Math.round(action.y1);
        x2 = Math.round(action.x2);
        y2 = Math.round(action.y2);
      } else {
        throw new AndroidPanelError(
          "INVALID_ARGUMENT",
          "Swipe requires x1/y1/x2/y2, nx1/ny1/nx2/ny2, or direction",
        );
      }

      const durationMs =
        typeof action.durationMs === "number" && Number.isFinite(action.durationMs)
          ? Math.max(1, Math.min(10_000, Math.round(action.durationMs)))
          : 300;
      const maxX = Math.max(0, display.width - 1);
      const maxY = Math.max(0, display.height - 1);
      x1 = Math.max(0, Math.min(maxX, x1));
      y1 = Math.max(0, Math.min(maxY, y1));
      x2 = Math.max(0, Math.min(maxX, x2));
      y2 = Math.max(0, Math.min(maxY, y2));

      invalidateSnapshots();
      if (lease.device.source === "desktop") {
        await this.dispatchBridge(
          lease,
          "swipe",
          { x1, y1, x2, y2, durationMs },
          signal,
        );
      } else {
        const adb = await this.registry.getAdbClient();
        await swipe(adb, lease.device.serial, x1, y1, x2, y2, { durationMs, signal });
      }

      const nx = clamp01(display.width > 0 ? x1 / display.width : 0.5);
      const ny = clamp01(display.height > 0 ? y1 / display.height : 0.5);
      const nx2 = clamp01(display.width > 0 ? x2 / display.width : 0.5);
      const ny2 = clamp01(display.height > 0 ? y2 / display.height : 0.5);
      const trail = this.touchTrail.record({
        sessionID,
        deviceId: lease.deviceId,
        kind: "swipe",
        actor: actor === "agent" ? "agent" : "human",
        nx,
        ny,
        nx2,
        ny2,
        durationMs,
      });
      this.safeEmit("touch", { sessionID, trail });
      this.scheduleActionFilmstrip(lease, {
        action: "swipe",
        label: "Swipe",
        actor: normalizeFilmstripActor(actor),
        ...(foreground ? { foreground } : {}),
      });
      return { x1, y1, x2, y2, nx, ny, nx2, ny2, durationMs, trail };
    }

    if (kind === "scroll") {
      const direction = normalizeDirection(action.direction);
      const steps =
        typeof action.steps === "number" && Number.isFinite(action.steps)
          ? Math.max(1, Math.min(50, Math.round(action.steps)))
          : 1;
      const distance =
        typeof action.distance === "number" &&
        Number.isFinite(action.distance) &&
        action.distance > 0
          ? Math.round(action.distance)
          : undefined;
      const durationMs =
        typeof action.durationMs === "number" && Number.isFinite(action.durationMs)
          ? Math.max(1, Math.min(10_000, Math.round(action.durationMs)))
          : 300;

      invalidateSnapshots();
      let plan: { x1: number; y1: number; x2: number; y2: number };
      if (lease.device.source === "desktop") {
        plan = planScrollSwipe(display, direction, distance);
        for (let i = 0; i < steps; i += 1) {
          if (signal.aborted) {
            throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
          }
          await this.dispatchBridge(
            lease,
            "scroll",
            {
              direction,
              ...(distance !== undefined ? { amount: distance } : {}),
              durationMs,
            },
            signal,
          );
        }
      } else {
        const adb = await this.registry.getAdbClient();
        const res = await scroll(adb, lease.device.serial, display, direction, {
          steps,
          ...(distance !== undefined ? { distance } : {}),
          durationMs,
          signal,
        });
        plan = { x1: res.x1, y1: res.y1, x2: res.x2, y2: res.y2 };
      }

      const nx = clamp01(display.width > 0 ? plan.x1 / display.width : 0.5);
      const ny = clamp01(display.height > 0 ? plan.y1 / display.height : 0.5);
      const nx2 = clamp01(display.width > 0 ? plan.x2 / display.width : 0.5);
      const ny2 = clamp01(display.height > 0 ? plan.y2 / display.height : 0.5);
      const trail = this.touchTrail.record({
        sessionID,
        deviceId: lease.deviceId,
        kind: "swipe",
        actor: actor === "agent" ? "agent" : "human",
        nx,
        ny,
        nx2,
        ny2,
        durationMs,
        label: `scroll ${direction}`,
      });
      this.safeEmit("touch", { sessionID, trail });
      return {
        x1: plan.x1,
        y1: plan.y1,
        x2: plan.x2,
        y2: plan.y2,
        nx,
        ny,
        nx2,
        ny2,
        durationMs,
        steps,
        trail,
      };
    }

    if (kind === "type") {
      const text =
        typeof action.text === "string"
          ? action.text
          : typeof action.value === "string"
            ? action.value
            : "";
      const clear = action.clear === true;
      const commit = action.commit === true;
      invalidateSnapshots();
      let method: string;
      if (lease.device.source === "desktop") {
        await this.dispatchBridge(
          lease,
          "type",
          { text, clear, commit },
          signal,
          60_000,
        );
        if (commit) {
          await this.dispatchBridge(lease, "key", { key: "enter" }, signal);
        }
        method = "bridge";
      } else {
        const adb = await this.registry.getAdbClient();
        const res = await typeText(adb, lease.device.serial, text, {
          clear,
          commit,
          signal,
        });
        method = res.method;
      }
      return { method };
    }

    if (kind === "key") {
      const keyValue =
        action.key !== undefined
          ? action.key
          : action.keycode !== undefined
            ? action.keycode
            : action.name;
      if (keyValue === undefined || keyValue === null || String(keyValue).trim().length === 0) {
        throw new AndroidPanelError("INVALID_ARGUMENT", "Key must be a key name or keycode");
      }
      const requestedCount =
        typeof action.count === "number" && Number.isFinite(action.count)
          ? Math.max(1, Math.min(100, Math.round(action.count)))
          : 1;
      invalidateSnapshots();
      let keycode: number | undefined;
      let count = requestedCount;
      if (lease.device.source === "desktop") {
        for (let i = 0; i < requestedCount; i += 1) {
          if (signal.aborted) {
            throw new AndroidPanelError("OPERATION_CANCELLED", "Operation cancelled");
          }
          await this.dispatchBridge(lease, "key", { key: String(keyValue) }, signal);
        }
      } else {
        const adb = await this.registry.getAdbClient();
        const res = await pressKey(
          adb,
          lease.device.serial,
          typeof keyValue === "number" ? keyValue : String(keyValue),
          { count: requestedCount, signal },
        );
        keycode = res.keycode;
        count = res.count;
      }
      const trail = this.touchTrail.record({
        sessionID,
        deviceId: lease.deviceId,
        kind: "key",
        actor: actor === "agent" ? "agent" : "human",
        nx: 0.5,
        ny: 0.5,
        label: String(keyValue),
      });
      this.safeEmit("touch", { sessionID, trail });
      return {
        ...(keycode !== undefined ? { keycode } : {}),
        count,
        trail,
      };
    }

    if (kind === "rotate") {
      const direction =
        action.direction === "left" || action.direction === "right"
          ? action.direction
          : undefined;
      const orientation =
        action.orientation === "portrait" ||
        action.orientation === "landscape" ||
        action.orientation === "auto"
          ? action.orientation
          : undefined;
      if (!direction && !orientation) {
        throw new AndroidPanelError(
          "INVALID_ARGUMENT",
          "Rotate requires direction (left/right) or orientation (portrait/landscape/auto)",
        );
      }
      invalidateSnapshots();
      const knownRotation = lease.device.metadata?.display?.rotation;
      const currentRotation: Rotation | undefined =
        knownRotation === 0 || knownRotation === 1 || knownRotation === 2 || knownRotation === 3
          ? knownRotation
          : undefined;
      let rotation: Rotation | "auto";
      if (lease.device.source === "desktop") {
        const bridgeDirection =
          direction ??
          (orientation === "landscape" ? "right" : orientation === "portrait" ? "left" : "right");
        await this.dispatchBridge(
          lease,
          "rotate",
          {
            direction: bridgeDirection,
            ...(orientation ? { orientation } : {}),
          },
          signal,
        );
        rotation =
          orientation === "auto"
            ? "auto"
            : orientation === "landscape"
              ? 1
              : orientation === "portrait"
                ? 0
                : (((currentRotation ?? 0) + (bridgeDirection === "right" ? 1 : 3)) % 4) as Rotation;
        // The bridge re-probes metadata after rotating; take what it reported.
        this.refreshDesktopLeaseMetadata(lease);
      } else {
        const adb = await this.registry.getAdbClient();
        const res = await setRotation(
          adb,
          lease.device.serial,
          {
            ...(direction ? { direction } : {}),
            ...(orientation ? { orientation } : {}),
            ...(currentRotation !== undefined ? { currentRotation } : {}),
          },
          signal,
        );
        rotation = res.rotation;
        await this.refreshLeaseMetadata(lease, signal);
      }
      this.scheduleActionFilmstrip(lease, {
        action: "rotate",
        label: `Rotate ${direction ?? orientation ?? ""}`.trim(),
        actor: normalizeFilmstripActor(actor),
        ...(foreground ? { foreground } : {}),
      });
      return { rotation };
    }

    if (kind === "appearance") {
      let resolved: "dark" | "light";
      const requested =
        typeof action.mode === "string"
          ? action.mode.trim().toLowerCase()
          : typeof action.dark === "boolean"
            ? action.dark
              ? "dark"
              : "light"
            : "toggle";
      if (requested === "dark" || requested === "light") {
        resolved = requested;
      } else if (requested === "toggle" || requested === "auto") {
        const current = lease.device.metadata?.darkMode;
        resolved = current === true ? "light" : "dark";
      } else {
        throw new AndroidPanelError(
          "INVALID_ARGUMENT",
          "Appearance mode must be dark, light, or toggle",
        );
      }
      invalidateSnapshots();
      if (lease.device.source === "desktop") {
        await this.dispatchBridge(lease, "appearance", { mode: resolved }, signal);
      } else {
        const adb = await this.registry.getAdbClient();
        await setAppearance(adb, lease.device.serial, resolved, signal);
      }
      if (lease.device.metadata) {
        lease.device.metadata.darkMode = resolved === "dark";
      }
      return { method: resolved };
    }

    if (kind === "launch") {
      const packageName =
        typeof action.packageName === "string"
          ? action.packageName
          : typeof action.package === "string"
            ? action.package
            : "";
      validatePackageName(packageName);
      invalidateSnapshots();
      let component: string | undefined;
      if (lease.device.source === "desktop") {
        await this.dispatchBridge(lease, "launch", { packageName }, signal);
        if (lease.device.metadata) {
          lease.device.metadata.foreground = { packageName };
        }
      } else {
        const adb = await this.registry.getAdbClient();
        const res = await launchApp(adb, lease.device.serial, packageName, {
          ...(typeof action.activity === "string" ? { activity: action.activity } : {}),
          signal,
        });
        component = res.component;
        await this.refreshLeaseMetadata(lease, signal);
      }
      this.scheduleActionFilmstrip(lease, {
        action: "launch",
        label: `Launch ${packageName}`,
        actor: normalizeFilmstripActor(actor),
        foreground: packageName,
      });
      return { ...(component ? { component } : {}) };
    }

    if (kind === "openUrl") {
      const url = typeof action.url === "string" ? action.url : "";
      validateUrl(url);
      invalidateSnapshots();
      if (lease.device.source === "desktop") {
        await this.dispatchBridge(lease, "openurl", { url }, signal);
      } else {
        const adb = await this.registry.getAdbClient();
        await openUrl(adb, lease.device.serial, url, signal);
      }
      return {};
    }

    // formFactor
    const input: FormFactorInput = {
      ...(typeof action.preset === "string" ? { preset: action.preset } : {}),
      ...(typeof action.width === "number" ? { width: action.width } : {}),
      ...(typeof action.height === "number" ? { height: action.height } : {}),
      ...(typeof action.density === "number" ? { density: action.density } : {}),
    };
    const applied = await this.applyFormFactorCore(lease, actor, input, signal);
    return applied;
  }

  private validateFormFactorInput(input: FormFactorInput): void {
    if (input.preset !== undefined && input.preset.trim().toLowerCase() !== "custom") {
      const preset = resolveFormFactorPreset(input.preset);
      if (!preset) {
        throw new AndroidPanelError(
          "INVALID_ARGUMENT",
          `Unknown form factor preset: ${String(input.preset)}`,
        );
      }
      return;
    }
    const validateNumber = (value: unknown, label: string, min: number, max: number): number => {
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        !Number.isInteger(value) ||
        value < min ||
        value > max
      ) {
        throw new AndroidPanelError(
          "INVALID_ARGUMENT",
          `${label} must be an integer between ${min} and ${max}`,
        );
      }
      return value;
    };
    validateNumber(input.width, "width", 320, 3840);
    validateNumber(input.height, "height", 320, 3840);
    if (input.density !== undefined) {
      validateNumber(input.density, "density", 120, 640);
    }
  }

  private updateDesktopDisplayForFormFactor(
    lease: SessionLease,
    applied: FormFactorPresetId | "custom",
    input: FormFactorInput,
  ): DeviceDisplay | undefined {
    const current = lease.device.metadata?.display;
    if (!current) return undefined;
    if (applied === "native") {
      return computeDeviceDisplay(
        { physicalWidth: current.physicalWidth, physicalHeight: current.physicalHeight },
        { physicalDensity: current.physicalDensity ?? current.density },
        current.rotation,
      );
    }
    const preset = applied !== "custom" ? resolveFormFactorPreset(applied) : undefined;
    const width = preset?.width ?? input.width;
    const height = preset?.height ?? input.height;
    const density = preset?.density ?? input.density ?? current.density;
    if (
      typeof width !== "number" ||
      typeof height !== "number" ||
      typeof density !== "number"
    ) {
      return undefined;
    }
    return computeDeviceDisplay(
      {
        physicalWidth: current.physicalWidth,
        physicalHeight: current.physicalHeight,
        overrideWidth: width,
        overrideHeight: height,
      },
      {
        physicalDensity: current.physicalDensity ?? density,
        overrideDensity: density,
      },
      current.rotation,
    );
  }

  private async applyFormFactorCore(
    lease: SessionLease,
    actor: OperationActor,
    input: FormFactorInput,
    signal?: AbortSignal,
  ): Promise<ActionOutcome> {
    this.validateFormFactorInput(input);
    this.snapshotStore.invalidateSession(lease.sessionID);
    this.snapshotStore.invalidateDevice(lease.deviceId);

    let applied: FormFactorPresetId | "custom";
    let display: DeviceDisplay | undefined;

    if (lease.device.source === "desktop") {
      const presetId =
        input.preset !== undefined && input.preset.trim().toLowerCase() !== "custom"
          ? input.preset
          : undefined;
      const args: Record<string, unknown> = {};
      if (presetId !== undefined) args.preset = presetId;
      else {
        args.width = input.width;
        args.height = input.height;
        if (input.density !== undefined) args.density = input.density;
      }
      const bridgeResult = asRecord(
        await this.dispatchBridge(lease, "formfactor", args, signal, 30_000),
      );
      const preset = presetId !== undefined ? resolveFormFactorPreset(presetId) : undefined;
      applied = preset ? preset.id : "custom";
      const reported = isBridgeRecord(bridgeResult.display) ? bridgeResult.display : undefined;
      const reportedDisplay: DeviceDisplay | undefined =
        reported &&
        typeof reported.width === "number" &&
        typeof reported.height === "number" &&
        reported.width > 0 &&
        reported.height > 0
          ? (reported as unknown as DeviceDisplay)
          : undefined;
      display = reportedDisplay ?? this.updateDesktopDisplayForFormFactor(lease, applied, input);
      if (display && lease.device.metadata) {
        lease.device.metadata.display = display;
      }
      // Adopt the bridge's re-probed metadata, keeping the display it just reported.
      this.refreshDesktopLeaseMetadata(lease, display);
      display = lease.device.metadata?.display ?? display;
    } else {
      const adb = await this.registry.getAdbClient();
      const res = await applyFormFactorAdb(adb, lease.device.serial, input, signal);
      applied = res.applied;
      display = res.display;
      let metadata: DeviceMetadata | undefined;
      try {
        metadata = await this.registry.refreshDeviceMetadata(lease.deviceId, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
      }
      if (metadata) {
        lease.device = this.registry.applyMetadata(lease.device, metadata);
        display = metadata.display;
      } else if (lease.device.metadata) {
        lease.device.metadata = { ...lease.device.metadata, display: res.display };
        display = res.display;
      }
      if (lease.hub) {
        const hubState = lease.hub.getState();
        if (hubState.active || hubState.starting || lease.hub.getLatestFrame()) {
          try {
            await lease.hub.restart();
          } catch {
            // Stream restart is best-effort.
          }
        }
      }
    }

    lease.activeFormFactor = applied;
    lease.lastActivityAt = Date.now();
    const label = `Form factor: ${applied}`;
    if (this.options.filmstrip.enabled) {
      if (lease.device.source === "desktop") {
        this.scheduleActionFilmstrip(lease, {
          action: "formFactor",
          label,
          actor: normalizeFilmstripActor(actor),
          ...(lease.device.metadata?.foreground?.component
            ? { foreground: lease.device.metadata.foreground.component }
            : {}),
        });
      } else {
        try {
          const shot = await this.capturePngForLease(lease, signal);
          const entry = this.recordFilmstripEntry(lease, {
            action: "formFactor",
            label,
            actor: normalizeFilmstripActor(actor),
            mime: "image/png",
            bytes: shot.png,
            width: shot.width,
            height: shot.height,
            ...(lease.device.metadata?.foreground?.component
              ? { foreground: lease.device.metadata.foreground.component }
              : {}),
          });
          this.emitFilmstrip(lease.sessionID, entry);
        } catch {
          // Form factor capture is best-effort.
        }
      }
    }
    return {
      applied,
      ...(display ? { display } : {}),
    };
  }

  async applyFormFactor(
    sessionID: string,
    actor: OperationActor,
    input: FormFactorInput,
    signal?: AbortSignal,
  ): Promise<SessionPanelState> {
    this.cancelPendingFilmstrip(sessionID);
    const lease = this.attachments.requireLease(sessionID);
    this.assertAgentMutation(lease, actor);
    this.attachments.noteActivity(sessionID);
    lease.hub?.noteActivity();
    await this.operationQueue.enqueue<ActionOutcome>({
      deviceId: lease.deviceId,
      sessionID,
      actor,
      action: "formFactor",
      timeoutMs: 60_000,
      signal,
      run: async (opSignal) => {
        const current = this.attachments.getLease(sessionID);
        if (!current || current.leaseId !== lease.leaseId) {
          throw new AndroidPanelError(
            "DEVICE_NOT_ATTACHED",
            "No Android device is attached to this session",
          );
        }
        this.assertAgentMutation(current, actor);
        this.emitActivity(sessionID, true, actor, "formFactor");
        try {
          return await this.applyFormFactorCore(current, actor, input, opSignal);
        } finally {
          this.emitActivity(sessionID, false, actor, "formFactor");
        }
      },
    });
    await this.emitChanged(sessionID);
    return this.getSessionState(sessionID);
  }

  // -------------------------------------------------------------------------
  // Filmstrip
  // -------------------------------------------------------------------------

  async filmstripAction(
    sessionID: string,
    opts: FilmstripActionOptions = {},
  ): Promise<Record<string, unknown>> {
    const action = opts.action ?? "list";
    if (action === "list") {
      const entries = this.filmstrip.list(sessionID, {
        includeData: opts.includeData === true,
      });
      return { action, entries, count: this.filmstrip.count(sessionID) };
    }
    if (action === "get") {
      if (!opts.entryId) {
        throw new AndroidPanelError("INVALID_ARGUMENT", "entryId is required");
      }
      const entry = this.filmstrip.get(sessionID, opts.entryId);
      if (!entry) {
        throw new AndroidPanelError(
          "INVALID_ARGUMENT",
          `Filmstrip entry not found: ${opts.entryId}`,
        );
      }
      return { action, entry, count: this.filmstrip.count(sessionID) };
    }
    if (action === "clear") {
      this.filmstrip.clear(sessionID);
      this.safeEmit("filmstrip", { sessionID, count: 0 });
      return { action, count: 0 };
    }
    if (action === "capture") {
      const lease = this.attachments.requireLease(sessionID);
      if (opts.actor === "agent") this.assertAgentAccess(lease, "agent");
      this.attachments.noteActivity(sessionID);
      lease.hub?.noteActivity();
      const shot = await this.capturePngForLease(lease);
      const foreground =
        lease.device.metadata?.foreground?.component ??
        lease.device.metadata?.foreground?.packageName;
      const entry = this.recordFilmstripEntry(lease, {
        action: "screenshot",
        label: opts.label ?? "Capture",
        actor: normalizeFilmstripActor(opts.actor ?? "system"),
        mime: "image/png",
        bytes: shot.png,
        width: shot.width,
        height: shot.height,
        ...(foreground ? { foreground } : {}),
      });
      this.emitFilmstrip(sessionID, entry);
      return { action, entry, count: this.filmstrip.count(sessionID) };
    }
    throw new AndroidPanelError("INVALID_ARGUMENT", `Unknown filmstrip action: ${String(action)}`);
  }

  // -------------------------------------------------------------------------
  // AVD
  // -------------------------------------------------------------------------

  /** Leases on the emulator of `avd`: same host, and same AVD name or serial. */
  private leasesForAvd(avd: AvdRecord): SessionLease[] {
    return this.attachments.listLeases().filter((lease) => {
      if (lease.device.source !== avd.source) return false;
      if (lease.device.key.hostId !== avd.hostId) return false;
      return (
        lease.device.avdName === avd.name ||
        (typeof avd.serial === "string" && avd.serial.length > 0 && lease.device.serial === avd.serial)
      );
    });
  }

  /** Refuses to disrupt an emulator another session is attached to. */
  private assertAvdNotInUse(sessionID: string, avd: AvdRecord, action: string): void {
    const other = this.leasesForAvd(avd).find((lease) => lease.sessionID !== sessionID);
    if (other) {
      throw new AndroidPanelError(
        "DEVICE_IN_USE",
        `AVD "${avd.name}" is attached to another session; detach it there before ${action}`,
        { details: { avdId: avd.id, deviceId: other.deviceId } },
      );
    }
  }

  /**
   * Detaches every lease on the emulator after a stop/restart/wipe/delete. The
   * DEVICE_IN_USE check runs before the action (`assertAvdNotInUse`), so only a
   * session that attached while the action ran can still be on another session.
   */
  private async detachLeasesForAvd(avd: AvdRecord): Promise<void> {
    for (const lease of this.leasesForAvd(avd)) {
      await this.attachments.detach(lease.sessionID);
      await this.emitChanged(lease.sessionID);
    }
  }

  /**
   * Picks the AVD an action targets. `avdId` is exact; otherwise the name is
   * matched within `hostId`/`source` when given, preferring the host of the
   * session's current emulator, then the server.
   */
  private resolveAvdTarget(
    avds: AvdRecord[],
    name: string,
    input: AvdActionInput,
    lease: SessionLease | undefined,
  ): AvdRecord | undefined {
    const avdId = optString(input, "avdId");
    if (avdId) {
      const exact = avds.find((candidate) => candidate.id === avdId);
      if (exact) return exact;
      const parsed = parseDeviceId(avdId);
      if (parsed?.avdName) {
        return avds.find(
          (candidate) =>
            candidate.source === parsed.source &&
            candidate.hostId === parsed.hostId &&
            candidate.name === parsed.avdName,
        );
      }
      return undefined;
    }
    const hostId = optString(input, "hostId");
    const source = input.source === "server" || input.source === "desktop" ? input.source : undefined;
    const candidates = avds.filter(
      (candidate) =>
        candidate.name === name &&
        (hostId === undefined || candidate.hostId === hostId) &&
        (source === undefined || candidate.source === source),
    );
    if (candidates.length <= 1) return candidates[0];
    if (lease) {
      const sameHost = candidates.find(
        (candidate) =>
          candidate.source === lease.device.source && candidate.hostId === lease.device.key.hostId,
      );
      if (sameHost) return sameHost;
    }
    return candidates.find((candidate) => candidate.source === "server") ?? candidates[0];
  }

  async avdAction(
    sessionID: string,
    actor: OperationActor,
    input: AvdActionInput,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const action = normalizeAvdAction(input.action);
    const lease = this.attachments.getLease(sessionID);
    if (action === "list") {
      const listed = await this.registry.listAll({
        refresh: false,
        leases: this.attachments.getLeaseMap(),
        signal,
      });
      return { ok: true, action, avds: listed.avds, devices: listed.devices };
    }

    const name = optString(input, "name") ?? optString(input, "avdName");
    if (!name) throw new AndroidPanelError("INVALID_ARGUMENT", "AVD name is required");
    validateAvdName(name);

    const snapshotName =
      optString(input, "snapshot") ?? optString(input, "snapshotName");
    if (action === "snapshot_save" || action === "snapshot_load" || action === "snapshot_delete") {
      if (!snapshotName) {
        throw new AndroidPanelError("INVALID_ARGUMENT", "Snapshot name is required");
      }
      validateSnapshotName(snapshotName);
    }
    if (action === "wipe" && input.confirm !== true) {
      throw new AndroidPanelError("CONFIRMATION_REQUIRED", "Wiping an AVD requires confirmation");
    }
    if (action === "delete" && input.confirm !== true) {
      throw new AndroidPanelError("CONFIRMATION_REQUIRED", "Deleting an AVD requires confirmation");
    }
    if (action === "snapshot_delete" && input.confirm !== true) {
      throw new AndroidPanelError(
        "CONFIRMATION_REQUIRED",
        "Deleting a snapshot requires confirmation",
      );
    }

    const listed = await this.registry.listAll({
      refresh: false,
      leases: this.attachments.getLeaseMap(),
      signal,
    });
    const avd = this.resolveAvdTarget(listed.avds, name, input, lease);

    const isMutating = action !== "snapshot_list";
    if (actor === "agent") {
      this.assertAgentSession(sessionID, actor);
      if (isMutating) {
        const policy = evaluateDevicePolicy(
          { serial: avd?.serial ?? "", avdName: name },
          this.options,
        );
        assertAgentDeviceAllowed(
          {
            serial: avd?.serial ?? name,
            protected: policy.protected,
            agentPolicy: policy.agentPolicy,
          },
          this.options,
          true,
        );
      }
    }

    const resolveServerSerial = (): string | undefined => {
      if (avd && avd.source !== "server") return undefined;
      if (avd?.source === "server" && avd.serial) return avd.serial;
      return listed.devices.find(
        (device) =>
          device.source === "server" &&
          device.kind === "emulator" &&
          device.avdName === name,
      )?.serial;
    };

    if (action === "snapshot_list") {
      if (avd?.source === "desktop") {
        const bridgeLease = this.makeBridgeLeaseForAvd(sessionID, avd);
        const raw = await this.dispatchBridge(
          bridgeLease,
          "avd.snapshots",
          { name },
          signal,
          20_000,
        );
        const snapshots = this.normalizeSnapshots(raw);
        return { ok: true, action, snapshots };
      }
      const serial = resolveServerSerial();
      if (!serial) {
        throw new AndroidPanelError("AVD_NOT_RUNNING", `AVD "${name}" is not running`);
      }
      const adb = await this.registry.getAdbClient();
      const snapshots = await this.avdManager.listSnapshots(adb, serial, signal);
      return { ok: true, action, snapshots };
    }

    if (!avd) {
      throw new AndroidPanelError("AVD_NOT_FOUND", `AVD "${name}" was not found`);
    }
    const disruptive =
      action === "stop" || action === "restart" || action === "wipe" || action === "delete";
    if (disruptive) {
      const verb =
        action === "stop" ? "stopping" : action === "restart" ? "restarting" : action === "wipe" ? "wiping" : "deleting";
      this.assertAvdNotInUse(sessionID, avd, `${verb} it`);
    }

    const queueDeviceId =
      lease && this.leasesForAvd(avd).some((candidate) => candidate.leaseId === lease.leaseId)
        ? lease.deviceId
        : avd.id;
    const timeoutMs =
      action === "start" || action === "restart" || action === "wipe"
        ? this.options.emulator.bootTimeoutMs + 60_000
        : 120_000;

    const result = await this.operationQueue.enqueue<Record<string, unknown>>({
      deviceId: queueDeviceId,
      sessionID,
      actor,
      action: `avd.${action}`,
      timeoutMs,
      signal,
      run: async (opSignal) => {
        if (actor === "agent") {
          this.assertAgentSession(sessionID, actor);
          const policy = evaluateDevicePolicy(
            { serial: avd.serial ?? "", avdName: name },
            this.options,
          );
          assertAgentDeviceAllowed(
            {
              serial: avd.serial ?? name,
              protected: policy.protected,
              agentPolicy: policy.agentPolicy,
            },
            this.options,
            true,
          );
        }
        this.emitActivity(sessionID, true, actor, `avd.${action}`);
        try {
          if (avd.source === "desktop") {
            const bridgeLease = this.makeBridgeLeaseForAvd(sessionID, avd);
            if (action === "start") {
              const raw = await this.dispatchBridge(
                bridgeLease,
                "avd.start",
                { name, headless: input.headless ?? this.options.emulator.headless },
                opSignal,
                30_000,
              );
              return isBridgeRecord(raw) ? { ok: true, ...raw } : { ok: true, result: raw };
            }
            if (action === "stop") {
              const raw = await this.dispatchBridge(
                bridgeLease,
                "avd.stop",
                { name },
                opSignal,
                30_000,
              );
              return isBridgeRecord(raw) ? { ok: true, ...raw } : { ok: true, result: raw };
            }
            if (action === "restart") {
              const raw = await this.dispatchBridge(
                bridgeLease,
                "avd.restart",
                { name, headless: input.headless ?? this.options.emulator.headless },
                opSignal,
                90_000,
              );
              return isBridgeRecord(raw) ? { ok: true, ...raw } : { ok: true, result: raw };
            }
            if (action === "wipe") {
              const raw = await this.dispatchBridge(
                bridgeLease,
                "avd.wipe",
                { name, confirm: true },
                opSignal,
                Math.max(30_000, this.options.emulator.bootTimeoutMs + 30_000),
              );
              return isBridgeRecord(raw) ? { ok: true, ...raw } : { ok: true, result: raw };
            }
            if (action === "delete") {
              const raw = await this.dispatchBridge(
                bridgeLease,
                "avd.delete",
                { name, confirm: true },
                opSignal,
                60_000,
              );
              return isBridgeRecord(raw) ? { ok: true, ...raw } : { ok: true, result: raw };
            }
            if (action === "snapshot_save" || action === "snapshot_load" || action === "snapshot_delete") {
              const op =
                action === "snapshot_save"
                  ? "avd.snapshotSave"
                  : action === "snapshot_load"
                    ? "avd.snapshotLoad"
                    : "avd.snapshotDelete";
              const raw = await this.dispatchBridge(
                bridgeLease,
                op,
                {
                  name,
                  snapshot: snapshotName,
                  ...(action === "snapshot_delete" ? { confirm: true } : {}),
                },
                opSignal,
                60_000,
              );
              return isBridgeRecord(raw) ? { ok: true, ...raw } : { ok: true, result: raw };
            }
            throw new AndroidPanelError("INVALID_ARGUMENT", `Unknown AVD action: ${action}`);
          }

          const tools = await this.registry.getTools();
          const adb = await this.registry.getAdbClient();
          if (action === "start") {
            const started = await this.avdManager.startAvd({
              avdName: name,
              tools,
              adb,
              options: this.options,
              headless: input.headless ?? this.options.emulator.headless,
              signal: opSignal,
            });
            return {
              ok: true,
              serial: started.serial,
              pid: started.pid,
              avdName: started.avdName,
              gpuMode: started.gpuMode,
            };
          }
          if (action === "stop") {
            const serial = resolveServerSerial();
            if (!serial) {
              throw new AndroidPanelError("AVD_NOT_RUNNING", `AVD "${name}" is not running`);
            }
            await this.avdManager.stopAvd(adb, serial, opSignal);
            return { ok: true, serial };
          }
          if (action === "restart") {
            const serial = resolveServerSerial();
            if (serial) {
              try {
                await this.avdManager.stopAvd(adb, serial, opSignal);
              } catch (err) {
                if (opSignal.aborted) throw err;
                if (!(err instanceof AndroidPanelError && err.code === "AVD_NOT_RUNNING")) {
                  // Continue to start if the emulator was already gone.
                }
              }
            }
            const started = await this.avdManager.startAvd({
              avdName: name,
              tools,
              adb,
              options: this.options,
              headless: input.headless ?? this.options.emulator.headless,
              signal: opSignal,
            });
            return {
              ok: true,
              serial: started.serial,
              pid: started.pid,
              avdName: started.avdName,
              gpuMode: started.gpuMode,
            };
          }
          if (action === "wipe") {
            await this.avdManager.wipeAvd({
              avdName: name,
              tools,
              adb,
              options: this.options,
              confirm: true,
              signal: opSignal,
            });
            return { ok: true, avdName: name };
          }
          if (action === "delete") {
            await this.avdManager.deleteAvd({
              avdName: name,
              tools,
              confirm: true,
              signal: opSignal,
            });
            return { ok: true, avdName: name };
          }
          const serial = resolveServerSerial();
          if (!serial) {
            throw new AndroidPanelError("AVD_NOT_RUNNING", `AVD "${name}" is not running`);
          }
          if (action === "snapshot_save") {
            await this.avdManager.saveSnapshot(adb, serial, snapshotName as string, opSignal);
            return { ok: true, avdName: name, snapshot: snapshotName };
          }
          if (action === "snapshot_load") {
            await this.avdManager.loadSnapshot(adb, serial, snapshotName as string, opSignal);
            return { ok: true, avdName: name, snapshot: snapshotName };
          }
          if (action === "snapshot_delete") {
            await this.avdManager.deleteSnapshot(
              adb,
              serial,
              snapshotName as string,
              true,
              opSignal,
            );
            return { ok: true, avdName: name, snapshot: snapshotName };
          }
          throw new AndroidPanelError("INVALID_ARGUMENT", `Unknown AVD action: ${action}`);
        } finally {
          this.emitActivity(sessionID, false, actor, `avd.${action}`);
        }
      },
    });

    if (disruptive) {
      await this.detachLeasesForAvd(avd);
    }
    const state = await this.getSessionState(sessionID);
    await this.emitChanged(sessionID);
    return { ...result, state };
  }

  private normalizeSnapshots(raw: unknown): string[] {
    if (Array.isArray(raw)) {
      return raw
        .map((item) => {
          if (typeof item === "string") return item;
          const rec = asRecord(item);
          return typeof rec.name === "string" ? rec.name : "";
        })
        .filter((name) => name.length > 0);
    }
    const rec = asRecord(raw);
    const list = Array.isArray(rec.snapshots)
      ? rec.snapshots
      : Array.isArray(rec.items)
        ? rec.items
        : [];
    return list
      .map((item) => {
        if (typeof item === "string") return item;
        const entry = asRecord(item);
        return typeof entry.name === "string" ? entry.name : "";
      })
      .filter((name) => name.length > 0);
  }

  private makeBridgeLeaseForAvd(sessionID: string, avd: AvdRecord): SessionLease {
    const device: DeviceRecord = {
      id: avd.id,
      key: { source: "desktop", hostId: avd.hostId, serial: avd.serial ?? avd.name },
      source: "desktop",
      kind: "emulator",
      serial: avd.serial ?? avd.name,
      name: avd.name,
      avdName: avd.name,
      state: "device",
      connection: "emulator",
      attachable: true,
      protected: avd.protected,
      agentPolicy: "allowed",
      ownedBy: null,
    };
    return {
      leaseId: `avd_${avd.id}`,
      sessionID,
      deviceId: device.id,
      deviceKey: device.key,
      device,
      agentAccess: true,
      activeFormFactor: "native",
      acquiredAt: Date.now(),
      lastActivityAt: Date.now(),
      latestCrash: null,
      bridgeId: avd.hostId,
    };
  }

  // -------------------------------------------------------------------------
  // Wireless ADB
  // -------------------------------------------------------------------------

  async wirelessAction(
    sessionID: string,
    actor: OperationActor,
    input: WirelessActionInput,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const action = normalizeWirelessAction(input.action);
    const lease = this.attachments.getLease(sessionID);
    if (actor === "agent") this.assertAgentSession(sessionID, actor);
    const desktopLease = lease?.device.source === "desktop" ? lease : undefined;
    const address = optString(input, "address");
    const code = optString(input, "code");

    if (action === "list") {
      if (desktopLease) {
        const raw = await this.dispatchBridge(desktopLease, "wireless.list", {}, signal, 20_000);
        return isBridgeRecord(raw) ? { ok: true, ...raw } : { ok: true, result: raw };
      }
      const listed = await this.registry.listAll({
        refresh: false,
        leases: this.attachments.getLeaseMap(),
        signal,
      });
      return { ok: true, action, devices: listed.devices, avds: listed.avds };
    }

    if (action === "discover") {
      if (desktopLease) {
        const raw = await this.dispatchBridge(
          desktopLease,
          "wireless.discover",
          {},
          signal,
          20_000,
        );
        const rec = asRecord(raw);
        const services = Array.isArray(raw)
          ? raw
          : Array.isArray(rec.services)
            ? rec.services
            : Array.isArray(rec.devices)
              ? rec.devices
              : [];
        return { ok: true, action, services };
      }
      const adb = await this.registry.getAdbClient();
      const services = await discoverWirelessMdns(adb, signal);
      return {
        ok: true,
        action,
        services: services.map((service) => ({
          name: service.serviceName,
          serviceName: service.serviceName,
          type: service.type,
          address: service.address,
        })),
      };
    }

    const isMutating = action === "pair" || action === "connect" || action === "disconnect";
    if (action === "pair") {
      if (!address || !code) {
        throw new AndroidPanelError("INVALID_ARGUMENT", "Wireless pair requires address and code");
      }
      validateWirelessAddress(address);
      validatePairingCode(code);
    }
    if (action === "connect") {
      if (!address) {
        throw new AndroidPanelError("INVALID_ARGUMENT", "Wireless connect requires address");
      }
      validateWirelessAddress(address);
    }
    if (action === "disconnect" && address) {
      validateWirelessAddress(address);
    }

    const run = async (opSignal: AbortSignal): Promise<Record<string, unknown>> => {
      this.emitActivity(sessionID, true, actor, `wireless.${action}`);
      try {
        if (desktopLease) {
          if (action === "pair") {
            const raw = await this.dispatchBridge(
              desktopLease,
              "wireless.pair",
              { address, code },
              opSignal,
              40_000,
            );
            const rec = isBridgeRecord(raw) ? raw : {};
            return {
              ok: true,
              action,
              ...rec,
              ...(typeof rec.message === "string"
                ? {}
                : { message: `Paired with ${address}` }),
            };
          }
          if (action === "connect") {
            const raw = await this.dispatchBridge(
              desktopLease,
              "wireless.connect",
              { address },
              opSignal,
              30_000,
            );
            const rec = isBridgeRecord(raw) ? raw : {};
            return {
              ok: true,
              action,
              ...rec,
              ...(typeof rec.message === "string"
                ? {}
                : { message: `Connected to ${address}` }),
            };
          }
          const raw = await this.dispatchBridge(
            desktopLease,
            "wireless.disconnect",
            { address: address ?? "" },
            opSignal,
            20_000,
          );
          const rec = isBridgeRecord(raw) ? raw : {};
          return {
            ok: true,
            action,
            ...rec,
            ...(typeof rec.message === "string"
              ? {}
              : { message: address ? `Disconnected ${address}` : "Disconnected wireless devices" }),
          };
        }

        const adb = await this.registry.getAdbClient();
        if (action === "pair") {
          const res = await pairWirelessDevice(adb, address as string, code as string, opSignal);
          return { ok: true, action, message: res.message };
        }
        if (action === "connect") {
          const res = await connectWirelessDevice(adb, address as string, opSignal);
          return { ok: true, action, serial: res.serial, message: res.message };
        }
        const res = await disconnectWirelessDevice(adb, address, opSignal);
        return { ok: true, action, message: res.message };
      } finally {
        this.emitActivity(sessionID, false, actor, `wireless.${action}`);
      }
    };

    const result = isMutating
      ? await this.operationQueue.enqueue<Record<string, unknown>>({
          deviceId: lease?.deviceId ?? "wireless",
          sessionID,
          actor,
          action: `wireless.${action}`,
          timeoutMs: 60_000,
          signal,
          run,
        })
      : await run(signal ?? new AbortController().signal);
    await this.emitChanged(sessionID);
    return result;
  }

  // -------------------------------------------------------------------------
  // APK
  // -------------------------------------------------------------------------

  /**
   * APK search root for a session. A `directory` override must stay inside the
   * workspace (lexically and, when it exists, after resolving symlinks).
   */
  private resolveSessionDir(sessionID: string, directory?: string): string {
    if (typeof directory === "string" && directory.trim().length > 0) {
      const workspace = path.resolve(this.workspaceDir);
      const resolved = path.resolve(workspace, directory.trim());
      let realInside = true;
      try {
        realInside = isPathInside(realpathSync.native(workspace), realpathSync.native(resolved));
      } catch {
        // Missing paths are checked lexically; discovery then finds nothing.
      }
      if (!isPathInside(workspace, resolved) || !realInside) {
        throw new AndroidPanelError(
          "INVALID_ARGUMENT",
          "APK directory must be inside the workspace",
          { details: { directory } },
        );
      }
      this.sessionDirs.set(sessionID, resolved);
      return resolved;
    }
    return this.sessionDirs.get(sessionID) ?? this.workspaceDir;
  }

  async apkAction(
    sessionID: string,
    actor: OperationActor,
    input: ApkActionInput,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const action = normalizeApkAction(input.action);
    this.cancelPendingFilmstrip(sessionID);
    const baseDir = this.resolveSessionDir(sessionID, input.directory);

    if (action === "list") {
      const tools = await this.registry.getTools();
      const candidates = await discoverWorkspaceApks(baseDir, { tools, signal });
      return { ok: true, action, apks: candidates, count: candidates.length };
    }

    const lease = this.attachments.requireLease(sessionID);
    this.assertAgentMutation(lease, actor);
    this.attachments.noteActivity(sessionID);
    lease.hub?.noteActivity();
    const actionName = action === "open_url" ? "openUrl" : action;
    const foreground = lease.device.metadata?.foreground?.component;

    const result = await this.operationQueue.enqueue<Record<string, unknown>>({
      deviceId: lease.deviceId,
      sessionID,
      actor,
      action: `apk.${actionName}`,
      timeoutMs: action === "install" ? 240_000 : 120_000,
      signal,
      run: async (opSignal) => {
        const current = this.attachments.getLease(sessionID);
        if (!current || current.leaseId !== lease.leaseId) {
          throw new AndroidPanelError(
            "DEVICE_NOT_ATTACHED",
            "No Android device is attached to this session",
          );
        }
        this.assertAgentMutation(current, actor);
        this.emitActivity(sessionID, true, actor, `apk.${actionName}`);
        try {
          const invalidate = () => {
            this.snapshotStore.invalidateSession(sessionID);
            this.snapshotStore.invalidateDevice(current.deviceId);
          };

          if (action === "install") {
            const tools = await this.registry.getTools();
            let relPath = typeof input.path === "string" ? input.path : "";
            if (!relPath && input.latest === true) {
              const candidates = await discoverWorkspaceApks(baseDir, {
                tools,
                signal: opSignal,
              });
              if (candidates.length === 0) {
                throw new AndroidPanelError(
                  "APK_NOT_FOUND",
                  "No APK files were found in the workspace",
                );
              }
              relPath = (candidates[0] as ApkCandidate).relativePath;
            }
            if (!relPath) {
              throw new AndroidPanelError(
                "INVALID_ARGUMENT",
                "Provide path or latest: true to install an APK",
              );
            }
            const resolved = await resolveWorkspaceApkPath(baseDir, relPath);
            invalidate();
            let installResult: {
              packageName?: string;
              launchableActivity?: string;
              versionName?: string;
              launched: boolean;
            };
            if (current.device.source === "desktop") {
              const blob = await this.bridgeRegistry.stageBlob(resolved.absPath);
              const raw = await this.dispatchBridge(
                current,
                "install",
                {
                  launch: input.launch === true,
                  ...(typeof input.packageName === "string" && input.packageName
                    ? { packageName: input.packageName }
                    : {}),
                },
                opSignal,
                180_000,
                blob,
              );
              const rec = asRecord(raw);
              installResult = {
                ...(typeof rec.packageName === "string"
                  ? { packageName: rec.packageName }
                  : {}),
                ...(typeof rec.versionName === "string"
                  ? { versionName: rec.versionName }
                  : {}),
                launched: rec.launched === true,
              };
            } else {
              const adb = await this.registry.getAdbClient();
              installResult = await installApk(
                adb,
                current.device.serial,
                resolved.absPath,
                {
                  tools,
                  allowDowngrade: input.allowDowngrade === true,
                  grantPermissions: input.grantPermissions === true,
                  launch: input.launch === true,
                  signal: opSignal,
                },
              );
            }
            if (installResult.launched) {
              if (current.device.source === "desktop") {
                if (current.device.metadata && installResult.packageName) {
                  current.device.metadata.foreground = { packageName: installResult.packageName };
                }
              } else {
                await this.refreshLeaseMetadata(current, opSignal);
              }
            }
            this.scheduleActionFilmstrip(current, {
              action: "install",
              label: installResult.packageName
                ? `Install ${installResult.packageName}`
                : `Install ${resolved.relativePath}`,
              actor: normalizeFilmstripActor(actor),
              foreground: installResult.packageName ?? foreground,
            });
            const state = await this.getSessionState(sessionID);
            return {
              ok: true,
              action,
              ...installResult,
              path: resolved.relativePath,
              state,
            };
          }

          if (action === "uninstall") {
            const packageName = validatePackageName(
              typeof input.packageName === "string" ? input.packageName : "",
            );
            invalidate();
            if (current.device.source === "desktop") {
              await this.dispatchBridge(
                current,
                "uninstall",
                { packageName },
                opSignal,
                90_000,
              );
            } else {
              const adb = await this.registry.getAdbClient();
              await uninstallApp(adb, current.device.serial, packageName, opSignal);
            }
            return { ok: true, action, packageName };
          }

          if (action === "launch") {
            const packageName = validatePackageName(
              typeof input.packageName === "string" ? input.packageName : "",
            );
            invalidate();
            let component: string | undefined;
            if (current.device.source === "desktop") {
              await this.dispatchBridge(current, "launch", { packageName }, opSignal);
              if (current.device.metadata) {
                current.device.metadata.foreground = { packageName };
              }
            } else {
              const adb = await this.registry.getAdbClient();
              const res = await launchApp(adb, current.device.serial, packageName, {
                ...(typeof input.activity === "string" ? { activity: input.activity } : {}),
                signal: opSignal,
              });
              component = res.component;
              await this.refreshLeaseMetadata(current, opSignal);
            }
            this.scheduleActionFilmstrip(current, {
              action: "launch",
              label: `Launch ${packageName}`,
              actor: normalizeFilmstripActor(actor),
              foreground: packageName,
            });
            return {
              ok: true,
              action,
              packageName,
              ...(component ? { component } : {}),
            };
          }

          if (action === "open_url") {
            const url = validateUrl(typeof input.url === "string" ? input.url : "");
            invalidate();
            if (current.device.source === "desktop") {
              await this.dispatchBridge(current, "openurl", { url }, opSignal);
            } else {
              const adb = await this.registry.getAdbClient();
              await openUrl(adb, current.device.serial, url, opSignal);
            }
            return { ok: true, action, url };
          }

          throw new AndroidPanelError("INVALID_ARGUMENT", `Unknown APK action: ${action}`);
        } finally {
          this.emitActivity(sessionID, false, actor, `apk.${actionName}`);
        }
      },
    });
    await this.emitChanged(sessionID);
    return result;
  }

  // -------------------------------------------------------------------------
  // Logcat
  // -------------------------------------------------------------------------

  async logcatAction(
    sessionID: string,
    actor: OperationActor,
    input: LogcatActionInput,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const action = normalizeLogcatAction(
      typeof input.action === "string" ? input.action : undefined,
    );
    const lease = this.attachments.requireLease(sessionID);
    if (action === "clear") this.assertAgentMutation(lease, actor);
    else this.assertAgentRead(lease, actor);
    this.attachments.noteActivity(sessionID);
    lease.hub?.noteActivity();
    const packageName =
      typeof input.packageName === "string" && input.packageName.trim().length > 0
        ? validatePackageName(input.packageName)
        : undefined;
    const level = normalizeLogcatLevel(
      typeof input.level === "string" ? input.level : undefined,
    );
    const buffer = normalizeLogcatBuffer(
      typeof input.buffer === "string" ? input.buffer : undefined,
    );
    const filter = typeof input.filter === "string" ? input.filter : undefined;
    const tail =
      typeof input.tail === "number" && Number.isFinite(input.tail)
        ? Math.max(1, Math.min(5000, Math.floor(input.tail)))
        : undefined;

    if (action === "read") {
      if (lease.device.source === "desktop") {
        const bridgeLevel = bridgeLogcatLevel(level);
        const raw = await this.dispatchBridge(
          lease,
          "logcat",
          {
            ...(packageName ? { packageName } : {}),
            ...(bridgeLevel ? { level: bridgeLevel } : {}),
            ...(filter ? { filter } : {}),
            ...(tail !== undefined ? { tail } : {}),
            ...(buffer ? { buffer } : {}),
          },
          signal,
          25_000,
        );
        const rec = asRecord(raw);
        // Older bridges return the unfiltered dump as `text`; the result is always
        // rebuilt from the (re-)filtered entries so `text` never leaks other apps.
        let entries: LogcatEntry[] = Array.isArray(rec.entries)
          ? rec.entries.filter(
              (entry): entry is LogcatEntry =>
                isBridgeRecord(entry) && typeof (entry as { raw?: unknown }).raw === "string",
            )
          : parseLogcatThreadtime(
              typeof raw === "string" ? raw : typeof rec.text === "string" ? rec.text : "",
            );
        if (!Array.isArray(rec.entries) && packageName) {
          entries = entries.filter((entry) => entry.raw.includes(packageName));
        }
        const minRank = LOGCAT_LEVEL_RANK[level] ?? 0;
        if (minRank > 0) {
          // Entries with an unknown level were already level-filtered by the bridge.
          entries = entries.filter(
            (entry) => (LOGCAT_LEVEL_RANK[entry.level] ?? Number.POSITIVE_INFINITY) >= minRank,
          );
        }
        const needle = filter?.trim().toLowerCase();
        if (needle) {
          entries = entries.filter((entry) =>
            `${entry.tag ?? ""} ${entry.message ?? ""}`.toLowerCase().includes(needle),
          );
        }
        if (tail !== undefined && entries.length > tail) entries = entries.slice(-tail);
        const text = entries.map((entry) => entry.raw).join("\n");
        return { ok: true, action, entries, text };
      }
      const adb = await this.registry.getAdbClient();
      const res = await fetchLogcat(adb, lease.device.serial, {
        ...(packageName ? { packageName } : {}),
        level,
        ...(filter ? { filter } : {}),
        ...(tail !== undefined ? { tail } : {}),
        ...(buffer ? { buffer } : {}),
        signal,
      });
      return { ok: true, action, ...res };
    }

    if (action === "crash") {
      let crash: CrashReport | null;
      let text = "";
      if (lease.device.source === "desktop") {
        const raw = await this.dispatchBridge(
          lease,
          "crash",
          { ...(packageName ? { packageName } : {}) },
          signal,
          25_000,
        );
        const rec = asRecord(raw);
        const candidate =
          rec.crash ??
          rec.crashReport ??
          (typeof rec.exception === "string" || typeof rec.stackTrace === "string" ? raw : null);
        crash =
          candidate && typeof candidate === "object" && !Array.isArray(candidate)
            ? (candidate as CrashReport)
            : null;
        text =
          typeof raw === "string"
            ? raw
            : typeof rec.text === "string"
              ? rec.text
              : crash?.stackTrace ?? "";
      } else {
        const adb = await this.registry.getAdbClient();
        crash = await fetchLatestCrash(adb, lease.device.serial, {
          ...(packageName ? { packageName } : {}),
          signal,
        });
        text = crash?.stackTrace ?? "";
      }
      if (crash) {
        const isNew = lease.latestCrash?.id !== crash.id;
        lease.latestCrash = crash;
        if (isNew) {
          this.safeEmit("crash", { sessionID, crash });
          void this.emitChanged(sessionID);
        }
      }
      return { ok: true, action, crash, text };
    }

    // clear
    this.snapshotStore.invalidateSession(sessionID);
    this.snapshotStore.invalidateDevice(lease.deviceId);
    await this.operationQueue.enqueue<{ ok: true }>({
      deviceId: lease.deviceId,
      sessionID,
      actor,
      action: "logcat.clear",
      timeoutMs: 30_000,
      signal,
      run: async (opSignal) => {
        const current = this.attachments.getLease(sessionID);
        if (!current || current.leaseId !== lease.leaseId) {
          throw new AndroidPanelError(
            "DEVICE_NOT_ATTACHED",
            "No Android device is attached to this session",
          );
        }
        this.assertAgentMutation(current, actor);
        this.emitActivity(sessionID, true, actor, "logcat.clear");
        try {
          if (current.device.source === "desktop") {
            await this.dispatchBridge(current, "logcat.clear", {}, opSignal, 20_000);
          } else {
            const adb = await this.registry.getAdbClient();
            await clearLogcat(adb, current.device.serial, opSignal);
          }
          return { ok: true };
        } finally {
          this.emitActivity(sessionID, false, actor, "logcat.clear");
        }
      },
    });
    await this.emitChanged(sessionID);
    return { ok: true, action, cleared: true };
  }

  // -------------------------------------------------------------------------
  // Shell
  // -------------------------------------------------------------------------

  async shellAction(
    sessionID: string,
    actor: OperationActor,
    input: ShellActionInput,
    signal?: AbortSignal,
  ): Promise<{ ok: true; command: string; args: string[]; output: string; stdout: string }> {
    const lease = this.attachments.requireLease(sessionID);
    // Shell access is gated like a mutation: protected/blocked devices refuse it.
    this.assertAgentMutation(lease, actor);
    this.attachments.noteActivity(sessionID);
    lease.hub?.noteActivity();
    const command = typeof input.command === "string" ? input.command.trim() : "";
    if (!command) throw new AndroidPanelError("INVALID_ARGUMENT", "Shell command is required");
    if (input.args !== undefined && !Array.isArray(input.args)) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Shell arguments must be an array");
    }
    if (Array.isArray(input.args) && input.args.some((arg) => typeof arg !== "string")) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Shell arguments must be strings");
    }
    const args = Array.isArray(input.args) ? (input.args as string[]) : [];

    let output: string;
    if (lease.device.source === "desktop") {
      if (!ALLOWLISTED_SHELL_COMMANDS.has(command.toLowerCase())) {
        throw new AndroidPanelError(
          "INVALID_ARGUMENT",
          `Shell command is not allowlisted: ${command}`,
        );
      }
      // Desktop devices get the same strict argument rules as server devices.
      await assertShellAllowed(command, args);
      const raw = await this.dispatchBridge(lease, "shell", { command, args }, signal, 20_000);
      if (typeof raw === "string") output = raw;
      else {
        const rec = asRecord(raw);
        output =
          typeof rec.output === "string"
            ? rec.output
            : typeof rec.stdout === "string"
              ? rec.stdout
              : typeof rec.text === "string"
                ? rec.text
                : "";
      }
    } else {
      const adb = await this.registry.getAdbClient();
      output = await runAllowlistedShell(adb, lease.device.serial, command, args, signal);
    }
    return { ok: true, command, args, output, stdout: output };
  }

  // -------------------------------------------------------------------------
  // Stream settings
  // -------------------------------------------------------------------------

  async updateStreamSettings(
    sessionID: string,
    patch: StreamSettingsPatch,
  ): Promise<SessionPanelState> {
    const prev = this.getStreamSettings(sessionID);
    const next: StreamSettings = { ...prev };
    if (typeof patch.width === "number" && Number.isFinite(patch.width)) {
      let width = Math.max(240, Math.min(1080, Math.round(patch.width)));
      if (width % 2 !== 0) width -= 1;
      next.width = width;
    }
    if (typeof patch.jpegQuality === "number" && Number.isFinite(patch.jpegQuality)) {
      next.jpegQuality = Math.max(2, Math.min(20, Math.round(patch.jpegQuality)));
    }
    if (typeof patch.maxFps === "number" && Number.isFinite(patch.maxFps)) {
      next.maxFps = Math.max(1, Math.min(30, Math.round(patch.maxFps)));
    }
    if (patch.mode === "auto" || patch.mode === "mjpeg" || patch.mode === "screencap") {
      next.mode = patch.mode;
    }
    this.streamSettings.set(sessionID, next);
    const lease = this.attachments.getLease(sessionID);
    if (lease?.hub) {
      try {
        await lease.hub.updateSettings(next);
      } catch {
        // Settings update failures are best-effort.
      }
    }
    await this.emitChanged(sessionID);
    return this.getSessionState(sessionID);
  }

  // -------------------------------------------------------------------------
  // Bridge RPC pass-throughs
  // -------------------------------------------------------------------------

  bridgeRegister(input: BridgeRegisterInput): {
    bridgeId: string;
    bridgeToken: string;
    expiresInMs: number;
  } {
    return this.bridgeRegistry.register(input);
  }

  bridgeHeartbeat(input: BridgeHeartbeatInput): { ok: true; expiresInMs: number } {
    return this.bridgeRegistry.heartbeat(input);
  }

  bridgeUnregister(
    inputOrBridgeId: string | { bridgeId: string; bridgeToken: string },
    bridgeToken?: string,
  ): { ok: true } {
    const bridgeId =
      typeof inputOrBridgeId === "string" ? inputOrBridgeId : inputOrBridgeId.bridgeId;
    const token =
      typeof inputOrBridgeId === "string"
        ? bridgeToken ?? ""
        : inputOrBridgeId.bridgeToken;
    this.bridgeRegistry.unregister(bridgeId, token);
    void this.attachments.onBridgeExpired(bridgeId).catch(() => {});
    return { ok: true };
  }

  async bridgeCommandPoll(
    input: BridgeCommandPollInput,
    signal?: AbortSignal,
  ): Promise<{ command: BridgeCommand | null }> {
    return this.bridgeRegistry.pollCommand(
      input.bridgeId,
      input.bridgeToken,
      input.waitMs ?? 0,
      signal,
    );
  }

  bridgeCommandResult(input: BridgeCommandResultInput): { ok: true } {
    return this.bridgeRegistry.submitResult(input.bridgeId, input.bridgeToken, {
      commandId: input.commandId,
      ok: input.ok === true,
      ...(input.result !== undefined ? { result: input.result } : {}),
      ...(input.error
        ? {
            error: {
              code: input.error.code ?? "COMMAND_FAILED",
              message: input.error.message ?? "Bridge command failed",
              ...(input.error.mayHaveExecuted !== undefined
                ? { mayHaveExecuted: input.error.mayHaveExecuted }
                : {}),
            },
          }
        : {}),
    });
  }

  async bridgeBlobGet(
    input: BridgeBlobGetInput,
  ): Promise<{ dataBase64: string; eof: boolean; totalSize: number }> {
    return this.bridgeRegistry.readBlobChunk(
      input.bridgeId,
      input.bridgeToken,
      input.blobId,
      input.offset,
      input.length,
    );
  }

  bridgeEvent(input: BridgeEventInput): { ok: true } {
    // Authenticate the bridge without altering its registered device list.
    this.bridgeRegistry.heartbeat({
      bridgeId: input.bridgeId,
      bridgeToken: input.bridgeToken,
    });
    this.handleBridgeEvent(input);
    return { ok: true };
  }

  private handleBridgeEvent(input: BridgeEventInput): void {
    // A bridge may only report on leases of devices it hosts.
    const ownedByBridge = (candidate: SessionLease | undefined): candidate is SessionLease =>
      !!candidate &&
      candidate.device.source === "desktop" &&
      (candidate.bridgeId ?? candidate.device.key.hostId) === input.bridgeId &&
      (typeof input.deviceSerial !== "string" ||
        input.deviceSerial.length === 0 ||
        candidate.device.serial === input.deviceSerial);
    let lease: SessionLease | undefined;
    if (typeof input.sessionID === "string" && input.sessionID) {
      const sessionLease = this.attachments.getLease(input.sessionID);
      if (sessionLease && !ownedByBridge(sessionLease)) return;
      lease = sessionLease;
    }
    if (!lease && typeof input.deviceSerial === "string" && input.deviceSerial) {
      lease = this.attachments.listLeases().find(ownedByBridge);
    }
    const kind = typeof input.kind === "string" ? input.kind.toLowerCase() : "";
    if (lease) {
      lease.lastActivityAt = Date.now();
      this.snapshotStore.invalidateSession(lease.sessionID);
      this.snapshotStore.invalidateDevice(lease.deviceId);
      if (
        kind === "touch" &&
        input.trail !== null &&
        typeof input.trail === "object" &&
        !Array.isArray(input.trail)
      ) {
        this.safeEmit("touch", {
          sessionID: lease.sessionID,
          trail: input.trail as Record<string, unknown>,
        });
      } else if (kind === "crash") {
        const crashCandidate = input.crash;
        if (
          crashCandidate &&
          typeof crashCandidate === "object" &&
          !Array.isArray(crashCandidate)
        ) {
          const crash = crashCandidate as CrashReport;
          const isNew = !lease.latestCrash || lease.latestCrash.id !== crash.id;
          lease.latestCrash = crash;
          if (isNew) this.safeEmit("crash", { sessionID: lease.sessionID, crash });
          void this.emitChanged(lease.sessionID);
        }
      } else if (kind === "state" || kind === "changed" || kind === "foreground") {
        void this.emitChanged(lease.sessionID);
      }
      return;
    }
    if (typeof input.sessionID === "string" && input.sessionID) {
      this.snapshotStore.invalidateSession(input.sessionID);
      if (
        kind === "touch" ||
        kind === "crash" ||
        kind === "changed" ||
        kind === "state" ||
        kind === "foreground"
      ) {
        void this.emitChanged(input.sessionID);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Session lifecycle / dispose
  // -------------------------------------------------------------------------

  async handleSessionEvent(_type: string, sessionID: string): Promise<void> {
    if (!sessionID) return;
    this.cancelPendingFilmstrip(sessionID);
    await this.attachments.onSessionRemoved(sessionID);
    this.snapshotStore.invalidateSession(sessionID);
    this.touchTrail.clear(sessionID);
    this.filmstrip.clear(sessionID);
    this.streamSettings.delete(sessionID);
    this.snapshotNumbers.delete(sessionID);
    this.sessionDirs.delete(sessionID);
    this.agentAccessPref.delete(sessionID);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.pendingFilmstripTimers.values()) clearTimeout(timer);
    this.pendingFilmstripTimers.clear();
    try {
      this.operationQueue.cancelAll("Android panel is shutting down");
    } catch {
      // Ignore.
    }
    try {
      this.unsubscribeBridgeExpiry();
    } catch {
      // Ignore.
    }
    try {
      await this.attachments.dispose();
    } catch {
      // Ignore.
    }
    try {
      this.avdManager.dispose();
    } catch {
      // Ignore.
    }
    try {
      this.bridgeRegistry.dispose();
    } catch {
      // Ignore.
    }
    this.streamSettings.clear();
    this.snapshotNumbers.clear();
    this.sessionDirs.clear();
    this.agentAccessPref.clear();
  }
}

// Re-exported for callers that want a compact type without importing types.ts.
export type { FilmstripListEntry, LogcatEntry };
