import type { BridgeRegistry } from "../bridge/bridge-registry";
import {
  evaluateDevicePolicy,
  matchGlob,
  type DevicePolicyInput,
  type DevicePolicyResult,
} from "../config/safety";
import type { ResolvedPluginOptions } from "../options";
import {
  formatAvdId,
  formatDeviceId,
  parseDeviceId,
  type AvdRecord,
  type DeviceMetadata,
  type DeviceRecord,
  type ResolvedTools,
} from "../types";
import { mapWithConcurrency } from "../util/async";
import { AndroidPanelError } from "../util/errors";
import type { AdbClient } from "./adb/client";
import { AdbClient as AdbClientClass } from "./adb/client";
import {
  getEmulatorAvdName,
  listAdbDevices,
  listLocalAvds,
  type AdbDeviceRow,
} from "./adb/discovery";
import { fetchDeviceMetadata } from "./adb/metadata";
import { buildSdkEnv, discoverTools } from "./tool-discovery";

const SERVER_HOST_ID = "host";
const METADATA_TTL_MS = 10_000;
const ENRICH_CONCURRENCY = 4;

export interface DeviceRegistryListOptions {
  refresh?: boolean;
  leases?: Map<string, { sessionID: string; leaseId: string }>;
  signal?: AbortSignal;
}

export interface DeviceRegistryListResult {
  devices: DeviceRecord[];
  avds: AvdRecord[];
  tools: ResolvedTools;
}

interface CachedMetadata {
  metadata: DeviceMetadata;
  at: number;
}

function isAbortError(err: unknown): boolean {
  return err instanceof AndroidPanelError && err.code === "OPERATION_CANCELLED";
}

/** Emulator system images report models like `sdk_gphone64_x86_64`; those make poor names. */
const GENERIC_EMULATOR_MODEL_RE =
  /^(?:sdk[ _](?:gphone|gtablet|gpc|phone|google)|google[ _]sdk|android sdk built for|sdk(?:[ _]|$)|emulator|generic)/i;

function isGenericEmulatorModel(model: string | undefined): boolean {
  return typeof model === "string" && GENERIC_EMULATOR_MODEL_RE.test(model.trim());
}

/**
 * Human-readable device name. Emulators prefer their AVD name ("Pixel 8 API 35")
 * over generic system-image models ("sdk gphone64 x86 64").
 */
function deviceDisplayName(input: {
  model?: string;
  avdName?: string;
  serial: string;
  isEmulator: boolean;
}): string {
  const avdLabel = input.avdName ? input.avdName.replace(/_/g, " ").trim() : undefined;
  const model = input.model?.trim() || undefined;
  if (avdLabel && (input.isEmulator || !model || isGenericEmulatorModel(model))) return avdLabel;
  return model ?? avdLabel ?? input.serial;
}

/** Everything the safety rules can match a device record by. */
function devicePolicyInput(
  device: Pick<DeviceRecord, "serial" | "connection" | "avdName">,
  metadata: DeviceMetadata | undefined,
): DevicePolicyInput {
  const avdName = device.avdName ?? metadata?.emulatorAvd;
  return {
    serial: device.serial,
    ...(metadata?.model ? { model: metadata.model } : {}),
    ...(metadata?.manufacturer ? { manufacturer: metadata.manufacturer } : {}),
    ...(avdName ? { avdName } : {}),
    ...(metadata?.hardwareSerial ? { hardwareSerial: metadata.hardwareSerial } : {}),
    connection: device.connection,
  };
}

/**
 * Agent policy for an AVD. A running AVD is judged like its emulator device. A
 * stopped one has no serial yet, which `allowedSerials` would count as "not
 * listed": it is allow-listed when its *name* matches an `allowedSerials`
 * pattern, and `start` is never refused for the missing serial alone, because
 * the serial it boots with is checked like any other device's afterwards.
 * `protectedAvds` applies either way.
 */
export function evaluateAvdPolicy(
  avd: { name: string; serial?: string },
  options: ResolvedPluginOptions,
  action: "start" | "other" = "other",
): DevicePolicyResult {
  const serial = avd.serial ?? "";
  const policy = evaluateDevicePolicy({ serial, avdName: avd.name }, options);
  if (serial.length > 0 || policy.agentPolicy !== "blocked") return policy;
  const listedByName = options.allowedSerials.some(
    (pattern) => pattern.length > 0 && matchGlob(pattern, avd.name),
  );
  return listedByName || action === "start" ? { protected: false, agentPolicy: "allowed" } : policy;
}

