import { randomBytes } from "node:crypto";
import { sleep } from "../../util/async";
import { AndroidPanelError } from "../../util/errors";
import type { AdbClient } from "./client";

const UI_DUMP_PATH_PREFIX = "/data/local/tmp/opencode_ui_";
const MAX_XML_BYTES = 4 * 1024 * 1024;

async function removeRemoteFile(adb: AdbClient, serial: string, remotePath: string): Promise<void> {
  try {
    await adb.shell(serial, ["rm", "-f", remotePath], { timeoutMs: 3_000 });
  } catch {
    // Best effort cleanup.
  }
}

async function cleanupStaleUiAutomator(adb: AdbClient, serial: string): Promise<void> {
  try {
    await adb.shell(serial, ["pkill", "-f", "com.android.commands.uiautomator"], {
      timeoutMs: 2_000,
    });
  } catch {
    // Best effort cleanup; pkill may not exist on all devices.
  }
}

function summarizeOutput(result: { stdout: string; stderr: string }): string {
  const combined = `${result.stderr}\n${result.stdout}`.trim();
  return combined.length > 0 ? combined.slice(0, 300) : "uiautomator dump failed";
}

async function runDumpAttempt(
  adb: AdbClient,
  serial: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const result = await adb.shell(serial, ["uiautomator", "dump", ...args], {
    timeoutMs,
    signal,
  });
  if (result.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "UI hierarchy dump cancelled");
  }
  if (result.timedOut) {
    return { ok: false, reason: "uiautomator dump timed out" };
  }
  const combined = `${result.stdout}\n${result.stderr}`;
  if (!result.ok) {
    return { ok: false, reason: summarizeOutput(result) };
  }
  const lower = combined.toLowerCase();
  if (/\berror\b|could not|failed|null root node/.test(lower) && !/dumped to/.test(lower)) {
    return { ok: false, reason: combined.trim().slice(0, 300) || "uiautomator dump failed" };
  }
  return { ok: true };
}

export async function dumpUiHierarchyXml(
  adb: AdbClient,
  serial: string,
  signal?: AbortSignal,
): Promise<{ ok: true; xml: string; compressed: boolean } | { ok: false; reason: string }> {
  if (signal?.aborted) {
    throw new AndroidPanelError("OPERATION_CANCELLED", "UI hierarchy dump cancelled");
  }
  const nonce = `${Date.now().toString(36)}_${randomBytes(6).toString("hex")}`;
  const remotePath = `${UI_DUMP_PATH_PREFIX}${nonce}.xml`;

  // Never read a stale file: remove any pre-existing file first.
  await removeRemoteFile(adb, serial, remotePath);

  let compressed = false;
  try {
    const first = await runDumpAttempt(adb, serial, [remotePath], 4_000, signal);
    if (!first.ok) {
      await cleanupStaleUiAutomator(adb, serial);
      await sleep(250, signal);
      const second = await runDumpAttempt(
        adb,
        serial,
        ["--compressed", remotePath],
        5_000,
        signal,
      );
      if (!second.ok) {
        return { ok: false, reason: second.reason || first.reason || "uiautomator dump failed" };
      }
      compressed = true;
    }

    const read = await adb.execOut(["cat", remotePath], {
      serial,
      timeoutMs: 5_000,
      maxOutputBytes: MAX_XML_BYTES,
      signal,
    });
    if (read.aborted) {
      throw new AndroidPanelError("OPERATION_CANCELLED", "UI hierarchy dump cancelled");
    }
    if (!read.ok) {
      const reason =
        `${read.stderr}\n${read.stdout}`.trim().slice(0, 300) || "Failed to read UI hierarchy";
      return { ok: false, reason };
    }
    const buffer =
      read.stdoutBuffer && read.stdoutBuffer.length > 0
        ? read.stdoutBuffer
        : Buffer.from(read.stdout ?? "", "utf8");
    if (buffer.length === 0) {
      return { ok: false, reason: "UI hierarchy file was empty" };
    }
    if (buffer.length >= MAX_XML_BYTES) {
      return { ok: false, reason: "UI hierarchy exceeded the 4 MiB limit" };
    }
    const xml = buffer.toString("utf8");
    if (!/<hierarchy\b|<node\b/i.test(xml)) {
      return { ok: false, reason: "UI hierarchy output was not valid XML" };
    }
    return { ok: true, xml, compressed };
  } finally {
    await removeRemoteFile(adb, serial, remotePath);
  }
}
