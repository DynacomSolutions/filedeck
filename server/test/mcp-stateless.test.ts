import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createAgent } from "../src/agent.ts";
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
  assert.equal(init.json?.result?.capabilities?.tools?.listChanged, undefined);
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

// ---- Security review regression tests (H1-H3, M1-M4, L1-L2) ----

test("H1: symlink inside grant.paths pointing outside is denied on filedeck_list, filedeck_stat, filedeck_du (real agent)", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-mcp-h1-")));
  fs.mkdirSync(path.join(tmp, "data/media/sub"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "secret"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "data/media/ok.txt"), "ok");
  fs.writeFileSync(path.join(tmp, "secret/payroll.txt"), "top-secret");
  // Symlink inside /data/media pointing to /secret (relative) and /secret/payroll.txt (absolute)
  fs.symlinkSync("../../secret", path.join(tmp, "data/media/link-dir"));
  fs.symlinkSync("/secret/payroll.txt", path.join(tmp, "data/media/link-file"));
  // Symlink inside /data/media pointing to another path inside /data/media (allowed)
  fs.symlinkSync("sub", path.join(tmp, "data/media/link-inside"));

  const agent = createAgent(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "n", FILEDECK_EVENTS_JOURNAL_BYTES: "0" } as never));
  const agentSrv = await new Promise<ReturnType<typeof serve>>((res) => {
    const s = serve({ fetch: agent.fetch, port: 0, hostname: "127.0.0.1" }, () => res(s));
  });
  const agentUrl = `http://127.0.0.1:${(agentSrv.address() as AddressInfo).port}`;
  t.after(async () => {
    await (agent as unknown as { close(): Promise<void> }).close().catch(() => undefined);
    agentSrv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const mediaToken = "mcp-h1-token-" + "1".repeat(24);
  const b = await boot({
    agentUrl,
    env: statelessEnv,
    grants: [
      {
        id: "media",
        token: mediaToken,
        resources: ["filedeck://nodes/n/"],
        tools: ["filedeck_du", "filedeck_list", "filedeck_stat"],
        paths: ["/data/media"],
      },
    ],
  });
  t.after(() => b.close());

  // Allowed real path & in-scope symlink succeed
  const okList = await rpc(b.url, mediaToken, 1, "tools/call", { name: "filedeck_list", arguments: { node: "n", path: "/data/media" } });
  assert.equal(okList.json?.result?.isError, undefined);
  const okInside = await rpc(b.url, mediaToken, 2, "tools/call", { name: "filedeck_list", arguments: { node: "n", path: "/data/media/link-inside" } });
  assert.equal(okInside.json?.result?.isError, undefined);

  // Escaping symlink denied on filedeck_list, filedeck_stat, filedeck_du (direct and nested child)
  for (const [id, name, p] of [
    [3, "filedeck_list", "/data/media/link-dir"],
    [4, "filedeck_stat", "/data/media/link-dir"],
    [5, "filedeck_stat", "/data/media/link-dir/payroll.txt"],
    [6, "filedeck_stat", "/data/media/link-file"],
    [7, "filedeck_du", "/data/media/link-dir"],
    [8, "filedeck_list", "/data/media/link-dir/nonexistent"],
  ] as const) {
    const res = await rpc(b.url, mediaToken, id, "tools/call", { name, arguments: { node: "n", path: p } });
    assert.equal(res.res.status, 200, `${name} ${p}`);
    assert.equal(res.json?.result?.isError, true, `${name} ${p} must be denied`);
    assert.match(JSON.stringify(res.json?.result), /forbidden/i, `${name} ${p} must say forbidden`);
    assert.doesNotMatch(JSON.stringify(res.json?.result), /payroll/, `${name} ${p} must not leak secret names`);
  }
});

