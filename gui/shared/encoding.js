// Pure ES2021 encoding helpers for the Android Panel GUI.
// Uses only language built-ins, with no DOM or Node globals.

"use strict";

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Value stored for padding, whitespace and every other non-alphabet code unit. */
const B64_INVALID = 255;

/**
 * Maps every UTF-16 code unit straight to its 6-bit value (standard and URL-safe
 * alphabets), so decoding needs no range checks. Everything else maps to 255.
 * @type {Uint8Array}
 */
const B64_DECODE = (() => {
  const table = new Uint8Array(65536);
  table.fill(B64_INVALID);
  for (let i = 0; i < B64_ALPHABET.length; i += 1) {
    table[B64_ALPHABET.charCodeAt(i)] = i;
  }
  table[45] = 62; // "-" (base64url)
  table[95] = 63; // "_" (base64url)
  return table;
})();

/**
 * Two output characters for every 12-bit value, so each 3-byte group costs two lookups.
 * @type {string[]}
 */
const B64_PAIRS = (() => {
  /** @type {string[]} */
  const pairs = [];
  for (let i = 0; i < 4096; i += 1) {
    pairs.push(B64_ALPHABET[i >> 6] + B64_ALPHABET[i & 63]);
  }
  return pairs;
})();

/** Source characters decoded between time-budget checks. */
const DECODE_STEP_CHARS = 16384;
/** Input bytes (a multiple of 3) encoded between time-budget checks. */
const ENCODE_STEP_BYTES = 12288;
/**
 * Default slice of work before the async helpers yield, in milliseconds: half a
 * 60 Hz frame, so a long decode or encode never costs the UI a whole frame.
 */
const DEFAULT_BUDGET_MS = 8;

/**
 * Finds the runtime's own base64 decoder: `Uint8Array.fromBase64` where the engine
 * has it, else the Node byte-buffer class where that global exists. The returned
 * function answers null whenever its result could differ from the script decoder's
 * (wrapped lines, stray characters, data after padding), and that input then takes
 * the tolerant script path, so every string decodes exactly as before.
 * @returns {((payload: string) => Uint8Array | null) | null}
 */
function detectNativeDecoder() {
  try {
    /** @type {any} */
    const typed = Uint8Array;
    if (typeof typed.fromBase64 === "function") {
      // Strict by specification: it throws on anything but base64 and ASCII whitespace.
      return (payload) => {
        try {
          const out = typed.fromBase64(payload);
          return out instanceof Uint8Array ? out : null;
        } catch {
          return null;
        }
      };
    }
    /** @type {any} */
    const host = typeof globalThis === "object" && globalThis ? globalThis : null;
    const nodeBytes = host ? host.Buffer : null;
    if (nodeBytes && typeof nodeBytes.from === "function") {
      return (payload) => {
        try {
          const out = nodeBytes.from(payload, "base64");
          // That decoder skips what it does not know; a result of any other length
          // means the input was not plain base64.
          const length = payload.length;
          const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
          if (out.length !== Math.floor(((length - padding) * 3) / 4)) return null;
          // A plain Uint8Array over the same memory; small results sit in a shared
          // pool, so those are copied out.
          const view = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
          return view.byteLength === out.buffer.byteLength ? view : view.slice();
        } catch {
          return null;
        }
      };
    }
  } catch {
    // No native decoder.
  }
  return null;
}

const NATIVE_DECODE = detectNativeDecoder();

/**
 * Yields to the host's frame loop when the `task` global exists, else to the microtask queue.
 * @returns {Promise<unknown>}
 */
function defaultYield() {
  try {
    return typeof task !== "undefined" && task && typeof task.wait === "function"
      ? task.wait()
      : Promise.resolve();
  } catch {
    return Promise.resolve();
  }
}

/**
 * @param {unknown} budgetMs
 * @returns {number}
 */
function normalizeBudget(budgetMs) {
  return typeof budgetMs === "number" && Number.isFinite(budgetMs) && budgetMs > 0
    ? budgetMs
    : DEFAULT_BUDGET_MS;
}

