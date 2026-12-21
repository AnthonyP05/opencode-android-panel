import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ClientRequest, IncomingMessage } from "node:http";
import { WebSocket, type ClientOptions, type RawData } from "ws";
import { resolvePluginOptions } from "../src/options.ts";
import { PNG_SIGNATURE } from "../src/util/binary.ts";
import {
  MJPEG_MAX_FRAME_BYTES,
  MjpegFrameExtractor,
  buildH264ToMjpegArgs,
  buildRawRgbaToMjpegArgs,
  computeEvenMirrorSize,
  readJpegDimensions,
} from "../src/stream/ffmpeg.ts";
import { FrameHub } from "../src/stream/frame-hub.ts";
import { LocalWsServer } from "../src/stream/local-ws.ts";
import {
  ScreencapPngSource,
  parsePngScreencap,
  transcodePngToJpeg,
} from "../src/stream/screencap-source.ts";
import {
  ScreenrecordSource,
  resetScreenrecordCapabilityCache,
  type FrameSourceErrorMeta,
  type SourceFrame,
} from "../src/stream/screenrecord-source.ts";
import {
  BRIDGE_BLOB_CHUNK_MAX_BYTES,
  BRIDGE_BLOB_TTL_MS,
  BRIDGE_MAX_BLOB_BYTES,
  BRIDGE_TTL_MS,
  BridgeRegistry,
} from "../src/bridge/bridge-registry.ts";
import { createFakeAndroidEnv, type FakeAndroidEnv } from "./helpers/fake-adb.ts";
import type { EncodedFrame, FrameHubState } from "../src/types.ts";

// ---------------------------------------------------------------------------
// Local fixtures
// ---------------------------------------------------------------------------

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

