import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolvePluginOptions } from "../src/options.ts";
import {
  PNG_SIGNATURE,
  JpegSplitter,
  extractJpegDimensions,
  extractPng,
  parseRawScreencap,
} from "../src/util/binary.ts";
import { AdbClient, quotePosixArg, validateSerial } from "../src/core/adb/client.ts";
import { parseAdbDevicesOutput } from "../src/core/adb/discovery.ts";
import {
  computeDeviceDisplay,
  fetchDeviceMetadata,
  parseBattery,
  parseDarkMode,
  parseActiveDisplayId,
  parseForeground,
  parseGetpropOutput,
  parseDisplayRotation,
  parseGetDisplays,
  parseKeyguard,
  parseRotation,
  parseScreenState,
  parseUserRotation,
  parseWindowRotation,
  parseWmDensity,
  parseWmSize,
  probeDisplayQuick,
} from "../src/core/adb/metadata.ts";
import { discoverTools } from "../src/core/tool-discovery.ts";
import { createFakeAndroidEnv, type FakeAndroidEnv } from "./helpers/fake-adb.ts";

// ---------------------------------------------------------------------------
// Local binary fixtures
// ---------------------------------------------------------------------------

function makePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "ascii");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;
  ihdr[17] = 6;
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([PNG_SIGNATURE, ihdr, iend]);
}

/** A PNG with one IDAT chunk between IHDR and IEND (CRCs are not checked). */
function makePngWithIdat(width: number, height: number, idatBytes: number): Buffer {
  const png = makePng(width, height);
  const idat = Buffer.alloc(12 + idatBytes);
  idat.writeUInt32BE(idatBytes, 0);
  idat.write("IDAT", 4, "ascii");
  for (let i = 0; i < idatBytes; i += 1) idat[8 + i] = (i * 31) & 0xff;
  const iendAt = png.length - 12;
  return Buffer.concat([png.subarray(0, iendAt), idat, png.subarray(iendAt)]);
}

function rawScreencap(
  width: number,
  height: number,
  format: number,
  pixels: number[],
  header: 12 | 16 = 16,
): Buffer {
  const buf = Buffer.alloc(header + pixels.length);
  buf.writeUInt32LE(width, 0);
  buf.writeUInt32LE(height, 4);
  buf.writeUInt32LE(format, 8);
  Buffer.from(pixels).copy(buf, header);
  return buf;
}

function makeJpeg(
  width: number,
  height: number,
  opts: { sofMarker?: number; entropy?: Buffer } = {},
): Buffer {
  const parts: Buffer[] = [];
  parts.push(Buffer.from([0xff, 0xd8]));
  parts.push(
    Buffer.from([
      0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
      0x00, 0x00,
    ]),
  );
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = opts.sofMarker ?? 0xc0;
  sof.writeUInt16BE(11, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1;
  sof[10] = 1;
  sof[11] = 0x11;
  sof[12] = 0;
  parts.push(sof);
  parts.push(Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]));
  parts.push(opts.entropy ?? Buffer.from([0x12, 0x34, 0x56]));
  parts.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

async function makeNodeBinDir(rootDir: string): Promise<string> {
  const dir = path.join(rootDir, "node-bin");
  await fs.mkdir(dir, { recursive: true });
  const dest = path.join(dir, "node");
  try {
    await fs.symlink(process.execPath, dest);
  } catch {
    await fs.copyFile(process.execPath, dest);
    await fs.chmod(dest, 0o755);
  }
  return dir;
}

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// resolvePluginOptions
// ---------------------------------------------------------------------------

describe("resolvePluginOptions", () => {
  it("returns full defaults for undefined / empty / non-object input", () => {
    for (const raw of [undefined, null, {}, [], "not-an-object", 42]) {
      const opts = resolvePluginOptions(raw);
      expect(opts.adbPath).toBeUndefined();
      expect(opts.sdkPath).toBeUndefined();
      expect(opts.emulatorPath).toBeUndefined();
      expect(opts.ffmpegPath).toBeUndefined();
      expect(opts.avdmanagerPath).toBeUndefined();
      expect(opts.aaptPath).toBeUndefined();
      expect(opts.aapt2Path).toBeUndefined();
      expect(opts.protectedSerials).toEqual([]);
      expect(opts.protectedModels).toEqual([]);
      expect(opts.protectedAvds).toEqual([]);
      expect(opts.allowedSerials).toEqual([]);
      expect(opts.allowProtectedAgent).toBe(false);
      expect(opts.stream).toEqual({
        width: 540,
        jpegQuality: 5,
        maxFrameBytes: 262_144,
        localMaxFps: 20,
        remoteMaxFps: 20,
        idleFps: 1,
        captureIdleStopMs: 15_000,
        localWs: true,
        mode: "auto",
      });
      expect(opts.emulator).toEqual({
        headless: true,
        gpu: ["auto", "swiftshader_indirect", "host"],
        audio: false,
        noBootAnim: true,
        bootTimeoutMs: 180_000,
        coldBoot: false,
      });
      expect(opts.filmstrip).toEqual({ maxEntries: 12, enabled: true });
      expect(opts.idleDetachMs).toBe(600_000);
    }
  });

  it("clamps numeric ranges, rounds ints, and enforces even stream width", () => {
    const low = resolvePluginOptions({
      stream: {
        width: 100,
        jpegQuality: 0,
        maxFrameBytes: 100,
        localMaxFps: 0,
        remoteMaxFps: 0,
        idleFps: 0,
        captureIdleStopMs: 0,
      },
      emulator: { bootTimeoutMs: 0 },
      filmstrip: { maxEntries: 0 },
      idleDetachMs: -50,
    });
    expect(low.stream.width).toBe(240);
    expect(low.stream.jpegQuality).toBe(2);
    expect(low.stream.maxFrameBytes).toBe(32_768);
    expect(low.stream.localMaxFps).toBe(1);
    expect(low.stream.remoteMaxFps).toBe(1);
    expect(low.stream.idleFps).toBe(1);
    expect(low.stream.captureIdleStopMs).toBe(2_000);
    expect(low.emulator.bootTimeoutMs).toBe(15_000);
    expect(low.filmstrip.maxEntries).toBe(2);
    expect(low.idleDetachMs).toBe(0);

    const high = resolvePluginOptions({
      stream: {
        width: 9_999,
        jpegQuality: 99,
        maxFrameBytes: 9_999_999,
        localMaxFps: 999,
        remoteMaxFps: 999,
        idleFps: 99,
        captureIdleStopMs: 9_999_999,
      },
      emulator: { bootTimeoutMs: 9_999_999 },
      filmstrip: { maxEntries: 999 },
      idleDetachMs: 9_999_999_999,
    });
    expect(high.stream.width).toBe(1080);
    expect(high.stream.jpegQuality).toBe(20);
    expect(high.stream.maxFrameBytes).toBe(2_097_152);
    expect(high.stream.localMaxFps).toBe(30);
    expect(high.stream.remoteMaxFps).toBe(24);
    expect(high.stream.idleFps).toBe(5);
    expect(high.stream.captureIdleStopMs).toBe(300_000);
    expect(high.emulator.bootTimeoutMs).toBe(600_000);
    expect(high.filmstrip.maxEntries).toBe(30);
    expect(high.idleDetachMs).toBe(86_400_000);

    // Odd widths are rounded down to the nearest even number after clamping.
    expect(resolvePluginOptions({ stream: { width: 541 } }).stream.width).toBe(540);
    expect(resolvePluginOptions({ stream: { width: 1079 } }).stream.width).toBe(1078);
    expect(resolvePluginOptions({ stream: { width: 239 } }).stream.width).toBe(240);
    expect(resolvePluginOptions({ stream: { width: 240 } }).stream.width).toBe(240);
    // Non-finite / wrong-type values fall back to defaults.
    expect(resolvePluginOptions({ stream: { width: NaN, jpegQuality: Infinity, localMaxFps: "10" } }).stream).toMatchObject({
      width: 540,
      jpegQuality: 5,
      localMaxFps: 20,
    });
    // Rounds fractional values.
    expect(resolvePluginOptions({ stream: { jpegQuality: 5.6, width: 540.4 } }).stream).toMatchObject({
      jpegQuality: 6,
      width: 540,
    });
  });

  it("filters GPU modes and falls back when none are valid", () => {
    const filtered = resolvePluginOptions({
      emulator: { gpu: ["host", "bogus", "angle_indirect", 42, "", " swiftshader_indirect "] },
    });
    expect(filtered.emulator.gpu).toEqual(["host", "angle_indirect", "swiftshader_indirect"]);

    const invalid = resolvePluginOptions({ emulator: { gpu: ["software", "vulkan", 1] } });
    expect(invalid.emulator.gpu).toEqual(["auto", "swiftshader_indirect", "host"]);

    const notArray = resolvePluginOptions({ emulator: { gpu: "host" } });
    expect(notArray.emulator.gpu).toEqual(["auto", "swiftshader_indirect", "host"]);
  });

  it("normalizes strings, string arrays, booleans and stream mode", () => {
    const opts = resolvePluginOptions({
      adbPath: "  /opt/bin/adb  ",
      sdkPath: "   ",
      emulatorPath: 123,
      protectedSerials: ["  SER123456 ", "", 7, "emulator-5554"],
      protectedModels: "Pixel 8",
      protectedAvds: [" Pixel_8_API_35 "],
      allowedSerials: ["SER123456"],
      allowProtectedAgent: true,
      stream: { mode: "mjpeg", localWs: false },
      emulator: { headless: false, audio: true, noBootAnim: false, coldBoot: true },
      filmstrip: { enabled: false },
    });
    expect(opts.adbPath).toBe("/opt/bin/adb");
    expect(opts.sdkPath).toBeUndefined();
    expect(opts.emulatorPath).toBeUndefined();
    expect(opts.protectedSerials).toEqual(["SER123456", "emulator-5554"]);
    // A single string is one pattern, not "no patterns": protection must never silently vanish.
    expect(opts.protectedModels).toEqual(["Pixel 8"]);
    expect(opts.protectedAvds).toEqual(["Pixel_8_API_35"]);
    expect(opts.allowedSerials).toEqual(["SER123456"]);
    expect(opts.allowProtectedAgent).toBe(true);
    expect(opts.stream.mode).toBe("mjpeg");
    expect(opts.stream.localWs).toBe(false);
    expect(opts.emulator).toMatchObject({
      headless: false,
      audio: true,
      noBootAnim: false,
      coldBoot: true,
    });
    expect(opts.filmstrip.enabled).toBe(false);

    expect(resolvePluginOptions({ stream: { mode: "screencap" } }).stream.mode).toBe("screencap");
    expect(resolvePluginOptions({ stream: { mode: "bogus" } }).stream.mode).toBe("auto");
    expect(resolvePluginOptions({ allowProtectedAgent: "true" }).allowProtectedAgent).toBe(false);
  });

  it("coerces a single-string protection/allow option to a one-pattern list for every list option", () => {
    const opts = resolvePluginOptions({
      protectedSerials: "  SER123456 ",
      protectedModels: "Pixel 8",
      protectedAvds: " Pixel_8_API_* ",
      allowedSerials: "emulator-5554",
    });
    expect(opts.protectedSerials).toEqual(["SER123456"]);
    expect(opts.protectedModels).toEqual(["Pixel 8"]);
    expect(opts.protectedAvds).toEqual(["Pixel_8_API_*"]);
    expect(opts.allowedSerials).toEqual(["emulator-5554"]);
    // Blank strings and non-string scalars still mean "no patterns".
    const blank = resolvePluginOptions({ protectedModels: "   ", protectedSerials: 42, protectedAvds: true });
    expect(blank.protectedModels).toEqual([]);
    expect(blank.protectedSerials).toEqual([]);
    expect(blank.protectedAvds).toEqual([]);
    // Arrays keep their old normalization.
    expect(resolvePluginOptions({ protectedModels: [" Pixel 8 ", "", 3, "SM-G998B*"] }).protectedModels).toEqual([
      "Pixel 8",
      "SM-G998B*",
    ]);
    // Remote viewers get the same default frame rate as local ones, clamped at 24.
    expect(resolvePluginOptions({}).stream.remoteMaxFps).toBe(20);
    expect(resolvePluginOptions({ stream: { remoteMaxFps: 30 } }).stream.remoteMaxFps).toBe(24);
  });
});

