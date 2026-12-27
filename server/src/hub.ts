import { runCleanupSteps, type DrainResult } from "./shutdown.ts";
import { GroupIO } from "./group-io.ts";
import { LoopHealth } from "./loop-health.ts";
import { DiskHistoryStore, DiskSampler, historyRange, readCapacities } from "./disk-history.ts";
import { DISK_ACCESS_HEADER, DISK_HISTORY_PATH, DISKS_PATH, MOUNT_SAMPLE_HEADER } from "./disk-history-types.ts";
import { DiskOverviewSources } from "./disk-overview-sources.ts";
import { AgentReplyTooLarge, canonicalDiskPath, DISK_ACCESS_PENDING, diskAccess, readLimitedJson, restrictDuRows, diskOverview } from "./disk-overview.ts";
import type { Mount } from "./mounts.ts";
import { APP_VERSION } from "./version.ts";
import { loadGroupRulesByNode } from "./group-rules.ts";
import type { AgentGroups } from "./group-agent.ts";
import { FsError } from "./fsops.ts";
import { cleanVirtual, PathError } from "./paths.ts";
import { fanIn } from "./events/fanin.ts";
import { VIEW_OF, VIEW_PATHS } from "./status-view.ts";
import { filterFromParams } from "./events/filter.ts";
import { parseCursor } from "./events/cursor.ts";
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import { createAdaptorServer } from "@hono/node-server";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import { registerHubDiff } from "./diff-hub.ts";
import { NODE_STATUS_PATH, readHubNodeStatus } from "./node-status.ts";
import { HOLDERS_PATH } from "./holders-routes.ts";
import { DISK_PRESSURE_PATH, DISK_PRESSURE_STREAM_PATH, pressureQuery } from "./pressure/routes.ts";
import { registerOps } from "./ops-routes.ts";
import type { OpQueue } from "./ops-queue.ts";
import { JobStore } from "./job-store.ts";
import { sqliteWriteFence } from "./readonly.ts";
import { SqliteWriteUnavailable, sqliteWriteUnavailable, type SqliteStoreAccess } from "./hub-store/sqlite-fence.ts";
import { createHubStore } from "./hub-store/index.ts";
import type { HubDiskHistoryStore } from "./hub-store/disk-history.ts";
import type { HubJobStore, WriteGate } from "./hub-store/jobs.ts";
import type { HubPushStore } from "./hub-store/push.ts";
import { AuthChangeReader } from "./hub-store/auth-changes.ts";
import { createPostgresAuthAdapter, type PostgresAuthAdapter } from "./hub-store/postgres-auth-adapter.ts";
import { checkPostgresSchema, createPostgresDatabase, type PostgresDatabase } from "./hub-store/postgres.ts";
import { LIVE_STATE_SCHEMA_VERSION } from "./hub-store/schema.ts";
import { PostgresDiskHistoryStore } from "./hub-store/postgres-disk-history.ts";
import { HUB_QUERY_MS, PostgresJobStore } from "./hub-store/postgres-jobs.ts";
import { LiveSampler, MemoryLiveStore, PostgresLiveStore } from "./hub-store/live-state.ts";
import { LIVE_SAMPLE_PATH, STATUS_TIMEOUT_MS } from "./node-status-types.ts";
import { PostgresPushStore } from "./hub-store/postgres-push.ts";
import type { PostgresConnection } from "./hub-store/settings.ts";
import { PostgresVault } from "./hub-store/vault.ts";
import type { Config } from "./config.ts";
import { makeThumbnailer } from "./thumbs.ts";
import { createSourceApp } from "./sources/source-app.ts";
import { OBJECT_STORE_READ_ONLY, OBJECT_STORE_TYPES } from "./sources/objectstore.ts";
import { buildSources } from "./sources/registry.ts";
import type { SourceBackend } from "./sources/types.ts";
import { nodeProbe } from "./node-probe.ts";
import { AGENT_UPGRADE_PENDING, decideNodeAccess, needsConfirmation, routeClass, type Caller } from "./node-access.ts";
import { canUseNode, isAgentAuthPath, isOpenProbe, NoAccessError, normaliseAgentPath, withAgentToken } from "./agent-auth.ts";
import { agentFetch, type AgentFetchInit } from "./agent-fetch.ts";
import { ChildListError, listChildren } from "./child-list.ts";
import { postgresShareTokens, sqliteShareTokens } from "./hub-store/sharing.ts";
import { apiTokenAuth, inactiveShare, registerShareTokens, ShareTokens } from "./api-token.ts";
import { createReviewer, type PostReview } from "./k8s-auth.ts";
import { renderIndex, renderManifest } from "./brand.ts";
import { CLEANUP_RECENT_PATH } from "./cleanup-recent.ts";
import { shellCsp, staticCacheControl, textCompression, webHeaders } from "./hub-web.ts";
import { isBodyTooLarge, matchesHostList, requestGuard, stripBrowserContext } from "./request-guard.ts";
import { audit, auditRefusal, clientOf, isAdminPath, trustProxies, type AuditSink } from "./audit.ts";
import type { Vault } from "./vault.ts";
import { VaultSwitch, registerPeerRoutes, registerReadyz, type VaultStore } from "./vault-switch.ts";
import { HubReadiness, StreamDrain } from "./hub-ready.ts";
import { isPasswordRoute, proxyWithVault, registerVaultRoutes } from "./vault-proxy.ts";
import { Accounts, AuthDb, bootstrapAdmin, readBootstrapAdminFile } from "./auth/store.ts";
import { RUN_AS_ATTESTATION, RUN_AS_HEADER, RUN_AS_PROBE, verifyCleanupRunAsProof } from "./auth/run-as.ts";
import { Sessions } from "./auth/sessions.ts";
import { Challenges } from "./auth/sshkey.ts";
import { LoginLimiter } from "./auth/limiter.ts";
import { ProxyList, readTailnet, stripTailnetHeaders, tailnetInputOf, TailnetSource } from "./auth/tailnet.ts";
import { TailnetLinks } from "./auth/tailnet-links.ts";
import { currentActor, currentUser, userContext } from "./auth/context.ts";
import { canReadWholeNode, signClaim, USER_HEADER } from "./auth/identity.ts";
import { LiveStreams } from "./auth/streams.ts";
import { AS_ROOT_MS, markArrival, registerAuth, registerAuthOff, sessionKeyOf, sessionMethodOf, tailnetBindingAsync, tokenIdentity, unavailableSystemAuth, type SystemAuth } from "./auth/routes.ts";
import type { Identity } from "./auth/identity.ts";
import { AgentSystemAuth } from "./auth/system.ts";
import { cancelAgentJobs, endAccountWork } from "./auth/account-work.ts";
import { SysPresence } from "./auth/presence.ts";
import { SOURCE_READ_ONLY, SourceGrants, type SourceAccess } from "./auth/source-grants.ts";
import { isAdmin, registerAdmin, registerAdminOff } from "./auth/admin-routes.ts";
import { filterBookmarksAsync, VIEW_AS_HEADER, VIEW_AS_QUERY, viewAsMiddleware } from "./auth/view-as.ts";
import { runAs } from "./auth/context.ts";
import { PushStore } from "./push/store.ts";
import { registerPush } from "./push/routes.ts";
import { PushWatch, type SourcedJob } from "./push/watch.ts";
import { AccountCalls, closableBody, cuttableResponse, cuttableTarget, type AccountCall } from "./auth/account-calls.ts";
import { startEdgeMtlsListener, type EdgeMtlsConfig, type EdgeMtlsHandle, type EdgeMtlsTracker } from "./edge-mtls.ts";

/** The sign-in state of a hub with auth on (tests reach it as `app.auth`). */
export interface HubAuth {
  db: AuthDb;
  accounts: Accounts;
  sessions: Sessions;
  challenges: Challenges;
  limiter: LoginLimiter;
  /** The tailnet identity source (mode null when no Tailscale source is configured) and the tailnet links. */
  tailnet: TailnetSource;
  links: TailnetLinks;
}

/** Where a request for a node or a network source goes. Agents are HTTP; sources run inside the hub. */
export interface Target {
  fetch(rest: string, init?: RequestInit): Promise<Response>;
}

/** The header the hub sets for the agent with the client address it saw itself; any copy a client sends is dropped. */
export const CLIENT_HEADER = "x-filedeck-client";
/** The client's copies of these are dropped: the hub sets its own (the user header is signed per node, see withAgentToken). */
const HOP = new Set([CLIENT_HEADER, USER_HEADER, RUN_AS_HEADER, MOUNT_SAMPLE_HEADER, "connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-authorization", "proxy-authenticate", "host", "content-length"]);

/** A copy of `init` without a Cookie header. */
function withoutCookie(init: RequestInit | undefined): RequestInit {
  const headers = new Headers(init?.headers);
  headers.delete("cookie");
  return { ...init, headers };
}

function clean(h: Headers, keepLength: boolean): Headers {
  const out = new Headers();
  h.forEach((v, k) => {
    if (HOP.has(k.toLowerCase()) && !(keepLength && k.toLowerCase() === "content-length")) return;
    out.set(k, v);
  });
  return out;
}

/**
 * Whether a proxied call starts an agent job that the end of an act-as-root switch cancels (one the agent makes with the switch's end,
 * `asRootUntil`): compress, extract and a permission change (a job when recursive). Found from the agent routes that call `jobs.create`
 * with that end, not by path prefix. Such a call under the switch is not cut when the switch ends (see `startCall` in `createHub`): the
 * hub waits for it and cancels the job it made. The size scan (`POST /api/jobs/size`) and `GET /api/du` make jobs without that end, so
 * the switch's cancel never reaches them: those calls are cut like any other. The hub cannot see a streamed body, so every
 * `POST /api/fs/perms` counts, also one that is not recursive: such a request still arriving when the switch ends is not cut, and its
 * one change can still run as root. `rest` may carry a query string.
 */
export function startsAgentJob(method: string, rest: string): boolean {
  const p = rest.split("?")[0];
  return method === "POST" && (p === "/api/jobs/compress" || p === "/api/jobs/extract" || p === "/api/fs/perms");
}

/** The most the hub waits for the agents when act as root is turned off early and it cancels the account's root jobs there. */
const END_ROOT_JOBS_MS = 3_000;
/** Of that, the most it waits for the account's agent calls made under the switch that are still in flight (a job being started). */
const ROOT_CALLS_WAIT_MS = 2_000;
/** How long, after the answer, it still waits for such calls before it lists the jobs once more; the agents' own end covers the rest. */
const ROOT_CALLS_LATE_MS = 5 * 60_000;
/**
 * The longest an event stream of a Tailscale session stays open with the headers source, before the browser has to reconnect through the
 * gate: that source has nothing to ask again without a request. With the socket source the hub checks the binding while the stream is
 * open (`LiveStreams` `bound`), and there is no such limit.
 */
const TAILNET_STREAM_MS = 60_000;

/**
 * The agent calls made under act as root that have not settled yet (no answer head, no error), per switch: the account and the
 * switch's own end (`asRootUntil`, unique per switch), so a new switch's calls never hold or start the relist of one that ended.
 */
class RootCalls {
  private readonly open = new Map<string, { n: number; idle: (() => void)[] }>();
  static key(name: string, until: number): string {
    return `${name}\n${until}`;
  }
  track(key: string, p: Promise<unknown>): void {
    let e = this.open.get(key);
    if (!e) this.open.set(key, (e = { n: 0, idle: [] }));
    const entry = e;
    entry.n++;
    const done = () => {
      if (--entry.n > 0) return;
      this.open.delete(key);
      for (const f of entry.idle.splice(0)) f();
    };
    p.then(done, done);
  }
  /** Resolves true once none of the calls under `key` (`RootCalls.key`) is in flight, or false when `ms` pass first. */
  settled(key: string, ms: number): Promise<boolean> {
    const e = this.open.get(key);
    if (!e) return Promise.resolve(true);
    return new Promise((resolve) => {
      const go = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const at = e.idle.indexOf(go);
        if (at >= 0) e.idle.splice(at, 1);
        resolve(false);
      }, ms);
      timer.unref();
      e.idle.push(go);
    });
  }
}

export type HubPgAuth = PostgresAuthAdapter & { tailnet: TailnetSource };
type AnyHubAuth = HubAuth | HubPgAuth;

/**
 * The identity listener (FILEDECK_TAILSCALE_LISTEN): a second HTTP server for the same hub on `listen`, whose accepted connections are the
 * only ones a tailnet identity is read for (`TailnetSource.acceptOn`, marked before it listens). Undefined when the hub has no Tailscale
 * source. The caller sets its timeouts and closes it.
 */
export function tailnetListener(app: { fetch: (req: Request, env?: unknown) => Response | Promise<Response>; auth?: HubAuth; pgAuth?: HubPgAuth }, listen: { host: string; port: number }): Server | undefined {
  const src = (app.auth ?? app.pgAuth)?.tailnet;
  if (!src || src.mode === null || !src.listenerOnly) return undefined;
  const server = createAdaptorServer({ fetch: app.fetch }) as Server;
  src.acceptOn(server);
  server.listen(listen.port, listen.host);
  return server;
}

/**
 * The mTLS edge listener (FILEDECK_EDGE_MTLS_PORT): a separate HTTPS listener for edge ingress (Envoy Gateway) that requires and verifies
 * a client certificate signed by `cfg.edgeMtlsClientCa`, and marks each authorized socket so forwarded client headers are trusted ONLY there.
 */
export function edgeMtlsListener(
  app: { fetch: (req: Request, env?: unknown) => Response | Promise<Response>; edgeMtls?: EdgeMtlsTracker },
  cfg: Config,
  opts?: { log?: (msg: string) => void; bind?: boolean },
): EdgeMtlsHandle | undefined {
  if (cfg.edgeMtlsPort === undefined || !cfg.edgeMtlsTlsCert || !cfg.edgeMtlsTlsKey || !cfg.edgeMtlsClientCa || !app.edgeMtls) return undefined;
  const edgeCfg: EdgeMtlsConfig = {
    host: cfg.edgeMtlsHost ?? cfg.host,
    port: cfg.edgeMtlsPort,
    cert: cfg.edgeMtlsTlsCert,
    key: cfg.edgeMtlsTlsKey,
    clientCa: cfg.edgeMtlsClientCa,
    allowedClients: cfg.edgeMtlsAllowedClients,
    trustedProxies: cfg.edgeMtlsTrustedProxies,
    pollMs: cfg.edgeMtlsPollMs,
  };
  return startEdgeMtlsListener(app, edgeCfg, app.edgeMtls, opts);
}

