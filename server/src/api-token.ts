import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { Identity } from "./auth/identity.ts";
import { currentUser, runAs } from "./auth/context.ts";
import { normaliseAgentPath } from "./agent-auth.ts";
import { looksLikeJwt, type Reviewer } from "./k8s-auth.ts";
import { DISKS_PATH } from "./disk-history-types.ts";
import { DISK_HISTORY_PATH } from "./disk-history-types.ts";
import { clientOf } from "./audit.ts";
import { LoginLimiter } from "./auth/limiter.ts";
import type { AccountCall } from "./auth/account-calls.ts";
import type { Awaitable } from "./hub-store/index.ts";
import type { ShareSummary, ShareTokenStore } from "./hub-store/sharing.ts";

/**
 * Optional read-only token (FILEDECK_API_TOKEN on the hub), sent as `X-Filedeck-Token: <token>`. What it may read is set by its scopes
 * (FILEDECK_API_TOKEN_SCOPES, default `du`): `du` is the `filedeck du` CLI, `changes` is the change event stream, `holders` is the table of who holds what.
 * Authorization is never read or changed, so an ingress login keeps working. When the header is present at all (any value,
 * also empty or repeated) it must equal the token exactly, else 401; this also holds when the feature is off, so an ingress
 * rule "skip login when X-Filedeck-Token is present" can never bypass login. A matching token may call only
 * with scope `du`: `GET /api/nodes/<node>/api/du` and `GET /api/nodes/<node>/api/jobs/<id>` (du jobs only);
 * with scope `fs-read`: node and mount lists, disk overview, disk history, file lists, metadata, reads and downloads;
 * with scope `groups`: `GET /api/groups` (storage totals only);
 * with scope `changes`: `GET /api/v1/changes`, `GET /api/nodes/<node>/api/v1/changes` and the filesystem levels `GET /api/nodes/<node>/api/v1/pressure`;
 * with scope `disk-pressure`: disk history, `GET /api/v1/disk-pressure[/stream|/nodes]` and `GET /api/nodes/<node>/api/v1/disk-pressure[/stream]`;
 * with scope `holders`: `GET /api/nodes/<node>/api/v1/holders` (read only, the processes that hold a path);
 * Any valid token can read hub information at `GET /api/info`. The dot-node routes use the same scopes as the other node routes.
 * anything else answers 403 (the debug routes always: they need a signed-in administrator, never a token). A Kubernetes ServiceAccount token never gets `changes`, `disk-pressure`, `holders` or `groups`.
 * The header is removed before the request goes to an agent.
 * A Kubernetes projected ServiceAccount token (see k8s-auth.ts) may also come in this header. It is checked with `review`, may read the `du`
 * scope only (never `changes` or `groups`), and each call is written to the audit sink with the ServiceAccount. A wrong token still answers 401.
 *
 * With sign-in on, `account` gives the identity the token acts as (FILEDECK_API_TOKEN_ACCOUNT), and the rest of the
 * request runs as that identity. When there is none (the setting is unset, or names root) a matching token answers 403.
 */
const digest = (s: string) => createHash("sha256").update(s).digest();
const SHARE_COOKIE = "__Host-filedeck-share";
const COOKIE_FLAGS = "Path=/; HttpOnly; Secure; SameSite=Strict";
const SHARE_SESSION = "/api/connections/share-session";
const SHARE_TOKEN = /^fds_(?:([A-Za-z0-9_-]{22})\.)?([A-Za-z0-9_-]{43})$/;
const HOUR_MS = 3_600_000;
type ReadGrant = Pick<ShareSummary, "id" | "node" | "expiresAt">;
const SHARE_CHECK_MS = 1000;
const SHARE_CHECK_TIMEOUT_MS = 2000;
const SHARE_CHECK_DEADLINE_MS = 5000;
type TrackedRead = {
  expiresAt: number;
  stop: () => void;
};
type TokenReads = {
  abort: AbortController;
  downloads: Set<TrackedRead>;
  checkDeadline?: NodeJS.Timeout;
};

