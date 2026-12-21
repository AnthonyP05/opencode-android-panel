import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { EncodedFrame, Rotation } from "../types.ts";
import { AndroidPanelError } from "../util/errors.ts";
import type { FrameHub } from "./frame-hub.ts";

export interface LocalWsTicket {
  url: string;
  token: string;
  expiresAt: number;
}

export interface LocalWsServerOptions {
  ticketTtlMs?: number;
  heartbeatIntervalMs?: number;
  maxBufferedBytes?: number;
  /** WebSocket ping interval; a client that misses one pong is terminated. */
  pingIntervalMs?: number;
  /**
   * Interface to listen on. Defaults to `127.0.0.1` (loopback only). Any other
   * value (`0.0.0.0`, `::`, a LAN or VPN address) makes the frame socket
   * reachable from that network; every connection still needs a single-use
   * ticket, but frames then travel unencrypted, so only use it on a trusted
   * network.
   */
  host?: string;
  /**
   * Host name or address written into ticket URLs. Defaults to `host`, or to
   * loopback when `host` is a wildcard address. Set it when clients reach this
   * machine under another name than the one it listens on.
   */
  publicHost?: string;
}

interface TicketRecord {
  token: string;
  sessionID: string;
  viewerId: string;
  hub: FrameHub;
  expiresAt: number;
}

interface ConnectionRecord {
  ws: WebSocket;
  ticket: TicketRecord;
  initKey: string;
  closed: boolean;
  unsubscribe: () => void;
  heartbeatTimer: NodeJS.Timeout | null;
  pingTimer: NodeJS.Timeout | null;
  /** Sequence number of the last frame written to this socket (0: none yet). */
  lastSentSeq: number;
  /** Runs while a frame was skipped for backpressure and the newest one is still owed. */
  catchUpTimer: NodeJS.Timeout | null;
  /** Set by every pong; cleared when a ping is sent. */
  alive: boolean;
  cleanup: () => void;
  closeSocket: (code: number, reason: string) => void;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_TICKET_TTL_MS = 60_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_MAX_BUFFERED_BYTES = 1_048_576;
const DEFAULT_PING_INTERVAL_MS = 15_000;
const TICKET_SWEEP_INTERVAL_MS = 10_000;
/** How often a congested connection is checked for room to send the newest frame. */
const CATCH_UP_INTERVAL_MS = 40;
/** Clients only send control frames; cap inbound messages. */
const MAX_INBOUND_PAYLOAD_BYTES = 64 * 1024;

/** A bare host name or IP literal: nothing that could smuggle a path, port or credentials into a URL. */
function normalizeHost(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let host = value.trim();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.length === 0 || host.length > 255) return undefined;
  if (!/^[A-Za-z0-9._:%-]+$/.test(host)) return undefined;
  return host;
}

/** Host part of a URL: IPv6 literals are bracketed (and a zone ID's `%` escaped). */
function formatUrlHost(host: string): string {
  return host.includes(":") ? `[${host.replace(/%/g, "%25")}]` : host;
}

/** The address clients should dial for a listen address (wildcards map to loopback). */
function defaultPublicHost(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::" || host === "::0") return "::1";
  return host;
}

