import { randomBytes } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Config } from "../config.ts";
import { clientOf, markSessionEnded, setAuditTailnet, type AuditTailnet } from "../audit.ts";
import type { Identity } from "./identity.ts";
import { checkPassword, type AccountRecord, type Accounts } from "./store.ts";
import { sessionKey, type SessionRecord, type Sessions, type SignInHow } from "./sessions.ts";
import { tailnetOf, type TailnetAnswer, type TailnetSource } from "./tailnet.ts";
import { resolve, resolveAsync, type AccountKind, type TailnetLinks } from "./tailnet-links.ts";
import type { Awaitable } from "../hub-store/index.ts";
import type { SignInProof } from "../hub-store/auth.ts";
import {
  deriveHandoffKey,
  HandoffNonces,
  isAllowedCallbackOrigin,
  parseCallbackUrl,
  safeReturnPath,
  signHandoffToken,
  verifyHandoffToken,
} from "./tailnet-handoff.ts";
import { loginMessage, parsePublicKey, verifyLogin, type Challenges } from "./sshkey.ts";
import { RateWindow, addressKey, plainAddress, type LoginLimiter, type NameFamily } from "./limiter.ts";
import { currentUser, runAs } from "./context.ts";

/**
 * Sign-in routes and the gate on the hub. With auth off only `GET /api/auth/me` exists (it says `{auth:false}`)
 * and nothing is gated. With auth on every request needs a session cookie or the API token, except the health
 * probe, the web app's own files and the sign-in routes themselves.
 */

/** Checks a system user's password or key. Part 2 does this on an agent. */
export interface SystemAuth {
  /** `address`: the client's address as the hub sees it (`clientOf`), for PAM_RHOST; undefined when the request came over no socket. */
  password(name: string, pw: string, address?: string): Promise<boolean>;
  key(name: string, pub: string, msg: Buffer, sig: Buffer): Promise<boolean>;
  /**
   * Whether the machines vouch for a system user at a Tailscale sign-in (`AgentSystemAuth.vouch`): `yes`, `no`, or `refused` (root on a
   * machine). Without it no system user signs in with Tailscale.
   */
  vouch?(name: string): Promise<"yes" | "no" | "refused">;
}

/** No system sign-in yet. The password is still hashed once, so a system name takes as long as a virtual one. */
export const unavailableSystemAuth: SystemAuth = {
  password: async (_name, pw) => {
    checkPassword(pw, null);
    return false;
  },
  key: async () => false,
  vouch: async () => "no",
};

export const COOKIE = "__Host-filedeck";
const COOKIE_ATTRS = "Path=/; HttpOnly; Secure; SameSite=Lax";
/** No failed sign-in answers sooner than this after the request arrived. */
const FAIL_FLOOR_MS = 500;
/** Challenges one client address may ask for per minute. */
const CHALLENGES_PER_MINUTE = 20;
/** A challenge for a longer name is answered but not kept. */
const MAX_NAME = 256;
/** How long the act-as-root switch lasts once turned on. */
export const AS_ROOT_MS = 15 * 60_000;

const AUTH_ROUTES = new Set([
  "/api/auth/me",
  "/api/auth/login",
  "/api/auth/challenge",
  "/api/auth/login-key",
  "/api/auth/logout",
  "/api/auth/tailnet",
  "/api/auth/login-tailscale",
  "/api/auth/tailscale/start",
  "/api/auth/tailscale/handoff",
  "/api/auth/tailscale/callback",
]);

const NO_IDENTITY: TailnetAnswer = { none: true };

export interface AuthDeps {
  cfg: Config;
  db: { hubId: string | (() => Awaitable<string>); optionalWrite(run: () => void | Promise<void>): void };
  accounts: {
    get(name: string): Awaitable<AccountRecord | undefined>;
    keys(name: string): Awaitable<string[]>;
    identity(kind: "virt", name: string): Awaitable<Identity | undefined>;
    epochOf(kind: AccountKind, name: string): Awaitable<number>;
  };
  sessions: {
    create?(kind: AccountKind, name: string, address?: string, how?: SignInHow): string;
    issue?(proof: SignInProof, address?: string, how?: SignInHow): Promise<string | undefined>;
    lookup(raw: string, opts?: { touch?: boolean }): Awaitable<SessionRecord | undefined>;
    touch(raw: string): Awaitable<boolean | void>;
    destroy(raw: string): Awaitable<void>;
    keyOf(raw: string): string;
    lastAsRootUntil?(name: string): Awaitable<number | undefined>;
    setAsRoot(raw: string, until: number | null): Awaitable<boolean | void>;
  };
  challenges: {
    issue(name: string, address: string): Awaitable<Buffer>;
    take(name: string, challenge: Buffer): Awaitable<boolean>;
  };
  limiter: {
    check(name: string, ip: string, family?: "name" | "tailnet"): Awaitable<{ ok: true } | { ok: false; retryAfterMs: number }>;
    reserve(name: string, ip: string, family?: "name" | "tailnet"): Awaitable<{ succeed(): Awaitable<void> } | { ok: true; succeed(): Awaitable<void> } | { ok: false; retryAfterMs: number }>;
    takeChallenge?(subject: string): Awaitable<{ ok: true } | { ok: false; retryAfterMs: number }>;
  };
  system: SystemAuth;
  /** The tailnet identity source (auth/tailnet.ts); the hub reads each request's identity with `readTailnet` before the gate. */
  tailnet?: TailnetSource;
  /** The tailnet links (auth/tailnet-links.ts). Without them nobody signs in with Tailscale. */
  links?: { owner(subject: string): Awaitable<{ kind: AccountKind; name: string } | undefined> };
  /** Single-use handoff nonce store override (Postgres mode). */
  handoffNonces?: { consume(jti: string, expiresAt: number): Awaitable<boolean> };
  /** clock for the challenge limit (tests) */
  now?: () => number;
  /**
   * Called after each sign-in, before the answer goes out. It must not wait: the hub starts the presence refresh of a system account
   * here (auth/presence.ts). A throw is ignored; it never fails the sign-in.
   */
  onSignIn?: (kind: "sys" | "virt", name: string) => void;
  /**
   * Called when a session's act-as-root switch is turned off early (`DELETE /api/auth/as-root`, or signing out while it is on), after
   * the switch is cleared and before the answer goes out: the hub cancels the jobs the account started on the agents under the switch,
   * which run there as root. `until` is the ended switch's end, which names it: only that switch's jobs are cancelled. It must settle
   * within a few seconds; a rejection is ignored.
   */
  onAsRootEnd?: (name: string, until: number) => Promise<void>;
}