test("H2: grant with paths default-denies non-path-aware tools and node status/scans/jobs resources", async (t) => {
  const token = "mcp-h2-token-" + "2".repeat(24);
  const b = await boot({
    env: statelessEnv,
    grants: [
      {
        id: "scoped",
        token,
        resources: ["filedeck://"],
        tools: ["*"],
        paths: ["/data/media"],
      },
    ],
  });
  t.after(() => b.close());
  b.agent.state.jobs.push({ id: "job-secret", kind: "size", title: "Folder size: /srv/payroll", state: "done", origin: "cli", progress: { entries: 1 }, createdAt: 1 });

  const tools = await rpc(b.url, token, 1, "tools/list");
  const names = (tools.json?.result?.tools as { name: string }[]).map((x) => x.name).sort();
  assert.deepEqual(names, ["filedeck_change_events", "filedeck_du", "filedeck_list", "filedeck_nodes", "filedeck_stat"]);

  for (const [idx, toolName] of [
    [2, "filedeck_scan_status"],
    [3, "filedeck_node_status"],
    [4, "filedeck_jobs_list"],
    [5, "filedeck_job_get"],
    [6, "filedeck_storage_groups"],
    [7, "filedeck_disk_pressure"],
    [8, "filedeck_disk_pressure_nodes"],
    [9, "filedeck_pressure_levels"],
    [10, "filedeck_disk_verify_list"],
    [11, "filedeck_disk_verify_get"],
  ] as const) {
    const r = await rpc(b.url, token, idx, "tools/call", { name: toolName, arguments: toolName === "filedeck_job_get" ? { id: "job-secret" } : { node: "n" } });
    assert.equal(r.json?.result?.isError, true, `${toolName} must be denied`);
  }

  // Resources: only filedeck://nodes is listed; templates list is empty; status/scans/jobs/hub/jobs/job reads fail
  const resList = await rpc(b.url, token, 12, "resources/list");
  assert.deepEqual((resList.json?.result?.resources as { uri: string }[]).map((r) => r.uri), ["filedeck://nodes"]);
  const tmplList = await rpc(b.url, token, 13, "resources/templates/list");
  assert.deepEqual(tmplList.json?.result?.resourceTemplates, []);

  for (const [idx, uri] of [
    [14, "filedeck://nodes/n/status"],
    [15, "filedeck://nodes/n/scans"],
    [16, "filedeck://nodes/n/jobs"],
    [17, "filedeck://hub/jobs"],
    [18, "filedeck://jobs/job-secret"],
  ] as const) {
    const r = await rpc(b.url, token, idx, "resources/read", { uri });
    assert.ok(r.json?.error, `${uri} read must be rejected`);
  }

  // filedeck_nodes and filedeck://nodes still work
  const nodes = await rpc(b.url, token, 19, "tools/call", { name: "filedeck_nodes", arguments: {} });
  assert.equal(nodes.json?.result?.isError, undefined);
  const nodesRes = await rpc(b.url, token, 20, "resources/read", { uri: "filedeck://nodes" });
  assert.equal(nodesRes.json?.error, undefined);
});

