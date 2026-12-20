export interface H264ToMjpegOptions {
  fps: number;
  width: number;
  quality: number;
}

export interface RawRgbaToMjpegOptions {
  inWidth: number;
  inHeight: number;
  outWidth: number;
  quality: number;
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function evenRound(value: number): number {
  return Math.round(value / 2) * 2;
}

/**
 * ffmpeg arguments for decoding an H.264 Annex-B stream on stdin and emitting
 * MJPEG frames to stdout.
 */
export function buildH264ToMjpegArgs(opts: H264ToMjpegOptions): string[] {
  const fps = clampInt(opts.fps, 1, 60, 15);
  const width = Math.max(2, evenRound(Number.isFinite(opts.width) && opts.width > 0 ? opts.width : 540));
  const quality = clampInt(opts.quality, 2, 31, 5);
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-fflags",
    "nobuffer",
    "-flags",
    "low_delay",
    "-probesize",
    "4096",
    "-analyzeduration",
    "0",
    "-f",
    "h264",
    "-i",
    "pipe:0",
    "-an",
    "-vf",
    `fps=${fps},scale=${width}:-2:flags=fast_bilinear`,
    "-c:v",
    "mjpeg",
    "-q:v",
    String(quality),
    "-f",
    "image2pipe",
    "pipe:1",
  ];
}

/**
 * ffmpeg arguments for reading raw RGBA_8888 frames from stdin and emitting
 * MJPEG frames to stdout. Input dimensions must be exact (not rounded).
 */
export function buildRawRgbaToMjpegArgs(opts: RawRgbaToMjpegOptions): string[] {
  const inWidth = clampInt(opts.inWidth, 1, 20000, 1080);
  const inHeight = clampInt(opts.inHeight, 1, 20000, 1920);
  const outWidth = Math.max(2, evenRound(Number.isFinite(opts.outWidth) && opts.outWidth > 0 ? opts.outWidth : 540));
  const quality = clampInt(opts.quality, 2, 31, 5);
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "rawvideo",
    "-pixel_format",
    "rgba",
    "-video_size",
    `${inWidth}x${inHeight}`,
    "-i",
    "pipe:0",
    "-an",
    "-vf",
    `scale=${outWidth}:-2:flags=fast_bilinear`,
    "-c:v",
    "mjpeg",
    "-q:v",
    String(quality),
    "-f",
    "image2pipe",
    "pipe:1",
  ];
}

/**
 * Computes an even, mirror-sized output preserving the device aspect ratio for
 * both portrait and landscape displays. Both dimensions are kept >= 240 and even.
 */
export function computeEvenMirrorSize(
  deviceWidth: number,
  deviceHeight: number,
  maxWidth: number,
): { width: number; height: number } {
  const dw = Number.isFinite(deviceWidth) && deviceWidth > 0 ? deviceWidth : 1080;
  const dh = Number.isFinite(deviceHeight) && deviceHeight > 0 ? deviceHeight : 1920;
  const maxW = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : 540;

  const ensureEven = (value: number): number => Math.max(240, evenRound(value));

  const width = ensureEven(Math.min(dw, maxW));
  const height = ensureEven((width * dh) / dw);

  return { width, height };
}

export const MJPEG_MAX_FRAME_BYTES = 8 * 1024 * 1024;

/**
 * Incremental MJPEG frame extractor. Parses JPEG markers, handles byte-stuffed
 * entropy data (FF 00), restart markers (FF D0-D7), fill bytes, and multiple
 * concatenated JPEGs in a single chunk. Incomplete or oversized frames (> maxBytes)
 * are discarded without unbounded buffering.
 */
export class MjpegFrameExtractor {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxBytes: number;

  constructor(maxBytes: number = MJPEG_MAX_FRAME_BYTES) {
    this.maxBytes = typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MJPEG_MAX_FRAME_BYTES;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }

  get pendingBytes(): number {
    return this.buffer.length;
  }