/**
 * The key of the session the current request was admitted with (`Sessions.keyOf`), set by the gate; undefined for an API token request
 * and with auth off. The hub ties an event stream to it, so the stream ends with the session. Never logged and never sent anywhere.
 */
export const sessionKeyOf = (c: Context): string | undefined => c.get("authSession" as never) as string | undefined;

/** How the session the current request was admitted with was started (`password`, `key`, `tailscale`), when known. */
export const sessionMethodOf = (c: Context): string | undefined => (c.get("authHow" as never) as { method?: string } | undefined)?.method;

/** Notes when the request arrived, so the floor on failed sign-ins counts the time spent before the route. Put it first. */
export const markArrival = (): MiddlewareHandler => async (c, next) => {
  c.set("authArrival" as never, performance.now() as never);
  await next();
};

/** The identity the API token acts as (FILEDECK_API_TOKEN_ACCOUNT), or why there is none. */
export function tokenIdentity(
  cfg: Config,
  accounts: { identity(kind: "virt", name: string): Awaitable<Identity | undefined>; epochOf(kind: AccountKind, name: string): Awaitable<number> },
): Awaitable<Identity | { error: string }> {
  const name = cfg.apiTokenAccount;
  if (!name) return { error: "FILEDECK_API_TOKEN_ACCOUNT is not set" };
  if (name === "root") return { error: "FILEDECK_API_TOKEN_ACCOUNT may not be root" };
  return identityFor(cfg, accounts, name);
}

/** The identity of an account: a virtual account if one has the name, else the system user. */
export function identityFor(
  cfg: Config,
  accounts: { identity(kind: "virt", name: string): Awaitable<Identity | undefined>; epochOf(kind: AccountKind, name: string): Awaitable<number> },
  name: string,
): Awaitable<Identity> {
  const virt = accounts.identity("virt", name);
  if (virt instanceof Promise) return virt.then(async (v) => v ?? (await sysIdentity(cfg, accounts, name)));
  return virt ?? sysIdentity(cfg, accounts, name);
}

function sysIdentity(
  cfg: Config,
  accounts: { epochOf(kind: AccountKind, name: string): Awaitable<number> },
  name: string,
): Awaitable<Identity> {
  const epoch = accounts.epochOf("sys", name);
  if (epoch instanceof Promise) return epoch.then((e) => ({ kind: "sys", name, admin: cfg.admins.includes(name), epoch: e }));
  return { kind: "sys", name, admin: cfg.admins.includes(name), epoch };
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * The client's address for PAM (PAM_RHOST): `clientOf`'s, without a zone id, and an IPv4-mapped one (an IPv4 client on a dual-stack
 * socket) as plain IPv4, so pam_access rules for IPv4 networks match it; undefined over no socket.
 */
const pamAddress = (c: Context): string | undefined => {
  const ip = clientOf(c).ip?.replace(/%.*$/, "");
  return ip ? plainAddress(ip) : undefined;
};

function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = plainAddress(addr.replace(/%.*$/, "")).toLowerCase();
  return a === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

function peerOf(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined; // not served over a socket
  }
}

/**
 * The binding of a Tailscale session (spec decision 2), checked by the gate on every request it makes and by the hub for each of its
 * open event streams: the identity (through the 10-second whois cache) must resolve again to the session's account and subject, with
 * the same login and, when the session has one, the same device. `unavailable` (the source cannot answer) and `none` (the request did
 * not come over the tailnet, or whois does not know the address) keep the session; anything else ends it, with the reason for the audit
 * line (`changed`, or a refusal of `resolve`; `unlinked` also when whois knows the session's device but it has no valid login or tag).
 */
export function tailnetBinding(a: TailnetAnswer, s: SessionRecord, links: Pick<TailnetLinks, "owner"> | undefined): "ok" | "unavailable" | "none" | { reason: string } {
  if ("unavailable" in a) return "unavailable";
  // whois knows the session's own device, but it has no valid login or tag any more (its last tag was taken off): the session ends
  if ("none" in a) return a.node !== undefined && s.tailnetNode !== undefined && a.node.stableId === s.tailnetNode ? { reason: "unlinked" } : "none";
  const r = links ? resolve(a, links) : ({ ok: false, reason: "unlinked" } as const);
  if (!r.ok) return { reason: r.reason };
  const same =
    r.kind === s.kind &&
    r.name === s.name &&
    r.subject === s.tailnetSubject &&
    a.login === s.tailnetLogin &&
    (s.tailnetNode === undefined || a.node?.stableId === s.tailnetNode);
  return same ? "ok" : { reason: "changed" };
}

