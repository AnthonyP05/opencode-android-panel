export type SourceKind = "server" | "desktop";

export type DeviceState =
  | "device"
  | "offline"
  | "unauthorized"
  | "authorizing"
  | "connecting"
  | "recovery"
  | "rescue"
  | "sideload"
  | "bootloader"
  | "host"
  | "detached"
  | "no-permissions"
  | "unknown";

export type DeviceConnection = "usb" | "emulator" | "network" | "mdns" | "unknown";

export type Rotation = 0 | 1 | 2 | 3;

export interface DeviceKey {
  readonly source: SourceKind;
  readonly hostId: string;
  readonly serial: string;
}

export function formatDeviceId(key: DeviceKey): string {
  return `${key.source}:${key.hostId}:${key.serial}`;
}

export function formatAvdId(source: SourceKind, hostId: string, avdName: string): string {
  return `${source}:${hostId}:avd:${avdName}`;
}

export function parseDeviceId(id: string): {
  source: SourceKind;
  hostId: string;
  serial?: string;
  avdName?: string;
} | null {
  const parts = id.split(":");
  if (parts.length < 3) return null;
  const source = parts[0];
  if (source !== "server" && source !== "desktop") return null;
  const hostId = parts[1];
  if (!hostId) return null;
  if (parts[2] === "avd" && parts.length >= 4) {
    return { source, hostId, avdName: parts.slice(3).join(":") };
  }
  return { source, hostId, serial: parts.slice(2).join(":") };
}

export interface DeviceDisplay {
  physicalWidth: number;
  physicalHeight: number;
  overrideWidth?: number;
  overrideHeight?: number;
  width: number;
  height: number;
  density: number;
  physicalDensity?: number;
  scale: number;
  rotation: Rotation;
  orientation: "portrait" | "landscape";
}

export interface DeviceBattery {
  level: number;
  status: "charging" | "discharging" | "full" | "not-charging" | "unknown";
  temperatureC?: number;
}

export interface ForegroundApp {
  packageName: string;
  activity?: string;
  component?: string;
}

export interface DeviceMetadata {
  model: string;
  manufacturer: string;
  androidRelease: string;
  sdkInt: number;
  abi: string;
  display: DeviceDisplay;
  battery?: DeviceBattery;
  foreground?: ForegroundApp;
  screenOn?: boolean;
  bootCompleted?: boolean;
  emulatorAvd?: string;
  darkMode?: boolean;
  /** Hardware serial (`ro.serialno` / `ro.boot.serialno`), stable across USB, TCP and mDNS transports. */
  hardwareSerial?: string;
  /** Power/display state from `dumpsys power`. */
  screenState?: "on" | "off" | "doze" | "dreaming";
  /** Keyguard is showing and not occluded by a show-when-locked activity. */
  screenLocked?: boolean;
  /** Keyguard is secured with a PIN, pattern or password. */
  lockSecure?: boolean;
  /**
   * SurfaceFlinger physical display ID of the default logical display (from
   * `dumpsys display`), usable with `screencap -d`. Kept as a string because it
   * can exceed `Number.MAX_SAFE_INTEGER`.
   */
  activeDisplayId?: string;
}

export interface DeviceRecord {
  id: string;
  key: DeviceKey;
  source: SourceKind;
  kind: "physical" | "emulator";
  serial: string;
  name: string;
  avdName?: string;
  state: DeviceState;
  connection: DeviceConnection;
  attachable: boolean;
  protected: boolean;
  agentPolicy: "allowed" | "protected" | "blocked";
  ownedBy: { sessionID: string; leaseId: string } | null;
  metadata?: DeviceMetadata;
  metadataAt?: number;
  error?: string;
}

export interface AvdRecord {
  id: string;
  name: string;
  source: SourceKind;
  hostId: string;
  apiLevel?: number;
  target?: string;
  deviceProfile?: string;
  abi?: string;
  state: "stopped" | "booting" | "running";
  serial?: string;
  protected: boolean;
  error?: string;
}

export interface ToolInfo {
  path?: string;
  source: "option" | "env" | "sdk" | "path" | "missing";
  runnable: boolean;
  version?: string;
}