test("H3: Helm chart rejects empty, null, relative, and traversal grant paths", () => {
  const chartDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../k8s");
  const baseValues = {
    hub: {
      mcp: {
        enabled: true,
        tls: { secretName: "mcp-tls" },
        grants: [
          {
            id: "g1",
            tokenSecret: { name: "mcp-g1", key: "token" },
            resources: ["filedeck://nodes/local/"],
            tools: ["filedeck_list"],
          },
        ],
      },
    },
  };
  const render = (pathsVal: unknown) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-helm-h3-"));
    try {
      const vals = structuredClone(baseValues) as any;
      if (pathsVal !== undefined) vals.hub.mcp.grants[0].paths = pathsVal;
      const vf = path.join(dir, "values.json");
      fs.writeFileSync(vf, JSON.stringify(vals));
      return execFileSync("helm", ["template", "fd", chartDir, "-f", vf], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  // Valid paths renders and includes paths in ConfigMap (YAML double-quoted JSON string escapes quotes)
  const okYaml = render(["/data/media"]);
  assert.match(okYaml, /\\"paths\\":\[\\"\/data\/media\\"\]/);

  // Invalid paths MUST fail Helm template rendering
  for (const bad of [[], null, ["../x"], ["/data/../etc"], ["rel"], ["/data/./x"], [""]]) {
    assert.throws(() => render(bad), `expected helm template to fail for paths=${JSON.stringify(bad)}`);
  }
});

test("M1: slow held request body is rejected with 401 after token revocation", async (t) => {
  const token = "mcp-m1-token-" + "3".repeat(24);
  const b = await boot({
    env: statelessEnv,
    grants: [everything({ id: "m1", token })],
  });
  t.after(() => b.close());

  const url = new URL(b.url);
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  const sock = net.connect(Number(url.port), url.hostname);
  t.after(() => sock.destroy());
  await new Promise<void>((r) => sock.once("connect", () => r()));

  // Send headers and first half of body so server enters readBody() after initial auth
  const head =
    `POST /mcp HTTP/1.1\r\n` +
    `host: ${url.host}\r\n` +
    `authorization: Bearer ${token}\r\n` +
    `content-type: application/json\r\n` +
    `accept: application/json, text/event-stream\r\n` +
    `content-length: ${Buffer.byteLength(payload)}\r\n\r\n`;
  sock.write(head + payload.slice(0, 10));
  await sleep(60);

  // Revoke token while request body is still in flight
  b.setGrants([]);
  await sleep(100);

  // Finish sending body -> must get 401 after recheckGrant
  const response = new Promise<string>((resolve) => {
    let data = "";
    sock.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.includes("\r\n\r\n")) resolve(data);
    });
  });
  sock.write(payload.slice(10));
  const raw = await response;
  assert.match(raw, /^HTTP\/1\.1 401 /);
});

test("M2: maxBacklog cuts slow reader in stateless mode", async (t) => {
  const b = await boot({ env: statelessEnv, mcp: { maxBacklog: 64 * 1024, writeStallMs: 1000 } });
  t.after(() => b.close());
  // Produce a large JSON response (~20 MB) that exceeds kernel socket buffer + maxBacklog
  const pad = "x".repeat(100_000);
  b.agent.state.jobs = Array.from({ length: 200 }, (_, i) => ({
    id: `j-${i}`,
    kind: "size",
    title: pad,
    state: "done",
    origin: "cli",
    progress: { entries: 1 },
    createdAt: i,
  }));

  const url = new URL(b.url);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "filedeck_jobs_list", arguments: { limit: 200 } } });
  const sock = net.connect(Number(url.port), url.hostname);
  t.after(() => sock.destroy());
  let closed = false;
  sock.once("close", () => (closed = true));
  await new Promise<void>((r) => sock.once("connect", () => r()));
  sock.on("data", () => sock.pause());
  sock.on("error", () => undefined);
  sock.write(
    `POST /mcp HTTP/1.1\r\n` +
    `host: ${url.host}\r\n` +
    `authorization: Bearer ${b.token}\r\n` +
    `content-type: application/json\r\n` +
    `accept: application/json, text/event-stream\r\n` +
    `content-length: ${Buffer.byteLength(body)}\r\n\r\n` +
    body,
  );

  const metrics = async () => (await b.hub.metrics.request("/metrics")).text();
  for (const t0 = Date.now(); !(await metrics()).includes('filedeck_mcp_errors_total{grant="all",kind="slow"} 1') && Date.now() - t0 < 8000; ) await sleep(50);
  assert.match(await metrics(), /filedeck_mcp_errors_total\{grant="all",kind="slow"\} 1/);
  // Drain the client socket so it observes the server-side reset/EOF cleanly
  sock.removeAllListeners("data");
  sock.on("data", () => undefined);
  sock.resume();
  await until(() => closed, 6000);
  await Promise.race([b.mcp.drain(), sleep(4000).then(() => assert.fail("drain blocked after slow stateless reader"))]);
});

test("M3: cancelled call in stateless batch is rejected and never blocks drain()", async (t) => {
  const b = await boot({ env: statelessEnv });
  t.after(() => b.close());

  const batch = [
    { jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "filedeck_nodes", arguments: {} } },
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42 } },
  ];
  const res = await postRpc(b.url, b.token, batch);
  assert.equal(res.status, 400);

  const metrics = await (await b.hub.metrics.request("/metrics")).text();
  assert.match(metrics, /filedeck_mcp_inflight_requests 0/);
  await Promise.race([b.mcp.drain(), sleep(2000).then(() => assert.fail("drain blocked by cancelled stateless batch"))]);
});

