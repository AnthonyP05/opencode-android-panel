// Pure ES2021 encoding helpers for the Android Panel GUI.
// Uses only language built-ins, with no DOM or Node globals.

"use strict";

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** @type {Int16Array} */
const B64_LOOKUP = (() => {
  const table = new Int16Array(128);
  table.fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i += 1) {
    table[B64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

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
  let source = b64;
  if (source.length > 5 && source.slice(0, 5).toLowerCase() === "data:") {
    const comma = source.indexOf(",");
    if (comma >= 0) {
      source = source.slice(comma + 1);
    }
  }
  /** @type {number[]} */
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < source.length; i += 1) {
    const code = source.charCodeAt(i);
    if (code === 61) {
      break;
    }
    let value = -1;
    if (code === 45) {
      value = 62;
    } else if (code === 95) {
      value = 63;
    } else if (code >= 0 && code < 128) {
      value = B64_LOOKUP[code];
    }
    if (value < 0) {
      continue;
    }
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  return Uint8Array.from(out);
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
  /** @type {string[]} */
  const chunks = [];
  let part = "";
  const length = bytes.length;
  for (let i = 0; i < length; i += 3) {
    const b0 = bytes[i] & 0xff;
    const has1 = i + 1 < length;
    const has2 = i + 2 < length;
    const b1 = has1 ? bytes[i + 1] & 0xff : 0;
    const b2 = has2 ? bytes[i + 2] & 0xff : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    part +=
      B64_ALPHABET[(triple >> 18) & 63] +
      B64_ALPHABET[(triple >> 12) & 63] +
      (has1 ? B64_ALPHABET[(triple >> 6) & 63] : "=") +
      (has2 ? B64_ALPHABET[triple & 63] : "=");
    if (part.length >= 8192) {
      chunks.push(part);
      part = "";
    }
  }
  if (part.length > 0) {
    chunks.push(part);
  }
  return chunks.join("");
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

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// A PNG whose every 0x0A became 0x0D 0x0A through a CRLF-translating pipe.
const PNG_SIGNATURE_CRLF = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0d, 0x0a, 0x1a, 0x0d, 0x0a];
const PNG_IEND = [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];

/**
 * @param {Uint8Array | ArrayLike<number>} bytes
 * @param {number} offset
 * @param {number[]} signature
 * @returns {boolean}
 */
function matchesAt(bytes, offset, signature) {
  if (offset < 0 || offset + signature.length > bytes.length) {
    return false;
  }
  for (let i = 0; i < signature.length; i += 1) {
    if ((bytes[offset + i] & 0xff) !== signature[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Locates the PNG signature in raw output, repairs CRLF translation when present,
 * trims trailing data after IEND, and parses the IHDR dimensions.
 * @param {Uint8Array | ArrayLike<number>} input
 * @returns {{ bytes: Uint8Array, width: number, height: number } | null}
 */
function findPngBytes(input) {
  if (!input || typeof input.length !== "number" || input.length < 33) {
    return null;
  }
  const length = input.length;
  let start = -1;
  let crlf = false;
  for (let i = 0; i <= length - PNG_SIGNATURE.length; i += 1) {
    if (matchesAt(input, i, PNG_SIGNATURE)) {
      start = i;
      crlf = false;
      break;
    }
  }
  if (start < 0) {
    for (let i = 0; i <= length - PNG_SIGNATURE_CRLF.length; i += 1) {
      if (matchesAt(input, i, PNG_SIGNATURE_CRLF)) {
        start = i;
        crlf = true;
        break;
      }
    }
  }
  if (start < 0) {
    return null;
  }

  /** @type {Uint8Array} */
  let normalized;
  if (crlf) {
    // Reverse CRLF translation: drop a 0x0D that was inserted before a 0x0A.
    /** @type {number[]} */
    const repaired = [];
    for (let i = start; i < length; i += 1) {
      const b = input[i] & 0xff;
      if (b === 0x0d && i + 1 < length && (input[i + 1] & 0xff) === 0x0a) {
        continue;
      }
      repaired.push(b);
    }
    normalized = Uint8Array.from(repaired);
  } else if (input instanceof Uint8Array) {
    normalized = input.subarray(start);
  } else {
    /** @type {number[]} */
    const copy = [];
    for (let i = start; i < length; i += 1) {
      copy.push(input[i] & 0xff);
    }
    normalized = Uint8Array.from(copy);
  }

  if (normalized.length < 33) {
    return null;
  }
  if (
    normalized[12] !== 0x49 ||
    normalized[13] !== 0x48 ||
    normalized[14] !== 0x44 ||
    normalized[15] !== 0x52
  ) {
    return null;
  }
  const width =
    ((normalized[16] << 24) |
      (normalized[17] << 16) |
      (normalized[18] << 8) |
      normalized[19]) >>>
    0;
  const height =
    ((normalized[20] << 24) |
      (normalized[21] << 16) |
      (normalized[22] << 8) |
      normalized[23]) >>>
    0;
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) {
    return null;
  }

  let end = normalized.length;
  for (let i = 33; i <= normalized.length - PNG_IEND.length; i += 1) {
    if (matchesAt(normalized, i, PNG_IEND)) {
      end = i + PNG_IEND.length;
      break;
    }
  }
  return { bytes: normalized.slice(0, end), width, height };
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
 * Reads PNG or JPEG dimensions from encoded bytes.
 * @param {Uint8Array | ArrayLike<number>} bytes
 * @returns {{ width: number, height: number, mime: string, bytes?: Uint8Array } | null}
 */
function detectImageSize(bytes) {
  if (!bytes || typeof bytes.length !== "number") {
    return null;
  }
  const png = findPngBytes(bytes);
  if (png) {
    return { width: png.width, height: png.height, mime: "image/png", bytes: png.bytes };
  }
  const jpeg = parseJpegSize(bytes);
  if (jpeg) {
    return { width: jpeg.width, height: jpeg.height, mime: "image/jpeg" };
  }
  return null;
}

module.exports = {
  base64ToBytes,
  bytesToBase64,
  bytesToUtf8,
  detectImageSize,
  findPngBytes,
  parseJpegSize,
};
