export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const MAX_IMAGE_DIMENSION = 8192;
const MAX_JPEG_FRAME_BYTES = 8 * 1024 * 1024;
const JPEG_SOI = Buffer.from([0xff, 0xd8]);

const PNG_CHUNK_IHDR = 0x49484452; // "IHDR"
const PNG_CHUNK_IEND = 0x49454e44; // "IEND"
const PNG_MAX_CHUNK_LENGTH = 0x7fffffff; // PNG spec: chunk length <= 2^31 - 1

function isPngChunkTypeByte(byte: number): boolean {
  return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
}

/**
 * Locate the PNG signature (stripping any prepended device warnings / noise),
 * validate the IHDR chunk, then walk every chunk (`length`, `type`, data, CRC)
 * up to and including `IEND`. Truncated streams (a chunk running past the end
 * of the buffer, or no `IEND`) are rejected, and trailing bytes after `IEND`
 * are dropped so the returned PNG is exactly one well-formed image.
 */
export function extractPng(buf: Buffer): { png: Buffer; width: number; height: number } | null {
  const start = buf.indexOf(PNG_SIGNATURE);
  if (start < 0) return null;
  // signature (8) + IHDR chunk (length 4 + type 4 + data 13 + CRC 4)
  if (start + 8 + 25 > buf.length) return null;

  const ihdrLength = buf.readUInt32BE(start + 8);
  const ihdrType = buf.readUInt32BE(start + 12);
  if (ihdrLength !== 13 || ihdrType !== PNG_CHUNK_IHDR) return null;

  const width = buf.readUInt32BE(start + 16);
  const height = buf.readUInt32BE(start + 20);
  if (width <= 0 || height <= 0 || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    return null;
  }

  let off = start + 8;
  for (;;) {
    // Each chunk is length (4) + type (4) + data (len) + CRC (4).
    if (off + 12 > buf.length) return null;
    const len = buf.readUInt32BE(off);
    if (len > PNG_MAX_CHUNK_LENGTH) return null;
    for (let i = 4; i < 8; i += 1) {
      if (!isPngChunkTypeByte(buf[off + i] as number)) return null;
    }
    const type = buf.readUInt32BE(off + 4);
    const next = off + 12 + len;
    if (next > buf.length) return null;
    if (type === PNG_CHUNK_IEND) {
      return { png: Buffer.from(buf.subarray(start, next)), width, height };
    }
    off = next;
  }
}

/** Bytes per pixel for the Android `PixelFormat` values `screencap` can emit that we decode. */
const RAW_SCREENCAP_BYTES_PER_PIXEL: Readonly<Record<number, number>> = Object.freeze({
  1: 4, // RGBA_8888
  2: 4, // RGBX_8888
  3: 3, // RGB_888
  4: 2, // RGB_565
  5: 4, // BGRA_8888
});

/** Leading text (e.g. multi-display warnings) is only searched for in this many bytes. */
const RAW_SCREENCAP_MAX_PREFIX_BYTES = 1024;

function rawPixelsToRgba(pixels: Buffer, format: number, pixelCount: number): Buffer {
  if (format === 1) return pixels;
  const out = Buffer.allocUnsafe(pixelCount * 4);
  switch (format) {
    case 2: {
      // RGBX_8888: the X byte is undefined; force opaque alpha.
      pixels.copy(out, 0, 0, pixelCount * 4);
      for (let i = 3; i < out.length; i += 4) out[i] = 0xff;
      return out;
    }
    case 3: {
      for (let p = 0, s = 0, d = 0; p < pixelCount; p += 1, s += 3, d += 4) {
        out[d] = pixels[s] as number;
        out[d + 1] = pixels[s + 1] as number;
        out[d + 2] = pixels[s + 2] as number;
        out[d + 3] = 0xff;
      }
      return out;
    }
    case 4: {
      // RGB_565, little-endian 16-bit words.
      for (let p = 0, s = 0, d = 0; p < pixelCount; p += 1, s += 2, d += 4) {
        const v = (pixels[s] as number) | ((pixels[s + 1] as number) << 8);
        const r = (v >> 11) & 0x1f;
        const g = (v >> 5) & 0x3f;
        const b = v & 0x1f;
        out[d] = (r << 3) | (r >> 2);
        out[d + 1] = (g << 2) | (g >> 4);
        out[d + 2] = (b << 3) | (b >> 2);
        out[d + 3] = 0xff;
      }
      return out;
    }
    case 5: {
      // BGRA_8888: swap red and blue.
      for (let s = 0; s < pixelCount * 4; s += 4) {
        out[s] = pixels[s + 2] as number;
        out[s + 1] = pixels[s + 1] as number;
        out[s + 2] = pixels[s] as number;
        out[s + 3] = pixels[s + 3] as number;
      }
      return out;
    }
    default:
      return pixels;
  }
}