/** A structurally complete PNG (CRCs are not checked by the parsers under test). */
function makePng(width: number, height: number, idatBytes = 16): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    if (type === "IEND") Buffer.from([0xae, 0x42, 0x60, 0x82]).copy(out, 8);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", ihdr),
    chunk("IDAT", Buffer.alloc(idatBytes, 0x11)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// ffmpeg argument builders / mirror sizing / MJPEG extraction
// ---------------------------------------------------------------------------

describe("ffmpeg argument builders", () => {
  it("builds H.264 -> MJPEG arguments with clamped width/quality and low-latency passthrough", () => {
    const args = buildH264ToMjpegArgs({ fps: 15, width: 540, quality: 5 });
    expect(args.slice(args.indexOf("-f"), args.indexOf("-f") + 2)).toEqual(["-f", "h264"]);
    expect(args[args.indexOf("-i") + 1]).toBe("pipe:0");
    expect(args[args.indexOf("-vf") + 1]).toBe("scale=540:-2:flags=fast_bilinear");
    expect(args[args.indexOf("-c:v") + 1]).toBe("mjpeg");
    expect(args[args.indexOf("-q:v") + 1]).toBe("5");
    expect(args[args.indexOf("-threads") + 1]).toBe("1");
    expect(args[args.indexOf("-flush_packets") + 1]).toBe("1");
    expect(args.slice(-3)).toEqual(["-f", "image2pipe", "pipe:1"]);
    expect(args).toContain("-hide_banner");
    expect(args).toContain("-an");
    // Must not use -fflags nobuffer (discards probed SPS/PPS/IDR on raw Annex-B h264)
    // or -vf fps=... (buffers indefinitely on single-frame static screens).
    expect(args).not.toContain("nobuffer");
    expect(args[args.indexOf("-vf") + 1]).not.toContain("fps=");

    const clampedHigh = buildH264ToMjpegArgs({ fps: 999, width: 1, quality: 99 });
    expect(clampedHigh[clampedHigh.indexOf("-vf") + 1]).toBe(
      "scale=2:-2:flags=fast_bilinear",
    );
    expect(clampedHigh[clampedHigh.indexOf("-q:v") + 1]).toBe("31");

    const clampedLow = buildH264ToMjpegArgs({ fps: 0, width: 541, quality: 0 });
    expect(clampedLow[clampedLow.indexOf("-vf") + 1]).toBe(
      "scale=542:-2:flags=fast_bilinear",
    );
    expect(clampedLow[clampedLow.indexOf("-q:v") + 1]).toBe("2");

    const fallback = buildH264ToMjpegArgs({ fps: NaN, width: NaN, quality: NaN });
    expect(fallback[fallback.indexOf("-vf") + 1]).toBe(
      "scale=540:-2:flags=fast_bilinear",
    );
    expect(fallback[fallback.indexOf("-q:v") + 1]).toBe("5");
  });

  it("pins every H.264 -> MJPEG stage that can hold a frame back (zero-lag arguments)", () => {
    const args = buildH264ToMjpegArgs({ fps: 20, width: 540, quality: 5 });
    const input = args.indexOf("-i");
    const encoder = args.indexOf("mjpeg");
    expect(input).toBeGreaterThan(0);
    expect(args[encoder - 1]).toBe("-c:v");
    const threads = args.flatMap((arg, i) => (arg === "-threads" ? [i] : []));
    // Decoder threads before -i (frame threading buffers 6-16 frames before frame 0) ...
    expect(threads.some((i) => i < input && args[i + 1] === "1")).toBe(true);
    // ... and encoder threads AFTER -c:v mjpeg (the frame-threaded encoder keeps the newest frame).
    expect(threads.some((i) => i > encoder && args[i + 1] === "1")).toBe(true);
    expect(threads).toHaveLength(2);
    // Probing must not wait for more than the first tiny IDR of a flat/dark screen.
    expect(args[args.indexOf("-probesize") + 1]).toBe("32");
    expect(args.indexOf("-probesize")).toBeLessThan(input);
    expect(args[args.indexOf("-analyzeduration") + 1]).toBe("0");
    expect(args[args.indexOf("-flags") + 1]).toBe("low_delay");
    expect(args.indexOf("-flags")).toBeLessThan(input);
    expect(args[args.indexOf("-flush_packets") + 1]).toBe("1");
    expect(args.indexOf("-flush_packets")).toBeGreaterThan(encoder);
    // Nothing that buffers on a static screen or drops the probed SPS/PPS/IDR.
    expect(args.join(" ")).not.toMatch(/nobuffer|fps=|-r\b|-vsync|-fps_mode/);

    // The letterbox crop runs before scaling, still in one filter.
    const cropped = buildH264ToMjpegArgs({ fps: 20, width: 540, quality: 5, crop: { width: 528, height: 1174, x: 2, y: 9 } });
    expect(cropped[cropped.indexOf("-vf") + 1]).toBe("crop=528:1174:2:9,scale=540:-2:flags=fast_bilinear");
    const badCrop = buildH264ToMjpegArgs({ fps: 20, width: 540, quality: 5, crop: { width: 1, height: 1174, x: 0, y: 0 } });
    expect(badCrop[badCrop.indexOf("-vf") + 1]).toBe("scale=540:-2:flags=fast_bilinear");

    // The raw screencap encoder is single-threaded too (one poll interval of lag otherwise).
    const raw = buildRawRgbaToMjpegArgs({ inWidth: 1080, inHeight: 2400, outWidth: 540, quality: 5 });
    expect(raw[raw.indexOf("-threads") + 1]).toBe("1");
    expect(raw.indexOf("-threads")).toBeGreaterThan(raw.indexOf("mjpeg"));
  });

  it("builds raw RGBA -> MJPEG arguments preserving exact input dimensions", () => {
    const args = buildRawRgbaToMjpegArgs({ inWidth: 1080, inHeight: 2400, outWidth: 540, quality: 7 });
    expect(args[args.indexOf("-f") + 1]).toBe("rawvideo");
    expect(args[args.indexOf("-pixel_format") + 1]).toBe("rgba");
    expect(args[args.indexOf("-video_size") + 1]).toBe("1080x2400");
    expect(args[args.indexOf("-i") + 1]).toBe("pipe:0");
    expect(args[args.indexOf("-vf") + 1]).toBe("scale=540:-2:flags=fast_bilinear");
    expect(args[args.indexOf("-c:v") + 1]).toBe("mjpeg");
    expect(args[args.indexOf("-q:v") + 1]).toBe("7");
    expect(args.slice(-3)).toEqual(["-f", "image2pipe", "pipe:1"]);

    const odd = buildRawRgbaToMjpegArgs({ inWidth: 1081, inHeight: 1921, outWidth: 541, quality: 5 });
    expect(odd[odd.indexOf("-video_size") + 1]).toBe("1081x1921");
    expect(odd[odd.indexOf("-vf") + 1]).toBe("scale=542:-2:flags=fast_bilinear");

    const clamped = buildRawRgbaToMjpegArgs({
      inWidth: 999_999,
      inHeight: 0,
      outWidth: NaN,
      quality: 0,
    });
    expect(clamped[clamped.indexOf("-video_size") + 1]).toBe("20000x1");
    expect(clamped[clamped.indexOf("-vf") + 1]).toBe("scale=540:-2:flags=fast_bilinear");
    expect(clamped[clamped.indexOf("-q:v") + 1]).toBe("2");

    const fallback = buildRawRgbaToMjpegArgs({
      inWidth: NaN,
      inHeight: NaN,
      outWidth: NaN,
      quality: NaN,
    });
    expect(fallback[fallback.indexOf("-video_size") + 1]).toBe("1080x1920");
    expect(fallback[fallback.indexOf("-q:v") + 1]).toBe("5");
  });
});

describe("computeEvenMirrorSize", () => {
  it("computes even portrait and landscape sizes preserving aspect ratio", () => {
    expect(computeEvenMirrorSize(1080, 2400, 540)).toEqual({ width: 540, height: 1200 });
    expect(computeEvenMirrorSize(2400, 1080, 540)).toEqual({ width: 540, height: 244 });
    expect(computeEvenMirrorSize(1081, 2401, 541)).toEqual({ width: 542, height: 1204 });
    expect(computeEvenMirrorSize(1080, 2400, 100)).toEqual({ width: 240, height: 534 });
    expect(computeEvenMirrorSize(4000, 100, 540)).toEqual({ width: 540, height: 240 });
    expect(computeEvenMirrorSize(1080, 4000, 540)).toEqual({ width: 540, height: 2000 });
  });

  it("falls back to sane defaults for invalid inputs and always returns even dimensions", () => {
    expect(computeEvenMirrorSize(0, 0, 0)).toEqual({ width: 540, height: 960 });
    expect(computeEvenMirrorSize(-5, NaN, -1)).toEqual({ width: 540, height: 960 });

    const samples: Array<[number, number, number]> = [
      [1080, 2400, 540],
      [2400, 1080, 540],
      [720, 1600, 360],
      [1600, 2560, 540],
      [1081, 2401, 541],
      [300, 300, 540],
      [100, 100, 100],
      [9999, 1111, 1080],
    ];
    for (const [dw, dh, maxW] of samples) {
      const size = computeEvenMirrorSize(dw, dh, maxW);
      expect(size.width % 2).toBe(0);
      expect(size.height % 2).toBe(0);
      expect(size.width).toBeGreaterThanOrEqual(240);
      expect(size.height).toBeGreaterThanOrEqual(240);
    }
  });
});

describe("MjpegFrameExtractor and readJpegDimensions", () => {
  it("extracts a single complete JPEG and reports dimensions", () => {
    const extractor = new MjpegFrameExtractor();
    expect(MJPEG_MAX_FRAME_BYTES).toBe(8 * 1024 * 1024);
    expect(extractor.pendingBytes).toBe(0);
    expect(extractor.push(Buffer.alloc(0))).toEqual([]);

    const jpeg = makeJpeg(640, 480);
    const frames = extractor.push(jpeg);
    expect(frames).toHaveLength(1);
    expect(frames[0].equals(jpeg)).toBe(true);
    expect(extractor.pendingBytes).toBe(0);
    expect(readJpegDimensions(frames[0])).toEqual({ width: 640, height: 480 });
  });

  it("extracts concatenated JPEGs across arbitrary chunk boundaries", () => {
    const jpeg1 = makeJpeg(100, 200);
    const jpeg2 = makeJpeg(300, 400, {
      sofMarker: 0xc2,
      entropy: Buffer.from([0xaa, 0xff, 0x00, 0xbb, 0xff, 0xd0, 0xcc, 0xff, 0xd7, 0xdd]),
    });
    const jpeg3 = makeJpeg(50, 60);
    const stream = Buffer.concat([jpeg1, jpeg2, jpeg3]);

    const allAtOnce = new MjpegFrameExtractor().push(stream);
    expect(allAtOnce).toHaveLength(3);
    expect(allAtOnce[0].equals(jpeg1)).toBe(true);
    expect(allAtOnce[1].equals(jpeg2)).toBe(true);
    expect(allAtOnce[2].equals(jpeg3)).toBe(true);
    expect(readJpegDimensions(allAtOnce[1])).toEqual({ width: 300, height: 400 });

    const chunked = new MjpegFrameExtractor();
    const collected: Buffer[] = [];
    for (let i = 0; i < stream.length; i += 5) {
      collected.push(...chunked.push(stream.subarray(i, i + 5)));
    }
    expect(collected).toHaveLength(3);
    expect(collected[1].equals(jpeg2)).toBe(true);
    expect(chunked.pendingBytes).toBe(0);

    const byteByByte = new MjpegFrameExtractor();
    const byteFrames: Buffer[] = [];
    for (let i = 0; i < stream.length; i += 1) {
      byteFrames.push(...byteByByte.push(stream.subarray(i, i + 1)));
    }
    expect(byteFrames).toHaveLength(3);
    expect(byteFrames[2].equals(jpeg3)).toBe(true);
    expect(byteByByte.pendingBytes).toBe(0);
  });

  it("handles byte-stuffed entropy data, restart markers and fill bytes", () => {
    const entropy = Buffer.from([
      0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33, 0xff, 0xd1, 0x44, 0xff, 0xff, 0xd2, 0x55, 0xff,
      0x00, 0x66, 0xff, 0xd7, 0x77,
    ]);
    const jpeg = makeJpeg(320, 240, { entropy });
    const frames = new MjpegFrameExtractor().push(jpeg);
    expect(frames).toHaveLength(1);
    expect(frames[0].equals(jpeg)).toBe(true);
    expect(readJpegDimensions(frames[0])).toEqual({ width: 320, height: 240 });
  });

  it("skips leading noise, preserves split SOIs and resets cleanly", () => {
    const jpeg = makeJpeg(64, 64);
    const extractor = new MjpegFrameExtractor();
    expect(extractor.push(Buffer.from("leading noise"))).toEqual([]);
    expect(extractor.pendingBytes).toBe(0);
    expect(extractor.push(Buffer.from([0xff]))).toEqual([]);
    expect(extractor.pendingBytes).toBe(1);
    const frames = extractor.push(jpeg.subarray(1));
    expect(frames).toHaveLength(1);
    expect(frames[0].equals(jpeg)).toBe(true);

    const partial = jpeg.subarray(0, 15);
    expect(extractor.push(partial)).toEqual([]);
    expect(extractor.pendingBytes).toBe(partial.length);
    extractor.reset();
    expect(extractor.pendingBytes).toBe(0);
    const afterReset = extractor.push(jpeg);
    expect(afterReset).toHaveLength(1);
    expect(afterReset[0].equals(jpeg)).toBe(true);
  });

  it("drops oversized incomplete frames without unbounded buffering and recovers", () => {
    const extractor = new MjpegFrameExtractor(64);
    const partial = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      Buffer.alloc(100, 0x41),
    ]);
    expect(extractor.push(partial)).toEqual([]);
    expect(extractor.pendingBytes).toBe(0);

    const small = makeJpeg(8, 8);
    expect(small.length).toBeLessThan(64);
    const frames = extractor.push(small);
    expect(frames).toHaveLength(1);
    expect(frames[0].equals(small)).toBe(true);
    expect(extractor.pendingBytes).toBe(0);
  });

  it("rejects non-JPEGs and invalid SOF dimensions", () => {
    expect(readJpegDimensions(Buffer.from("not a jpeg"))).toBeNull();
    expect(readJpegDimensions(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(readJpegDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
    expect(readJpegDimensions(makeJpeg(0, 480))).toBeNull();
    expect(readJpegDimensions(makeJpeg(640, 0))).toBeNull();
    expect(readJpegDimensions(makeJpeg(640, 480, { sofMarker: 0xc1 }))).toEqual({
      width: 640,
      height: 480,
    });
  });
});

// ---------------------------------------------------------------------------
// FrameHub (fake adb + fake ffmpeg)
// ---------------------------------------------------------------------------

describe("FrameHub", () => {
  const envs: FakeAndroidEnv[] = [];
  const hubs: FrameHub[] = [];

  afterEach(async () => {
    while (hubs.length > 0) {
      const hub = hubs.pop();
      if (hub) await hub.stop().catch(() => {});
    }
    while (envs.length > 0) envs.pop()?.cleanup();
  });

  it("starts screenrecord-ffmpeg capture, delivers frames, deduplicates and stops cleanly", async () => {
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
        },
      ],
      display: { physicalWidth: 1080, physicalHeight: 2400, physicalDensity: 420, rotation: 0 },
      ffmpegIntervalMs: 20,
    });
    const options = resolvePluginOptions({
      stream: { mode: "auto", width: 540, jpegQuality: 5, localMaxFps: 30, idleFps: 1 },
    });
    const hub = new FrameHub({
      deviceId: "server:host:SER123456",
      serial: "SER123456",
      adbPath: env.adbPath,
      ffmpegPath: env.ffmpegPath,
      ffmpegCaps: { h264Decode: true, mjpegEncode: true, rawvideoDemux: true },
      getDisplay: () => ({ width: 1080, height: 2400, rotation: 0 }),
      options,
    });
    hubs.push(hub);

    const first = await hub.pollFrame({ viewerId: "viewer-1", waitMs: 10_000 });
    expect(first.unchanged).toBe(false);
    expect(first.seq).toBe(1);
    expect(first.frame).toBeDefined();
    expect(first.frame).toMatchObject({
      seq: 1,
      mime: "image/jpeg",
      backend: "screenrecord",
      width: 540,
      height: 1200,
      deviceWidth: 1080,
      deviceHeight: 2400,
      rotation: 0,
    });
    expect(first.frame!.etag).toMatch(/^[0-9a-f]{16}$/);
    const bytes = Buffer.from(first.frame!.dataBase64, "base64");
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
    expect(readJpegDimensions(bytes)).toEqual({ width: 540, height: 1200 });
    expect(first.stream.backend).toBe("screenrecord");
    expect(first.stream.active).toBe(true);

    // Unchanged frame with matching cursor returns unchanged: true.
    const unchanged = await hub.pollFrame({
      viewerId: "viewer-1",
      cursor: first.seq,
      waitMs: 50,
    });
    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.seq).toBe(first.seq);
    expect(unchanged.frame).toBeUndefined();
    expect(unchanged.etag).toBe(first.frame!.etag);

    // Stale cursor returns the current frame again.
    const stale = await hub.pollFrame({ viewerId: "viewer-1", cursor: first.seq - 1, waitMs: 0 });
    expect(stale.unchanged).toBe(false);
    expect(stale.seq).toBe(first.seq);
    expect(stale.frame!.etag).toBe(first.frame!.etag);

    // Missing cursor returns the latest frame.
    const latest = await hub.pollFrame({ waitMs: 0 });
    expect(latest.unchanged).toBe(false);
    expect(latest.seq).toBe(first.seq);
    expect(hub.getLatestFrame()?.seq).toBe(first.seq);

    const log = env.getLog();
    expect(log.some((entry) => entry.tool === "adb" && entry.args.includes("screenrecord"))).toBe(
      true,
    );
    expect(log.some((entry) => entry.tool === "ffmpeg")).toBe(true);

    await hub.stop();
    const state = hub.getState();
    expect(state.active).toBe(false);
    expect(state.starting).toBe(false);
  });

  it("starts screencap-png capture, wakes parked waiters on new frames and cleans up aborted waiters", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    env.setState({
      devices: [
        { serial: "SER123456", kind: "physical", state: "device", model: "Pixel 8" },
      ],
      display: { physicalWidth: 1080, physicalHeight: 2400, physicalDensity: 420, rotation: 0 },
      pngWidth: 4,
      pngHeight: 4,
    });
    const options = resolvePluginOptions({
      stream: { mode: "screencap", width: 540, jpegQuality: 5, localMaxFps: 20, idleFps: 1 },
    });
    const hub = new FrameHub({
      deviceId: "server:host:SER123456",
      serial: "SER123456",
      adbPath: env.adbPath,
      // No ffmpegPath -> only the screencap-png tier is available.
      getDisplay: () => ({ width: 1080, height: 2400, rotation: 0 }),
      options,
    });
    hubs.push(hub);

    const first = await hub.pollFrame({ viewerId: "viewer-1", waitMs: 10_000 });
    expect(first.unchanged).toBe(false);
    expect(first.seq).toBe(1);
    expect(first.frame).toMatchObject({
      seq: 1,
      mime: "image/png",
      backend: "screencap-png",
      width: 4,
      height: 4,
      deviceWidth: 1080,
      deviceHeight: 2400,
      rotation: 0,
    });
    const pngBytes = Buffer.from(first.frame!.dataBase64, "base64");
    expect(pngBytes.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);

    // Park a long-poll waiter; mutate the fake screenshot so a new frame is produced.
    const parked = hub.pollFrame({ viewerId: "viewer-1", cursor: first.seq, waitMs: 10_000 });
    env.setState({ pngWidth: 5, pngHeight: 5 });
    const second = await parked;
    expect(second.unchanged).toBe(false);
    expect(second.seq).toBe(2);
    expect(second.frame).toMatchObject({
      mime: "image/png",
      backend: "screencap-png",
      width: 5,
      height: 5,
    });
    expect(second.frame!.etag).not.toBe(first.frame!.etag);

    // Park a waiter and abort it; it rejects and is removed cleanly.
    const abortController = new AbortController();
    const abortedPoll = hub.pollFrame({
      viewerId: "viewer-1",
      cursor: second.seq,
      waitMs: 10_000,
      signal: abortController.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    abortController.abort();
    await expect(abortedPoll).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    expect((hub as unknown as { waiters: Set<unknown> }).waiters.size).toBe(0);

    // Pre-aborted signal rejects immediately without parking.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      hub.pollFrame({ viewerId: "viewer-1", waitMs: 500, signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    expect((hub as unknown as { waiters: Set<unknown> }).waiters.size).toBe(0);

    // Waiter timeout returns unchanged and leaves no waiter behind.
    const timeoutPoll = await hub.pollFrame({
      viewerId: "viewer-1",
      cursor: second.seq,
      waitMs: 30,
    });
    expect(timeoutPoll.unchanged).toBe(true);
    expect(timeoutPoll.seq).toBe(second.seq);
    expect(timeoutPoll.frame).toBeUndefined();
    expect((hub as unknown as { waiters: Set<unknown> }).waiters.size).toBe(0);

    await hub.stop();
    expect(hub.getState().active).toBe(false);
    expect(hub.getState().starting).toBe(false);
  });

  it("parses one complete PNG screencap, skipping device noise and rejecting truncation", () => {
    const png = makePng(64, 142);
    const noisy = Buffer.concat([Buffer.from("WARNING: linker noise\n"), png, Buffer.from("tail")]);
    const parsed = parsePngScreencap(noisy);
    expect(parsed).toMatchObject({ width: 64, height: 142 });
    expect(parsed!.bytes.equals(png)).toBe(true);
    expect(parsePngScreencap(png.subarray(0, png.length - 12))).toBeNull();
    expect(parsePngScreencap(png.subarray(0, png.length - 20))).toBeNull();
    expect(parsePngScreencap(Buffer.from("screencap: failed"))).toBeNull();
  });

  it("transcodes one PNG to a scaled JPEG through ffmpeg stdin and stdout", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    env.setState({
      display: { physicalWidth: 1080, physicalHeight: 2400, physicalDensity: 420, rotation: 0 },
    });
    const png = makePng(1080, 2400);
    const jpeg = await transcodePngToJpeg({ ffmpegPath: env.ffmpegPath, png, outWidth: 540, quality: 5 });
    expect([jpeg.bytes[0], jpeg.bytes[1]]).toEqual([0xff, 0xd8]);
    expect(jpeg).toMatchObject({ width: 540, height: 1200 });
    expect(readJpegDimensions(jpeg.bytes)).toEqual({ width: 540, height: 1200 });
    const runs = env.getLog().filter((entry) => entry.tool === "ffmpeg");
    expect(runs).toHaveLength(1);
    const argv = runs[0]!.args.join(" ");
    expect(argv).toContain("-f image2pipe -c:v png -i pipe:0");
    expect(argv).toContain("scale=540:-2");
    expect(argv).toContain("-c:v mjpeg -q:v 5");

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      transcodePngToJpeg({ ffmpegPath: env.ffmpegPath, png, outWidth: 540, quality: 5, signal: aborted.signal }),
    ).rejects.toThrow(/aborted/);
  });

  it("ScreencapPngSource transcodes captures to JPEG and reuses the JPEG while the screen is unchanged", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    env.setState({
      devices: [{ serial: "SER123456", kind: "physical", state: "device", model: "Pixel 8" }],
      display: { physicalWidth: 1080, physicalHeight: 2400, physicalDensity: 420, rotation: 0 },
      pngWidth: 64,
      pngHeight: 142,
    });
    const source = new ScreencapPngSource({
      adbPath: env.adbPath,
      serial: "SER123456",
      activeIntervalMs: 20,
      transcode: { ffmpegPath: env.ffmpegPath, outWidth: 540, quality: 5 },
    });
    expect(source.backend).toBe("screencap-ffmpeg");
    const frames: SourceFrame[] = [];
    const errors: Error[] = [];
    try {
      await source.start(
        (frame) => frames.push(frame),
        (err) => errors.push(err),
      );
      await waitFor(() => frames.length >= 3, 15_000);
    } finally {
      await source.stop();
    }
    expect(errors).toEqual([]);
    for (const frame of frames) {
      expect(frame.mime).toBe("image/jpeg");
      expect([frame.bytes[0], frame.bytes[1]]).toEqual([0xff, 0xd8]);
    }
    // Scaled to at most the captured PNG's width (never upscaled to the mirror width).
    expect(frames[0]!.width).toBe(64);
    expect(readJpegDimensions(frames[0]!.bytes)).toEqual({
      width: frames[0]!.width,
      height: frames[0]!.height,
    });
    // The PNG never changed, so ffmpeg ran once and later frames reuse that JPEG.
    expect(env.getLog().filter((entry) => entry.tool === "ffmpeg")).toHaveLength(1);
    expect(frames[2]!.bytes.equals(frames[0]!.bytes)).toBe(true);
  });

  it("starts a network device on the PNG->JPEG tier when ffmpeg cannot decode H.264", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    const serial = "192.0.2.10:5555";
    env.setState({
      devices: [{ serial, kind: "physical", state: "device", model: "Pixel 8" }],
      display: { physicalWidth: 1080, physicalHeight: 2400, physicalDensity: 420, rotation: 0 },
      pngWidth: 64,
      pngHeight: 142,
    });
    const options = resolvePluginOptions({
      stream: { mode: "auto", width: 540, jpegQuality: 5, localMaxFps: 20, idleFps: 1 },
    });
    const hub = new FrameHub({
      deviceId: `server:host:${serial}`,
      serial,
      adbPath: env.adbPath,
      ffmpegPath: env.ffmpegPath,
      ffmpegCaps: { h264Decode: false, mjpegEncode: true, rawvideoDemux: true },
      connection: "network",
      getDisplay: () => ({ width: 1080, height: 2400, rotation: 0 }),
      options,
    });
    hubs.push(hub);

    const first = await hub.pollFrame({ viewerId: "viewer-1", waitMs: 10_000 });
    expect(first.frame).toMatchObject({
      mime: "image/jpeg",
      backend: "screencap-ffmpeg",
      width: 64,
      deviceWidth: 1080,
      deviceHeight: 2400,
    });
    const bytes = Buffer.from(first.frame!.dataBase64, "base64");
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
    expect(first.stream.backend).toBe("screencap-ffmpeg");

    const adbRuns = env
      .getLog()
      .filter((entry) => entry.tool === "adb")
      .map((entry) => entry.args);
    expect(adbRuns.some((args) => args.includes("screenrecord"))).toBe(false);
    // Raw screencap (~10 MB per frame) is never pulled over Wi-Fi: only PNG captures.
    const screencaps = adbRuns.filter((args) => args.includes("screencap"));
    expect(screencaps.length).toBeGreaterThan(0);
    expect(screencaps.every((args) => args.includes("-p"))).toBe(true);
    expect(
      env.getLog().some((entry) => entry.tool === "ffmpeg" && entry.args.join(" ").includes("-c:v png")),
    ).toBe(true);

    await hub.stop();
  });

  it("passes --display-id to screenrecord on multi-display devices", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    const serial = "emulator-5554";
    const displayId = "4630946379103915412";
    const strayFile = path.join(process.cwd(), displayId);
    const strayBefore = await fs.stat(strayFile).then(() => true, () => false);
    env.setState({
      devices: [
        {
          serial,
          kind: "emulator",
          state: "device",
          model: "Fold Test",
          displays: [{ id: 0, physicalId: displayId, width: 1080, height: 2520, state: "ON" }],
        },
      ],
      display: { physicalWidth: 1080, physicalHeight: 2520, physicalDensity: 420, rotation: 0 },
      // Frames only come out of ffmpeg for H.264 pictures screenrecord really sent.
      ffmpegFramesFromInput: true,
    });
    const options = resolvePluginOptions({
      stream: { mode: "auto", width: 540, jpegQuality: 5, localMaxFps: 20, idleFps: 1 },
    });
    const hub = new FrameHub({
      deviceId: `server:host:${serial}`,
      serial,
      adbPath: env.adbPath,
      ffmpegPath: env.ffmpegPath,
      getDisplay: () => ({ width: 1080, height: 2520, rotation: 0 }),
      getDisplayId: () => displayId,
      options,
    });
    hubs.push(hub);

    const first = await hub.pollFrame({ viewerId: "viewer-1", waitMs: 5000 });
    expect(first.frame).toBeDefined();
    // The first frame is screenrecord's own: the display id worked on the first try.
    await waitFor(() => hub.getLatestFrame()?.backend === "screenrecord", 5000);
    expect(hub.getState()).toMatchObject({ backend: "screenrecord", active: true });
    expect(hub.getState().lastError).toBeUndefined();

    const srCalls = env
      .getLog()
      .filter((entry) => entry.tool === "adb" && entry.args.includes("screenrecord") && !entry.args.includes("--help"))
      .map((entry) => entry.args);
    expect(srCalls.length).toBeGreaterThan(0);
    for (const args of srCalls) {
      // `--display-id <id>` as an option with its value, never a positional output path,
      // and no retry without it.
      const at = args.indexOf("--display-id");
      expect(at, args.join(" ")).toBeGreaterThan(args.indexOf("screenrecord"));
      expect(args[at + 1]).toBe(displayId);
      // Unlimited recording (the device's --help documents `--time-limit 0`), streamed to stdout.
      expect(args[args.indexOf("--time-limit") + 1]).toBe("0");
      expect(args[args.length - 1]).toBe("-");
    }
    // The --time-limit 0 capability was learned from `screenrecord --help` once.
    expect(
      env.getLog().filter((entry) => entry.tool === "adb" && entry.args.includes("--help")).length,
    ).toBeLessThanOrEqual(1);

    await hub.stop();
    // A misparsed `--display-id` used to write a 48-byte file named after the id into the repo root.
    if (!strayBefore) await expect(fs.stat(strayFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps --display-id for a stale panel and drops it once only for builds without the option", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    const serial = "SER123456";
    const panel = "4619827551948147201";
    env.setState({
      devices: [
        {
          serial,
          kind: "physical",
          state: "device",
          model: "Fold Test",
          displays: [{ id: 0, physicalId: panel, width: 1080, height: 2400, state: "ON" }],
        },
      ],
      display: { physicalWidth: 1080, physicalHeight: 2400, physicalDensity: 420, rotation: 0 },
      ffmpegFramesFromInput: true,
    });
    const srArgs = () =>
      env
        .getLog()
        .filter((entry) => entry.tool === "adb" && entry.args.includes("screenrecord") && !entry.args.includes("--help"))
        .map((entry) => entry.args);

    // A stale id (the device folded to another panel): reported as displayLost and
    // retried with the SAME id; never silently recording whatever panel is default.
    resetScreenrecordCapabilityCache(serial);
    const stale = new ScreenrecordSource({
      adbPath: env.adbPath,
      serial,
      ffmpegPath: env.ffmpegPath,
      width: 540,
      height: 1200,
      displayId: "4619827259835644672",
      restartDelayMs: 20,
    });
    const staleErrors: Array<{ err: Error; meta?: FrameSourceErrorMeta }> = [];
    const staleFrames: SourceFrame[] = [];
    try {
      await stale.start(
        (frame) => staleFrames.push(frame),
        (err, meta) => staleErrors.push({ err, meta }),
      );
      await waitFor(() => staleErrors.length > 0, 8000);
      // Let the source retry at least once more.
      await waitFor(() => srArgs().length >= 2, 8000);
    } finally {
      await stale.stop();
    }
    expect(staleErrors[0]!.meta).toMatchObject({ displayLost: true });
    expect(staleFrames).toHaveLength(0);
    expect(srArgs().every((args) => args[args.indexOf("--display-id") + 1] === "4619827259835644672")).toBe(true);

    // A build before Android 10 ("unknown option -- display-id"): one retry without it, then video.
    env.setState({ screenrecordNoDisplayId: true });
    const before = srArgs().length;
    const old = new ScreenrecordSource({
      adbPath: env.adbPath,
      serial,
      ffmpegPath: env.ffmpegPath,
      width: 540,
      height: 1200,
      displayId: panel,
      restartDelayMs: 20,
    });
    const oldFrames: SourceFrame[] = [];
    const oldErrors: Error[] = [];
    try {
      await old.start(
        (frame) => oldFrames.push(frame),
        (err) => oldErrors.push(err),
      );
      await waitFor(() => oldFrames.length > 0, 8000);
    } finally {
      await old.stop();
    }
    const attempts = srArgs().slice(before);
    expect(attempts[0]).toContain("--display-id");
    expect(attempts.slice(1).every((args) => !args.includes("--display-id"))).toBe(true);
    expect(attempts.length).toBeGreaterThanOrEqual(2);
    expect(oldErrors).toEqual([]);
    expect(old.health()).toMatchObject({ alive: false });
    expect(old.health().pictures).toBeGreaterThan(0);
  });

  it("never demotes a quiet-but-healthy screenrecord on a static screen: poster first, live frames when it changes", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    const serial = "SER123456";
    env.setState({
      devices: [{ serial, kind: "physical", state: "device", model: "Static Screen" }],
      display: { physicalWidth: 1080, physicalHeight: 2400, physicalDensity: 420, rotation: 0 },
      // Codec configuration, then nothing: the encoder waits for the screen to change.
      screenrecordFrames: 0,
      ffmpegFramesFromInput: true,
      pngWidth: 64,
      pngHeight: 142,
    });
    const options = resolvePluginOptions({
      stream: { mode: "auto", width: 540, jpegQuality: 5, localMaxFps: 20, idleFps: 1 },
    });
    const hub = new FrameHub({
      deviceId: `server:host:${serial}`,
      serial,
      adbPath: env.adbPath,
      ffmpegPath: env.ffmpegPath,
      getDisplay: () => ({ width: 1080, height: 2400, rotation: 0 }),
      checkScreenState: async () => ({ screenOn: true, screenLocked: false }),
      options,
    });
    hubs.push(hub);

    // The poster frame (one screencap -p) is on screen well inside a second or two.
    const startedAt = Date.now();
    const first = await hub.pollFrame({ viewerId: "viewer-1", waitMs: 4000 });
    expect(first.frame).toMatchObject({ mime: "image/jpeg", backend: "screencap-ffmpeg" });
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(hub.getState().backend).toBe("screenrecord");

    // Past the 5 s first-frame check: still screenrecord, no screencap tier was started.
    await new Promise((resolve) => setTimeout(resolve, 5800));
    expect(hub.getState()).toMatchObject({ backend: "screenrecord", active: true });
    expect(hub.getState().lastError).toBeUndefined();
    const adbRuns = () => env.getLog().filter((entry) => entry.tool === "adb").map((entry) => entry.args);
    // Raw screencap (no -p) is only ever run by the screencap-raw tier.
    expect(adbRuns().some((args) => args.includes("screencap") && !args.includes("-p"))).toBe(false);
    const recordings = adbRuns().filter((args) => args.includes("screenrecord") && !args.includes("--help"));
    expect(recordings).toHaveLength(1);

    // The screen changes: the same recording delivers live frames, without a restart.
    env.setState({ screenrecordFrames: null });
    await waitFor(() => hub.getLatestFrame()?.backend === "screenrecord", 5000);
    expect(adbRuns().filter((args) => args.includes("screenrecord") && !args.includes("--help"))).toHaveLength(1);
    await hub.stop();
  });

  it("falls back from a silent screenrecord only temporarily and returns to it once it works", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    const serial = "SER123456";
    env.setState({
      devices: [{ serial, kind: "physical", state: "device", model: "Silent Encoder" }],
      display: { physicalWidth: 1080, physicalHeight: 2400, physicalDensity: 420, rotation: 0 },
      // Alive but not one byte of video: the recording never started.
      screenrecordSilent: true,
      ffmpegFramesFromInput: true,
      pngWidth: 64,
      pngHeight: 142,
    });
    const options = resolvePluginOptions({
      stream: { mode: "auto", width: 540, jpegQuality: 5, localMaxFps: 20, idleFps: 1 },
    });
    const hub = new FrameHub({
      deviceId: `server:host:${serial}`,
      serial,
      adbPath: env.adbPath,
      ffmpegPath: env.ffmpegPath,
      getDisplay: () => ({ width: 1080, height: 2400, rotation: 0 }),
      checkScreenState: async () => ({ screenOn: true, screenLocked: false }),
      options,
    });
    hubs.push(hub);

    const first = await hub.pollFrame({ viewerId: "viewer-1", waitMs: 4000 });
    expect(first.frame).toMatchObject({ backend: "screencap-ffmpeg" });
    // After the 5 s check the dead recording gives way to a screencap tier ...
    await waitFor(() => hub.getState().backend === "screencap-ffmpeg" && hub.getState().active, 12_000);

    // ... but not for good: once screenrecord works again it takes over (make-before-break).
    env.setState({ screenrecordSilent: false });
    hub.notifyDisplayChanged();
    await waitFor(() => hub.getState().backend === "screenrecord", 12_000);
    const recordings = env
      .getLog()
      .filter((entry) => entry.tool === "adb" && entry.args.includes("screenrecord") && !entry.args.includes("--help"));
    expect(recordings.length).toBeGreaterThanOrEqual(2);
    // Keep the viewer alive and check frames keep flowing from screenrecord.
    const latest = hub.getLatestFrame()!;
    const next = await hub.pollFrame({ viewerId: "viewer-1", cursor: latest.seq - 1, waitMs: 2000 });
    expect(next.stream.backend).toBe("screenrecord");
    await hub.stop();
  });

  it("seeds an immediate screencap poster frame when screenrecord emits nothing on a static screen", async () => {
    const env = await createFakeAndroidEnv();
    envs.push(env);
    const serial = "emulator-5554";
    env.setState({
      devices: [{ serial, kind: "emulator", state: "device", model: "Static Screen" }],
      display: { physicalWidth: 1080, physicalHeight: 2400, physicalDensity: 420, rotation: 0 },
      screenrecordFrames: 0,
      screenrecordDelayMs: 6000,
      ffmpegFramesFromInput: true,
      pngWidth: 64,
      pngHeight: 142,
    });
    const options = resolvePluginOptions({
      stream: { mode: "auto", width: 540, jpegQuality: 5, localMaxFps: 20, idleFps: 1 },
    });
    const hub = new FrameHub({
      deviceId: `server:host:${serial}`,
      serial,
      adbPath: env.adbPath,
      ffmpegPath: env.ffmpegPath,
      connection: "network",
      getDisplay: () => ({ width: 1080, height: 2400, rotation: 0 }),
      checkScreenState: async () => ({ screenOn: true, screenLocked: false }),
      options,
    });
    hubs.push(hub);

    // Even while screenrecord sits idle with zero frames, the 400ms poster seed
    // delivers a decoded JPEG well before the 5s first-frame timeout.
    const first = await hub.pollFrame({ viewerId: "viewer-1", waitMs: 3500 });
    expect(first.frame).toBeDefined();
    expect(first.frame!.mime).toBe("image/jpeg");
    // The poster came from one PNG screencap, not from screenrecord (which sent nothing yet).
    expect(first.frame!.backend).toBe("screencap-ffmpeg");
    const bytes = Buffer.from(first.frame!.dataBase64, "base64");
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);

    await hub.stop();
  });
});