export interface ResolvedTools {
  sdkRoot?: string;
  adb: ToolInfo;
  emulator: ToolInfo;
  avdmanager: ToolInfo;
  sdkmanager: ToolInfo;
  aapt: ToolInfo;
  aapt2: ToolInfo;
  ffmpeg: ToolInfo & {
    capabilities: {
      h264Decode: boolean;
      mjpegEncode: boolean;
      rawvideoDemux: boolean;
    };
  };
}

export type FrameBackend = "screenrecord" | "screencap-ffmpeg" | "screencap-png";

export interface EncodedFrame {
  seq: number;
  etag: string;
  mime: "image/jpeg" | "image/png";
  bytes: Buffer;
  width: number;
  height: number;
  deviceWidth: number;
  deviceHeight: number;
  rotation: Rotation;
  capturedAt: number;
  backend: FrameBackend;
}

export interface FrameHubState {
  active: boolean;
  starting: boolean;
  backend?: FrameBackend;
  width?: number;
  height?: number;
  targetFps: number;
  fps: number;
  lastFrameAt?: number;
  lastError?: string;
  consecutiveFailures: number;
}

export interface FramePayload {
  seq: number;
  etag: string;
  mime: "image/jpeg" | "image/png";
  dataBase64: string;
  width: number;
  height: number;
  deviceWidth: number;
  deviceHeight: number;
  rotation: Rotation;
  capturedAt: number;
  backend: FrameBackend;
}

export interface FramePollResult {
  seq: number;
  etag?: string;
  unchanged: boolean;
  frame?: FramePayload;
  stream: FrameHubState;
}