/**
 * Index where the base64 payload starts, skipping a `data:...,` prefix.
 * @param {string} source
 * @returns {number}
 */
function payloadStart(source) {
  if (source.length > 5 && source.slice(0, 5).toLowerCase() === "data:") {
    const comma = source.indexOf(",");
    if (comma >= 0) return comma + 1;
  }
  return 0;
}

/**
 * @typedef {{
 *   source: string,
 *   i: number,
 *   end: number,
 *   out: Uint8Array,
 *   o: number,
 *   acc: number,
 *   bits: number,
 * }} DecodeState
 */

/**
 * @param {string} source
 * @returns {DecodeState}
 */
function createDecodeState(source) {
  const start = payloadStart(source);
  const end = source.length;
  const capacity = Math.max(0, Math.ceil(((end - start) * 3) / 4) + 3);
  return { source, i: start, end, out: new Uint8Array(capacity), o: 0, acc: 0, bits: 0 };
}

/**
 * Decodes source characters up to index `limit`. Whole 4-character groups take a
 * 3-byte fast path; groups with whitespace or junk fall back to a tolerant bit
 * accumulator that skips unknown characters. Decoding stops at the first "=".
 * @param {DecodeState} st
 * @param {number} limit
 */
function decodeStep(st, limit) {
  const src = st.source;
  const out = st.out;
  const lut = B64_DECODE;
  const stop = Math.min(limit, st.end);
  let i = st.i;
  let o = st.o;
  let acc = st.acc;
  let bits = st.bits;
  while (i < stop) {
    if (bits === 0) {
      while (i + 4 <= stop) {
        const a = lut[src.charCodeAt(i)];
        const b = lut[src.charCodeAt(i + 1)];
        const c = lut[src.charCodeAt(i + 2)];
        const d = lut[src.charCodeAt(i + 3)];
        if ((a | b | c | d) > 63) break;
        out[o] = (a << 2) | (b >> 4);
        out[o + 1] = ((b & 15) << 4) | (c >> 2);
        out[o + 2] = ((c & 3) << 6) | d;
        o += 3;
        i += 4;
      }
      if (i >= stop) break;
    }
    const code = src.charCodeAt(i);
    i += 1;
    if (code === 61) {
      // Padding ends the data.
      i = st.end;
      break;
    }
    const value = lut[code];
    if (value > 63) continue;
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o] = (acc >> bits) & 0xff;
      o += 1;
      acc &= (1 << bits) - 1;
    }
  }
  st.i = i;
  st.o = o;
  st.acc = acc;
  st.bits = bits;
}

/**
 * @param {DecodeState} st
 * @returns {Uint8Array}
 */
function finishDecode(st) {
  return st.o === st.out.length ? st.out : st.out.slice(0, st.o);
}

/**
 * Decodes plain base64 with the runtime's native decoder, in one call that takes
 * about a millisecond per megabyte. Null when there is no native decoder or the
 * input needs the tolerant script decoder.
 * @param {string} b64
 * @returns {Uint8Array | null}
 */
function decodeNative(b64) {
  if (!NATIVE_DECODE) return null;
  const start = payloadStart(b64);
  return NATIVE_DECODE(start > 0 ? b64.slice(start) : b64);
}

/**
 * Decodes plain base64 natively in `DECODE_STEP_CHARS` slices, under the same time
 * budget as the script decoder, so even a huge payload never holds the UI thread
 * for long. Every slice but the last must decode to exactly three bytes per four
 * characters; anything else (whitespace, stray characters, early padding) returns
 * null and the tolerant script decoder starts over.
 * @param {string} b64
 * @param {() => unknown} pause
 * @param {number} budget
 * @returns {Promise<Uint8Array | null>}
 */
