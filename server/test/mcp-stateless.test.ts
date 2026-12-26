import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { GrantStore, Scope } from "../src/mcp/grants.ts";
import { boot, everything, sleep, until } from "./mcp-support.ts";

const HEADERS = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
});

const postRpc = (url: string, token: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
  fetch(url + "/mcp", {
    method: "POST",
    headers: { ...HEADERS(token), ...extraHeaders },
    body: JSON.stringify(body),
  });

const rpc = async (url: string, token: string, id: number, method: string, params: Record<string, unknown> = {}) => {
  const res = await postRpc(url, token, { jsonrpc: "2.0", id, method, params });
  const text = await res.text();
  return { res, json: text ? (JSON.parse(text) as Record<string, any>) : undefined };
};

const statelessEnv = { FILEDECK_MCP_STATELESS: "1" };

test("config: FILEDECK_MCP_STATELESS is hub-only and defaults to false", () => {
  const hub = { FILEDECK_MODE: "hub", NODES: "n=http://127.0.0.1:1" };
  assert.equal(loadConfig(hub).mcpStateless, false);
  assert.equal(loadConfig({ ...hub, FILEDECK_MCP_STATELESS: "1" }).mcpStateless, true);
  assert.equal(loadConfig({ ...hub, FILEDECK_MCP_STATELESS: "true" }).mcpStateless, false);
  assert.equal(loadConfig({ ...hub, FILEDECK_MCP_STATELESS: "0" }).mcpStateless, false);
  assert.equal(loadConfig({ FILEDECK_MCP_STATELESS: "1" }).mcpStateless, false);
});

test("stateless mode: full MCP lifecycle works without Mcp-Session-Id", async (t) => {
  const b = await boot({ env: statelessEnv });
  t.after(() => b.close());
  b.agent.state.stored.add("/data/media");
  b.agent.state.stored.add("/data/media/sub");

  // initialize
  const init = await rpc(b.url, b.token, 1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "stateless-client", version: "1.0" },
  });
  assert.equal(init.res.status, 200);
  assert.equal(init.res.headers.get("mcp-session-id"), null);
  assert.equal(init.res.headers.get("content-type")?.includes("application/json"), true);
  assert.equal(init.json?.result?.capabilities?.resources?.subscribe, undefined);
  assert.equal(init.json?.result?.capabilities?.resources?.listChanged, undefined);
  assert.match(init.json?.result?.instructions ?? "", /Stateless Streamable HTTP mode/);
  assert.equal(b.mcp.sessionCount, 0);

  // notifications/initialized
  const notif = await postRpc(b.url, b.token, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notif.status, 202);
  assert.equal(notif.headers.get("mcp-session-id"), null);

  // ping
  const ping = await rpc(b.url, b.token, 2, "ping");
  assert.equal(ping.res.status, 200);
  assert.deepEqual(ping.json?.result, {});

  // tools/list
  const tools = await rpc(b.url, b.token, 3, "tools/list");
  assert.equal(tools.res.status, 200);
  const toolNames = (tools.json?.result?.tools as { name: string }[]).map((x) => x.name);
  assert.ok(toolNames.includes("filedeck_nodes"));
  assert.ok(toolNames.includes("filedeck_du"));
  assert.ok(toolNames.includes("filedeck_list"));
  assert.ok(toolNames.includes("filedeck_stat"));

  // tools/call: filedeck_nodes, filedeck_du, filedeck_list, filedeck_stat
  const nodes = await rpc(b.url, b.token, 4, "tools/call", { name: "filedeck_nodes", arguments: {} });
  assert.equal(nodes.res.status, 200);
  assert.equal(nodes.json?.result?.isError, undefined);
  assert.equal(nodes.json?.result?.structuredContent?.nodes?.[0]?.name, "n");

  const du = await rpc(b.url, b.token, 5, "tools/call", { name: "filedeck_du", arguments: { node: "n", path: "/data/media" } });
  assert.equal(du.res.status, 200);
  assert.equal(du.json?.result?.structuredContent?.stored, true);

  const list = await rpc(b.url, b.token, 6, "tools/call", { name: "filedeck_list", arguments: { node: "n", path: "/data/media" } });
  assert.equal(list.res.status, 200);
  assert.equal(list.json?.result?.isError, undefined);

  const stat = await rpc(b.url, b.token, 7, "tools/call", { name: "filedeck_stat", arguments: { node: "n", path: "/data/media/file.txt" } });
  assert.equal(stat.res.status, 200);
  assert.equal(stat.json?.result?.structuredContent?.entry?.path, "/data/media/file.txt");

  // resources/list & resources/read
  const resList = await rpc(b.url, b.token, 8, "resources/list");
  assert.equal(resList.res.status, 200);
  assert.ok((resList.json?.result?.resources as { uri: string }[]).some((r) => r.uri === "filedeck://nodes"));

  const resRead = await rpc(b.url, b.token, 9, "resources/read", { uri: "filedeck://nodes" });
  assert.equal(resRead.res.status, 200);
  const body = JSON.parse(resRead.json?.result?.contents?.[0]?.text ?? "{}");
  assert.equal(body.uri, "filedeck://nodes");
  assert.equal(body.nodes?.[0]?.name, "n");

  // resources/templates/list
  const templates = await rpc(b.url, b.token, 10, "resources/templates/list");
  assert.equal(templates.res.status, 200);
  assert.ok((templates.json?.result?.resourceTemplates as { uriTemplate: string }[]).length > 0);

  // still zero sessions in memory
  assert.equal(b.mcp.sessionCount, 0);
});