// ---------------------------------------------------------------------------
// LocalWsServer (loopback frame WebSocket)
// ---------------------------------------------------------------------------

class StubFrameHub {
  readonly addedViewers: string[] = [];
  readonly removedViewers: string[] = [];
  readonly heartbeats: string[] = [];
  private latest: EncodedFrame | null;
  private state: FrameHubState = {
    active: true,
    starting: false,
    targetFps: 20,
    fps: 10,
    consecutiveFailures: 0,
  };
  private subscribers = new Set<(frame: EncodedFrame) => void>();

  constructor(initial?: EncodedFrame) {
    this.latest = initial ?? null;
  }

  getLatestFrame(): EncodedFrame | null {
    return this.latest;
  }

  getState(): FrameHubState {
    return { ...this.state };
  }

  subscribeFrames(cb: (frame: EncodedFrame) => void): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }

  addViewer(viewerId: string): void {
    this.addedViewers.push(viewerId);
  }

  removeViewer(viewerId: string): void {
    this.removedViewers.push(viewerId);
  }

  heartbeatViewer(viewerId: string): void {
    this.heartbeats.push(viewerId);
  }

  emit(frame: EncodedFrame): void {
    this.latest = frame;
    for (const cb of Array.from(this.subscribers)) cb(frame);
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }
}