export async function tailnetBindingAsync(
  a: TailnetAnswer,
  s: SessionRecord,
  links: { owner(subject: string): Awaitable<{ kind: AccountKind; name: string } | undefined> } | undefined,
): Promise<"ok" | "unavailable" | "none" | { reason: string }> {
  if ("unavailable" in a) return "unavailable";
  if ("none" in a) return a.node !== undefined && s.tailnetNode !== undefined && a.node.stableId === s.tailnetNode ? { reason: "unlinked" } : "none";
  const r = links ? await resolveAsync(a, links) : ({ ok: false, reason: "unlinked" } as const);
  if (!r.ok) return { reason: r.reason };
  const same =
    r.kind === s.kind &&
    r.name === s.name &&
    r.subject === s.tailnetSubject &&
    a.login === s.tailnetLogin &&
    (s.tailnetNode === undefined || a.node?.stableId === s.tailnetNode);
  return same ? "ok" : { reason: "changed" };
}

/** A change feed opened through the hub (`GET /api/nodes/<node>/api/events`): opening one is not counted as use of the session. */
const isFeedOpen = (m: string, p: string) => m === "GET" && /^\/api\/(?:nodes\/[^/]+|dot-nodes\/@\.{1,2})\/api\/events$/.test(p);

/** Auth off: only `GET /api/auth/me`, which says so. */
export function registerAuthOff(app: Hono): void {
  app.get("/api/auth/me", (c) => c.json({ auth: false }));
}