/**
 * The binding of a Tailscale session, asked again before a push goes to one of its subscriptions (the app may be closed, so no request
 * checks it). Socket source: whois for the address the session signed in from, through the cache of `TailnetSource`, with the gate's own
 * `tailnetBinding`. A session that does not hold (another login or device, a tag or link removed) or an address the tailnet no longer
 * knows is dropped; a source that does not answer waits. Not a Tailscale session: nothing to ask. Headers source: see `sessionState`.
 */
export async function pushBound(auth: AnyHubAuth, key: string): Promise<"ok" | "wait" | "drop"> {
  const t = await auth.sessions.tailnetOf(key);
  if (!t) return "ok";
  if (t.record.tailnetSource === "handoff") {
    if (t.record.tailnetSubject === undefined) return "ok";
    const owner = await auth.links.owner(t.record.tailnetSubject);
    return owner && owner.kind === t.record.kind && owner.name === t.record.name ? "ok" : "drop";
  }
  if (auth.tailnet.mode === null) return "drop"; // no source is on any more: nothing can vouch for the session
  if (auth.tailnet.mode === "headers") return "ok"; // nothing to ask without a request: the idle rule in `sessionState` ends it
  if (!t.address) return "drop";
  const b = await tailnetBindingAsync(await auth.tailnet.identifyAddress(t.address), t.record, auth.links);
  return b === "ok" ? "ok" : b === "unavailable" ? "wait" : "drop";
}

type HubOptions = {
  now?: () => number; k8sReview?: PostReview; system?: SystemAuth; nodesWaitMs?: number; streamCheckMs?: number;
  /** Tests only: treat every agent as one that applies the account rules, without asking it (the test agents are bearer-only fakes). Default false. */
  agentsConfirm?: boolean;
};

export function createHub(cfg: Config, injected?: Record<string, SourceBackend>, auditSink?: AuditSink, opts?: HubOptions) {
  return createHubStore(cfg.hubStore, {
    sqlite: () => {
      if (!cfg.sqliteFenceFile) return createSqliteHub(cfg, injected, auditSink, opts);
      const { admission } = sqliteWriteFence(cfg.sqliteFenceFile);
      const readOnly = !admission.allowsWrites();
      const release = readOnly ? undefined : admission.acquire();
      if (!readOnly && !release) throw new SqliteWriteUnavailable();
      try {
        return createSqliteHub(cfg, injected, auditSink, opts, { admission, readOnly });
      } finally {
        release?.();
      }
    },
    postgres: (connection) => {
      if (!cfg.vaultKey) throw new Error("FILEDECK_HUB_STORE=postgres needs FILEDECK_VAULT_KEY");
      return createSqliteHub(cfg, injected, auditSink, opts, undefined, connection);
    },
  });
}

