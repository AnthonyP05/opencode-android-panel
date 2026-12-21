import type { ResolvedPluginOptions } from "../options.ts";
import type { DeviceConnection } from "../types.ts";
import { AndroidPanelError } from "../util/errors.ts";

/**
 * Case-insensitive glob matcher supporting `*` (any sequence) and `?` (single char).
 * Implemented iteratively with no regular expressions so untrusted patterns cannot
 * trigger catastrophic backtracking.
 */
export function matchGlob(pattern: string, value: string): boolean {
  const p = pattern.toLowerCase();
  const s = value.toLowerCase();
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      pi++;
      si++;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

export interface DevicePolicyInput {
  serial: string;
  model?: string;
  manufacturer?: string;
  avdName?: string;
  /**
   * Hardware serial (`ro.serialno`). Wireless transports expose the device under
   * `host:port` or an mDNS service name, so protection patterns written against
   * the USB serial must also be checked against this value.
   */
  hardwareSerial?: string;
  /** Transport the device is attached over; inferred from `serial` when omitted. */
  connection?: DeviceConnection;
}

export interface DevicePolicyResult {
  protected: boolean;
  agentPolicy: "allowed" | "protected" | "blocked";
  reason?: string;
}

const MDNS_CONNECT_SERIAL_RE = /^adb-(.+)-[^-.]+\._adb-tls-connect\._tcp\.?$/i;

/**
 * Extract the hardware serial embedded in an ADB-over-Wi-Fi mDNS serial such as
 * `adb-<serialno>-<random>._adb-tls-connect._tcp`.
 */
export function extractMdnsHardwareSerial(serial: string | undefined): string | undefined {
  if (typeof serial !== "string" || serial.length === 0) return undefined;
  const match = MDNS_CONNECT_SERIAL_RE.exec(serial);
  const value = match?.[1]?.trim();
  return value ? value : undefined;
}

function inferConnection(serial: string): DeviceConnection {
  if (serial.startsWith("emulator-")) return "emulator";
  if (serial.includes("._adb-tls-") || serial.includes("._tcp")) return "mdns";
  if (/^\[[^\]]+\]:\d+$/.test(serial) || /^[^:\s]+:\d+$/.test(serial)) return "network";
  return "unknown";
}

function firstMatchingPattern(patterns: string[], candidates: string[]): { pattern: string; candidate: string } | null {
  for (const pattern of patterns) {
    if (!pattern) continue;
    for (const candidate of candidates) {
      if (!candidate) continue;
      if (matchGlob(pattern, candidate)) return { pattern, candidate };
    }
  }
  return null;
}

/**
 * Evaluates whether a device is protected and how the agent may interact with it.
 *
 * Serial patterns are matched against every identity the device is known by:
 * the adb transport serial, the hardware serial (`ro.serialno`) and the serial
 * embedded in an mDNS service name.
 *
 * Precedence:
 * 1. `protectedSerials` -> hard block for the agent (read-only), never overridable.
 * 2. Wireless (`network`/`mdns`) devices whose hardware serial is not yet known
 *    are treated as protected while `protectedSerials` is configured, so a
 *    protected phone cannot be reached by reconnecting it over Wi-Fi.
 * 3. `allowedSerials` -> explicit serial allowlist match grants full agent access.
 * 4. `protectedModels` -> protected (overridable with `allowProtectedAgent`).
 * 5. `protectedAvds` -> protected (overridable with `allowProtectedAgent`).
 * 6. When `allowedSerials` is non-empty and the serial is not listed -> blocked.
 */
export function evaluateDevicePolicy(input: DevicePolicyInput, options: ResolvedPluginOptions): DevicePolicyResult {
  const serial = input.serial ?? "";
  const hardwareSerial =
    typeof input.hardwareSerial === "string" && input.hardwareSerial.trim().length > 0
      ? input.hardwareSerial.trim()
      : undefined;
  const mdnsSerial = extractMdnsHardwareSerial(serial);
  const identities = [...new Set([serial, hardwareSerial, mdnsSerial].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  ))];

  const serialMatch = firstMatchingPattern(options.protectedSerials, identities);
  if (serialMatch) {
    const via = serialMatch.candidate !== serial ? ` (hardware serial "${serialMatch.candidate}")` : "";
    return {
      protected: true,
      agentPolicy: "blocked",
      reason: `Serial "${serial}"${via} matches protected serial pattern "${serialMatch.pattern}"`,
    };
  }

  const connection =
    input.connection !== undefined && input.connection !== "unknown"
      ? input.connection
      : inferConnection(serial);
  if (
    options.protectedSerials.length > 0 &&
    (connection === "network" || connection === "mdns") &&
    !hardwareSerial &&
    !mdnsSerial
  ) {
    return {
      protected: true,
      agentPolicy: "protected",
      reason: `Wireless device "${serial}" is treated as protected until its hardware serial is known`,
    };
  }

  if (options.allowedSerials.length > 0) {
    const allowed = firstMatchingPattern(options.allowedSerials, identities);
    if (allowed) {
      return { protected: false, agentPolicy: "allowed" };
    }
  }

  const modelCandidates: string[] = [];
  if (input.model) modelCandidates.push(input.model);
  if (input.manufacturer) modelCandidates.push(input.manufacturer);
  if (input.manufacturer && input.model) modelCandidates.push(`${input.manufacturer} ${input.model}`);
  const modelMatch = firstMatchingPattern(options.protectedModels, modelCandidates);
  if (modelMatch) {
    return {
      protected: true,
      agentPolicy: "protected",
      reason: `Device matches protected model pattern "${modelMatch.pattern}"`,
    };
  }

  if (input.avdName) {
    const avdMatch = firstMatchingPattern(options.protectedAvds, [input.avdName]);
    if (avdMatch) {
      return {
        protected: true,
        agentPolicy: "protected",
        reason: `AVD "${input.avdName}" matches protected AVD pattern "${avdMatch.pattern}"`,
      };
    }
  }

  if (options.allowedSerials.length > 0) {
    return {
      protected: false,
      agentPolicy: "blocked",
      reason: `Serial "${serial}" is not in allowedSerials`,
    };
  }

  return { protected: false, agentPolicy: "allowed" };
}

/**
 * Throws when an agent attempts a mutating action that policy forbids.
 * Read-only calls are always allowed.
 */
export function assertAgentDeviceAllowed(
  device: { serial: string; protected: boolean; agentPolicy: "allowed" | "protected" | "blocked" },
  options: ResolvedPluginOptions,
  mutating: boolean,
): void {
  if (!mutating) return;

  if (device.agentPolicy === "blocked") {
    throw new AndroidPanelError("DEVICE_BLOCKED", `Device ${device.serial} is blocked for agent actions`, {
      details: { serial: device.serial, agentPolicy: device.agentPolicy },
    });
  }

  if (device.agentPolicy === "protected" || device.protected) {
    if (options.allowProtectedAgent) return;
    throw new AndroidPanelError("DEVICE_PROTECTED", `Device ${device.serial} is protected from agent actions`, {
      details: { serial: device.serial, agentPolicy: device.agentPolicy },
    });
  }
}
