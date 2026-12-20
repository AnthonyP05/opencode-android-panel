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
  parseForeground,
  parseGetpropOutput,
  parseRotation,
  parseWmDensity,
  parseWmSize,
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
        remoteMaxFps: 12,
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
    expect(opts.protectedModels).toEqual([]);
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
    expect(parseRawScreencap(make(1, 1, 2, 4))).toBeNull();
    expect(parseRawScreencap(make(0, 1, 1, 4))).toBeNull();
    expect(parseRawScreencap(make(1, 0, 1, 4))).toBeNull();
    expect(parseRawScreencap(make(9000, 1, 1, 4))).toBeNull();
    expect(parseRawScreencap(make(2, 2, 1, 4))).toBeNull();
    expect(parseRawScreencap(make(2, 2, 1, 4, 16))).toBeNull();
    expect(parseRawScreencap(Buffer.alloc(8))).toBeNull();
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