function createSqliteHub(cfg: Config, injected?: Record<string, SourceBackend>, auditSink?: AuditSink, opts?: HubOptions, access?: SqliteStoreAccess, pgConnection?: PostgresConnection) {
  const pgDb: PostgresDatabase | undefined = pgConnection ? createPostgresDatabase(pgConnection, { queryTimeoutMs: HUB_QUERY_MS }) : undefined;
  let pgFenced = false;
  const pgGate: WriteGate = { allowsWrites: () => !pgFenced };
  const app = new Hono() as Hono & { close(): Promise<void>; fenceWrites(): void; vault: Vault; vaultSwitch?: VaultSwitch; leave(): Promise<void>; endStreams(): void; drainStreams(deadline: Promise<void>): Promise<DrainResult>; auth?: HubAuth; pgAuth?: HubPgAuth; authChangeReader?: AuthChangeReader; edgeMtls?: EdgeMtlsTracker; streams?: LiveStreams; systemAuth?: AgentSystemAuth; presence?: SysPresence; nodeTargets: ReadonlyMap<string, Target>; accountChanged(before: Identity): Promise<void>; accountCalls: AccountCalls; hubStoreKind: "sqlite" | "postgres" };
  app.hubStoreKind = pgDb ? "postgres" : "sqlite";
  const edgeMtls: EdgeMtlsTracker | undefined = cfg.edgeMtlsPort !== undefined
    ? { sockets: new WeakSet<object>(), trustedProxies: cfg.edgeMtlsTrustedProxies }
    : undefined;
  app.edgeMtls = edgeMtls;
  const longStreams = new StreamDrain(cfg.hubHaDrain);
  if (cfg.hubHaDrain) app.use("*", longStreams.admit);
  const writable = () => pgDb ? pgGate.allowsWrites() : (!access || (!access.readOnly && access.admission.allowsWrites()));
  const storePresent = (file: string | undefined) => !access?.readOnly || !file || file === ":memory:" || fs.existsSync(file);
  if (access || pgDb) {
    app.onError((error, c) => {
      if (error instanceof SqliteWriteUnavailable) return sqliteWriteUnavailable();
      if ("getResponse" in error && typeof error.getResponse === "function") return error.getResponse() as Response;
      console.error(error);
      return c.text("Internal Server Error", 500);
    });
  }
  // Sign-in state, only with auth on (off, nothing is opened or created).
  let auth: AnyHubAuth | undefined;
  let pgAuth: HubPgAuth | undefined;
  let authChangeReader: AuthChangeReader | undefined;
  let switchExpireTimer: NodeJS.Timeout | undefined;
  let bootstrapPending: { name: string; passwordHash: string } | undefined;
  let bootstrapDone = false;
  let bootstrapPromise: Promise<void> | undefined;
  // the signed user header is keyed on the agent token, so there is no auth without one (main.ts says so first)
  if (cfg.auth && !cfg.agentToken) throw new Error("FILEDECK_AUTH=on needs FILEDECK_AGENT_TOKEN");
  if (cfg.auth) for (const n of cfg.authNodes) if (!cfg.nodes.some((x) => x.name === n)) throw new Error(`FILEDECK_AUTH_NODES names an unknown node: ${n}`);
  if (cfg.auth) {
    const tailnet = new TailnetSource({ socket: cfg.tailscaleSocket, headers: cfg.tailscaleHeaders, proxies: new ProxyList(cfg.tailscaleProxies), listenerOnly: cfg.tailscaleListen !== undefined, now: opts?.now });
    if (pgDb) {
      if (cfg.bootstrapAdminFile) bootstrapPending = readBootstrapAdminFile(cfg.bootstrapAdminFile);
      const adapter = createPostgresAuthAdapter(
        pgDb,
        { idleMs: cfg.sessionIdleMs, maxMs: cfg.sessionMaxMs, maxSwitchMs: AS_ROOT_MS, admins: cfg.admins, tailscale: tailnet.mode },
        writable,
      );
      pgAuth = Object.assign(adapter, { tailnet });
      auth = pgAuth;
      app.pgAuth = pgAuth;
    } else {
      const db = new AuthDb(cfg.authFile, access);
      const accounts = new Accounts(db);
      if (!access?.readOnly) bootstrapAdmin(accounts, cfg.bootstrapAdminFile);
      const sqliteAuth: HubAuth = {
        db,
        accounts,
        sessions: new Sessions(db, accounts, { idleMs: cfg.sessionIdleMs, maxMs: cfg.sessionMaxMs, now: opts?.now }),
        challenges: new Challenges(opts?.now),
        limiter: new LoginLimiter(opts?.now),
        tailnet,
        links: new TailnetLinks(db, opts?.now),
      };
      auth = sqliteAuth;
      app.auth = sqliteAuth;
    }
    // Event streams end with their session (auth/streams.ts): told to by the session store, or found out by the check every minute.
    const sessions = auth.sessions;
    const streams = new LiveStreams({ peek: (key) => sessions.peek(key), checkMs: opts?.streamCheckMs, bindCheckMs: opts?.streamCheckMs, now: opts?.now });
    sessions.onEnd((e) => {
      if ("key" in e) {
        if (e.asRoot) streams.endAsRoot(e.key);
        else streams.endSession(e.key);
      } else streams.endAccount(e.kind, e.name);
    });
    app.streams = streams;
    // first, so the floor on failed sign-ins counts from when the request arrived
    app.use("*", markArrival());
  }
  // Optional allowlist of Host values (DNS-rebinding guard); /healthz stays open for probes that use the pod address.
  if (cfg.allowedHosts.length) {
    app.use("*", async (c, next) => {
      if (isOpenProbe(c.req.path) || c.req.path === "/readyz") return next();
      const host = (c.req.header("host") ?? "").toLowerCase();
      if (matchesHostList(host, cfg.allowedHosts)) return next();
      // an admin call is written even when refused here, before the audit middleware (other paths stay unwritten, as before)
      if (isAdminPath(c.req.path)) auditRefusal("hub", c, 421, auditSink);
      return c.json({ error: "unknown host" }, 421);
    });
  }
  app.use("*", trustProxies(edgeMtls
    ? (c) => {
        const socket = (c.env as { incoming?: { socket?: object } } | undefined)?.incoming?.socket;
        const trusted = Boolean(socket && edgeMtls.sockets.has(socket));
        if (!trusted) c.set("untrustedEdgeSocket" as never, true as never);
        return trusted ? edgeMtls.trustedProxies : 0;
      }
    : cfg.trustedProxies));
  // Sign-in on: the tailnet identity is read once (auth/tailnet.ts), and then the Tailscale Serve headers are removed, so no route, agent
  // or network source ever sees one. Both come before anything that reads the body or the signal: either makes the node server build its
  // full Request, which would keep a copy of the headers.
  if (auth) {
    app.use("*", readTailnet(auth.tailnet));
    app.use("*", stripTailnetHeaders());
  }
  app.use("*", webHeaders());
  app.use("*", textCompression());
  // editor saves are limited by the agent that takes them (its own maxEdit), not here
  app.use("*", requestGuard({ forward: true, allowedHosts: cfg.allowedHosts, audit: { who: "hub", sink: auditSink } }));
  app.use("*", audit("hub", auditSink));
  if (access || pgDb) {
    app.use("*", async (c, next) => {
      if (!writable() && !["GET", "HEAD", "OPTIONS"].includes(c.req.method)) return sqliteWriteUnavailable();
      return next();
    });
  }
  const k8s = cfg.k8sAllow.length
    ? {
        review: createReviewer(
          {
            allow: cfg.k8sAllow,
            audience: cfg.k8sAudience,
            api: `https://${process.env.KUBERNETES_SERVICE_HOST ?? "kubernetes.default.svc"}:${process.env.KUBERNETES_SERVICE_PORT ?? "443"}`,
            tokenFile: "/var/run/secrets/filedeck-k8s/token",
            caFile: "/var/run/secrets/filedeck-k8s/ca.crt",
          },
          opts?.k8sReview,
          opts?.now,
        ),
        sink: auditSink ?? ((l: string) => console.log(l)),
      }
    : undefined;
  // a call that changes something may start or end a job: the push watch looks at the jobs soon (it has no timer of its own while none runs)
  app.use("/api/*", async (c, next) => {
    await next();
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.method !== "OPTIONS") push?.watch.poke();
  });
  // A dot-node marker needs a trailing slash even when it points to the agent root.
  app.all("/api/dot-nodes/@.", (c) => c.json({ error: "not found" }, 404));
  app.all("/api/dot-nodes/@..", (c) => c.json({ error: "not found" }, 404));
  const shareTokens = auth && (pgDb || !access?.readOnly || (auth as HubAuth).db.db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'share_tokens'",
  ).get()) ? new ShareTokens(pgDb ? postgresShareTokens(pgDb) : sqliteShareTokens((auth as HubAuth).db.db, access), cfg.agentToken!, async (kind, name) =>
    kind === "virt" ? (await auth.accounts.identity(kind, name)) ?? undefined
      : { kind, name, admin: cfg.admins.includes(name), epoch: await auth.accounts.epochOf(kind, name) },
    opts?.now) : undefined;
  app.use("*", apiTokenAuth(cfg.apiToken, auth ? () => tokenIdentity(cfg, auth.accounts) : undefined,
    cfg.apiScopes, k8s, shareTokens, auth?.limiter ?? new LoginLimiter(opts?.now)));
  // System sign-in asks the agents in the sign-in order (auth/system.ts). Each call carries the agent token and nothing else of the
  // request: no user (nobody is signed in yet), no cookie, no client header; the body is built here.
  const signInCall = (node: string, rest: string, body: unknown, signal?: AbortSignal): Promise<Response> => {
    const n = cfg.nodes.find((x) => x.name === node);
    if (!n) return Promise.reject(new Error(`unknown node ${node}`));
    const init: RequestInit = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal };
    return userContext.exit(() => agentFetch(n.url + rest, withAgentToken(init, cfg.agentToken, n.name)));
  };
  if (auth && cfg.nodes.length > 0) {
    app.systemAuth = new AgentSystemAuth({ nodes: cfg.authNodes.length > 0 ? cfg.authNodes : cfg.nodes.map((n) => n.name), call: signInCall });
  }
  // Which machines a system account exists on (auth/presence.ts): asked through the same lookup call as above (agent token only), and
  // read by `mayUse` below, so a machine where the account does not exist is hidden from every route that decides access.
  const sysAuth = app.systemAuth;
  const presence = sysAuth ? new SysPresence({ check: (node, name) => sysAuth.exists(node, name), nodes: cfg.nodes.map((n) => n.name), now: opts?.now }) : undefined;
  app.presence = presence;
  // started at sign-in without waiting: /api/nodes, usually the next request, then shares it. Every sign-in asks again on purpose (an
  // account added or removed on a machine shows at once); the sign-in limiter caps how often that can happen.
  const onSignIn = (kind: "sys" | "virt", name: string) => {
    if (kind === "sys" && presence) void presence.refresh(name);
  };
  /**
   * Act as root was turned off early (or its session signed out): every machine is asked, as the plain system user, for the account's
   * jobs, and each live one started under the switch (`asRootUntil` in its view: it runs as root in the agent's root process) is
   * cancelled through the usual cancel route. The agents also cancel such jobs on their own at the switch's end; this covers the time
   * before it. The account's agent calls made under the switch that are still in flight (a job still being started) are waited for first,
   * at most `ROOT_CALLS_WAIT_MS`. The whole takes at most `END_ROOT_JOBS_MS`; a machine that does not answer is left to that end (one log
   * line). Calls still in flight then do not hold the answer: once they settle, the jobs are listed and cancelled once more.
   */
  const rootCalls = new RootCalls();
  /** Each account's proxied requests and transfers in flight (sign-in on), cut when the account changes (auth/account-calls.ts). */
  const calls = new AccountCalls(opts?.now);
  app.accountCalls = calls; // (tests count them)
  const endRootJobs = async (name: string, until: number): Promise<void> => {
    if (!auth) return;
    const t0 = Date.now();
    // a call made under the switch may still be starting a job (the switch is off now, so no new one starts): wait for it first
    const key = RootCalls.key(name, until);
    // the proxied requests and transfers made under the switch are cut now (the account's other calls go on)
    calls.endRoot(name, key);
    const settled = await rootCalls.settled(key, ROOT_CALLS_WAIT_MS);
    await cancelRootJobs(name, until, Math.max(500, END_ROOT_JOBS_MS - (Date.now() - t0)));
    // still in flight: the answer does not wait any longer, but the jobs are listed again once those calls have settled (not when they
    // are still in flight at the late limit, nor after the hub has closed: the agents' own end covers those)
    if (!settled)
      void rootCalls
        .settled(key, ROOT_CALLS_LATE_MS)
        .then((late) => (late && !closed ? cancelRootJobs(name, until, END_ROOT_JOBS_MS) : undefined))
        .catch(() => undefined);
  };
  /** Cancels the live jobs of `name` started under the switch that ended at `until` (their `asRootUntil` is that very value). */
  const cancelRootJobs = async (name: string, until: number, ms: number): Promise<void> => {
    if (!auth) return;
    const id: Identity = { kind: "sys", name, admin: cfg.admins.includes(name), epoch: await auth.accounts.epochOf("sys", name) };
    await userContext.run(id, () =>
      cancelAgentJobs({
        call: callNode,
        nodes: cfg.nodes.map((n) => n.name),
        pick: (j) => j.asRootUntil === until,
        signal: AbortSignal.timeout(ms),
        log: (node, reason) => console.error(`act as root: the root jobs of ${name} on ${node} were not cancelled (${reason}); they stop at the switch's end`),
      }),
    );
  };
  /** An agent call by node name, as whoever the caller runs as (the agent-work helpers in auth/account-work.ts). */
  const callNode = (node: string, rest: string, init?: RequestInit, accountChange = false): Promise<Response> => {
    const n = cfg.nodes.find((x) => x.name === node);
    return n ? agentCall(n, rest, init, false, accountChange) : Promise.reject(new Error(`unknown node ${node}`));
  };
  const callNodeView = (node: string, rest: string, init?: RequestInit): Promise<Response> => {
    const n = cfg.nodes.find((x) => x.name === node);
    return n ? agentCall(n, rest, init, "view") : Promise.reject(new Error(`unknown node ${node}`));
  };
  let liveStateReady = false;
  const liveStore = pgDb
    ? new PostgresLiveStore(pgDb, { ready: () => liveStateReady, fallback: new MemoryLiveStore(opts?.now) })
    : new MemoryLiveStore(opts?.now);
  const liveSampler = new LiveSampler({
    store: liveStore,
    nodes: cfg.nodes.map((n) => n.name), intervalMs: cfg.liveStateIntervalMs, writable,
    fetch: (node, signal) => {
      const target = cfg.nodes.find((x) => x.name === node);
      if (!target) return Promise.reject(new Error(`unknown node ${node}`));
      const init = withAgentToken({
        headers: { [MOUNT_SAMPLE_HEADER]: "1" },
        signal,
        redirect: "error",
      }, cfg.agentToken, target.name);
      return agentFetch(target.url + LIVE_SAMPLE_PATH, init);
    },
    log: (reason) => console.error(reason),
  });
  if (auth) registerAuth(app, { cfg, ...auth, ...(pgAuth ? { handoffNonces: pgAuth.handoffNonces } : {}), system: opts?.system ?? app.systemAuth ?? unavailableSystemAuth, now: opts?.now, onSignIn, onAsRootEnd: endRootJobs });
  else registerAuthOff(app);
  app.use("*", viewAsMiddleware(cfg, auth?.accounts));
  // The vault file is shared with the other hub pod of a rollout through the writer switch (vault-switch.ts, docs/vault-switchover.md). The peer calls
  // go to the metrics listener, so the switch is on only where that listener exists. In Postgres mode, transactions replace the writer switch.
  const pgVault = pgDb ? new PostgresVault(pgDb, { secret: cfg.vaultKey!, ttlMs: cfg.vaultTtlMs, maxMs: cfg.vaultMaxMs, canWrite: () => pgGate.allowsWrites(), closeDb: false }) : undefined;
  const vaultSwitch = pgDb ? undefined : new VaultSwitch({ access, file: storePresent(cfg.vaultFile) ? cfg.vaultFile : undefined, secret: cfg.vaultKey, ttlMs: cfg.vaultTtlMs, maxMs: cfg.vaultMaxMs, peerUrl: cfg.hubMetricsPort ? cfg.vaultPeerUrl : undefined });
  const vault: VaultStore = pgVault ?? vaultSwitch!;
  const readiness = pgVault ? new HubReadiness(() => undefined) : vaultSwitch!;
  app.vault = (pgVault ?? vaultSwitch!.vault) as Vault;
  if (vaultSwitch) app.vaultSwitch = vaultSwitch;
  // with sign-in on, passwords saved while it was off (no owner) serve nobody: said once at start, while there are any
  if (auth && vaultSwitch) {
    const unowned = vaultSwitch.countUnowned();
    if (unowned > 0) console.log(`vault: ${unowned} saved passwords from before sign-in was on are kept but not used; an administrator can forget them in Accounts`);
  }
  let opq: OpQueue | undefined;
  const jobStore: HubJobStore | undefined = pgDb
    ? new PostgresJobStore(pgDb, { gate: pgGate, leaseMs: 30_000 })
    : cfg.jobsFile && storePresent(cfg.jobsFile) ? new JobStore(cfg.jobsFile, access) : undefined;
  let closed = false;
  let push: { store: HubPushStore; watch: PushWatch; listJobs: (who: Identity | undefined) => Promise<SourcedJob[]> } | undefined;
  const health = new LoopHealth();
  const diskFile = storePresent(cfg.diskHistoryFile) ? cfg.diskHistoryFile : undefined;
  const diskHistory: HubDiskHistoryStore = pgDb
    ? new PostgresDiskHistoryStore({ database: pgDb, connection: pgConnection!, cfg: cfg.diskHistory, writable: () => pgGate.allowsWrites() })
    : new DiskHistoryStore(diskFile ?? ":memory:", cfg.diskHistory, !diskFile && access?.readOnly ? undefined : access);
  app.fenceWrites = () => {
    if (pgDb) {
      pgFenced = true;
      pgVault?.fenceWrites();
      diskHistory.fenceWrites?.();
      return;
    }
    // SQLite applies query_only to every write, including cached statements and reads that touch a row.
    for (const store of [vaultSwitch, auth?.db, diskHistory, jobStore, push?.store]) {
      try {
        (store as { fenceWrites?: () => void } | undefined)?.fenceWrites?.();
      } catch (error) {
        console.error("hub: could not fence a store", error);
      }
    }
  };
  let backgroundStopped: Promise<unknown> | undefined;
  app.close = async () => {
    closed = true;
    // Every step runs, even when an earlier one fails (a store that is still draining must not keep the vault, the auth store and the backends open).
    // A failed step is logged once, and the call rejects at the end so the drain exits with code 1.
    await runCleanupSteps([
      { name: "auth change reader", run: () => { authChangeReader?.stop(); if (switchExpireTimer) clearInterval(switchExpireTimer); } },
      { name: "share tokens", run: () => shareTokens?.close() },
      { name: "health", run: () => health.close() },
      { name: "diff sessions", run: () => { if (cfg.hubHaDrain) diffs.closeSessions(); } },
      { name: "live state", run: () => liveSampler.stop() },
      { name: "disk sampler", run: () => diskSampler.stop() },
      { name: "disk history", run: () => diskHistory.close() },
      { name: "push watch", run: () => push?.watch.stop() },
      { name: "push store", run: () => push?.store.close() },
      { name: "streams", run: () => app.streams?.close() },
      { name: "background jobs", run: () => backgroundStopped ?? opq?.interrupt() }, // stop at an item boundary and hand the running jobs over
      { name: "job store", run: () => jobStore?.close() },
      { name: "vault", run: () => (pgVault ?? vaultSwitch!).close() }, // lets go of the writer role and tells the waiting pod to take it
      { name: "auth store", run: () => auth?.db.close() },
      { name: "source backends", run: () => Promise.all([...sources.values()].map((s) => s.backend.close().catch(() => undefined))) },
      { name: "postgres db", run: () => pgDb?.close() },
    ]);
  };
  /**
   * Act as root, checked again before each agent call (also a job's, whose owner was stored when it started, maybe before a restart): the
   * session the switch belongs to still holds it with the same end, the name is still in FILEDECK_ADMINS, the account epoch has not
   * risen, and the end is still ahead. Otherwise the call goes as the plain system user.
   */
  const asRootOk = async (id: Identity & { kind: "sys" }): Promise<boolean> => {
    if (!auth || !id.asRootSession || id.asRootUntil === undefined) return false;
    const now = (opts?.now ?? Date.now)();
    if (!cfg.admins.includes(id.name) || now >= id.asRootUntil) return false;
    const [asRootUntil, epoch] = await Promise.all([
      auth.sessions.asRootOf(id.asRootSession),
      auth.accounts.epochOf("sys", id.name),
    ]);
    return asRootUntil === id.asRootUntil && epoch === id.epoch;
  };
  const bindingUnavailable = () => Response.json({ error: "local account binding unavailable" }, { status: 503, headers: { "Retry-After": "10" } });
  const accountChanged = () => Response.json({ error: "account changed" }, { status: 401 });
  // Every call to an agent names the person behind it (with auth on, a call with nobody behind it throws). Only the open
  // probes go out without a user header: they carry no data and are made for nobody in particular.
  // With auth on the client's cookie (its session) never goes to an agent, whatever path built the headers.
  // The agents' sign-in routes are the hub's alone (signInCall above): no person's request ever reaches them through here.
  const agentSend = (n: { name: string; url: string }, rest: string, init?: RequestInit, storageGroups: boolean | "view" = false, accountChange = false) => {
    if (cfg.auth && isAgentAuthPath(rest)) return Promise.reject(new Error("the agents' sign-in routes are not forwarded"));
    if (cfg.auth) init = withoutCookie(init);
    if (isOpenProbe(rest)) return userContext.exit(() => agentFetch(n.url + rest, withAgentToken(init, cfg.agentToken, n.name)));
    const cleanup = normaliseAgentPath(rest)?.replace(/\/+$/, "") === CLEANUP_RECENT_PATH;
    const id = currentUser();
    const send = async (binding?: string | null) => {
      const nonce = auth && cleanup ? randomUUID() : undefined;
      const rootOk = id?.kind === "sys" && id.asRootUntil !== undefined ? await asRootOk(id) : false;
      let request = withAgentToken(init, cfg.agentToken, n.name, cfg.auth, () => rootOk, storageGroups, binding, nonce, accountChange);
      if (cleanup && !cfg.auth && cfg.agentToken && request) {
        // With sign-in off every caller of the hub is an administrator. The agent still needs a signed claim for cleanup data.
        const headers = new Headers(request.headers);
        headers.set(USER_HEADER, signClaim({ kind: "sys", name: "filedeck-hub", admin: true, epoch: 0, iat: Date.now() }, cfg.agentToken));
        request = { ...request, headers };
      }
      const response = await agentFetch(n.url + rest, request);
      if (!auth || !cleanup) return response;
      if (response.status === 403) {
        void response.body?.cancel();
        return Response.json({ error: "no access to this machine" }, { status: 403 });
      }
      if (!response.ok) {
        void response.body?.cancel();
        if (response.status === 401) return accountChanged();
        if (response.status === 400) {
          return Response.json({ error: "sinceMs must be a non-negative integer and limit must be a positive integer" }, { status: 400 });
        }
        return bindingUnavailable();
      }
      const claim = new Headers(request?.headers).get(USER_HEADER);
      const proof = response.headers.get(RUN_AS_HEADER);
      const verified = cfg.agentToken && claim && proof
        ? verifyCleanupRunAsProof(cfg.agentToken, n.name, claim, proof, binding === undefined ? "" : binding)
        : undefined;
      if (verified === undefined || response.status !== (binding === null ? 204 : 200)) {
        void response.body?.cancel();
        return bindingUnavailable();
      }
      if (id && (await auth.accounts.epochOf(id.kind, id.name)) !== id.epoch) {
        void response.body?.cancel();
        return accountChanged();
      }
      return binding === null ? new Response(null, { status: 204, headers: { [RUN_AS_HEADER]: verified } }) : response;
    };
    // Track root calls so switching off can wait for a job that is still starting.
    if (auth && id?.kind === "virt" && !accountChange) {
      const accounts = auth.accounts;
      const bound = async () => {
        let binding: string | null | undefined;
        try {
          binding = await accounts.runAsBinding(id.name, n.name, id.epoch);
        } catch {
          return bindingUnavailable();
        }
        if (binding === undefined) return accountChanged();
        if (binding !== null) return send(binding);
        // Older agents can answer a GET directly. Resolve the binding before sending a request with a body.
        const inline = (init?.method ?? "GET") === "GET";
        if (cleanup && !inline) return new Response(null, { status: 405 });
        const response = await (inline
          ? send(null)
          : agentFetch(n.url + RUN_AS_PROBE, withAgentToken({ signal: init?.signal }, cfg.agentToken, n.name, true, () => false, false, null)));
        if (!response.ok) return response;
        const offered = response.headers.get(RUN_AS_HEADER);
        if (!cleanup && inline && offered === null) return response;
        void response.body?.cancel();
        if (!cleanup && response.status === 200 && offered === null) return send(); // older agents answer with their usual node info
        if (response.status !== 204 || offered === null || !RUN_AS_ATTESTATION.test(offered)) return bindingUnavailable();
        try {
          binding = await accounts.bindRunAs(id.name, n.name, id.epoch, offered);
        } catch {
          // A concurrent first request can have saved the binding before this hub lost write access.
          try {
            binding = await accounts.runAsBinding(id.name, n.name, id.epoch);
          } catch {
            return bindingUnavailable();
          }
        }
        if (binding === null) return bindingUnavailable();
        return binding === undefined ? accountChanged() : send(binding);
      };
      return bound();
    }
    const p = send();
    if (id?.kind === "sys" && id.asRootUntil !== undefined) {
      void asRootOk(id).then((ok) => {
        if (ok) rootCalls.track(RootCalls.key(id.name, id.asRootUntil!), p);
      });
    }
    return p;
  };
  /**
   * Whether the agent of `n` applies the account rules of the caller (docs/node-access.md): its `/api/info` says `accessHeader: true`. A TypeScript agent
   * with sign-in on says it. The Rust agent and a TypeScript agent with sign-in off do not. Asked as the caller, answers kept for a short time, and read
   * before a call is sent, so a change never runs on an agent that cannot confirm.
   */
  /** What the probe found: true or false, or the answer to give this caller (not kept). */
  type Probe = boolean | { status: number; text: string };
  const confirmations = new Map<string, { value: Promise<Probe>; until: number }>();
  /** The answers of the check itself (the 503, a 502 for a probe that failed): the routes that rewrite an agent's failure pass them on as they are. */
  const upgradePending = new WeakSet<Response>();
  const checkAnswer = (body: string, status: number, retry: boolean) => {
    const res = Response.json({ error: body }, { status, headers: { ...(retry ? { "Retry-After": "10" } : {}), "Cache-Control": "no-store" } });
    upgradePending.add(res);
    return res;
  };
  /** How long an answer of the agent is kept. Only a 200 answer in JSON is kept; any other answer is not. */
  const CONFIRM_MS = 15_000;
  const NOT_CONFIRM_MS = 10_000;
  /** True or false for an agent that answered, else the response for this caller (the agent's own 401, or a 502): nothing is kept for that. */
  const agentConfirms = (n: { name: string; url: string }): Promise<Probe> => {
    const now = Date.now();
    if (opts?.agentsConfirm) return Promise.resolve(true);
    const known = confirmations.get(n.name);
    if (known && known.until > now) return known.value;
    const entry: { value: Promise<Probe>; until: number } = { value: Promise.resolve(false), until: now + CONFIRM_MS };
    entry.value = (async (): Promise<Probe> => {
      const id = currentUser();
      const rootOk = id?.kind === "sys" && id.asRootUntil !== undefined ? await asRootOk(id) : false;
      const res = await agentFetch(n.url + "/api/info", withAgentToken({ signal: AbortSignal.timeout(5000) }, cfg.agentToken, n.name, cfg.auth, () => rootOk));
      if (res.status === 401) return { status: 401, text: (await res.text().catch(() => "")).slice(0, 500) }; // (the agent's own refusal, for this caller: an identity that is out of date)
      // only a 200 answer in JSON counts (the Rust agent has no `accessHeader`: it does not confirm)
      let info: { accessHeader?: unknown } | null | undefined;
      try {
        info = res.ok ? ((await res.json()) as { accessHeader?: unknown } | null) : undefined;
      } catch {
        info = undefined;
      }
      if (info === undefined || info === null || typeof info !== "object") return { status: 502, text: JSON.stringify({ error: "agent unavailable" }) };
      const flag = info.accessHeader === true;
      if (!flag) entry.until = Date.now() + NOT_CONFIRM_MS;
      return flag;
    })();
    confirmations.set(n.name, entry);
    // a probe that failed or gave no definite answer is not kept
    const forget = () => { if (confirmations.get(n.name) === entry) confirmations.delete(n.name); };
    entry.value.then((v) => { if (typeof v !== "boolean") forget(); }, forget);
    return entry.value;
  };
  /** Every call to an agent passes the shared check (node-access.ts). Sign-in off: every caller acts as root and nothing is checked. */
  const agentCall = async (n: { name: string; url: string }, rest: string, init?: RequestInit, storageGroups: boolean | "view" = false, accountChange = false): Promise<Response> => {
    if (!cfg.auth || !auth || /^\/(healthz|readyz)(\?|$)/.test(rest) || isAgentAuthPath(rest)) return agentSend(n, rest, init, storageGroups, accountChange);
    const id = currentUser();
    if (!id) return agentSend(n, rest, init, storageGroups, accountChange); // (throws: a call without an identity)
    const caller: Caller = {
      signInOff: false,
      rootActing: id.kind === "sys" && id.asRootUntil !== undefined && (await asRootOk(id)),
      admin: await isAdmin(cfg, auth.accounts, id),
      grants: id.kind === "virt" ? id.nodes[n.name]?.grants : undefined,
    };
    const route = routeClass(init?.method ?? "GET", rest);
    if (decideNodeAccess({ caller, agentConfirms: true, route }).kind === "deny") throw new NoAccessError();
    if (needsConfirmation({ caller, route })) {
      const yes = await agentConfirms(n);
      if (typeof yes === "object") {
        const answer = new Response(yes.text, { status: yes.status, headers: { "content-type": "application/json", "Cache-Control": "no-store" } });
        upgradePending.add(answer);
        return answer;
      }
      if (!yes) return checkAnswer(AGENT_UPGRADE_PENDING, 503, true);
    }
    // an agent that stops confirming (restarted with sign-in off) or stops answering is asked again before the next call
    const sent = await agentSend(n, rest, init, storageGroups, accountChange).catch((e) => { confirmations.delete(n.name); throw e; });
    if (sent.status === 401) confirmations.delete(n.name);
    return sent;
  };
  const agents = new Map<string, Target>(cfg.nodes.map((n) => [n.name, { fetch: async (rest, init) => agentCall(n, rest, init) }]));
  app.nodeTargets = agents; // (tests reach the agent calls through it)
  // The same agents, asked with the `storageView` claim: for an account that is not an administrator, who gets the view routes (status-view.ts)
  const viewAgents = new Map<string, Target>(cfg.nodes.map((n) => [n.name, { fetch: async (rest, init) => agentCall(n, rest, init, "view") }]));
  const sources = buildSources(cfg);
  for (const [name, backend] of Object.entries(injected ?? {})) {
    sources.set(name, { config: { name, type: backend.type, host: "test", root: "/" }, backend });
  }
  /**
   * What an account may do on a network source (sign-in on): read-write for an administrator now (FILEDECK_ADMINS or the stored flag,
   * read at each call, never the identity's own `admin`), else its source grant; undefined without a grant or without an identity.
   * An identity whose epoch is not the account's epoch in the store now has no access at all, administrator or not: a job that
   * outlived a change of its account (a deleted name reads its retired epoch, a name made again starts above it) never uses the
   * grants of what the account is now.
   */
  const sourceGrants = auth ? (pgAuth ? pgAuth.sourceGrants : new SourceGrants((auth as HubAuth).db)) : undefined;
  const sourceAccessOf = async (id: Identity | undefined, source: string): Promise<SourceAccess | undefined> => {
    if (!auth || !sourceGrants || !id) return undefined;
    if ((await auth.accounts.epochOf(id.kind, id.name)) !== id.epoch) return undefined;
    if (await isAdmin(cfg, auth.accounts, id)) return { write: true };
    return await sourceGrants.get(source, id.kind, id.name);
  };
  /** Source types that only ever read (object stores): changes are refused for everyone, administrators too, with sign-in on or off. */
  const fixedReadOnly = (name: string) => OBJECT_STORE_TYPES.has(sources.get(name)?.config.type ?? "");
  const sourceOpts = { maxUpload: cfg.maxUpload, maxEdit: cfg.maxEdit, hashConcurrency: cfg.hashConcurrency, walkMaxEntries: cfg.walkMaxEntries, searchConcurrency: cfg.searchConcurrency, searchMaxFileBytes: cfg.searchMaxFileBytes, searchMaxBytes: cfg.searchMaxBytes, thumbs: makeThumbnailer(cfg) };
  for (const [name, s] of sources) {
    if (agents.has(name)) throw new Error(`source ${name} collides with a node of the same name`);
    const sapp = createSourceApp(name, s.backend, { ...sourceOpts, indexFile: cfg.indexDir ? path.join(cfg.indexDir, `source-${name}.db`) : "" });
    // With sign-in on, every call is checked here against the account behind it (a hub job runs as its owner), so the proxy, hub jobs,
    // transfers, compares and the vault routes are all covered, and a grant taken away stops a running job at its next call. A
    // read-only grant lets only GET and HEAD through; a change is refused before the source app sees it.
    agents.set(name, {
      fetch: async (rest, init) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const changes = method !== "GET" && method !== "HEAD";
        // the grant comes first: an account without one gets "No access", whatever it asks, and learns nothing about the store
        const access = cfg.auth ? await sourceAccessOf(currentUser(), name) : undefined;
        if (cfg.auth && !access) throw new NoAccessError();
        if (changes && fixedReadOnly(name)) return Response.json({ error: OBJECT_STORE_READ_ONLY }, { status: 403 });
        if (cfg.auth && access && !access.write && changes) return Response.json({ error: SOURCE_READ_ONLY }, { status: 403 });
        return sapp.fetch(new Request("http://source" + rest, init));
      },
    });
  }
  const nodeNames = new Set(cfg.nodes.map((n) => n.name));
  const probe = nodeProbe();
  const diskSampler = new DiskSampler({
    store: diskHistory,
    intervalMs: cfg.diskHistory.intervalMs,
    nodes: [...nodeNames],
    writer: () => writable() && (pgDb ? true : vaultSwitch!.tryAcquire()),
    now: opts?.now,
    read: async (name, signal) => {
      const node = cfg.nodes.find((n) => n.name === name)!;
      if (!await probe(name, node.url, signal) || signal.aborted) return;
      const init = withAgentToken({
        headers: { [MOUNT_SAMPLE_HEADER]: "1" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
      }, cfg.agentToken, name);
      const res = await agentFetch(node.url + "/api/mounts?all=1", init);
      if (!res.ok) {
        await res.body?.cancel();
        return;
      }
      return readCapacities(await res.json());
    },
    log: (reason) => console.error("disk history:", reason),
  });
  /**
   * What the presence cache says of a system account on a node. A stale answer still counts; a refresh is started in the background
   * when one is due, and no request waits for it here (only /api/nodes waits, at most 2 s).
   */
  const present = async (name: string, node: string): Promise<boolean | undefined> => {
    // a name that is not a machine answers as a hidden one (403, not 404), so a system account cannot learn hidden names by trying
    if (!nodeNames.has(node)) return false;
    // act as root: every configured machine is open, also one without the account (the agent then needs no account)
    const id = currentUser();
    if (id?.kind === "sys" && id.name === name && (await asRootOk(id))) return true;
    if (!presence) return undefined;
    if (presence.due(name)) void presence.refresh(name);
    return presence.known(name, node);
  };
  /**
   * Whether the person behind the current request may use a node or source. A network source needs a grant (or an administrator,
   * `sourceAccessOf`). With auth off everything is open, as before.
   */
  const mayUse = async (name: string): Promise<boolean> => {
    if (!cfg.auth) return true;
    if (sources.has(name)) return (await sourceAccessOf(currentUser(), name)) !== undefined;
    const id = currentUser();
    if (!id) return false;
    const known = id.kind === "sys" ? await present(id.name, name) : undefined;
    return canUseNode(id, name, () => known);
  };
  /**
   * Whether the person behind the current request may change things on a node or source: false only for a network source the caller
   * has read-only. Checked up front where a request would remove from or rename on it (a move, trash, delete), so a move out of it is
   * refused before anything is copied. Access as such is `mayUse`'s question.
   */
  const mayChange = async (name: string): Promise<boolean> =>
    !sources.has(name) || (!fixedReadOnly(name) && (!cfg.auth || (await sourceAccessOf(currentUser(), name))?.write !== false));
  const noAccess = (c: import("hono").Context) => c.json({ error: "no access to this machine" }, 403);
  /**
   * A node the account may not use and a node that does not exist get one answer on the status routes, so the status code cannot tell which
   * names exist (sign-in on: 403 no access to this machine). With sign-in off no node is hidden, and a name that does not exist is a plain 404.
   */
  const noNode = (c: import("hono").Context) => (cfg.auth ? noAccess(c) : c.json({ error: "unknown node" }, 404));

  // Reachability of a source is cached briefly so the sidebar poll does not open a connection per request.
  const pingCache = new Map<string, { at: number; ok: boolean; reason?: string }>();
  const sourceOnline = async (name: string) => {
    const hit = pingCache.get(name);
    if (hit && Date.now() - hit.at < 10_000) return hit;
    let ok = false;
    let reason: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        (sources.get(name) as { backend: SourceBackend }).backend.ping(),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error("timeout")), 4000);
        }),
      ]);
      ok = true;
    } catch (e) {
      ok = false;
      // Only a fixed code is reported, never the error text (hosts, users and key details stay out of the API).
      if ((e as FsError | undefined)?.extra?.reason === "hostkey") reason = "host-key-changed";
    } finally {
      clearTimeout(timer);
    }
    const res = { at: Date.now(), ok, ...(reason ? { reason } : {}) };
    pingCache.set(name, res);
    return res;
  };

  const groupNodes = cfg.nodes.map((n) => n.name);
  const groupIO = new GroupIO(cfg.victoriaMetricsUrl, fetch, Date.now, groupNodes,
    cfg.victoriaMetricsUrl ? loadGroupRulesByNode(cfg.groupRulesFile, groupNodes) : undefined);
  app.get("/healthz", (c) => c.text("ok"));
  app.endStreams = () => longStreams.end();
  app.drainStreams = (deadline) => longStreams.finish(deadline, (signal) => {
    backgroundStopped ??= Promise.all([liveSampler.stop(), diskSampler.stop(), push?.watch.stop(), opq?.interrupt(undefined, true)]);
    return Promise.all([diffs.finishWork(signal), backgroundStopped]);
  });
  // more metric lines, added by parts of the hub that start later (the MCP server)
  const extraMetrics: (() => string[] | Promise<string[]>)[] = [() => diskHistory.metricLines(nodeNames), () => diskSampler.metricLines()];
  const metrics = new Hono().get("/metrics", async (c) => c.text([...(await health.lines()), ...groupIO.metricLines(), ...(await Promise.all(extraMetrics.map((f) => f()))).flat(), ""].join("\n")));
  // The hub port never serves /metrics (it is public and the metrics name nodes). They are served only by the metrics app, on FILEDECK_HUB_METRICS_PORT.
  app.get("/metrics", (c) => c.notFound());
  app.get("/api/info", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ mode: "hub", version: APP_VERSION, dotNodeRoutes: true });
  });
  // Readiness is a real warm check, and liveness (/healthz) is not: ready means the page shell renders and the vault answers a read. The first 200 lets this
  // pod ask the old one for the vault writer role; from the start of a drain it is 503 (see `leave`).
  if (pgAuth) {
    const readerName = process.env.POD_NAME || process.env.HOSTNAME || `hub-${randomUUID()}`;
    const reader = new AuthChangeReader({
      store: pgAuth.changes,
      reader: readerName,
      apply: (change) => {
        pgAuth!.applyChange(change);
        if ("kind" in change.end) calls.endAccount(change.end.kind, change.end.name);
      },
      onStale: () => {
        app.streams?.endAll();
      },
    });
    authChangeReader = reader;
    app.authChangeReader = reader;
    switchExpireTimer = setInterval(() => {
      if (!closed && writable()) void pgAuth!.switches.expire().catch(() => undefined);
    }, 1000);
    switchExpireTimer.unref();
  }
  registerReadyz(app, readiness, async () => {
    await renderShell();
    if (pgDb) {
      const schemaVersion = await checkPostgresSchema(pgDb);
      const wasReady = liveStateReady;
      liveStateReady = schemaVersion >= LIVE_STATE_SCHEMA_VERSION;
      if (!wasReady && liveStateReady) void userContext.exit(() => liveSampler.poll());
      await pgVault!.probe();
      if (pgAuth) {
        if (bootstrapPending && !bootstrapDone) {
          bootstrapPromise ??= pgAuth.accounts.bootstrap(bootstrapPending.name, bootstrapPending.passwordHash).then(() => {
            bootstrapDone = true;
          }).finally(() => {
            bootstrapPromise = undefined;
          });
          await bootstrapPromise;
        }
        if (authChangeReader) {
          authChangeReader.start();
          await authChangeReader.pollNow();
          if (!authChangeReader.current()) throw new Error("auth change reader is stale");
        }
      }
    }
  }, () => userContext.exit(() => { liveSampler.start(); diskSampler.start(); }));
  if (!pgDb && cfg.hubMetricsPort && vaultSwitch) registerPeerRoutes(metrics, vaultSwitch);
  if (vaultSwitch) extraMetrics.push(() => vaultSwitch.metricLines());
  app.leave = async () => {
    readiness.drain();
    await pgVault?.drain();
    longStreams.begin();
    await Promise.all([liveSampler.stop(), diskSampler.stop()]);
  };

  const diskAccessUnavailable = (c: import("hono").Context, error = DISK_ACCESS_PENDING) =>
    c.json({ error }, 503, { "Retry-After": "10", "Cache-Control": "no-store" });
  const diskAccessFor = (id: Identity | undefined, node: string, restrictGroups = false, rootActing = false) =>
    diskAccess(id?.kind === "sys" && !rootActing, id?.kind === "virt" ? id.nodes[node]?.grants ?? [] : undefined, restrictGroups);
  const groupAccessFor = async (id: Identity | undefined, node: string) =>
    diskAccessFor(
      id,
      node,
      !!auth && !(await isAdmin(cfg, auth.accounts, id)),
      id?.kind === "sys" && id.asRootUntil !== undefined ? await asRootOk(id) : false,
    );

  app.get(DISK_HISTORY_PATH, async (c) => {
    const { node, mount } = c.req.query();
    const range = historyRange(c.req.query(), cfg.diskHistory.intervalMs);
    if (!node || !canonicalDiskPath(mount) || !range) return c.json({ error: "node, mount and a bounded range of up to 2000 points are required" }, 400);
    if (!nodeNames.has(node) || !(await mayUse(node))) return noNode(c);
    const id = currentUser();
    if (auth && !id) return noAccess(c);
    const access = diskAccessFor(id, node, false, id?.kind === "sys" && id.asRootUntil !== undefined ? await asRootOk(id) : false);
    if (!access.allowsPath(mount)) return noAccess(c);
    if (access.checkHistoryPath) {
      // Check the mount path as the caller, without a capacity probe or a scan.
      try {
        const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(8000)]);
        const res = await callNode(node, "/api/fs/stat?" + new URLSearchParams({ path: mount }), { signal });
        void res.body?.cancel().catch(() => undefined);
        if (!access.accepts("stat", res)) return diskAccessUnavailable(c);
        if (res.status >= 500) return diskAccessUnavailable(c, "agent unavailable");
        if (!res.ok) return noAccess(c);
      } catch {
        return c.json({ error: "agent unreachable" }, 502);
      }
    }
    return c.json(await diskHistory.history(node, mount, range), 200, { "Cache-Control": "no-store" });
  });

  app.get("/api/groups", async (c) => {
    const id = currentUser();
    if (auth && !id) return c.json({ error: "administrators only" }, 403);
    const name = c.req.query("node");
    const visible: Config["nodes"] = [];
    for (const n of cfg.nodes) if (await mayUse(n.name)) visible.push(n);
    const targets = name === undefined ? visible : visible.filter((n) => n.name === name);
    if (name !== undefined && !targets.length) return c.json({ error: "unknown node" }, 404);
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(8000)]);
    const replies = await Promise.all(targets.map(async (n): Promise<AgentGroups | null | false> => {
      const access = await groupAccessFor(id, n.name);
      try {
        const res = await agentCall(n, "/api/groups", { signal }, access.checkGroupView ? "view" : true);
        if (!access.accepts("groups", res)) {
          void res.body?.cancel().catch(() => undefined);
          return false;
        }
        if (!res.ok) {
          await res.body?.cancel();
          return null;
        }
        const report = await res.json() as AgentGroups;
        if (!Array.isArray(report.drives) || !Array.isArray(report.labels)) return null;
        return { ...report, node: n.name };
      } catch {
        return null;
      }
    }));
    if (replies.includes(false)) return diskAccessUnavailable(c);
    const nodes = replies.filter((n): n is AgentGroups => !!n);
    const unavailable = targets.filter((_, i) => replies[i] === null).map((n) => n.name);
    return c.json(await groupIO.join(nodes, unavailable, c.get("storageSizesOnly")), 200, { "Cache-Control": "no-store" });
  });

  if (shareTokens) registerShareTokens(app, shareTokens, sessionKeyOf, (node) =>
    (sources.has(node) || cfg.nodes.some((n) => n.name === node)) && mayUse(node));

  const listVisibleNodesAndSources = async (shared?: { node?: string | null }) => {
    const inShare = (node: string) => shared?.node == null || shared.node === node;
    // a system account sees only the machines where it exists: wait (at most 2 s) for answers that are missing or old
    const id = currentUser();
    if (presence && id?.kind === "sys" && presence.due(id.name)) await presence.refresh(id.name, opts?.nodesWaitMs ?? 2000);
    // a virtual account's grant paths on each machine, in stored order (the gate reads the identity from the store on every call); the
    // web app opens the machine at the first one
    const rootsOf = (node: string) => (cfg.auth && id?.kind === "virt" && Object.hasOwn(id.nodes, node) ? { roots: id.nodes[node]!.grants.map((g) => g.path) } : {});
    const allowedNodes: Config["nodes"] = [];
    for (const n of cfg.nodes) if (inShare(n.name) && (await mayUse(n.name))) allowedNodes.push(n);
    const nodes = await Promise.all(
      allowedNodes.map(async (n) => {
        // open probe: no token needed; one slow answer from a busy agent does not make it offline (node-probe.ts)
        return { name: n.name, online: await probe(n.name, n.url), ...rootsOf(n.name), ...(shared ? { readOnly: true } : {}) };
      }),
    );
    // with sign-in on, only the sources the caller has access to; one it may only read says so
    const allowedSrcs: { config: { name: string; type: string; host: string }; readOnly: boolean }[] = [];
    for (const { config } of sources.values()) {
      if (!inShare(config.name)) continue;
      if (!cfg.auth) {
        allowedSrcs.push({ config, readOnly: fixedReadOnly(config.name) });
        continue;
      }
      const access = await sourceAccessOf(id, config.name);
      if (access) allowedSrcs.push({ config, readOnly: !!shared || !access.write || fixedReadOnly(config.name) });
    }
    const srcs = await Promise.all(
      allowedSrcs.map(async ({ config, readOnly }) => {
          const s = await sourceOnline(config.name);
          return { name: config.name, type: config.type, host: config.host, online: s.ok, ...(s.reason ? { offlineReason: s.reason } : {}), ...(readOnly ? { readOnly: true } : {}) };
        }),
    );
    return { nodes, sources: srcs };
  };

  app.get("/api/nodes", async (c) => c.json(await listVisibleNodesAndSources(c.get("sharedRead"))));

  // Folder diff jobs run here: the hub reads both agents' listings and asks each agent to hash its own files.
  const diffs = registerHubDiff(app, agents, cfg.mode === "hub" ? cfg.diffDir : "", { mayUse });
  // Bulk copy/move/trash/delete/sync run as hub jobs (survive the browser closing, pausable, conflict policy).
  opq = registerOps(app, agents, (n) => sources.has(n), jobStore ? { store: jobStore, leaseMs: 30_000 } : undefined, mayUse, mayChange, access);
  const ops = opq;
  /**
   * An account changed (password, keys, admin flag, machines, grants, sources, deletion, "end all sessions"): its epoch rises, which ends
   * its sessions and their streams; its hub jobs and compares are cancelled; and each machine is asked, as the account at its new epoch
   * (so the agent also stops its workers), to cancel its jobs there. `before` is the identity from before the change, so a machine the
   * change took away is still asked. A system account is asked on every machine.
   */
  /**
   * A call of the current account starts: undefined with sign-in off or nobody behind the request. One made under a live act-as-root
   * switch is tagged with it, so the switch's end cuts it (and only it) as well; but not a call that starts an agent job (`jobRoute`,
   * `startsAgentJob`): cutting it would not keep the agent from starting the job, and it would end the wait in `endRootJobs` early, so
   * its listing could miss that job. Those calls are short, and that wait and the late relist cover them.
   */
  const startCall = async (jobRoute = false): Promise<AccountCall | undefined> => {
    const id = cfg.auth ? currentUser() : undefined;
    if (!id) return undefined;
    const root = !jobRoute && id.kind === "sys" && id.asRootUntil !== undefined && (await asRootOk(id)) ? { key: RootCalls.key(id.name, id.asRootUntil), until: id.asRootUntil } : undefined;
    const primary = calls.start(id.kind, id.name, root, { jobStart: jobRoute });
    const actor = currentActor();
    if (!actor || (actor.kind === id.kind && actor.name === id.name)) return primary;
    // In "View as" mode, register the call under both the target and the real administrator so a change to either cuts it immediately.
    const secondary = calls.start(actor.kind, actor.name, undefined, { jobStart: jobRoute });
    return {
      signal: AbortSignal.any([primary.signal, secondary.signal]),
      done: () => {
        primary.done();
        secondary.done();
      },
    };
  };
  // Only sign-in off can share an answer. Signed-in requests check current access on every read.
  let diskCache: { expires: number; json: Promise<string> } | undefined;
  let tokenDiskCache: typeof diskCache;
  const diskSources = new DiskOverviewSources(cfg, nodeNames);
  app.get(DISKS_PATH, async (c) => {
    const id = currentUser();
    if (auth && !id) return noAccess(c);
    const nodes: string[] = [];
    for (const n of nodeNames) if (await mayUse(n)) nodes.push(n);
    const now = opts?.now ?? Date.now;
    const at = now();
    const asRoot = id?.kind === "sys" && id.asRootUntil !== undefined ? await asRootOk(id) : false;
    const call = await startCall();
    try {
      const read = () => diskOverview(nodes, at, cfg.diskHistory, diskHistory, callNode,
        call ? AbortSignal.any([call.signal, c.req.raw.signal]) : new AbortController().signal,
        (node) => diskAccessFor(id, node, false, asRoot),
        // A scoped API token never gets cleanup events or Mac metrics.
        c.get("disksToken") ? undefined : diskSources,
      );
      let answer;
      if (auth) {
        answer = JSON.stringify(await read());
      } else {
        // A scoped token and a plain read never share an answer, as only the plain read holds events.
        const token = c.get("disksToken") === true;
        let cached = token ? tokenDiskCache : diskCache;
        if (!cached || cached.expires <= at) {
          const entry = { expires: Infinity, json: read().then((data) => JSON.stringify(data)) };
          cached = entry;
          if (token) tokenDiskCache = entry; else diskCache = entry;
          void entry.json.then(() => {
            entry.expires = now() + 10_000;
          }, () => {
            if (token ? tokenDiskCache === entry : diskCache === entry) {
              if (token) tokenDiskCache = undefined; else diskCache = undefined;
            }
          });
        }
        answer = await cached.json;
      }
      const actor = currentActor();
      if (call?.signal.aborted || (id && auth && (await auth.accounts.epochOf(id.kind, id.name)) !== id.epoch) ||
          (actor && auth && (await auth.accounts.epochOf(actor.kind, actor.name)) !== actor.epoch) ||
          (asRoot && id?.kind === "sys" && !(await asRootOk(id)))) return noAccess(c);
      return c.body(answer, 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    } finally {
      call?.done();
    }
  });
  app.accountChanged = async (before: Identity): Promise<void> => {
    if (!auth) return;
    // a system administrator's act-as-root switches still on: read before the sessions go, their root jobs are cancelled below
    const roots = before.kind === "sys" ? await auth.sessions.liveAsRootEnds(before.name) : [];
    await auth.sessions.endAll(before.kind, before.name);
    // its proxied requests and transfers in flight, to machines and sources alike, are cut now (uploads fail, downloads stop); calls
    // that start an agent job are left to settle, so the waits below see the job they make
    calls.endAccount(before.kind, before.name);
    const id: Identity = { ...before, epoch: await auth.accounts.epochOf(before.kind, before.name) };
    const nodes = before.kind === "sys" ? cfg.nodes.map((n) => n.name) : Object.keys(before.nodes).filter((x) => nodeNames.has(x));
    // Job revocation delivers the new epoch with the previous grants, even after account deletion.
    // It must stop old work without binding the previous run-as account to the new epoch.
    await endAccountWork({ id, nodes, ops, diffs, call: (node, rest, init) => callNode(node, rest, init, true) });
    // a root job runs in the agent's root process, so the raised epoch does not stop it, and one still being started was not in the
    // listing above: each switch ends as Stop ends it (its calls settle, at most 2 s; its jobs are listed and cancelled; a late relist).
    // The switches end together, so they add at most 3 s to the change however many there are.
    await Promise.all(roots.map((until) => endRootJobs(before.name, until)));
  };
  // The admin routes (auth/admin-routes.ts): only with sign-in on; off, /api/admin/* is 404. `changed` is read at each call, so tests
  // can wrap app.accountChanged.
  if (auth && sourceGrants)
    registerAdmin(app, {
      cfg,
      accounts: auth.accounts,
      sessions: auth.sessions,
      sourceGrants,
      vault,
      nodes: cfg.nodes.map((n) => n.name),
      sources: [...sources.values()].map(({ config }) => ({ name: config.name, type: config.type })),
      links: auth.links,
      tailscale: auth.tailnet.mode,
      onAsRootEnd: endRootJobs,
      // the account lookup the sign-in uses (2 s; no answer is undefined): a name a machine knows, or a run-as user it does not
      systemExists: sysAuth ? (node, name) => sysAuth.exists(node, name) : undefined,
      changed: (before) => app.accountChanged(before),
      viewAs: (targetId) => runAs(targetId, () => listVisibleNodesAndSources()),
      filterBookmarks: async (targetId, bookmarks) => {
        if (presence && targetId.kind === "sys" && presence.due(targetId.name)) await presence.refresh(targetId.name, opts?.nodesWaitMs ?? 2000);
        return runAs(targetId, () =>
          filterBookmarksAsync(targetId, bookmarks, {
            isSource: (node) => sources.has(node),
            sourceAccess: (id, source) => sourceAccessOf(id, source),
            present,
          }),
        );
      },
    });
  else registerAdminOff(app);
  // Job notifications by Web Push (push/): the hub keeps the browsers' subscriptions per account and session, and its watch lists each
  // subscribed account's jobs as that account (hub operations, compares, each machine's jobs) and sends one push per job that ended.
  if (cfg.push && (pgDb || (storePresent(cfg.pushFile) && (!access?.readOnly || cfg.pushFile !== ":memory:")))) {
    const store: HubPushStore = pgDb ? new PostgresPushStore(pgDb, pgGate) : new PushStore(cfg.pushFile, undefined, access);
    const toId = async (owner: string): Promise<Identity | undefined> => {
      if (!auth) return undefined;
      const i = owner.indexOf(":");
      const kind = owner.slice(0, i);
      const name = owner.slice(i + 1);
      if (kind === "virt") return (await auth.accounts.identity("virt", name)) ?? undefined;
      if (kind === "sys" && name) return { kind: "sys", name, admin: false, epoch: await auth.accounts.epochOf("sys", name) };
      return undefined;
    };
    const listJobs = async (who: Identity | undefined, signal?: AbortSignal): Promise<SourcedJob[]> => {
      // an administrator sees everyone's jobs: the push is about the account's own, so it lists as a plain member (and never as root)
      const id: Identity | undefined = who ? (who.kind === "sys" ? { kind: "sys", name: who.name, admin: false, epoch: who.epoch } : { ...who, admin: false }) : undefined;
      const as = <T>(f: () => T): T => (id ? runAs(id, f) : f());
      const out: SourcedJob[] = [];
      const add = (source: string, v: { id: string; title: string; state: string; origin?: string; finishedAt?: number; error?: string }) =>
        out.push({ source, id: v.id, title: v.title, state: v.state, origin: v.origin, finishedAt: v.finishedAt, error: v.error });
      for (const v of ops.list(id)) add("ops", v);
      for (const v of as(() => diffs.visible())) add("diff", v);
      const names = !id || id.kind === "sys" ? cfg.nodes.map((n) => n.name) : Object.keys(id.nodes).filter((x) => nodeNames.has(x));
      await Promise.all(
        names.map(async (node) => {
          try {
            const r = await as(() => callNode(node, "/api/jobs", { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) }));
            if (!r.ok) return void (await r.body?.cancel().catch(() => undefined));
            const v = (await r.json()) as { jobs?: unknown };
            for (const j of Array.isArray(v?.jobs) ? v.jobs : [])
              if (j && typeof j === "object" && typeof j.id === "string" && typeof j.title === "string" && typeof j.state === "string") add(`node:${node}`, j);
          } catch {
            /* a machine that is down has no news: asked again at the next pass */
          }
        }),
      );
      return out;
    };
    const watch = new PushWatch({
      store,
      writable,
      subject: cfg.pushSubject,
      signIn: !!auth,
      sessionState: auth
        ? async (k) => {
            const st = await auth!.sessions.state(k);
            // A Tailscale session with the headers source cannot be checked again without a request: once it is idle (the app is closed), its
            // subscriptions go with it. The socket source is asked again before each push (`bound`).
            if (st.state === "idle" && auth!.tailnet.mode !== "socket" && (await auth!.sessions.tailnetOf(k))) return { state: "gone" } as const;
            return st;
          }
        : undefined,
      bound: auth ? (k) => pushBound(auth!, k) : undefined,
      identityOf: toId,
      listJobs,
    });
    // a session that ends (sign-out, the absolute limit, ended by an administrator) and an account that changes take their subscriptions
    // with them. A session that only went idle (the app is closed) keeps them until its absolute end: notifications while the app is
    // closed are the point. The end of an act-as-root switch leaves the session, and its subscriptions, as they are.
    auth?.sessions.onEnd((e) => {
      if (!writable()) return;
      if ("key" in e) {
        if (e.idle && e.until) store.detach(e.key, e.until);
        else if (!e.asRoot) store.removeSession(e.key);
      } else store.removeOwner(`${e.kind}:${e.name}`);
    });
    push = { store, watch, listJobs };
    // (tests read the store through this)
    Object.assign(app, { push });
    if (!closed && !access?.readOnly) watch.start();
  }
  registerPush(app, { store: push?.store, signIn: !!auth, hosts: cfg.pushHosts });
  if (!pgDb && !access?.readOnly && cfg.pushFile && cfg.pushFile !== ":memory:")
    for (const f of [cfg.pushFile, cfg.pushFile + "-wal", cfg.pushFile + "-shm"]) {
      try {
        fs.chmodSync(f, 0o600);
      } catch {
        /* not created */
      }
    }
  for (const f of !access?.readOnly && cfg.jobsFile ? [cfg.jobsFile, cfg.jobsFile + "-wal", cfg.jobsFile + "-shm"] : []) {
    try {
      fs.chmodSync(f, 0o600);
    } catch {
      /* not created */
    }
  }

  // Cross-node / cross-source transfer: the hub streams src -> dst. Files and folders; both ends are
  // agents or network sources. Moving removes the source afterwards (node trash, permanent on sources).
  class TransferError extends Error {
    constructor(
      public status: number,
      message: string,
    ) {
      super(message);
    }
  }
  const q = encodeURIComponent;
  const failed = async (r: Response, what: string): Promise<TransferError> => {
    let msg = r.statusText;
    try {
      msg = ((await r.json()) as { error?: string }).error ?? msg;
    } catch {
      /* not json */
    }
    return new TransferError(r.status >= 400 && r.status < 600 ? r.status : 502, `${what}: ${msg}`);
  };
  interface StatLite {
    type: string;
    mtime?: number;
    linkDir?: boolean;
    broken?: boolean;
  }
  /** Links and special files met inside folders: not transferred, counted so a move keeps its source. */
  interface Tally {
    skipped: number;
  }
  const statOf = async (t: Target, p: string): Promise<StatLite | null> => {
    const r = await t.fetch(`/api/fs/stat?path=${q(p)}`);
    if (r.status === 404) return null;
    if (!r.ok) throw await failed(r, "stat");
    return (await r.json()) as StatLite;
  };
  const joinP = (dir: string, name: string) => (dir === "/" ? "" : dir) + "/" + name;
  interface TOpts {
    overwrite: boolean;
    preserveTimes: boolean;
    move: boolean;
  }
  async function transferFile(src: Target, sp: string, st: StatLite, dst: Target, dir: string, name: string, o: TOpts) {
    const down = await src.fetch(`/api/fs/download?path=${q(sp)}`);
    if (!down.ok) throw await failed(down, "source read");
    const headers: Record<string, string> = {};
    const len = down.headers.get("content-length");
    if (len !== null) headers["content-length"] = len;
    // the download goes up through a body this function can always close: when the destination fails before reading it (unreachable,
    // a refusal) or after reading part of it, the source's read stream is closed, whoever holds the body's reader
    const body = down.body ? closableBody(down.body) : undefined;
    let up: Response;
    try {
      up = await dst.fetch(
        `/api/fs/upload?dir=${q(dir)}&name=${q(name)}` + (o.overwrite ? "&overwrite=1" : "") + (o.preserveTimes && st.mtime ? `&mtime=${Math.floor(st.mtime)}` : ""),
        { method: "PUT", body: body?.stream ?? "", duplex: "half", headers } as RequestInit,
      );
    } catch (e) {
      body?.close();
      throw e;
    }
    if (!up.ok) {
      body?.close();
      throw await failed(up, "destination write");
    }
    return (await up.json()) as { path: string };
  }
  async function transferTree(src: Target, sp: string, dst: Target, dir: string, o: TOpts, tally: Tally, depth = 0): Promise<{ path: string }> {
    const st = await statOf(src, sp);
    if (!st) throw new TransferError(404, "source not found");
    if (st.type === "symlink" && depth === 0) {
      // a link chosen by name is followed to what it points at; links inside folders are not
      if (st.broken) throw new TransferError(400, "the link points at nothing");
      // a move would copy what the link points at and remove only the link: the data would exist twice
      if (o.move) throw new TransferError(400, "a link cannot be moved; copy it, or move what it points at");
      st.type = st.linkDir ? "dir" : "file";
    }
    const name = path.posix.basename(sp);
    if (st.type === "file") return transferFile(src, sp, st, dst, dir, name, o);
    if (st.type !== "dir") throw new TransferError(400, "only files and folders can be transferred");
    if (depth > 64) throw new TransferError(400, "folder nesting too deep");
    const dp = joinP(dir, name);
    const cur = await statOf(dst, dp);
    if (cur && (cur.type !== "dir" || !o.overwrite)) throw new TransferError(409, "destination exists");
    if (!cur) {
      const mk = await dst.fetch("/api/fs/mkdir", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: dp }) });
      if (!mk.ok) throw await failed(mk, "destination mkdir");
    }
    // every child, not the page the browser gets (that one stops at 20 000 entries)
    const ls = await listChildren((rest, init) => src.fetch(rest, init), sp, undefined, (r) => failed(r, "source list")).catch((e) => {
      if (e instanceof ChildListError) throw new TransferError(502, `source list: ${sp}: ${e.message}`);
      throw e;
    });
    if (ls.truncated) throw new TransferError(502, `source list: ${sp} has more entries than the node lists in one walk`);
    for (const e of ls.entries) {
      if (e.type === "symlink" || e.type === "other") {
        tally.skipped++;
        continue;
      }
      await transferTree(src, e.path, dst, dp, o, tally, depth + 1);
    }
    return { path: dp };
  }

  app.post("/api/transfer", async (c) => {
    const b = (await c.req.json().catch(() => null)) as {
      src?: { node: string; path: string };
      dst?: { node: string; dir: string };
      op?: "copy" | "move";
      /** replace an existing file of the same name at the destination (folders are merged) */
      overwrite?: boolean;
      /** give the destination file the source's modification time */
      preserveTimes?: boolean;
    } | null;
    // a node the caller may not use and one that does not exist look the same, so hidden node names stay hidden
    for (const end of [b?.src, b?.dst]) if (typeof end?.node === "string" && !(await mayUse(end.node))) return noAccess(c);
    // a move removes the source at the end: out of a read-only source it is refused before anything is copied
    if (b?.op === "move" && typeof b.src?.node === "string" && !(await mayChange(b.src.node))) return c.json({ error: SOURCE_READ_ONLY }, 403);
    // a copy or a move writes into its destination: into a read-only source it is refused before anything is read
    if (typeof b?.dst?.node === "string" && !(await mayChange(b.dst.node))) return c.json({ error: SOURCE_READ_ONLY }, 403);
    const srcTarget = b?.src && agents.get(b.src.node);
    const dstTarget = b?.dst && agents.get(b.dst.node);
    if (!b?.src || !b.dst || !srcTarget || !dstTarget) return c.json({ error: "unknown node" }, 404);
    if (typeof b.src.path !== "string" || typeof b.dst.dir !== "string" || !b.src.path.startsWith("/") || b.src.path === "/") {
      return c.json({ error: "invalid path" }, 400);
    }
    // cut when the account changes: the call in flight fails (a file being written fails, not cut short) and no further call is made
    const call = await startCall();
    const src = call ? cuttableTarget(srcTarget, call.signal) : srcTarget;
    const dst = call ? cuttableTarget(dstTarget, call.signal) : dstTarget;
    try {
      const tally: Tally = { skipped: 0 };
      const res = await transferTree(src, b.src.path, dst, b.dst.dir, { overwrite: b.overwrite === true, preserveTimes: b.preserveTimes === true, move: b.op === "move" }, tally);
      if (b.op === "move" && tally.skipped > 0) {
        throw new TransferError(409, `copied, but ${tally.skipped} link${tally.skipped === 1 ? "" : "s"} or special file${tally.skipped === 1 ? " was" : "s were"} not transferred; the source was kept`);
      }
      if (b.op === "move") {
        const isSource = sources.has(b.src.node);
        const rm = await src.fetch(isSource ? "/api/fs/delete" : "/api/fs/trash", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ paths: [b.src.path] }),
        });
        if (!rm.ok) throw await failed(rm, "copied, but removing the source failed");
      }
      return c.json(tally.skipped > 0 ? { ...res, skipped: tally.skipped } : res, 201);
    } catch (e) {
      if (e instanceof TransferError) return c.json({ error: e.message }, e.status as 400);
      if (e instanceof NoAccessError) return noAccess(c);
      if ((e as Error)?.name === "AbortError") return new Response(null, { status: 499 });
      return c.json({ error: "transfer failed" }, 502);
    } finally {
      call?.done();
    }
  });

  // With auth on each account has its own saved passwords: the owner is the signed-in account.
  // A call with nobody behind it would see every entry, so it fails instead (the gate makes this unreachable).
  const vaultOwner = () => {
    const id = currentUser();
    if (!id) throw new Error("vault use without an identity");
    return `${id.kind}:${id.name}`;
  };
  /**
   * Whether the account a request began as is still the same account (it exists, at the epoch read when the request began). A password
   * typed in a request that waited on its agent is saved only then: an account deleted, made again or changed meanwhile gets nothing.
   */
  const ownerHoldsFor = (id: Identity | undefined): (() => Promise<boolean>) | undefined => {
    if (!auth || !id) return undefined;
    return async () => (id.kind === "sys" || (await auth.accounts.get(id.name)) !== undefined) && (await auth.accounts.epochOf(id.kind, id.name)) === id.epoch;
  };
  registerVaultRoutes(app, vault, (n) => cfg.nodes.some((x) => x.name === n), cfg.auth ? { owner: vaultOwner, mayUse } : undefined);

  /**
   * How an event stream of a Tailscale session keeps to the session's binding (spec decision 2). Socket source: the binding is checked
   * again while the stream is open, from what the stream's own request carried (`tailnetInputOf`), through the same cached whois and the
   * same `tailnetBinding` as the gate; it never counts as use. A refusal ends the session (one audit line, with the reason), and so the
   * stream; `none` (the device gone from the tailnet) ends only the stream, as the gate keeps the session; `unavailable` keeps both.
   * Headers source: nothing can be asked again without a request, so the stream ends after `TAILNET_STREAM_MS` and the browser's
   * reconnect goes through the gate.
   */
  const tailnetStream = (c: import("hono").Context, key: string): { endsAt?: number; bound?: () => Promise<"ok" | "end"> } => {
    if (!auth) return {};
    const src = auth.tailnet;
    const input = tailnetInputOf(c);
    if (src.mode !== "socket" || !input) return { endsAt: (opts?.now ?? Date.now)() + TAILNET_STREAM_MS };
    const a = auth;
    return {
      bound: async () => {
        const s = await a.sessions.recordOf(key);
        if (!s) return "end";
        const b = await tailnetBindingAsync(await src.identifyInput(input, { background: true }), s, a.links);
        if (b === "ok" || b === "unavailable") return "ok";
        if (b === "none") return "end";
        await a.sessions.endKey(key);
        (auditSink ?? ((l: string) => console.log(l)))(
          JSON.stringify({
            audit: true,
            ts: new Date().toISOString(),
            who: "hub",
            event: "session-ended",
            user: `${s.kind}:${s.name}`,
            tailnet: { ...(s.tailnetSubject !== undefined ? { subject: s.tailnetSubject } : {}), source: "socket", reason: b.reason },
          }),
        );
        return "end";
      },
    };
  };

  /**
   * An event stream of a session (sign-in on): it ends with the session, as `LiveStreams` says (see auth/streams.ts). A stream opened under the
   * act-as-root switch ends with the switch too (turned off, its end passed, or no longer held). The gate gave the identity the switch, so the agent
   * call may have carried it: the stream counts as one, and track ends it at once if the switch is already gone.
   */
  const trackLive = async (c: import("hono").Context, out: Response, session: string, upstream: AbortController, id: Identity): Promise<Response> => {
    const asRoot = id.kind === "sys" && id.asRootUntil !== undefined ? { until: id.asRootUntil, ok: () => asRootOk(id) } : undefined;
    const absolute = await auth?.sessions.endsAt(session);
    const ts = sessionMethodOf(c) === "tailscale" ? tailnetStream(c, session) : {};
    const endsAt = ts.endsAt !== undefined ? Math.min(absolute ?? Infinity, ts.endsAt) : absolute;
    return app.streams!.track(session, id.kind, id.name, out, { abort: () => upstream.abort(), asRoot, endsAt, ...(ts.bound ? { bound: ts.bound } : {}) });
  };
  /**
   * Node health, disk pressure and the change events name every path of a machine. With sign-in on, an administrator gets the full answer;
   * any other signed-in account gets the view routes of each agent, with only what that account may open (status-view.ts). Nobody gets
   * either without an account behind the call.
   */
  const mayReadChanges = async (): Promise<boolean> => !cfg.auth || (auth !== undefined && (await isAdmin(cfg, auth.accounts, currentUser())));
  const signedIn = () => !cfg.auth || currentUser() !== undefined;
  /** the agents to ask: the full routes for an administrator (and sign-in off), the view routes for the others */
  const statusAgents = async () => ((await mayReadChanges()) ? agents : viewAgents);
  const statusPath = (full: string, admin: boolean) => (admin ? full : VIEW_OF[full]!);
  app.get("/api/live-state", async (c) => {
    if (!signedIn() || !await mayReadChanges()) return c.json({ error: "administrators only" }, 403);
    const requested = c.req.query("node");
    const names: string[] = [];
    for (const n of cfg.nodes) if ((requested === undefined || requested === n.name) && await mayUse(n.name)) names.push(n.name);
    if (requested !== undefined && !names.length) return noAccess(c);
    const rows = await liveSampler.read(names);
    return c.json({ nodes: names.map((node) => rows.find((row) => row.node === node) ?? { node, state: "pending", stale: true, updatedAt: null, observedAt: null }) }, 200, { "cache-control": "no-store" });
  });
  app.get("/api/status", async (c) => {
    if (!signedIn()) return c.json({ error: "administrators only" }, 403);
    const names: string[] = [];
    for (const n of cfg.nodes) if (await mayUse(n.name)) names.push(n.name);
    const node = c.req.query("node");
    if (node !== undefined && !names.includes(node)) return noAccess(c);
    const call = await startCall();
    try {
      const signal = call ? AbortSignal.any([call.signal, c.req.raw.signal]) : c.req.raw.signal;
      const full = await mayReadChanges();
      const nodes = await readHubNodeStatus(node === undefined ? names : [node], full ? callNode : callNodeView, signal, full ? undefined : VIEW_PATHS.nodeStatus);
      if (signal.aborted) return c.json({ error: "request ended" }, 403);
      return c.json({ nodes }, 200, { "cache-control": "no-store" });
    } finally {
      call?.done();
    }
  });
  const NDJSON = { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" };

  // The change events of several machines in one stream: the filter goes down to every agent, each machine has its own cursor (`since`, once per machine).
  const changesPath = "/api/v1/changes";
  app.get(changesPath, async (c) => {
    if (!signedIn()) return c.json({ error: "administrators only" }, 403);
    const q = new URL(c.req.url).searchParams;
    const wanted = q.getAll("node").flatMap((n) => n.split(",")).map((n) => n.trim()).filter(Boolean);
    let names: string[];
    if (wanted.length) {
      names = [...new Set(wanted)];
    } else {
      names = [];
      for (const n of cfg.nodes) if (await mayUse(n.name)) names.push(n.name);
    }
    // a node that does not exist and a node the account may not use get the same answer: the status code must not tell which names exist
    for (const n of names) if (!(await mayUse(n)) || !agents.has(n)) return noNode(c);
    if (!names.length) return c.json({ error: "no node" }, 404);
    const since = new Map<string, string>();
    try {
      const filter = filterFromParams(q);
      for (const s of q.getAll("since")) {
        const cur = parseCursor(s);
        if (!cur) throw new FsError(400, "since is a cursor: <node>:<epoch>:<seq>");
        since.set(cur.node, s);
      }
      const session = app.streams ? sessionKeyOf(c) : undefined;
      const upstream = new AbortController();
      const id = currentUser();
      const admin = await mayReadChanges();
      const targets = admin ? agents : viewAgents;
      const body = fanIn({
        targets: names.map((node) => ({ node, fetch: (rest: string, init?: RequestInit) => targets.get(node)!.fetch(rest, init) })),
        path: statusPath(changesPath, admin),
        filter: filter.toParams(),
        since,
        signal: AbortSignal.any([c.req.raw.signal, upstream.signal]),
      });
      const out = longStreams.track(new Response(body, { headers: NDJSON }), c); // (never ends by itself: the merged change feed)
      return app.streams && session !== undefined && id ? await trackLive(c, out, session, upstream, id) : out;
    } catch (e) {
      if (e instanceof FsError) return c.json({ error: e.message }, e.status as 400);
      throw e;
    }
  });

  // Disk pressure (docs/disk-pressure.md): one node at a time, or a summary of every node. Administrators only, like the change events.
  const pressureNode = async (c: import("hono").Context): Promise<{ node: string; rest: string } | Response> => {
    const q = new URL(c.req.url).searchParams;
    const node = q.get("node");
    if (!node) return c.json({ error: "node is required" }, 400);
    if (!(await mayUse(node)) || !agents.has(node)) return noNode(c);
    const p = pressureQuery(q);
    if ("error" in p) return c.json({ error: p.error }, 400);
    return { node, rest: new URLSearchParams([...(p.disk !== undefined ? [["disk", p.disk]] : []), ["top", String(p.top)]]).toString() };
  };
  app.get(DISK_PRESSURE_PATH, async (c) => {
    if (!signedIn()) return c.json({ error: "administrators only" }, 403);
    const t = await pressureNode(c);
    if (t instanceof Response) return t;
    const call = await startCall();
    try {
      const signal = call ? AbortSignal.any([call.signal, c.req.raw.signal, AbortSignal.timeout(15_000)]) : AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(15_000)]);
      const admin = await mayReadChanges();
      const targets = admin ? agents : viewAgents;
      const r = await targets.get(t.node)!.fetch(`${statusPath(DISK_PRESSURE_PATH, admin)}?${t.rest}`, { signal });
      return new Response(r.body, { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json", "cache-control": "no-store" } });
    } catch {
      return c.json({ error: "agent unreachable" }, 502);
    } finally {
      call?.done();
    }
  });
  app.get(`${DISK_PRESSURE_PATH}/nodes`, async (c) => {
    if (!signedIn()) return c.json({ error: "administrators only" }, 403);
    const wanted = new URL(c.req.url).searchParams.getAll("node").flatMap((n) => n.split(",")).map((n) => n.trim()).filter(Boolean);
    for (const n of wanted) if (!(await mayUse(n)) || !agents.has(n)) return noNode(c);
    let names: string[];
    if (wanted.length) {
      names = [...new Set(wanted)];
    } else {
      names = [];
      for (const n of cfg.nodes) if (await mayUse(n.name)) names.push(n.name);
    }
    const call = await startCall();
    try {
      const signal = call ? AbortSignal.any([call.signal, c.req.raw.signal]) : c.req.raw.signal;
      const admin = await mayReadChanges();
      const targets = admin ? agents : viewAgents;
      const pathToUse = statusPath(DISK_PRESSURE_PATH, admin);
      const rows = await Promise.all(
        names.map(async (node) => {
          try {
            const r = await targets.get(node)!.fetch(`${pathToUse}?top=0`, { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
            if (!r.ok) {
              await r.body?.cancel();
              return { node, state: r.status === 404 ? "unsupported" : "unavailable", disks: [], source: null, at: 0 };
            }
            const s = (await r.json()) as { source: string; at: number; psi: { full: { avg10: number } }; disks: { name: string; util: number }[] };
            return { node, state: "ok", disks: s.disks.map((d) => ({ name: d.name, util: d.util, psiFull10: s.psi.full.avg10 })), source: s.source, at: s.at };
          } catch {
            return { node, state: "unavailable", disks: [], source: null, at: 0 };
          }
        }),
      );
      return c.json(rows, 200, { "cache-control": "no-store" });
    } finally {
      call?.done();
    }
  });
  app.get(DISK_PRESSURE_STREAM_PATH, async (c) => {
    if (!signedIn()) return c.json({ error: "administrators only" }, 403);
    const t = await pressureNode(c);
    if (t instanceof Response) return t;
    const session = app.streams ? sessionKeyOf(c) : undefined;
    const upstream = new AbortController();
    const id = currentUser();
    try {
      const admin = await mayReadChanges();
      const targets = admin ? agents : viewAgents;
      const r = await targets.get(t.node)!.fetch(`${statusPath(DISK_PRESSURE_STREAM_PATH, admin)}?${t.rest}`, { signal: AbortSignal.any([c.req.raw.signal, upstream.signal]) });
      if (!r.ok) return new Response(r.body, { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json", "cache-control": "no-store" } });
      const out = longStreams.track(new Response(r.body, { headers: NDJSON }), c); // (never ends by itself: the disk pressure feed)
      return app.streams && session !== undefined && id ? await trackLive(c, out, session, upstream, id) : out;
    } catch (e) {
      if ((e as Error).name === "AbortError") return new Response(null, { status: 499 });
      return c.json({ error: "agent unreachable" }, 502);
    }
  });

  // folder-only size replies are buffered to filter them: cap the requests that do so at once (memory <= max * AGENT_REPLY_LIMIT_BYTES)
  const FOLDER_DU_READS_MAX = 8;
  let folderDuReads = 0;
  const proxyNode = async (c: import("hono").Context, route: "node" | "dot" | "cleanup" = "node") => {
    const url = new URL(c.req.url);
    if (cfg.auth) url.searchParams.delete(VIEW_AS_QUERY);
    const cleanup = route === "cleanup";
    const dotOnly = route === "dot";
    const [, family, segment, nodePath = "/"] = /^\/api\/(nodes|dot-nodes)\/([^/]+)(\/.*)$/.exec(url.pathname) ?? [];
    const rest = cleanup ? CLEANUP_RECENT_PATH : nodePath;
    // Keep the markers on a separate route so older hubs cannot select a literal node.
    const dotNode = segment === "@." || segment === "@.." ? segment.slice(1) : undefined;
    if (dotOnly && (family !== "dot-nodes" || dotNode === undefined)) {
      return c.json({ error: "not found" }, 404);
    }
    const node = cleanup ? url.searchParams.get("node") : dotOnly ? dotNode : c.req.param("node");
    if (cleanup && !node) return c.json({ error: "node is required" }, 400);
    if (node === undefined || node === null) return noAccess(c);
    if (cleanup && !nodeNames.has(node)) return noNode(c);
    // a node the caller may not use and one that does not exist look the same, so hidden node names stay hidden
    const id = currentUser();
    const shared = c.get("sharedRead");
    if (!(await mayUse(node)) || (shared?.node != null && shared.node !== node)) return noAccess(c);
    const base = agents.get(node);
    if (!base) return c.json({ error: "unknown node" }, 404);
    // the agents' sign-in routes answer only the hub (they would be a way past its limiter)
    if (cfg.auth && isAgentAuthPath(rest)) return c.json({ error: "not found" }, 404);
    // Apply the same administrator check to diagnostics and the change stream.
    const agentPath = normaliseAgentPath(rest)?.replace(/\/+$/, "");
    if (agentPath === CLEANUP_RECENT_PATH) {
      if (!nodeNames.has(node)) return noNode(c);
      const grants = id?.kind === "virt" && Object.hasOwn(id.nodes, node) ? id.nodes[node]?.grants : undefined;
      if (cfg.auth && !canReadWholeNode(id?.admin, grants)) return noAccess(c);
    }
    const diskRead = !nodeNames.has(node) ? undefined
      : agentPath === "/api/groups" ? "groups"
      : agentPath === "/api/mounts" ? "mounts"
      : agentPath === "/api/fs/stat" ? "stat"
      : agentPath === "/api/du" ? (url.searchParams.getAll("topConsumers").includes("1") ? "consumers" : "du")
      : undefined;
    if (diskRead && auth && !id) return noAccess(c);
    const disk = diskRead === "groups"
      ? await groupAccessFor(id, node)
      : diskRead
        ? diskAccessFor(id, node, false, id?.kind === "sys" && id.asRootUntil !== undefined ? await asRootOk(id) : false)
        : undefined;
    const isDu = diskRead === "du" || diskRead === "consumers";
    if (disk?.folderOnly && (diskRead === "stat" || isDu)) {
      try {
        const paths = c.req.queries("path") ?? ["/"];
        if (paths.some((value) => !disk.allowsPath("/" + cleanVirtual(value).join("/")))) return noAccess(c);
      } catch (e) {
        if (e instanceof PathError) return noAccess(c);
        throw e;
      }
    }
    const isPressure = agentPath === DISK_PRESSURE_PATH || agentPath === DISK_PRESSURE_STREAM_PATH || agentPath === "/api/v1/pressure";
    const isChanges = agentPath === undefined || agentPath === changesPath;
    // the status routes of an account that is not an administrator go to the agent's view routes (only what the account may open); any other
    // way to these routes (a method other than GET, a path the hub cannot name) stays refused
    const statusRoute = isChanges || isPressure || agentPath === NODE_STATUS_PATH;
    const canReadChanges = await mayReadChanges();
    const viewRest = statusRoute && !canReadChanges && signedIn() && c.req.method === "GET" && agentPath !== undefined ? VIEW_OF[agentPath] : undefined;
    if ((statusRoute && !canReadChanges && !viewRest) || (agentPath === HOLDERS_PATH && !canReadChanges)) return c.json({ error: "administrators only" }, 403);
    // The agent's debug routes (profiles of the process) answer an administrator's claim, or any caller on the agent's own loopback. A hub that reaches its agent over
    // the loopback (NODES=local=http://127.0.0.1:8081) would make every proxied call a loopback call there, so the hub judges these paths itself: an administrator
    // only, and never with sign-in off (judged on the normalised path, as for the change stream).
    const isDebug = agentPath !== undefined && /^\/api\/debug(\/|$)/.test(agentPath);
    if (isDebug && !(cfg.auth && canReadChanges)) return c.json({ error: "administrators only" }, 403);
    // the agent's metrics name workloads, pods and paths when an operator turns those on: administrators only (with sign-in off, as before)
    if (cfg.auth && agentPath === "/metrics" && !canReadChanges) return c.json({ error: "administrators only" }, 403);
    // a request without a body (content-length 0 and no transfer-encoding) is sent as such, so it uses a pooled connection like a GET; only a real body is streamed on a connection of its own
    const len0 = c.req.header("content-length");
    const hasBody = !["GET", "HEAD"].includes(c.req.method) && (c.req.header("transfer-encoding") !== undefined || (len0 === undefined ? c.req.raw.body !== null : len0 !== "0"));
    // with auth on, any GET made with a session may answer an event stream, which must be cut off at the agent when its session ends.
    // The answer's type decides, not the request's Accept header: a client (a script with a stolen cookie) could leave that out.
    const session = app.streams && c.req.method === "GET" ? sessionKeyOf(c) : undefined;
    const upstream = session !== undefined ? new AbortController() : undefined;
    const requestSignal = c.req.raw.signal;
    const init: AgentFetchInit & { duplex?: string } = {
      method: c.req.method,
      headers: clean(c.req.raw.headers, false),
      signal: upstream ? AbortSignal.any([requestSignal, upstream.signal]) : requestSignal,
      redirect: "manual",
      // the zip download that redeems a one-use ticket must not be sent twice
      ...(c.req.method === "GET" && rest === "/api/fs/zip" && url.searchParams.has("ticket") ? { replay: false } : {}),
    };
    // The dedicated route and the generic node route share the 8 s limit and the query filter.
    const cleanupRead = cleanup || agentPath === CLEANUP_RECENT_PATH;
    if (cleanupRead) init.signal = AbortSignal.any([init.signal!, AbortSignal.timeout(8000)]);
    if (agentPath === "/api/mounts" || (isDu && disk?.folderOnly)) (init.headers as Headers).set("accept-encoding", "identity");
    (init.headers as Headers).delete(DISK_ACCESS_HEADER);
    (init.headers as Headers).delete(VIEW_AS_HEADER);
    stripBrowserContext(init.headers as Headers); // judged above; the agent sees a hub call
    if (cfg.auth) (init.headers as Headers).delete("cookie"); // the session stays with the hub (network sources too)
    // who is asking, as this hub saw it (the last hop of the forwarded chain behind a proxy, else the socket's peer: what the audit log records)
    const who = clientOf(c).ip;
    if (who) (init.headers as Headers).set(CLIENT_HEADER, who.slice(0, 64));
    if (hasBody) {
      init.body = c.req.raw.body;
      init.duplex = "half";
      const len = c.req.header("content-length");
      if (len) (init.headers as Headers).set("content-length", len);
    }
    // With sign-in on, every proxied request is the account's until its answer body is over, whatever its method: when the account
    // changes it is cut (a body on its way up fails, so the agent or source drops a partial upload; the answer stops).
    const shareRead = shared && await shareTokens?.startRead(shared);
    if (shared && (!shareRead || shareRead.signal.aborted)) return inactiveShare(c);
    const call = await startCall(startsAgentJob(c.req.method, rest));
    const sendTo = viewRest || (diskRead === "groups" && disk?.checkGroupView) ? viewAgents.get(node)! : base;
    const target = call ? cuttableTarget(sendTo, call.signal) : sendTo;
    if (shareRead) init.signal = AbortSignal.any([init.signal!, shareRead.signal]);
    const done = () => {
      shareRead?.done();
      call?.done();
    };
    const cut = (res: Response) => {
      const signal = shareRead && call ? AbortSignal.any([init.signal!, call.signal]) : shareRead ? init.signal! : call?.signal;
      return signal ? cuttableResponse(res, signal, done) : res;
    };
    try {
      if (isPasswordRoute(c.req.method, rest)) {
        // encrypted archives / PDFs: the vault supplies (and saves) the password (disabled in view-as mode)
        const r = await proxyWithVault({ vault, writable, disabled: c.get("viewAs" as never) !== undefined, owner: cfg.auth ? vaultOwner() : undefined, ownerHolds: ownerHoldsFor(currentUser()), node, target, method: c.req.method, rest, search: url.search, headers: init.headers as Headers, body: c.req.raw.body, signal: init.signal! });
        return cut(new Response(r.body, { status: r.status, headers: clean(r.headers, true) }));
      }
      if (c.get("viewAs" as never) !== undefined && agentPath === "/api/du") {
        // S12: in "View as" mode, never trigger background scans on the agent
        url.searchParams.delete("fresh");
        url.searchParams.set("cachedOnly", "1");
      }
      if (cleanupRead) {
        const query = new URLSearchParams();
        for (const key of ["sinceMs", "limit"]) {
          const value = url.searchParams.get(key);
          if (value !== null) query.set(key, value);
        }
        url.search = query.toString();
      }
      const r = await target.fetch((viewRest ?? rest) + url.search, init);
      if (upgradePending.has(r)) {
        done();
        return r;
      }
      const who0 = currentUser();
      if (cfg.auth && agentPath === "/api/info" && c.req.method === "GET" && r.ok && !(who0?.kind === "sys" && who0.asRootUntil !== undefined && (await asRootOk(who0)))) {
        // a caller that does not act as root learns the version and that the agent is up, never a path, a host or a node id
        try {
          const info = await readLimitedJson(cut(r)) as { version?: unknown; accessHeader?: unknown } | null;
          done();
          return c.json({ ok: true, ...(typeof info?.version === "string" ? { version: info.version } : {}), ...(typeof info?.accessHeader === "boolean" ? { accessHeader: info.accessHeader } : {}) });
        } catch {
          done();
          return c.json({ error: "agent unavailable" }, 502);
        }
      }
      if (diskRead && disk && !disk.accepts(diskRead, r)) {
        void r.body?.cancel().catch(() => undefined);
        done();
        return diskAccessUnavailable(c);
      }
      const type = (r.headers.get("content-type") ?? "").toLowerCase();
      if (c.req.method === "GET" && isDu && disk?.folderOnly && r.status === 200) {
        // the hub holds at most one limited reply per request, and only a few requests at a time
        if (folderDuReads >= FOLDER_DU_READS_MAX) {
          void r.body?.cancel().catch(() => undefined);
          done();
          return c.json({ error: "too many folder size reads" }, 503, { "Retry-After": "5" });
        }
        folderDuReads++;
        let body: unknown;
        try {
          body = await readLimitedJson(cut(r));
        } catch (e) {
          // A retry cannot shrink the agent reply: answer 413 with a fixed text and no Retry-After.
          if (e instanceof AgentReplyTooLarge) {
            done();
            return c.json({ error: "folder size answer is too large; reduce --max-depth" }, 413);
          }
          throw e;
        } finally {
          folderDuReads--;
        }
        const sizes = restrictDuRows(body, diskRead === "consumers", disk);
        if (!sizes) return c.json({ error: "stored sizes unavailable" }, 502);
        const headers = clean(r.headers, false);
        headers.delete("content-encoding");
        headers.delete("etag");
        headers.set("cache-control", "no-store");
        return Response.json(sizes, { headers });
      }
      if (c.req.method === "GET" && diskRead === "mounts" && disk?.folderOnly && (!r.ok || !type.startsWith("application/json"))) {
        void r.body?.cancel().catch(() => undefined);
        done();
        return c.json({ error: "mounts unavailable" }, 502);
      }
      if (c.req.method === "GET" && diskRead === "mounts" && r.ok && type.startsWith("application/json")) {
        const body = await readLimitedJson(r) as { mounts: Mount[] };
        const rows = disk?.folderOnly ? body.mounts.filter((m) => disk.allowsPath(m.mountpoint)) : body.mounts;
        const mounts = await Promise.all(rows.map(async (m) => {
          if (disk?.folderOnly && m.aliases) m = { ...m, aliases: m.aliases.filter((alias) => disk.allowsPath(alias.mountpoint)) };
          if (m.group) return m;
          const alert = await diskHistory.alert(node, m);
          return alert ? { ...m, alert } : m;
        }));
        const headers = clean(r.headers, false);
        headers.delete("content-encoding");
        headers.delete("etag");
        headers.set("cache-control", "no-store");
        return cut(Response.json(disk?.folderOnly ? { mounts } : { ...body, mounts }, { status: r.status, headers }));
      }
      // an answer that never ends by itself (an event stream, the change feed, the disk pressure feed): the drain ends it. Any other answer, a finite NDJSON listing
      // or search included, is left to finish.
      const endless = type.startsWith("text/event-stream") || (type.startsWith("application/x-ndjson") && (isChanges || agentPath === DISK_PRESSURE_STREAM_PATH));
      const cutOut = cut(new Response(r.body, { status: r.status, headers: clean(r.headers, true) }));
      const out = endless ? longStreams.track(cutOut, c) : cutOut;
      const id = currentUser();
      if (app.streams && session !== undefined && upstream && id && endless) return await trackLive(c, out, session, upstream, id);
      return out;
    } catch (e) {
      done();
      if (e instanceof SqliteWriteUnavailable) return sqliteWriteUnavailable();
      if ((e as Error).name === "AbortError") return new Response(null, { status: 499 });
      if (e instanceof NoAccessError) return noAccess(c);
      if (e instanceof AgentReplyTooLarge) return c.json({ error: `agent reply is larger than ${e.limit} bytes` }, 503, { "Retry-After": "10" });
      if (isBodyTooLarge(e)) return c.json({ error: "request body too large" }, 413);
      return c.json({ error: "agent unreachable" }, 502);
    }
  };
  app.get(CLEANUP_RECENT_PATH, (c) => proxyNode(c, "cleanup"));
  app.all("/api/nodes/:node/*", (c) => proxyNode(c));
  app.all("/api/dot-nodes/*", (c) => proxyNode(c, "dot"));

  // SPA
  const index = path.join(cfg.staticDir, "index.html");
  const renderShell = async () => renderIndex(await readFile(index, "utf8"), cfg.brand);
  const page = async (c: import("hono").Context) => {
    try {
      const html = await renderShell();
      return c.html(html, 200, { "Cache-Control": "no-cache", "Content-Security-Policy": shellCsp(html, cfg.brand), "X-Frame-Options": "DENY" });
    } catch {
      return c.text("web UI not built", 503);
    }
  };
  app.get("/", page);
  app.get("/index.html", page);
  // the app manifest carries the deployment's name (brand.ts); its own type so every browser reads it as a manifest
  const manifest = path.join(cfg.staticDir, "site.webmanifest");
  app.get("/site.webmanifest", async (c, next) => {
    let body: string;
    try {
      body = renderManifest(await readFile(manifest, "utf8"), cfg.brand);
    } catch {
      return next();
    }
    return c.body(body, 200, { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-cache" });
  });
  app.use(
    "/*",
    serveStatic({
      root: path.relative(process.cwd(), cfg.staticDir) || ".",
      onFound: (_p, c) => {
        const cc = staticCacheControl(c.req.path);
        if (cc) c.header("Cache-Control", cc);
      },
    }),
  );
  // a missing build file is a 404, never the app shell (an old tab asking for a chunk of a previous build must see the failure)
  app.all("/assets/*", (c) => c.text("not found", 404));
  app.get("*", page);
  return Object.assign(app, { metrics, addMetrics: (lines: () => string[] | Promise<string[]>) => void extraMetrics.push(lines) });
}
