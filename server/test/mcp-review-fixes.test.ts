import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { boot, bodyOf, sleep, until, twoAgents, makeCert, type GrantDef } from "./mcp-support.ts";
import { trackTimers as trackAll } from "./timer-probe.ts";

/** The timer probe of the repo, with the timers of undici (the keep-alive timers of the test client and of the hub's own fetch) left out: they are not FileDeck timers. */
function trackTimers() {
  const own = new Map<unknown, boolean>();
  const st = globalThis.setTimeout;
  const si = globalThis.setInterval;
  const ct = globalThis.clearTimeout;
  const ci = globalThis.clearInterval;
  const probe = trackAll();
  const wrapSet = (orig: typeof setTimeout | typeof setInterval) => ((fn: never, ms?: number, ...a: never[]) => {
    const fromUndici = /undici/.test(new Error().stack ?? "");
    const x: unknown = (orig as (...x: unknown[]) => unknown)(fn, ms, ...a);
    if (!fromUndici) own.set(x, true);
    return x;
  }) as never;
  globalThis.setTimeout = wrapSet(globalThis.setTimeout);
  globalThis.setInterval = wrapSet(globalThis.setInterval);
  const wrapClear = (orig: typeof clearTimeout | typeof clearInterval) => ((x: unknown) => {
    own.delete(x);
    (orig as (x: unknown) => void)(x);
  }) as never;
  globalThis.clearTimeout = wrapClear(globalThis.clearTimeout);
  globalThis.clearInterval = wrapClear(globalThis.clearInterval);
  return {
    // a timeout that fired is no longer live: ask the probe's own count for the total, and keep only our own that are still pending
    active: () => [...own.keys()].filter((x) => (x as { hasRef?: () => boolean; _destroyed?: boolean })._destroyed === false).length,
    restore() {
      globalThis.setTimeout = st;
      globalThis.setInterval = si;
      globalThis.clearTimeout = ct;
      globalThis.clearInterval = ci;
      probe.restore();
    },
  };
}

const nodesUri = "filedeck://nodes";
const grant = (id: string, over: Partial<GrantDef> = {}): GrantDef => ({ id, token: `${id}-secret-${id.repeat(24)}`, resources: ["filedeck://"], tools: ["*"], ...over });

test("idle: with MCP on and no session there is no timer, and the last session to close leaves none", async (t) => {
  const b = await boot();
  t.after(() => b.close());
  const probe = trackTimers();
  t.after(() => probe.restore());
  await sleep(300);
  assert.equal(probe.active(), 0, "no session: no timer (grants and TLS use folder watches)");
  const c = await b.connect();
  await c.client.listResources();
  assert.ok(probe.active() > 0, "the probe sees a timer while a session is open");
  await c.close();
  await until(() => b.mcp.sessionCount === 0);
  await until(() => probe.active() === 0, 3000); // the watches end their loops
  assert.equal(probe.active(), 0, "the last session is closed: no timer");
});

test("a grant change and a token rotation still revoke sessions through the folder watch", async (t) => {
  const g = grant("a");
  const b = await boot({ grants: [g] });
  t.after(() => b.close());
  const probe = trackTimers();
  t.after(() => probe.restore());
  const c = await b.connect();
  await c.client.listResources();
  assert.equal(b.mcp.sessionCount, 1);
  const rotated = { ...g, token: "rotated-" + "r".repeat(24) };
  b.setGrants([rotated]);
  await until(() => b.mcp.sessionCount === 0);
  const d = await b.connect({ token: rotated.token });
  await d.client.listResources();
  b.setGrants([{ ...rotated, tools: ["filedeck_nodes"] }]);
  await until(() => b.mcp.sessionCount === 0);
});

test("a token file that fails to read with an error other than ENOENT keeps the grant", async (t) => {
  const g = grant("a");
  const b = await boot({ grants: [g] });
  t.after(() => b.close());
  const c = await b.connect();
  await c.client.listResources();
  // a folder in place of the token file: readFile fails with EISDIR
  const file = path.join(b.dir, "token-a");
  fs.rmSync(file);
  fs.mkdirSync(file);
  const list = fs.readFileSync(path.join(b.dir, "grants.json"), "utf8");
  fs.writeFileSync(path.join(b.dir, "grants.json.tmp"), list);
  fs.renameSync(path.join(b.dir, "grants.json.tmp"), path.join(b.dir, "grants.json"));
  await sleep(500);
  assert.equal(b.mcp.sessionCount, 1, "the grant stays on a read error");
  await c.client.listResources();
});

