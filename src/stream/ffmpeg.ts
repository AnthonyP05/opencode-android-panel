export interface H264ToMjpegOptions {
  fps: number;
  width: number;
  quality: number;
  /** Optional crop applied before scaling (removes screenrecord letterbox bars). */
  crop?: { width: number; height: number; x: number; y: number };
}

/** ffmpeg rawvideo pixel formats produced by `screencap` (formats 1, 2, 5 and 4). */
export type RawScreencapPixelFormat = "rgba" | "rgb0" | "bgra" | "rgb565le";

export interface RawRgbaToMjpegOptions {
  inWidth: number;
  inHeight: number;
  outWidth: number;
  quality: number;
  /** Input pixel layout; defaults to `rgba`. */
  pixelFormat?: RawScreencapPixelFormat;
}

export interface PngToMjpegOptions {
  outWidth: number;
  quality: number;
}

const RAW_PIXEL_FORMATS: ReadonlySet<string> = new Set(["rgba", "rgb0", "bgra", "rgb565le"]);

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
 *
 * Intentionally avoids `-fflags nobuffer` (which discards probed SPS/PPS/IDR
 * packets on raw Annex-B `-f h264` in FFmpeg 6+) and `-vf fps=...` (which
 * buffers indefinitely waiting for a second frame timestamp on static screens;
 * FrameHub handles FPS throttling). Uses `-threads 1` so frame-threaded H.264
 * decoding never buffers 6-16 frames before emitting frame 0.
 */