test("stateless mode: GET and DELETE return 405 with Allow: POST", async (t) => {
  const b = await boot({ env: statelessEnv });
  t.after(() => b.close());
  for (const method of ["GET", "DELETE", "PUT"]) {
    const res = await fetch(b.url + "/mcp", { method, headers: { authorization: `Bearer ${b.token}` } });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), "POST", method);
  }
  const metrics = await (await b.hub.metrics.request("/metrics")).text();
  assert.match(metrics, /filedeck_mcp_http_requests_total\{grant="all",outcome="bad_method"\} 3/);
});

test("stateless mode: multi-layer ACLs (401, revocation, tool, node, paths, traversal, change_events)", async (t) => {
  const mediaToken = "mcp-media-token-" + "a".repeat(24);
  const b = await boot({
    env: statelessEnv,
    grants: [
      {
        id: "media",
        token: mediaToken,
        resources: ["filedeck://nodes/n/"],
        tools: ["filedeck_du", "filedeck_list", "filedeck_stat", "filedeck_change_events"],
        paths: ["/data/media/"],
      },
    ],
  });
  t.after(() => b.close());
  b.agent.state.stored.add("/data/media");
  b.agent.state.stored.add("/data/media/sub");
  b.agent.state.stored.add("/data/media2");
  b.agent.state.stored.add("/etc");
  b.agent.state.changes = [
    { cursor: "n:e1:1", kind: "create", path: "/data/media/a.txt", type: "file" },
    { cursor: "n:e1:2", kind: "create", path: "/data/media2/secret.txt", type: "file" },
  ];

  // Missing / bad token -> 401
  assert.equal((await fetch(b.url + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  assert.equal((await postRpc(b.url, "bad-token-1234567890", { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);

  // Disallowed tool -> isError: true
  const badTool = await rpc(b.url, mediaToken, 1, "tools/call", { name: "filedeck_nodes", arguments: {} });
  assert.equal(badTool.res.status, 200);
  assert.equal(badTool.json?.result?.isError, true);

  // Disallowed node -> unknown/forbidden
  const badNode = await rpc(b.url, mediaToken, 2, "tools/call", { name: "filedeck_du", arguments: { node: "other", path: "/data/media" } });
  assert.equal(badNode.res.status, 200);
  assert.equal(badNode.json?.result?.isError, true);

  // Allowed path and child path
  const okExact = await rpc(b.url, mediaToken, 3, "tools/call", { name: "filedeck_du", arguments: { node: "n", path: "/data/media" } });
  assert.equal(okExact.json?.result?.isError, undefined);
  assert.equal(okExact.json?.result?.structuredContent?.stored, true);

  const okSub = await rpc(b.url, mediaToken, 4, "tools/call", { name: "filedeck_list", arguments: { node: "n", path: "/data/media/sub" } });
  assert.equal(okSub.json?.result?.isError, undefined);

  // Sibling prefix bypass (/data/media2) denied
  const sibling = await rpc(b.url, mediaToken, 5, "tools/call", { name: "filedeck_stat", arguments: { node: "n", path: "/data/media2/secret.txt" } });
  assert.equal(sibling.json?.result?.isError, true);
  assert.match(JSON.stringify(sibling.json?.result), /forbidden/i);

  // Traversal (..) denied
  const trav = await rpc(b.url, mediaToken, 6, "tools/call", { name: "filedeck_list", arguments: { node: "n", path: "/data/media/../media2" } });
  assert.equal(trav.json?.result?.isError, true);
  assert.match(JSON.stringify(trav.json?.result), /forbidden/i);

  // Outside prefix denied
  const outside = await rpc(b.url, mediaToken, 7, "tools/call", { name: "filedeck_du", arguments: { node: "n", path: "/etc" } });
  assert.equal(outside.json?.result?.isError, true);
  assert.match(JSON.stringify(outside.json?.result), /forbidden/i);

  // filedeck_change_events: explicit disallowed prefix denied
  const badEv = await rpc(b.url, mediaToken, 8, "tools/call", { name: "filedeck_change_events", arguments: { node: "n", prefix: ["/data/media2"], idleMs: 60, maxMs: 150 } });
  assert.equal(badEv.json?.result?.isError, true);
  assert.match(JSON.stringify(badEv.json?.result), /forbidden/i);

  // filedeck_change_events: omitted prefix succeeds
  const ev = await rpc(b.url, mediaToken, 9, "tools/call", { name: "filedeck_change_events", arguments: { node: "n", idleMs: 60, maxMs: 150 } });
  assert.equal(ev.json?.result?.isError, undefined);

  // Hot-reloaded token revocation -> 401 on next request
  b.setGrants([]);
  await until(() => b.mcp.sessionCount === 0);
  const gDir = path.join(b.dir, "grants.json");
  await new Promise<void>((r) => setTimeout(r, 100));
  assert.ok(fs.existsSync(gDir));
  // Trigger refresh deterministically via GrantStore watcher or next call after reload
  const deadline = Date.now() + 2000;
  let revokedStatus = 200;
  while (Date.now() < deadline) {
    revokedStatus = (await postRpc(b.url, mediaToken, { jsonrpc: "2.0", id: 10, method: "ping" })).status;
    if (revokedStatus === 401) break;
    await sleep(25);
  }
  assert.equal(revokedStatus, 401);
});

test("stateless mode: filedeck_change_events passes scope.allowedPaths when prefix is omitted", async (t) => {
  const mediaToken = "mcp-events-token-" + "b".repeat(24);
  const b = await boot({
    env: statelessEnv,
    grants: [
      {
        id: "ev",
        token: mediaToken,
        resources: ["filedeck://nodes/n/"],
        tools: ["filedeck_change_events"],
        paths: ["/data/media"],
      },
    ],
  });
  t.after(() => b.close());
  const seen: string[] = [];
  const orig = b.hub.fetch.bind(b.hub);
  b.hub.fetch = (async (req: Request) => {
    const u = new URL(req.url);
    if (u.pathname.endsWith("/api/v1/changes")) seen.push(...u.searchParams.getAll("prefix"));
    return orig(req);
  }) as typeof b.hub.fetch;

  const ev = await rpc(b.url, mediaToken, 1, "tools/call", { name: "filedeck_change_events", arguments: { node: "n", idleMs: 60, maxMs: 150 } });
  assert.equal(ev.json?.result?.isError, undefined);
  assert.deepEqual(seen, ["/data/media"]);
});

test("stateless mode: sign-in on refuses missing or root account with 403", async (t) => {
  const noAcctToken = "mcp-noacct-token-" + "c".repeat(24);
  const rootToken = "mcp-root-token-" + "d".repeat(24);
  const b = await boot({
    env: statelessEnv,
    auth: true,
    grants: [
      { id: "noacct", token: noAcctToken, resources: ["filedeck://"], tools: ["*"] },
      { id: "root", token: rootToken, resources: ["filedeck://"], tools: ["*"], account: "root" },
    ],
  });
  t.after(() => b.close());
  assert.equal((await postRpc(b.url, noAcctToken, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 403);
  assert.equal((await postRpc(b.url, rootToken, { jsonrpc: "2.0", id: 2, method: "ping" })).status, 403);
});

test("stateless mode: concurrent requests and graceful drain return 503 for new requests while in-flight finishes", async (t) => {
  const b = await boot({ env: statelessEnv });
  t.after(() => b.close());
  b.agent.state.stored.add("/data/media");

  let releaseHold!: () => void;
  b.agent.state.hold.set("/api/du", new Promise<void>((r) => { releaseHold = r; }));

  const inFlight = rpc(b.url, b.token, 1, "tools/call", { name: "filedeck_du", arguments: { node: "n", path: "/data/media" } });
  await until(() => (b.agent.state.hits.get("/api/du") ?? 0) >= 1);

  const draining = b.mcp.drain();
  const rejected = await rpc(b.url, b.token, 2, "ping");
  assert.equal(rejected.res.status, 503);
  assert.equal(rejected.res.headers.get("retry-after"), "1");

  releaseHold();
  const ok = await inFlight;
  assert.equal(ok.res.status, 200);
  assert.equal(ok.json?.result?.structuredContent?.stored, true);
  await draining;
});

test("GrantStore and Scope: paths validation, normalization, boundary matching, and fingerprint rotation", async (t) => {
  const token = "mcp-scope-token-" + "e".repeat(24);
  const files: Record<string, string> = {
    "/tok": token,
    "/g.json": JSON.stringify([
      { id: "ok-slash", tokenFile: "/tok", resources: ["filedeck://"], tools: ["*"], paths: ["/data//media///", "/"] },
      { id: "bad-empty", tokenFile: "/tok", resources: ["filedeck://"], tools: ["*"], paths: [] },
      { id: "bad-rel", tokenFile: "/tok", resources: ["filedeck://"], tools: ["*"], paths: ["data/media"] },
      { id: "bad-trav", tokenFile: "/tok", resources: ["filedeck://"], tools: ["*"], paths: ["/data/../etc"] },
    ]),
  };
  const store = new GrantStore({ file: "/g.json", read: async (f) => files[f]! });
  assert.equal(await store.reload(), true);
  assert.deepEqual(store.grants.map((g) => g.id), ["ok-slash"]);
  const g1 = store.grants[0]!;
  assert.deepEqual(g1.paths, ["/data/media", "/"]);
  const fp1 = g1.fingerprint;

  // Change paths -> fingerprint rotates
  files["/g.json"] = JSON.stringify([
    { id: "ok-slash", tokenFile: "/tok", resources: ["filedeck://"], tools: ["*"], paths: ["/data/media"] },
  ]);
  const revoked: string[] = [];
  store.onRevoked((ids) => revoked.push(...ids));
  assert.equal(await store.reload(), true);
  const g2 = store.grants[0]!;
  assert.notEqual(g2.fingerprint, fp1);
  assert.deepEqual(revoked, ["ok-slash"]);

  const sc = new Scope(g2);
  assert.equal(sc.allowsPath("/data/media"), true);
  assert.equal(sc.allowsPath("/data/media/a/b"), true);
  assert.equal(sc.allowsPath("/data/media2"), false);
  assert.equal(sc.allowsPath("/data/media/../etc"), false);
  assert.equal(sc.allowsPath("/data/media\0/x"), false);
  assert.equal(sc.allowsPath("data/media"), false);

  const open = new Scope(everything());
  assert.equal(open.allowsPath("/anywhere"), true);
});
