import type { DeviceState } from "../../types";
import { sleep } from "../../util/async";
import { AndroidPanelError } from "../../util/errors";
import type { AdbClient } from "./client";
import { listAdbDevices } from "./discovery";

/** States a freshly connected transport passes through before becoming `device` or `unauthorized`. */
const TRANSITIONAL_CONNECT_STATES: ReadonlySet<DeviceState> = new Set<DeviceState>([
  "offline",
  "connecting",
  "authorizing",
]);
const CONNECT_APPEAR_TIMEOUT_MS = 5_000;
/** Longer wait once the device is visible but still handshaking or awaiting the RSA prompt. */
const CONNECT_HANDSHAKE_TIMEOUT_MS = 12_000;

export interface MdnsService {
  serviceName: string;
  type: "connect" | "pairing" | "other";
  address: string;
}

export function validateWirelessAddress(address: string): string {
  if (typeof address !== "string" || address.length === 0 || address.length > 255) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Wireless address must be host:port");
  }
  if (/[\u0000-\u001f\u007f\s]/.test(address)) {
    throw new AndroidPanelError(
      "INVALID_ARGUMENT",
      "Wireless address must not contain whitespace or control characters",
    );
  }
  if (address.startsWith("-")) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Wireless address must not start with '-'");
  }

  let host: string;
  let portText: string;
  if (address.startsWith("[")) {
    const match = /^\[([^\[\]]+)\]:(\d{1,5})$/.exec(address);
    if (!match || !match[1] || !match[2]) {
      throw new AndroidPanelError(
        "INVALID_ARGUMENT",
        "Invalid IPv6 wireless address; expected [ipv6]:port",
      );
    }
    host = match[1];
    portText = match[2];
    if (!/^[0-9A-Fa-f:.%A-Za-z0-9_-]+$/.test(host) || !host.includes(":")) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Invalid IPv6 host in wireless address");
    }
  } else {
    const firstColon = address.indexOf(":");
    const lastColon = address.lastIndexOf(":");
    if (firstColon <= 0 || firstColon !== lastColon) {
      throw new AndroidPanelError(
        "INVALID_ARGUMENT",
        "Wireless address must be host:port or [ipv6]:port",
      );
    }
    host = address.slice(0, lastColon);
    portText = address.slice(lastColon + 1);
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,253}[A-Za-z0-9])?$/.test(host)) {
      throw new AndroidPanelError("INVALID_ARGUMENT", "Invalid host in wireless address");
    }
  }

  if (!/^\d{1,5}$/.test(portText)) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Wireless port must be between 1 and 65535");
  }
  const port = Number.parseInt(portText, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Wireless port must be between 1 and 65535");
  }
  return address;
}

export function validatePairingCode(code: string): string {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    throw new AndroidPanelError("INVALID_ARGUMENT", "Pairing code must be exactly 6 digits");
  }
  return code;
}

function classifyMdnsType(token: string): "connect" | "pairing" | "other" | undefined {
  const lower = token.toLowerCase();
  if (lower.includes("_adb-tls-pairing") || lower.includes("adb-tls-pairing") || lower === "pairing") {
    return "pairing";
  }
  if (lower.includes("_adb-tls-connect") || lower.includes("adb-tls-connect") || lower === "connect") {
    return "connect";
  }
  if (lower.includes("_adb._tcp") || lower.includes("_adb.") || lower === "mdns") {
    return "other";
  }
  return undefined;
}

function looksLikeWirelessAddress(token: string): boolean {
  try {
    validateWirelessAddress(token);
    return true;
  } catch {
    return false;
  }
}