export class ShareTokens {
  private readonly cookieKey: Buffer;
  private readonly reads = new Map<string, TokenReads>();
  private readonly pruneTimer?: NodeJS.Timeout;
  private readonly checkTimer: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly store: ShareTokenStore,
    agentToken: string,
    private readonly identity: (kind: Identity["kind"], name: string) => Awaitable<Identity | undefined>,
    private readonly now = Date.now,
  ) {
    this.cookieKey = Buffer.from(hkdfSync("sha256", agentToken, "", "filedeck-share-cookie-v1", 32));
    if (store.prune) {
      const prune = async () => {
        try {
          await store.prune!(this.now() - HOUR_MS);
        } catch {
          console.warn("Could not prune expired sharing tokens.");
        }
      };
      void prune();
      this.pruneTimer = setInterval(prune, 5 * 60_000).unref();
    }
    this.checkTimer = setInterval(() => {
      for (const [id, read] of this.reads) void this.checkRead(id, read);
    }, SHARE_CHECK_MS).unref();
  }

  private async live(id: string, readSignal?: AbortSignal): Promise<boolean> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), SHARE_CHECK_TIMEOUT_MS).unref();
    const signal = readSignal ? AbortSignal.any([readSignal, timeout.signal]) : timeout.signal;
    let onAbort!: () => void;
    try {
      const cancelled = new Promise<false>((resolve) => {
        onAbort = () => resolve(false);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      if (signal.aborted) return false;
      return await Promise.race([this.store.live(id, this.now(), signal), cancelled]);
    } catch {
      console.warn("Could not verify an active sharing token.");
      return false;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  private resetCheckDeadline(id: string, reads: TokenReads) {
    clearTimeout(reads.checkDeadline);
    reads.checkDeadline = setTimeout(() => this.endReads(id), SHARE_CHECK_DEADLINE_MS).unref();
  }

  private async checkRead(id: string, reads: TokenReads) {
    const now = this.now();
    for (const read of reads.downloads) {
      if (now >= read.expiresAt) read.stop();
    }
    if (this.reads.get(id) !== reads) return;
    const live = await this.live(id, reads.abort.signal);
    if (this.reads.get(id) !== reads) return;
    if (live) this.resetCheckDeadline(id, reads);
    else this.endReads(id);
  }

  async mint(owner: Identity, label: string, node: string | null, hours: number) {
    const id = randomBytes(16).toString("base64url");
    const secret = randomBytes(32).toString("base64url");
    const now = this.now();
    const expiresAt = now + hours * HOUR_MS;
    const { kind, name, epoch } = owner;
    if (!await this.store.insert({ id, digest: digest(secret), kind, name, epoch, label, node, expiresAt }, now)) return;
    return { id, label, node, expiresAt, token: `fds_${id}.${secret}` };
  }

  list(owner: Identity) {
    return this.store.list(owner);
  }

  async revoke(owner: Identity, id: string) {
    const revoked = await this.store.revoke(owner, id);
    if (revoked) this.endReads(id);
    return revoked;
  }

  async startRead(share: ReadGrant): Promise<AccountCall | undefined> {
    if (this.closed) return;
    const { id, expiresAt } = share;
    const expiryDeadline = performance.now() + (expiresAt - this.now());
    let active = this.reads.get(id);
    if (!active) {
      active = { abort: new AbortController(), downloads: new Set() };
      this.reads.set(id, active);
    }
    const reads = active;
    const abort = new AbortController();
    let expiryTimer: NodeJS.Timeout | undefined;
    const done = () => {
      if (!reads.downloads.delete(read)) return;
      clearTimeout(expiryTimer);
      if (reads.downloads.size === 0 && this.reads.get(id) === reads) this.endReads(id);
    };
    const stop = () => {
      done();
      abort.abort(new DOMException("Sharing token is inactive", "AbortError"));
    };
    const read: TrackedRead = { expiresAt, stop };
    // Register before the liveness check so revocation can stop pending reads.
    reads.downloads.add(read);
    const live = await this.live(id, abort.signal);
    const remaining = expiryDeadline - performance.now();
    if (!live || this.closed || abort.signal.aborted || expiresAt <= this.now() || remaining <= 0) {
      done();
      return;
    }
    expiryTimer = setTimeout(stop, Math.ceil(remaining)).unref();
    this.resetCheckDeadline(id, reads);
    return { signal: abort.signal, done };
  }

  private endReads(id: string) {
    const reads = this.reads.get(id);
    if (!reads) return;
    this.reads.delete(id);
    clearTimeout(reads.checkDeadline);
    reads.abort.abort();
    for (const read of reads.downloads) read.stop();
  }

  close() {
    this.closed = true;
    clearInterval(this.pruneTimer);
    clearInterval(this.checkTimer);
    for (const id of this.reads.keys()) this.endReads(id);
  }

  seal(raw: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.cookieKey, iv);
    const ciphertext = Buffer.concat([cipher.update(raw), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
  }

  unseal(cookie: string): string {
    if (!/^(?:[A-Za-z0-9_-]{100}|[A-Za-z0-9_-]{131})$/.test(cookie)) return "";
    try {
      const data = Buffer.from(cookie, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", this.cookieKey, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString();
    } catch {
      return "";
    }
  }

  async authenticate(raw: string) {
    const match = SHARE_TOKEN.exec(raw);
    if (!match) return;
    const lookup = match[1];
    const candidate = digest(lookup ? match[2]! : raw);
    const share = await this.store.find(lookup, candidate, this.now());
    if (!share || share.digest.length !== candidate.length || !timingSafeEqual(share.digest, candidate)) return;
    const id = await this.identity(share.kind, share.name);
    if (!id || id.epoch !== share.epoch || share.expiresAt <= this.now()) return;
    return { share, id };
  }
}

export function registerShareTokens(app: Hono, tokens: ShareTokens, sessionKey: (c: Context) => string | undefined, mayUse: (node: string) => Awaitable<boolean>) {
  const path = "/api/connections/share-tokens" as const;
  const owner = (c: Context) => sessionKey(c) ? currentUser() : undefined;
  const needsSession = (c: Context) => c.json({ error: "Sign in to manage sharing tokens." }, 403);
  app.get(path, async (c) => {
    const id = owner(c);
    return id ? c.json({ tokens: await tokens.list(id) }) : needsSession(c);
  });
  app.post(path, async (c) => {
    const id = owner(c);
    if (!id || id.name === "root") return needsSession(c);
    const body = await c.req.json().catch(() => null);
    const { label, node = null, hours = 24 } = body ?? {};
    if (typeof label !== "string" || !label.trim() || /\p{Cc}/u.test(label) || Buffer.byteLength(label) > 160 ||
        (node !== null && (typeof node !== "string" || !node)) || ![1, 24, 168].includes(hours)) {
      return c.json({ error: "Invalid share details." }, 400);
    }
    if (node !== null && !(await mayUse(node))) return c.json({ error: "No access to this device." }, 403);
    const minted = await tokens.mint(id, label.trim(), node, hours);
    return minted ? c.json(minted, 201) : c.json({ error: "Revoke a sharing token before you create another." }, 409);
  });
  app.delete(`${path}/:id`, async (c) => {
    const id = owner(c);
    if (!id) return needsSession(c);
    return await tokens.revoke(id, c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "Sharing token not found." }, 404);
  });
}

const DU = /^\/api\/nodes\/[^/]+\/api\/du$/;
const JOB = /^\/api\/nodes\/[^/]+\/api\/jobs\/[^/]+$/;
declare module "hono" {
  interface ContextVariableMap {
    storageSizesOnly?: true;
    sharedRead?: ReadGrant;
    disksToken?: true;
  }
}

const CHANGES = /^\/api\/(?:v1\/(?:changes|pressure)|nodes\/[^/]+\/api\/v1\/(?:changes|pressure))$/;
const DISK_PRESSURE = /^\/api\/(?:v1\/disk-pressure(?:\/stream|\/nodes)?|nodes\/[^/]+\/api\/v1\/disk-pressure(?:\/stream)?)$/;
const HOLDERS = /^\/api\/nodes\/[^/]+\/api\/v1\/holders$/;
const FS_READ = /^\/api\/(?:nodes|nodes\/[^/]+\/api\/(?:mounts|fs\/(?:list|stat|read|download)))$/;

export function inactiveShare(c: Context) {
  return c.json({ error: "This sharing token has expired or been revoked.", code: "share_token_inactive" }, 401, { "x-filedeck-auth": "share-inactive" });
}

export interface TokenLimiterLike {
  checkToken(ip: string): Awaitable<{ ok: true } | { ok: false; retryAfterMs: number }>;
  failToken(ip: string): Awaitable<{ ok: true } | { ok: false; retryAfterMs: number }>;
}

export function apiTokenAuth(token: string | undefined, account?: () => Awaitable<Identity | { error: string }>, scopes: readonly string[] = ["du"], k8s?: { review: Reviewer; sink: (line: string) => void }, shares?: ShareTokens, limiter: TokenLimiterLike = new LoginLimiter()): MiddlewareHandler {
  const want = token ? digest(token) : undefined;
  return async (c, next) => {
    // Headers.get joins repeated headers with ", ", which can never equal the token.
    const header = c.req.raw.headers.get("x-filedeck-token");
    const api = c.req.path.startsWith("/api/");
    const cookie = shares && api && !["same-site", "cross-site"].includes(c.req.header("sec-fetch-site") ?? "")
      ? getCookie(c, SHARE_COOKIE) : undefined;
    const shareSession = c.req.path === SHARE_SESSION;
    if (shares && shareSession && c.req.method === "DELETE" && header === null) {
      return c.json({ ok: true }, 200, { "set-cookie": `${SHARE_COOKIE}=; Max-Age=0; ${COOKIE_FLAGS}` });
    }
    if (header === null && cookie === undefined) return next();
    const got = header ?? shares!.unseal(cookie!);
    const shared = await shares?.authenticate(got);
    const configured = !!want && timingSafeEqual(digest(got), want);
    const client = clientOf(c).ip ?? "";
    const tooMany = (retryAfterMs: number) =>
      c.json({ error: "Too many failed token attempts." }, 429, { "retry-after": String(Math.ceil(retryAfterMs / 1000)) });
    const limitFailure = async () => {
      const attempt = await limiter.failToken(client);
      if (!attempt.ok) return tooMany(attempt.retryAfterMs);
    };
    if (shared && shareSession && header !== null && c.req.method === "POST") {
      return c.json({ ok: true }, 200, { "set-cookie": `${SHARE_COOKIE}=${shares!.seal(got)}; ${COOKIE_FLAGS}` });
    }
    let after: ((status: number) => void) | undefined;
    let granted = shared ? ["fs-read"] : scopes;
    if (!shared && !configured) {
      if ((cookie !== undefined && header === null) || SHARE_TOKEN.test(got)) {
        return (await limitFailure()) ?? inactiveShare(c);
      }
      if (!k8s || !looksLikeJwt(got)) return (await limitFailure()) ?? c.json({ error: "unauthorized" }, 401);
      const r = await k8s.review(got, client, async () => {
        const block = await limiter.checkToken(client);
        return block.ok ? undefined : block.retryAfterMs;
      });
      const line = (extra: object) => k8s.sink(JSON.stringify({ audit: true, who: "hub", auth: "k8s", method: c.req.method, route: c.req.path, ...extra }));
      if (!r.ok) {
        const limited = r.retryAfterMs !== undefined ? tooMany(r.retryAfterMs)
          : r.status === 401 || r.status === 403 ? await limitFailure() : undefined;
        line({ status: limited?.status ?? r.status, caller: r.who ?? null, reason: r.reason });
        if (limited) return limited;
        if (r.status === 429 || r.status === 503) return c.json({ error: "Kubernetes token review is busy." }, r.status);
        return c.json({ error: r.status === 403 ? "forbidden: this ServiceAccount may not use FileDeck" : "unauthorized" }, r.status);
      }
      const sa = `${r.namespace}/${r.name}`;
      granted = ["du"];
      after = (status) => line({ status, caller: sa });
    }
    const du = granted.includes("du");
    const changes = granted.includes("changes");
    const groups = granted.includes("groups");
    const diskPressure = granted.includes("disk-pressure");
    const holders = granted.includes("holders");
    const fsRead = granted.includes("fs-read");
    const resources = [du && "folder sizes", changes && "change events and filesystem levels", diskPressure && "disk pressure", groups && "grouped storage sizes", holders && "the holders of a path", fsRead && "file reads"].filter((resource) => typeof resource === "string");
    const permitted = new Intl.ListFormat("en-GB", { type: "conjunction" }).format(resources);
    const p = c.req.path.replace(/^\/api\/dot-nodes\/(?=@\.{1,2}\/)/, "/api/nodes/");
    // The debug routes (agent.debug.profiling) profile a running agent: a signed-in administrator only. A token never reaches them, whatever its scopes are and whatever
    // account it acts as (that account may be an administrator, which the `changes` scope needs): refused here by name, not only by the lists below.
    if (/^\/api\/(?:nodes\/[^/]+\/api\/)?debug(?:\/|$)/.test(normaliseAgentPath(p) ?? "/api/debug")) {
      const res = c.json({ error: "forbidden: the debug routes need a signed-in administrator, not a token" }, 403);
      after?.(403);
      return res;
    }
    const allowed = (c.req.method === "GET" || (shared && c.req.method === "HEAD")) &&
      ((shared && p === "/api/auth/me") || p === "/api/info" || (du && (DU.test(p) || JOB.test(p))) || (changes && CHANGES.test(p)) || (diskPressure && DISK_PRESSURE.test(p)) || (groups && p === "/api/groups") || (holders && HOLDERS.test(p)) || (fsRead && FS_READ.test(p)) || (!shared && (fsRead || diskPressure) && p === DISK_HISTORY_PATH));
    if (!allowed) {
      // The disk overview includes history and stored sizes. It needs a configured API token.
      const overviewAllowed = c.req.method === "GET" && p === DISKS_PATH && fsRead &&
        want !== undefined && timingSafeEqual(digest(got), want);
      if (!overviewAllowed) {
        const res = c.json({ error: `forbidden: this token may only read ${permitted || "no resources"}` }, 403);
        after?.(403);
        return res;
      }
    }
    if (p === DISKS_PATH) c.set("disksToken", true);
    if (p === "/api/groups") c.set("storageSizesOnly", true);
    c.req.raw.headers.delete("x-filedeck-token");
    if (shared && p === "/api/auth/me") {
      return c.json({ auth: true, kind: shared.id.kind, name: shared.id.name, admin: false, shared: true });
    }
    if (shared) {
      const { id, node, expiresAt } = shared.share;
      c.set("sharedRead", { id, node, expiresAt });
    }
    if (account || shared) {
      const id = shared?.id ?? (await account!());
      if ("error" in id) {
        const res = c.json({ error: id.error }, 403);
        after?.(403);
        return res;
      }
      c.set("user" as never, { kind: id.kind, name: id.name } as never);
      await runAs(id, next);
    } else await next();
    if (du && JOB.test(p) && c.res.status === 200) {
      const kind = ((await c.res.clone().json().catch(() => null)) as { kind?: string } | null)?.kind;
      if (kind !== "du") c.res = c.json({ error: "not found" }, 404);
    }
    after?.(c.res.status);
  };
}
