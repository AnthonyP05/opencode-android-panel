import { randomUUID } from "node:crypto";
import type { FilmstripEntry, TouchTrailEvent } from "../types";

export const FILMSTRIP_DEFAULT_MAX_ENTRIES = 12;
/** Total image memory kept per session (base64 characters ~ bytes); oldest entries are evicted first. */
export const FILMSTRIP_DEFAULT_MAX_SESSION_BYTES = 12 * 1024 * 1024;
export const TOUCH_TRAIL_MAX_ENTRIES = 20;
export const TOUCH_TRAIL_TTL_MS = 10_000;

export type FilmstripListEntry = Omit<FilmstripEntry, "dataBase64"> & { dataBase64?: string };

/** Fixed per-entry overhead (metadata strings, object headers) added to the image size. */
const ENTRY_OVERHEAD_BYTES = 512;

function entryBytes(entry: FilmstripEntry): number {
  const data = typeof entry.dataBase64 === "string" ? entry.dataBase64.length : 0;
  return data + ENTRY_OVERHEAD_BYTES;
}

/**
 * Per-session ring buffer of filmstrip frames, bounded by entry count and by a
 * total memory budget (~12 MiB per session). Newest entries are at the end of
 * the buffer and `list()` returns entries in chronological (oldest -> newest) order.
 * The newest entry is always kept, even when it alone exceeds the budget.
 */
export class FilmstripStore {
  private readonly maxEntries: number;
  private readonly maxSessionBytes: number;
  private readonly sessions = new Map<string, FilmstripEntry[]>();
  private readonly sessionBytes = new Map<string, number>();

  constructor(
    maxEntriesOrOptions?:
      | number
      | { maxEntries?: number; maxSessionBytes?: number; filmstrip?: { maxEntries?: number } },
  ) {
    let max = FILMSTRIP_DEFAULT_MAX_ENTRIES;
    let maxBytes = FILMSTRIP_DEFAULT_MAX_SESSION_BYTES;
    if (typeof maxEntriesOrOptions === "number" && Number.isFinite(maxEntriesOrOptions)) {
      max = Math.floor(maxEntriesOrOptions);
    } else if (maxEntriesOrOptions && typeof maxEntriesOrOptions === "object") {
      const nested = maxEntriesOrOptions.filmstrip?.maxEntries;
      const direct = maxEntriesOrOptions.maxEntries;
      if (typeof nested === "number" && Number.isFinite(nested)) max = Math.floor(nested);
      else if (typeof direct === "number" && Number.isFinite(direct)) max = Math.floor(direct);
      const bytes = maxEntriesOrOptions.maxSessionBytes;
      if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) maxBytes = Math.floor(bytes);
    }
    this.maxEntries = Math.max(1, max);
    this.maxSessionBytes = Math.max(1, maxBytes);
  }

  record(entry: Omit<FilmstripEntry, "id">): FilmstripEntry {
    const stored: FilmstripEntry = { ...entry, id: `film_${randomUUID()}` };
    let entries = this.sessions.get(entry.sessionID);
    if (!entries) {
      entries = [];
      this.sessions.set(entry.sessionID, entries);
    }
    entries.push(stored);
    let bytes = (this.sessionBytes.get(entry.sessionID) ?? 0) + entryBytes(stored);
    while (entries.length > this.maxEntries || (bytes > this.maxSessionBytes && entries.length > 1)) {
      const evicted = entries.shift();
      if (!evicted) break;
      bytes -= entryBytes(evicted);
    }
    this.sessionBytes.set(entry.sessionID, Math.max(0, bytes));
    return stored;
  }

  /** Approximate image memory currently held for a session. */
  bytes(sessionID: string): number {
    return this.sessionBytes.get(sessionID) ?? 0;
  }

  list(sessionID: string, opts?: { includeData?: boolean }): FilmstripListEntry[] {
    const entries = this.sessions.get(sessionID);
    if (!entries) return [];
    const includeData = opts?.includeData === true;
    return entries.map((entry) => {
      if (includeData) return { ...entry };
      const { dataBase64: _data, ...rest } = entry;
      return rest;
    });
  }

  get(sessionID: string, entryId: string): FilmstripEntry | undefined {
    const entries = this.sessions.get(sessionID);
    if (!entries) return undefined;
    return entries.find((entry) => entry.id === entryId);
  }

  count(sessionID: string): number {
    return this.sessions.get(sessionID)?.length ?? 0;
  }

  clear(sessionID: string): void {
    this.sessions.delete(sessionID);
    this.sessionBytes.delete(sessionID);
  }
}

/**
 * Tracks recent touch trail events per session (ring buffer of 20, TTL 10s).
 * `record()` returns the newly created event so callers can broadcast it.
 */
export class TouchTrailTracker {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly sessions = new Map<string, TouchTrailEvent[]>();

  constructor(opts?: { maxEntries?: number; ttlMs?: number }) {
    const max = typeof opts?.maxEntries === "number" && Number.isFinite(opts.maxEntries) ? opts.maxEntries : TOUCH_TRAIL_MAX_ENTRIES;
    const ttl = typeof opts?.ttlMs === "number" && Number.isFinite(opts.ttlMs) ? opts.ttlMs : TOUCH_TRAIL_TTL_MS;
    this.maxEntries = Math.max(1, Math.floor(max));
    this.ttlMs = Math.max(0, ttl);
  }

  record(input: Omit<TouchTrailEvent, "id" | "at">): TouchTrailEvent {
    const now = Date.now();
    const event: TouchTrailEvent = { ...input, id: `touch_${randomUUID()}`, at: now };
    let list = this.sessions.get(input.sessionID);
    if (!list) {
      list = [];
      this.sessions.set(input.sessionID, list);
    }
    this.prune(list, now);
    list.push(event);
    if (list.length > this.maxEntries) {
      list.splice(0, list.length - this.maxEntries);
    }
    return event;
  }

  recent(sessionID: string): TouchTrailEvent[] {
    const list = this.sessions.get(sessionID);
    if (!list) return [];
    const now = Date.now();
    this.prune(list, now);
    if (list.length === 0) {
      this.sessions.delete(sessionID);
      return [];
    }
    return [...list];
  }

  clear(sessionID: string): void {
    this.sessions.delete(sessionID);
  }

  private prune(list: TouchTrailEvent[], now: number): void {
    let cut = 0;
    while (cut < list.length && now - list[cut].at > this.ttlMs) cut++;
    if (cut > 0) list.splice(0, cut);
  }
}
