import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { ShareTokens } from "../src/api-token.ts";
import { sqliteShareTokens } from "../src/hub-store/sharing.ts";
import { createAgent as makeAgent } from "../src/agent.ts";
// a file-backed size store starts a writer thread: close every agent so the test process can exit
const agents: { close(): Promise<void> }[] = [];
const createAgent = (cfg: Parameters<typeof makeAgent>[0]) => {
  const a = makeAgent(cfg);
  agents.push(a as unknown as { close(): Promise<void> });
  return a;
};
import { createHub } from "./hub-fixture.ts";
import { loadConfig } from "../src/config.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-apitoken-")));
fs.mkdirSync(path.join(tmp, "d"));
fs.writeFileSync(path.join(tmp, "d/f"), "hello");
const servers: ReturnType<typeof serve>[] = [];
const open = (app: { fetch: never }) =>
  new Promise<ReturnType<typeof serve>>((res) => {
    const s: ReturnType<typeof serve> = serve({ fetch: app.fetch, port: 0 }, () => res(s));
    servers.push(s);
  });
after(async () => {
  for (const a of agents) await a.close().catch(() => {});
  for (const s of servers) s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const TOKEN = "du-token-" + "y".repeat(30);
async function hub(env: Record<string, string>) {
  const agent = await open(createAgent(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t", FILEDECK_AGENT_TOKEN: "agent-secret", ...(env.FILEDECK_DU_WAIT_MS ? { FILEDECK_DU_WAIT_MS: env.FILEDECK_DU_WAIT_MS } : {}) } as never)) as never);
  const h = createHub(loadConfig({ FILEDECK_MODE: "hub", FILEDECK_STATIC: tmp, FILEDECK_AGENT_TOKEN: "agent-secret", NODES: `n=http://127.0.0.1:${(agent.address() as AddressInfo).port}`, ...env } as never));
  return (p: string, init?: RequestInit & { token?: string }) =>
    h.request(p, { ...init, headers: { ...(init?.token !== undefined ? { "x-filedeck-token": init.token } : {}), ...(init?.headers instanceof Headers ? Object.fromEntries(init.headers) : (init?.headers as object)) } });
}

test("token may read du, its job and hub information", async () => {
  const req = await hub({ FILEDECK_API_TOKEN: TOKEN });
  const info = await req("/api/info", { token: TOKEN });
  assert.equal(info.status, 200);
  assert.equal(((await info.json()) as { dotNodeRoutes?: boolean }).dotNodeRoutes, true);
  const du = await req("/api/nodes/n/api/du?path=/d&depth=1", { token: TOKEN });
  assert.equal(du.status, 200);
  const body = (await du.json()) as { entries: { bytes: number }[] };
  assert.equal(body.entries[0]!.bytes >= 5, true);
  // a size job (not du) is hidden, a du job is visible
  const size = await req("/api/nodes/n/api/jobs/size", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "/d" }) });
  const sj = (await size.json()) as { id: string };
  assert.equal((await req(`/api/nodes/n/api/jobs/${sj.id}`, { token: TOKEN })).status, 404);
  assert.equal((await req(`/api/nodes/n/api/jobs/${sj.id}`)).status, 200, "same job stays visible to the session");
  for (const [m, p] of [["GET", "/api/nodes/n/api/fs/list?path=/"], ["GET", "/api/nodes/n/api/jobs"], ["POST", "/api/nodes/n/api/jobs/size"], ["DELETE", `/api/nodes/n/api/jobs/${sj.id}`], ["POST", "/api/transfer"], ["GET", "/api/nodes"], ["GET", "/"]] as const) {
    assert.equal((await req(p, { method: m, token: TOKEN })).status, 403, `${m} ${p}`);
  }
});

test("a du job is readable through the token", async () => {
  const req = await hub({ FILEDECK_API_TOKEN: TOKEN, FILEDECK_DU_WAIT_MS: "0" });
  const r = await req("/api/nodes/n/api/du?path=/d&depth=0&fresh=1", { token: TOKEN });
  assert.equal(r.status, 202);
  const { jobId } = (await r.json()) as { jobId: string };
  const jr = await req(`/api/nodes/n/api/jobs/${jobId}`, { token: TOKEN });
  assert.equal(jr.status, 200);
  assert.equal(((await jr.json()) as { kind: string }).kind, "du");
});

test("bad tokens are refused; no token header behaves as before", async () => {
  const req = await hub({ FILEDECK_API_TOKEN: TOKEN, FILEDECK_TRUSTED_PROXIES: "1" });
  for (const [i, t] of ["wrong", TOKEN + "x", TOKEN.slice(1), "", " ", "\t", TOKEN.slice(0, 5) + " " + TOKEN.slice(5), TOKEN.slice(0, 5) + "\t" + TOKEN.slice(5)].entries()) {
    const headers = { "x-forwarded-for": `192.0.2.${i + 1}` };
    assert.equal((await req("/api/nodes/n/api/du?path=/d", { token: t, headers })).status, 401, t);
    assert.equal((await req("/api/nodes", { token: t, headers })).status, 401);
  }
  assert.equal((await req("/api/nodes/n/api/du?path=/d")).status, 200, "session auth is outside the hub");
  assert.equal((await req("/api/nodes")).status, 200);
});

test("repeated or comma-joined token headers are refused, also on write routes", async () => {
  const req = await hub({ FILEDECK_API_TOKEN: TOKEN });
  const rep = new Headers();
  rep.append("x-filedeck-token", TOKEN);
  rep.append("x-filedeck-token", TOKEN);
  assert.equal(rep.get("x-filedeck-token"), `${TOKEN}, ${TOKEN}`);
  assert.equal((await req("/api/nodes/n/api/du?path=/d", { headers: rep })).status, 401);
  assert.equal((await req("/api/transfer", { method: "POST", headers: { "x-filedeck-token": `${TOKEN}, ${TOKEN}` } })).status, 401);
  assert.equal((await req("/api/nodes/n/api/jobs/size", { method: "POST", token: "" })).status, 401);
});

test("Authorization is left alone: an OIDC Bearer without the token header passes through", async () => {
  const req = await hub({ FILEDECK_API_TOKEN: TOKEN });
  const h = { authorization: "Bearer some-oidc-jwt" };
  assert.equal((await req("/api/nodes", { headers: h })).status, 200);
  assert.equal((await req("/api/nodes/n/api/du?path=/d", { headers: h })).status, 200);
  assert.equal((await req("/api/nodes", { headers: { authorization: "Bearer" } })).status, 200);
  // a Bearer equal to the token is just an Authorization header now
  assert.equal((await req("/api/nodes", { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
});

test("the token header never reaches the agent", async () => {
  const seen: Record<string, string | string[] | undefined>[] = [];
  const echo = await open({ fetch: ((r: Request) => (seen.push(Object.fromEntries(r.headers)), Response.json({ path: "/d", entries: [], cached: false, truncated: false, watched: false }))) as never });
  const h = createHub(loadConfig({ FILEDECK_MODE: "hub", FILEDECK_STATIC: tmp, FILEDECK_API_TOKEN: TOKEN, NODES: `e=http://127.0.0.1:${(echo.address() as AddressInfo).port}` } as never));
  const r = await h.request("/api/nodes/e/api/du?path=/d", { headers: { "x-filedeck-token": TOKEN, authorization: "Bearer oidc" } });
  assert.equal(r.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!["x-filedeck-token"], undefined);
  assert.equal(seen[0]!["authorization"], "Bearer oidc");
});

test("feature is off without FILEDECK_API_TOKEN; the token file works", async () => {
  const off = await hub({});
  assert.equal((await off("/api/nodes", { token: "anything" })).status, 401, "header present with the feature off");
  assert.equal((await off("/api/nodes", { token: "" })).status, 401);
  assert.equal((await off("/api/nodes")).status, 200);
  const f = path.join(tmp, "tokfile");
  fs.writeFileSync(f, TOKEN + "\n");
  const on = await hub({ FILEDECK_API_TOKEN_FILE: f });
  assert.equal((await on("/api/nodes/n/api/du?path=/d", { token: TOKEN })).status, 200);
  assert.equal((await on("/api/nodes", { token: TOKEN })).status, 403);
  assert.equal(loadConfig({ FILEDECK_API_TOKEN: "x" } as never).apiToken, undefined, "agents ignore it");
});

test("the holders scope lets a token ask who holds a path, and only that", async () => {
  const dflt = await hub({ FILEDECK_API_TOKEN: TOKEN });
  assert.equal((await dflt("/api/nodes/n/api/v1/holders?path=/d", { token: TOKEN })).status, 403, "the default scope is du only");
  const req = await hub({ FILEDECK_API_TOKEN: TOKEN, FILEDECK_API_TOKEN_SCOPES: "holders" });
  const r = await req("/api/nodes/n/api/v1/holders?path=/d", { token: TOKEN });
  assert.equal(r.status, 200);
  const body = (await r.json()) as { proven: boolean; feature: { state: string }; holders: unknown[] };
  assert.equal(body.proven, false, "this agent runs no helper: not known, never 'no holder'");
  assert.equal(body.feature.state, "disabled");
  assert.deepEqual(body.holders, []);
  assert.equal((await req("/api/nodes/n/api/du?path=/d", { token: TOKEN })).status, 403, "a holders token does not read sizes");
  assert.equal((await req("/api/nodes/n/api/v1/holders?path=/d", { method: "POST", token: TOKEN })).status, 403);
  assert.equal((await req("/api/nodes/n/api/fs/list?path=/", { token: TOKEN })).status, 403);
  assert.equal((await req("/api/nodes/n/api/v1/holders", { token: TOKEN })).status, 400, "a path is required");
});

test("sharing tokens use the signed-in account and expire or can be revoked", async (t) => {
  const tokens = "/api/connections/share-tokens";
  let now = Date.UTC(2026, 0, 1);
  const audit: string[] = [];
  const h = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-secret",
    FILEDECK_STATIC: tmp, FILEDECK_AUTH_FILE: path.join(tmp, "share.sqlite"),
  }), undefined, (line) => audit.push(line), { now: () => now });
  t.after(() => h.close());
  for (const name of ["owner", "guest"]) h.auth!.accounts.create({ name, admin: false, nodes: {} });
  const owner = "__Host-filedeck=" + h.auth!.sessions.create("virt", "owner");
  const guest = "__Host-filedeck=" + h.auth!.sessions.create("virt", "guest");
  const post = (cookie: string, body: object) => h.request(tokens, {
    method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal((await post("", { label: "Share hub" })).status, 401);
  assert.equal((await post(owner, { label: "Share hub", hours: 0 })).status, 400);
  assert.equal((await post(owner, { label: "Share bad device", node: "missing" })).status, 403);
  const minted = await post(owner, { label: "Share hub" });
  assert.equal(minted.status, 201);
  assert.equal(minted.headers.get("cache-control"), "no-store");
  const { id, token, expiresAt } = await minted.json() as { id: string; token: string; expiresAt: number };
  assert.equal(expiresAt, now + 24 * 3600_000);
  assert.match(token, new RegExp(`^fds_${id}\\.[A-Za-z0-9_-]{43}$`));
  const wrongSecret = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
  assert.equal((await h.request("/api/info", { headers: { "x-filedeck-token": wrongSecret } })).status, 401);

  const list = await (await h.request(tokens, { headers: { cookie: owner } })).json();
  assert.deepEqual(list, { tokens: [{ id, label: "Share hub", node: null, expiresAt }] });
  assert.deepEqual(await (await h.request(tokens, { headers: { cookie: guest } })).json(), { tokens: [] });
  assert.equal((await h.request(tokens + "/" + id, { method: "DELETE", headers: { cookie: guest } })).status, 404);

  const headers = { "x-filedeck-token": token };
  assert.equal((await h.request("/api/nodes", { headers })).status, 200);
  assert.equal((await h.request(tokens, { headers })).status, 403);
  assert.equal((await h.request("/api/admin/overview", { headers })).status, 403);
  assert.equal((await h.request("/api/nodes/a/api/fs/write", { method: "PUT", headers })).status, 403);

  const login = await h.request("/api/connections/share-session", { method: "POST", headers });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get("set-cookie")!;
  assert.match(setCookie, /HttpOnly; Secure; SameSite=Strict/);
  assert.equal(setCookie.includes(token), false);
  const cookie = setCookie.split(";", 1)[0]!;
  assert.deepEqual(await (await h.request("/api/auth/me", { headers: { cookie } })).json(),
    { auth: true, kind: "virt", name: "owner", admin: false, shared: true });
  assert.equal((await h.request("/api/connections/share-session", { method: "DELETE", headers: { cookie } })).status, 200);

  const short = await (await post(owner, { label: "Short share", hours: 1 })).json() as { token: string; expiresAt: number };
  now = short.expiresAt;
  for (const [credential, code] of [[short.token, 401], [token, 200]] as const) {
    const response = await h.request("/api/info", { headers: { "x-filedeck-token": credential } });
    assert.equal(response.status, code);
    if (code === 401) assert.match(await response.text(), /expired or been revoked/);
  }
  assert.equal((await h.request(tokens + "/" + id, { method: "DELETE", headers: { cookie: owner } })).status, 200);
  assert.equal((await h.request("/api/auth/me", { headers: { cookie } })).headers.get("x-filedeck-auth"), "share-inactive");
  assert.equal((await h.request("/api/nodes", { headers })).status, 401);
  assert.equal(audit.join("\n").includes(token), false);
  for (const file of ["share.sqlite", "share.sqlite-wal"]) {
    assert.equal(fs.readFileSync(path.join(tmp, file)).includes(token), false);
  }

  const legacy = "fds_" + "A".repeat(43);
  h.auth!.db.db.prepare("INSERT INTO share_tokens VALUES (?, ?, 'virt', 'owner', ?, 'Legacy', NULL, ?)")
    .run(randomUUID(), createHash("sha256").update(legacy).digest(), h.auth!.accounts.epochOf("virt", "owner"), now + 60_000);
  const legacyLogin = await h.request("/api/connections/share-session", { method: "POST", headers: { "x-filedeck-token": legacy } });
  assert.equal(legacyLogin.status, 200);
  const legacyCookie = legacyLogin.headers.get("set-cookie")!.split(";", 1)[0]!;
  assert.equal((await h.request("/api/info", { headers: { cookie: legacyCookie } })).status, 200);
});

const sharePath = "/api/connections/share-tokens";
function shareConfig(file = ":memory:", env: Record<string, string> = {}) {
  return loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-secret",
    FILEDECK_STATIC: tmp, FILEDECK_AUTH_FILE: file, ...env,
  });
}

const mintShare = (h: ReturnType<typeof createHub>, cookie: string, hours = 1) => h.request(sharePath, {
  method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ label: "Read files", hours }),
});

