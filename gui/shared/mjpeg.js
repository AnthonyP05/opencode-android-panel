// Incremental frame extractor for ffmpeg's `-f mpjpeg pipe:1` output.
// Pure ES2021: typed arrays only, with no DOM or Node globals.

"use strict";

/** Largest JPEG kept, and the cap on bytes buffered while waiting for one. */
const MJPEG_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const INITIAL_CAPACITY = 64 * 1024;
/** An idle buffer larger than this is dropped instead of kept for reuse. */
const SHRINK_THRESHOLD = 1024 * 1024;
/** A boundary line plus its part headers is a few dozen bytes; more is not a header. */
const MAX_HEADER_BYTES = 1024;
/** Extra room past the frame cap, so one pipe chunk never forces a second regrow. */
const CAPACITY_SLACK = 64 * 1024;

/** Expecting a multipart boundary and part headers. */
const MODE_HEADERS = 0;
/** Inside a part whose `Content-length` is known. */
const MODE_BODY = 1;
/** Looking for a JPEG by its SOI and EOI markers. */
const MODE_SCAN = 2;

const FRAME_NEED_MORE = -1;
const FRAME_INVALID = -2;
/** `readHeaders` result: the header block is not complete yet. */
const HEADERS_NEED_MORE = -1;

const HEADER_LINE_RE = /^([A-Za-z][A-Za-z0-9-]*)[ \t]*:[ \t]*(.*)$/;

/**
 * @param {Uint8Array} view
 * @param {number} from
 * @returns {number} Offset of the next `FF D8`, or -1.
 */
function findSoi(view, from) {
  const last = view.length - 1;
  let i = view.indexOf(0xff, Math.max(0, from));
  while (i >= 0 && i < last) {
    if (view[i + 1] === 0xd8) return i;
    i = view.indexOf(0xff, i + 1);
  }
  return -1;
}

/**
 * Reads `view[from, to)` as one header line. Null when it holds a byte that no
 * header line can contain, which means the data is not a multipart header.
 * @param {Uint8Array} view
 * @param {number} from
 * @param {number} to
 * @returns {string | null}
 */
function asciiLine(view, from, to) {
  let out = "";
  for (let i = from; i < to; i += 1) {
    const c = view[i];
    if (c !== 0x09 && (c < 0x20 || c > 0x7e)) return null;
    out += String.fromCharCode(c);
  }
  return out;
}

/**
 * Splits a multipart MJPEG stream into complete JPEG frames.
 *
 * ffmpeg writes `--ffmpeg\r\n`, then for every frame
 * `Content-type: image/jpeg\r\nContent-length: N\r\n\r\n<N bytes>\r\n--ffmpeg\r\n`.
 * The declared length is the fast path: the frame is sliced out without looking at
 * its bytes. When a part has no usable length, or the stream is bare concatenated
 * JPEGs, the extractor walks JPEG markers from SOI (`FF D8`) to EOI (`FF D9`)
 * instead, skipping segment payloads and byte-stuffed entropy data so an `FF D9`
 * inside a segment never ends a frame early.
 *
 * Bytes wait in one reusable buffer that never holds more than `maxBytes` of
 * unfinished frame: a part declared larger is discarded as it arrives, and a scan
 * that grows past the cap is dropped and resynchronised. Returned frames are copies.
 */
class MpjpegExtractor {
  /**
   * @param {number} [maxBytes]
   */
  constructor(maxBytes) {
    /** @type {number} */
    this.maxBytes =
      typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
        ? Math.floor(maxBytes)
        : MJPEG_MAX_FRAME_BYTES;
    /** @type {Uint8Array} */
    this.buf = new Uint8Array(0);
    /** Bytes of `buf` in use. */
    this.len = 0;
    this.mode = MODE_HEADERS;
    /** Length of the part being awaited (MODE_BODY). */
    this.need = 0;
    /** Bytes of an oversized part still to discard as they arrive. */
    this.skip = 0;
    /** Where an incomplete header block starts; set by `readHeaders`. */
    this.resume = 0;
    /** True while `buf[0..1]` is the SOI of the frame being scanned. */
    this.frameStarted = false;
    /** Resume position of the marker scan (may equal `len`). */
    this.scanPos = 0;
    /** Whether the marker scan is inside entropy-coded data. */
    this.inScan = false;
    /** Position of the marker whose segment length was corrupt. */
    this.invalidAt = 0;
    /** Frames taken by their declared length. */
    this.framesByLength = 0;
    /** Frames found by marker scanning. */
    this.framesByScan = 0;
    /** Parts and scans thrown away for exceeding `maxBytes`. */
    this.dropped = 0;
  }

