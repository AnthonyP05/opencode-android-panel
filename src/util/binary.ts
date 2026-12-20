export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const MAX_IMAGE_DIMENSION = 8192;
const MAX_JPEG_FRAME_BYTES = 8 * 1024 * 1024;
const JPEG_SOI = Buffer.from([0xff, 0xd8]);

/**
 * Locate the PNG signature (stripping any prepended device warnings / noise),
 * validate the IHDR chunk, and return the PNG bytes plus dimensions.
 */
export function extractPng(buf: Buffer): { png: Buffer; width: number; height: number } | null {
  const start = buf.indexOf(PNG_SIGNATURE);
  if (start < 0) return null;
  // signature (8) + chunk length (4) + "IHDR" (4) + width (4) + height (4)
  if (start + 24 > buf.length) return null;

  const chunkLength = buf.readUInt32BE(start + 8);
  const chunkType = buf.toString("ascii", start + 12, start + 16);
  if (chunkLength !== 13 || chunkType !== "IHDR") return null;

  const width = buf.readUInt32BE(start + 16);
  const height = buf.readUInt32BE(start + 20);
  if (width <= 0 || height <= 0 || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    return null;
  }

  const png = Buffer.from(buf.subarray(start));
  return { png, width, height };
}

/**
 * Parse the raw output of Android's `screencap` (without `-p`).
 * Supports both the 16-byte header (width, height, format, colorSpace) and the
 * legacy 12-byte header (width, height, format), all little-endian uint32.
 */
export function parseRawScreencap(
  buf: Buffer,
): { width: number; height: number; format: number; rgba: Buffer } | null {
  if (buf.length >= 16) {
    const width = buf.readUInt32LE(0);
    const height = buf.readUInt32LE(4);
    const format = buf.readUInt32LE(8);
    if (isValidRawHeader(width, height, format) && buf.length === 16 + width * height * 4) {
      return { width, height, format, rgba: buf.subarray(16) };
    }
  }
  if (buf.length >= 12) {
    const width = buf.readUInt32LE(0);
    const height = buf.readUInt32LE(4);
    const format = buf.readUInt32LE(8);
    if (isValidRawHeader(width, height, format) && buf.length === 12 + width * height * 4) {
      return { width, height, format, rgba: buf.subarray(12) };
    }
  }
  return null;
}

function isValidRawHeader(width: number, height: number, format: number): boolean {
  if (format !== 1) return false; // PixelFormat.RGBA_8888
  if (width <= 0 || height <= 0) return false;
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) return false;
  return true;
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