function safeEqualToken(expected: string, candidate: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractToken(req: IncomingMessage): string | null {
  try {
    const url = new URL(req.url ?? "/", "ws://127.0.0.1");
    const queryToken = url.searchParams.get("token");
    if (queryToken && queryToken.length > 0) return queryToken;
  } catch {
    // Fall through to header check.
  }
  const header = req.headers["x-android-panel-token"];
  if (typeof header === "string" && header.length > 0) return header;
  if (Array.isArray(header) && header.length > 0 && header[0]) return header[0];
  return null;
}

/**
 * WebSocket frame server on an ephemeral port, bound to 127.0.0.1 unless a
 * `host` is given. Clients authenticate with a short-lived, single-use random
 * ticket token supplied as `?token=` or the `x-android-panel-token` header.
 * Connections are pinged every 15 s and terminated when a pong is missed.
 *
 * Every published frame is pushed as it arrives. A connection that cannot keep
 * up skips frames instead of queueing them, and always receives the newest
 * frame as soon as it has room again, so a slow client lags by at most one
 * frame rather than by its backlog.
 */
export class LocalWsServer {
  private readonly httpServer: Server;
  private readonly wss: WebSocketServer;
  private readonly tickets = new Map<string, TicketRecord>();
  private readonly connections = new Set<ConnectionRecord>();
  private readonly viewerRefs = new Map<FrameHub, Map<string, number>>();
  private readonly ticketTtlMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly maxBufferedBytes: number;
  private readonly pingIntervalMs: number;
  private readonly host: string;
  private readonly urlHost: string;
  private readonly readyPromise: Promise<number>;
  private readonly cleanupTimer: NodeJS.Timeout;
  private port: number | null = null;
  private closed = false;

  constructor(options: LocalWsServerOptions = {}) {
    this.host = normalizeHost(options.host) ?? DEFAULT_HOST;
    this.urlHost = formatUrlHost(normalizeHost(options.publicHost) ?? defaultPublicHost(this.host));
    this.ticketTtlMs =
      typeof options.ticketTtlMs === "number" && options.ticketTtlMs > 0 ? options.ticketTtlMs : DEFAULT_TICKET_TTL_MS;
    this.heartbeatIntervalMs =
      typeof options.heartbeatIntervalMs === "number" && options.heartbeatIntervalMs > 0
        ? options.heartbeatIntervalMs
        : DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.maxBufferedBytes =
      typeof options.maxBufferedBytes === "number" && options.maxBufferedBytes > 0
        ? options.maxBufferedBytes
        : DEFAULT_MAX_BUFFERED_BYTES;
    this.pingIntervalMs =
      typeof options.pingIntervalMs === "number" && options.pingIntervalMs > 0
        ? options.pingIntervalMs
        : DEFAULT_PING_INTERVAL_MS;

    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: MAX_INBOUND_PAYLOAD_BYTES,
    });
    this.httpServer = createServer((_req, res) => {
      res.statusCode = 404;
      res.end("Not found");
    });

    this.httpServer.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket as Duplex, head);
    });

    this.readyPromise = new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => {
        this.httpServer.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.httpServer.removeListener("error", onError);
        const address = this.httpServer.address();
        if (address && typeof address === "object") {
          this.port = address.port;
          resolve(address.port);
        } else {
          reject(new Error("Failed to bind local WebSocket server"));
        }
      };
      this.httpServer.once("error", onError);
      this.httpServer.once("listening", onListening);
    });
    // Prevent unhandled rejection warnings if the server fails before issueTicket is called.
    void this.readyPromise.catch(() => {});
    this.httpServer.listen(0, this.host);
    this.httpServer.on("error", () => {});

    this.cleanupTimer = setInterval(() => {
      this.pruneTickets();
    }, TICKET_SWEEP_INTERVAL_MS);
    this.cleanupTimer.unref?.();
  }

  async issueTicket(opts: {
    sessionID: string;
    viewerId: string;
    hub: FrameHub;
  }): Promise<{ url: string; token: string; expiresAt: number }> {
    if (this.closed) {
      throw new AndroidPanelError("COMMAND_FAILED", "Local WebSocket server is closed");
    }
    const port = await this.readyPromise;
    this.pruneTickets();
    const token = randomBytes(32).toString("hex");
    const expiresAt = Date.now() + this.ticketTtlMs;
    this.tickets.set(token, {
      token,
      sessionID: opts.sessionID,
      viewerId: opts.viewerId,
      hub: opts.hub,
      expiresAt,
    });
    return { url: `ws://${this.urlHost}:${port}/?token=${token}`, token, expiresAt };
  }

  /** The interface this server listens on (`127.0.0.1` unless configured otherwise). */
  getHost(): string {
    return this.host;
  }

  revokeSession(sessionID: string): void {
    for (const [token, ticket] of Array.from(this.tickets.entries())) {
      if (ticket.sessionID === sessionID) this.tickets.delete(token);
    }
    for (const record of Array.from(this.connections)) {
      if (record.ticket.sessionID === sessionID) {
        record.closeSocket(4001, "Session revoked");
      }
    }
  }

  revokeViewer(sessionID: string, viewerId: string): void {
    for (const [token, ticket] of Array.from(this.tickets.entries())) {
      if (ticket.sessionID === sessionID && ticket.viewerId === viewerId) this.tickets.delete(token);
    }
    for (const record of Array.from(this.connections)) {
      if (record.ticket.sessionID === sessionID && record.ticket.viewerId === viewerId) {
        record.closeSocket(4001, "Viewer revoked");
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.tickets.clear();
    for (const record of Array.from(this.connections)) {
      record.closeSocket(1001, "Server closing");
    }
    for (const client of this.wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore terminate errors.
      }
    }
    await new Promise<void>((resolve) => {
      try {
        this.wss.close(() => resolve());
      } catch {
        resolve();
      }
    });
    await new Promise<void>((resolve) => {
      try {
        this.httpServer.close(() => resolve());
      } catch {
        resolve();
      }
      this.httpServer.closeAllConnections?.();
    });
  }

  // ---------------------------------------------------------------------------

  private pruneTickets(now: number = Date.now()): void {
    for (const [token, ticket] of Array.from(this.tickets.entries())) {
      if (ticket.expiresAt <= now) this.tickets.delete(token);
    }
  }

  private findValidTicket(candidate: string): TicketRecord | null {
    this.pruneTickets();
    let found: TicketRecord | null = null;
    for (const ticket of this.tickets.values()) {
      if (safeEqualToken(ticket.token, candidate)) {
        found = ticket;
      }
    }
    return found;
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.closed) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    const candidate = extractToken(req);
    const ticket = candidate ? this.findValidTicket(candidate) : null;
    if (!ticket) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }
    // Tickets are single-use: a leaked URL cannot open a second viewer.
    this.tickets.delete(ticket.token);
    try {
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.attachConnection(ws, ticket);
      });
    } catch {
      try {
        socket.destroy();
      } catch {
        // Ignore destroy errors.
      }
    }
  }

  private acquireViewer(hub: FrameHub, viewerId: string): void {
    let refs = this.viewerRefs.get(hub);
    if (!refs) {
      refs = new Map<string, number>();
      this.viewerRefs.set(hub, refs);
    }
    const count = refs.get(viewerId) ?? 0;
    refs.set(viewerId, count + 1);
    if (count === 0) hub.addViewer(viewerId);
  }

  private releaseViewer(hub: FrameHub, viewerId: string): void {
    const refs = this.viewerRefs.get(hub);
    if (!refs) return;
    const count = refs.get(viewerId) ?? 0;
    if (count <= 1) {
      refs.delete(viewerId);
      if (refs.size === 0) this.viewerRefs.delete(hub);
      hub.removeViewer(viewerId);
    } else {
      refs.set(viewerId, count - 1);
    }
  }

  private attachConnection(ws: WebSocket, ticket: TicketRecord): void {
    const record: ConnectionRecord = {
      ws,
      ticket,
      initKey: "",
      closed: false,
      unsubscribe: () => {},
      heartbeatTimer: null,
      pingTimer: null,
      lastSentSeq: 0,
      catchUpTimer: null,
      alive: true,
      cleanup: () => {},
      closeSocket: () => {},
    };

    const cleanup = () => {
      if (record.closed) return;
      record.closed = true;
      try {
        record.unsubscribe();
      } catch {
        // Ignore unsubscribe errors.
      }
      if (record.heartbeatTimer) {
        clearInterval(record.heartbeatTimer);
        record.heartbeatTimer = null;
      }
      if (record.catchUpTimer) {
        clearTimeout(record.catchUpTimer);
        record.catchUpTimer = null;
      }
      if (record.pingTimer) {
        clearInterval(record.pingTimer);
        record.pingTimer = null;
      }
      this.connections.delete(record);
      this.releaseViewer(ticket.hub, ticket.viewerId);
    };
    const closeSocket = (code: number, reason: string) => {
      cleanup();
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(code, reason);
        } else if (ws.readyState !== WebSocket.CLOSED) {
          ws.terminate();
        }
      } catch {
        try {
          ws.terminate();
        } catch {
          // Ignore terminate errors.
        }
      }
    };
    record.cleanup = cleanup;
    record.closeSocket = closeSocket;

    this.connections.add(record);
    this.acquireViewer(ticket.hub, ticket.viewerId);

    /** Writes one frame unless the socket is congested. Returns false when it was skipped. */
    const sendFrame = (frame: EncodedFrame, withInit: boolean): boolean => {
      if (ws.bufferedAmount > this.maxBufferedBytes) return false;
      if (withInit) this.sendInitFromFrame(record, frame);
      try {
        ws.send(frame.bytes, { binary: true });
      } catch {
        // Ignore send errors; close handler cleans up.
      }
      record.lastSentSeq = frame.seq;
      return true;
    };
    // A skipped frame may be the last one for a long time (the screen stops
    // changing): without this the client would sit on an outdated picture
    // until the next change. Deliver the newest frame once there is room.
    const scheduleCatchUp = () => {
      if (record.closed || record.catchUpTimer) return;
      record.catchUpTimer = setTimeout(() => {
        record.catchUpTimer = null;
        if (record.closed || ws.readyState !== WebSocket.OPEN) return;
        const newest = ticket.hub.getLatestFrame();
        if (!newest || newest.seq === record.lastSentSeq) return;
        if (!sendFrame(newest, true)) scheduleCatchUp();
      }, CATCH_UP_INTERVAL_MS);
      record.catchUpTimer.unref?.();
    };

    record.unsubscribe = ticket.hub.subscribeFrames((frame) => {
      if (record.closed) return;
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!sendFrame(frame, true)) scheduleCatchUp();
    });

    this.sendInitial(record);
    const latest = ticket.hub.getLatestFrame();
    if (latest && ws.readyState === WebSocket.OPEN) {
      // `sendInitial` just described this frame; no second init message.
      if (!sendFrame(latest, false)) scheduleCatchUp();
    }

    record.heartbeatTimer = setInterval(() => {
      if (record.closed) return;
      ticket.hub.heartbeatViewer(ticket.viewerId);
    }, this.heartbeatIntervalMs);
    record.heartbeatTimer.unref?.();

    // Liveness: a half-open socket (sleeping laptop, killed client) never sends
    // a close frame, so ping and terminate when the previous ping went unanswered.
    ws.on("pong", () => {
      record.alive = true;
    });
    record.pingTimer = setInterval(() => {
      if (record.closed) return;
      if (!record.alive) {
        cleanup();
        try {
          ws.terminate();
        } catch {
          // Ignore terminate errors.
        }
        return;
      }
      record.alive = false;
      try {
        ws.ping();
      } catch {
        // Ignore ping errors; the close handler cleans up.
      }
    }, this.pingIntervalMs);
    record.pingTimer.unref?.();

    ws.on("close", cleanup);
    ws.on("error", () => {
      cleanup();
    });
  }

  private sendInitial(record: ConnectionRecord): void {
    const ws = record.ws;
    if (ws.readyState !== WebSocket.OPEN) return;
    const hub = record.ticket.hub;
    const latest = hub.getLatestFrame();
    const state = hub.getState();
    const mime = latest?.mime ?? "image/jpeg";
    const width = latest?.width ?? state.width ?? 0;
    const height = latest?.height ?? state.height ?? 0;
    const deviceWidth = latest?.deviceWidth ?? 0;
    const deviceHeight = latest?.deviceHeight ?? 0;
    const rotation: Rotation = latest?.rotation ?? 0;
    const backend = latest?.backend ?? state.backend ?? null;
    const seq = latest?.seq ?? 0;
    const key = `${mime}|${width}|${height}|${deviceWidth}|${deviceHeight}|${rotation}|${backend ?? ""}`;
    record.initKey = key;
    try {
      ws.send(
        JSON.stringify({
          type: "init",
          seq,
          mime,
          width,
          height,
          deviceWidth,
          deviceHeight,
          rotation,
          backend,
        }),
      );
    } catch {
      // Ignore send errors.
    }
  }

  private sendInitFromFrame(record: ConnectionRecord, frame: EncodedFrame): void {
    const ws = record.ws;
    if (ws.readyState !== WebSocket.OPEN) return;
    const key = `${frame.mime}|${frame.width}|${frame.height}|${frame.deviceWidth}|${frame.deviceHeight}|${frame.rotation}|${frame.backend}`;
    if (key === record.initKey) return;
    record.initKey = key;
    try {
      ws.send(
        JSON.stringify({
          type: "init",
          seq: frame.seq,
          mime: frame.mime,
          width: frame.width,
          height: frame.height,
          deviceWidth: frame.deviceWidth,
          deviceHeight: frame.deviceHeight,
          rotation: frame.rotation,
          backend: frame.backend,
        }),
      );
    } catch {
      // Ignore send errors.
    }
  }
}

function rejectUpgrade(socket: Duplex, statusCode: number, statusText: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // Ignore write errors.
  }
  try {
    socket.destroy();
  } catch {
    // Ignore destroy errors.
  }
}