export function parseMdnsServicesOutput(stdout: string): MdnsService[] {
  const services: MdnsService[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^list of/i.test(line)) continue;
    if (/^adb server/i.test(line) || /^adb:/i.test(line) || /^daemon\b/i.test(line)) continue;
    if (line.startsWith("*")) continue;

    const tokens = line.includes("\t")
      ? line
          .split(/\t+/)
          .map((token) => token.trim())
          .filter((token) => token.length > 0)
      : line.split(/\s+/).filter((token) => token.length > 0);
    if (tokens.length < 2) continue;

    let addressIdx = -1;
    for (let i = tokens.length - 1; i >= 1; i -= 1) {
      if (looksLikeWirelessAddress(tokens[i] as string)) {
        addressIdx = i;
        break;
      }
    }
    if (addressIdx < 0) continue;
    const address = tokens[addressIdx] as string;
    const others = tokens.filter((_, index) => index !== addressIdx);

    let type: MdnsService["type"] = "other";
    let typeIdx = -1;
    for (let i = 0; i < others.length; i += 1) {
      const cls = classifyMdnsType(others[i] as string);
      if (cls === "connect" || cls === "pairing") {
        type = cls;
        typeIdx = i;
        break;
      }
    }
    if (typeIdx < 0) {
      for (let i = 0; i < others.length; i += 1) {
        const cls = classifyMdnsType(others[i] as string);
        if (cls) {
          type = cls;
          typeIdx = i;
          break;
        }
      }
    }

    let serviceName = others
      .filter((_, index) => index !== typeIdx)
      .join(" ")
      .trim();
    if (!serviceName) serviceName = (others[0] ?? "").trim();
    if (!serviceName) continue;

    const key = `${serviceName}|${address}|${type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    services.push({ serviceName, type, address });
  }
  return services;
}

export async function discoverWirelessMdns(
  adb: AdbClient,
  signal?: AbortSignal,
): Promise<MdnsService[]> {
  const result = await adb.exec(["mdns", "services"], {
    timeoutMs: 10_000,
    maxOutputBytes: 512 * 1024,
    signal,
  });
  if (result.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "mDNS discovery cancelled");
  }
  if (result.timedOut) {
    throw new AndroidPanelError("OPERATION_TIMEOUT", "mDNS discovery timed out");
  }
  const stdout = adb.assertSuccess(result, "Discover wireless ADB services");
  return parseMdnsServicesOutput(stdout);
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("******");
}

export async function pairWirelessDevice(
  adb: AdbClient,
  address: string,
  code: string,
  signal?: AbortSignal,
): Promise<{ ok: true; message: string }> {
  const safeAddress = validateWirelessAddress(address);
  const safeCode = validatePairingCode(code);
  let result;
  try {
    result = await adb.exec(["pair", safeAddress, safeCode], {
      timeoutMs: 30_000,
      maxOutputBytes: 512 * 1024,
      signal,
    });
  } catch (err) {
    if (err instanceof AndroidPanelError && err.code === "OPERATION_CANCELLED") throw err;
    const raw = err instanceof Error ? err.message : String(err);
    throw new AndroidPanelError(
      "WIRELESS_FAILED",
      `Wireless pairing failed: ${redactSecret(raw, safeCode).slice(0, 300)}`,
    );
  }
  if (result.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Wireless pairing cancelled");
  }
  if (result.timedOut) {
    throw new AndroidPanelError("OPERATION_TIMEOUT", "Wireless pairing timed out");
  }
  const rawOutput = `${result.stdout}\n${result.stderr}`.trim();
  const lower = rawOutput.toLowerCase();
  const success =
    result.ok &&
    /successfully paired|paired to/i.test(lower) &&
    !/\b(failed|failure|error|could not|cannot|unable|wrong|invalid)\b/.test(lower);
  if (!success) {
    const safeDetail = redactSecret(rawOutput.slice(0, 300), safeCode);
    const message = safeDetail
      ? `Wireless pairing failed: ${safeDetail}`
      : "Wireless pairing failed";
    throw new AndroidPanelError("WIRELESS_FAILED", redactSecret(message, safeCode));
  }
  const line =
    rawOutput.split(/\r?\n/).find((entry) => /paired/i.test(entry)) ??
    `Successfully paired with ${safeAddress}`;
  return { ok: true, message: redactSecret(line.trim(), safeCode) };
}

function extractHostFromAddress(address: string): string | undefined {
  if (address.startsWith("[")) {
    const match = /^\[([^\]]+)\]/.exec(address);
    return match?.[1];
  }
  const colon = address.lastIndexOf(":");
  return colon > 0 ? address.slice(0, colon) : undefined;
}

export async function connectWirelessDevice(
  adb: AdbClient,
  address: string,
  signal?: AbortSignal,
): Promise<{ ok: true; serial: string; message: string }> {
  const safeAddress = validateWirelessAddress(address);
  const result = await adb.exec(["connect", safeAddress], {
    timeoutMs: 20_000,
    maxOutputBytes: 512 * 1024,
    signal,
  });
  if (result.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Wireless connect cancelled");
  }
  if (result.timedOut) {
    throw new AndroidPanelError("OPERATION_TIMEOUT", "Wireless connect timed out");
  }
  const rawOutput = `${result.stdout}\n${result.stderr}`.trim();
  const lower = rawOutput.toLowerCase();
  if (
    !result.ok ||
    /\b(failed|cannot connect|unable to connect|could not connect|refused|no route|timed out|error)\b/.test(
      lower,
    )
  ) {
    throw new AndroidPanelError(
      "WIRELESS_FAILED",
      `Wireless connect failed: ${rawOutput.slice(0, 300) || "no response"}`,
    );
  }
  if (rawOutput && !/connected to|already connected/i.test(lower)) {
    throw new AndroidPanelError(
      "WIRELESS_FAILED",
      `Wireless connect failed: ${rawOutput.slice(0, 300)}`,
    );
  }

  let hintSerial: string | undefined;
  const connectedMatch = /(?:already )?connected to\s+(\S+)/i.exec(rawOutput);
  if (connectedMatch && connectedMatch[1]) {
    const candidate = connectedMatch[1].replace(/[.,;]+$/, "");
    if (/^[A-Za-z0-9._:\[\]-]+$/.test(candidate)) hintSerial = candidate;
  }
  const host = extractHostFromAddress(safeAddress);
  const isTarget = (row: { serial: string; connection: string }): boolean => {
    if (row.serial === safeAddress) return true;
    if (hintSerial && row.serial === hintSerial) return true;
    if (row.serial.startsWith(`${safeAddress}`)) return true;
    return row.connection === "mdns" && host !== undefined && host.length > 0 && row.serial.includes(host);
  };

  // Rows are tracked in every state: a device that shows up `unauthorized`
  // (RSA prompt not accepted) must be reported as such, not as "did not appear".
  const startedAt = Date.now();
  let deadline = startedAt + CONNECT_APPEAR_TIMEOUT_MS;
  let serial: string | undefined;
  let lastState: DeviceState | undefined;
  let lastSerial: string | undefined;
  while (true) {
    if (signal?.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Wireless connect cancelled");
    }
    try {
      const rows = (await listAdbDevices(adb, signal)).filter(isTarget);
      const ready = rows.find((row) => row.state === "device");
      if (ready) {
        serial = ready.serial;
        break;
      }
      const pending = rows[0];
      if (pending) {
        lastState = pending.state;
        lastSerial = pending.serial;
        if (pending.state === "unauthorized" || TRANSITIONAL_CONNECT_STATES.has(pending.state)) {
          // Give the handshake / the user's "Allow debugging?" tap time to finish.
          deadline = Math.max(deadline, startedAt + CONNECT_HANDSHAKE_TIMEOUT_MS);
        }
      }
    } catch {
      if (signal?.aborted) {
        throw new AndroidPanelError("OPERATION_CANCELLED", "Wireless connect cancelled");
      }
    }
    if (Date.now() >= deadline) break;
    try {
      await sleep(250, signal);
    } catch {
      throw new AndroidPanelError("OPERATION_CANCELLED", "Wireless connect cancelled");
    }
  }

  if (!serial) {
    if (lastState === "unauthorized") {
      throw new AndroidPanelError(
        "DEVICE_UNAUTHORIZED",
        `Connected to ${safeAddress}, but ${lastSerial ?? "the device"} has not authorized this computer; ` +
          "accept the debugging prompt on the device and try again",
      );
    }
    throw new AndroidPanelError(
      "WIRELESS_FAILED",
      lastState
        ? `Connected to ${safeAddress} but the device stayed ${lastState} in adb devices`
        : `Connected to ${safeAddress} but the device did not appear in adb devices`,
    );
  }
  const firstLine = rawOutput.split(/\r?\n/)[0]?.trim();
  return {
    ok: true,
    serial,
    message: firstLine || `Connected to ${serial}`,
  };
}

export async function disconnectWirelessDevice(
  adb: AdbClient,
  address?: string,
  signal?: AbortSignal,
): Promise<{ ok: true; message: string }> {
  const safeAddress = address !== undefined ? validateWirelessAddress(address) : undefined;
  const args = safeAddress ? ["disconnect", safeAddress] : ["disconnect"];
  const result = await adb.exec(args, {
    timeoutMs: 10_000,
    maxOutputBytes: 256 * 1024,
    signal,
  });
  if (result.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "Wireless disconnect cancelled");
  }
  if (result.timedOut) {
    throw new AndroidPanelError("OPERATION_TIMEOUT", "Wireless disconnect timed out");
  }
  const output = `${result.stdout}\n${result.stderr}`.trim();
  if (/no such device|not found/i.test(output)) {
    return { ok: true, message: "Device was not connected" };
  }
  if (!result.ok) {
    if (/\b(error|failed|cannot|unable)\b/i.test(output)) {
      throw new AndroidPanelError(
        "WIRELESS_FAILED",
        `Wireless disconnect failed: ${output.slice(0, 300)}`,
      );
    }
    adb.assertSuccess(result, "Disconnect wireless device");
  }
  if (/\berror:/i.test(output) && !/no such device|not found/i.test(output)) {
    throw new AndroidPanelError(
      "WIRELESS_FAILED",
      `Wireless disconnect failed: ${output.slice(0, 300)}`,
    );
  }
  let message = output.split(/\r?\n/)[0]?.trim() ?? "";
  if (/no such device|not found/i.test(output)) {
    message = "Device was not connected";
  }
  if (!message) {
    message = safeAddress
      ? `Disconnected ${safeAddress}`
      : "Disconnected all wireless devices";
  }
  return { ok: true, message };
}