function adbSetupHint(): string {
  return (
    "Android Debug Bridge (adb) was not found. Install Android SDK Platform-Tools and add adb to PATH, " +
    "set ANDROID_HOME/ANDROID_SDK_ROOT, or pass the adbPath plugin option. " +
    "macOS: brew install --cask android-platform-tools; Linux: install adb or Android SDK platform-tools; " +
    "Windows: install Android SDK Platform-Tools."
  );
}

export class DeviceRegistry {
  readonly options: ResolvedPluginOptions;
  readonly bridgeRegistry: BridgeRegistry;

  private tools: ResolvedTools | null = null;
  private toolsPromise: Promise<ResolvedTools> | null = null;
  private adbClient: AdbClient | null = null;
  private adbClientPath: string | null = null;
  private readonly metadataCache = new Map<string, CachedMetadata>();

  constructor(options: ResolvedPluginOptions, bridgeRegistry: BridgeRegistry);
  constructor(config: { options: ResolvedPluginOptions; bridgeRegistry: BridgeRegistry });
  constructor(
    optionsOrConfig: ResolvedPluginOptions | { options: ResolvedPluginOptions; bridgeRegistry: BridgeRegistry },
    bridgeRegistry?: BridgeRegistry,
  ) {
    if (bridgeRegistry) {
      this.options = optionsOrConfig as ResolvedPluginOptions;
      this.bridgeRegistry = bridgeRegistry;
    } else {
      const config = optionsOrConfig as {
        options: ResolvedPluginOptions;
        bridgeRegistry: BridgeRegistry;
      };
      this.options = config.options;
      this.bridgeRegistry = config.bridgeRegistry;
    }
  }

  async getTools(forceRefresh = false): Promise<ResolvedTools> {
    if (!forceRefresh && this.tools) return this.tools;
    if (!forceRefresh && this.toolsPromise) return this.toolsPromise;

    let promise: Promise<ResolvedTools>;
    promise = discoverTools(this.options)
      .then((tools) => {
        this.tools = tools;
        if (this.adbClientPath !== (tools.adb.path ?? null)) {
          this.adbClient = null;
          this.adbClientPath = null;
        }
        return tools;
      })
      .finally(() => {
        if (this.toolsPromise === promise) this.toolsPromise = null;
      });
    this.toolsPromise = promise;
    return promise;
  }

  async getAdbClient(): Promise<AdbClient> {
    const tools = await this.getTools();
    const adbPath = tools.adb.path;
    if (!adbPath || tools.adb.source === "missing" || !tools.adb.runnable) {
      throw new AndroidPanelError("ADB_NOT_FOUND", adbSetupHint());
    }
    if (!this.adbClient || this.adbClientPath !== adbPath) {
      this.adbClient = new AdbClientClass(adbPath, buildSdkEnv(tools));
      this.adbClientPath = adbPath;
    }
    return this.adbClient;
  }

  getCachedMetadata(deviceId: string): DeviceMetadata | undefined {
    return this.metadataCache.get(deviceId)?.metadata;
  }

  setCachedMetadata(deviceId: string, metadata: DeviceMetadata, at: number = Date.now()): void {
    this.metadataCache.set(deviceId, { metadata, at });
  }

  invalidateMetadata(deviceId?: string): void {
    if (deviceId === undefined) this.metadataCache.clear();
    else this.metadataCache.delete(deviceId);
  }