export interface UiBounds {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface UiNode {
  index: number;
  depth: number;
  className: string;
  shortClass: string;
  text: string;
  desc: string;
  resourceId: string;
  packageName: string;
  bounds: UiBounds;
  clickable: boolean;
  longClickable: boolean;
  scrollable: boolean;
  checkable: boolean;
  checked: boolean;
  editable: boolean;
  enabled: boolean;
  focused: boolean;
  selected: boolean;
  password: boolean;
}

export interface UiMark {
  label: number;
  node: UiNode;
  center: { x: number; y: number };
  role: string;
}

export interface SnapshotCache {
  snapshotId: string;
  deviceId: string;
  sessionID: string;
  capturedAt: number;
  display: DeviceDisplay;
  rotation: Rotation;
  foreground?: string;
  marks: Map<number, UiMark>;
  text: string;
  rawBytes: number;
  degraded?: { reason: string; foreground?: string };
}

export interface ApkCandidate {
  relativePath: string;
  sizeBytes: number;
  mtimeMs: number;
  variant: "debug" | "release" | "profile" | "unknown";
  framework: "gradle" | "flutter" | "react-native" | "unknown";
  packageName?: string;
  launchableActivity?: string;
  versionName?: string;
  versionCode?: string;
  label?: string;
}

export interface LogcatEntry {
  id: string;
  timestamp: string;
  pid: number;
  tid: number;
  level: "V" | "D" | "I" | "W" | "E" | "F";
  tag: string;
  message: string;
  raw: string;
}

export interface CrashReport {
  id: string;
  detectedAt: number;
  timestamp: string;
  processName?: string;
  pid?: number;
  exception: string;
  summary: string;
  stackTrace: string;
  packageName?: string;
}

export type FormFactorPresetId =
  | "native"
  | "compact-phone"
  | "standard-phone"
  | "large-phone"
  | "foldable-cover"
  | "foldable-unfolded"
  | "tablet";

export interface FormFactorPreset {
  id: FormFactorPresetId;
  name: string;
  category: "native" | "phone" | "foldable" | "tablet";
  width?: number;
  height?: number;
  density?: number;
  description: string;
}

export const FORM_FACTOR_PRESETS: readonly FormFactorPreset[] = [
  {
    id: "native",
    name: "Native (Reset)",
    category: "native",
    description: "Restore device default physical resolution and density",
  },
  {
    id: "compact-phone",
    name: "Compact Phone",
    category: "phone",
    width: 720,
    height: 1520,
    density: 320,
    description: "Small single-handed phone (360×760 dp)",
  },
  {
    id: "standard-phone",
    name: "Standard Phone",
    category: "phone",
    width: 1080,
    height: 2400,
    density: 420,
    description: "Modern flagship phone (411×914 dp)",
  },
  {
    id: "large-phone",
    name: "Large Phone",
    category: "phone",
    width: 1440,
    height: 3120,
    density: 560,
    description: "Large high-DPI phone (411×891 dp)",
  },
  {
    id: "foldable-cover",
    name: "Foldable Cover",
    category: "foldable",
    width: 968,
    height: 2376,
    density: 420,
    description: "Narrow outer cover display (369×905 dp)",
  },
  {
    id: "foldable-unfolded",
    name: "Foldable Unfolded",
    category: "foldable",
    width: 1856,
    height: 2160,
    density: 420,
    description: "Wide inner foldable display (707×823 dp)",
  },
  {
    id: "tablet",
    name: "Tablet",
    category: "tablet",
    width: 1600,
    height: 2560,
    density: 320,
    description: "Medium/expanded tablet layout (800×1280 dp)",
  },
];

export interface TouchTrailEvent {
  id: string;
  sessionID: string;
  deviceId: string;
  kind: "tap" | "long-press" | "swipe" | "key";
  actor: "agent" | "human";
  nx: number;
  ny: number;
  nx2?: number;
  ny2?: number;
  label?: string;
  durationMs?: number;
  at: number;
}

export interface FilmstripEntry {
  id: string;
  sessionID: string;
  deviceId: string;
  action: string;
  label: string;
  actor: "agent" | "human" | "system";
  capturedAt: number;
  mime: "image/jpeg" | "image/png";
  dataBase64: string;
  width: number;
  height: number;
  foreground?: string;
  crashSummary?: string;
}

/** State of the Desktop bridge hosting an attached device. */
export interface SessionBridgeState {
  bridgeId: string;
  /** `reconnecting`: the bridge was lost and may still re-register and keep the lease. */
  status: "online" | "reconnecting";
  /** When `reconnecting`: the time (ms epoch) the lease is dropped unless the bridge returns. */
  graceEndsAt?: number;
}

/** One entry of the plugin's diagnostics ring buffer (`android-panel/diagnostics`). */
export interface DiagnosticEvent {
  seq: number;
  /** Time of the latest occurrence (ms epoch). */
  at: number;
  /** Dotted category: `attach`, `detach`, `bridge.register`, `display.rotate`, `rpc.error`, ... */
  kind: string;
  /** Structured code: an `AndroidErrorCode` for errors, otherwise a short reason. */
  code?: string;
  sessionID?: string;
  deviceId?: string;
  bridgeId?: string;
  message?: string;
  details?: Record<string, unknown>;
  /** Identical consecutive events are folded into one entry; this counts them. */
  count: number;
}

export interface SessionPanelState {
  sessionID: string;
  /**
   * Monotonic per-session revision, incremented on every state change. A client
   * may drop any state whose `rev` is lower than the one it already applied.
   */
  rev?: number;
  attached: boolean;
  device: DeviceRecord | null;
  activeFormFactor: FormFactorPresetId | "custom";
  agentAccess: boolean;
  busy: null | {
    opId: string;
    actor: "agent" | "human" | "system";
    action: string;
    since: number;
  };
  stream: FrameHubState;
  latestCrash: CrashReport | null;
  filmstripCount: number;
  tools: {
    adb: boolean;
    emulator: boolean;
    ffmpeg: boolean;
    aapt2: boolean;
    sdkRoot?: string;
  };
  streamSettings: {
    width: number;
    jpegQuality: number;
    maxFps: number;
    mode: "auto" | "mjpeg" | "screencap";
  };
  /** Present while a Desktop-hosted device is attached. */
  bridge?: SessionBridgeState;
}

export interface BridgeCommand {
  commandId: string;
  sessionID: string;
  deviceSerial?: string;
  op: string;
  args: Record<string, unknown>;
  blob?: { id: string; size: number; filename: string };
  deadlineMs: number;
}

export interface BridgeCommandResult {
  commandId: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string; mayHaveExecuted?: boolean };
}
