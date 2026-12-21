import {
  FORM_FACTOR_PRESETS,
  type DeviceDisplay,
  type FormFactorPreset,
  type FormFactorPresetId,
} from "../../types";
import { sleep } from "../../util/async";
import { AndroidPanelError } from "../../util/errors";
import type { AdbClient } from "./client";
import { fetchDeviceMetadata } from "./metadata";

export function resolveFormFactorPreset(presetId: string): FormFactorPreset | undefined {
  return FORM_FACTOR_PRESETS.find((preset) => preset.id === presetId);
}

export function detectActiveFormFactor(display: DeviceDisplay): FormFactorPresetId | "custom" {
  const hasSizeOverride =
    display.overrideWidth !== undefined &&
    display.overrideHeight !== undefined &&
    display.overrideWidth > 0 &&
    display.overrideHeight > 0;
  const hasDensityOverride =
    display.physicalDensity !== undefined && display.density !== display.physicalDensity;
  if (!hasSizeOverride && !hasDensityOverride) return "native";

  const baseWidth = hasSizeOverride ? (display.overrideWidth as number) : display.physicalWidth;
  const baseHeight = hasSizeOverride ? (display.overrideHeight as number) : display.physicalHeight;

  for (const preset of FORM_FACTOR_PRESETS) {
    if (preset.id === "native") continue;
    if (preset.width === undefined || preset.height === undefined || preset.density === undefined) {
      continue;
    }
    if (
      preset.width === baseWidth &&
      preset.height === baseHeight &&
      preset.density === display.density
    ) {
      return preset.id;
    }
  }
  return "custom";
}

function validateFormFactorNumber(
  value: number | undefined,
  label: string,
  min: number,
  max: number,
  required: boolean,
): number | undefined {
  if (value === undefined) {
    if (required) {
      throw new AndroidPanelError("INVALID_ARGUMENT", `${label} is required`);
    }
    return undefined;
  }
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
}

export async function applyFormFactor(
  adb: AdbClient,
  serial: string,
  input: { preset?: string; width?: number; height?: number; density?: number },
  signal?: AbortSignal,
): Promise<{ applied: FormFactorPresetId | "custom"; display: DeviceDisplay }> {
  let applied: FormFactorPresetId | "custom";
  let width: number | undefined;
  let height: number | undefined;
  let density: number | undefined;

  const presetId =
    typeof input.preset === "string" && input.preset.trim().toLowerCase() === "custom"
      ? undefined
      : input.preset;
  if (presetId !== undefined) {
    const preset = resolveFormFactorPreset(presetId);
    if (!preset) {
      throw new AndroidPanelError(
        "INVALID_ARGUMENT",
        `Unknown form factor preset: ${String(input.preset)}`,
      );
    }
    if (preset.id === "native") {
      const sizeResult = await adb.shell(serial, ["wm", "size", "reset"], {
        timeoutMs: 10_000,
        signal,
      });
      adb.assertSuccess(sizeResult, "Reset display size");
      const densityResult = await adb.shell(serial, ["wm", "density", "reset"], {
        timeoutMs: 10_000,
        signal,
      });
      adb.assertSuccess(densityResult, "Reset display density");
      await sleep(250, signal);
      const metadata = await fetchDeviceMetadata(adb, serial, { signal });
      return { applied: "native", display: metadata.display };
    }
    applied = preset.id;
    width = preset.width;
    height = preset.height;
    density = preset.density;
  } else {
    applied = "custom";
    width = input.width;
    height = input.height;
    density = input.density;
  }

  const validWidth = validateFormFactorNumber(width, "width", 320, 3840, true) as number;
  const validHeight = validateFormFactorNumber(height, "height", 320, 3840, true) as number;
  const validDensity = validateFormFactorNumber(density, "density", 120, 640, false);

  const sizeResult = await adb.shell(
    serial,
    ["wm", "size", `${validWidth}x${validHeight}`],
    { timeoutMs: 10_000, signal },
  );
  adb.assertSuccess(sizeResult, "Set display size");
  if (validDensity !== undefined) {
    try {
      const densityResult = await adb.shell(serial, ["wm", "density", String(validDensity)], {
        timeoutMs: 10_000,
        signal,
      });
      adb.assertSuccess(densityResult, "Set display density");
    } catch (err) {
      // Don't leave the device on the new size with its old density. The
      // rollback deliberately ignores `signal` so it also runs on cancellation.
      try {
        await adb.shell(serial, ["wm", "size", "reset"], { timeoutMs: 10_000 });
      } catch {
        // Best effort: the original error is what the caller needs to see.
      }
      throw err;
    }
  }
  await sleep(250, signal);
  const metadata = await fetchDeviceMetadata(adb, serial, { signal });
  return { applied, display: metadata.display };
}