function makeFrame(overrides: Partial<EncodedFrame> = {}): EncodedFrame {
  return {
    seq: 1,
    etag: "0123456789abcdef",
    mime: "image/jpeg",
    bytes: Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]),
    width: 540,
    height: 1200,
    deviceWidth: 1080,
    deviceHeight: 2400,
    rotation: 0,
    capturedAt: 1_700_000_000_000,
    backend: "screenrecord",
    ...overrides,
  };
}

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

interface WsMessage {
  type: "text" | "binary";
  data: Buffer;
}

class WsHarness {
  readonly ws: WebSocket;
  readonly opened: Promise<void>;
  private messages: WsMessage[] = [];
  private waiters: Array<{ resolve: (msg: WsMessage) => void; reject: (err: Error) => void }> = [];
  private closed = false;
  private closeInfo: { code: number; reason: string } | null = null;
  private closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

  constructor(url: string, opts?: ClientOptions) {
    this.ws = new WebSocket(url, opts);
    this.ws.on("message", (data: RawData, isBinary: boolean) => {
      const msg: WsMessage = { type: isBinary ? "binary" : "text", data: rawToBuffer(data) };
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(msg);
      else this.messages.push(msg);
    });
    this.ws.on("error", () => {
      // Errors are surfaced through `opened` / close events.
    });
    this.ws.on("close", (code: number, reason: Buffer) => {
      this.closed = true;
      this.closeInfo = { code, reason: reason.toString() };
      for (const cb of this.closeWaiters.splice(0)) cb(this.closeInfo);
      for (const waiter of this.waiters.splice(0)) {
        waiter.reject(new Error(`WebSocket closed (${code})`));
      }
    });
    this.opened = new Promise<void>((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", (err: Error) => reject(err));
      this.ws.once("unexpected-response", (_req: ClientRequest, res: IncomingMessage) => {
        try {
          res.resume();
        } catch {
          // Ignore drain errors.
        }
        reject(new Error(`Unexpected response: ${res.statusCode}`));
      });
    });
  }