async function decodeNativeSliced(b64, pause, budget) {
  const decode = NATIVE_DECODE;
  if (!decode) return null;
  const end = b64.length;
  let i = payloadStart(b64);
  const out = new Uint8Array(Math.max(0, Math.ceil(((end - i) * 3) / 4) + 3));
  let o = 0;
  let sliceStart = Date.now();
  while (i < end) {
    const next = Math.min(end, i + DECODE_STEP_CHARS);
    const part = decode(i === 0 && next === end ? b64 : b64.slice(i, next));
    if (!part) return null;
    if (next < end && part.length !== ((next - i) / 4) * 3) return null;
    if (o + part.length > out.length) return null;
    out.set(part, o);
    o += part.length;
    i = next;
    if (i < end && Date.now() - sliceStart > budget) {
      await pause();
      sliceStart = Date.now();
    }
  }
  return o === out.length ? out : out.slice(0, o);
}

/**
 * Decodes a base64, base64url, or data-URL string into bytes.
 * Whitespace and unknown characters are ignored; decoding stops at padding.
 * @param {string} b64
 * @returns {Uint8Array}
 */
function base64ToBytes(b64) {
  if (typeof b64 !== "string" || b64.length === 0) {
    return new Uint8Array(0);
  }
  const native = decodeNative(b64);
  if (native) return native;
  const st = createDecodeState(b64);
  decodeStep(st, st.end);
  return finishDecode(st);
}

/**
 * Decodes like `base64ToBytes` without blocking the UI thread: natively where the
 * runtime can, else in script, yielding whenever a slice of work runs longer than
 * `budgetMs`.
 * @param {string} b64
 * @param {(() => unknown) | null} [yieldFn] Awaited between slices; defaults to `task.wait()`.
 * @param {number} [budgetMs]
 * @returns {Promise<Uint8Array>}
 */
async function base64ToBytesAsync(b64, yieldFn, budgetMs = DEFAULT_BUDGET_MS) {
  if (typeof b64 !== "string" || b64.length === 0) {
    return new Uint8Array(0);
  }
  const pause = typeof yieldFn === "function" ? yieldFn : defaultYield;
  const budget = normalizeBudget(budgetMs);
  const native = await decodeNativeSliced(b64, pause, budget);
  if (native) return native;
  const st = createDecodeState(b64);
  let sliceStart = Date.now();
  while (st.i < st.end) {
    decodeStep(st, st.i + DECODE_STEP_CHARS);
    if (st.i < st.end && Date.now() - sliceStart > budget) {
      await pause();
      sliceStart = Date.now();
    }
  }
  return finishDecode(st);
}

/**
 * Encodes `bytes[start, end)`; `end - start` must be a multiple of 3.
 * @param {Uint8Array | ArrayLike<number>} bytes
 * @param {number} start
 * @param {number} end
 * @returns {string}
 */
function encodeTriples(bytes, start, end) {
  const pairs = B64_PAIRS;
  let part = "";
  for (let i = start; i < end; i += 3) {
    const triple = ((bytes[i] & 0xff) << 16) | ((bytes[i + 1] & 0xff) << 8) | (bytes[i + 2] & 0xff);
    part += pairs[triple >> 12] + pairs[triple & 4095];
  }
  return part;
}

/**
 * Encodes the final one or two bytes with padding.
 * @param {Uint8Array | ArrayLike<number>} bytes
 * @param {number} start
 * @param {number} length
 * @returns {string}
 */
function encodeTail(bytes, start, length) {
  const rest = length - start;
  if (rest <= 0) return "";
  const b0 = bytes[start] & 0xff;
  if (rest === 1) {
    return `${B64_ALPHABET[b0 >> 2]}${B64_ALPHABET[(b0 & 3) << 4]}==`;
  }
  const b1 = bytes[start + 1] & 0xff;
  return `${B64_ALPHABET[b0 >> 2]}${B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)]}${B64_ALPHABET[(b1 & 15) << 2]}=`;
}

/**
 * Encodes bytes as a standard padded base64 string.
 * @param {Uint8Array | ArrayLike<number>} bytes
 * @returns {string}
 */
