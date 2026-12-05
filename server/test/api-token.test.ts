import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { createAgent as makeAgent } from "../src/agent.ts";
// a file-backed size store starts a writer thread: close every agent so the test process can exit
const agents: { close(): Promise<void> }[] = [];
const createAgent = (cfg: Parameters<typeof makeAgent>[0]) => {
  const a = makeAgent(cfg);
  agents.push(a as unknown as { close(): Promise<void> });
  return a;
};
import { createHub } from "../src/hub.ts";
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
  const req = await hub({ FILEDECK_API_TOKEN: TOKEN });
  for (const t of ["wrong", TOKEN + "x", TOKEN.slice(1), "", " ", "\t", TOKEN.slice(0, 5) + " " + TOKEN.slice(5), TOKEN.slice(0, 5) + "\t" + TOKEN.slice(5)]) {
    assert.equal((await req("/api/nodes/n/api/du?path=/d", { token: t })).status, 401, t);
    assert.equal((await req("/api/nodes", { token: t })).status, 401);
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
  assert.match(token, /^fds_[A-Za-z0-9_-]{43}$/);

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
});