test("concurrent share creation across hubs respects the owner limit and the list stays bounded", async (t) => {
  let now = Date.UTC(2026, 0, 1);
  const cfg = shareConfig(path.join(tmp, "share-limit.sqlite"));
  const h = createHub(cfg, undefined, undefined, { now: () => now });
  const other = createHub(cfg, undefined, undefined, { now: () => now });
  t.after(async () => { await other.close(); await h.close(); });
  h.auth!.accounts.create({ name: "owner", admin: false, nodes: {} });
  const owner = "__Host-filedeck=" + h.auth!.sessions.create("virt", "owner");
  for (let i = 0; i < 19; i++) assert.equal((await mintShare(h, owner)).status, 201);
  const statuses = await Promise.all(Array.from({ length: 10 }, async (_, i) =>
    (await mintShare(i % 2 ? h : other, owner)).status));
  assert.equal(statuses.filter((status) => status === 201).length, 1);
  assert.equal(statuses.filter((status) => status === 409).length, 9);
  now += 3_600_000;
  assert.equal((await mintShare(h, owner)).status, 201);
  const list = await (await h.request(sharePath, { headers: { cookie: owner } })).json() as { tokens: unknown[] };
  assert.equal(list.tokens.length, 20, "even with expired records still present");

  now += 3_600_000;
  const reopened = createHub(cfg, undefined, undefined, { now: () => now });
  t.after(() => reopened.close());
  assert.equal(reopened.auth!.db.db.prepare("SELECT COUNT(*) AS n FROM share_tokens").get()?.n, 1);
});