function bytesToBase64(bytes) {
  if (!bytes || typeof bytes.length !== "number" || bytes.length === 0) {
    return "";
  }
  const length = bytes.length;
  const whole = length - (length % 3);
  /** @type {string[]} */
  const parts = [];
  for (let i = 0; i < whole; i += ENCODE_STEP_BYTES) {
    parts.push(encodeTriples(bytes, i, Math.min(whole, i + ENCODE_STEP_BYTES)));
  }
  parts.push(encodeTail(bytes, whole, length));
  return parts.join("");
}

/**
 * Encodes like `bytesToBase64`, yielding whenever a slice of work runs longer than `budgetMs`.
 * @param {Uint8Array | ArrayLike<number>} bytes
 * @param {(() => unknown) | null} [yieldFn] Awaited between slices; defaults to `task.wait()`.
 * @param {number} [budgetMs]
 * @returns {Promise<string>}
 */
async function bytesToBase64Async(bytes, yieldFn, budgetMs = DEFAULT_BUDGET_MS) {
  if (!bytes || typeof bytes.length !== "number" || bytes.length === 0) {
    return "";
  }
  const pause = typeof yieldFn === "function" ? yieldFn : defaultYield;
  const budget = normalizeBudget(budgetMs);
  const length = bytes.length;
  const whole = length - (length % 3);
  /** @type {string[]} */
  const parts = [];
  let sliceStart = Date.now();
  for (let i = 0; i < whole; i += ENCODE_STEP_BYTES) {
    const end = Math.min(whole, i + ENCODE_STEP_BYTES);
    parts.push(encodeTriples(bytes, i, end));
    if (end < whole && Date.now() - sliceStart > budget) {
      await pause();
      sliceStart = Date.now();
    }
  }
  parts.push(encodeTail(bytes, whole, length));
  return parts.join("");
}

/**
 * Decodes UTF-8 bytes to a JavaScript string. Invalid sequences become U+FFFD.
 * @param {Uint8Array | ArrayLike<number>} bytes
 * @returns {string}
 */
function bytesToUtf8(bytes) {
  if (!bytes || typeof bytes.length !== "number" || bytes.length === 0) {
    return "";
  }
  /** @type {string[]} */
  const out = [];
  const length = bytes.length;
  let i = 0;
  while (i < length) {
    const b0 = bytes[i] & 0xff;
    if (b0 < 0x80) {
      i += 1;
      out.push(String.fromCharCode(b0));
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf && i + 1 < length) {
      const b1 = bytes[i + 1] & 0xff;
      if ((b1 & 0xc0) === 0x80) {
        i += 2;
        out.push(String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f)));
        continue;
      }
    } else if (b0 >= 0xe0 && b0 <= 0xef && i + 2 < length) {
      const b1 = bytes[i + 1] & 0xff;
      const b2 = bytes[i + 2] & 0xff;
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80) {
        const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
        if (cp >= 0x800 && !(cp >= 0xd800 && cp <= 0xdfff)) {
          i += 3;
          out.push(String.fromCharCode(cp));
          continue;
        }
      }
    } else if (b0 >= 0xf0 && b0 <= 0xf4 && i + 3 < length) {
      const b1 = bytes[i + 1] & 0xff;
      const b2 = bytes[i + 2] & 0xff;
      const b3 = bytes[i + 3] & 0xff;
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80) {
        let cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
        if (cp >= 0x10000 && cp <= 0x10ffff) {
          i += 4;
          cp -= 0x10000;
          out.push(String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)));
          continue;
        }
      }
    }
    i += 1;
    out.push("\ufffd");
  }
  return out.join("");
}

const PNG_SIGNATURE = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// A PNG whose every 0x0A became 0x0D 0x0A through a CRLF-translating pipe.
const PNG_SIGNATURE_CRLF = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0d, 0x0a, 0x1a, 0x0d, 0x0a]);
/** Signature, IHDR chunk and IEND chunk: the smallest possible complete PNG. */
const PNG_MIN_BYTES = 8 + 25 + 12;
const PNG_MAX_DIMENSION = 16384;
const PNG_MAX_SIGNATURE_TRIES = 8;

/**
 * @param {Uint8Array | ArrayLike<number>} input
 * @returns {Uint8Array}
 */