function parseRawScreencapAt(
  buf: Buffer,
  off: number,
): { width: number; height: number; format: number; rgba: Buffer } | null {
  const available = buf.length - off;
  // Prefer the modern 16-byte header (width, height, format, colorSpace), then
  // the legacy 12-byte header (width, height, format). Exact-length matching
  // disambiguates the two.
  for (const headerSize of [16, 12]) {
    if (available < headerSize) continue;
    const width = buf.readUInt32LE(off);
    const height = buf.readUInt32LE(off + 4);
    const format = buf.readUInt32LE(off + 8);
    if (width <= 0 || height <= 0) continue;
    if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) continue;
    const bpp = RAW_SCREENCAP_BYTES_PER_PIXEL[format];
    if (bpp === undefined) continue;
    const pixelCount = width * height;
    if (available !== headerSize + pixelCount * bpp) continue;
    const pixels = buf.subarray(off + headerSize);
    return { width, height, format, rgba: rawPixelsToRgba(pixels, format, pixelCount) };
  }
  return null;
}

/**
 * Parse the raw output of Android's `screencap` (without `-p`).
 *
 * Supports the 16-byte header (width, height, format, colorSpace) and the
 * legacy 12-byte header (width, height, format), all little-endian uint32.
 * `adb exec-out` merges the device's stderr into stdout, so text such as the
 * multi-display "[Warning] Multiple displays were found..." notice can precede
 * the header: offset 0 is tried first, then every offset just after a `\n`
 * within the first 1024 bytes.
 *
 * Pixel formats 1 (RGBA_8888), 2 (RGBX_8888), 3 (RGB_888), 4 (RGB_565) and
 * 5 (BGRA_8888) are accepted; `rgba` is always RGBA_8888 (zero-copy for
 * format 1) and `format` reports the original pixel format.
 */
export function parseRawScreencap(
  buf: Buffer,
): { width: number; height: number; format: number; rgba: Buffer } | null {
  const direct = parseRawScreencapAt(buf, 0);
  if (direct) return direct;
  const limit = Math.min(buf.length, RAW_SCREENCAP_MAX_PREFIX_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] !== 0x0a) continue;
    const parsed = parseRawScreencapAt(buf, i + 1);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Streaming JPEG frame extractor for concatenated MJPEG streams
 * (e.g. `ffmpeg -f image2pipe -vcodec mjpeg -`).
 *
 * Scans SOI (FF D8), walks marker segments until SOS (FF DA), then handles
 * byte stuffing (FF 00) and restart markers (FF D0..D7) until EOI (FF D9).
 * A single frame buffer is capped at 8 MiB to avoid OOM on corrupt streams.
 */
export class JpegSplitter {
  private buffer: Buffer = Buffer.alloc(0);
  private scanPos = 0;
  private state: "seek" | "marker" | "entropy" = "seek";

  push(chunk: Buffer): Buffer[] {
    if (chunk.length === 0) return [];
    this.buffer =
      this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const frames: Buffer[] = [];
    this.drain(frames);
    return frames;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
    this.scanPos = 0;
    this.state = "seek";
  }