// ---------------------------------------------------------------------------
// Binary helpers: extractPng / parseRawScreencap / JpegSplitter
// ---------------------------------------------------------------------------

describe("extractPng", () => {
  it("extracts a clean PNG and reports dimensions", () => {
    const png = makePng(1080, 2400);
    const result = extractPng(png);
    expect(result).not.toBeNull();
    expect(result!.width).toBe(1080);
    expect(result!.height).toBe(2400);
    expect(result!.png.equals(png)).toBe(true);
  });

  it("strips prepended warning/noise bytes before the PNG signature", () => {
    const png = makePng(540, 1200);
    const noise = Buffer.from("WARNING: linker: libfoo.so: unused DT entry\nscreencap: noisy\n", "utf8");
    const result = extractPng(Buffer.concat([noise, png]));
    expect(result).not.toBeNull();
    expect(result!.width).toBe(540);
    expect(result!.height).toBe(1200);
    expect(result!.png.length).toBe(png.length);
    expect(result!.png.equals(png)).toBe(true);
  });

  it("rejects invalid bytes, bad IHDR, out-of-range dimensions and truncation", () => {
    expect(extractPng(Buffer.from("not a png"))).toBeNull();
    expect(extractPng(Buffer.alloc(0))).toBeNull();
    expect(extractPng(PNG_SIGNATURE)).toBeNull();

    const truncated = makePng(10, 10).subarray(0, 20);
    expect(extractPng(truncated)).toBeNull();

    const badType = makePng(10, 10);
    badType.write("XXXX", 12, "ascii");
    expect(extractPng(badType)).toBeNull();

    const badLength = makePng(10, 10);
    badLength.writeUInt32BE(12, 8);
    expect(extractPng(badLength)).toBeNull();

    expect(extractPng(makePng(0, 10))).toBeNull();
    expect(extractPng(makePng(10, 0))).toBeNull();
    expect(extractPng(makePng(8193, 10))).toBeNull();
    expect(extractPng(makePng(10, 8193))).toBeNull();
    expect(extractPng(makePng(8192, 8192))).not.toBeNull();
  });

  it("walks every chunk to IEND, rejecting truncated PNGs and dropping trailing bytes", () => {
    const full = makePngWithIdat(4, 4, 64);
    const parsed = extractPng(full);
    expect(parsed).not.toBeNull();
    expect(parsed!.png.equals(full)).toBe(true);
    expect(parsed).toMatchObject({ width: 4, height: 4 });

    // A complete IHDR but no IEND (the stream was cut after the image data).
    expect(extractPng(full.subarray(0, full.length - 12))).toBeNull();
    // Cut inside the IDAT chunk: the chunk length runs past the buffer.
    expect(extractPng(full.subarray(0, 8 + 25 + 8 + 30))).toBeNull();
    // Cut inside the IEND chunk's CRC.
    expect(extractPng(full.subarray(0, full.length - 2))).toBeNull();

    // A chunk type that is not four ASCII letters is malformed.
    const badChunkType = Buffer.from(full);
    badChunkType[8 + 25 + 4 + 2] = 0x00;
    expect(extractPng(badChunkType)).toBeNull();

    // Bytes after IEND (adb noise, a second partial capture) are not part of the image.
    const trailing = Buffer.concat([
      Buffer.from("WARNING: noise\n"),
      full,
      Buffer.from("trailing garbage after IEND"),
    ]);
    const trimmed = extractPng(trailing);
    expect(trimmed).not.toBeNull();
    expect(trimmed!.png.length).toBe(full.length);
    expect(trimmed!.png.equals(full)).toBe(true);
  });
});