  next(timeoutMs = 5000): Promise<WsMessage> {
    if (this.messages.length > 0) return Promise.resolve(this.messages.shift()!);
    if (this.closed) {
      return Promise.reject(new Error(`WebSocket closed (${this.closeInfo?.code})`));
    }
    return new Promise<WsMessage>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const entry = {
        resolve: (msg: WsMessage) => {
          if (timer) clearTimeout(timer);
          resolve(msg);
        },
        reject: (err: Error) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      };
      timer = setTimeout(() => {
        const idx = this.waiters.indexOf(entry);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error("Timed out waiting for WebSocket message"));
      }, timeoutMs);
      this.waiters.push(entry);
    });
  }

  waitClose(timeoutMs = 5000): Promise<{ code: number; reason: string }> {
    if (this.closed && this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WebSocket close")), timeoutMs);
      this.closeWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  close(): void {
    try {
      this.ws.terminate();
    } catch {
      // Ignore terminate errors.
    }
  }
}

describe("LocalWsServer", () => {
  const servers: LocalWsServer[] = [];
  const harnesses: WsHarness[] = [];

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) harness.close();
    for (const server of servers.splice(0)) {
      await server.close().catch(() => {});
    }
  });

  it("binds 127.0.0.1 and issues short-lived random tokens", async () => {
    const server = new LocalWsServer({ ticketTtlMs: 5000 });
    servers.push(server);
    const hub = new StubFrameHub();
    const ticket = await server.issueTicket({
      sessionID: "session-1",
      viewerId: "viewer-1",
      hub: hub as unknown as FrameHub,
    });
    expect(ticket.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}$/);
    expect(ticket.token).toMatch(/^[0-9a-f]{64}$/);
    expect(ticket.url).toContain(ticket.token);
    expect(ticket.expiresAt).toBeGreaterThan(Date.now());
    expect(ticket.expiresAt).toBeLessThanOrEqual(Date.now() + 5000);
  });

  it("rejects missing, invalid and expired tokens", async () => {
    const server = new LocalWsServer({ ticketTtlMs: 40 });
    servers.push(server);
    const hub = new StubFrameHub();
    const ticket = await server.issueTicket({
      sessionID: "session-1",
      viewerId: "viewer-1",
      hub: hub as unknown as FrameHub,
    });
    const port = new URL(ticket.url).port;
    const base = `ws://127.0.0.1:${port}/`;

    const noToken = new WsHarness(base);
    harnesses.push(noToken);
    await expect(noToken.opened).rejects.toThrow(/401/);

    const badToken = new WsHarness(`${base}?token=${"0".repeat(64)}`);
    harnesses.push(badToken);
    await expect(badToken.opened).rejects.toThrow(/401/);

    await new Promise((resolve) => setTimeout(resolve, 80));
    const expired = new WsHarness(ticket.url);
    harnesses.push(expired);
    await expect(expired.opened).rejects.toThrow(/401/);
  });

  it("sends JSON init and binary frame bytes, tracks viewers and revokes sessions", async () => {
    const server = new LocalWsServer({ heartbeatIntervalMs: 50 });
    servers.push(server);
    const frame1 = makeFrame({ seq: 1, bytes: Buffer.from([0xff, 0xd8, 0x10, 0x20, 0xff, 0xd9]) });
    const hub = new StubFrameHub(frame1);
    const ticket = await server.issueTicket({
      sessionID: "session-1",
      viewerId: "viewer-1",
      hub: hub as unknown as FrameHub,
    });

    const client = new WsHarness(ticket.url);
    harnesses.push(client);
    await client.opened;

    const initMsg = await client.next();
    expect(initMsg.type).toBe("text");
    expect(JSON.parse(initMsg.data.toString("utf8"))).toEqual({
      type: "init",
      seq: 1,
      mime: "image/jpeg",
      width: 540,
      height: 1200,
      deviceWidth: 1080,
      deviceHeight: 2400,
      rotation: 0,
      backend: "screenrecord",
    });

    const initialBinary = await client.next();
    expect(initialBinary.type).toBe("binary");
    expect(initialBinary.data.equals(frame1.bytes)).toBe(true);
    expect(hub.addedViewers).toEqual(["viewer-1"]);
    expect(hub.subscriberCount()).toBe(1);

    // Same-dimension frame: only binary bytes, no duplicate init.
    const frame2 = makeFrame({
      seq: 2,
      etag: "fedcba9876543210",
      bytes: Buffer.from([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]),
    });
    hub.emit(frame2);
    const secondBinary = await client.next();
    expect(secondBinary.type).toBe("binary");
    expect(secondBinary.data.equals(frame2.bytes)).toBe(true);

    // Dimension/rotation change: updated init JSON before the binary frame.
    const frame3 = makeFrame({
      seq: 3,
      etag: "1111222233334444",
      bytes: Buffer.from([0xff, 0xd8, 0xcc, 0xff, 0xd9]),
      width: 720,
      height: 1600,
      rotation: 1,
    });
    hub.emit(frame3);
    const thirdInitMsg = await client.next();
    expect(thirdInitMsg.type).toBe("text");
    expect(JSON.parse(thirdInitMsg.data.toString("utf8"))).toMatchObject({
      type: "init",
      seq: 3,
      width: 720,
      height: 1600,
      rotation: 1,
    });
    const thirdBinary = await client.next();
    expect(thirdBinary.type).toBe("binary");
    expect(thirdBinary.data.equals(frame3.bytes)).toBe(true);

    // Heartbeats keep the viewer alive.
    await new Promise((resolve) => setTimeout(resolve, 130));
    expect(hub.heartbeats.length).toBeGreaterThan(0);

    // Revoking the session closes the socket with 4001 and releases the viewer.
    server.revokeSession("session-1");
    const closed = await client.waitClose();
    expect(closed.code).toBe(4001);
    expect(closed.reason).toBe("Session revoked");
    expect(hub.removedViewers).toEqual(["viewer-1"]);
    expect(hub.subscriberCount()).toBe(0);

    // Revoked ticket can no longer be used.
    const reconnect = new WsHarness(ticket.url);
    harnesses.push(reconnect);
    await expect(reconnect.opened).rejects.toThrow(/401/);
  });

  it("accepts the token header and revokes a single viewer without closing others", async () => {
    const server = new LocalWsServer();
    servers.push(server);
    const hub = new StubFrameHub();
    const t1 = await server.issueTicket({
      sessionID: "session-1",
      viewerId: "viewer-a",
      hub: hub as unknown as FrameHub,
    });
    const t2 = await server.issueTicket({
      sessionID: "session-1",
      viewerId: "viewer-b",
      hub: hub as unknown as FrameHub,
    });
    const port = new URL(t1.url).port;

    const viaHeader = new WsHarness(`ws://127.0.0.1:${port}/`, {
      headers: { "x-android-panel-token": t1.token },
    });
    harnesses.push(viaHeader);
    await viaHeader.opened;
    const headerInit = await viaHeader.next();
    expect(JSON.parse(headerInit.data.toString("utf8")).type).toBe("init");

    const viaQuery = new WsHarness(t2.url);
    harnesses.push(viaQuery);
    await viaQuery.opened;
    const queryInit = await viaQuery.next();
    expect(JSON.parse(queryInit.data.toString("utf8")).type).toBe("init");

    server.revokeViewer("session-1", "viewer-a");
    const closedA = await viaHeader.waitClose();
    expect(closedA.code).toBe(4001);
    expect(closedA.reason).toBe("Viewer revoked");
    expect(hub.removedViewers).toEqual(["viewer-a"]);
    expect(hub.subscriberCount()).toBe(1);

    // Viewer B remains connected and receives frames (init + binary because metadata changed).
    hub.emit(
      makeFrame({
        seq: 2,
        etag: "abcdef0123456789",
        bytes: Buffer.from([0xff, 0xd8, 0x77, 0xff, 0xd9]),
      }),
    );
    const updatedInit = await viaQuery.next();
    expect(updatedInit.type).toBe("text");
    expect(JSON.parse(updatedInit.data.toString("utf8"))).toMatchObject({
      type: "init",
      seq: 2,
      width: 540,
      height: 1200,
    });
    const binary = await viaQuery.next();
    expect(binary.type).toBe("binary");
    expect(binary.data[2]).toBe(0x77);
  });

  it("treats tickets as single-use so a replayed URL or header token cannot open a second viewer", async () => {
    const server = new LocalWsServer();
    servers.push(server);
    const hub = new StubFrameHub(makeFrame());
    const ticket = await server.issueTicket({
      sessionID: "session-1",
      viewerId: "viewer-1",
      hub: hub as unknown as FrameHub,
    });
    const port = new URL(ticket.url).port;

    const first = new WsHarness(ticket.url);
    harnesses.push(first);
    await first.opened;
    expect(JSON.parse((await first.next()).data.toString("utf8")).type).toBe("init");

    // Replays while the first viewer is still connected.
    const replay = new WsHarness(ticket.url);
    harnesses.push(replay);
    await expect(replay.opened).rejects.toThrow(/401/);
    const replayHeader = new WsHarness(`ws://127.0.0.1:${port}/`, {
      headers: { "x-android-panel-token": ticket.token },
    });
    harnesses.push(replayHeader);
    await expect(replayHeader.opened).rejects.toThrow(/401/);
    expect(hub.addedViewers).toEqual(["viewer-1"]);

    // And after it disconnects.
    first.close();
    await first.waitClose();
    const afterClose = new WsHarness(ticket.url);
    harnesses.push(afterClose);
    await expect(afterClose.opened).rejects.toThrow(/401/);

    // A freshly issued ticket for the same viewer connects.
    const fresh = await server.issueTicket({
      sessionID: "session-1",
      viewerId: "viewer-1",
      hub: hub as unknown as FrameHub,
    });
    expect(fresh.token).not.toBe(ticket.token);
    const again = new WsHarness(fresh.url);
    harnesses.push(again);
    await again.opened;
    expect(JSON.parse((await again.next()).data.toString("utf8")).type).toBe("init");
  });

  it("rejects new tickets after close", async () => {
    const server = new LocalWsServer();
    const hub = new StubFrameHub();
    await server.close();
    await expect(
      server.issueTicket({
        sessionID: "session-1",
        viewerId: "viewer-1",
        hub: hub as unknown as FrameHub,
      }),
    ).rejects.toMatchObject({ code: "COMMAND_FAILED" });
  });
});

