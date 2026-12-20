import { createHash } from "node:crypto";

/**
 * Return the first `len` hex characters of the SHA-256 digest of `data`.
 */
export function shortHash(data: Buffer | Uint8Array | string, len = 16): string {
  const hash = createHash("sha256");
  if (typeof data === "string") hash.update(data, "utf8");
  else hash.update(data);
  const digest = hash.digest("hex");
  const requested = Number.isFinite(len) ? Math.floor(len) : 16;
  const size = Math.max(1, Math.min(requested, digest.length));
  return digest.slice(0, size);
}