export function buildH264ToMjpegArgs(opts: H264ToMjpegOptions): string[] {
  const width = Math.max(2, evenRound(Number.isFinite(opts.width) && opts.width > 0 ? opts.width : 540));
  const quality = clampInt(opts.quality, 2, 31, 5);
  const crop = opts.crop;
  const cropFilter =
    crop &&
    [crop.width, crop.height, crop.x, crop.y].every((v) => Number.isFinite(v) && v >= 0) &&
    crop.width >= 2 &&
    crop.height >= 2
      ? `crop=${Math.round(crop.width)}:${Math.round(crop.height)}:${Math.round(crop.x)}:${Math.round(crop.y)},`
      : "";
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-flags",
    "low_delay",
    "-threads",
    "1",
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
    `${cropFilter}scale=${width}:-2:flags=fast_bilinear`,
    "-c:v",
    "mjpeg",
    "-q:v",
    String(quality),
    "-flush_packets",
    "1",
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
  const pixelFormat =
    typeof opts.pixelFormat === "string" && RAW_PIXEL_FORMATS.has(opts.pixelFormat) ? opts.pixelFormat : "rgba";
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "rawvideo",
    "-pixel_format",
    pixelFormat,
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
 * ffmpeg arguments for transcoding PNG screenshots (`screencap -p`) on stdin into
 * scaled MJPEG frames on stdout. Used one-shot per PNG (stdin is closed after the
 * image is written) so the image2pipe demuxer never holds a frame back.
 */
export function buildPngToMjpegArgs(opts: PngToMjpegOptions): string[] {
  const outWidth = Math.max(2, evenRound(Number.isFinite(opts.outWidth) && opts.outWidth > 0 ? opts.outWidth : 540));
  const quality = clampInt(opts.quality, 2, 31, 5);
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-f",
    "image2pipe",
    "-c:v",
    "png",
    "-i",
    "pipe:0",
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
 * Rounds a screenrecord `--size` down to multiples of 16 (hardware encoders
 * reject or stall on unaligned sizes). Never returns less than 16x16.
 */
export function alignScreenrecordSize(width: number, height: number): { width: number; height: number } {
  const align = (value: number): number => {
    const v = Number.isFinite(value) && value > 0 ? Math.floor(value) : 16;
    return Math.max(16, Math.floor(v / 16) * 16);
  };
  return { width: align(width), height: align(height) };
}

/**
 * `screenrecord` fits the display into the requested video size preserving the
 * display aspect ratio and centres it (letterbox/pillarbox bars). Returns the
 * even-sized content rectangle inside a `videoWidth`x`videoHeight` stream, or
 * undefined when there are no meaningful bars to crop.
 */
export function computeScreenrecordContentRect(
  videoWidth: number,
  videoHeight: number,
  displayWidth: number,
  displayHeight: number,
): { width: number; height: number; x: number; y: number } | undefined {
  if (![videoWidth, videoHeight, displayWidth, displayHeight].every((v) => Number.isFinite(v) && v > 0)) {
    return undefined;
  }
  const displayAspect = displayHeight / displayWidth;
  let outWidth: number;
  let outHeight: number;
  if (videoHeight > Math.floor(videoWidth * displayAspect)) {
    outWidth = videoWidth;
    outHeight = Math.floor(videoWidth * displayAspect);
  } else {
    outHeight = videoHeight;
    outWidth = Math.floor(videoHeight / displayAspect);
  }
  outWidth = Math.max(2, Math.floor(outWidth / 2) * 2);
  outHeight = Math.max(2, Math.floor(outHeight / 2) * 2);
  if (outWidth >= videoWidth - 1 && outHeight >= videoHeight - 1) return undefined;
  const x = Math.floor((videoWidth - outWidth) / 4) * 2;
  const y = Math.floor((videoHeight - outHeight) / 4) * 2;
  return { width: outWidth, height: outHeight, x, y };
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

const SOI_MARKER = Buffer.from([0xff, 0xd8]);
const EXTRACTOR_INITIAL_CAPACITY = 64 * 1024;
const EXTRACTOR_SHRINK_THRESHOLD = 1024 * 1024;
const FRAME_NEED_MORE = -1;
const FRAME_INVALID = -2;

/**
 * Incremental MJPEG frame extractor. Parses JPEG markers, handles byte-stuffed
 * entropy data (FF 00), restart markers (FF D0-D7), fill bytes, and multiple
 * concatenated JPEGs in a single chunk. Incomplete or oversized frames (> maxBytes)
 * are discarded without unbounded buffering.
 *
 * Parsing is resumable: the scan position and marker state of the frame in
 * progress are kept between pushes, so each byte is inspected about once (no
 * quadratic rescans of large frames delivered in many small pipe chunks). Bytes
 * accumulate in a reusable, geometrically grown buffer; emitted frames are copies.
 */
export class MjpegFrameExtractor {
  private buf: Buffer = Buffer.alloc(0);
  private len = 0;
  /** True when `buf[0..1]` is the SOI of the frame being parsed. */
  private frameStarted = false;
  /** Absolute resume position inside `buf` for the frame in progress (may exceed `len`). */
  private scanPos = 0;
  /** Whether the resume position is inside entropy-coded scan data. */
  private inScan = false;
  /** Position of the offending marker when a parse returned FRAME_INVALID. */
  private invalidAt = 0;
  private readonly maxBytes: number;

  constructor(maxBytes: number = MJPEG_MAX_FRAME_BYTES) {
    this.maxBytes = typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MJPEG_MAX_FRAME_BYTES;
  }

  reset(): void {
    this.buf = Buffer.alloc(0);
    this.len = 0;
    this.frameStarted = false;
    this.scanPos = 0;
    this.inScan = false;
  }

  get pendingBytes(): number {
    return this.len;
  }

  push(chunk: Buffer): Buffer[] {
    if (!chunk || chunk.length === 0) return [];
    this.append(chunk);

    const frames: Buffer[] = [];
    // Start of the frame in progress (or of the region still to be searched).
    let start = 0;
    for (;;) {
      if (!this.frameStarted) {
        const soi = this.findSoi(start);
        if (soi === -1) {
          // Keep a trailing 0xFF since it may be the first byte of an SOI split across chunks.
          start = this.len > start && this.buf[this.len - 1] === 0xff ? this.len - 1 : this.len;
          break;
        }
        start = soi;
        this.frameStarted = true;
        this.scanPos = soi + 2;
        this.inScan = false;
      }

      const end = this.parseFrame();
      if (end >= 0) {
        frames.push(Buffer.from(this.buf.subarray(start, end)));
        start = end;
        this.frameStarted = false;
        continue;
      }
      if (end === FRAME_INVALID) {
        // Corrupt segment length: resync on the next SOI after the bad marker.
        this.frameStarted = false;
        start = Math.max(start + 2, Math.min(this.invalidAt, this.len));
        continue;
      }
      // Need more data.
      if (this.len - start > this.maxBytes) {
        // Oversized/incomplete frame: drop it and resync on the next SOI if the
        // rest fits, otherwise drop everything buffered.
        this.frameStarted = false;
        const next = this.findSoi(start + 2);
        if (next === -1 || this.len - next > this.maxBytes) {
          start = this.len;
          break;
        }
        start = next;
        continue;
      }
      break;
    }

    this.compact(start);
    return frames;
  }

  private append(chunk: Buffer): void {
    const needed = this.len + chunk.length;
    if (needed > this.buf.length) {
      let capacity = Math.max(EXTRACTOR_INITIAL_CAPACITY, this.buf.length * 2);
      while (capacity < needed) capacity *= 2;
      const next = Buffer.allocUnsafe(capacity);
      if (this.len > 0) this.buf.copy(next, 0, 0, this.len);
      this.buf = next;
    }
    chunk.copy(this.buf, this.len);
    this.len = needed;
  }

  /** Moves the unconsumed tail to the front of the buffer and shrinks idle buffers. */
  private compact(start: number): void {
    if (start >= this.len) {
      this.len = 0;
      this.frameStarted = false;
      this.scanPos = 0;
      this.inScan = false;
    } else if (start > 0) {
      this.buf.copy(this.buf, 0, start, this.len);
      this.len -= start;
      if (this.frameStarted) this.scanPos -= start;
    }
    if (this.len === 0 && this.buf.length > EXTRACTOR_SHRINK_THRESHOLD) {
      this.buf = Buffer.alloc(0);
    }
  }

  private findSoi(from: number): number {
    if (from + 1 >= this.len) return -1;
    const idx = this.buf.subarray(0, this.len).indexOf(SOI_MARKER, from);
    return idx;
  }

  /**
   * Continues parsing the frame that starts at buffer offset 0..scanPos. Returns
   * the exclusive end offset of the complete JPEG (right after EOI FF D9),
   * FRAME_NEED_MORE when more data is needed, or FRAME_INVALID on a corrupt
   * segment length.
   */
  private parseFrame(): number {
    const len = this.len;
    const view = this.buf.subarray(0, len);
    let pos = this.scanPos;
    let inScan = this.inScan;

    while (pos < len) {
      if (view[pos] !== 0xff) {
        const idx = view.indexOf(0xff, pos);
        if (idx === -1) {
          pos = len;
          break;
        }
        pos = idx;
      }
      if (pos + 1 >= len) break;
      const marker = view[pos + 1]!;

      if (!inScan) {
        // Header marker parsing.
        if (marker === 0xff) {
          pos += 1; // fill byte
          continue;
        }
        if (marker === 0x00) {
          pos += 2;
          continue;
        }
        if (marker === 0xd9) return pos + 2; // EOI before any scan
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) {
          pos += 2; // standalone markers / nested SOI (unexpected)
          continue;
        }
        if (pos + 4 > len) break;
        const segLen = view.readUInt16BE(pos + 2);
        if (segLen < 2) {
          this.invalidAt = pos;
          return FRAME_INVALID;
        }
        pos += 2 + segLen;
        if (marker === 0xda) inScan = true; // SOS -> entropy-coded data follows
        continue;
      }

      // Entropy-coded scan data.
      if (marker === 0x00) {
        pos += 2; // byte stuffing (literal 0xFF in entropy data)
        continue;
      }
      if (marker === 0xff) {
        pos += 1; // fill byte
        continue;
      }
      if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        pos += 2; // restart / TEM markers
        continue;
      }
      if (marker === 0xd9) return pos + 2;
      // Another marker inside scan (e.g. progressive SOS, DHT or DNL): skip its segment.
      if (pos + 4 > len) break;
      const segLen = view.readUInt16BE(pos + 2);
      if (segLen < 2) {
        this.invalidAt = pos;
        return FRAME_INVALID;
      }
      pos += 2 + segLen;
    }

    this.scanPos = pos;
    this.inScan = inScan;
    return FRAME_NEED_MORE;
  }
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