/** Auth on only: the hub calls registerAuthOff instead when it is off. */
export function registerAuth(app: Hono, deps: AuthDeps): void {
  const { cfg, accounts, sessions, challenges, limiter, system } = deps;

  const challengeLimit = new RateWindow(CHALLENGES_PER_MINUTE, 60_000, deps.now);
  const now = deps.now ?? Date.now;
  const hubIdOf = async () => (typeof deps.db.hubId === "function" ? await deps.db.hubId() : deps.db.hubId);
  const handoffNonces = deps.handoffNonces ?? new HandoffNonces(deps.db as unknown as import("./store.ts").AuthDb, now);
  const handoffKey = () => {
    const secret = cfg.tailscaleHandoffSecret || cfg.agentToken;
    return secret ? deriveHandoffKey(secret) : undefined;
  };
  const requestOriginOf = (c: Context): string | undefined => {
    const host = c.req.header("host")?.trim();
    if (!host) return undefined;
    try {
      const u = new URL(`https://${host}`);
      return u.origin;
    } catch {
      return undefined;
    }
  };

  const signedOut = (c: Context) => c.json({ error: "signed out" }, 401, { "x-filedeck-auth": "signed-out" });
  // (the header lets the page tell this 503 from any other: it keeps the session and asks again)
  const unavailable = (c: Context) => c.json({ error: "tailnet identity unavailable" }, 503, { "x-filedeck-auth": "tailnet-unavailable" });
  const tailnetMode = deps.tailnet?.mode ?? null;
  const sourcePart = (): Pick<AuditTailnet, "source"> => (tailnetMode ? { source: tailnetMode } : {});

  const binding = async (c: Context, s: SessionRecord) => tailnetBindingAsync((await tailnetOf(c)) ?? NO_IDENTITY, s, deps.links);

  /**
   * The identity of the session cookie; `unavailable` for a Tailscale session whose identity source cannot answer now (the session is
   * kept); or undefined. A Tailscale session whose binding no longer holds is ended here.
   */
  const sessionIdentity = async (c: Context): Promise<Identity | "unavailable" | undefined> => {
    const raw = getCookie(c, COOKIE);
    if (!raw) return undefined;
    // (last_used is written only once the request is admitted below)
    const s = await sessions.lookup(raw, { touch: false });
    if (!s) return undefined;
    if (s.method === "tailscale") {
      if (s.tailnetSource === "handoff") {
        // A session started via the tailnet handoff on a public host does not carry a live tailnet IP/header on every request.
        // Still verify that the linked subject remains bound to this account so revoking the link ends the session immediately.
        const part: AuditTailnet = { ...(s.tailnetSubject !== undefined ? { subject: s.tailnetSubject } : {}), source: "handoff" };
        if (s.tailnetSubject !== undefined) {
          const owner = await deps.links?.owner(s.tailnetSubject);
          if (!owner || owner.kind !== s.kind || owner.name !== s.name) {
            deps.db.optionalWrite(() => sessions.destroy(raw));
            setAuditTailnet(c, { ...part, reason: "unlinked" });
            markSessionEnded(c);
            return undefined;
          }
        }
        setAuditTailnet(c, part);
      } else {
        const b = await binding(c, s);
        const part: AuditTailnet = { ...(s.tailnetSubject !== undefined ? { subject: s.tailnetSubject } : {}), ...sourcePart() };
        if (b === "unavailable" || b === "none") {
          setAuditTailnet(c, part);
          return b === "unavailable" ? "unavailable" : undefined;
        }
        if (b !== "ok") {
          deps.db.optionalWrite(() => sessions.destroy(raw));
          setAuditTailnet(c, { ...part, reason: b.reason });
          markSessionEnded(c); // a read is not audited otherwise
          return undefined;
        }
        setAuditTailnet(c, part);
      }
    }
    const id0 = s.kind === "virt" ? await accounts.identity("virt", s.name) : undefined;
    if (s.kind === "virt" && !id0) return undefined;
    // Only what a person does counts as use. Opening a change feed is not (a browser reconnects one by itself), nor is a request the
    // web app marks as its own (`x-filedeck-background: 1`: a refresh after a feed event or a poll, the sign-in check after a drop).
    if (!isFeedOpen(c.req.method, c.req.path) && c.req.header("x-filedeck-background") !== "1") await sessions.touch(raw);
    c.set("authSession" as never, sessions.keyOf(raw) as never);
    c.set("authHow" as never, { method: s.method, tailnet: s.method === "tailscale" ? s.tailnetSubject : undefined } as never);
    if (id0) return id0;
    const id = await sysIdentity(cfg, accounts, s.name);
    // act as root: only while the switch is still on and the name is still in FILEDECK_ADMINS (checked on every request)
    if (id.kind === "sys" && s.asRootUntil !== undefined && s.asRootUntil > now() && cfg.admins.includes(s.name)) {
      return { ...id, asRootUntil: s.asRootUntil, asRootSession: sessionKey(raw) };
    }
    return id;
  };

  const admit = (c: Context, id: Identity, next: () => Promise<void>) => {
    // (`asRoot` goes into the audit line of every request made under the switch)
    c.set("user" as never, { kind: id.kind, name: id.name, ...(id.kind === "sys" && id.asRootUntil !== undefined ? { asRoot: true } : {}) } as never);
    return runAs(id, next);
  };

  // The gate. Runs after the API token check, which already set the identity for a token request.
  app.use("*", async (c, next) => {
    if (currentUser()) return next();
    const p = c.req.path;
    const m = c.req.method;
    if (AUTH_ROUTES.has(p)) {
      const id = await sessionIdentity(c);
      // (me says so, so the page does not take a Tailscale session that is only waiting for tailscaled as signed out)
      if (id === "unavailable" && p === "/api/auth/me") return unavailable(c);
      return id && id !== "unavailable" ? admit(c, id, next) : next();
    }
    // The health probe, the app shell (also for a deep link) and the build's public files. Only /api/ carries data.
    if ((m === "GET" || m === "HEAD") && p !== "/api" && !p.startsWith("/api/")) return next();
    const id = await sessionIdentity(c);
    if (id === "unavailable") return unavailable(c);
    return id ? admit(c, id, next) : signedOut(c);
  });

  /**
   * HTTPS: a TLS socket, or the last X-Forwarded-Proto behind a trusted proxy. The URL is never believed on a socket:
   * a plain-HTTP request line may carry an absolute `https://` target, which becomes the URL as it is. Only without a
   * socket (in-process requests) does the URL decide. A loopback peer on plain HTTP counts only without proxies:
   * with one, the peer is the proxy, and it may be on the same host while the client is not.
   */
  const secure = (c: Context): boolean => {
    const socket = (c.env as { incoming?: { socket?: { encrypted?: boolean } } } | undefined)?.incoming?.socket;
    if (socket ? socket.encrypted === true : new URL(c.req.url).protocol === "https:") return true;
    const hops = (c.get("trustedProxies" as never) as number | undefined) ?? cfg.trustedProxies;
    if (hops > 0) {
      const last = c.req.header("x-forwarded-proto")?.split(",").pop()?.trim().toLowerCase();
      return last === "https";
    }
    return isLoopback(peerOf(c));
  };

  /** Holds a failed answer until FAIL_FLOOR_MS after the request arrived (real time, not the injected clock). */
  const held = async (c: Context, res: Response): Promise<Response> => {
    const t0 = (c.get("authArrival" as never) as number | undefined) ?? performance.now();
    const wait = FAIL_FLOOR_MS - (performance.now() - t0);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return res;
  };
  const failed = (c: Context) => held(c, c.json({ error: "sign-in failed" }, 401));
  const tooMany = (c: Context, ms: number, floor = true) => {
    const res = c.json({ error: "too many attempts" }, 429, { "retry-after": String(Math.max(1, Math.ceil(ms / 1000))) });
    return floor ? held(c, res) : res;
  };
  const needsHttps = (c: Context) => held(c, c.json({ error: "sign-in needs HTTPS" }, 403));

  const body = async (c: Context) => (await c.req.json().catch(() => null)) as Record<string, unknown> | null;

  const signIn = async (c: Context, kind: "sys" | "virt", name: string, how: SignInHow, proof?: SignInProof) => {
    const old = getCookie(c, COOKIE);
    if (old) await sessions.destroy(old);
    const raw = sessions.issue && proof
      ? await sessions.issue(proof, clientOf(c).ip, how)
      : sessions.create!(kind, name, clientOf(c).ip, how);
    if (!raw) return failed(c);
    try {
      deps.onSignIn?.(kind, name);
    } catch {
      /* the sign-in stands */
    }
    const id = kind === "virt" ? await accounts.identity("virt", name) : await sysIdentity(cfg, accounts, name);
    const maxAge = Math.floor(cfg.sessionMaxMs / 1000);
    return c.json({ auth: true, kind, name, admin: id?.admin ?? false }, 200, { "set-cookie": `${COOKIE}=${raw}; Max-Age=${maxAge}; ${COOKIE_ATTRS}` });
  };

  app.get("/api/auth/me", (c) => {
    const id = currentUser();
    if (!id) return signedOut(c);
    // asRootLeftMs is the time left by the hub's own clock, so a browser whose clock is off still shows the right end
    const t = now();
    const asRoot = id.kind === "sys" && id.asRootUntil !== undefined && id.asRootUntil > t ? { asRootUntil: id.asRootUntil, asRootLeftMs: id.asRootUntil - t } : {};
    const how = c.get("authHow" as never) as { method?: string; tailnet?: string } | undefined;
    const method = how?.method ? { method: how.method, ...(how.tailnet !== undefined ? { tailnet: how.tailnet } : {}) } : {};
    return c.json({ auth: true, kind: id.kind, name: id.name, admin: id.admin, ...asRoot, ...method });
  });

  const checkAndReserve = async (name: string, ip: string, family?: NameFamily): Promise<{ ok: false; retryAfterMs: number } | { ok: true; succeed(): Awaitable<void> }> => {
    const lim = limiter.check(name, ip, family);
    if (lim instanceof Promise) {
      const checked = await lim;
      if (!checked.ok) return checked;
    } else if (!lim.ok) {
      return lim;
    }
    const attempt = limiter.reserve(name, ip, family);
    const resolved = attempt instanceof Promise ? await attempt : attempt;
    if (!("succeed" in resolved)) return resolved;
    return { ok: true, succeed: () => resolved.succeed() };
  };

  app.post("/api/auth/login", async (c) => {
    if (!secure(c)) return needsHttps(c);
    const b = await body(c);
    const name = str(b?.name);
    const pw = str(b?.password);
    const ip = clientOf(c).ip ?? "";
    // counted before any wait, so parallel guesses cannot all pass the check; given back on success
    const attempt = await checkAndReserve(name ?? "", ip);
    if (!attempt.ok) return tooMany(c, attempt.retryAfterMs);
    let kind: "sys" | "virt" | undefined;
    let proof: SignInProof | undefined;
    // root never signs in, and never reaches the system check
    if (name !== undefined && pw !== undefined && name !== "root") {
      const acc = await accounts.get(name);
      if (acc) {
        if (checkPassword(pw, acc.passwordHash)) {
          kind = "virt";
          if (acc.passwordHash !== null) proof = { kind: "virt", name, epoch: acc.epoch, method: "password", passwordHash: acc.passwordHash };
        }
      } else if (await system.password(name, pw, pamAddress(c))) {
        kind = "sys";
        proof = { kind: "sys", name, epoch: await accounts.epochOf("sys", name), method: "password" };
      }
    }
    if (!kind || name === undefined) return failed(c);
    await attempt.succeed();
    return signIn(c, kind, name, { method: "password" }, proof);
  });

  app.post("/api/auth/challenge", async (c) => {
    if (!secure(c)) return needsHttps(c);
    const addr = addressKey(clientOf(c).ip ?? "");
    const lim = limiter.takeChallenge ? await limiter.takeChallenge(addr) : challengeLimit.take(addr);
    if (!lim.ok) return tooMany(c, lim.retryAfterMs, false);
    const name = str((await body(c))?.name);
    // Always an answer of the same shape, so it does not show whether the name exists.
    const ch = name !== undefined && name.length <= MAX_NAME ? await challenges.issue(name, addr) : randomBytes(32);
    return c.json({ challenge: ch.toString("base64"), hubId: await hubIdOf() });
  });

  app.post("/api/auth/login-key", async (c) => {
    if (!secure(c)) return needsHttps(c);
    const b = await body(c);
    const name = str(b?.name);
    const pub = str(b?.publicKey);
    const ch = str(b?.challenge);
    const sig = str(b?.signature);
    const ip = clientOf(c).ip ?? "";
    const attempt = await checkAndReserve(name ?? "", ip);
    if (!attempt.ok) return tooMany(c, attempt.retryAfterMs);
    let kind: "sys" | "virt" | undefined;
    let proof: SignInProof | undefined;
    // The challenge is taken (used up) before any other check, so every attempt that names it ends it.
    const cb = ch === undefined ? undefined : Buffer.from(ch, "base64");
    const taken = name !== undefined && cb !== undefined && (await challenges.take(name, cb));
    if (taken && cb && pub !== undefined && sig !== undefined && name !== "root") {
      const msg = loginMessage(await hubIdOf(), name, cb);
      const sb = Buffer.from(sig, "base64");
      const acc = await accounts.get(name);
      if (acc) {
        const given = parsePublicKey(pub);
        const matchKey = given !== null ? (await accounts.keys(name)).find((k) => parsePublicKey(k)?.blob.equals(given.blob)) : undefined;
        if (matchKey && verifyLogin(given!, msg, sb)) {
          kind = "virt";
          proof = { kind: "virt", name, epoch: acc.epoch, method: "key", publicKey: matchKey };
        }
      } else {
        // the signature is checked here first, so a bad one costs no agent call; the agent checks it again with the key it finds listed
        const given = parsePublicKey(pub);
        if (given !== null && verifyLogin(given, msg, sb) && (await system.key(name, pub, msg, sb))) {
          kind = "sys";
          proof = { kind: "sys", name, epoch: await accounts.epochOf("sys", name), method: "key", publicKey: pub };
        }
      }
    }
    if (!kind || name === undefined) return failed(c);
    await attempt.succeed();
    return signIn(c, kind, name, { method: "key" }, proof);
  });

  /**
   * The tailnet identity of this request, for the sign-in page's button (spec "Routes"): `{login?, displayName?, tags?, node?: {name}}`,
   * `{}` with none (also with no source configured: then nothing is asked), or 503 when the source cannot answer. It never says whether
   * anything is linked.
   */
  app.get("/api/auth/tailnet", async (c) => {
    const a = (await tailnetOf(c)) ?? NO_IDENTITY;
    c.header("cache-control", "no-store");
    if ("unavailable" in a) return unavailable(c);
    if ("none" in a) {
      if (cfg.tailscaleHandoffUrl && handoffKey()) return c.json({ handoffUrl: cfg.tailscaleHandoffUrl });
      return c.json({});
    }
    return c.json({
      ...(a.login !== undefined ? { login: a.login } : {}),
      ...(a.displayName !== undefined ? { displayName: a.displayName } : {}),
      ...(a.tags.length > 0 ? { tags: a.tags } : {}),
      ...(a.node ? { node: { name: a.node.name } } : {}),
    });
  });

  /**
   * Public host entry point for Tailscale handoff (mo-j0uyku): validates the relative return path and redirects to
   * the configured tailnet-only origin with the callback URL on this host.
   */
  app.get("/api/auth/tailscale/start", (c) => {
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    if (!cfg.tailscaleHandoffUrl || !handoffKey()) return c.json({ error: "tailscale handoff is not configured" }, 404);
    if (!secure(c)) return needsHttps(c);
    const rawReturn = c.req.query("return");
    const returnPath = rawReturn === undefined || rawReturn === "" ? "/" : safeReturnPath(rawReturn);
    if (!returnPath) return c.json({ error: "invalid return path" }, 400);
    const origin = requestOriginOf(c);
    if (!origin) return c.json({ error: "missing host" }, 400);
    const target = new URL("/api/auth/tailscale/handoff", cfg.tailscaleHandoffUrl);
    target.searchParams.set("callback", `${origin}/api/auth/tailscale/callback`);
    target.searchParams.set("return", returnPath);
    return c.redirect(target.toString(), 302);
  });

  /**
   * Tailnet-only handoff endpoint (mo-j0uyku): authenticates the caller via Tailscale (socket or headers source),
   * validates the callback origin and relative return path, mints a short-lived signed single-use token, and redirects
   * back to the public host callback endpoint.
   */
  app.get("/api/auth/tailscale/handoff", async (c) => {
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    const key = handoffKey();
    if (!key) return c.json({ error: "tailscale handoff is not configured" }, 404);
    if (!secure(c)) return needsHttps(c);
    const a = (await tailnetOf(c)) ?? NO_IDENTITY;
    if ("unavailable" in a) {
      setAuditTailnet(c, sourcePart());
      return unavailable(c);
    }
    const id = "none" in a ? undefined : a;
    if (!id) {
      setAuditTailnet(c, { ...sourcePart(), reason: "unlinked" });
      return failed(c);
    }
    const rawCallback = c.req.query("callback");
    const callbackUrl = parseCallbackUrl(rawCallback);
    if (
      !callbackUrl ||
      !isAllowedCallbackOrigin(callbackUrl.origin, {
        publicOrigins: cfg.tailscalePublicOrigins ?? [],
        allowedHosts: cfg.allowedHosts,
        requestOrigin: requestOriginOf(c),
      })
    ) {
      return c.json({ error: "invalid callback origin" }, 400);
    }
    const rawReturn = c.req.query("return");
    const returnPath = rawReturn === undefined || rawReturn === "" ? "/" : safeReturnPath(rawReturn);
    if (!returnPath) return c.json({ error: "invalid return path" }, 400);

    const seen: AuditTailnet = {
      ...(id.login !== undefined ? { login: id.login } : {}),
      ...(id.tags.length > 0 ? { tags: id.tags } : {}),
      source: id.source,
      ...(id.node ? { node: id.node.name } : {}),
      ...(id.address !== undefined ? { address: id.address } : {}),
    };
    setAuditTailnet(c, seen);

    const limKey = id.login ?? id.tags.join(",");
    const ip = clientOf(c).ip ?? "";
    const attempt = await checkAndReserve(limKey, ip, "tailnet");
    if (!attempt.ok) return tooMany(c, attempt.retryAfterMs);
    const refuse = (reason: string, accounts?: string[]) => {
      setAuditTailnet(c, { ...seen, reason, ...(accounts ? { accounts } : {}) });
      return failed(c);
    };
    const r = deps.links ? await resolveAsync(id, deps.links) : ({ ok: false, reason: "unlinked" } as const);
    if (!r.ok) return refuse(r.reason, "accounts" in r ? r.accounts : undefined);
    if (r.kind === "sys") {
      if (r.name === "root") return refuse("refused");
      const v = system.vouch ? await system.vouch(r.name) : "no";
      if (v === "refused") return refuse("refused");
      if (v !== "yes") return refuse("not-vouched");
    } else if (!(await accounts.get(r.name))) return refuse("no-account");

    await attempt.succeed();
    setAuditTailnet(c, { ...seen, subject: r.subject });
    const { token } = signHandoffToken(key, {
      iat: now(),
      aud: callbackUrl.origin,
      next: returnPath,
      kind: r.kind,
      name: r.name,
      subject: r.subject,
      ...(id.login !== undefined ? { login: id.login } : {}),
      ...(id.node ? { node: id.node.stableId, device: id.node.name } : {}),
      source: id.source,
    });
    const dest = new URL(callbackUrl.toString());
    dest.searchParams.set("token", token);
    return c.redirect(dest.toString(), 302);
  });

  /**
   * Public host callback endpoint (mo-j0uyku): verifies signature, single-use nonce, expiry, audience and return path,
   * creates the normal `__Host-filedeck` session cookie, and redirects to the validated relative return path.
   */
  app.get("/api/auth/tailscale/callback", async (c) => {
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    const key = handoffKey();
    if (!key) return c.json({ error: "tailscale handoff is not configured" }, 404);
    if (!secure(c)) return needsHttps(c);
    const token = c.req.query("token");
    if (!token) return c.json({ error: "missing token" }, 400);
    const origin = requestOriginOf(c);
    if (!origin) return c.json({ error: "missing host" }, 400);
    const verified = verifyHandoffToken(key, token, { expectedAudience: origin, now: now() });
    if (!verified.ok) {
      setAuditTailnet(c, { source: "handoff", reason: verified.reason });
      return failed(c);
    }
    const p = verified.payload;
    if (p.kind === "virt" && !(await accounts.get(p.name))) {
      setAuditTailnet(c, { source: "handoff", subject: p.subject, reason: "no-account" });
      return failed(c);
    }
    if (!(await handoffNonces.consume(p.jti, p.exp))) {
      setAuditTailnet(c, { source: "handoff", subject: p.subject, reason: "replayed" });
      return failed(c);
    }
    const old = getCookie(c, COOKIE);
    if (old) await sessions.destroy(old);
    const how: SignInHow = {
      method: "tailscale",
      tailnetSubject: p.subject,
      ...(p.login !== undefined ? { tailnetLogin: p.login } : {}),
      ...(p.node !== undefined ? { tailnetNode: p.node, tailnetDevice: p.device } : {}),
      tailnetSource: "handoff",
    };
    const raw = sessions.issue
      ? await sessions.issue(
          { kind: p.kind, name: p.name, epoch: await accounts.epochOf(p.kind, p.name), method: "tailscale", subject: p.subject },
          clientOf(c).ip,
          how,
        )
      : sessions.create!(p.kind, p.name, clientOf(c).ip, how);
    if (!raw) {
      setAuditTailnet(c, { source: "handoff", subject: p.subject, reason: "no-account" });
      return failed(c);
    }
    try {
      deps.onSignIn?.(p.kind, p.name);
    } catch {
      /* the sign-in stands */
    }
    setAuditTailnet(c, {
      ...(p.login !== undefined ? { login: p.login } : {}),
      subject: p.subject,
      source: "handoff",
      ...(p.device !== undefined ? { node: p.device } : {}),
    });
    c.set("user" as never, { kind: p.kind, name: p.name } as never);
    const maxAge = Math.floor(cfg.sessionMaxMs / 1000);
    c.header("set-cookie", `${COOKIE}=${raw}; Max-Age=${maxAge}; ${COOKIE_ATTRS}`);
    return c.redirect(p.next, 302);
  });

  /**
   * Sign in with Tailscale (spec decisions 1, 3, 5 and 9): HTTPS, the request's identity (503 when the source cannot answer; not counted),
   * the sign-in limiter (the login, else the sorted tags, in the limiter's `tailnet` family), `resolve`, and for a system user the machines (root never,
   * not even asked). Every refusal is the same 401 `sign-in failed` after the floor; the audit line says why.
   */
  app.post("/api/auth/login-tailscale", async (c) => {
    if (!secure(c)) return needsHttps(c);
    const a = (await tailnetOf(c)) ?? NO_IDENTITY;
    if ("unavailable" in a) {
      setAuditTailnet(c, sourcePart());
      return unavailable(c);
    }
    const id = "none" in a ? undefined : a;
    const seen: AuditTailnet = id
      ? {
          ...(id.login !== undefined ? { login: id.login } : {}),
          ...(id.tags.length > 0 ? { tags: id.tags } : {}),
          source: id.source,
          ...(id.node ? { node: id.node.name } : {}),
          ...(id.address !== undefined ? { address: id.address } : {}),
        }
      : sourcePart();
    setAuditTailnet(c, seen);
    // (the login, else the sorted tags, in the limiter's tailnet family: a name typed at the password sign-in cannot reach these keys)
    const key = id ? (id.login ?? id.tags.join(",")) : "";
    const ip = clientOf(c).ip ?? "";
    const attempt = await checkAndReserve(key, ip, "tailnet");
    if (!attempt.ok) return tooMany(c, attempt.retryAfterMs);
    const refuse = (reason: string, accounts?: string[]) => {
      setAuditTailnet(c, { ...seen, reason, ...(accounts ? { accounts } : {}) });
      return failed(c);
    };
    if (!id) return refuse("unlinked");
    const r = deps.links ? await resolveAsync(id, deps.links) : ({ ok: false, reason: "unlinked" } as const);
    if (!r.ok) return refuse(r.reason, "accounts" in r ? r.accounts : undefined);
    let epoch: number | undefined;
    if (r.kind === "sys") {
      // root never signs in, and is never even asked for
      if (r.name === "root") return refuse("refused");
      const v = system.vouch ? await system.vouch(r.name) : "no";
      if (v === "refused") return refuse("refused");
      if (v !== "yes") return refuse("not-vouched");
      epoch = await accounts.epochOf("sys", r.name);
    } else {
      const acc = await accounts.get(r.name);
      if (!acc) return refuse("no-account");
      epoch = acc.epoch;
    }
    await attempt.succeed();
    setAuditTailnet(c, { ...seen, subject: r.subject });
    // the sign-in line names the account the link gave (the request has no account body, and a tag names a device, not a person)
    c.set("user" as never, { kind: r.kind, name: r.name } as never);
    return signIn(
      c,
      r.kind,
      r.name,
      {
        method: "tailscale",
        tailnetSubject: r.subject,
        ...(id.login !== undefined ? { tailnetLogin: id.login } : {}),
        ...(id.node ? { tailnetNode: id.node.stableId, tailnetDevice: id.node.name } : {}),
        tailnetSource: id.source,
      },
      { kind: r.kind, name: r.name, epoch, method: "tailscale", subject: r.subject },
    );
  });

  /**
   * Act as root (system administrators only, never a virtual account): a fresh proof for the session's own name, `{password}` or
   * `{publicKey, challenge, signature}` (a challenge from /api/auth/challenge for that name; the hub builds the message itself). The
   * body never names an account. Under the sign-in limiter (by name and address) and the 500 ms floor; a failure is 401 `sign-in failed`.
   * Success: the switch lasts `AS_ROOT_MS`, answered as `{asRootUntil, asRootLeftMs}` (the time left by the hub's clock), read after
   * the old switch, if one was on, has been ended; `{ok: true}`, as Stop answers, when the switch was turned off meanwhile. The audit line keeps no part of the proof (audit.ts).
   */
  const notAdmin = (c: Context) => c.json({ error: "only system administrators can act as root" }, 403);
  /** The last switch end given out per account (`asRootUntil`), so that the next is always above it. Only administrators get one. */
  const lastUntil = new Map<string, number>();
  app.post("/api/auth/as-root", async (c) => {
    const id = currentUser();
    const raw = getCookie(c, COOKIE);
    if (!id || !raw) return signedOut(c);
    if (id.kind !== "sys" || !cfg.admins.includes(id.name)) return notAdmin(c);
    if (!secure(c)) return needsHttps(c);
    const name = id.name;
    const ip = clientOf(c).ip ?? "";
    const attempt = await checkAndReserve(name, ip);
    if (!attempt.ok) return tooMany(c, attempt.retryAfterMs);
    const b = await body(c);
    const pw = str(b?.password);
    let ok = false;
    if (pw !== undefined) {
      ok = await system.password(name, pw, pamAddress(c));
    } else {
      const pub = str(b?.publicKey);
      const ch = str(b?.challenge);
      const sig = str(b?.signature);
      // the challenge is taken (used up) before any other check, as at sign-in
      const cb = ch === undefined ? undefined : Buffer.from(ch, "base64");
      const taken = cb !== undefined && (await challenges.take(name, cb));
      if (taken && cb && pub !== undefined && sig !== undefined) {
        // (the same message as a key sign-in, on purpose: the challenge is used up once taken and is bound to this name, so a
        // signature made for one use cannot serve for the other)
        const msg = loginMessage(await hubIdOf(), name, cb);
        const sb = Buffer.from(sig, "base64");
        const given = parsePublicKey(pub);
        ok = given !== null && verifyLogin(given, msg, sb) && (await system.key(name, pub, msg, sb));
      }
    }
    if (!ok) return failed(c);
    await attempt.succeed();
    // each switch of an account has an end of its own (it names the switch, also on the agents' jobs): never one already given out
    let until = now() + AS_ROOT_MS;
    // (seeded from the sessions: after a restart the map is empty, and the clock may have stepped back)
    const stored = sessions.lastAsRootUntil ? await sessions.lastAsRootUntil(name) : undefined;
    const known = lastUntil.get(name);
    const last = known === undefined ? stored : stored === undefined ? known : Math.max(known, stored);
    if (last !== undefined && until <= last) until = last + 1;
    lastUntil.set(name, until);
    // on again while it is on: the old switch ends here exactly as Stop would end it, with its jobs on the agents
    const was = await asRootOf(raw);
    await sessions.setAsRoot(raw, until);
    if (was !== undefined && was.until !== until) await rootEnded(was);
    // (read again: that wait can take seconds, and the switch may have been stopped or replaced meanwhile; off, it answers as Stop does)
    const cur = await asRootOf(raw);
    if (cur === undefined) return c.json({ ok: true });
    return c.json({ asRootUntil: cur.until, asRootLeftMs: cur.until - now() });
  });

  /** The system account whose act-as-root switch the session of `raw` holds now, and that switch's end; or undefined. */
  const asRootOf = async (raw: string): Promise<{ name: string; until: number } | undefined> => {
    const s = await sessions.lookup(raw);
    return s?.kind === "sys" && s.asRootUntil !== undefined && s.asRootUntil > now() ? { name: s.name, until: s.asRootUntil } : undefined;
  };
  /** The switch was turned off early: its root jobs on the agents are cancelled (a failure is only logged by the hub). */
  const rootEnded = async (was: { name: string; until: number } | undefined) => {
    if (was !== undefined && deps.onAsRootEnd) await deps.onAsRootEnd(was.name, was.until).catch(() => undefined);
  };

  app.delete("/api/auth/as-root", async (c) => {
    const raw = getCookie(c, COOKIE);
    if (!currentUser() || !raw) return signedOut(c);
    const was = await asRootOf(raw);
    await sessions.setAsRoot(raw, null);
    await rootEnded(was);
    return c.json({ ok: true });
  });

  app.post("/api/auth/logout", async (c) => {
    const raw = getCookie(c, COOKIE);
    let was: { name: string; until: number } | undefined;
    if (raw) {
      was = await asRootOf(raw);
      await sessions.destroy(raw);
    }
    await rootEnded(was);
    return c.json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Max-Age=0; ${COOKIE_ATTRS}` });
  });
}
