import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { AuthDb, Accounts } from "../src/auth/store.ts";
import { Sessions } from "../src/auth/sessions.ts";
import { Challenges } from "../src/auth/sshkey.ts";
import { LoginLimiter } from "../src/auth/limiter.ts";
import { TailnetLinks } from "../src/auth/tailnet-links.ts";
import { ProxyList, readTailnet, stripTailnetHeaders, TailnetSource } from "../src/auth/tailnet.ts";
import { COOKIE, registerAuth } from "../src/auth/routes.ts";
import {
  deriveHandoffKey,
  HandoffNonces,
  isAllowedCallbackOrigin,
  normalizeOriginUrl,
  parseCallbackUrl,
  parsePublicOrigins,
  safeReturnPath,
  signHandoffToken,
  verifyHandoffToken,
} from "../src/auth/tailnet-handoff.ts";
import type { Config } from "../src/config.ts";
import { tailscaleStartup } from "../src/config.ts";

const HANDOFF_ORIGIN = "https://tailnet.internal.example";
const PUBLIC_ORIGIN = "https://files.example.com";
const PROXY_IP = "10.0.0.10";

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    mode: "hub",
    port: 8080,
    host: "0.0.0.0",
    auth: true,
    admins: ["alice"],
    authNodes: [],
    agentToken: "test-agent-token-0123456789abcdef",
    sessionIdleMs: 3_600_000,
    sessionMaxMs: 86_400_000,
    trustedProxies: 1,
    allowedHosts: ["files.example.com", "tailnet.internal.example"],
    tailscaleSocket: undefined,
    tailscaleHeaders: true,
    tailscaleProxies: [PROXY_IP],
    tailscaleHandoffUrl: HANDOFF_ORIGIN,
    tailscalePublicOrigins: [PUBLIC_ORIGIN],
    tailscaleHandoffSecret: "handoff-secret-for-unit-tests-0123456789",
    ...overrides,
  } as Config;
}

function makeApp(opts: { cfg?: Config; now?: () => number; headers?: boolean } = {}) {
  const cfg = opts.cfg ?? makeConfig();
  const now = opts.now ?? (() => clock);
  let clock = 1_700_000_000_000;
  const db = new AuthDb(":memory:");
  const accounts = new Accounts(db);
  accounts.create({ name: "alice", passwordHash: "hash-alice", admin: false, nodes: {} });
  const sessions = new Sessions(db, accounts, { idleMs: cfg.sessionIdleMs, maxMs: cfg.sessionMaxMs, now });
  const challenges = new Challenges(now);
  const limiter = new LoginLimiter(now);
  const links = new TailnetLinks(db, now);
  links.setForAccount("virt", "alice", [{ subject: "alice@github", kind: "login" }]);
  const tailnet = new TailnetSource({
    headers: opts.headers ?? cfg.tailscaleHeaders,
    proxies: new ProxyList(cfg.tailscaleProxies),
    now,
  });

  const app = new Hono();
  app.use("*", readTailnet(tailnet));
  app.use("*", stripTailnetHeaders());
  registerAuth(app, {
    cfg,
    db,
    accounts,
    sessions,
    challenges,
    limiter,
    system: {
      password: async () => false,
      key: async () => false,
      vouch: async () => "yes",
    },
    tailnet,
    links,
    now,
  });

  const req = (path: string, init?: { host?: string; headers?: Record<string, string>; peer?: string; https?: boolean }) => {
    const host = init?.host ?? new URL(PUBLIC_ORIGIN).host;
    const h = new Headers(init?.headers);
    h.set("host", host);
    h.set("x-forwarded-proto", init?.https === false ? "http" : "https");
    const env = init?.peer ? { incoming: { socket: { remoteAddress: init.peer, encrypted: init?.https !== false } } } : { incoming: { socket: { encrypted: init?.https !== false } } };
    return app.request(new Request(`https://${host}${path}`, { headers: h }), undefined, env);
  };

  return { app, cfg, db, accounts, sessions, links, req, setClock: (t: number) => (clock = t), getClock: () => clock };
}

test("normalizeOriginUrl and parsePublicOrigins validate canonical https origins", () => {
  assert.equal(normalizeOriginUrl("https://tailnet.example.com/", "TEST"), "https://tailnet.example.com");
  assert.equal(normalizeOriginUrl("  ", "TEST"), undefined);
  assert.throws(() => normalizeOriginUrl("http://tailnet.example.com", "TEST"), /https/);
  assert.throws(() => normalizeOriginUrl("https://user:pass@tailnet.example.com", "TEST"), /credentials/);
  assert.throws(() => normalizeOriginUrl("https://tailnet.example.com/path", "TEST"), /origin/);
  assert.throws(() => normalizeOriginUrl("https://tailnet.example.com?a=1", "TEST"), /origin/);
  assert.throws(() => normalizeOriginUrl("https://tailnet.example.com#h", "TEST"), /origin/);
  assert.deepEqual(parsePublicOrigins("https://a.example.com, https://a.example.com/, https://b.example.com"), ["https://a.example.com", "https://b.example.com"]);
});