// ---------------------------------------------------------------------------
// BridgeRegistry
// ---------------------------------------------------------------------------

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("BridgeRegistry", () => {
  const registries: BridgeRegistry[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const registry of registries.splice(0)) {
      try {
        registry.dispose();
      } catch {
        // Ignore dispose errors.
      }
    }
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("exports the documented bridge limits and TTL constants", () => {
    expect(BRIDGE_TTL_MS).toBe(20_000);
    expect(BRIDGE_MAX_BLOB_BYTES).toBe(48 * 1024 * 1024);
    expect(BRIDGE_BLOB_TTL_MS).toBe(5 * 60_000);
    expect(BRIDGE_BLOB_CHUNK_MAX_BYTES).toBe(512 * 1024);
  });

  it("registers, heartbeats, lists and unregisters bridges", async () => {
    const registry = new BridgeRegistry({ bridgeTtlMs: 5000, sweepIntervalMs: 10_000 });
    registries.push(registry);

    const reg = registry.register({
      bridgeId: "bridge-1",
      platform: "darwin",
      sessionIDs: ["session-1"],
      tools: { adb: { path: "/usr/bin/adb" } },
      devices: [
        { id: "desktop:bridge-1:SER123456" },
        { id: "desktop:bridge-1:emulator-5554" },
        "not-an-object",
        null,
        [],
      ],
      avds: [{ id: "desktop:bridge-1:avd:Pixel_8_API_35", name: "Pixel_8_API_35" }],
    });
    expect(reg.bridgeId).toBe("bridge-1");
    expect(reg.bridgeToken).toMatch(/^[0-9a-f]{64}$/);
    expect(reg.expiresInMs).toBe(5000);
    expect(registry.listDevices().map((d) => d.id)).toEqual([
      "desktop:bridge-1:SER123456",
      "desktop:bridge-1:emulator-5554",
    ]);
    expect(registry.listAvds()).toHaveLength(1);
    expect(registry.listAvds()[0].name).toBe("Pixel_8_API_35");

    const hb = registry.heartbeat({
      bridgeId: "bridge-1",
      bridgeToken: reg.bridgeToken,
      sessionIDs: ["session-2"],
      devices: [{ id: "d2" }],
      avds: [],
    });
    expect(hb).toEqual({ ok: true, expiresInMs: 5000 });
    expect(registry.listDevices().map((d) => d.id)).toEqual(["d2"]);
    expect(registry.listAvds()).toEqual([]);

    // Heartbeat without update fields preserves the registered lists.
    expect(registry.heartbeat({ bridgeId: "bridge-1", bridgeToken: reg.bridgeToken })).toEqual({
      ok: true,
      expiresInMs: 5000,
    });
    expect(registry.listDevices().map((d) => d.id)).toEqual(["d2"]);

    expect(() => registry.register({ bridgeId: "", platform: "linux" })).toThrowError(
      expect.objectContaining({ code: "INVALID_ARGUMENT" }),
    );

    registry.unregister("bridge-1", reg.bridgeToken);
    expect(registry.listDevices()).toEqual([]);
    expect(() => registry.unregister("bridge-1", reg.bridgeToken)).toThrowError(
      expect.objectContaining({ code: "BRIDGE_UNAUTHORIZED" }),
    );
    await expect(
      registry.dispatchCommand("bridge-1", { sessionID: "session-1", op: "tap", args: {}, deadlineMs: 2000 }),
    ).rejects.toMatchObject({ code: "BRIDGE_OFFLINE" });
  });

  it("re-registering a bridgeId invalidates the old bridge and fails its pending commands", async () => {
    const registry = new BridgeRegistry({ bridgeTtlMs: 5000, sweepIntervalMs: 10_000 });
    registries.push(registry);
    const first = registry.register({ bridgeId: "bridge-1", platform: "linux" });
    const pending = registry.dispatchCommand("bridge-1", {
      sessionID: "session-1",
      op: "tap",
      args: {},
      deadlineMs: 5000,
    });
    // Only the current holder (who presents its token) may re-register a live bridgeId.
    const second = registry.register({
      bridgeId: "bridge-1",
      platform: "linux",
      bridgeToken: first.bridgeToken,
    });
    expect(second.bridgeToken).not.toBe(first.bridgeToken);
    await expect(pending).rejects.toMatchObject({
      code: "BRIDGE_OFFLINE",
      mayHaveExecuted: false,
    });
    expect(() =>
      registry.heartbeat({ bridgeId: "bridge-1", bridgeToken: first.bridgeToken }),
    ).toThrowError(expect.objectContaining({ code: "BRIDGE_UNAUTHORIZED" }));
    expect(registry.heartbeat({ bridgeId: "bridge-1", bridgeToken: second.bridgeToken })).toEqual({
      ok: true,
      expiresInMs: 5000,
    });
  });

  it("refuses an unauthenticated takeover of a live bridgeId and leaves the owner untouched", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const registry = new BridgeRegistry({ bridgeTtlMs: 5000, sweepIntervalMs: 10_000 });
      registries.push(registry);
      const owner = registry.register({ bridgeId: "bridge-1", platform: "linux" });
      const pending = registry.dispatchCommand<{ ok: boolean }>("bridge-1", {
        sessionID: "session-1",
        op: "tap",
        args: { x: 1, y: 2 },
        deadlineMs: 5000,
      });

      for (const bridgeToken of [undefined, "", "f".repeat(64), owner.bridgeToken.toUpperCase()]) {
        let caught: unknown;
        try {
          registry.register({
            bridgeId: "bridge-1",
            platform: "linux",
            ...(bridgeToken !== undefined ? { bridgeToken } : {}),
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toMatchObject({
          code: "BRIDGE_UNAUTHORIZED",
          details: { bridgeId: "bridge-1" },
        });
        const retryAfterMs = (caught as { details: { retryAfterMs: number } }).details.retryAfterMs;
        expect(retryAfterMs).toBeGreaterThan(0);
        expect(retryAfterMs).toBeLessThanOrEqual(5001);
      }

      // The owner keeps its token and its queued command still completes.
      expect(registry.heartbeat({ bridgeId: "bridge-1", bridgeToken: owner.bridgeToken })).toEqual({
        ok: true,
        expiresInMs: 5000,
      });
      const polled = await registry.pollCommand("bridge-1", owner.bridgeToken, 100);
      expect(polled.command).toMatchObject({ op: "tap", args: { x: 1, y: 2 } });
      registry.submitResult("bridge-1", owner.bridgeToken, {
        commandId: polled.command!.commandId,
        ok: true,
        result: { ok: true },
      });
      await expect(pending).resolves.toEqual({ ok: true });

      // Nothing rejected in the background along the way.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects invalid tokens with BRIDGE_UNAUTHORIZED across all authenticated operations", async () => {
    const registry = new BridgeRegistry({ bridgeTtlMs: 5000, sweepIntervalMs: 10_000 });
    registries.push(registry);
    const reg = registry.register({ bridgeId: "bridge-auth", platform: "linux" });

    const badTokens = ["", "short", "f".repeat(64), reg.bridgeToken.toUpperCase()];
    for (const badToken of badTokens) {
      expect(() =>
        registry.heartbeat({ bridgeId: "bridge-auth", bridgeToken: badToken }),
      ).toThrowError(expect.objectContaining({ code: "BRIDGE_UNAUTHORIZED" }));
      expect(() => registry.pollCommand("bridge-auth", badToken, 10)).toThrowError(
        expect.objectContaining({ code: "BRIDGE_UNAUTHORIZED" }),
      );
      expect(() => registry.unregister("bridge-auth", badToken)).toThrowError(
        expect.objectContaining({ code: "BRIDGE_UNAUTHORIZED" }),
      );
      expect(() =>
        registry.submitResult("bridge-auth", badToken, { commandId: "cmd_x", ok: true }),
      ).toThrowError(expect.objectContaining({ code: "BRIDGE_UNAUTHORIZED" }));
      await expect(
        registry.readBlobChunk("bridge-auth", badToken, "blob-1", 0, 10),
      ).rejects.toMatchObject({ code: "BRIDGE_UNAUTHORIZED" });
    }

    expect(() =>
      registry.heartbeat({ bridgeId: "missing-bridge", bridgeToken: reg.bridgeToken }),
    ).toThrowError(expect.objectContaining({ code: "BRIDGE_UNAUTHORIZED" }));
    await expect(
      registry.readBlobChunk("missing-bridge", reg.bridgeToken, "blob-1", 0, 10),
    ).rejects.toMatchObject({ code: "BRIDGE_UNAUTHORIZED" });
  });

  it("round-trips dispatchCommand, pollCommand and submitResult (success and error)", async () => {
    const registry = new BridgeRegistry({
      bridgeTtlMs: 5000,
      sweepIntervalMs: 10_000,
      defaultCommandDeadlineMs: 2000,
    });
    registries.push(registry);
    const reg = registry.register({ bridgeId: "bridge-1", platform: "linux" });

    const pending = registry.dispatchCommand<{ x: number }>("bridge-1", {
      sessionID: "session-1",
      deviceSerial: "SER123456",
      op: "tap",
      args: { x: 10, y: 20 },
      deadlineMs: 2000,
    });
    const polled = await registry.pollCommand("bridge-1", reg.bridgeToken, 100);
    expect(polled.command).not.toBeNull();
    expect(polled.command).toMatchObject({
      sessionID: "session-1",
      deviceSerial: "SER123456",
      op: "tap",
      args: { x: 10, y: 20 },
      deadlineMs: 2000,
    });
    expect(polled.command!.commandId).toMatch(/^cmd_/);

    expect(
      registry.submitResult("bridge-1", reg.bridgeToken, {
        commandId: polled.command!.commandId,
        ok: true,
        result: { x: 10 },
      }),
    ).toEqual({ ok: true });
    await expect(pending).resolves.toEqual({ x: 10 });

    // Duplicate / unknown results are accepted as no-ops.
    expect(
      registry.submitResult("bridge-1", reg.bridgeToken, {
        commandId: polled.command!.commandId,
        ok: true,
        result: { x: 11 },
      }),
    ).toEqual({ ok: true });
    expect(
      registry.submitResult("bridge-1", reg.bridgeToken, {
        commandId: "cmd_unknown",
        ok: true,
      }),
    ).toEqual({ ok: true });

    // Error result maps to AndroidPanelError and honors explicit mayHaveExecuted.
    const pendingErr = registry.dispatchCommand("bridge-1", {
      sessionID: "session-1",
      op: "shell",
      args: { command: "ls" },
      deadlineMs: 2000,
    });
    const polledErr = await registry.pollCommand("bridge-1", reg.bridgeToken, 100);
    registry.submitResult("bridge-1", reg.bridgeToken, {
      commandId: polledErr.command!.commandId,
      ok: false,
      error: { code: "DEVICE_BUSY", message: "Agent is busy", mayHaveExecuted: true },
    });
    await expect(pendingErr).rejects.toMatchObject({
      code: "DEVICE_BUSY",
      message: "Agent is busy",
      mayHaveExecuted: true,
    });

    // Error result without mayHaveExecuted falls back to delivery state (true here).
    const pendingErr2 = registry.dispatchCommand("bridge-1", {
      sessionID: "session-1",
      op: "shell",
      args: {},
      deadlineMs: 2000,
    });
    const polledErr2 = await registry.pollCommand("bridge-1", reg.bridgeToken, 100);
    registry.submitResult("bridge-1", reg.bridgeToken, {
      commandId: polledErr2.command!.commandId,
      ok: false,
      error: { code: "COMMAND_FAILED", message: "failed" },
    });
    await expect(pendingErr2).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: "failed",
      mayHaveExecuted: true,
    });

    // Long-poll waiter wakes when a command is dispatched.
    const waiter = registry.pollCommand("bridge-1", reg.bridgeToken, 2000);
    const dispatched = registry.dispatchCommand<number>("bridge-1", {
      sessionID: "session-2",
      op: "getState",
      args: {},
      deadlineMs: 2000,
    });
    const woken = await waiter;
    expect(woken.command).toMatchObject({ op: "getState", sessionID: "session-2" });
    registry.submitResult("bridge-1", reg.bridgeToken, {
      commandId: woken.command!.commandId,
      ok: true,
      result: 7,
    });
    await expect(dispatched).resolves.toBe(7);

    // Poll timeout and zero-wait polls return a null command.
    expect(await registry.pollCommand("bridge-1", reg.bridgeToken, 25)).toEqual({ command: null });
    expect(await registry.pollCommand("bridge-1", reg.bridgeToken, 0)).toEqual({ command: null });

    // Abort signal rejects an in-flight poll.
    const pollAbort = new AbortController();
    const abortedPoll = registry.pollCommand("bridge-1", reg.bridgeToken, 5000, pollAbort.signal);
    pollAbort.abort();
    await expect(abortedPoll).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      registry.pollCommand("bridge-1", reg.bridgeToken, 100, preAborted.signal),
    ).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
  });

  it("reports mayHaveExecuted based on delivery for aborts and timeouts", async () => {
    const registry = new BridgeRegistry({
      bridgeTtlMs: 5000,
      sweepIntervalMs: 10_000,
      defaultCommandDeadlineMs: 150,
    });
    registries.push(registry);
    const reg = registry.register({ bridgeId: "bridge-1", platform: "linux" });

    // Abort before delivery: mayHaveExecuted false and command removed from queue.
    const abortBefore = new AbortController();
    const pendingBefore = registry.dispatchCommand(
      "bridge-1",
      { sessionID: "session-1", op: "tap", args: {}, deadlineMs: 2000 },
      abortBefore.signal,
    );
    abortBefore.abort();
    await expect(pendingBefore).rejects.toMatchObject({
      code: "OPERATION_CANCELLED",
      mayHaveExecuted: false,
    });
    expect(await registry.pollCommand("bridge-1", reg.bridgeToken, 0)).toEqual({ command: null });

    // Abort after delivery: mayHaveExecuted true.
    const abortAfter = new AbortController();
    const pendingAfter = registry.dispatchCommand(
      "bridge-1",
      { sessionID: "session-1", op: "tap", args: {}, deadlineMs: 2000 },
      abortAfter.signal,
    );
    const delivered = await registry.pollCommand("bridge-1", reg.bridgeToken, 100);
    expect(delivered.command?.op).toBe("tap");
    abortAfter.abort();
    await expect(pendingAfter).rejects.toMatchObject({
      code: "OPERATION_CANCELLED",
      mayHaveExecuted: true,
    });

    // Pre-aborted dispatch signal rejects immediately without queueing.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      registry.dispatchCommand("bridge-1", { sessionID: "session-1", op: "tap", args: {}, deadlineMs: 2000 }, preAborted.signal),
    ).rejects.toMatchObject({ code: "OPERATION_CANCELLED", mayHaveExecuted: false });
    expect(await registry.pollCommand("bridge-1", reg.bridgeToken, 0)).toEqual({ command: null });

    // Timeout before delivery.
    const timeoutBefore = registry.dispatchCommand("bridge-1", {
      sessionID: "session-1",
      op: "slow",
      args: {},
      deadlineMs: 40,
    });
    await expect(timeoutBefore).rejects.toMatchObject({
      code: "OPERATION_TIMEOUT",
      mayHaveExecuted: false,
    });
    expect(await registry.pollCommand("bridge-1", reg.bridgeToken, 0)).toEqual({ command: null });

    // Timeout after delivery.
    const timeoutAfter = registry.dispatchCommand("bridge-1", {
      sessionID: "session-1",
      op: "slow2",
      args: {},
      deadlineMs: 80,
    });
    const deliveredSlow = await registry.pollCommand("bridge-1", reg.bridgeToken, 100);
    expect(deliveredSlow.command?.op).toBe("slow2");
    await expect(timeoutAfter).rejects.toMatchObject({
      code: "OPERATION_TIMEOUT",
      mayHaveExecuted: true,
    });
  });

  it("stages blobs, streams chunks with size limits and expires blobs", async () => {
    const registry = new BridgeRegistry({
      bridgeTtlMs: 5000,
      sweepIntervalMs: 10_000,
      blobTtlMs: 5000,
    });
    registries.push(registry);
    const reg = registry.register({ bridgeId: "bridge-1", platform: "linux" });
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "android-panel-bridge-blob-"));
    tempDirs.push(tempDir);

    const payload = Buffer.alloc(BRIDGE_BLOB_CHUNK_MAX_BYTES + 1234);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
    const filePath = path.join(tempDir, "app-debug.apk");
    await fs.writeFile(filePath, payload);

    const staged = await registry.stageBlob(filePath);
    expect(staged.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(staged.size).toBe(payload.length);
    expect(staged.filename).toBe("app-debug.apk");

    // Requested length larger than the chunk cap is clamped to 512 KiB.
    const chunk1 = await registry.readBlobChunk(
      "bridge-1",
      reg.bridgeToken,
      staged.id,
      0,
      10_000_000,
    );
    expect(chunk1.totalSize).toBe(payload.length);
    expect(chunk1.eof).toBe(false);
    const bytes1 = Buffer.from(chunk1.dataBase64, "base64");
    expect(bytes1.length).toBe(BRIDGE_BLOB_CHUNK_MAX_BYTES);
    expect(bytes1.equals(payload.subarray(0, BRIDGE_BLOB_CHUNK_MAX_BYTES))).toBe(true);

    const chunk2 = await registry.readBlobChunk(
      "bridge-1",
      reg.bridgeToken,
      staged.id,
      BRIDGE_BLOB_CHUNK_MAX_BYTES,
      10_000_000,
    );
    expect(chunk2.totalSize).toBe(payload.length);
    expect(chunk2.eof).toBe(true);
    const bytes2 = Buffer.from(chunk2.dataBase64, "base64");
    expect(bytes2.length).toBe(1234);
    expect(bytes2.equals(payload.subarray(BRIDGE_BLOB_CHUNK_MAX_BYTES))).toBe(true);

    // Reading at/past EOF returns empty data with eof: true.
    expect(
      await registry.readBlobChunk("bridge-1", reg.bridgeToken, staged.id, payload.length, 1024),
    ).toEqual({ dataBase64: "", eof: true, totalSize: payload.length });
    expect(
      await registry.readBlobChunk("bridge-1", reg.bridgeToken, staged.id, payload.length + 50, 1024),
    ).toEqual({ dataBase64: "", eof: true, totalSize: payload.length });

    // Invalid offsets/lengths and unknown blobs.
    await expect(
      registry.readBlobChunk("bridge-1", reg.bridgeToken, staged.id, -1, 10),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      registry.readBlobChunk("bridge-1", reg.bridgeToken, staged.id, 0, 0),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      registry.readBlobChunk("bridge-1", reg.bridgeToken, staged.id, NaN, 10),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      registry.readBlobChunk("bridge-1", reg.bridgeToken, staged.id, 0, NaN),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      registry.readBlobChunk("bridge-1", reg.bridgeToken, "missing-blob", 0, 10),
    ).rejects.toMatchObject({ code: "APK_NOT_FOUND" });

    // Missing files and directories are rejected at staging.
    await expect(registry.stageBlob(path.join(tempDir, "missing.apk"))).rejects.toMatchObject({
      code: "APK_NOT_FOUND",
    });
    await expect(registry.stageBlob(tempDir)).rejects.toMatchObject({ code: "APK_NOT_FOUND" });

    // Caller-provided maxBytes below the hard 48 MiB cap is enforced.
    await expect(registry.stageBlob(filePath, 100)).rejects.toMatchObject({
      code: "APK_TOO_LARGE_FOR_BRIDGE",
    });

    // Hard 48 MiB cap (sparse file so this stays fast and small on disk).
    const bigPath = path.join(tempDir, "huge.apk");
    const bigHandle = await fs.open(bigPath, "w");
    try {
      await bigHandle.truncate(BRIDGE_MAX_BLOB_BYTES + 1);
    } finally {
      await bigHandle.close();
    }
    await expect(registry.stageBlob(bigPath)).rejects.toMatchObject({
      code: "APK_TOO_LARGE_FOR_BRIDGE",
    });

    // Backing file removed after staging -> APK_NOT_FOUND on read.
    const smallPath = path.join(tempDir, "small.apk");
    await fs.writeFile(smallPath, Buffer.from("small-apk-bytes"));
    const smallStaged = await registry.stageBlob(smallPath);
    await fs.unlink(smallPath);
    await expect(
      registry.readBlobChunk("bridge-1", reg.bridgeToken, smallStaged.id, 0, 100),
    ).rejects.toMatchObject({ code: "APK_NOT_FOUND" });

    // Blob TTL expiry.
    const expiryRegistry = new BridgeRegistry({
      bridgeTtlMs: 5000,
      sweepIntervalMs: 10_000,
      blobTtlMs: 30,
    });
    registries.push(expiryRegistry);
    const expReg = expiryRegistry.register({ bridgeId: "bridge-exp", platform: "linux" });
    const expPath = path.join(tempDir, "exp.apk");
    await fs.writeFile(expPath, Buffer.from("expiring"));
    const expStaged = await expiryRegistry.stageBlob(expPath);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect(
      expiryRegistry.readBlobChunk("bridge-exp", expReg.bridgeToken, expStaged.id, 0, 100),
    ).rejects.toMatchObject({ code: "APK_NOT_FOUND" });
  });

  it("expires bridges after TTL, rejects pending commands/waiters and fires expiry callbacks", async () => {
    const registry = new BridgeRegistry({ bridgeTtlMs: 60, sweepIntervalMs: 15 });
    registries.push(registry);
    const expiredIds: string[] = [];
    const unsubscribe = registry.onBridgeExpired((id) => expiredIds.push(id));
    const throwingUnsubscribe = registry.onBridgeExpired(() => {
      throw new Error("callback failure");
    });

    const regA = registry.register({ bridgeId: "bridge-a", platform: "linux" });
    const pending = registry.dispatchCommand("bridge-a", {
      sessionID: "session-1",
      op: "tap",
      args: {},
      deadlineMs: 5000,
    });
    const regB = registry.register({ bridgeId: "bridge-b", platform: "linux" });
    const waiter = registry.pollCommand("bridge-b", regB.bridgeToken, 5000);

    await expect(pending).rejects.toMatchObject({
      code: "BRIDGE_OFFLINE",
      mayHaveExecuted: false,
    });
    await expect(waiter).rejects.toMatchObject({ code: "BRIDGE_OFFLINE" });
    await waitFor(() => expiredIds.includes("bridge-a") && expiredIds.includes("bridge-b"));
    expect([...expiredIds].sort()).toEqual(["bridge-a", "bridge-b"]);

    // Expired bridge credentials are gone.
    expect(() =>
      registry.heartbeat({ bridgeId: "bridge-a", bridgeToken: regA.bridgeToken }),
    ).toThrowError(expect.objectContaining({ code: "BRIDGE_UNAUTHORIZED" }));
    await expect(
      registry.dispatchCommand("bridge-a", { sessionID: "session-1", op: "tap", args: {}, deadlineMs: 2000 }),
    ).rejects.toMatchObject({ code: "BRIDGE_OFFLINE" });

    // Unsubscribing removes the callback.
    unsubscribe();
    throwingUnsubscribe();
    const regC = registry.register({ bridgeId: "bridge-c", platform: "linux" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(() =>
      registry.heartbeat({ bridgeId: "bridge-c", bridgeToken: regC.bridgeToken }),
    ).toThrowError(expect.objectContaining({ code: "BRIDGE_UNAUTHORIZED" }));
    expect([...expiredIds].sort()).toEqual(["bridge-a", "bridge-b"]);
  });

  it("extends bridge expiry on heartbeat", async () => {
    const registry = new BridgeRegistry({ bridgeTtlMs: 100, sweepIntervalMs: 20 });
    registries.push(registry);
    const reg = registry.register({ bridgeId: "bridge-hb", platform: "linux" });

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(registry.heartbeat({ bridgeId: "bridge-hb", bridgeToken: reg.bridgeToken })).toEqual({
      ok: true,
      expiresInMs: 100,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(registry.heartbeat({ bridgeId: "bridge-hb", bridgeToken: reg.bridgeToken })).toEqual({
      ok: true,
      expiresInMs: 100,
    });
    await new Promise((resolve) => setTimeout(resolve, 130));
    expect(() =>
      registry.heartbeat({ bridgeId: "bridge-hb", bridgeToken: reg.bridgeToken }),
    ).toThrowError(expect.objectContaining({ code: "BRIDGE_UNAUTHORIZED" }));
  });

  it("dispose rejects pending commands and poll waiters with BRIDGE_OFFLINE", async () => {
    const registry = new BridgeRegistry({ bridgeTtlMs: 5000, sweepIntervalMs: 10_000 });
    const reg = registry.register({ bridgeId: "bridge-1", platform: "linux" });
    const pending = registry.dispatchCommand("bridge-1", {
      sessionID: "session-1",
      op: "tap",
      args: {},
      deadlineMs: 5000,
    });
    const reg2 = registry.register({ bridgeId: "bridge-2", platform: "linux" });
    const waiter = registry.pollCommand("bridge-2", reg2.bridgeToken, 5000);

    registry.dispose();
    await expect(pending).rejects.toMatchObject({ code: "BRIDGE_OFFLINE", mayHaveExecuted: false });
    await expect(waiter).rejects.toMatchObject({ code: "BRIDGE_OFFLINE" });
    await expect(
      registry.dispatchCommand("bridge-1", { sessionID: "session-1", op: "tap", args: {}, deadlineMs: 2000 }),
    ).rejects.toMatchObject({ code: "BRIDGE_OFFLINE" });
    expect(() =>
      registry.heartbeat({ bridgeId: "bridge-1", bridgeToken: reg.bridgeToken }),
    ).toThrowError(expect.objectContaining({ code: "BRIDGE_UNAUTHORIZED" }));
    expect(() => registry.dispose()).not.toThrow();
  });
});
