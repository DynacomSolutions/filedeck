import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { createHub } from "./hub-fixture.ts";
import { GrantStore } from "../src/mcp/grants.ts";
import { isScanDenied, parsePathList } from "../src/readonly.ts";
import { APP_VERSION } from "../src/version.ts";

test("GrantStore: start() + same-turn folder replacement + refresh() deterministically loads new token", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-grants-det-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 20; i++) {
    const dir = path.join(root, `run-${i}`);
    fs.mkdirSync(dir);
    const tokA = `a-token-${String(i).padStart(2, "0")}-${"a".repeat(20)}`;
    const tokB = `b-token-${String(i).padStart(2, "0")}-${"b".repeat(20)}`;
    const writeGrants = (d: string) => {
      const f = path.join(d, "grants.json");
      fs.writeFileSync(f, JSON.stringify([{ id: "g", tokenFile: path.join(d, "token"), resources: ["filedeck://"], tools: ["*"] }]));
      return f;
    };
    fs.writeFileSync(path.join(dir, "token"), tokA);
    const store = new GrantStore({ file: writeGrants(dir), log: () => undefined });
    await store.reload();
    store.start();
    assert.ok(store.match(tokA));
    fs.renameSync(dir, `${dir}.old`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "token"), tokB);
    writeGrants(dir);
    await store.refresh();
    assert.equal(store.match(tokA), undefined, `iter ${i}: old token refused`);
    assert.ok(store.match(tokB), `iter ${i}: new token accepted`);
    store.stop();
  }
});

test("hub exports heap metrics and both hub and agent report version on /api/info", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-info-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const hubCfg = loadConfig({ FILEDECK_MODE: "hub", NODES: "", FILEDECK_STATIC: dir });
  const hub = createHub(hubCfg);
  t.after(() => hub.close());

  const metricsRes = await hub.metrics.request("/metrics");
  assert.equal(metricsRes.status, 200);
  const metrics = await metricsRes.text();
  assert.match(metrics, /filedeck_process_heap_used_bytes \d+/);
  assert.match(metrics, /filedeck_process_heap_limit_bytes \d+/);
  assert.match(metrics, /filedeck_process_heap_used_percent [0-9.]+/);

  const hubInfoRes = await hub.request("/api/info");
  assert.equal(hubInfoRes.status, 200);
  const hubInfo = (await hubInfoRes.json()) as { mode: string; version: string };
  assert.equal(hubInfo.mode, "hub");
  assert.equal(hubInfo.version, APP_VERSION);
  assert.notEqual(hubInfo.version, "unknown");

  const agentCfg = loadConfig({ FILEDECK_MODE: "agent", FILEDECK_ROOT: dir, FILEDECK_NODE: "testnode", FILEDECK_INDEX_DIR: "" });
  const agent = createAgent(agentCfg);
  t.after(() => (agent as unknown as { close?: () => Promise<void> }).close?.());

  const agentInfoRes = await agent.request("/api/info");
  assert.equal(agentInfoRes.status, 200);
  const agentInfo = (await agentInfoRes.json()) as { node: string; version: string };
  assert.equal(agentInfo.node, "testnode");
  assert.equal(agentInfo.version, APP_VERSION);
});

test("FILEDECK_SCAN_DENY refuses live du and size scans of denied paths and ancestors while allowing cachedOnly and descendants", async (t) => {
  assert.deepEqual(parsePathList("/, /var/lib/", "FILEDECK_SCAN_DENY"), ["/", "/var/lib"]);
  assert.equal(isScanDenied(["/"], "/"), true);
  assert.equal(isScanDenied(["/"], "/home"), false);
  assert.equal(isScanDenied(["/var/lib"], "/"), true);
  assert.equal(isScanDenied(["/var/lib"], "/var"), true);
  assert.equal(isScanDenied(["/var/lib"], "/var/lib"), true);
  assert.equal(isScanDenied(["/var/lib"], "/var/lib/kubelet"), false);
  assert.equal(isScanDenied(["/var/lib"], "/home"), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-scan-deny-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
  fs.writeFileSync(path.join(dir, "sub", "f.txt"), "hello");

  const cfg = loadConfig({
    FILEDECK_MODE: "agent",
    FILEDECK_ROOT: dir,
    FILEDECK_NODE: "hq0",
    FILEDECK_INDEX_DIR: "",
    FILEDECK_SCAN_DENY: "/",
  });
  const agent = createAgent(cfg);
  t.after(() => (agent as unknown as { close?: () => Promise<void> }).close?.());

  // Live du on / is refused (403)
  const duRoot = await agent.request("/api/du?path=/");
  assert.equal(duRoot.status, 403);

  // cachedOnly=1 on / stays allowed (204 when nothing stored yet)
  const duCached = await agent.request("/api/du?path=/&cachedOnly=1");
  assert.equal(duCached.status, 204);

  // POST /api/jobs/size on / is refused (403)
  const sizeRoot = await agent.request("/api/jobs/size", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "/" }),
  });
  assert.equal(sizeRoot.status, 403);

  // Subfolder /sub is allowed
  const duSub = await agent.request("/api/du?path=/sub");
  assert.equal(duSub.status, 200);
});