test("the share store rejects malformed digests and authentication ignores old malformed rows", async (t) => {
  const h = createHub(shareConfig(), undefined, undefined);
  t.after(() => h.close());
  h.auth!.accounts.create({ name: "owner", admin: false, nodes: {} });
  const owner = "__Host-filedeck=" + h.auth!.sessions.create("virt", "owner");
  const { id, token } = await (await mintShare(h, owner)).json() as { id: string; token: string };
  const db = h.auth!.db.db;
  const corrupt = db.prepare("UPDATE share_tokens SET digest = ?, epoch = ? WHERE id = ?");
  const row = db.prepare("SELECT digest, epoch FROM share_tokens WHERE id = ?").get(id) as { digest: Uint8Array; epoch: number };
  assert.throws(() => corrupt.run(Buffer.alloc(31), row.epoch, id), /CHECK constraint failed/);
  // Databases created before the CHECK can still contain a malformed digest.
  db.exec("PRAGMA ignore_check_constraints = ON");
  const request = () => h.request("/api/info", { headers: { "x-filedeck-token": token } });
  const unsafe = 9223372036854775807n;
  for (const digest of [Buffer.alloc(31), "a".repeat(32), row.digest]) {
    corrupt.run(digest, unsafe, id);
    const response = await request();
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("x-filedeck-auth"), "share-inactive");
  }
  db.exec("PRAGMA ignore_check_constraints = OFF");
  corrupt.run(row.digest, row.epoch, id);
  db.prepare("UPDATE share_tokens SET expiresAt = ? WHERE id = ?").run(unsafe, id);
  assert.equal((await request()).status, 401);
  const list = await h.request(sharePath, { headers: { cookie: owner } });
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { tokens: [] });
});