  push(chunk: Buffer): Buffer[] {
    if (!chunk || chunk.length === 0) return [];
    const combined =
      this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const frames: Buffer[] = [];
    let offset = 0;
    const len = combined.length;

    while (offset < len) {
      const start = findSoi(combined, offset);
      if (start === -1) {
        // Keep a trailing 0xFF since it may be the first byte of an SOI split across chunks.
        offset = len > 0 && combined[len - 1] === 0xff ? len - 1 : len;
        break;
      }
      offset = start;
      const end = findFrameEnd(combined, offset);
      if (end === -1) break;
      frames.push(Buffer.from(combined.subarray(offset, end)));
      offset = end;
    }

    let remainder = offset < len ? combined.subarray(offset) : Buffer.alloc(0);
    if (remainder.length > this.maxBytes) {
      // Oversized/incomplete frame: drop it and resync on the next SOI if one exists.
      const next = findSoi(remainder, 2);
      remainder = next === -1 ? Buffer.alloc(0) : remainder.subarray(next);
      if (remainder.length > this.maxBytes) remainder = Buffer.alloc(0);
    }
    this.buffer = remainder.length === 0 ? Buffer.alloc(0) : Buffer.from(remainder);

    return frames;
  }
}

function findSoi(buf: Buffer, from: number): number {
  for (let i = from; i + 1 < buf.length; i++) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd8) return i;
  }
  return -1;
}

/**
 * Given a buffer starting at SOI (FF D8), returns the exclusive end offset of the
 * complete JPEG frame (right after EOI FF D9) or -1 if more data is needed/invalid.
 */
function findFrameEnd(buf: Buffer, start: number): number {
  const len = buf.length;
  let pos = start + 2;
  let inScan = false;

  while (pos < len) {
    if (!inScan) {
      // Header marker parsing.
      while (pos < len && buf[pos] !== 0xff) pos++;
      if (pos + 1 >= len) return -1;
      // Skip fill FF bytes.
      while (pos + 1 < len && buf[pos] === 0xff && buf[pos + 1] === 0xff) pos++;
      if (pos + 1 >= len) return -1;
      if (buf[pos] !== 0xff) {
        pos++;
        continue;
      }
      const marker = buf[pos + 1];
      pos += 2;
      if (marker === 0x00) continue;
      if (marker === 0xd9) return pos; // EOI before any scan
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone markers
      if (marker === 0xd8) continue; // nested SOI (unexpected)
      if (pos + 2 > len) return -1;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2) return -1;
      if (pos + segLen > len) return -1;
      pos += segLen;
      if (marker === 0xda) inScan = true; // SOS -> entropy-coded data follows
      continue;
    }

    // Entropy-coded scan data.
    if (buf[pos] !== 0xff) {
      pos++;
      continue;
    }
    if (pos + 1 >= len) return -1;
    const next = buf[pos + 1];
    if (next === 0x00) {
      // Byte stuffing (literal 0xFF in entropy data).
      pos += 2;
      continue;
    }
    if (next === 0xff) {
      // Fill byte.
      pos += 1;
      continue;
    }
    if (next >= 0xd0 && next <= 0xd7) {
      // Restart marker.
      pos += 2;
      continue;
    }
    if (next === 0xd9) {
      return pos + 2;
    }
    if (next === 0x01) {
      pos += 2;
      continue;
    }
    // Another marker inside scan (e.g. progressive SOS or DNL): skip its segment.
    if (pos + 4 > len) return -1;
    const segLen = buf.readUInt16BE(pos + 2);
    if (segLen < 2) return -1;
    if (pos + 2 + segLen > len) return -1;
    pos += 2 + segLen;
  }
  return -1;
}

/**
 * Reads width/height from a JPEG SOF marker. Returns null when the buffer is not
 * a JPEG or has no valid SOF segment.
 */
export function readJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (!buf || buf.length < 4) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;

  let pos = 2;
  while (pos + 1 < buf.length) {
    if (buf[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < buf.length && buf[pos] === 0xff) pos++;
    if (pos >= buf.length) return null;
    const marker = buf[pos];
    pos++;

    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (pos + 2 > buf.length) return null;
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2) return null;

    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segLen < 7 || pos + segLen > buf.length) return null;
      const height = buf.readUInt16BE(pos + 3);
      const width = buf.readUInt16BE(pos + 5);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    pos += segLen;
  }
  return null;
}