  /** Forgets all buffered bytes and parser state. */
  reset() {
    this.buf = new Uint8Array(0);
    this.len = 0;
    this.mode = MODE_HEADERS;
    this.need = 0;
    this.skip = 0;
    this.resume = 0;
    this.frameStarted = false;
    this.scanPos = 0;
    this.inScan = false;
    this.invalidAt = 0;
  }

  /** Bytes buffered while waiting for the rest of a frame. */
  get pendingBytes() {
    return this.len;
  }

  /**
   * Adds stream bytes and returns every JPEG they completed, oldest first.
   * @param {Uint8Array} chunk
   * @returns {Uint8Array[]}
   */
  push(chunk) {
    /** @type {Uint8Array[]} */
    const frames = [];
    if (!chunk || chunk.length === 0) return frames;
    let input = chunk;
    if (this.skip > 0) {
      if (input.length <= this.skip) {
        this.skip -= input.length;
        return frames;
      }
      input = input.subarray(this.skip);
      this.skip = 0;
    }
    this.append(input);
    const len = this.len;
    const view = this.buf.subarray(0, len);
    // Everything before `start` is consumed.
    let start = 0;
    for (;;) {
      if (this.mode === MODE_HEADERS) {
        const next = this.readHeaders(view, start);
        if (next === HEADERS_NEED_MORE) {
          start = this.resume;
          break;
        }
        start = next;
        if (start >= len && this.mode === MODE_HEADERS) break;
        continue;
      }
      if (this.mode === MODE_BODY) {
        if (len - start < this.need) break;
        const end = start + this.need;
        this.need = 0;
        if (end - start >= 4 && view[start] === 0xff && view[start + 1] === 0xd8) {
          frames.push(view.slice(start, end));
          this.framesByLength += 1;
          start = end;
          this.mode = MODE_HEADERS;
        } else {
          // The header promised a JPEG that is not there: stop trusting lengths and
          // find the next frame by its markers.
          this.mode = MODE_SCAN;
          this.frameStarted = false;
        }
        continue;
      }
      if (!this.frameStarted) {
        const soi = findSoi(view, start);
        if (soi < 0) {
          // Keep a trailing 0xFF: it may be the first half of an SOI split across chunks.
          start = len > start && view[len - 1] === 0xff ? len - 1 : len;
          break;
        }
        start = soi;
        this.frameStarted = true;
        this.scanPos = soi + 2;
        this.inScan = false;
      }
      const end = this.parseFrame(view);
      if (end >= 0) {
        frames.push(view.slice(start, end));
        this.framesByScan += 1;
        start = end;
        this.frameStarted = false;
        this.mode = MODE_HEADERS;
        continue;
      }
      if (end === FRAME_INVALID) {
        // A corrupt segment length: resynchronise on the next SOI after the bad marker.
        this.frameStarted = false;
        start = Math.max(start + 2, Math.min(this.invalidAt, len));
        continue;
      }
      if (len - start > this.maxBytes) {
        // An endless or oversized frame: drop it, keeping a later SOI only if what
        // follows it still fits.
        this.frameStarted = false;
        this.dropped += 1;
        const later = findSoi(view, start + 2);
        if (later < 0 || len - later > this.maxBytes) {
          start = len;
          break;
        }
        start = later;
        continue;
      }
      break;
    }
    this.compact(start);
    return frames;
  }