  /**
   * Returns `device` with freshly loaded metadata applied: the policy is
   * re-evaluated (the hardware serial of a wireless device is only known once
   * metadata loads) and a generic emulator name is replaced by the AVD name.
   */
  applyMetadata(device: DeviceRecord, metadata: DeviceMetadata, at: number = Date.now()): DeviceRecord {
    const avdName = device.avdName ?? metadata.emulatorAvd;
    const isEmulator = device.kind === "emulator" || device.connection === "emulator";
    const policy = evaluateDevicePolicy(devicePolicyInput(device, metadata), this.options);
    if (device.source === "server") this.metadataCache.set(device.id, { metadata, at });
    const genericName =
      !device.name || device.name === device.serial || isGenericEmulatorModel(device.name.replace(/ /g, "_"));
    const name = genericName
      ? deviceDisplayName({
          ...(metadata.model ? { model: metadata.model } : {}),
          ...(avdName ? { avdName } : {}),
          serial: device.serial,
          isEmulator,
        })
      : device.name;
    return {
      ...device,
      name,
      ...(avdName ? { avdName } : {}),
      metadata,
      metadataAt: at,
      protected: policy.protected,
      agentPolicy: policy.agentPolicy,
    };
  }

  /**
   * Returns `device` with this server's protection policy applied. A record's
   * own `protected`/`agentPolicy` are never trusted: a Desktop bridge reports
   * its devices as unprotected, and only this evaluation knows the options.
   */
  applyPolicy(device: DeviceRecord): DeviceRecord {
    const avdName = device.avdName ?? device.metadata?.emulatorAvd;
    const policy = evaluateDevicePolicy(devicePolicyInput(device, device.metadata), this.options);
    return {
      ...device,
      ...(avdName ? { avdName } : {}),
      protected: policy.protected,
      agentPolicy: policy.agentPolicy,
    };
  }

  /** Devices reported by Desktop bridges, normalized and with this server's policy applied. */
  listBridgeDevices(leases?: Map<string, { sessionID: string; leaseId: string }>): DeviceRecord[] {
    return this.bridgeRegistry.listDevices().map((raw) => this.normalizeBridgeDevice(raw, leases));
  }

  async refreshDeviceMetadata(
    deviceId: string,
    signal?: AbortSignal,
  ): Promise<DeviceMetadata | undefined> {
    const parsed = parseDeviceId(deviceId);
    if (!parsed || parsed.source !== "server" || !parsed.serial) return undefined;
    const adb = await this.getAdbClient();
    const metadata = await fetchDeviceMetadata(adb, parsed.serial, {
      signal,
      isEmulator: parsed.serial.startsWith("emulator-"),
    });
    this.metadataCache.set(deviceId, { metadata, at: Date.now() });
    return metadata;
  }