test("failed token headers and cookies share a bounded limit by trusted client address", async (t) => {
  let now = 0;
  const h = createHub(shareConfig(), undefined, undefined, { now: () => now });
  t.after(() => h.close());
  h.auth!.accounts.create({ name: "owner", admin: false, nodes: {} });
  const owner = "__Host-filedeck=" + h.auth!.sessions.create("virt", "owner");
  const { token } = await (await mintShare(h, owner)).json() as { token: string };
  const options = (ip: string) => ({ incoming: { socket: { remoteAddress: ip } } }) as never;
  const request = (credential: Record<string, string>, spoof: number, ip = "192.0.2.10") =>
    h.request("/api/info", { headers: { ...credential, "x-forwarded-for": `198.51.100.${spoof}` } }, options(ip));
  const header = { "x-filedeck-token": "invalid" };
  const cookie = { cookie: "__Host-filedeck-share=invalid" };
  for (let i = 0; i < 5; i++) assert.equal((await request(i % 2 ? header : cookie, i)).status, 401);
  assert.equal((await request({ "x-filedeck-token": token }, 10)).status, 200);
  for (const credential of [header, cookie]) {
    const denied = await request(credential, 10);
    assert.equal(denied.status, 429);
    assert.equal(denied.headers.get("retry-after"), "1");
  }
  assert.equal((await request(header, 10, "192.0.2.11")).status, 401);
  now += 1000;
  assert.equal((await request(cookie, 10)).status, 401);
});

