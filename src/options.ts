export interface ResolvedPluginOptions {
  adbPath?: string;
  sdkPath?: string;
  emulatorPath?: string;
  ffmpegPath?: string;
  avdmanagerPath?: string;
  aaptPath?: string;
  aapt2Path?: string;

  protectedSerials: string[];
  protectedModels: string[];
  protectedAvds: string[];
  allowedSerials: string[];
  allowProtectedAgent: boolean;

  stream: {
    width: number;
    jpegQuality: number;
    maxFrameBytes: number;
    localMaxFps: number;
    remoteMaxFps: number;
    idleFps: number;
    captureIdleStopMs: number;
    localWs: boolean;
    mode: "auto" | "mjpeg" | "screencap";
  };

  emulator: {
    headless: boolean;
    gpu: Array<"auto" | "host" | "swiftshader_indirect" | "angle_indirect">;
    audio: boolean;
    noBootAnim: boolean;
    bootTimeoutMs: number;
    coldBoot: boolean;
  };

  filmstrip: {
    maxEntries: number;
    enabled: boolean;
  };

  idleDetachMs: number;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
}

/**
 * A list option that may also be written as one bare string: `"Pixel 8*"` means
 * `["Pixel 8*"]`. Dropping it to `[]` would silently switch a protection off.
 */
function asStringList(v: unknown): string[] {
  if (typeof v === "string") return v.trim().length > 0 ? [v.trim()] : [];
  return asStringArray(v);
}

function asBool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function asInt(v: unknown, fallback: number, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function resolvePluginOptions(raw: unknown): ResolvedPluginOptions {
  const obj = asRecord(raw);
  const stream = asRecord(obj.stream);
  const emulator = asRecord(obj.emulator);
  const filmstrip = asRecord(obj.filmstrip);

  const rawGpu = asStringArray(emulator.gpu).filter(
    (m): m is "auto" | "host" | "swiftshader_indirect" | "angle_indirect" =>
      m === "auto" || m === "host" || m === "swiftshader_indirect" || m === "angle_indirect",
  );

  const rawMode = asString(stream.mode);
  const mode: "auto" | "mjpeg" | "screencap" =
    rawMode === "mjpeg" || rawMode === "screencap" ? rawMode : "auto";

  const widthRaw = asInt(stream.width, 540, 240, 1080);
  const width = widthRaw % 2 === 0 ? widthRaw : widthRaw - 1;

  return {
    adbPath: asString(obj.adbPath),
    sdkPath: asString(obj.sdkPath),
    emulatorPath: asString(obj.emulatorPath),
    ffmpegPath: asString(obj.ffmpegPath),
    avdmanagerPath: asString(obj.avdmanagerPath),
    aaptPath: asString(obj.aaptPath),
    aapt2Path: asString(obj.aapt2Path),

    protectedSerials: asStringList(obj.protectedSerials),
    protectedModels: asStringList(obj.protectedModels),
    protectedAvds: asStringList(obj.protectedAvds),
    allowedSerials: asStringList(obj.allowedSerials),
    allowProtectedAgent: asBool(obj.allowProtectedAgent, false),

    stream: {
      width,
      jpegQuality: asInt(stream.jpegQuality, 5, 2, 20),
      maxFrameBytes: asInt(stream.maxFrameBytes, 262_144, 32_768, 2_097_152),
      localMaxFps: asInt(stream.localMaxFps, 20, 1, 30),
      remoteMaxFps: asInt(stream.remoteMaxFps, 20, 1, 24),
      idleFps: asInt(stream.idleFps, 1, 1, 5),
      captureIdleStopMs: asInt(stream.captureIdleStopMs, 15_000, 2_000, 300_000),
      localWs: asBool(stream.localWs, true),
      mode,
    },

    emulator: {
      headless: asBool(emulator.headless, true),
      gpu: rawGpu.length > 0 ? rawGpu : ["auto", "swiftshader_indirect", "host"],
      audio: asBool(emulator.audio, false),
      noBootAnim: asBool(emulator.noBootAnim, true),
      bootTimeoutMs: asInt(emulator.bootTimeoutMs, 180_000, 15_000, 600_000),
      coldBoot: asBool(emulator.coldBoot, false),
    },

    filmstrip: {
      maxEntries: asInt(filmstrip.maxEntries, 12, 2, 30),
      enabled: asBool(filmstrip.enabled, true),
    },

    idleDetachMs: asInt(obj.idleDetachMs, 600_000, 0, 86_400_000),
  };
}