  /**
   * Reads a boundary line and part headers at `start`. Returns where to carry on
   * (with `mode` saying how), or `HEADERS_NEED_MORE` with `resume` set to the first
   * byte worth keeping.
   * @param {Uint8Array} view
   * @param {number} start
   * @returns {number}
   */
  readHeaders(view, start) {
    const len = view.length;
    let p = start;
    while (p < len && (view[p] === 0x0d || view[p] === 0x0a)) p += 1;
    this.resume = p;
    if (p >= len) return HEADERS_NEED_MORE;
    const toScan = () => {
      this.mode = MODE_SCAN;
      this.frameStarted = false;
      return p;
    };
    // A bare JPEG, with no multipart framing around it.
    if (view[p] === 0xff) return toScan();
    let q = p;
    let contentLength = -1;
    let sawHeader = false;
    for (;;) {
      const nl = view.indexOf(0x0a, q);
      if (nl < 0) {
        if (len - p > MAX_HEADER_BYTES) return toScan();
        // An unfinished line (its CR may have arrived without the LF) must still
        // look like header text.
        const partialEnd = len > q && view[len - 1] === 0x0d ? len - 1 : len;
        if (asciiLine(view, q, partialEnd) === null) return toScan();
        return HEADERS_NEED_MORE;
      }
      if (nl - p > MAX_HEADER_BYTES) return toScan();
      const lineEnd = nl > q && view[nl - 1] === 0x0d ? nl - 1 : nl;
      if (lineEnd === q) {
        q = nl + 1;
        if (sawHeader) break;
        continue;
      }
      const line = asciiLine(view, q, lineEnd);
      if (line === null) return toScan();
      q = nl + 1;
      if (line.startsWith("--")) continue;
      const header = HEADER_LINE_RE.exec(line);
      if (!header) return toScan();
      sawHeader = true;
      if (header[1].toLowerCase() === "content-length" && /^\d{1,12}$/.test(header[2].trim())) {
        contentLength = Number.parseInt(header[2], 10);
      }
    }
    if (contentLength > this.maxBytes) {
      // Too large to keep: discard the part as it arrives instead of buffering it.
      this.dropped += 1;
      const available = len - q;
      if (available >= contentLength) return q + contentLength;
      this.skip = contentLength - available;
      return len;
    }
    if (contentLength > 0) {
      this.mode = MODE_BODY;
      this.need = contentLength;
      return q;
    }
    this.mode = MODE_SCAN;
    this.frameStarted = false;
    return q;
  }

  /**
   * Continues the marker walk of the frame that starts at offset 0 of the unconsumed
   * data. Returns the offset just past its EOI, `FRAME_NEED_MORE`, or `FRAME_INVALID`
   * for a corrupt segment length.
   * @param {Uint8Array} view
   * @returns {number}
   */
  parseFrame(view) {
    const len = view.length;
    let pos = this.scanPos;
    let inScan = this.inScan;
    while (pos < len) {
      if (view[pos] !== 0xff) {
        const idx = view.indexOf(0xff, pos);
        if (idx < 0) {
          pos = len;
          break;
        }
        pos = idx;
      }
      if (pos + 1 >= len) break;
      const marker = view[pos + 1];
      if (marker === 0xff) {
        // A fill byte before the real marker.
        pos += 1;
        continue;
      }
      if (marker === 0x00) {
        // Byte stuffing: a literal 0xFF in entropy-coded data.
        pos += 2;
        continue;
      }
      if (marker === 0xd9) return pos + 2;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || (!inScan && marker === 0xd8)) {
        // Markers that stand alone: TEM, restart intervals, a repeated SOI.
        pos += 2;
        continue;
      }
      // Every other marker carries a length-prefixed segment.
      if (pos + 4 > len) break;
      const segmentLength = (view[pos + 2] << 8) | view[pos + 3];
      if (segmentLength < 2) {
        this.invalidAt = pos;
        return FRAME_INVALID;
      }
      pos += 2 + segmentLength;
      // After a start-of-scan header comes entropy-coded data.
      if (marker === 0xda) inScan = true;
    }
    this.scanPos = pos;
    this.inScan = inScan;
    return FRAME_NEED_MORE;
  }

  /**
   * @param {Uint8Array} chunk
   */
  append(chunk) {
    const needed = this.len + chunk.length;
    if (needed > this.buf.length) {
      let capacity = Math.max(INITIAL_CAPACITY, this.buf.length * 2);
      while (capacity < needed) capacity *= 2;
      // Geometric growth stops at the cap: past it, only what is needed.
      const ceiling = this.maxBytes + MAX_HEADER_BYTES + CAPACITY_SLACK;
      if (capacity > ceiling) capacity = Math.max(needed, ceiling);
      const next = new Uint8Array(capacity);
      if (this.len > 0) next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    this.buf.set(chunk, this.len);
    this.len = needed;
  }

  /**
   * Moves the unconsumed tail to the front, and lets go of a large idle buffer.
   * @param {number} start
   */
  compact(start) {
    if (start >= this.len) {
      this.len = 0;
      if (this.frameStarted) {
        this.frameStarted = false;
        this.scanPos = 0;
        this.inScan = false;
      }
    } else if (start > 0) {
      this.buf.copyWithin(0, start, this.len);
      this.len -= start;
      if (this.frameStarted) this.scanPos -= start;
    }
    if (this.len === 0 && this.buf.length > SHRINK_THRESHOLD) {
      this.buf = new Uint8Array(0);
    }
  }
}

module.exports = {
  MJPEG_MAX_FRAME_BYTES,
  MpjpegExtractor,
};
