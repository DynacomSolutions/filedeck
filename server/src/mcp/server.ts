import type { DrainResult } from "../shutdown.ts";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer, type Server as TlsServer } from "node:https";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ErrorCode, McpError, isInitializeRequest, SubscribeRequestSchema, UnsubscribeRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { matchesHostList } from "../request-guard.ts";
import type { HubCaller } from "./hub-call.ts";
import { ToolError } from "./hub-call.ts";
import { CONTRACT, LIST_URI, eventIdOf, type McpEventSink, type McpModule, type McpRelease, type McpSession, type McpUpdate } from "./events.ts";
import { Scope, type Grant, type GrantStore } from "./grants.ts";

import { McpMetrics } from "./metrics.ts";

/**
 * The MCP listener: MCP 2025-06-18 and later, streamable HTTP, on a port of its own. Paths:
 *   /mcp           the MCP endpoint (bearer token)
 *   /mcp/healthz   liveness: 200 while this listener accepts requests (also while draining)
 *   /mcp/readyz    readiness: 200 while it takes new sessions, 503 from the start of a drain
 * One session has one `McpServer`. Subscriptions are per session and end with it.
 */

const dirId = (d: string): string | undefined => {
  try {
    const st = statSync(d);
    return `${st.dev}:${st.ino}`;
  } catch {
    return undefined;
  }
};

export const MCP_PATH = "/mcp";
const MAX_BODY = 4 * 1024 * 1024;
const MAX_SUBSCRIPTIONS = 256;
const MAX_SESSIONS = 256;
/** Sessions of one grant, when the options give no other number (FILEDECK_MCP_SESSIONS_PER_GRANT). */
export const SESSIONS_PER_GRANT = 32;
/** A stream with more than this many bytes queued is a client that does not read: its session ends. */
const MAX_BACKLOG = 1024 * 1024;
/** Maximum time allowed to finish sending a POST request body (ms). */
const BODY_TIMEOUT_MS = 30_000;
/** Maximum time a buffered response may stall without draining before being cut (ms). */
const WRITE_STALL_MS = 15_000;

class BodyTimeoutError extends Error {}

export interface McpHttpOptions {
  grants: GrantStore;
  /** the caller for an account (sign-in on) or for the open hub (undefined) */
  callerFor: (account: string | undefined) => HubCaller;
  /** sign-in is on: a grant then needs an account */
  signIn: boolean;
  /** the account of a grant that names none (FILEDECK_MCP_ACCOUNT) */
  defaultAccount?: string;
  /** serve HTTPS with these PEM files, and read them again when they change */
  tls?: { cert: string; key: string };
  modules: McpModule[];
  metrics: McpMetrics;
  /** Host values the listener serves (FILEDECK_MCP_ALLOWED_HOSTS); empty = any */
  allowedHosts: string[];
  /** most open sessions of one grant (default 32); a new session beyond it ends the oldest idle session of the grant */
  sessionsPerGrant?: number;
  /**
   * bytes queued on one event stream before its session ends, and on one answer to a POST before its connection is cut (default 1 MiB): a client
   * that does not read. A test sets it.
   */
  maxBacklog?: number;
  /** most open sessions in all (default 256); a test sets it */
  maxSessions?: number;
  /** serve stateless Streamable HTTP on POST /mcp (no Mcp-Session-Id, no GET/DELETE, no background watches) */
  stateless?: boolean;
  serverVersion: string;
  /** Whether the hub's own listener answers; liveness and readiness need it too (main.ts asks /healthz on loopback). Default: always true. */
  hubHealthy?: () => Promise<boolean>;
  /** Whether the hub is ready (a real warm check, false from the start of a drain). Asked by /mcp/readyz only; liveness keeps `hubHealthy`. Default: `hubHealthy`. */
  hubReady?: () => Promise<boolean>;
  /** a session with no request and no open stream for this long is closed */
  idleMs?: number;
  /** keep-alive comment on an open stream, in ms */
  keepAliveMs?: number;
  /** maximum time to read a POST request body in ms (default 30s) */
  bodyTimeoutMs?: number;
  /** maximum time a buffered response may stall without draining in ms (default 15s) */
  writeStallMs?: number;
  log?: (msg: string) => void;
}

interface Session {
  id: string;
  grantId: string;
  grantFingerprint: string;
  audience: string;
  info: McpSession;
  mcp: McpServer;
  transport: StreamableHTTPServerTransport;
  subs: Map<string, McpRelease>;
  /** release of the list interest: set while the session has an open event stream (the watches that list_changed needs run only then) */
  listRelease?: McpRelease;
  lastSeen: number;
  /** open event streams (GET) */
  streams: number;
  /** the responses of those streams, the oldest first: what is queued on them is what a slow client has not read */
  streamRes: Set<ServerResponse>;
  /** notices that the server had no open stream for since the last notice that it wrote */
  missed: number;
  /** the requests of POSTs that the server has not answered yet, by JSON-RPC id: the call function ends the work of its POST */
  calls: Map<string | number, () => void>;
  closed: boolean;
  /** a slot is held for this session until it is in `sessions` (see `route`) */
  reserved: boolean;
  /** subscribes that wait for a module, by URI; an unsubscribe clears the entry, and the subscribe then releases what it got */
  pendingSubs: Set<string>;
}

/** The ids of the requests in a POST body (a message with a method and an id; a notification has no id). */
function requestIds(body: unknown): (string | number)[] {
  const out: (string | number)[] = [];
  for (const m of Array.isArray(body) ? body : [body]) {
    if (m && typeof m === "object" && "method" in m && "id" in m && (typeof m.id === "string" || typeof m.id === "number")) out.push(m.id);
  }
  return out;
}

/** The request ids that the notifications/cancelled in a POST body name. */
function cancelledIds(body: unknown): (string | number)[] {
  const out: (string | number)[] = [];
  for (const m of Array.isArray(body) ? body : [body]) {
    if (m && typeof m === "object" && "method" in m && m.method === "notifications/cancelled" && !("id" in m)) {
      const id = (m as { params?: { requestId?: unknown } }).params?.requestId;
      if (typeof id === "string" || typeof id === "number") out.push(id);
    }
  }
  return out;
}