  async listAll(opts: DeviceRegistryListOptions = {}): Promise<DeviceRegistryListResult> {
    if (opts.signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Device listing cancelled");
    }
    const tools = await this.getTools(opts.refresh === true);
    const leases = opts.leases;
    const serverDevices: DeviceRecord[] = [];
    const serverAvds: AvdRecord[] = [];
    const runningAvdSerials = new Map<string, string>();

    let adb: AdbClient | null = null;
    let adbRows: AdbDeviceRow[] = [];
    if (tools.adb.runnable && tools.adb.path) {
      try {
        adb = await this.getAdbClient();
        adbRows = await listAdbDevices(adb, opts.signal);
      } catch (err) {
        if (opts.signal?.aborted || isAbortError(err)) throw err;
        adbRows = [];
      }
    }

    if (adb && adbRows.length > 0) {
      const currentAdb = adb;
      const enriched = await mapWithConcurrency(adbRows, ENRICH_CONCURRENCY, async (row) => {
        const deviceId = formatDeviceId({
          source: "server",
          hostId: SERVER_HOST_ID,
          serial: row.serial,
        });
        let metadata: DeviceMetadata | undefined;
        let metadataAt: number | undefined;
        let error: string | undefined;
        const cached = this.metadataCache.get(deviceId);
        const now = Date.now();

        if (row.state === "device") {
          if (!opts.refresh && cached && now - cached.at < METADATA_TTL_MS) {
            metadata = cached.metadata;
            metadataAt = cached.at;
          } else {
            try {
              metadata = await fetchDeviceMetadata(currentAdb, row.serial, {
                signal: opts.signal,
                isEmulator: row.isEmulator,
              });
              metadataAt = Date.now();
              this.metadataCache.set(deviceId, { metadata, at: metadataAt });
            } catch (err) {
              if (opts.signal?.aborted || isAbortError(err)) throw err;
              if (cached) {
                metadata = cached.metadata;
                metadataAt = cached.at;
              }
              error = err instanceof Error ? err.message : String(err);
            }
          }
        }

        let avdName = metadata?.emulatorAvd;
        if (
          (row.isEmulator || row.connection === "emulator") &&
          row.state === "device" &&
          !avdName
        ) {
          try {
            avdName = await getEmulatorAvdName(currentAdb, row.serial, opts.signal);
          } catch (err) {
            if (opts.signal?.aborted || isAbortError(err)) throw err;
          }
        }
        if (avdName) runningAvdSerials.set(avdName, row.serial);

        const modelHint = row.modelHint?.replace(/_/g, " ");
        const isEmulator = row.isEmulator || row.connection === "emulator";
        const hardwareSerial = (metadata as (DeviceMetadata & { hardwareSerial?: string }) | undefined)
          ?.hardwareSerial;
        const policyInput: Parameters<typeof evaluateDevicePolicy>[0] & {
          hardwareSerial?: string;
          connection?: DeviceRecord["connection"];
        } = {
          serial: row.serial,
          ...((metadata?.model ?? modelHint)
            ? { model: metadata?.model ?? modelHint }
            : {}),
          ...(metadata?.manufacturer ? { manufacturer: metadata.manufacturer } : {}),
          ...(avdName ? { avdName } : {}),
          ...(hardwareSerial ? { hardwareSerial } : {}),
          connection: row.connection,
        };
        const policy = evaluateDevicePolicy(policyInput, this.options);
        const model = metadata?.model ?? modelHint;
        const name = deviceDisplayName({
          ...(model ? { model } : {}),
          ...(avdName ? { avdName } : {}),
          serial: row.serial,
          isEmulator,
        });
        const record: DeviceRecord = {
          id: deviceId,
          key: { source: "server", hostId: SERVER_HOST_ID, serial: row.serial },
          source: "server",
          kind: isEmulator ? "emulator" : "physical",
          serial: row.serial,
          name,
          ...(avdName ? { avdName } : {}),
          state: row.state,
          connection: row.connection,
          attachable: row.state === "device",
          protected: policy.protected,
          agentPolicy: policy.agentPolicy,
          ownedBy: leases?.get(deviceId) ?? leases?.get(row.serial) ?? null,
          ...(metadata ? { metadata } : {}),
          ...(metadataAt !== undefined ? { metadataAt } : {}),
          ...(error ? { error } : {}),
        };
        return record;
      });
      serverDevices.push(...enriched);
    }

    const emulatorPath = tools.emulator.runnable ? tools.emulator.path : undefined;
    let localAvds: Array<{
      name: string;
      apiLevel?: number;
      target?: string;
      deviceProfile?: string;
      abi?: string;
    }> = [];
    try {
      localAvds = await listLocalAvds(emulatorPath, buildSdkEnv(tools), opts.signal);
    } catch (err) {
      if (opts.signal?.aborted || isAbortError(err)) throw err;
      localAvds = [];
    }

    for (const avd of localAvds) {
      const serial = runningAvdSerials.get(avd.name);
      const runningDevice = serial
        ? serverDevices.find((device) => device.serial === serial)
        : undefined;
      const policy = evaluateAvdPolicy({ name: avd.name, ...(serial ? { serial } : {}) }, this.options);
      const record: AvdRecord = {
        id: formatAvdId("server", SERVER_HOST_ID, avd.name),
        name: avd.name,
        source: "server",
        hostId: SERVER_HOST_ID,
        ...(avd.apiLevel !== undefined ? { apiLevel: avd.apiLevel } : {}),
        ...(avd.target !== undefined ? { target: avd.target } : {}),
        ...(avd.deviceProfile !== undefined ? { deviceProfile: avd.deviceProfile } : {}),
        ...(avd.abi !== undefined ? { abi: avd.abi } : {}),
        state: serial ? "running" : "stopped",
        ...(serial ? { serial } : {}),
        protected: policy.protected || runningDevice?.protected === true,
      };
      serverAvds.push(record);
    }

    const bridgeDevices = this.listBridgeDevices(leases);

    const bridgeAvds: AvdRecord[] = this.bridgeRegistry.listAvds().map((raw) => {
      const parsed = typeof raw.id === "string" ? parseDeviceId(raw.id) : null;
      const name =
        typeof raw.name === "string" && raw.name.length > 0
          ? raw.name
          : parsed?.avdName ?? (typeof raw.id === "string" ? raw.id : "avd");
      const hostId = raw.hostId ?? parsed?.hostId ?? "bridge";
      const id =
        typeof raw.id === "string" && raw.id.length > 0
          ? raw.id
          : formatAvdId("desktop", hostId, name);
      const serial =
        typeof raw.serial === "string" && raw.serial.length > 0 ? raw.serial : undefined;
      const state = raw.state ?? (serial ? "running" : "stopped");
      const policy = evaluateAvdPolicy({ name, ...(serial ? { serial } : {}) }, this.options);
      return {
        ...raw,
        id,
        name,
        source: "desktop",
        hostId,
        state,
        ...(serial ? { serial } : {}),
        protected: policy.protected,
      };
    });

    return {
      devices: [...serverDevices, ...bridgeDevices],
      avds: [...serverAvds, ...bridgeAvds],
      tools,
    };
  }

