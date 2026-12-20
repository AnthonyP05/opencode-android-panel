import { randomUUID } from "node:crypto";
import type { FilmstripEntry, TouchTrailEvent } from "../types.ts";

export const FILMSTRIP_DEFAULT_MAX_ENTRIES = 12;
export const TOUCH_TRAIL_MAX_ENTRIES = 20;
export const TOUCH_TRAIL_TTL_MS = 10_000;

export type FilmstripListEntry = Omit<FilmstripEntry, "dataBase64"> & { dataBase64?: string };

/**
 * Per-session ring buffer of filmstrip frames. Newest entries are at the end of
 * the buffer and `list()` returns entries in chronological (oldest -> newest) order.
 */
export class FilmstripStore {
  private readonly maxEntries: number;
  private readonly sessions = new Map<string, FilmstripEntry[]>();

  constructor(maxEntriesOrOptions?: number | { maxEntries?: number; filmstrip?: { maxEntries?: number } }) {
    let max = FILMSTRIP_DEFAULT_MAX_ENTRIES;
    if (typeof maxEntriesOrOptions === "number" && Number.isFinite(maxEntriesOrOptions)) {
      max = Math.floor(maxEntriesOrOptions);
    } else if (maxEntriesOrOptions && typeof maxEntriesOrOptions === "object") {
      const nested = maxEntriesOrOptions.filmstrip?.maxEntries;
      const direct = maxEntriesOrOptions.maxEntries;
      if (typeof nested === "number" && Number.isFinite(nested)) max = Math.floor(nested);
      else if (typeof direct === "number" && Number.isFinite(direct)) max = Math.floor(direct);
    }
    this.maxEntries = Math.max(1, max);
  }

  record(entry: Omit<FilmstripEntry, "id">): FilmstripEntry {
    const stored: FilmstripEntry = { ...entry, id: `film_${randomUUID()}` };
    let entries = this.sessions.get(entry.sessionID);
    if (!entries) {
      entries = [];
      this.sessions.set(entry.sessionID, entries);
    }
    entries.push(stored);
    if (entries.length > this.maxEntries) {
      entries.splice(0, entries.length - this.maxEntries);
    }
    return stored;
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