test("safeReturnPath prevents open redirects and preserves deep links", () => {
  assert.equal(safeReturnPath("/nodes/hq0/var/log?sort=size#top"), "/nodes/hq0/var/log?sort=size#top");
  assert.equal(safeReturnPath("/"), "/");
  assert.equal(safeReturnPath(""), null);
  assert.equal(safeReturnPath("https://evil.example/"), null);
  assert.equal(safeReturnPath("//evil.example/"), null);
  assert.equal(safeReturnPath("/\\evil.example"), null);
  assert.equal(safeReturnPath("/ok\r\nLocation: https://evil.example"), null);
  assert.equal(safeReturnPath("relative/path"), null);
});

test("parseCallbackUrl and isAllowedCallbackOrigin enforce strict callback target checks", () => {
  assert.equal(parseCallbackUrl(`${PUBLIC_ORIGIN}/api/auth/tailscale/callback`)?.origin, PUBLIC_ORIGIN);
  assert.equal(parseCallbackUrl("http://files.example.com/api/auth/tailscale/callback"), null);
  assert.equal(parseCallbackUrl(`${PUBLIC_ORIGIN}/other`), null);
  assert.equal(parseCallbackUrl(`${PUBLIC_ORIGIN}/api/auth/tailscale/callback?x=1`), null);
  assert.equal(parseCallbackUrl("https://u:p@files.example.com/api/auth/tailscale/callback"), null);

  assert.equal(isAllowedCallbackOrigin(PUBLIC_ORIGIN, { publicOrigins: [PUBLIC_ORIGIN], allowedHosts: [] }), true);
  assert.equal(isAllowedCallbackOrigin("https://evil.example.com", { publicOrigins: [PUBLIC_ORIGIN], allowedHosts: [] }), false);
  assert.equal(isAllowedCallbackOrigin("https://files.example.com", { publicOrigins: [], allowedHosts: ["files.example.com"] }), true);
  assert.equal(isAllowedCallbackOrigin("https://other.example.com", { publicOrigins: [], allowedHosts: [], requestOrigin: "https://other.example.com" }), true);
  assert.equal(isAllowedCallbackOrigin("https://evil.example.com", { publicOrigins: [], allowedHosts: [], requestOrigin: "https://other.example.com" }), false);
});

test("signHandoffToken and verifyHandoffToken handle valid, tampered, expired and wrong-audience tokens", () => {
  const key = deriveHandoffKey("secret-1");
  const otherKey = deriveHandoffKey("secret-2");
  const now = 1_700_000_000_000;
  const { token } = signHandoffToken(key, {
    iat: now,
    ttlMs: 30_000,
    aud: PUBLIC_ORIGIN,
    next: "/nodes/hq0/home?tab=files#row-2",
    kind: "virt",
    name: "alice",
    subject: "alice@github",
    login: "alice@github",
    source: "headers",
  });

  const ok = verifyHandoffToken(key, token, { expectedAudience: PUBLIC_ORIGIN, now: now + 1_000 });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.payload.next, "/nodes/hq0/home?tab=files#row-2");
    assert.equal(ok.payload.name, "alice");
    assert.equal(ok.payload.subject, "alice@github");
  }

  assert.deepEqual(verifyHandoffToken(otherKey, token, { expectedAudience: PUBLIC_ORIGIN, now }), { ok: false, reason: "signature" });
  const tampered = `${token.slice(0, -2)}AA`;
  assert.deepEqual(verifyHandoffToken(key, tampered, { expectedAudience: PUBLIC_ORIGIN, now }), { ok: false, reason: "signature" });
  assert.deepEqual(verifyHandoffToken(key, token, { expectedAudience: PUBLIC_ORIGIN, now: now + 30_000 }), { ok: false, reason: "expired" });
  assert.deepEqual(verifyHandoffToken(key, token, { expectedAudience: "https://other.example.com", now }), { ok: false, reason: "audience" });
  assert.deepEqual(verifyHandoffToken(key, "not-a-token", { expectedAudience: PUBLIC_ORIGIN, now }), { ok: false, reason: "malformed" });
});

test("HandoffNonces rejects replay and cleans up expired entries", () => {
  let t = 1_000_000;
  const db = new AuthDb(":memory:");
  const nonces = new HandoffNonces(db, () => t);
  assert.equal(nonces.consume("nonce-0123456789abcdef", t + 10_000), true);
  assert.equal(nonces.consume("nonce-0123456789abcdef", t + 10_000), false);
  t += 10_001;
  assert.equal(nonces.consume("nonce-0123456789abcdef", t + 10_000), true);
});

test("GET /api/auth/tailnet advertises handoffUrl when no tailnet identity is present", async () => {
  const r = makeApp();
  const res = await r.req("/api/auth/tailnet");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { handoffUrl: HANDOFF_ORIGIN });

  const off = makeApp({ cfg: makeConfig({ tailscaleHandoffUrl: undefined }) });
  const offRes = await off.req("/api/auth/tailnet");
  assert.equal(offRes.status, 200);
  assert.deepEqual(await offRes.json(), {});
});