test("M4: filedeck_change_events redacts outside move endpoints and excludes sibling prefix", async (t) => {
  const token = "mcp-m4-token-" + "4".repeat(24);
  const b = await boot({
    env: statelessEnv,
    grants: [
      {
        id: "m4",
        token,
        resources: ["filedeck://nodes/n/"],
        tools: ["filedeck_change_events"],
        paths: ["/data/media"],
      },
    ],
  });
  t.after(() => b.close());
  b.agent.state.changes = [
    // Allowed create
    { cursor: "n:e1:1", kind: "create", path: "/data/media/ok.txt", type: "file" },
    // Sibling prefix outside scope -> dropped
    { cursor: "n:e1:2", kind: "create", path: "/data/media2/secret.txt", type: "file" },
    // Move INTO scope from outside -> `from` and `fromLabels` redacted
    { cursor: "n:e1:3", kind: "move", path: "/data/media/arrived.txt", from: "/srv/payroll/salary.csv", fromLabels: { dept: "hr" }, labels: { area: "media" }, type: "file" },
    // Move OUT OF scope -> converted to `delete` at `from`, destination path/labels hidden
    { cursor: "n:e1:4", kind: "move", path: "/srv/payroll/leaked.csv", from: "/data/media/gone.txt", fromLabels: { area: "media" }, labels: { dept: "hr" }, type: "file" },
    // Move entirely inside scope -> both ends kept
    { cursor: "n:e1:5", kind: "move", path: "/data/media/b.txt", from: "/data/media/a.txt", type: "file" },
    // Move entirely outside scope -> dropped
    { cursor: "n:e1:6", kind: "move", path: "/srv/other/b", from: "/srv/other/a", type: "file" },
  ];

  const ev = await rpc(b.url, token, 1, "tools/call", { name: "filedeck_change_events", arguments: { node: "n", idleMs: 80, maxMs: 250 } });
  assert.equal(ev.json?.result?.isError, undefined);
  const events = ev.json?.result?.structuredContent?.events as Record<string, unknown>[];
  assert.equal(events.length, 4);
  assert.equal(events[0]?.path, "/data/media/ok.txt");
  assert.equal(events[1]?.kind, "move");
  assert.equal(events[1]?.path, "/data/media/arrived.txt");
  assert.equal("from" in events[1]!, false);
  assert.equal("fromLabels" in events[1]!, false);
  assert.equal(events[2]?.kind, "delete");
  assert.equal(events[2]?.path, "/data/media/gone.txt");
  assert.equal("from" in events[2]!, false);
  assert.deepEqual(events[2]?.labels, { area: "media" });
  assert.equal(events[3]?.kind, "move");
  assert.equal(events[3]?.path, "/data/media/b.txt");
  assert.equal(events[3]?.from, "/data/media/a.txt");
  assert.doesNotMatch(JSON.stringify(events), /payroll|media2|other/);
});

test("L1: stateless mode enforces per-grant and global concurrency limits with 503 Retry-After: 1", async (t) => {
  const b = await boot({
    env: { ...statelessEnv, FILEDECK_MCP_SESSIONS_PER_GRANT: "1" },
  });
  t.after(() => b.close());
  b.agent.state.stored.add("/data/media");

  let release!: () => void;
  b.agent.state.hold.set("/api/du", new Promise<void>((r) => { release = r; }));

  const first = rpc(b.url, b.token, 1, "tools/call", { name: "filedeck_du", arguments: { node: "n", path: "/data/media" } });
  await until(() => (b.agent.state.hits.get("/api/du") ?? 0) >= 1);

  const second = await rpc(b.url, b.token, 2, "ping");
  assert.equal(second.res.status, 503);
  assert.equal(second.res.headers.get("retry-after"), "1");

  release();
  const ok = await first;
  assert.equal(ok.res.status, 200);

  // Slot is released once first request finishes
  const third = await rpc(b.url, b.token, 3, "ping");
  assert.equal(third.res.status, 200);
});
