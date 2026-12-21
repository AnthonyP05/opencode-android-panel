// Shared JSDoc typedefs mirroring src/types.ts for strict checkJs.

"use strict";

/** @typedef {"server" | "desktop"} SourceKind */
/** @typedef {"device" | "offline" | "unauthorized" | "authorizing" | "connecting" | "recovery" | "rescue" | "sideload" | "bootloader" | "host" | "detached" | "no-permissions" | "unknown"} DeviceState */
/** @typedef {"on" | "off" | "doze" | "dreaming"} ScreenState */
/** @typedef {"usb" | "emulator" | "network" | "mdns" | "unknown"} DeviceConnection */
/** @typedef {0 | 1 | 2 | 3} Rotation */

/**
 * @typedef {{
 *   source: SourceKind,
 *   hostId: string,
 *   serial: string,
 * }} DeviceKey
 */

/**
 * @typedef {{
 *   physicalWidth: number,
 *   physicalHeight: number,
 *   overrideWidth?: number,
 *   overrideHeight?: number,
 *   width: number,
 *   height: number,
 *   density: number,
 *   physicalDensity?: number,
 *   scale: number,
 *   rotation: Rotation,
 *   orientation: "portrait" | "landscape",
 * }} DeviceDisplay
 */

/**
 * @typedef {{
 *   level: number,
 *   status: "charging" | "discharging" | "full" | "not-charging" | "unknown",
 *   temperatureC?: number,
 * }} DeviceBattery
 */

/**
 * @typedef {{
 *   packageName: string,
 *   activity?: string,
 *   component?: string,
 * }} ForegroundApp
 */

/**
 * @typedef {{
 *   model: string,
 *   manufacturer: string,
 *   androidRelease: string,
 *   sdkInt: number,
 *   abi: string,
 *   display: DeviceDisplay,
 *   battery?: DeviceBattery,
 *   foreground?: ForegroundApp,
 *   screenOn?: boolean,
 *   screenState?: ScreenState,
 *   screenLocked?: boolean,
 *   lockSecure?: boolean,
 *   activeDisplayId?: string,
 *   hardwareSerial?: string,
 *   bootCompleted?: boolean,
 *   emulatorAvd?: string,
 *   darkMode?: boolean,
 * }} DeviceMetadata
 */

/**
 * @typedef {{
 *   id: string,
 *   key: DeviceKey,
 *   source: SourceKind,
 *   kind: "physical" | "emulator",
 *   serial: string,
 *   name: string,
 *   avdName?: string,
 *   state: DeviceState,
 *   connection: DeviceConnection,
 *   attachable: boolean,
 *   protected: boolean,
 *   agentPolicy: "allowed" | "protected" | "blocked",
 *   ownedBy: { sessionID: string, leaseId: string } | null,
 *   metadata?: DeviceMetadata,
 *   metadataAt?: number,
 *   error?: string,
 * }} DeviceRecord
 */

/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   source: SourceKind,
 *   hostId: string,
 *   apiLevel?: number,
 *   target?: string,
 *   deviceProfile?: string,
 *   abi?: string,
 *   state: "stopped" | "booting" | "running",
 *   serial?: string,
 *   protected: boolean,
 *   error?: string,
 * }} AvdRecord
 */

/**
 * @typedef {{
 *   path?: string,
 *   source: "option" | "env" | "sdk" | "path" | "missing",
 *   runnable: boolean,
 *   version?: string,
 * }} ToolInfo
 */

/**
 * @typedef {{
 *   id: string,
 *   timestamp: string,
 *   pid: number,
 *   tid: number,
 *   level: "V" | "D" | "I" | "W" | "E" | "F",
 *   tag: string,
 *   message: string,
 *   raw: string,
 * }} LogcatEntry
 */

/**
 * @typedef {{
 *   id: string,
 *   detectedAt: number,
 *   timestamp: string,
 *   processName?: string,
 *   pid?: number,
 *   exception: string,
 *   summary: string,
 *   stackTrace: string,
 *   packageName?: string,
 * }} CrashReport
 */

/**
 * @typedef {{
 *   relativePath: string,
 *   sizeBytes: number,
 *   mtimeMs: number,
 *   variant: "debug" | "release" | "profile" | "unknown",
 *   framework: "gradle" | "flutter" | "react-native" | "unknown",
 *   packageName?: string,
 *   launchableActivity?: string,
 *   versionName?: string,
 *   versionCode?: string,
 *   label?: string,
 * }} ApkCandidate
 */

/**
 * @typedef {{
 *   id: string,
 *   sessionID: string,
 *   deviceId: string,
 *   kind: "tap" | "long-press" | "swipe" | "key",
 *   actor: "agent" | "human",
 *   nx: number,
 *   ny: number,
 *   nx2?: number,
 *   ny2?: number,
 *   label?: string,
 *   durationMs?: number,
 *   at: number,
 * }} TouchTrailEvent
 */

/**
 * Filmstrip lists and events carry metadata only; `filmstrip({ action: "get", entryId })`
 * returns the entry with `dataBase64`.
 * @typedef {{
 *   id: string,
 *   sessionID: string,
 *   deviceId: string,
 *   action: string,
 *   label: string,
 *   actor: "agent" | "human" | "system",
 *   capturedAt: number,
 *   mime: "image/jpeg" | "image/png",
 *   dataBase64?: string,
 *   width: number,
 *   height: number,
 *   foreground?: string,
 *   crashSummary?: string,
 * }} FilmstripEntry
 */

/**
 * @typedef {"native" | "compact-phone" | "standard-phone" | "large-phone" | "foldable-cover" | "foldable-unfolded" | "tablet"} FormFactorPresetId
 */

/**
 * @typedef {{
 *   active: boolean,
 *   starting: boolean,
 *   backend?: "screenrecord" | "screencap-ffmpeg" | "screencap-png",
 *   width?: number,
 *   height?: number,
 *   targetFps: number,
 *   fps: number,
 *   lastFrameAt?: number,
 *   lastError?: string,
 *   consecutiveFailures: number,
 * }} FrameHubState
 */

/**
 * @typedef {{
 *   seq: number,
 *   etag: string,
 *   mime: "image/jpeg" | "image/png",
 *   dataBase64: string,
 *   width: number,
 *   height: number,
 *   deviceWidth: number,
 *   deviceHeight: number,
 *   rotation: Rotation,
 *   capturedAt: number,
 *   backend: "screenrecord" | "screencap-ffmpeg" | "screencap-png",
 * }} FramePayload
 */

/** @typedef {{ opId: string, actor: "agent" | "human" | "system", action: string, since: number }} PanelBusy */

/**
 * @typedef {{
 *   sessionID: string,
 *   attached: boolean,
 *   device: DeviceRecord | null,
 *   activeFormFactor: FormFactorPresetId | "custom",
 *   agentAccess: boolean,
 *   busy: PanelBusy | null,
 *   stream: FrameHubState,
 *   latestCrash: CrashReport | null,
 *   filmstripCount: number,
 *   tools: { adb: boolean, emulator: boolean, ffmpeg: boolean, aapt2: boolean, sdkRoot?: string },
 *   streamSettings: { width: number, jpegQuality: number, maxFps: number, mode: "auto" | "mjpeg" | "screencap" },
 * }} SessionPanelState
 */

/**
 * @typedef {{
 *   commandId: string,
 *   sessionID: string,
 *   deviceSerial?: string,
 *   op: string,
 *   args: Record<string, any>,
 *   blob?: { id: string, size: number, filename: string },
 *   deadlineMs: number,
 * }} BridgeCommand
 */

module.exports = {};