function asBytes(input) {
  return input instanceof Uint8Array ? input : Uint8Array.from(input);
}

/**
 * Finds `seq` in `bytes` from `from`, letting native `indexOf` skip to each candidate first byte.
 * @param {Uint8Array} bytes
 * @param {ReadonlyArray<number>} seq
 * @param {number} from
 * @returns {number}
 */
function indexOfSeq(bytes, seq, from) {
  const first = seq[0];
  const last = bytes.length - seq.length;
  let i = bytes.indexOf(first, Math.max(0, from));
  while (i >= 0 && i <= last) {
    let j = 1;
    while (j < seq.length && bytes[i + j] === seq[j]) j += 1;
    if (j === seq.length) return i;
    i = bytes.indexOf(first, i + 1);
  }
  return -1;
}

/**
 * Reverses CRLF translation from `start`: drops each 0x0D directly before a 0x0A,
 * copying the runs between line feeds with native `set`.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @returns {Uint8Array}
 */
function undoCrlf(bytes, start) {
  const length = bytes.length;
  const out = new Uint8Array(Math.max(0, length - start));
  let o = 0;
  let from = start;
  while (from < length) {
    const lf = bytes.indexOf(0x0a, from);
    if (lf < 0) {
      out.set(bytes.subarray(from), o);
      o += length - from;
      break;
    }
    const end = lf > from && bytes[lf - 1] === 0x0d ? lf - 1 : lf;
    out.set(bytes.subarray(from, end), o);
    o += end - from;
    out[o] = 0x0a;
    o += 1;
    from = lf + 1;
  }
  return out.subarray(0, o);
}

/**
 * @param {Uint8Array} b
 * @param {number} at
 * @returns {number}
 */
function readU32(b, at) {
  return ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
}

/**
 * @param {Uint8Array} b
 * @param {number} at
 * @returns {boolean}
 */
function isChunkType(b, at) {
  for (let k = 0; k < 4; k += 1) {
    const c = b[at + k];
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return false;
  }
  return true;
}

/**
 * @param {Uint8Array} b
 * @param {number} at
 * @param {number} c0
 * @param {number} c1
 * @param {number} c2
 * @param {number} c3
 * @returns {boolean}
 */
function typeIs(b, at, c0, c1, c2, c3) {
  return b[at] === c0 && b[at + 1] === c1 && b[at + 2] === c2 && b[at + 3] === c3;
}

/**
 * Walks chunk headers from the signature at `start`, in O(chunks). Returns the
 * offset just past a complete IEND chunk, or -1 when the data is truncated or malformed.
 * @param {Uint8Array} b
 * @param {number} start
 * @returns {number}
 */
function pngEnd(b, start) {
  const length = b.length;
  let pos = start + 8;
  let first = true;
  while (pos + 12 <= length) {
    const dataLength = readU32(b, pos);
    if (dataLength > 0x7fffffff || !isChunkType(b, pos + 4)) return -1;
    const next = pos + 12 + dataLength;
    if (next > length) return -1;
    if (first) {
      // IHDR must come first and is always 13 bytes long.
      if (dataLength !== 13 || !typeIs(b, pos + 4, 0x49, 0x48, 0x44, 0x52)) return -1;
      first = false;
    } else if (typeIs(b, pos + 4, 0x49, 0x45, 0x4e, 0x44)) {
      // IEND carries no data and a fixed CRC.
      if (dataLength !== 0 || !typeIs(b, pos + 8, 0xae, 0x42, 0x60, 0x82)) return -1;
      return next;
    }
    pos = next;
  }
  return -1;
}

/**
 * Locates a complete PNG in raw output: skips leading noise, repairs CRLF
 * translation, trims trailing data after IEND and parses the IHDR dimensions.
 * Truncated PNGs (no complete IEND chunk) return null.
 * @param {Uint8Array | ArrayLike<number>} input
 * @returns {{ bytes: Uint8Array, width: number, height: number } | null}
 */