for (const end of ["revoke", "expire", "revoke on another hub"] as const) {
  test(`a sharing token stops an open download on ${end}`, { timeout: 10_000 }, async (t) => {
    let stopped!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => { stopped = resolve; });
    const upstream = http.createServer((req, res) => {
      if (!req.url?.startsWith("/api/fs/download?")) { res.writeHead(404).end(); return; }
      res.on("close", stopped);
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "1024" });
      res.write("first chunk");
    });
    await new Promise<void>((ready) => upstream.listen(0, "127.0.0.1", ready));
    t.after(() => { upstream.close(); upstream.closeAllConnections(); });
    let now = Date.UTC(2026, 0, 1);
    const otherHub = end === "revoke on another hub";
    const cfg = shareConfig(otherHub ? path.join(tmp, "share-rollout.sqlite") : ":memory:", {
      NODES: `n=http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    });
    const h = createHub(cfg, undefined, undefined, { now: () => now });
    const revoker = otherHub ? createHub(cfg, undefined, undefined, { now: () => now }) : h;
    t.after(async () => {
      if (otherHub) await revoker.close();
      await h.close();
    });
    h.auth!.accounts.create({ name: "owner", admin: false, nodes: { n: { runAs: "nobody", grants: [{ path: "/", write: false }] } } });
    const owner = "__Host-filedeck=" + h.auth!.sessions.create("virt", "owner");
    const { id, token, expiresAt } = await (await mintShare(h, owner)).json() as { id: string; token: string; expiresAt: number };
    const headers: Record<string, string> = { "x-filedeck-token": token };
    if (end === "expire") {
      const login = await h.request("/api/connections/share-session", { method: "POST", headers });
      assert.equal(login.status, 200);
      headers.cookie = login.headers.get("set-cookie")!.split(";", 1)[0]!;
      delete headers["x-filedeck-token"];
      now = expiresAt - 1000;
      t.mock.timers.enable({ apis: ["setTimeout"] });
    }
    const response = await h.request("/api/nodes/n/api/fs/download?path=/big", { headers });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    assert.equal(Buffer.from((await reader.read()).value!).toString(), "first chunk");
    const failed = assert.rejects(reader.read(), { name: "AbortError" });
    if (end === "expire") {
      now = expiresAt;
      t.mock.timers.tick(1000);
    } else {
      assert.equal((await revoker.request(`${sharePath}/${id}`, { method: "DELETE", headers: { cookie: owner } })).status, 200);
    }
    const closed = Promise.all([failed, upstreamClosed]);
    if (otherHub) {
      const deadline = AbortSignal.timeout(5000);
      await Promise.race([closed, new Promise<never>((_, reject) => {
        deadline.addEventListener("abort", () => reject(new Error("Revoked download remained open after 5 s")), { once: true });
      })]);
    } else await closed;
    assert.equal(h.accountCalls.size(), 0);
    assert.equal((await h.request("/api/info", { headers })).status, 401);
  });
}

for (const direction of ["backward", "forward"] as const) {
  test(`a ${direction} wall clock jump preserves the sharing read expiry bound`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const db = new DatabaseSync(":memory:");
    const store = sqliteShareTokens(db);
    const live = t.mock.method(store, "live", () => true);
    let now = Date.UTC(2026, 0, 1);
    const shares = new ShareTokens(store, TOKEN, () => undefined, () => now);
    t.after(() => { shares.close(); db.close(); });

    const read = await shares.startRead({ id: direction, node: null, expiresAt: now + 1400 });
    assert.ok(read);
    now += direction === "backward" ? -3_600_000 : 3_600_000;
    assert.equal(read.signal.aborted, false);
    t.mock.timers.tick(1000);
    await new Promise<void>((resolve) => setImmediate(resolve));

    if (direction === "backward") {
      assert.equal(live.mock.callCount(), 2);
      assert.equal(read.signal.aborted, false);
      t.mock.timers.tick(400);
    } else {
      assert.equal(live.mock.callCount(), 1);
    }
    assert.equal(read.signal.aborted, true);
  });
}

test("concurrent sharing reads keep their own expiry", async (t) => {
  for (const order of [[0, 1], [1, 0]] as const) {
    for (const earlyCompletion of ["neither", "first", "second"] as const) {
      await t.test(`checks finish in order ${order.join(", ")} with early completion of ${earlyCompletion}`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
        let monotonicNow = 0;
        t.mock.method(performance, "now", () => monotonicNow);
        const db = new DatabaseSync(":memory:");
        const store = sqliteShareTokens(db);
        const resolveChecks: Array<(live: boolean) => void> = [];
        t.mock.method(store, "live", () => resolveChecks.length === 2 ? true :
          new Promise<boolean>((resolve) => resolveChecks.push(resolve)));
        let now = Date.UTC(2026, 0, 1);
        const shares = new ShareTokens(store, TOKEN, () => undefined, () => now);
        t.after(() => { shares.close(); db.close(); });

        const grant = { id: "concurrent", node: null, expiresAt: now + 900 };
        const firstRead = shares.startRead(grant);
        now -= 5000;
        monotonicNow = 100;
        t.mock.timers.tick(100);
        const secondRead = shares.startRead(grant);

        const pending = [firstRead, secondRead] as const;
        for (const index of order) {
          resolveChecks[index]!(true);
          await pending[index];
        }
        const [first, second] = await Promise.all(pending);
        assert.ok(first);
        assert.ok(second);
        if (earlyCompletion === "first") first.done();
        if (earlyCompletion === "second") second.done();

        monotonicNow = 899;
        t.mock.timers.tick(799);
        assert.equal(first.signal.aborted, false);
        assert.equal(second.signal.aborted, false);
        monotonicNow = 900;
        t.mock.timers.tick(1);
        assert.equal(first.signal.aborted, earlyCompletion !== "first");
        assert.equal(second.signal.aborted, false);

        for (const deadline of [1000, 2000, 3000, 4000, 5000, 5999]) {
          t.mock.timers.tick(deadline - monotonicNow);
          monotonicNow = deadline;
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(second.signal.aborted, false);
        }
        monotonicNow = 6000;
        t.mock.timers.tick(1);
        assert.equal(second.signal.aborted, earlyCompletion !== "second");
      });
    }
  }
});

test("SQLite revocation stops reads with pending liveness checks", async (t) => {
  for (const [label, activeCount, pendingCount] of [
    ["one pending read", 0, 1],
    ["a registered read and a pending read", 1, 1],
    ["two pending reads of one token", 0, 2],
  ] as const) {
    await t.test(label, async (t) => {
      const owner = { kind: "virt", name: "owner", epoch: 1, admin: false, nodes: {} } as const;
      const db = new DatabaseSync(":memory:");
      const store = sqliteShareTokens(db);
      const shares = new ShareTokens(store, TOKEN, () => owner);
      t.after(() => { shares.close(); db.close(); });

      const share = await shares.mint(owner, label, null, 1);
      assert.ok(share);
      const active = await Promise.all(Array.from({ length: activeCount }, () => shares.startRead(share)));
      const live = store.live;
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const check = t.mock.method(store, "live", async (id: string, now: number) => {
        const snapshot = live(id, now);
        assert.equal(snapshot, true);
        await blocked;
        return snapshot;
      });
      const pending = Array.from({ length: pendingCount }, () => shares.startRead(share));
      try {
        assert.equal(check.mock.callCount(), pendingCount);
        assert.equal(await shares.revoke(owner, share.id), true);
        for (const read of active) {
          assert.ok(read);
          assert.equal(read.signal.aborted, true);
        }
      } finally {
        release();
      }
      assert.deepEqual(await Promise.all(pending), Array(pendingCount).fill(undefined));
    });
  }
});

test("closing sharing tokens prevents a pending check from starting a read", async (t) => {
  const db = new DatabaseSync(":memory:");
  const store = sqliteShareTokens(db);
  let resolveCheck!: (live: boolean) => void;
  const liveCheck = new Promise<boolean>((resolve) => { resolveCheck = resolve; });
  const live = t.mock.method(store, "live", () => liveCheck);
  const shares = new ShareTokens(store, TOKEN, () => undefined);
  t.after(() => { shares.close(); db.close(); });

  const grant = { id: "closing", node: null, expiresAt: Date.now() + 60_000 };
  const pending = shares.startRead(grant);
  assert.equal(live.mock.callCount(), 1);
  shares.close();
  resolveCheck(true);
  assert.equal(await pending, undefined);
  assert.equal(await shares.startRead(grant), undefined);
  assert.equal(live.mock.callCount(), 1);
});

test("stalled sharing-token checks time out and stop active reads", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const db = new DatabaseSync(":memory:");
  const store = sqliteShareTokens(db);
  const checks: AbortSignal[] = [];
  let started = false;
  t.mock.method(store, "live", (_id: string, _now: number, signal: AbortSignal) => {
    if (!started) return true;
    checks.push(signal);
    return new Promise<boolean>(() => {});
  });
  const shares = new ShareTokens(store, TOKEN, () => undefined);
  t.after(() => { shares.close(); db.close(); });

  const read = await shares.startRead({ id: "stalled", node: null, expiresAt: Date.now() + 3_600_000 });
  assert.ok(read);
  started = true;
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  assert.equal(checks.length, 2);
  assert.equal(read.signal.aborted, false);

  const stopped = new Promise<void>((resolve) => read.signal.addEventListener("abort", () => resolve(), { once: true }));
  t.mock.timers.tick(1000);
  await stopped;
  assert.ok(checks.every((signal) => signal.aborted));
});