describe("parseRawScreencap", () => {
  it("parses the 16-byte header (width, height, format, colorSpace)", () => {
    const pixels = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const buf = Buffer.alloc(16 + pixels.length);
    buf.writeUInt32LE(2, 0);
    buf.writeUInt32LE(1, 4);
    buf.writeUInt32LE(1, 8);
    buf.writeUInt32LE(0, 12);
    pixels.copy(buf, 16);
    const parsed = parseRawScreencap(buf);
    expect(parsed).not.toBeNull();
    expect(parsed!.width).toBe(2);
    expect(parsed!.height).toBe(1);
    expect(parsed!.format).toBe(1);
    expect(parsed!.rgba.equals(pixels)).toBe(true);
  });

  it("parses the legacy 12-byte header (even when total length is 16)", () => {
    const pixels = Buffer.from([9, 8, 7, 6]);
    const buf = Buffer.alloc(12 + pixels.length);
    buf.writeUInt32LE(1, 0);
    buf.writeUInt32LE(1, 4);
    buf.writeUInt32LE(1, 8);
    pixels.copy(buf, 12);
    const parsed = parseRawScreencap(buf);
    expect(parsed).not.toBeNull();
    expect(parsed!.width).toBe(1);
    expect(parsed!.height).toBe(1);
    expect(parsed!.format).toBe(1);
    expect(parsed!.rgba.equals(pixels)).toBe(true);
  });

  it("rejects bad pixel formats, bad dimensions and mismatched payload sizes", () => {
    const make = (w: number, h: number, format: number, pixelBytes: number, header = 12): Buffer => {
      const buf = Buffer.alloc(header + pixelBytes);
      buf.writeUInt32LE(w, 0);
      buf.writeUInt32LE(h, 4);
      buf.writeUInt32LE(format, 8);
      return buf;
    };
    // 7 (RGBA_4444) is not a format screencap output is decoded from.
    expect(parseRawScreencap(make(1, 1, 7, 4))).toBeNull();
    expect(parseRawScreencap(make(1, 1, 7, 2))).toBeNull();
    expect(parseRawScreencap(make(1, 1, 0, 4))).toBeNull();
    expect(parseRawScreencap(make(0, 1, 1, 4))).toBeNull();
    expect(parseRawScreencap(make(1, 0, 1, 4))).toBeNull();
    expect(parseRawScreencap(make(9000, 1, 1, 4))).toBeNull();
    expect(parseRawScreencap(make(2, 2, 1, 4))).toBeNull();
    expect(parseRawScreencap(make(2, 2, 1, 4, 16))).toBeNull();
    expect(parseRawScreencap(Buffer.alloc(8))).toBeNull();
  });

  it("converts RGBX_8888 to opaque RGBA and keeps the original format", () => {
    const parsed = parseRawScreencap(rawScreencap(2, 1, 2, [10, 20, 30, 0, 40, 50, 60, 7]));
    expect(parsed).not.toBeNull();
    expect(parsed!.format).toBe(2);
    expect([...parsed!.rgba]).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);
  });

  it("swaps BGRA_8888 to RGBA and keeps alpha", () => {
    const parsed = parseRawScreencap(rawScreencap(2, 1, 5, [1, 2, 3, 4, 200, 100, 50, 128]));
    expect(parsed).not.toBeNull();
    expect(parsed!.format).toBe(5);
    expect([...parsed!.rgba]).toEqual([3, 2, 1, 4, 50, 100, 200, 128]);
  });

  it("expands little-endian RGB_565 (and RGB_888) to RGBA_8888", () => {
    // Red 0xF800, green 0x07E0, blue 0x001F and mid grey 0x8410, little-endian.
    const rgb565 = parseRawScreencap(
      rawScreencap(2, 2, 4, [0x00, 0xf8, 0xe0, 0x07, 0x1f, 0x00, 0x10, 0x84]),
    );
    expect(rgb565).not.toBeNull();
    expect(rgb565).toMatchObject({ width: 2, height: 2, format: 4 });
    expect([...rgb565!.rgba]).toEqual([
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
      132, 130, 132, 255,
    ]);

    const rgb888 = parseRawScreencap(rawScreencap(2, 1, 3, [1, 2, 3, 4, 5, 6], 12));
    expect(rgb888).not.toBeNull();
    expect(rgb888!.format).toBe(3);
    expect([...rgb888!.rgba]).toEqual([1, 2, 3, 255, 4, 5, 6, 255]);
  });

  it("skips the multi-display [Warning] text adb exec-out merges before the header", () => {
    const warning =
      "[Warning] Multiple displays were found, but no display id was specified! " +
      "Defaulting to the first display found, however this default is not guaranteed to be " +
      "consistent across captures. A display id should be specified.\n" +
      "A display id can be specified with the [-d display-id] option.\n" +
      'See "dumpsys SurfaceFlinger --display-id" for valid display IDs.\n';
    const raw = rawScreencap(2, 1, 1, [1, 2, 3, 4, 5, 6, 7, 8]);
    const parsed = parseRawScreencap(Buffer.concat([Buffer.from(warning, "utf8"), raw]));
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({ width: 2, height: 1, format: 1 });
    expect([...parsed!.rgba]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const legacy = rawScreencap(1, 1, 5, [9, 8, 7, 6], 12);
    const parsedLegacy = parseRawScreencap(Buffer.concat([Buffer.from(warning, "utf8"), legacy]));
    expect(parsedLegacy).toMatchObject({ width: 1, height: 1, format: 5 });
    expect([...parsedLegacy!.rgba]).toEqual([7, 8, 9, 6]);

    // Leading text is only searched within the first 1024 bytes.
    const tooLong = Buffer.concat([Buffer.from(`${"x".repeat(1100)}\n`, "utf8"), raw]);
    expect(parseRawScreencap(tooLong)).toBeNull();
  });
});