  private drain(frames: Buffer[]): void {
    for (;;) {
      if (this.state === "seek") {
        const idx = this.buffer.indexOf(JPEG_SOI, Math.max(0, this.scanPos));
        if (idx < 0) {
          const last = this.buffer.length - 1;
          if (last >= 0 && this.buffer[last] === 0xff) {
            // Preserve a trailing 0xFF in case the SOI is split across chunks.
            this.buffer = Buffer.from([0xff]);
          } else {
            this.buffer = Buffer.alloc(0);
          }
          this.scanPos = 0;
          return;
        }
        if (idx > 0) this.buffer = Buffer.from(this.buffer.subarray(idx));
        this.scanPos = 2;
        this.state = "marker";
        continue;
      }

      if (this.buffer.length > MAX_JPEG_FRAME_BYTES) {
        this.dropCorruptFrame();
        continue;
      }

      if (this.state === "marker") {
        if (this.scanPos >= this.buffer.length) return;
        if (this.buffer[this.scanPos] !== 0xff) {
          this.dropCorruptFrame();
          continue;
        }
        if (this.scanPos + 1 >= this.buffer.length) return;
        const marker = this.buffer[this.scanPos + 1] as number;

        if (marker === 0xff) {
          // Fill byte; re-examine the second 0xFF as the marker prefix.
          this.scanPos += 1;
          continue;
        }
        if (marker === 0x00) {
          this.dropCorruptFrame();
          continue;
        }
        if (marker === 0xd8) {
          // Duplicate SOI: restart the frame here.
          this.buffer = Buffer.from(this.buffer.subarray(this.scanPos));
          this.scanPos = 2;
          this.state = "marker";
          continue;
        }
        if (marker === 0xd9) {
          const end = this.scanPos + 2;
          frames.push(Buffer.from(this.buffer.subarray(0, end)));
          this.consume(end);
          continue;
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          // Standalone marker without a length field.
          this.scanPos += 2;
          continue;
        }

        // Marker with a 2-byte big-endian length (which includes those 2 bytes).
        if (this.scanPos + 4 > this.buffer.length) return;
        const segLen = this.buffer.readUInt16BE(this.scanPos + 2);
        if (segLen < 2) {
          this.dropCorruptFrame();
          continue;
        }
        const segEnd = this.scanPos + 2 + segLen;
        if (segEnd > this.buffer.length) return;
        this.scanPos = segEnd;
        if (marker === 0xda) this.state = "entropy"; // Start of Scan
        continue;
      }

      // Entropy-coded scan data.
      const ff = this.buffer.indexOf(0xff, this.scanPos);
      if (ff < 0) {
        this.scanPos = this.buffer.length;
        return;
      }
      if (ff + 1 >= this.buffer.length) {
        this.scanPos = ff;
        return;
      }
      const next = this.buffer[ff + 1] as number;
      if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
        // Byte stuffing or restart marker.
        this.scanPos = ff + 2;
        continue;
      }
      if (next === 0xff) {
        this.scanPos = ff + 1;
        continue;
      }
      if (next === 0xd9) {
        const end = ff + 2;
        frames.push(Buffer.from(this.buffer.subarray(0, end)));
        this.consume(end);
        continue;
      }
      // Any other marker terminates the entropy-coded segment.
      this.scanPos = ff;
      this.state = "marker";
    }
  }

  private consume(end: number): void {
    if (end >= this.buffer.length) {
      this.buffer = Buffer.alloc(0);
    } else {
      this.buffer = Buffer.from(this.buffer.subarray(end));
    }
    this.scanPos = 0;
    this.state = "seek";
  }

  private dropCorruptFrame(): void {
    const next = this.buffer.indexOf(JPEG_SOI, 2);
    if (next < 0) {
      const last = this.buffer.length - 1;
      this.buffer =
        last >= 0 && this.buffer[last] === 0xff ? Buffer.from([0xff]) : Buffer.alloc(0);
      this.scanPos = 0;
      this.state = "seek";
      return;
    }
    this.buffer = Buffer.from(this.buffer.subarray(next));
    this.scanPos = 2;
    this.state = "marker";
  }
}

function isSofMarker(marker: number): boolean {
  return (
    marker === 0xc0 ||
    marker === 0xc1 ||
    marker === 0xc2 ||
    marker === 0xc3 ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

/**
 * Read width/height from the first SOF marker (SOF0/SOF2 etc.) in a JPEG.
 */
export function extractJpegDimensions(jpeg: Buffer): { width: number; height: number } | null {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let pos = 2;

  while (pos + 1 < jpeg.length) {
    while (pos < jpeg.length && jpeg[pos] !== 0xff) pos += 1;
    while (pos < jpeg.length && jpeg[pos] === 0xff) pos += 1;
    if (pos >= jpeg.length) return null;
    const marker = jpeg[pos] as number;
    pos += 1;

    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) return null;

    if (pos + 2 > jpeg.length) return null;
    const len = jpeg.readUInt16BE(pos);
    if (len < 2) return null;

    if (isSofMarker(marker)) {
      if (len < 7 || pos + 7 > jpeg.length) return null;
      const height = jpeg.readUInt16BE(pos + 3);
      const width = jpeg.readUInt16BE(pos + 5);
      if (width <= 0 || height <= 0) return null;
      return { width, height };
    }

    if (pos + len > jpeg.length) return null;
    pos += len;
  }
  return null;
}