test("subscribe: a URI with escapes is canonical before the grant check, and one subscription is stored", async (t) => {
  const g = grant("s", { resources: ["filedeck://nodes/n/status"] });
  const b = await boot({ grants: [g] });
  t.after(() => b.close());
  const c = await b.connect();
  await c.client.subscribeResource({ uri: "filedeck://nodes/%6E/status" });
  await c.client.subscribeResource({ uri: "filedeck://nodes/n/status" });
  assert.equal(b.mcp.subscriptionCount, 1);
  b.agent.state.watcherRunning = false;
  await until(() => c.updated.length >= 1);
  assert.equal(c.updated[0]!.uri, "filedeck://nodes/n/status");
  await c.client.unsubscribeResource({ uri: "filedeck://nodes/%6E/status" });
  assert.equal(b.mcp.subscriptionCount, 0);
  await assert.rejects(c.client.subscribeResource({ uri: "filedeck://nodes/%6Fther/status" }), /forbidden/);
});

test("filedeck://nodes: the key and the follow set use the nodes of the account, and the revision is stable across reads", async (t) => {
  const two = await twoAgents();
  t.after(() => two.close());
  // the account sees node n only (boot makes it with a grant on n)
  const b = await boot({ auth: true, account: "svc", env: { NODES: two.nodes } });
  t.after(() => b.close());
  const c = await b.connect();
  const first = bodyOf(await c.client.readResource({ uri: nodesUri }));
  assert.deepEqual(first.nodes.map((n: { name: string }) => n.name), ["n"]);
  for (let i = 0; i < 3; i++) assert.equal(bodyOf(await c.client.readResource({ uri: nodesUri })).revision, first.revision, "stable revision");
  await c.client.subscribeResource({ uri: nodesUri });
  assert.equal(bodyOf(await c.client.readResource({ uri: nodesUri })).revision, first.revision, "a follow does not change the revision");
  // a node that the account does not see goes away: no notice, no revision change
  two.m.close();
  await sleep(500);
  assert.equal(c.updated.filter((u) => u.uri === nodesUri).length, 0);
  assert.equal(bodyOf(await c.client.readResource({ uri: nodesUri })).revision, first.revision);
});

test("parallel initialize does not pass the limit of sessions", async (t) => {
  const b = await boot({ mcp: { maxSessions: 3 }, env: { FILEDECK_MCP_SESSIONS_PER_GRANT: "100" } });
  t.after(() => b.close());
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "p", version: "1" } } });
  const headers = { authorization: `Bearer ${b.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  const rs = await Promise.all(Array.from({ length: 12 }, () => fetch(b.url + "/mcp", { method: "POST", headers, body: init }).then(async (r) => (await r.text(), r.status))));
  assert.equal(rs.filter((s) => s === 200).length, 3);
  assert.equal(rs.filter((s) => s === 503).length, 9);
  assert.equal(b.mcp.sessionCount, 3);
});

test("a subscribe that waits when the client unsubscribes is not stored", async (t) => {
  const b = await boot();
  t.after(() => b.close());
  const c = await b.connect();
  b.agent.state.delay.set("/api/jobs", 300);
  const sub = c.client.subscribeResource({ uri: "filedeck://nodes/n/jobs" });
  await sleep(50);
  await c.client.unsubscribeResource({ uri: "filedeck://nodes/n/jobs" });
  await sub;
  assert.equal(b.mcp.subscriptionCount, 0);
});

test("the TLS files are read again on a folder event, with no timer", async (t) => {
  const lines: string[] = [];
  const b = await boot({ tls: true, mcp: { log: (m) => void lines.push(m) } });
  t.after(() => b.close());
  const probe = trackTimers();
  t.after(() => probe.restore());
  const renewed = makeCert(b.dir, "renewed");
  fs.copyFileSync(renewed.cert, b.tls!.cert);
  fs.copyFileSync(renewed.key, b.tls!.key);
  await until(() => lines.some((l) => /TLS certificate was read again/.test(l)));
  assert.equal(probe.active(), 0);
});

test("the list watches run only while an event stream is open", async (t) => {
  const b = await boot();
  t.after(() => b.close());
  const c = await b.connect();
  await until(() => b.mcp.sessionCount === 1);
  await until(() => (b.agent.state.hits.get("/api/jobs") ?? 0) >= 1);
  await c.close();
  await until(() => b.mcp.sessionCount === 0);
  const before = b.agent.state.hits.get("/api/jobs") ?? 0;
  await sleep(500);
  assert.equal(b.agent.state.hits.get("/api/jobs") ?? 0, before, "no stream, no poll");
});