function findPngBytes(input) {
  if (!input || typeof input.length !== "number" || input.length < PNG_MIN_BYTES) {
    return null;
  }
  const raw = asBytes(input);
  /** @type {Uint8Array} */
  let png = raw;
  let start = -1;
  let end = -1;
  let from = 0;
  for (let attempt = 0; attempt < PNG_MAX_SIGNATURE_TRIES; attempt += 1) {
    const at = indexOfSeq(raw, PNG_SIGNATURE, from);
    if (at < 0) break;
    const candidateEnd = pngEnd(raw, at);
    if (candidateEnd > 0) {
      start = at;
      end = candidateEnd;
      break;
    }
    from = at + 1;
  }
  if (start < 0) {
    const at = indexOfSeq(raw, PNG_SIGNATURE_CRLF, 0);
    if (at < 0) return null;
    png = undoCrlf(raw, at);
    start = 0;
    end = pngEnd(png, 0);
    if (end < 0) return null;
  }
  const width = readU32(png, start + 16);
  const height = readU32(png, start + 20);
  if (width <= 0 || height <= 0 || width > PNG_MAX_DIMENSION || height > PNG_MAX_DIMENSION) {
    return null;
  }
  const whole =
    start === 0 &&
    end === png.length &&
    png.byteOffset === 0 &&
    png.byteLength === png.buffer.byteLength;
  return { bytes: whole ? png : png.slice(start, end), width, height };
}

/**
 * Reads the width and height from a JPEG's SOF marker.
 * @param {Uint8Array | ArrayLike<number>} bytes
 * @returns {{ width: number, height: number } | null}
 */
function parseJpegSize(bytes) {
  if (!bytes || typeof bytes.length !== "number" || bytes.length < 4) {
    return null;
  }
  if ((bytes[0] & 0xff) !== 0xff || (bytes[1] & 0xff) !== 0xd8) {
    return null;
  }
  let i = 2;
  const length = bytes.length;
  while (i + 1 < length) {
    if ((bytes[i] & 0xff) !== 0xff) {
      i += 1;
      continue;
    }
    let marker = bytes[i + 1] & 0xff;
    while (marker === 0xff && i + 2 < length) {
      i += 1;
      marker = bytes[i + 1] & 0xff;
    }
    i += 2;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    if (i + 1 >= length) {
      break;
    }
    const segmentLength = ((bytes[i] & 0xff) << 8) | (bytes[i + 1] & 0xff);
    if (segmentLength < 2 || i + segmentLength > length) {
      break;
    }
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segmentLength >= 7 && i + 6 < length) {
      const height = ((bytes[i + 3] & 0xff) << 8) | (bytes[i + 4] & 0xff);
      const width = ((bytes[i + 5] & 0xff) << 8) | (bytes[i + 6] & 0xff);
      if (width > 0 && height > 0) {
        return { width, height };
      }
      return null;
    }
    i += segmentLength;
  }
  return null;
}

/**
 * Reads PNG or JPEG dimensions from encoded bytes. A JPEG start-of-image marker is
 * checked first, so JPEG frames never pay for a PNG signature scan.
 * @param {Uint8Array | ArrayLike<number>} bytes
 * @returns {{ width: number, height: number, mime: string, bytes?: Uint8Array } | null}
 */
function detectImageSize(bytes) {
  if (!bytes || typeof bytes.length !== "number" || bytes.length < 4) {
    return null;
  }
  if ((bytes[0] & 0xff) === 0xff && (bytes[1] & 0xff) === 0xd8) {
    const jpeg = parseJpegSize(bytes);
    return jpeg ? { width: jpeg.width, height: jpeg.height, mime: "image/jpeg" } : null;
  }
  const png = findPngBytes(bytes);
  if (png) {
    return { width: png.width, height: png.height, mime: "image/png", bytes: png.bytes };
  }
  return null;
}

module.exports = {
  base64ToBytes,
  base64ToBytesAsync,
  bytesToBase64,
  bytesToBase64Async,
  bytesToUtf8,
  detectImageSize,
  findPngBytes,
  parseJpegSize,
};