describe("JpegSplitter and extractJpegDimensions", () => {
  it("extracts dimensions from SOF0 and SOF2 markers", () => {
    expect(extractJpegDimensions(makeJpeg(640, 480))).toEqual({ width: 640, height: 480 });
    expect(extractJpegDimensions(makeJpeg(1080, 2400, { sofMarker: 0xc2 }))).toEqual({
      width: 1080,
      height: 2400,
    });
    expect(extractJpegDimensions(Buffer.from("not a jpeg"))).toBeNull();
    expect(extractJpegDimensions(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(extractJpegDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
    expect(extractJpegDimensions(makeJpeg(0, 480))).toBeNull();
    expect(extractJpegDimensions(makeJpeg(640, 0))).toBeNull();
  });

  it("splits a single JPEG and handles byte-stuffing and restart markers", () => {
    const entropy = Buffer.from([
      0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33, 0xff, 0xd1, 0x44, 0xff, 0x00, 0x55, 0xff, 0xd7, 0x66,
    ]);
    const jpeg = makeJpeg(320, 240, { entropy });
    const splitter = new JpegSplitter();
    const frames = splitter.push(jpeg);
    expect(frames).toHaveLength(1);
    expect(frames[0].equals(jpeg)).toBe(true);
    expect(extractJpegDimensions(frames[0])).toEqual({ width: 320, height: 240 });
  });

  it("splits concatenated frames regardless of chunk boundaries", () => {
    const jpeg1 = makeJpeg(100, 200);
    const jpeg2 = makeJpeg(300, 400, {
      entropy: Buffer.from([0xaa, 0xff, 0x00, 0xbb, 0xff, 0xd0, 0xcc]),
    });
    const jpeg3 = makeJpeg(50, 60);
    const stream = Buffer.concat([jpeg1, jpeg2, jpeg3]);

    const single = new JpegSplitter();
    const allAtOnce = single.push(stream);
    expect(allAtOnce).toHaveLength(3);
    expect(allAtOnce[0].equals(jpeg1)).toBe(true);
    expect(allAtOnce[1].equals(jpeg2)).toBe(true);
    expect(allAtOnce[2].equals(jpeg3)).toBe(true);

    const chunked = new JpegSplitter();
    const collected: Buffer[] = [];
    for (let i = 0; i < stream.length; i += 3) {
      collected.push(...chunked.push(stream.subarray(i, i + 3)));
    }
    expect(collected).toHaveLength(3);
    expect(collected[0].equals(jpeg1)).toBe(true);
    expect(collected[1].equals(jpeg2)).toBe(true);
    expect(collected[2].equals(jpeg3)).toBe(true);

    const byteByByte = new JpegSplitter();
    const byteFrames: Buffer[] = [];
    for (let i = 0; i < stream.length; i += 1) {
      byteFrames.push(...byteByByte.push(stream.subarray(i, i + 1)));
    }
    expect(byteFrames).toHaveLength(3);
    expect(byteFrames[1].equals(jpeg2)).toBe(true);
  });

  it("preserves a split SOI across pushes, skips leading noise and ignores empty chunks", () => {
    const jpeg = makeJpeg(64, 64);
    const splitter = new JpegSplitter();
    expect(splitter.push(Buffer.alloc(0))).toEqual([]);
    expect(splitter.push(Buffer.from("garbage before frame"))).toEqual([]);
    expect(splitter.push(Buffer.from([0xff]))).toEqual([]);
    const frames = splitter.push(Buffer.concat([jpeg.subarray(1), Buffer.from("trailing")]));
    expect(frames).toHaveLength(1);
    expect(frames[0].equals(jpeg)).toBe(true);
  });

  it("holds partial frames until EOI and resets cleanly", () => {
    const jpeg = makeJpeg(80, 60);
    const splitter = new JpegSplitter();
    expect(splitter.push(jpeg.subarray(0, 12))).toEqual([]);
    expect(splitter.push(jpeg.subarray(12))).toHaveLength(1);

    const jpeg2 = makeJpeg(90, 70);
    const resetSplitter = new JpegSplitter();
    expect(resetSplitter.push(jpeg2.subarray(0, 10))).toEqual([]);
    resetSplitter.reset();
    const frames = resetSplitter.push(jpeg2);
    expect(frames).toHaveLength(1);
    expect(frames[0].equals(jpeg2)).toBe(true);
  });

  it("drops corrupt frames and resynchronizes on the next SOI", () => {
    const jpeg = makeJpeg(123, 456);
    const corrupt = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
    const splitter = new JpegSplitter();
    const frames = splitter.push(Buffer.concat([corrupt, jpeg]));
    expect(frames).toHaveLength(1);
    expect(frames[0].equals(jpeg)).toBe(true);
    expect(extractJpegDimensions(frames[0])).toEqual({ width: 123, height: 456 });
  });
});

// ---------------------------------------------------------------------------
// Shell quoting and serial validation
// ---------------------------------------------------------------------------

describe("quotePosixArg", () => {
  it("wraps plain args and preserves spaces in single quotes", () => {
    expect(quotePosixArg("hello")).toBe("'hello'");
    expect(quotePosixArg("hello world")).toBe("'hello world'");
    expect(quotePosixArg("")).toBe("''");
  });

  it("escapes embedded single quotes", () => {
    expect(quotePosixArg("it's")).toBe("'it'\\''s'");
    expect(quotePosixArg("a'b'c")).toBe("'a'\\''b'\\''c'");
  });

  it("neutralizes shell metacharacters inside single quotes", () => {
    expect(quotePosixArg("a;b&c|d$(e)`f`g>h<i")).toBe("'a;b&c|d$(e)`f`g>h<i'");
    expect(quotePosixArg('x"; rm -rf / #')).toBe('\'x"; rm -rf / #\'');
  });

  it("rejects NUL bytes with INVALID_ARGUMENT", () => {
    expect(() => quotePosixArg("bad\0arg")).toThrowError(
      expect.objectContaining({ code: "INVALID_ARGUMENT" }),
    );
  });
});

describe("validateSerial", () => {
  it("accepts USB, emulator, network, IPv6 and mDNS serials", () => {
    for (const serial of [
      "SER123456",
      "emulator-5554",
      "192.0.2.10:5555",
      "[::1]:5555",
      "adb-abc123._adb-tls-connect._tcp",
    ]) {
      expect(validateSerial(serial)).toBe(serial);
    }
  });

  it("rejects empty, flag-like, whitespace and control-character serials", () => {
    for (const serial of ["", "-s", "--serial", "has space", "tab\there", "line\nbreak", "ctrl\u0001char", "del\u007fchar"]) {
      expect(() => validateSerial(serial)).toThrowError(
        expect.objectContaining({ code: "INVALID_ARGUMENT" }),
      );
    }
  });
});

// ---------------------------------------------------------------------------
// adb device parsing
// ---------------------------------------------------------------------------

describe("parseAdbDevicesOutput", () => {
  const sample = [
    "* daemon not running; starting now at tcp:5037",
    "* daemon started successfully",
    "adb server version (41) doesn't match this client (40); killing...",
    "List of devices attached",
    "emulator-5554\tdevice product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:1",
    "SER123456\tdevice usb:1-1 product:pixel_8 model:Pixel_8 device:shiba transport_id:2",
    "192.0.2.10:5555\tdevice product:pixel_8 model:Pixel_8 device:shiba transport_id:3",
    "[::1]:5555\tdevice product:pixel_8 model:Pixel_8 device:shiba transport_id:4",
    "adb-abc123._adb-tls-connect._tcp\tdevice product:pixel_8 model:Pixel_8 device:shiba transport_id:5",
    "EMUUSB1\tdevice usb:1-5 product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:6",
    "UNAUTH123\tunauthorized usb:1-2 transport_id:7",
    "OFFLINE123\toffline transport_id:8",
    "NOPERM123\tno permissions (user in plugdev group; are your udev rules wrong?) usb:1-3 transport_id:9",
    "",
    "stray",
  ].join("\n");

  it("parses states, serial kinds, connection types and -l metadata", () => {
    const rows = parseAdbDevicesOutput(sample);
    expect(rows.map((r) => r.serial)).toEqual([
      "emulator-5554",
      "SER123456",
      "192.0.2.10:5555",
      "[::1]:5555",
      "adb-abc123._adb-tls-connect._tcp",
      "EMUUSB1",
      "UNAUTH123",
      "OFFLINE123",
      "NOPERM123",
    ]);

    const emulator = rows[0];
    expect(emulator).toMatchObject({
      state: "device",
      rawState: "device",
      connection: "emulator",
      isEmulator: true,
      modelHint: "sdk_gphone64_x86_64",
      product: "sdk_gphone64_x86_64",
      device: "emu64xa",
      transportId: "1",
    });

    const usb = rows[1];
    expect(usb).toMatchObject({
      state: "device",
      connection: "usb",
      isEmulator: false,
      modelHint: "Pixel_8",
      usb: "1-1",
      transportId: "2",
    });

    expect(rows[2]).toMatchObject({ connection: "network", isEmulator: false });
    expect(rows[3]).toMatchObject({ connection: "network", isEmulator: false });
    expect(rows[4]).toMatchObject({ connection: "mdns", isEmulator: false });
    expect(rows[5]).toMatchObject({ connection: "emulator", isEmulator: true, usb: "1-5" });
    expect(rows[6]).toMatchObject({ state: "unauthorized", rawState: "unauthorized", transportId: "7" });
    expect(rows[7]).toMatchObject({ state: "offline", rawState: "offline", transportId: "8" });
    expect(rows[8]).toMatchObject({
      state: "no-permissions",
      rawState: "no permissions",
      usb: "1-3",
      transportId: "9",
    });
  });

  it("parses CRLF output and skips noise lines", () => {
    const rows = parseAdbDevicesOutput(
      "List of devices attached\r\n\r\nSER123456\tdevice\r\nadb: something\r\ndaemon started\r\n",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      serial: "SER123456",
      state: "device",
      connection: "usb",
      isEmulator: false,
    });
  });

  it("maps additional adb states to typed DeviceState values", () => {
    const rows = parseAdbDevicesOutput(
      [
        "A\tauthorizing",
        "B\tconnecting",
        "C\trecovery",
        "D\tsideload",
        "E\tbootloader",
        "F\tweird-state",
      ].join("\n"),
    );
    expect(rows.map((r) => r.state)).toEqual([
      "authorizing",
      "connecting",
      "recovery",
      "sideload",
      "bootloader",
      "unknown",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Metadata parsers
// ---------------------------------------------------------------------------

describe("metadata parsers", () => {
  it("parses getprop output", () => {
    const props = parseGetpropOutput(
      [
        "[ro.product.model]: [Pixel 8]",
        "[ro.build.version.sdk]: [35]",
        "[ro.build.version.release]: [15]",
        "[empty.prop]: []",
        "malformed line",
        "",
        "[ro.product.manufacturer]: [Google]",
      ].join("\n"),
    );
    expect(props).toEqual({
      "ro.product.model": "Pixel 8",
      "ro.build.version.sdk": "35",
      "ro.build.version.release": "15",
      "empty.prop": "",
      "ro.product.manufacturer": "Google",
    });
  });

  it("parses wm size with and without overrides", () => {
    expect(parseWmSize("Physical size: 1080x2400\n")).toEqual({
      physicalWidth: 1080,
      physicalHeight: 2400,
    });
    const withOverride = parseWmSize("Physical size: 1080x2400\nOverride size: 720x1600\n");
    expect(withOverride).toEqual({
      physicalWidth: 1080,
      physicalHeight: 2400,
      overrideWidth: 720,
      overrideHeight: 1600,
    });
    expect(parseWmSize("Physical size: 1440 x 3120")).toEqual({
      physicalWidth: 1440,
      physicalHeight: 3120,
    });
    expect(parseWmSize("")).toBeNull();
    expect(parseWmSize("Physical size: 0x2400")).toBeNull();
  });

  it("parses wm density with and without overrides", () => {
    expect(parseWmDensity("Physical density: 420\n")).toEqual({ physicalDensity: 420 });
    expect(parseWmDensity("Physical density: 420\nOverride density: 480\n")).toEqual({
      physicalDensity: 420,
      overrideDensity: 480,
    });
    expect(parseWmDensity("Physical density: 0")).toBeNull();
    expect(parseWmDensity("no density here")).toBeNull();
  });

  it("parses rotation from wm output and dumpsys fallbacks", () => {
    expect(parseRotation("0\n")).toBe(0);
    expect(parseRotation("1\n")).toBe(1);
    expect(parseRotation("2\n")).toBe(2);
    expect(parseRotation("3\n")).toBe(3);
    expect(parseRotation("Rotation: 2\n")).toBe(2);
    expect(parseRotation("mCurrentOrientation=3")).toBe(3);
    expect(parseRotation("garbage", "  SurfaceOrientation: 2\n")).toBe(2);
    expect(parseRotation("", "  mCurrentOrientation=1\n")).toBe(1);
    expect(parseRotation("", "  mRotation=3\n")).toBe(3);
    expect(parseRotation("", "curRotation=2")).toBe(2);
    expect(parseRotation("", "rotation=1")).toBe(1);
    expect(parseRotation("", "nothing here")).toBe(0);
    expect(parseRotation("", "")).toBe(0);
  });

  it("parses battery output, scales and status codes", () => {
    const full = parseBattery(
      [
        "Current Battery Service state:",
        "  AC powered: false",
        "  USB powered: true",
        "  status: 2",
        "  level: 87",
        "  scale: 100",
        "  temperature: 295",
      ].join("\n"),
    );
    expect(full).toEqual({ level: 87, status: "charging", temperatureC: 29.5 });

    expect(parseBattery("  level: 43\n  scale: 50\n  status: 3")).toEqual({
      level: 86,
      status: "discharging",
    });
    expect(parseBattery("  level: 150\n  scale: 100\n  status: 4")).toEqual({
      level: 100,
      status: "not-charging",
    });
    expect(parseBattery("  level: 20\n  status: 5\n  temperature: -50")).toEqual({
      level: 20,
      status: "full",
      temperatureC: -5,
    });
    expect(parseBattery("  level: 10\n  status: 1")).toEqual({ level: 10, status: "unknown" });
    expect(parseBattery("  level: 10")).toEqual({ level: 10, status: "unknown" });
    expect(parseBattery("Current Battery Service state:\n")).toBeUndefined();
    expect(parseBattery("")).toBeUndefined();
  });

  it("parses foreground app from activity and window dumps", () => {
    expect(
      parseForeground(
        [
          "ACTIVITY MANAGER ACTIVITIES",
          "  mResumedActivity: ActivityRecord{1a2b u0 com.example.app/.MainActivity t1}",
          "  ActivityRecord{9z u0 com.other.app/.OtherActivity t2}",
        ].join("\n"),
      ),
    ).toEqual({
      packageName: "com.example.app",
      activity: ".MainActivity",
      component: "com.example.app/.MainActivity",
    });

    expect(
      parseForeground("  ActivityRecord{abc u0 com.example.app/com.example.app.MainActivity t1}"),
    ).toEqual({
      packageName: "com.example.app",
      activity: "com.example.app.MainActivity",
      component: "com.example.app/com.example.app.MainActivity",
    });

    expect(
      parseForeground("(nothing resumed)", "  mCurrentFocus=Window{1a2b u0 com.example.app/.MainActivity}"),
    ).toEqual({
      packageName: "com.example.app",
      activity: ".MainActivity",
      component: "com.example.app/.MainActivity",
    });

    expect(parseForeground("(nothing resumed)", "  mCurrentFocus=null")).toBeUndefined();
    expect(parseForeground("")).toBeUndefined();
  });

  it("parses dark mode state", () => {
    expect(parseDarkMode("Night mode: yes\n")).toBe(true);
    expect(parseDarkMode("Night mode: no\n")).toBe(false);
    expect(parseDarkMode("2")).toBe(true);
    expect(parseDarkMode("1")).toBe(false);
    expect(parseDarkMode("true")).toBe(true);
    expect(parseDarkMode("false")).toBe(false);
    expect(parseDarkMode("night_mode=yes")).toBe(true);
    expect(parseDarkMode("mNightMode: 2")).toBe(true);
    expect(parseDarkMode("0")).toBeUndefined();
    expect(parseDarkMode("3")).toBeUndefined();
    expect(parseDarkMode("auto")).toBeUndefined();
    expect(parseDarkMode("null")).toBeUndefined();
    expect(parseDarkMode("unknown")).toBeUndefined();
    expect(parseDarkMode("   ")).toBeUndefined();
  });

  it("parses the screen state from dumpsys power wakefulness and display power", () => {
    const power = (wakefulness: string | null, display: string | null, extra = "") =>
      [
        "POWER MANAGER (dumpsys power)",
        "Power Manager State:",
        "  mDirty=0x0",
        wakefulness ? `  mWakefulness=${wakefulness}` : "",
        "  mWakefulnessChanging=false",
        extra,
        "Display Power: " + (display ? `state=${display}` : ""),
      ].join("\n");

    expect(parseScreenState(power("Asleep", "OFF"))).toBe("off");
    expect(parseScreenState(power("Dozing", "DOZE"))).toBe("doze");
    expect(parseScreenState(power("Dreaming", "ON"))).toBe("dreaming");
    // An ambient-display doze dream runs with the panel dozing.
    expect(parseScreenState(power("Dreaming", "DOZE"))).toBe("doze");
    expect(parseScreenState(power("Awake", "ON"))).toBe("on");
    // Awake with the panel off: the proximity sensor during a call.
    expect(parseScreenState(power("Awake", "OFF"))).toBe("off");

    // Without wakefulness the display power state decides.
    expect(parseScreenState(power(null, "DOZE_SUSPEND"))).toBe("doze");
    expect(parseScreenState(power(null, "VR"))).toBe("on");
    expect(parseScreenState(power(null, "ON_SUSPEND"))).toBe("on");
    expect(parseScreenState(power(null, "OFF"))).toBe("off");

    // Legacy dumps only have mScreenOn.
    expect(parseScreenState("  mScreenOn=true\n")).toBe("on");
    expect(parseScreenState("  mScreenOn=false\n")).toBe("off");
    expect(parseScreenState(power(null, null))).toBeUndefined();
    expect(parseScreenState("")).toBeUndefined();
  });

  it("parses keyguard showing, occluded and secure from activities and window policy dumps", () => {
    const activities = (showing: boolean, occluded: boolean) =>
      [
        "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
        "  KeyguardController:",
        `    mKeyguardShowing=${showing}`,
        "    mAodShowing=false",
        "    mKeyguardGoingAway=false",
        `    Occluded=${occluded} DismissingKeyguardActivity=null TurnScreenOnActivity=null at display=0`,
        "    mDismissalRequested=false",
      ].join("\n");
    const policy = (showing: boolean, occluded: boolean, secure: boolean) =>
      [
        "WINDOW MANAGER POLICY STATE (dumpsys window policy)",
        "    mSafeMode=false mSystemReady=true mSystemBooted=true",
        "    KeyguardServiceDelegate",
        `      showing=${showing}`,
        "      inputRestricted=true",
        `      occluded=${occluded}`,
        `      secure=${secure}`,
        "      dreaming=false",
        "      KeyguardStateMonitor",
        "        mIsShowing=true",
        "        mSimSecure=false",
        "    mHomePressed=false",
      ].join("\n");

    // Lock screen showing over a PIN.
    expect(parseKeyguard(activities(true, false), policy(true, false, true))).toEqual({
      showing: true,
      occluded: false,
      secure: true,
      locked: true,
    });
    // The camera shown over the lock screen occludes it, so it is not "locked" for the user.
    expect(parseKeyguard(activities(true, true), policy(true, true, true))).toEqual({
      showing: true,
      occluded: true,
      secure: true,
      locked: false,
    });
    // Unlocked.
    expect(parseKeyguard(activities(false, false), policy(false, false, false))).toEqual({
      showing: false,
      occluded: false,
      secure: false,
      locked: false,
    });
    // Per-display form (Android 14+) without a policy dump.
    expect(
      parseKeyguard(
        "  KeyguardController:\n    Display:0 KeyguardShowing=true AodShowing=false KeyguardGoingAway=false Occluded=false\n",
      ),
    ).toEqual({ showing: true, occluded: false, locked: true });
    // Only the policy dump: showing, occluded and secure all come from the delegate section.
    expect(parseKeyguard("", policy(true, false, false))).toEqual({
      showing: true,
      occluded: false,
      secure: false,
      locked: true,
    });
    // Keys after the delegate section ends do not belong to it.
    expect(
      parseKeyguard(
        "",
        "    KeyguardServiceDelegate\n      showing=false\n      occluded=false\n    OtherDelegate\n      secure=true\n",
      ),
    ).toEqual({ showing: false, occluded: false, locked: false });
    expect(parseKeyguard("", "")).toEqual({});
  });

  it("parses the physical display id backing logical display 0 from dumpsys display", () => {
    const displayInfo = (displayId: number, uniqueId: string, state: string) =>
      `    mBaseDisplayInfo=DisplayInfo{"Built-in Screen", displayId ${displayId}, displayGroupId 0, ` +
      `FLAG_SECURE, FLAG_SUPPORTS_PROTECTED_BUFFERS, FLAG_TRUSTED, real 1080 x 2400, rotation 0, ` +
      `state ${state}, committedState ${state}, type INTERNAL, uniqueId "${uniqueId}", app 1080 x 2400, ` +
      `density 420 (420.0 x 420.0) dpi, layerStack 0}`;
    const deviceInfo = (uniqueId: string, state: string) =>
      `  DisplayDeviceInfo{"Built-in Screen": uniqueId="${uniqueId}", 1080 x 2400, modeId 1, ` +
      `defaultModeId 1, density 420, 420.0 x 420.0 dpi, appVsyncOff 7500000, state ${state}, ` +
      `committedState ${state}, type INTERNAL}`;

    // Foldable: logical display 0 is backed by the panel that is ON. IDs exceed 2^53.
    const foldable = [
      "DISPLAY MANAGER (dumpsys display)",
      displayInfo(0, "local:4619827259835644672", "OFF"),
      displayInfo(0, "local:4619827551948147201", "ON"),
      displayInfo(2, "local:4619827551948147299", "ON"),
    ].join("\n");
    expect(parseActiveDisplayId(foldable)).toBe("4619827551948147201");

    // A single logical display 0 that is OFF is still the default display.
    expect(parseActiveDisplayId(displayInfo(0, "local:4619827259835644672", "OFF"))).toBe(
      "4619827259835644672",
    );
    // Virtual displays are not physical panels.
    expect(parseActiveDisplayId(displayInfo(0, "virtual:com.example:1", "ON"))).toBeUndefined();

    // Without a DisplayInfo for display 0, exactly one ON display device decides.
    expect(
      parseActiveDisplayId(
        [deviceInfo("local:111", "OFF"), deviceInfo("local:222", "ON")].join("\n"),
      ),
    ).toBe("222");
    expect(
      parseActiveDisplayId(
        [deviceInfo("local:111", "ON"), deviceInfo("local:222", "ON")].join("\n"),
      ),
    ).toBeUndefined();
    expect(parseActiveDisplayId("")).toBeUndefined();
  });

  it("reads the window manager's own line-leading mRotation, never a TaskSnapshot's mid-line one", () => {
    // Real Android 14 layout: the recents thumbnail cache of display 0 comes
    // BEFORE DisplayRotation, and its snapshot was taken in portrait (mRotation=0).
    const dump = (rotation: number, frames = true) =>
      [
        "WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)",
        "  Display: mDisplayId=0 rootTasks=2",
        "    init=1080x2400 420dpi cur=2400x1080 app=2400x1017",
        "    SnapshotCache",
        "      Entry taskId=42",
        "        snapshot=TaskSnapshot{ mId=1734567890123 mTopActivityComponent=com.example.recent/.RecentActivity " +
          "mSnapshot=HardwareBuffer w=1080 h=2400 mOrientation=1 mRotation=0 mTaskSize=Point(1080, 2400) mIsTranslucent=false}",
        ...(frames ? [`    DisplayFrames w=2400 h=1080 r=${rotation}`] : []),
        "    DisplayRotation",
        "      mCurrentAppOrientation=SCREEN_ORIENTATION_UNSPECIFIED",
        `      mRotation=${rotation} mDeferredRotationPauseCount=0`,
        "      mUserRotationMode=USER_ROTATION_LOCKED mUserRotation=ROTATION_0",
      ].join("\n");
    expect(parseWindowRotation(dump(1))).toBe(1);
    expect(parseWindowRotation(dump(3))).toBe(3);
    expect(parseWindowRotation(dump(2), 0)).toBe(2);

    // Only the decoy and an enum-form user preference: nothing trustworthy, except DisplayFrames.
    const decoyOnly = dump(1).split("\n").filter((line) => !/^\s*mRotation=/.test(line)).join("\n");
    expect(parseWindowRotation(decoyOnly)).toBe(1); // from `DisplayFrames … r=1`
    const decoyNoFrames = dump(1, false).split("\n").filter((line) => !/^\s*mRotation=/.test(line)).join("\n");
    expect(parseWindowRotation(decoyNoFrames)).toBeUndefined();
    expect(parseWindowRotation("  mUserRotation=ROTATION_90\n")).toBeUndefined();

    // Multi-display dump, newest display first: display 0's own block decides.
    const multi = [
      "  Display: mDisplayId=2 rootTasks=1",
      "    DisplayRotation",
      "      mRotation=0 mDeferredRotationPauseCount=0",
      "  Display: mDisplayId=0 rootTasks=2",
      "        snapshot=TaskSnapshot{ mId=7 mRotation=1 }",
      "    DisplayRotation",
      "      mRotation=3 mDeferredRotationPauseCount=0",
    ].join("\n");
    expect(parseWindowRotation(multi)).toBe(3);
    expect(parseWindowRotation(multi, 2)).toBe(0);
    expect(parseWindowRotation(multi, 5)).toBeUndefined();

    // Old releases: one global `mRotation=N mAltOrientation=…` line, no display blocks.
    expect(parseWindowRotation("WINDOW MANAGER POLICY STATE\n  mRotation=2 mAltOrientation=false\n")).toBe(2);
    expect(parseWindowRotation("")).toBeUndefined();

    // The legacy all-purpose parser would have been fooled by the decoy.
    expect(parseRotation("", decoyNoFrames)).toBe(0);
  });

  it("reads display 0's current rotation from dumpsys display, skipping the natural mBaseDisplayInfo", () => {
    const info = (name: string, id: number, rotation: number, real: string) =>
      `DisplayInfo{"${name}", displayId ${id}, displayGroupId 0, FLAG_SECURE, real ${real}, ` +
      `rotation ${rotation}, state ON, committedState ON, type INTERNAL, uniqueId "local:4619827259835644672", ` +
      `app ${real}, density 420 (420.0 x 420.0) dpi, layerStack ${id}}`;
    const dump = [
      "DISPLAY MANAGER (dumpsys display)",
      "Logical Displays: size=2",
      "  Display 0:",
      `    mBaseDisplayInfo=${info("Built-in Screen", 0, 0, "1080 x 2400")}`,
      `    mOverrideDisplayInfo=${info("Built-in Screen", 0, 3, "2400 x 1080")}`,
      "  Display 4:",
      // An app-created display whose name imitates the fields of another display.
      `    mOverrideDisplayInfo=${info("rec, displayId 0, rotation 1", 4, 2, "720 x 1280")}`,
    ].join("\n");
    expect(parseDisplayRotation(dump)).toBe(3);
    // Without the override line, the (non-base) DisplayInfo of display 0 decides; the base line never does.
    expect(parseDisplayRotation(dump.split("\n").filter((l) => !l.includes("mOverrideDisplayInfo")).join("\n"))).toBeUndefined();
    // Releases that predate DisplayInfo in the dump.
    expect(parseDisplayRotation("  mCurrentOrientation=1\n")).toBe(1);
    expect(parseDisplayRotation("  SurfaceOrientation: 2\n")).toBe(2);
    expect(parseDisplayRotation("")).toBeUndefined();

    expect(parseUserRotation("lock 1\n")).toEqual({ locked: true, rotation: 1 });
    expect(parseUserRotation("free\n")).toEqual({ locked: false });
    expect(parseUserRotation("Rotation: 3\n")).toEqual({ rotation: 3 });
    expect(parseUserRotation("Unknown command: user-rotation\n")).toBeUndefined();
  });

  it("parses `cmd display get-displays`, picking the lit local panel and reading fields from the line end", () => {
    const line = (
      id: number,
      opts: { name?: string; real: string; rotation: number; state: string; type?: string; uniqueId: string },
    ) =>
      `  Display id ${id}: DisplayInfo{"${opts.name ?? "Built-in Screen"}", displayId ${id}, displayGroupId 0, ` +
      `FLAG_SECURE, FLAG_SUPPORTS_PROTECTED_BUFFERS, FLAG_TRUSTED, real ${opts.real}, largest app 2400 x 2337, ` +
      `smallest app 1080 x 1017, appVsyncOff 7500000, presDeadline 11666666, mode 1, defaultMode 1, ` +
      `modes [{id=1, width=1080, height=2400, fps=60.000004}], rotation ${opts.rotation}, state ${opts.state}, ` +
      `committedState ${opts.state}, type ${opts.type ?? "INTERNAL"}, uniqueId "${opts.uniqueId}", app ${opts.real}, ` +
      `density 420 (420.0 x 420.0) dpi, layerStack ${id}, colorMode 0, installOrientation ORIENTATION_0}`;

    const phone = ["Displays:", line(0, { real: "2400 x 1080", rotation: 1, state: "ON", uniqueId: "local:4619827259835644672" })].join("\n");
    expect(parseGetDisplays(phone)).toEqual({
      displayId: "4619827259835644672",
      width: 2400,
      height: 1080,
      rotation: 1,
      screenOn: true,
      screenState: "on",
    });

    // Flip phone with the main display off: the lit cover panel is what the user sees.
    const flip = [
      "Displays:",
      line(0, { real: "1080 x 2640", rotation: 0, state: "OFF", uniqueId: "local:4619827259835644672" }),
      line(1, { name: "Cover Screen", real: "720 x 748", rotation: 0, state: "ON", uniqueId: "local:4619827551948147201" }),
    ].join("\n");
    expect(parseGetDisplays(flip)).toMatchObject({ displayId: "4619827551948147201", width: 720, height: 748, screenOn: true });
    expect(parseGetDisplays(flip, 0)).toMatchObject({ displayId: "4619827259835644672", screenOn: false, screenState: "off" });

    // A lit virtual display (with a name imitating other fields) is never "the screen".
    const virtual = [
      "Displays:",
      line(0, { real: "1080 x 2400", rotation: 0, state: "DOZE", uniqueId: "local:4619827259835644672" }),
      line(3, {
        name: "rec, rotation 3, real 1 x 1, state OFF",
        real: "720 x 1280",
        rotation: 2,
        state: "ON",
        type: "VIRTUAL",
        uniqueId: "virtual:com.example.rec,10023,rec,0",
      }),
    ].join("\n");
    expect(parseGetDisplays(virtual)).toEqual({
      displayId: "4619827259835644672",
      width: 1080,
      height: 2400,
      rotation: 0,
      screenOn: false,
      screenState: "doze",
    });
    expect(parseGetDisplays(virtual, 3)).toEqual({ width: 720, height: 1280, rotation: 2, screenOn: true, screenState: "on" });
    expect(parseGetDisplays(virtual, 7)).toBeNull();

    expect(parseGetDisplays("Unknown command: get-displays\n")).toBeNull();
    expect(parseGetDisplays("")).toBeNull();
  });

  it("computes device display with rotation swap, overrides and scale", () => {
    const portrait = computeDeviceDisplay(
      { physicalWidth: 1080, physicalHeight: 2400 },
      { physicalDensity: 420 },
      0,
    );
    expect(portrait).toEqual({
      physicalWidth: 1080,
      physicalHeight: 2400,
      width: 1080,
      height: 2400,
      density: 420,
      physicalDensity: 420,
      scale: 2.625,
      rotation: 0,
      orientation: "portrait",
    });

    const landscape1 = computeDeviceDisplay(
      { physicalWidth: 1080, physicalHeight: 2400 },
      { physicalDensity: 420 },
      1,
    );
    expect(landscape1).toMatchObject({
      width: 2400,
      height: 1080,
      rotation: 1,
      orientation: "landscape",
    });
    const landscape3 = computeDeviceDisplay(
      { physicalWidth: 1080, physicalHeight: 2400 },
      { physicalDensity: 420 },
      3,
    );
    expect(landscape3).toMatchObject({
      width: 2400,
      height: 1080,
      rotation: 3,
      orientation: "landscape",
    });
    const upsideDown = computeDeviceDisplay(
      { physicalWidth: 1080, physicalHeight: 2400 },
      { physicalDensity: 420 },
      2,
    );
    expect(upsideDown).toMatchObject({ width: 1080, height: 2400, orientation: "portrait" });

    const overridden = computeDeviceDisplay(
      { physicalWidth: 1080, physicalHeight: 2400, overrideWidth: 720, overrideHeight: 1600 },
      { physicalDensity: 420, overrideDensity: 480 },
      1,
    );
    expect(overridden).toEqual({
      physicalWidth: 1080,
      physicalHeight: 2400,
      overrideWidth: 720,
      overrideHeight: 1600,
      width: 1600,
      height: 720,
      density: 480,
      physicalDensity: 420,
      scale: 3,
      rotation: 1,
      orientation: "landscape",
    });

    const partialOverride = computeDeviceDisplay(
      { physicalWidth: 1080, physicalHeight: 2400, overrideWidth: 720 },
      null,
      0,
    );
    expect(partialOverride.width).toBe(1080);
    expect(partialOverride.height).toBe(2400);
    expect(partialOverride.overrideWidth).toBeUndefined();
    expect(partialOverride.density).toBe(420);

    const defaults = computeDeviceDisplay(null, null, 0);
    expect(defaults).toMatchObject({
      physicalWidth: 1080,
      physicalHeight: 2400,
      width: 1080,
      height: 2400,
      density: 420,
      scale: 2.625,
      rotation: 0,
      orientation: "portrait",
    });
  });
});

// ---------------------------------------------------------------------------
// discoverTools
// ---------------------------------------------------------------------------

describe("discoverTools", () => {
  const envs: FakeAndroidEnv[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (envs.length > 0) {
      const env = envs.pop();
      env?.cleanup();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("resolves explicit tool options and probes runnable versions/capabilities", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    const nodeBin = await makeNodeBinDir(env.rootDir);
    const options = resolvePluginOptions({
      sdkPath: env.sdkRoot,
      adbPath: env.adbPath,
      emulatorPath: env.emulatorPath,
      avdmanagerPath: env.avdmanagerPath,
      aapt2Path: env.aapt2Path,
      ffmpegPath: env.ffmpegPath,
    });

    const tools = await discoverTools(options, {
      platform: "linux",
      env: { PATH: nodeBin },
      homeDir: env.rootDir,
    });

    expect(tools.sdkRoot).toBe(env.sdkRoot);
    expect(tools.adb).toMatchObject({
      path: env.adbPath,
      source: "option",
      runnable: true,
      version: "1.0.41",
    });
    expect(tools.emulator).toMatchObject({
      path: env.emulatorPath,
      source: "option",
      runnable: true,
      version: "35.2.10.0",
    });
    expect(tools.avdmanager).toMatchObject({
      path: env.avdmanagerPath,
      source: "option",
      runnable: true,
    });
    expect(tools.aapt2).toMatchObject({
      path: env.aapt2Path,
      source: "option",
      runnable: true,
    });
    expect(tools.ffmpeg).toMatchObject({
      path: env.ffmpegPath,
      source: "option",
      runnable: true,
      version: "7.1-fake",
      capabilities: { h264Decode: true, mjpegEncode: true, rawvideoDemux: true },
    });
    expect(tools.sdkmanager).toMatchObject({ source: "missing", runnable: false });
    expect(tools.sdkmanager.path).toBeUndefined();
    expect(tools.aapt).toMatchObject({ source: "missing", runnable: false });
  });

  it("discovers SDK tools via ANDROID_HOME and sorts build-tools numerically", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    // Add build-tools versions where lexicographic sorting would pick the wrong one
    // ("35.0.0" > "100.0.0" as strings, but 100.0.0 is the highest version numerically).
    for (const ver of ["9.0.0", "100.0.0", "latest"]) {
      const dir = path.join(env.sdkRoot, "build-tools", ver);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "aapt2"), "#!/bin/sh\n", "utf8");
      await fs.writeFile(path.join(dir, "aapt"), "#!/bin/sh\n", "utf8");
    }
    const emptyPath = path.join(env.rootDir, "empty-path");
    const options = resolvePluginOptions({});

    const tools = await discoverTools(options, {
      platform: "linux",
      env: { ANDROID_HOME: env.sdkRoot, PATH: emptyPath },
      homeDir: env.rootDir,
      probe: false,
    });

    expect(tools.sdkRoot).toBe(env.sdkRoot);
    expect(tools.adb).toMatchObject({
      path: path.join(env.sdkRoot, "platform-tools", "adb"),
      source: "sdk",
      runnable: true,
    });
    expect(tools.emulator).toMatchObject({
      path: path.join(env.sdkRoot, "emulator", "emulator"),
      source: "sdk",
    });
    expect(tools.avdmanager).toMatchObject({
      path: path.join(env.sdkRoot, "cmdline-tools", "latest", "bin", "avdmanager"),
      source: "sdk",
    });
    expect(tools.aapt2).toMatchObject({
      path: path.join(env.sdkRoot, "build-tools", "100.0.0", "aapt2"),
      source: "sdk",
    });
    expect(tools.aapt).toMatchObject({
      path: path.join(env.sdkRoot, "build-tools", "100.0.0", "aapt"),
      source: "sdk",
    });
    expect(tools.sdkmanager).toMatchObject({ source: "missing", runnable: false });
    expect(tools.ffmpeg).toMatchObject({
      source: "missing",
      runnable: false,
      capabilities: { h264Decode: false, mjpegEncode: false, rawvideoDemux: false },
    });
  });

  it("handles a minimal SDK gracefully when emulator/ffmpeg/sdkmanager are absent", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "android-panel-min-sdk-"));
    tempDirs.push(tempRoot);
    const sdkRoot = path.join(tempRoot, "sdk");
    await fs.mkdir(path.join(sdkRoot, "platform-tools"), { recursive: true });
    await fs.writeFile(path.join(sdkRoot, "platform-tools", "adb"), "#!/bin/sh\n", "utf8");
    const emptyPath = path.join(tempRoot, "empty-path");

    const tools = await discoverTools(resolvePluginOptions({ sdkPath: sdkRoot }), {
      platform: "linux",
      env: { PATH: emptyPath },
      homeDir: tempRoot,
      probe: false,
    });

    expect(tools.sdkRoot).toBe(sdkRoot);
    expect(tools.adb).toMatchObject({
      path: path.join(sdkRoot, "platform-tools", "adb"),
      source: "sdk",
      runnable: true,
    });
    expect(tools.emulator).toEqual({ source: "missing", runnable: false });
    expect(tools.avdmanager).toEqual({ source: "missing", runnable: false });
    expect(tools.sdkmanager).toEqual({ source: "missing", runnable: false });
    expect(tools.aapt).toEqual({ source: "missing", runnable: false });
    expect(tools.aapt2).toEqual({ source: "missing", runnable: false });
    expect(tools.ffmpeg).toEqual({
      source: "missing",
      runnable: false,
      capabilities: { h264Decode: false, mjpegEncode: false, rawvideoDemux: false },
    });
  });
});

// ---------------------------------------------------------------------------
// fetchDeviceMetadata against the fake adb harness
// ---------------------------------------------------------------------------

describe("fetchDeviceMetadata", () => {
  const envs: FakeAndroidEnv[] = [];

  afterEach(() => {
    while (envs.length > 0) envs.pop()?.cleanup();
  });

  it("fetches metadata for a physical device and reflects state changes", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    env.setState({
      devices: [
        {
          serial: "SER123456",
          kind: "physical",
          state: "device",
          model: "Pixel 8",
          manufacturer: "Google",
          androidRelease: "15",
          sdkInt: 35,
          abi: "arm64-v8a",
        },
      ],
    });
    const adb = new AdbClient(env.adbPath);

    const meta = await fetchDeviceMetadata(adb, "SER123456");
    expect(meta.model).toBe("Pixel 8");
    expect(meta.manufacturer).toBe("Google");
    expect(meta.androidRelease).toBe("15");
    expect(meta.sdkInt).toBe(35);
    expect(meta.abi).toBe("arm64-v8a");
    expect(meta.display).toEqual({
      physicalWidth: 1080,
      physicalHeight: 2400,
      width: 1080,
      height: 2400,
      density: 420,
      physicalDensity: 420,
      scale: 2.625,
      rotation: 0,
      orientation: "portrait",
    });
    expect(meta.battery).toEqual({ level: 87, status: "charging", temperatureC: 29.5 });
    expect(meta.foreground).toEqual({
      packageName: "com.example.app",
      activity: ".MainActivity",
      component: "com.example.app/.MainActivity",
    });
    expect(meta.screenOn).toBe(true);
    expect(meta.bootCompleted).toBe(true);
    expect(meta.darkMode).toBe(false);
    expect(meta.emulatorAvd).toBeUndefined();

    env.setState({
      display: {
        rotation: 1,
        overrideWidth: 720,
        overrideHeight: 1600,
        overrideDensity: 480,
      },
      battery: { level: 42, status: "discharging", temperatureC: 31 },
      darkMode: true,
      screenOn: false,
      foreground: null,
    });

    const meta2 = await fetchDeviceMetadata(adb, "SER123456");
    expect(meta2.display).toMatchObject({
      physicalWidth: 1080,
      physicalHeight: 2400,
      overrideWidth: 720,
      overrideHeight: 1600,
      width: 1600,
      height: 720,
      density: 480,
      physicalDensity: 420,
      scale: 3,
      rotation: 1,
      orientation: "landscape",
    });
    expect(meta2.battery).toEqual({ level: 42, status: "discharging", temperatureC: 31 });
    expect(meta2.foreground).toBeUndefined();
    expect(meta2.screenOn).toBe(false);
    expect(meta2.darkMode).toBe(true);
  });

  it("reports emulator AVD name and emulator ABI defaults", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    env.setState({
      devices: [
        {
          serial: "emulator-5554",
          kind: "emulator",
          state: "device",
          avdName: "Pixel_8_API_35",
          model: "Pixel 8",
          manufacturer: "Google",
          androidRelease: "15",
          sdkInt: 35,
        },
      ],
    });
    const adb = new AdbClient(env.adbPath);
    const meta = await fetchDeviceMetadata(adb, "emulator-5554");
    expect(meta.emulatorAvd).toBe("Pixel_8_API_35");
    expect(meta.model).toBe("Pixel 8");
    expect(meta.abi).toBe("x86_64");
    expect(meta.sdkInt).toBe(35);
    expect(meta.display.width).toBe(1080);
    expect(meta.display.height).toBe(2400);
  });

  it("takes rotation and the active panel from get-displays, then dumpsys display, then the window dump", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    env.setState({
      devices: [{ serial: "SER123456", kind: "physical", state: "device", model: "Pixel 8", sdkInt: 35 }],
      display: { physicalWidth: 1080, physicalHeight: 2400, physicalDensity: 420, rotation: 1 },
    });
    const adb = new AdbClient(env.adbPath);

    // The fake answers like a real device: the window dump carries the recents decoy.
    const windows = await adb.shell("SER123456", ["dumpsys", "window", "windows"]);
    expect(windows.stdout).toMatch(/TaskSnapshot\{[^\n]*mRotation=0/);
    const displays = await adb.shell("SER123456", ["cmd", "display", "get-displays"]);
    expect(displays.stdout).toContain('Display id 0: DisplayInfo{"Built-in Screen", displayId 0');
    expect(displays.stdout).toContain("real 2400 x 1080");
    expect(displays.stdout).toContain("rotation 1, state ON");
    expect(displays.stdout).toContain('uniqueId "local:4619827259835644672"');

    // 1. get-displays (Android 13+).
    const meta = await fetchDeviceMetadata(adb, "SER123456");
    expect(meta.display).toMatchObject({ width: 2400, height: 1080, rotation: 1, orientation: "landscape" });
    expect(meta.activeDisplayId).toBe("4619827259835644672");

    // 2. Without get-displays: display 0's mOverrideDisplayInfo (the base line says 0).
    env.setState({ getDisplaysUnsupported: true, display: { rotation: 3 } });
    const legacy = await fetchDeviceMetadata(adb, "SER123456");
    expect(legacy.display).toMatchObject({ width: 2400, height: 1080, rotation: 3, orientation: "landscape" });
    expect(legacy.activeDisplayId).toBe("4619827259835644672");

    // 3. Neither display source: the window manager's own mRotation, not the snapshot's 0.
    env.setState({ dumpsys: { display: "DISPLAY MANAGER (dumpsys display)\n" }, display: { rotation: 1 } });
    const fromWindow = await fetchDeviceMetadata(adb, "SER123456");
    expect(fromWindow.display).toMatchObject({ width: 2400, height: 1080, rotation: 1 });
    expect(fromWindow.activeDisplayId).toBeUndefined();
  });

  it("follows a fold: the lit panel's id and size from get-displays, also via probeDisplayQuick", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    const cover = "4619827259835644672";
    const inner = "4619827551948147201";
    env.setState({
      devices: [
        {
          serial: "SER123456",
          kind: "physical",
          state: "device",
          model: "Fold Test",
          sdkInt: 34,
          // Folded: the cover panel backs logical display 0; the inner panel is off.
          displays: [
            { id: 0, physicalId: cover, width: 1080, height: 2092, rotation: 0, state: "ON" },
            { id: 2, physicalId: inner, width: 1840, height: 2208, rotation: 0, state: "OFF" },
          ],
        },
      ],
    });
    const adb = new AdbClient(env.adbPath);

    expect(await probeDisplayQuick(env.adbPath, "SER123456", { keyguard: false })).toEqual({
      displayId: cover,
      width: 1080,
      height: 2092,
      rotation: 0,
      screenOn: true,
      screenState: "on",
    });
    expect((await fetchDeviceMetadata(adb, "SER123456")).activeDisplayId).toBe(cover);

    // Unfold and turn sideways: the inner panel is lit, the cover goes dark.
    env.setState({
      devices: [
        {
          serial: "SER123456",
          kind: "physical",
          state: "device",
          model: "Fold Test",
          sdkInt: 34,
          displays: [
            { id: 0, physicalId: cover, width: 1080, height: 2092, rotation: 0, state: "OFF" },
            { id: 2, physicalId: inner, width: 1840, height: 2208, rotation: 1, state: "ON" },
          ],
        },
      ],
    });
    const before = env.getLog().length;
    const unfolded = await probeDisplayQuick(adb, "SER123456", { keyguard: false });
    expect(unfolded).toEqual({
      displayId: inner,
      width: 2208,
      height: 1840,
      rotation: 1,
      screenOn: true,
      screenState: "on",
    });
    // One cheap command per probe, no dumps.
    const probeRuns = env.getLog().slice(before).filter((entry) => entry.tool === "adb");
    expect(probeRuns.map((entry) => entry.args.join(" "))).toEqual(["-s SER123456 shell cmd display get-displays"]);
    expect((await fetchDeviceMetadata(adb, "SER123456")).activeDisplayId).toBe(inner);
    // Asking for logical display 0 reports display 0 even while another one is lit.
    expect(await probeDisplayQuick(adb, "SER123456", { keyguard: false, logicalDisplayId: 0 })).toMatchObject({
      displayId: cover,
      screenOn: false,
    });

    // Before Android 13 the probe resolves to null (callers fall back to dumpsys display) and never rejects.
    env.setState({ getDisplaysUnsupported: true });
    await expect(probeDisplayQuick(adb, "SER123456", { keyguard: false })).resolves.toBeNull();
    await expect(probeDisplayQuick(env.adbPath, "MISSING123")).resolves.toBeNull();
    const aborted = new AbortController();
    aborted.abort();
    await expect(probeDisplayQuick(adb, "SER123456", { signal: aborted.signal })).resolves.toBeNull();
  });

  it("surfaces mapped adb errors for unauthorized and missing devices", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    env.setState({
      devices: [{ serial: "UNAUTH123", state: "unauthorized" }],
    });
    const adb = new AdbClient(env.adbPath);
    await expect(fetchDeviceMetadata(adb, "UNAUTH123")).rejects.toMatchObject({
      code: "DEVICE_UNAUTHORIZED",
    });
    await expect(fetchDeviceMetadata(adb, "MISSING123")).rejects.toMatchObject({
      code: "DEVICE_NOT_FOUND",
    });
  });
});
