import type { ResolvedPluginOptions } from "../options.ts";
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
}

export interface DevicePolicyResult {
  protected: boolean;
  agentPolicy: "allowed" | "protected" | "blocked";
  reason?: string;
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
 * Precedence:
 * 1. `protectedSerials` -> hard block for the agent (read-only), never overridable.
 * 2. `allowedSerials` -> explicit serial allowlist match grants full agent access.
 * 3. `protectedModels` -> protected (overridable with `allowProtectedAgent`).
 * 4. `protectedAvds` -> protected (overridable with `allowProtectedAgent`).
 * 5. When `allowedSerials` is non-empty and the serial is not listed -> blocked.
 */
export function evaluateDevicePolicy(input: DevicePolicyInput, options: ResolvedPluginOptions): DevicePolicyResult {
  const serial = input.serial ?? "";

  const serialMatch = firstMatchingPattern(options.protectedSerials, [serial]);
  if (serialMatch) {
    return {
      protected: true,
      agentPolicy: "blocked",
      reason: `Serial "${serial}" matches protected serial pattern "${serialMatch.pattern}"`,
    };
  }

  if (options.allowedSerials.length > 0) {
    const allowed = firstMatchingPattern(options.allowedSerials, [serial]);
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