export class McpHttp {
  readonly server: Server | TlsServer;
  private readonly sessions = new Map<string, Session>();
  private readonly callers = new Map<string, HubCaller>();
  /** the id and the notice count of each event stream (a GET response) */
  private readonly streams = new WeakMap<ServerResponse, { id: string; seq: number }>();
  /** one timer for the next idle expiry; it runs only while a session exists */
  private sweep?: NodeJS.Timeout;
  private readonly tlsWatchers = new Map<string, { w: FSWatcher; id: string }>();
  private tlsRefresh?: () => void;
  private stopping = false;
  /** sessions and subscriptions that were reserved and are not yet in the maps (see `route`) */
  private readonly pendingSessions = new Map<string, number>();
  private pendingTotal = 0;
  /** active stateless requests per grant and globally (for concurrency caps) */
  private readonly statelessInflightByGrant = new Map<string, number>();
  private statelessInflightTotal = 0;
  private inflight = 0;
  private idleWaiters: (() => void)[] = [];
  private drainStarted?: Promise<DrainResult>;
  private readonly handlers = new Set<Promise<unknown>>();

  constructor(private readonly o: McpHttpOptions) {
    const count = (f: (s: Session) => number) => () => {
      const m = new Map<string, number>();
      for (const s of this.sessions.values()) m.set(s.grantId, (m.get(s.grantId) ?? 0) + f(s));
      return m;
    };
    o.metrics.gauges = {
      sessions: count(() => 1),
      subscriptions: count((s) => s.subs.size),
      inflight: () => this.inflight,
      draining: () => this.draining,
      watches: o.metrics.gauges.watches,
      grants: () => o.grants.grants.map((g) => g.id),
    };
    const sink: McpEventSink = { updated: (u) => this.deliver(u), listChanged: (c) => this.deliverListChanged(c) };
    for (const m of o.modules) m.start(sink);
    o.grants.onRevoked((ids) => {
      for (const s of [...this.sessions.values()]) if (ids.includes(s.grantId)) void this.closeSession(s, "revoked");
    });
    const handler = (req: IncomingMessage, res: ServerResponse) => void this.handle(req, res);
    this.server = o.tls ? this.tlsServer(o.tls, handler) : createServer(handler);
    this.server.requestTimeout = 0;
    this.server.on("close", () => this.stopTlsWatch());
  }

  /** Closes the sessions that are idle, and arms one timer for the next expiry. With no session there is no timer. */
  private armSweep(): void {
    clearTimeout(this.sweep);
    this.sweep = undefined;
    if (this.stopping || this.sessions.size === 0) return;
    const idleMs = this.o.idleMs ?? 15 * 60_000;
    const t = Date.now();
    let next = Infinity;
    for (const s of [...this.sessions.values()]) {
      if (s.streams > 0) continue; // its end re-arms the timer
      const left = s.lastSeen + idleMs - t;
      if (left < 0) void this.closeSession(s, "idle");
      else next = Math.min(next, left);
    }
    if (next === Infinity) return;
    this.sweep = setTimeout(() => this.armSweep(), Math.max(next + 1, 50));
    this.sweep.unref();
  }

  /** The HTTPS server. The certificate and key are read again when their folder changes, and a changed pair is used for new connections (a renewal needs no restart). A dead watch is set again on each request and on each new connection. */
  private tlsServer(tls: { cert: string; key: string }, handler: (req: IncomingMessage, res: ServerResponse) => void): TlsServer {
    let cert = readFileSync(tls.cert);
    let key = readFileSync(tls.key);
    const server = createTlsServer({ cert, key, minVersion: "TLSv1.2" }, handler);
    // The files are read again when their folder changes (a mounted Secret is updated by a swap of the `..data` link, an event of the folder).
    // A watch that fails is logged once and set again; there is no interval.
    let reading = false;
    let again = false;
    const reread = (): void => {
      if (this.stopping) return;
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      void (async () => {
        try {
          do {
            again = false;
            try {
              const [c, k] = await Promise.all([readFile(tls.cert), readFile(tls.key)]);
              if (c.equals(cert) && k.equals(key)) continue;
              server.setSecureContext({ cert: c, key: k, minVersion: "TLSv1.2" });
              cert = c;
              key = k;
              this.o.log?.("mcp: the TLS certificate was read again");
            } catch (e) {
              this.o.log?.(`mcp: the TLS certificate was not reloaded: ${(e as Error).message}`);
            }
          } while (again && !this.stopping);
        } finally {
          reading = false;
        }
      })();
    };
    let warned = false;
    const arm = (d: string): void => {
      if (this.stopping || this.tlsWatchers.has(d)) return;
      const id = dirId(d);
      try {
        const w = watch(d, (kind, name) => {
          // the folder itself was renamed or removed: the watcher is dead from now on, and the next request sets it again
          if (kind === "rename" && name === path.basename(d) && this.tlsWatchers.get(d)?.w === w) this.tlsWatchers.get(d)!.id = "dead";
          reread();
        });
        w.on("error", (e) => {
          if (!warned) {
            warned = true;
            this.o.log?.(`mcp: the watch of ${d} failed and is set again: ${e.message}`);
          }
          w.close();
          if (this.tlsWatchers.get(d)?.w === w) this.tlsWatchers.delete(d);
          arm(d);
          reread();
        });
        if (id === undefined) w.close();
        else this.tlsWatchers.set(d, { w, id });
      } catch (e) {
        if (!warned) {
          warned = true;
          this.o.log?.(`mcp: the folder ${d} cannot be watched, it is tried again on the next request: ${(e as Error).message}`);
        }
      }
    };
    const dirs = [...new Set([path.dirname(tls.cert), path.dirname(tls.key)])];
    for (const d of dirs) arm(d);
    server.on("connection", () => this.tlsRefresh?.());
    // on demand, no timer: a folder that was replaced, or whose watch could not be set, is watched again and the files are read again
    this.tlsRefresh = () => {
      let again = false;
      for (const d of dirs) {
        const e = this.tlsWatchers.get(d);
        if (e && e.id === dirId(d)) continue;
        e?.w.close();
        this.tlsWatchers.delete(d);
        arm(d);
        again = true;
      }
      if (again) reread();
    };
    return server;
  }