test("GET /api/auth/tailscale/start redirects to tailnet handoff preserving deep link and rejects open redirects", async () => {
  const r = makeApp();
  const deep = "/nodes/hq0/var/log?filter=err#line-5";
  const res = await r.req(`/api/auth/tailscale/start?return=${encodeURIComponent(deep)}`);
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("location")!);
  assert.equal(loc.origin, HANDOFF_ORIGIN);
  assert.equal(loc.pathname, "/api/auth/tailscale/handoff");
  assert.equal(loc.searchParams.get("callback"), `${PUBLIC_ORIGIN}/api/auth/tailscale/callback`);
  assert.equal(loc.searchParams.get("return"), deep);

  const bad = await r.req(`/api/auth/tailscale/start?return=${encodeURIComponent("https://evil.example/")}`);
  assert.equal(bad.status, 400);
  const protoRel = await r.req(`/api/auth/tailscale/start?return=${encodeURIComponent("//evil.example/")}`);
  assert.equal(protoRel.status, 400);
});

test("end-to-end handoff creates __Host-filedeck cookie, preserves deep link, rejects replay, and ends on unlink", async () => {
  const r = makeApp();
  const key = deriveHandoffKey(r.cfg.tailscaleHandoffSecret!);
  const deep = "/nodes/hq0/data?view=grid#item-9";

  // Mint token directly with valid payload mimicking tailnet-only endpoint
  // (app.request in Hono does not supply TCP peer conninfo, so we test the signed handoff route refusal separately).
  const { token } = signHandoffToken(key, {
    iat: r.getClock(),
    ttlMs: 60_000,
    aud: PUBLIC_ORIGIN,
    next: deep,
    kind: "virt",
    name: "alice",
    subject: "alice@github",
    login: "alice@github",
    source: "headers",
  });

  // Callback sets cookie and redirects to deep link
  const cb = await r.req(`/api/auth/tailscale/callback?token=${encodeURIComponent(token)}`);
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get("location"), deep);
  const setCookie = cb.headers.get("set-cookie") ?? "";
  assert.ok(setCookie.startsWith(`${COOKIE}=`), `expected ${COOKIE} cookie, got: ${setCookie}`);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const cookieVal = setCookie.split(";")[0]!;

  // Session works on /api/auth/me without live tailnet headers on the public host
  const me = await r.req("/api/auth/me", { headers: { cookie: cookieVal } });
  assert.equal(me.status, 200);
  assert.deepEqual(await me.json(), { auth: true, kind: "virt", name: "alice", admin: false, method: "tailscale", tailnet: "alice@github" });

  // Replay of the exact same token fails with 401
  const replay = await r.req(`/api/auth/tailscale/callback?token=${encodeURIComponent(token)}`);
  assert.equal(replay.status, 401);

  // Removing the tailnet link immediately invalidates the handoff session
  r.links.setForAccount("virt", "alice", []);
  const afterUnlink = await r.req("/api/auth/me", { headers: { cookie: cookieVal } });
  assert.equal(afterUnlink.status, 401);
});

test("handoff endpoint rejects unauthenticated callers", async () => {
  const r = makeApp();
  const res = await r.req(`/api/auth/tailscale/handoff?callback=${encodeURIComponent(`${PUBLIC_ORIGIN}/api/auth/tailscale/callback`)}&return=/`);
  assert.equal(res.status, 401);
});

test("callback rejects expired and tampered tokens", async () => {
  const r = makeApp();
  const key = deriveHandoffKey(r.cfg.tailscaleHandoffSecret!);
  const { token } = signHandoffToken(key, {
    iat: r.getClock(),
    ttlMs: 10_000,
    aud: PUBLIC_ORIGIN,
    next: "/",
    kind: "virt",
    name: "alice",
    subject: "alice@github",
    login: "alice@github",
    source: "headers",
  });

  const dot = token.indexOf(".");
  const tampered = `${token.slice(0, dot + 1)}${token[dot + 1] === "A" ? "B" : "A"}${token.slice(dot + 2)}`;
  assert.equal((await r.req(`/api/auth/tailscale/callback?token=${encodeURIComponent(tampered)}`)).status, 401);

  r.setClock(r.getClock() + 10_001);
  assert.equal((await r.req(`/api/auth/tailscale/callback?token=${encodeURIComponent(token)}`)).status, 401);
});

test("tailscaleStartup logs public handoff when enabled", () => {
  const out = tailscaleStartup(makeConfig({ tailscaleSocket: undefined, tailscaleHeaders: false, tailscaleProxies: [] }));
  assert.ok(out.lines.some((l) => l.includes(`public handoff enabled via ${HANDOFF_ORIGIN}`)));
  assert.equal(out.stop, undefined);
});