  private normalizeBridgeDevice(
    raw: DeviceRecord,
    leases?: Map<string, { sessionID: string; leaseId: string }>,
  ): DeviceRecord {
    const parsed = typeof raw.id === "string" ? parseDeviceId(raw.id) : null;
    const hostId = raw.key?.hostId ?? parsed?.hostId ?? "bridge";
    const serial =
      typeof raw.serial === "string" && raw.serial.length > 0
        ? raw.serial
        : parsed?.serial ?? "";
    const key =
      raw.key && raw.key.source === "desktop"
        ? raw.key
        : { source: "desktop" as const, hostId, serial };
    const id = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : formatDeviceId(key);
    const state = raw.state ?? "unknown";
    const kind =
      raw.kind ??
      (serial.startsWith("emulator-") || raw.connection === "emulator"
        ? "emulator"
        : "physical");
    const connection =
      raw.connection ??
      (serial.startsWith("emulator-")
        ? "emulator"
        : serial.includes("._adb-tls-") || serial.includes("._tcp")
          ? "mdns"
          : /^\[[0-9a-fA-F:%]+\]:\d+$/.test(serial) || /^[^:\s]+:\d+$/.test(serial)
            ? "network"
            : "usb");
    const avdName =
      typeof raw.avdName === "string" && raw.avdName.length > 0
        ? raw.avdName
        : typeof raw.metadata?.emulatorAvd === "string" && raw.metadata.emulatorAvd.length > 0
          ? raw.metadata.emulatorAvd
          : undefined;
    const rawMeta = raw.metadata as (DeviceMetadata & { hardwareSerial?: string }) | undefined;
    const hardwareSerial =
      typeof rawMeta?.hardwareSerial === "string" && rawMeta.hardwareSerial.length > 0
        ? rawMeta.hardwareSerial
        : undefined;
    const policyInput: Parameters<typeof evaluateDevicePolicy>[0] & {
      hardwareSerial?: string;
      connection?: DeviceRecord["connection"];
    } = {
      serial,
      ...(raw.metadata?.model ? { model: raw.metadata.model } : {}),
      ...(raw.metadata?.manufacturer
        ? { manufacturer: raw.metadata.manufacturer }
        : {}),
      ...(avdName ? { avdName } : {}),
      ...(hardwareSerial ? { hardwareSerial } : {}),
      connection,
    };
    const policy = evaluateDevicePolicy(policyInput, this.options);
    const rawName = typeof raw.name === "string" && raw.name.length > 0 ? raw.name : undefined;
    const name =
      rawName && !(avdName && kind === "emulator" && isGenericEmulatorModel(rawName.replace(/ /g, "_")))
        ? rawName
        : deviceDisplayName({
            ...(raw.metadata?.model ? { model: raw.metadata.model } : {}),
            ...(avdName ? { avdName } : {}),
            serial: serial || id,
            isEmulator: kind === "emulator",
          });
    return {
      ...raw,
      id,
      key,
      source: "desktop",
      kind,
      serial,
      name,
      ...(avdName ? { avdName } : {}),
      state,
      connection,
      attachable: state === "device",
      protected: policy.protected,
      agentPolicy: policy.agentPolicy,
      ownedBy: leases?.get(id) ?? (serial ? leases?.get(serial) : undefined) ?? null,
    };
  }
}