  get draining(): boolean {
    return this.drainStarted !== undefined;
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  get subscriptionCount(): number {
    return [...this.sessions.values()].reduce((n, s) => n + s.subs.size, 0);
  }

  // ---- notifications ----

  /**
   * A client that does not read its stream: what is queued on it passes the limit, so its session ends (the client connects again and reads a baseline).
   */
  private slow(s: Session): boolean {
    const limit = this.o.maxBacklog ?? MAX_BACKLOG;
    for (const res of s.streamRes) {
      if (res.writableLength <= limit) continue;
      this.o.log?.(`mcp: the session of grant ${s.grantId} ends: its stream holds ${res.writableLength} bytes that the client has not read`);
      this.o.metrics.error(s.grantId, "notify");
      void this.closeSession(s, "error");
      return true;
    }
    return false;
  }

  /**
   * The stream fields of the next notice of a session: the id of the open event stream, and the number of this notice on it (1 for the first). With
   * no open stream the notice cannot be written (the transport has none to write to): it is counted, and the next notice that is written says how
   * many were lost (`missed`). The client reads these fields to see a gap (docs/mcp.md).
   */
  private stamp(s: Session): { streamId: string; seq: number; missed?: number } | undefined {
    for (const res of s.streamRes) {
      if (res.destroyed || res.writableEnded) continue;
      const st = this.streams.get(res);
      if (!st) continue;
      const out = { streamId: st.id, seq: ++st.seq, ...(s.missed ? { missed: s.missed } : {}) };
      s.missed = 0;
      return out;
    }
    s.missed++;
    return undefined;
  }

  /**
   * `_meta` of one notice. `eventId` is the same for the same audience, URI and revision (see `eventIdOf`), and is at the top of `_meta` and in
   * `_meta.filedeck`. One change that touches several resources gives one notice for each, with its own id and a shared `changeId`.
   */
  private meta(s: Session, audience: string | undefined, uri: string, revision: number, changeId: string | undefined) {
    const stream = this.stamp(s);
    if (!stream) return undefined;
    const eventId = eventIdOf(audience, uri, revision);
    return { eventId, filedeck: { eventId, revision, uri, ...(changeId ? { changeId } : {}), ...stream } };
  }

  private deliver(u: McpUpdate): void {
    for (const s of [...this.sessions.values()]) {
      if (!s.subs.has(u.uri) || s.closed || (u.audience !== undefined && u.audience !== s.audience) || this.slow(s)) continue;
      const meta = this.meta(s, u.audience, u.uri, u.revision, u.changeId);
      if (!meta) continue;
      this.o.metrics.notification(s.grantId, "resource_updated");
      s.mcp.server.sendResourceUpdated({ uri: u.uri, _meta: meta }).catch(() => this.o.metrics.error(s.grantId, "notify"));
    }
  }

  private deliverListChanged(c: { revision: number; audience?: string; changeId?: string; allows?: (session: McpSession) => boolean }): void {
    for (const s of [...this.sessions.values()]) {
      if (!s.listRelease || s.closed || (c.audience !== undefined && c.audience !== s.audience) || (c.allows && !c.allows(s.info)) || this.slow(s)) continue;
      const meta = this.meta(s, c.audience, LIST_URI, c.revision, c.changeId);
      if (!meta) continue;
      this.o.metrics.notification(s.grantId, "list_changed");
      s.mcp.server.notification({ method: "notifications/resources/list_changed", params: { _meta: meta } }).catch(() => this.o.metrics.error(s.grantId, "notify"));
    }
  }

  // ---- sessions ----

  private callerFor(audience: string): HubCaller {
    let c = this.callers.get(audience);
    if (!c) this.callers.set(audience, (c = this.o.callerFor(this.o.signIn ? audience : undefined)));
    return c;
  }

  /** The account a grant reads as: with sign-in off none (the empty audience). */
  private audienceOf(g: Grant): string {
    return this.o.signIn ? g.account ?? this.o.defaultAccount ?? "" : "";
  }

  private newSession(g: Grant): Session {
    const o = this.o;
    const audience = this.audienceOf(g);
    const info: McpSession = { grant: g.id, audience, scope: new Scope(g), call: this.callerFor(audience), metrics: o.metrics };
    const mcp = new McpServer(
      { name: "filedeck", title: "FileDeck", version: o.serverVersion },
      {
        capabilities: { resources: { subscribe: true, listChanged: true }, tools: {} },
        instructions:
          `FileDeck contract ${CONTRACT} (docs/mcp.md). Read-only tools and filedeck:// resources for nodes, scans, jobs and change events. ` +
          "Subscribe to a resource to get notifications/resources/updated, then read it: every body has `revision` and `updatedAt`. " +
          "Every notification has _meta.eventId (the same value is in _meta.filedeck.eventId): drop one that you already saw. " +
          "_meta.filedeck.streamId and .seq number the notices of one event stream: a new streamId, a seq that is not the last one plus 1, or `missed` is a gap. " +
          "The server keeps no history and cannot resume a stream (Last-Event-ID is ignored): " +
          "after a gap or a reconnect, subscribe again and read each resource (a baseline read) and compare revisions. A baseline read is not an event.",
      },
    );
    // A disconnected or cancelled POST can stop waiting for its answer before the SDK handler returns.
    const register = mcp.server.setRequestHandler.bind(mcp.server);
    mcp.server.setRequestHandler = (schema, handler) => register(schema, (request, extra) => {
      const handling = Promise.resolve().then(() => handler(request, extra));
      this.handlers.add(handling);
      return handling.finally(() => this.handlers.delete(handling));
    });
    for (const m of o.modules) m.register(mcp, info);
    const session: Session = { id: "", grantId: g.id, grantFingerprint: g.fingerprint, audience, info, mcp, transport: undefined as never, subs: new Map(), lastSeen: Date.now(), streams: 0, streamRes: new Set(), missed: 0, calls: new Map(), closed: false, reserved: false, pendingSubs: new Set() };
    session.transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        session.id = id;
        this.sessions.set(id, session);
        this.release(session);
        this.armSweep();
        o.metrics.sessionOpened(g.id);
        // the grant may have been removed or changed since the request was checked: such a session ends at once
        if (o.grants.grants.find((x) => x.id === g.id)?.fingerprint !== g.fingerprint) void this.closeSession(session, "revoked");
      },
      keepAliveMs: o.keepAliveMs ?? 15_000,
    });
    session.transport.onclose = () => void this.closeSession(session, "client");
    // the server has done the work of a request when it sends the answer; what is left is delivery to the client (see `route`)
    const send = session.transport.send.bind(session.transport);
    session.transport.send = async (msg, options) => {
      try {
        return await send(msg, options);
      } finally {
        if ("id" in msg && msg.id !== undefined && ("result" in msg || "error" in msg)) session.calls.get(msg.id)?.();
      }
    };
    mcp.server.setRequestHandler(SubscribeRequestSchema, async (req) => {
      // the URI is rebuilt from its decoded parts: `hq%30` and `hq0` are one resource, for the grant check and for the key of the subscription
      const uri = o.modules.map((m) => m.canonical?.(req.params.uri)).find((u) => u !== undefined) ?? req.params.uri;
      if (session.subs.has(uri) || session.pendingSubs.has(uri)) return {};
      if (!info.scope.allowsResource(uri)) throw new McpError(ErrorCode.InvalidParams, `forbidden: ${uri} is outside the grant`);
      // the slot is taken before the first await, so parallel subscribes cannot pass the limit together
      if (session.subs.size + session.pendingSubs.size >= MAX_SUBSCRIPTIONS) throw new McpError(ErrorCode.InvalidParams, `at most ${MAX_SUBSCRIPTIONS} subscriptions for each session`);
      session.pendingSubs.add(uri);
      let release: McpRelease | null = null;
      try {
        for (const m of o.modules) if ((release = await m.follow(uri, info))) break;
      } catch (e) {
        session.pendingSubs.delete(uri);
        throw new McpError(ErrorCode.InvalidParams, e instanceof ToolError ? e.message : `cannot subscribe to ${uri}`);
      }
      // an unsubscribe that came while this subscribe waited has cleared the entry: the subscription is then not made
      const wanted = session.pendingSubs.delete(uri);
      if (!release) throw new McpError(ErrorCode.InvalidParams, `unknown resource: ${uri}`);
      if (!wanted || session.closed || session.subs.has(uri)) {
        release();
        return {};
      }
      session.subs.set(uri, release);
      return {};
    });
    mcp.server.setRequestHandler(UnsubscribeRequestSchema, async (req) => {
      const uri = o.modules.map((m) => m.canonical?.(req.params.uri)).find((u) => u !== undefined) ?? req.params.uri;
      session.pendingSubs.delete(uri);
      session.subs.get(uri)?.();
      session.subs.delete(uri);
      return {};
    });
    return session;
  }

  /** Gives back the slot of a session that was reserved before it was in `sessions`. */
  private release(s: Session): void {
    if (!s.reserved) return;
    s.reserved = false;
    this.pendingTotal--;
    const n = (this.pendingSessions.get(s.grantId) ?? 1) - 1;
    if (n > 0) this.pendingSessions.set(s.grantId, n);
    else this.pendingSessions.delete(s.grantId);
  }

  private async closeSession(s: Session, reason: "client" | "idle" | "drain" | "revoked" | "error" | "evicted"): Promise<void> {
    if (s.closed) return;
    s.closed = true;
    this.release(s);
    if (s.id) this.sessions.delete(s.id);
    if (this.sessions.size === 0) {
      clearTimeout(this.sweep);
      this.sweep = undefined;
    }
    for (const r of s.subs.values()) r();
    s.subs.clear();
    s.listRelease?.();
    s.listRelease = undefined;
    this.o.metrics.sessionClosed(s.grantId, reason);
    s.transport.onclose = undefined;
    await s.mcp.close().catch(() => undefined);
  }

  /** The interest of a session in the list of resources: the modules keep the watches that the list needs, and `list_changed` reaches the session. */
  private followLists(info: McpSession): McpRelease {
    const releases = this.o.modules.map((m) => m.followList(info));
    return () => releases.forEach((r) => r());
  }

  // ---- HTTP ----

  private async hubUp(): Promise<boolean> {
    try {
      return (await this.o.hubHealthy?.()) ?? true;
    } catch {
      return false;
    }
  }

  private async hubReady(): Promise<boolean> {
    if (!this.o.hubReady) return this.hubUp();
    try {
      return await this.o.hubReady();
    } catch {
      return false;
    }
  }

  private reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    if (res.headersSent) return;
    const text = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json", "cache-control": "no-store", ...headers });
    res.end(text);
  }

  private rpcError(res: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}): void {
    this.reply(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
  }

  /** The grant whose token the request carries. */
  private grantOf(req: IncomingMessage): Grant | undefined {
    const m = /^bearer +(.+)$/i.exec(req.headers.authorization ?? "");
    return m ? this.o.grants.match(m[1]!.trim()) : undefined;
  }

  private readBody(req: IncomingMessage): Promise<unknown> {
    const timeoutMs = this.o.bodyTimeoutMs ?? BODY_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let n = 0;
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
        req.off("aborted", onAborted);
        req.off("close", onClose);
        fn();
      };
      const onData = (c: Buffer) => {
        n += c.length;
        if (n > MAX_BODY) {
          req.pause();
          return finish(() => reject(new RangeError("body too large")));
        }
        chunks.push(c);
      };
      const onEnd = () => {
        finish(() => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (e) {
            reject(e);
          }
        });
      };
      const onError = (e: Error) => finish(() => reject(e));
      const onAborted = () => finish(() => reject(new Error("request aborted")));
      const onClose = () => {
        if (!req.complete) finish(() => reject(new Error("request closed")));
      };
      const timer = setTimeout(() => {
        req.pause();
        finish(() => reject(new BodyTimeoutError("request body timeout")));
      }, timeoutMs);
      timer.unref();
      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      req.on("aborted", onAborted);
      req.on("close", onClose);
    });
  }

  /** Re-validates the bearer token and account identity after reading a potentially slow request body. */
  private async recheckGrant(req: IncomingMessage, res: ServerResponse, grant: Grant): Promise<Grant | undefined> {
    const { metrics } = this.o;
    const gid = grant.id;
    await this.o.grants.refresh();
    const fresh = this.grantOf(req);
    if (!fresh || fresh.id !== grant.id || fresh.fingerprint !== grant.fingerprint) {
      metrics.request(gid, "unauthorized");
      metrics.error(gid, "auth");
      this.reply(res, 401, { error: "unauthorized" }, { "www-authenticate": 'Bearer realm="filedeck-mcp"' });
      return undefined;
    }
    if (this.o.signIn) {
      const id = this.callerFor(this.audienceOf(fresh)).identity();
      if (id && "error" in id) {
        metrics.request(gid, "forbidden");
        metrics.error(gid, "auth");
        this.reply(res, 403, { error: `forbidden: ${id.error}` });
        return undefined;
      }
    }
    return fresh;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { metrics } = this.o;
    let grant: Grant | undefined;
    const gid = () => grant?.id ?? "none";
    try {
      const path = (req.url ?? "/").split("?")[0]!;
      // Probes first: no token, no data. Liveness answers whenever this listener answers; readiness fails from the start of a drain.
      if (path === `${MCP_PATH}/healthz`) return (await this.hubUp()) ? this.reply(res, 200, "ok") : this.reply(res, 503, "hub listener does not answer");
      if (path === `${MCP_PATH}/readyz`) {
        if (this.draining) return this.reply(res, 503, "draining");
        const ready = await this.hubReady();
        if (this.draining) return this.reply(res, 503, "draining");
        return ready ? this.reply(res, 200, "ready") : this.reply(res, 503, "hub listener does not answer");
      }
      if (path !== MCP_PATH && path !== `${MCP_PATH}/`) {
        metrics.request(gid(), "not_found");
        return this.reply(res, 404, { error: "not found" });
      }
      const host = (req.headers.host ?? "").toLowerCase();
      if (this.o.allowedHosts.length && !matchesHostList(host, this.o.allowedHosts)) {
        metrics.request(gid(), "bad_host");
        metrics.error(gid(), "protocol");
        return this.reply(res, 421, { error: "unknown host" });
      }
      // a browser page must not drive this listener (DNS rebinding): an Origin header is allowed only when it names this host
      const origin = req.headers.origin;
      if (origin !== undefined && (() => { try { return new URL(origin).host.toLowerCase() !== host; } catch { return true; } })()) {
        metrics.request(gid(), "bad_origin");
        metrics.error(gid(), "protocol");
        return this.reply(res, 403, { error: "origin not allowed" });
      }
      // a grant or token watch that died (a replaced folder, ENOSPC) is mended here, so a rotated or removed token is never accepted
      await this.o.grants.refresh();
      this.tlsRefresh?.();
      grant = this.grantOf(req);
      if (!grant) {
        metrics.request(gid(), "unauthorized");
        metrics.error(gid(), "auth");
        return this.reply(res, 401, { error: "unauthorized" }, { "www-authenticate": 'Bearer realm="filedeck-mcp"' });
      }
      // sign-in on: the grant reads as an account, and a grant without one is refused
      const id = this.o.signIn ? this.callerFor(this.audienceOf(grant)).identity() : undefined;
      if (id && "error" in id) {
        metrics.request(gid(), "forbidden");
        metrics.error(gid(), "auth");
        return this.reply(res, 403, { error: `forbidden: ${id.error}` });
      }
      await this.route(req, res, grant);
    } catch (e) {
      metrics.error(gid(), "internal");
      metrics.request(gid(), "error");
      this.o.log?.(`mcp: ${(e as Error).message}`);
      if (!res.headersSent) this.rpcError(res, 500, ErrorCode.InternalError, "internal error");
      else res.destroy();
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse, grant: Grant): Promise<void> {
    if (this.o.stateless) return this.routeStateless(req, res, grant);
    const { metrics } = this.o;
    const gid = grant.id;
    const method = req.method ?? "GET";
    const sid = req.headers["mcp-session-id"];
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      metrics.request(gid, "bad_method");
      return this.reply(res, 405, { error: "method not allowed" }, { allow: "GET, POST, DELETE" });
    }
    let body: unknown;
    if (method === "POST") {
      try {
        body = await this.readBody(req);
      } catch (e) {
        metrics.request(gid, "bad_body");
        metrics.error(gid, "protocol");
        if (e instanceof BodyTimeoutError) return this.rpcError(res, 408, ErrorCode.InvalidRequest, "request body timeout", { connection: "close" });
        return e instanceof RangeError ? this.rpcError(res, 413, ErrorCode.InvalidRequest, "request body too large") : this.rpcError(res, 400, ErrorCode.ParseError, "parse error");
      }
      const verified = await this.recheckGrant(req, res, grant);
      if (!verified) return;
      grant = verified;
    }
    let session: Session | undefined;
    if (typeof sid === "string") {
      session = this.sessions.get(sid);
      if (!session) {
        metrics.request(gid, "unknown_session");
        return this.rpcError(res, 404, ErrorCode.InvalidRequest, "session not found");
      }
      // a session belongs to the grant that opened it, as that grant was when it opened it
      if (session.grantId !== grant.id || session.grantFingerprint !== grant.fingerprint) {
        metrics.request(gid, "wrong_grant");
        metrics.error(gid, "auth");
        return this.rpcError(res, 403, ErrorCode.InvalidRequest, "the session belongs to another grant");
      }
    } else if (method === "POST" && isInitializeRequest(body)) {
      if (this.draining) {
        metrics.request(gid, "draining");
        return this.rpcError(res, 503, ErrorCode.InternalError, "the server is shutting down", { "retry-after": "1" });
      }
      // one grant may not fill the hub: at its own limit, the new session takes the place of one session of that grant. The session that goes is one with no
      // open event stream (a client that follows keeps its stream open), and among those the one with the oldest last request; with every stream open, the
      // one with the oldest last request. This comes before the check of the total, so a grant at its limit is never refused because the hub is full.
      const own = [...this.sessions.values()].filter((x) => x.grantId === grant!.id && !x.closed);
      if (own.length + (this.pendingSessions.get(grant.id) ?? 0) >= (this.o.sessionsPerGrant ?? SESSIONS_PER_GRANT) && own.length > 0) {
        const rank = (x: Session) => (x.streams > 0 ? 1 : 0);
        const victim = own.reduce((a, b) => (rank(b) < rank(a) || (rank(b) === rank(a) && b.lastSeen < a.lastSeen) ? b : a));
        void this.closeSession(victim, "evicted"); // the slot is free at once: `closeSession` leaves `sessions` before its first await
      }
      if (this.sessions.size + this.pendingTotal >= (this.o.maxSessions ?? MAX_SESSIONS)) {
        metrics.request(gid, "busy");
        return this.rpcError(res, 503, ErrorCode.InternalError, "too many sessions", { "retry-after": "5" });
      }
      session = this.newSession(grant);
      session.reserved = true;
      this.pendingSessions.set(grant.id, (this.pendingSessions.get(grant.id) ?? 0) + 1);
      this.pendingTotal++;
      try {
        await session.mcp.connect(session.transport);
      } catch (e) {
        this.release(session);
        throw e;
      }
      if (this.draining) {
        await this.closeSession(session, "drain");
        metrics.request(gid, "draining");
        return this.rpcError(res, 503, ErrorCode.InternalError, "the server is shutting down", { "retry-after": "1" });
      }
    } else {
      metrics.request(gid, "no_session");
      metrics.error(gid, "protocol");
      return this.rpcError(res, 400, ErrorCode.InvalidRequest, "the Mcp-Session-Id header is missing or the first request is not initialize");
    }
    if (this.draining && method !== "DELETE") {
      // a drain finishes the calls in flight and takes no new request; a notification or a response to the server may still pass
      const batch = Array.isArray(body) ? body : [body];
      const isNew = method === "GET" || batch.some((m) => m && typeof m === "object" && "method" in m && "id" in m);
      if (isNew) {
        metrics.request(gid, "draining");
        return this.rpcError(res, 503, ErrorCode.InternalError, "the server is shutting down", { "retry-after": "1" });
      }
    }
    const s = session;
    const track = method === "POST";
    const ids = track ? requestIds(body) : [];
    if (new Set(ids).size < ids.length || ids.some((id) => s.calls.has(id))) {
      // one id for two calls in flight: the answer to the second could not be told from the first, and the first would never end its work
      metrics.request(gid, "bad_body");
      metrics.error(gid, "protocol");
      return this.rpcError(res, 400, ErrorCode.InvalidRequest, "a request with this id is already in progress in this session");
    }
    session.lastSeen = Date.now();
    metrics.request(gid, "ok");
    if (track) this.inflight++;
    // The work of a POST is over when the server has sent the answer to each request in it (or at once, when it holds none). What is left is delivery:
    // a client that does not read must not keep a drain open. A drain waits for work, never for a client.
    let worked = false;
    const endWork = () => {
      if (worked) return;
      worked = true;
      if (track && --this.inflight === 0) for (const w of this.idleWaiters.splice(0)) w();
    };
    if (track && ids.length === 0) endWork();
    let waiting = ids.length;
    for (const id of ids) {
      const call = () => {
        if (s.calls.get(id) !== call) return;
        s.calls.delete(id);
        if (--waiting <= 0) endWork();
      };
      s.calls.set(id, call);
    }
    // The SDK sends no answer to a cancelled call and leaves its POST stream open: the cancel ends the work of that call (the drain waits for work, not for a stream)
    for (const id of cancelledIds(body)) s.calls.get(id)?.();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      endWork();
      for (const id of ids) s.calls.delete(id);
      if (method === "GET" && --s.streams === 0) {
        s.listRelease?.();
        s.listRelease = undefined;
      }
      s.lastSeen = Date.now();
      this.armSweep();
    };
    if (method === "GET") {
      if (s.streams++ === 0 && !s.closed) s.listRelease = this.followLists(s.info);
      s.streamRes.add(res);
      this.streams.set(res, { id: randomBytes(4).toString("hex"), seq: 0 });
      res.once("close", () => s.streamRes.delete(res));
    } else if (track) this.limitBacklog(res, s);
    res.once("close", finish);
    try {
      await s.transport.handleRequest(req, res, body);
    } finally {
      if (res.writableEnded || res.destroyed) finish();
      // the SDK refused the first request (406, 415, 400) before the session had an id: no session will ever use this slot
      if (s.reserved && !s.id) {
        s.closed = true;
        this.release(s);
        s.transport.onclose = undefined;
        void s.mcp.close().catch(() => undefined);
      }
    }
  }

  private async routeStateless(req: IncomingMessage, res: ServerResponse, grant: Grant): Promise<void> {
    const { metrics } = this.o;
    const gid = grant.id;
    const method = req.method ?? "GET";
    if (method !== "POST") {
      metrics.request(gid, "bad_method");
      return this.reply(res, 405, { error: "method not allowed" }, { allow: "POST" });
    }
    if (this.draining) {
      metrics.request(gid, "draining");
      return this.rpcError(res, 503, ErrorCode.InternalError, "the server is shutting down", { "retry-after": "1" });
    }
    // Acquire the per-grant and global concurrency slot BEFORE reading the request body so
    // slow/unfinished bodies cannot bypass sessionsPerGrant or maxSessions to buffer memory.
    const grantLimit = this.o.sessionsPerGrant ?? SESSIONS_PER_GRANT;
    const globalLimit = this.o.maxSessions ?? MAX_SESSIONS;
    const grantActive = this.statelessInflightByGrant.get(gid) ?? 0;
    if (grantActive >= grantLimit || this.statelessInflightTotal >= globalLimit) {
      metrics.request(gid, "busy");
      return this.rpcError(res, 503, ErrorCode.InternalError, "too many concurrent requests", { "retry-after": "1" });
    }
    let reservedSlots = 1;
    this.statelessInflightByGrant.set(gid, grantActive + 1);
    this.statelessInflightTotal += 1;
    const releaseSlots = () => {
      if (reservedSlots === 0) return;
      const n = reservedSlots;
      reservedSlots = 0;
      this.statelessInflightTotal -= n;
      const rem = (this.statelessInflightByGrant.get(gid) ?? n) - n;
      if (rem > 0) this.statelessInflightByGrant.set(gid, rem);
      else this.statelessInflightByGrant.delete(gid);
    };
    res.once("close", releaseSlots);

    try {
      let body: unknown;
      try {
        body = await this.readBody(req);
      } catch (e) {
        metrics.request(gid, "bad_body");
        metrics.error(gid, "protocol");
        if (e instanceof BodyTimeoutError) return this.rpcError(res, 408, ErrorCode.InvalidRequest, "request body timeout", { connection: "close" });
        return e instanceof RangeError ? this.rpcError(res, 413, ErrorCode.InvalidRequest, "request body too large") : this.rpcError(res, 400, ErrorCode.ParseError, "parse error");
      }
      // Re-check grant revocation/changes after reading a potentially slow request body.
      const verified = await this.recheckGrant(req, res, grant);
      if (!verified) return;
      grant = verified;
      if (this.draining) {
        metrics.request(gid, "draining");
        return this.rpcError(res, 503, ErrorCode.InternalError, "the server is shutting down", { "retry-after": "1" });
      }
      const ids = requestIds(body);
      const cancelled = new Set(cancelledIds(body));
      if (new Set(ids).size < ids.length || ids.some((id) => cancelled.has(id))) {
        metrics.request(gid, "bad_body");
        metrics.error(gid, "protocol");
        return this.rpcError(res, 400, ErrorCode.InvalidRequest, "duplicate or same-batch cancelled request id");
      }
      // For JSON-RPC batches, reserve additional slots up to the remaining grant/global budget
      // and cap in-batch handler concurrency to the reserved slots so a batch can never exceed
      // sessionsPerGrant or maxSessions concurrent tool calls.
      let batchConcurrency = 1;
      if (ids.length > 1) {
        const curGrant = this.statelessInflightByGrant.get(gid) ?? reservedSlots;
        const extraGrant = Math.max(0, grantLimit - curGrant);
        const extraGlobal = Math.max(0, globalLimit - this.statelessInflightTotal);
        const extra = Math.min(ids.length - 1, extraGrant, extraGlobal);
        if (extra > 0) {
          reservedSlots += extra;
          this.statelessInflightByGrant.set(gid, curGrant + extra);
          this.statelessInflightTotal += extra;
          batchConcurrency = 1 + extra;
        }
      }

      const audience = this.audienceOf(grant);
      const info: McpSession = { grant: grant.id, audience, scope: new Scope(grant), call: this.callerFor(audience), metrics };
      const mcp = new McpServer(
        { name: "filedeck", title: "FileDeck", version: this.o.serverVersion },
        {
          capabilities: { resources: {}, tools: {} },
          instructions:
            `FileDeck contract ${CONTRACT} (docs/mcp.md). Stateless Streamable HTTP mode: read-only tools and filedeck:// resources for nodes, scans, jobs and change events. ` +
            "Each POST /mcp request is independent and requires no Mcp-Session-Id header. Subscriptions and event streams are disabled in this mode.",
        },
      );
      let activeHandlers = 0;
      const handlerQueue: (() => void)[] = [];
      const acquireHandlerSlot = (sig?: AbortSignal): Promise<void> => {
        if (activeHandlers < batchConcurrency) {
          activeHandlers++;
          return Promise.resolve();
        }
        if (sig?.aborted) return Promise.reject(sig.reason ?? new Error("aborted"));
        return new Promise<void>((resolve, reject) => {
          const onWake = () => {
            sig?.removeEventListener("abort", onAbort);
            if (sig?.aborted) {
              releaseHandlerSlot();
              reject(sig.reason ?? new Error("aborted"));
              return;
            }
            resolve();
          };
          const onAbort = () => {
            const idx = handlerQueue.indexOf(onWake);
            if (idx >= 0) handlerQueue.splice(idx, 1);
            reject(sig?.reason ?? new Error("aborted"));
          };
          sig?.addEventListener("abort", onAbort, { once: true });
          handlerQueue.push(onWake);
        });
      };
      const releaseHandlerSlot = () => {
        const next = handlerQueue.shift();
        if (next) next();
        else activeHandlers--;
      };
      for (const m of this.o.modules) m.register(mcp, info);
      // Wrap every registered request handler (including those installed in McpServer's constructor
      // for tools/call and resources/read) so in-batch execution respects batchConcurrency and drain().
      const handlerMap = (mcp.server as unknown as {
        _requestHandlers: Map<string, (request: unknown, extra: { signal?: AbortSignal }) => Promise<unknown>>;
      })._requestHandlers;
      for (const [methodName, origHandler] of handlerMap) {
        handlerMap.set(methodName, (request, extra) => {
          const handling = (async () => {
            await acquireHandlerSlot(extra?.signal);
            try {
              return await origHandler(request, extra);
            } finally {
              releaseHandlerSlot();
            }
          })();
          this.handlers.add(handling);
          return handling.finally(() => this.handlers.delete(handling));
        });
      }
      // McpServer registers listChanged: true automatically when tools or resources are registered.
      // Remove subscribe and listChanged in stateless mode so clients know notifications and streams are disabled.
      const caps = (mcp.server as unknown as {
        getCapabilities(): {
          resources?: { subscribe?: boolean; listChanged?: boolean };
          tools?: { listChanged?: boolean };
        };
      }).getCapabilities();
      if (caps.resources) {
        delete caps.resources.subscribe;
        delete caps.resources.listChanged;
      }
      if (caps.tools) {
        delete caps.tools.listChanged;
      }
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      this.inflight++;
      let worked = false;
      const endWork = () => {
        if (worked) return;
        worked = true;
        if (--this.inflight === 0) for (const w of this.idleWaiters.splice(0)) w();
      };
      const pending = new Set<string | number>(ids);
      if (pending.size === 0) endWork();
      const send = transport.send.bind(transport);
      transport.send = async (msg, options) => {
        try {
          return await send(msg, options);
        } finally {
          if ("id" in msg && msg.id !== undefined && ("result" in msg || "error" in msg)) {
            pending.delete(msg.id);
            if (pending.size === 0) endWork();
          }
        }
      };

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        endWork();
        releaseSlots();
        void transport.close().catch(() => undefined);
        void mcp.close().catch(() => undefined);
      };
      res.once("close", cleanup);
      try {
        await mcp.connect(transport);
        metrics.request(gid, "ok");
        this.limitBacklog(res, { grantId: gid });
        await transport.handleRequest(req, res, body);
      } finally {
        cleanup();
      }
    } finally {
      releaseSlots();
    }
  }

  /** The answer to a POST goes to a client that does not read it: the bytes that wait in the hub pass the limit or stall without draining, so the connection is cut (the client asks again). */
  private limitBacklog(res: ServerResponse, s: Pick<Session, "grantId">): void {
    const limit = this.o.maxBacklog ?? MAX_BACKLOG;
    const stallMs = this.o.writeStallMs ?? WRITE_STALL_MS;
    let stall: NodeJS.Timeout | undefined;
    let cut = false;
    const clearStall = () => {
      if (stall) {
        clearTimeout(stall);
        stall = undefined;
      }
    };
    const abortSlow = (reason: string) => {
      if (cut || res.destroyed) return;
      cut = true;
      clearStall();
      this.o.log?.(`mcp: an answer to grant ${s.grantId} is cut: ${reason}`);
      this.o.metrics.error(s.grantId, "slow");
      res.destroy();
    };
    const check = () => {
      if (cut || res.destroyed) return;
      const queued = res.writableLength + (res.socket?.writableLength ?? 0);
      if (queued > limit) {
        abortSlow(`it holds ${queued} bytes that the client has not read`);
        return;
      }
      if (queued > 0 && !stall) {
        stall = setTimeout(() => {
          stall = undefined;
          const remaining = res.writableLength + (res.socket?.writableLength ?? 0);
          if (!res.destroyed && remaining > 0) {
            abortSlow(`write stalled with ${remaining} bytes unread for ${stallMs}ms`);
          }
        }, stallMs);
        stall.unref();
      }
    };
    const sock = res.socket;
    const onDrain = () => {
      if (res.writableLength + (sock?.writableLength ?? 0) === 0) clearStall();
    };
    const cleanup = () => {
      clearStall();
      sock?.off("drain", onDrain);
    };
    res.on("drain", onDrain);
    sock?.on("drain", onDrain);
    res.on("finish", onDrain);
    res.on("close", cleanup);
    const write = res.write.bind(res);
    res.write = ((...args: unknown[]) => {
      const ok = (write as (...a: unknown[]) => boolean)(...args);
      check();
      return ok;
    }) as typeof res.write;
    const end = res.end.bind(res);
    res.end = ((...args: unknown[]) => {
      const out = (end as (...a: unknown[]) => ServerResponse)(...args);
      check();
      return out;
    }) as typeof res.end;
  }

  // ---- stop ----

  /**
   * Starts a drain and returns when it is done. Readiness fails from the start, and every new session and every new request gets 503 with
   * `Retry-After`. The drain waits until the server has answered every call in flight (the work), then closes every session and its streams. It does
   * not wait for a client to read an answer: a client that stopped reading must not keep the hub from its clean-up, so the drain ends and `stop()`
   * cuts that connection. In HA mode, the caller supplies the same deadline as the web drain.
   * A second call joins the first. The caller closes the listener.
   */
  drain(deadline?: Promise<void>): Promise<DrainResult> {
    this.drainStarted ??= (async () => {
      const idle = this.inflight > 0 ? new Promise<void>((r) => this.idleWaiters.push(r)) : Promise.resolve();
      const answered = idle.then(async () => {
        if (deadline) await Promise.allSettled(this.handlers);
        return "drained" as const;
      });
      const expired = await (deadline ? Promise.race([answered, deadline]) : answered) !== "drained";
      for (const waiter of this.idleWaiters.splice(0)) waiter();
      await Promise.all([...this.sessions.values()].map((session) => {
        if (deadline) {
          for (const res of session.streamRes) {
            if (res.headersSent && !res.destroyed && !res.writableEnded) res.end("retry: 1000\n\n");
          }
        }
        return this.closeSession(session, "drain");
      }));
      this.server.closeIdleConnections();
      if (!expired) return;
      this.o.log?.("mcp: forced drain at the deadline");
      if (this.handlers.size > 0) {
        const timer = new AbortController();
        try {
          await Promise.race([
            Promise.allSettled(this.handlers),
            delay(4_000, undefined, { signal: timer.signal }).catch(() => undefined),
          ]);
        } finally {
          timer.abort();
        }
      }
      return this.handlers.size > 0 ? "active" : "forced";
    })();
    return this.drainStarted;
  }

  private stopTlsWatch(): void {
    for (const e of this.tlsWatchers.values()) e.w.close();
    this.tlsWatchers.clear();
  }

  /** Stops the modules and the sweep, and ends every session without waiting for calls in flight. Call after `drain` (or on its own in tests). */
  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.sweep);
    this.sweep = undefined;
    this.stopTlsWatch();
    this.o.grants.stop();
    this.drainStarted ??= Promise.resolve();
    await Promise.all([...this.sessions.values()].map((s) => this.closeSession(s, "drain")));
    await Promise.all(this.o.modules.map((m) => m.stop()));
    this.server.closeAllConnections();
  }
}
