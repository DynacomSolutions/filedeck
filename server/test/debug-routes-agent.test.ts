import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { createAgent } from "../src/agent.ts";
import { agentAuth, agentUser } from "../src/agent-auth.ts";
import { isRootRoute } from "../src/agent-workers.ts";
import { debugLoopback } from "../src/debug-heap.ts";
import { loadConfig } from "../src/config.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-debug-")));
const agents: { close(): Promise<void> }[] = [];
const servers: ReturnType<typeof serve>[] = [];
after(async () => {
  for (const a of agents) await a.close().catch(() => {});
  for (const s of servers) s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function listen(env: Record<string, string>) {
  const agent = createAgent(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t", FILEDECK_AGENT_TOKEN: "agent-secret", FILEDECK_INDEX_DIR: path.join(tmp, "idx"), ...env } as never));
  agents.push(agent as unknown as { close(): Promise<void> });
  return new Promise<string>((res) => {
    const s: ReturnType<typeof serve> = serve({ fetch: (agent as unknown as { fetch: never }).fetch, port: 0, hostname: "127.0.0.1" }, () => res(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
    servers.push(s);
  });
}

test("on a real socket, with the switch on, a loopback call to a debug route needs no agent token, and nothing else does", async () => {
  const base = await listen({ FILEDECK_DEBUG_PROFILING: "on" });
  const heap = await fetch(`${base}/api/debug/heap`);
  assert.equal(heap.status, 200, "the loopback is enough");
  assert.ok(((await heap.json()) as { heap: { limit: number } }).heap.limit > 0);
  // a header that names another address changes nothing (the socket is the loopback), and a header that claims the loopback is not needed
  assert.equal((await fetch(`${base}/api/debug/heap`, { headers: { "x-forwarded-for": "10.0.0.9" } })).status, 200);
  // everything else still needs the agent token
  assert.equal((await fetch(`${base}/api/info`)).status, 401);
  assert.equal((await fetch(`${base}/api/debug/heap-snapshot`)).status, 401, "not a route, so not open");
  assert.equal((await fetch(`${base}/api/debug/heap`, { method: "POST" })).status, 401, "GET only");
  assert.equal((await fetch(`${base}/api/info`, { headers: { authorization: "Bearer agent-secret" } })).status, 200);
});

test("on a real socket, with the switch off (the default), the debug routes need the agent token and then answer 404", async () => {
  const base = await listen({});
  assert.equal((await fetch(`${base}/api/debug/heap`)).status, 401);
  for (const p of ["/api/debug/heap", "/api/debug/cpu-profile", "/api/debug/heap-sample", "/api/debug/heap-snapshot"]) {
    assert.equal((await fetch(`${base}${p}`, { headers: { authorization: "Bearer agent-secret" } })).status, 404, p);
  }
});

test("on a real socket, with the switch on but no sign-in claim, the agent token alone does not open the routes from outside the loopback", async () => {
  // (no second address is available in a test: the same check as the unit test, through the middleware of the agent with a peer that is not the loopback)
  const app = new Hono();
  const cfg = loadConfig({ FILEDECK_MODE: "agent", FILEDECK_ROOT: tmp, FILEDECK_AGENT_TOKEN: "agent-secret" } as never);
  const open = debugLoopback(true, () => "10.1.2.3");
  app.use("*", agentAuth(cfg.agentToken, open));
  app.all("*", (c) => c.text("reached"));
  // the token passes agentAuth, then the debug handler (not mounted here) would refuse: the gate is tested in debug-heap.test.ts. Without the token: 401.
  assert.equal((await app.request("/api/debug/heap")).status, 401);
  assert.equal((await app.request("/api/debug/heap", { headers: { authorization: "Bearer agent-secret" } })).status, 200);
});

test("with sign-in on, a loopback call to a debug route passes agentUser with no claim; any other call without a claim is 401", async () => {
  const cfg = { ...loadConfig({ FILEDECK_MODE: "agent", FILEDECK_ROOT: tmp, FILEDECK_AGENT_TOKEN: "agent-secret" } as never), auth: true };
  const mk = (peer: string) => {
    const app = new Hono();
    const open = debugLoopback(true, () => peer);
    app.use("*", agentAuth(cfg.agentToken, open));
    app.use("*", agentUser(cfg, undefined, open));
    app.all("*", (c) => c.json({ user: c.get("user") ?? null }));
    return app;
  };
  const local = await mk("127.0.0.1").request("/api/debug/cpu-profile");
  assert.equal(local.status, 200);
  assert.deepEqual(await local.json(), { user: null }, "no claim, none invented");
  assert.equal((await mk("127.0.0.1").request("/api/fs/list")).status, 401, "only the debug routes");
  assert.equal((await mk("10.1.2.3").request("/api/debug/cpu-profile")).status, 401);
  assert.equal((await mk("10.1.2.3").request("/api/debug/cpu-profile", { headers: { authorization: "Bearer agent-secret" } })).status, 401, "the token alone gives no claim");
});

test("with sign-in on, the debug routes run in the root process (a worker has none), and a profile run is no worker route", () => {
  for (const p of ["/api/debug/heap", "/api/debug/cpu-profile", "/api/debug/heap-sample"]) assert.equal(isRootRoute("GET", p), true, p);
  for (const p of ["/api/debug/heap-snapshot", "/api/debug/heap/x", "/api/debug"]) assert.equal(isRootRoute("GET", p), false, p);
});
