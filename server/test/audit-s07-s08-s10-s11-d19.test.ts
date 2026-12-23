import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createAgent } from "../src/agent.ts";
import { createHub } from "../src/hub.ts";
import { loadConfig } from "../src/config.ts";
import { SizeStore } from "../src/size-store.ts";
import * as ops from "../src/fsops.ts";
import { scanCleanupCandidates } from "../src/cleanup-candidates.ts";

function tmpDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// ---------------------------------------------------------------- S07: growing-file download Content-Length

test("S07: full-file read and download bound stream to stat size and handle empty files", async () => {
  const root = tmpDir("fd-s07-");
  const agent = createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_NODE: "t", FILEDECK_MOUNT_FILL: "off" } as never));
  try {
    // Empty file: Content-Length: 0, empty body
    fs.writeFileSync(path.join(root, "empty.txt"), "");
    const emptyRes = await agent.request("http://localhost/api/fs/read?path=/empty.txt");
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.headers.get("content-length"), "0");
    assert.equal(await emptyRes.text(), "");

    // Growing file: open streams bytes [0, f.size - 1] even if bytes are appended right after open
    const initial = Buffer.alloc(64 * 1024, 0x41); // 64 KiB of 'A'
    const filePath = path.join(root, "growing.bin");
    fs.writeFileSync(filePath, initial);

    const res = await agent.request("http://localhost/api/fs/download?path=/growing.bin");
    assert.equal(res.status, 200);
    const cl = Number(res.headers.get("content-length"));
    assert.equal(cl, initial.length);

    // Append more data before draining the response body
    fs.appendFileSync(filePath, Buffer.alloc(32 * 1024, 0x42));
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, cl, "response body must match Content-Length even when file grows");
    assert.ok(body.every((b) => b === 0x41));
  } finally {
    await agent.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- S08: stored du skips descendants in-memory across pages

test("S08: SizeStore.tree handles 600 child folders with nested subfolders across pages accurately", async () => {
  const root = tmpDir("fd-s08-");
  const N = 600;
  fs.mkdirSync(path.join(root, "big"));
  for (let i = 0; i < N; i++) {
    const sub = path.join(root, "big", `d${String(i).padStart(4, "0")}`, "sub");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "f.txt"), "hello");
  }
  const store = new SizeStore(":memory:", { root, ttlMs: 60_000, maxEntries: 100_000 });
  try {
    await store.scan("/big");
    const t0 = Date.now();
    const { entries, truncated } = await store.tree("/big", 1, false);
    const elapsed = Date.now() - t0;

    assert.equal(truncated, false);
    // 1 top entry (/big) + N direct children (/big/d0000 .. /big/d0599), zero grandchildren
    assert.equal(entries.length, N + 1);
    assert.equal(entries[0]!.path, "/big");
    assert.equal(entries[1]!.path, "/big/d0000");
    assert.equal(entries[N]!.path, `/big/d${String(N - 1).padStart(4, "0")}`);
    assert.equal(entries[1]!.bytes, 5);
    assert.ok(elapsed < 2000, `expected fast batched query, took ${elapsed}ms`);
  } finally {
    await store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- S10: symlink listing parity in listStream

test("S10: listStream resolves relative, absolute, dir, broken and outside-root symlinks identically to list", async () => {
  const root = tmpDir("fd-s10-");
  try {
    fs.mkdirSync(path.join(root, "dir"));
    fs.mkdirSync(path.join(root, "target-dir"));
    fs.writeFileSync(path.join(root, "target-file.txt"), "hello");
    fs.symlinkSync("../target-dir", path.join(root, "dir", "rel-dir"));
    fs.symlinkSync("../target-file.txt", path.join(root, "dir", "rel-file"));
    fs.symlinkSync("/target-dir", path.join(root, "dir", "abs-dir"));
    fs.symlinkSync("../does-not-exist", path.join(root, "dir", "broken"));

    const plain = await ops.list(root, "/dir", true);
    const streamed: ops.Entry[] = [];
    for await (const batch of ops.listStream(root, "/dir", true)) {
      if ("entries" in batch) streamed.push(...batch.entries);
    }

    const byName = (arr: ops.Entry[]) =>
      Object.fromEntries(arr.map((e) => [e.name, { type: e.type, target: e.target, linkDir: e.linkDir, broken: e.broken }]));

    assert.deepEqual(byName(streamed), byName(plain.entries));
    const map = byName(streamed);
    assert.equal(map["rel-dir"]!.linkDir, true);
    assert.equal(map["rel-dir"]!.target, "../target-dir");
    assert.equal(map["rel-file"]!.linkDir, false);
    assert.equal(map["rel-file"]!.target, "../target-file.txt");
    assert.equal(map["abs-dir"]!.linkDir, true);
    assert.equal(map["abs-dir"]!.target, "/target-dir");
    assert.equal(map["broken"]!.broken, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- S11: scan queue ordering

test("S11: queued size scans start in creation order when concurrency is 1", async () => {
  const root = tmpDir("fd-s11-");
  for (const name of ["a", "b", "c"]) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(dir, `f${i}`), "x".repeat(64));
  }
  const agent = createAgent(
    loadConfig({
      FILEDECK_ROOT: root,
      FILEDECK_NODE: "t",
      FILEDECK_INDEX_DIR: path.join(root, "state"),
      FILEDECK_SIZE_CONCURRENCY: "1",
      FILEDECK_MOUNT_FILL: "off",
    } as never),
  );
  try {
    const post = async (p: string) => {
      const r = await agent.request("http://localhost/api/jobs/size", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: p }),
      });
      assert.equal(r.status, 202);
      return (await r.json()) as { id: string };
    };
    const j1 = await post("/a");
    const j2 = await post("/b");
    const j3 = await post("/c");
    // Poll until all three finish
    const deadline = Date.now() + 15_000;
    const finished: Record<string, { startedAt?: number; finishedAt?: number; state: string }> = {};
    while (Date.now() < deadline && Object.keys(finished).length < 3) {
      for (const j of [j1, j2, j3]) {
        if (finished[j.id]) continue;
        const r = await agent.request(`http://localhost/api/jobs/${j.id}`);
        const d = (await r.json()) as { state: string; startedAt?: number; finishedAt?: number };
        if (d.state === "done" || d.state === "error") finished[j.id] = d;
      }
      if (Object.keys(finished).length < 3) await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(Object.keys(finished).length, 3, "all three scans should complete");
    assert.equal(finished[j1.id]!.state, "done");
    assert.equal(finished[j2.id]!.state, "done");
    assert.equal(finished[j3.id]!.state, "done");
    assert.ok((finished[j1.id]!.startedAt ?? 0) <= (finished[j2.id]!.startedAt ?? 0), "j1 started before or with j2");
    assert.ok((finished[j2.id]!.startedAt ?? 0) <= (finished[j3.id]!.startedAt ?? 0), "j2 started before or with j3");
  } finally {
    await agent.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- D19: server-side Cleanup API & candidates

test("D19: scanCleanupCandidates finds safe caches and old downloads, respects minBytes and grants", async () => {
  const root = tmpDir("fd-d19-scan-");
  try {
    fs.mkdirSync(path.join(root, ".cache", "big-app"), { recursive: true });
    fs.mkdirSync(path.join(root, ".cache", "tiny-app"), { recursive: true });
    fs.mkdirSync(path.join(root, "Downloads"), { recursive: true });

    // 10 MiB sparse file in .cache/big-app
    const bigCache = path.join(root, ".cache", "big-app", "data.bin");
    await fsp.writeFile(bigCache, "");
    await fsp.truncate(bigCache, 10 * 1024 * 1024);

    // 1 KiB file in .cache/tiny-app (below 8 MiB threshold)
    fs.writeFileSync(path.join(root, ".cache", "tiny-app", "small.bin"), "x".repeat(1024));

    // Old download (120 days old, 9 MiB) vs recent download (1 day old, 9 MiB)
    const oldDl = path.join(root, "Downloads", "old.iso");
    await fsp.writeFile(oldDl, "");
    await fsp.truncate(oldDl, 9 * 1024 * 1024);
    const oldTime = new Date(Date.now() - 120 * 86_400_000);
    await fsp.utimes(oldDl, oldTime, oldTime);

    const newDl = path.join(root, "Downloads", "new.iso");
    await fsp.writeFile(newDl, "");
    await fsp.truncate(newDl, 9 * 1024 * 1024);

    const groups = await scanCleanupCandidates(root, { homes: ["/"] });
    const byId = Object.fromEntries(groups.map((g) => [g.id, g]));
    assert.ok(byId["cache-linux"], "cache-linux group present");
    assert.equal(byId["cache-linux"]!.items.length, 1);
    assert.equal(byId["cache-linux"]!.items[0]!.path, "/.cache/big-app");
    assert.ok(byId["cache-linux"]!.items[0]!.bytes >= 10 * 1024 * 1024);

    assert.ok(byId["downloads"], "downloads group present");
    assert.equal(byId["downloads"]!.items.length, 1);
    assert.equal(byId["downloads"]!.items[0]!.path, "/Downloads/old.iso");

    // Virtual account granted only /Downloads must not see /.cache
    const scoped = await scanCleanupCandidates(root, { homes: ["/"], grants: [{ path: "/Downloads", write: true }] });
    assert.deepEqual(
      scoped.map((g) => g.id),
      ["downloads"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("D19: hub cleanup routes enforce auth, node access, read-only, view-as, and accept desktop trash payload", async () => {
  const tmp = tmpDir("fd-d19-hub-");
  const agentRoot = path.join(tmp, "agent");
  fs.mkdirSync(path.join(agentRoot, ".cache", "stale"), { recursive: true });
  const bigFile = path.join(agentRoot, ".cache", "stale", "blob.bin");
  await fsp.writeFile(bigFile, "");
  await fsp.truncate(bigFile, 9 * 1024 * 1024);
  fs.writeFileSync(path.join(tmp, "index.html"), "<!doctype html><title>t</title>");

  const agent = createAgent(
    loadConfig({
      FILEDECK_ROOT: agentRoot,
      FILEDECK_NODE: "n1",
      FILEDECK_AGENT_TOKEN: "tok-d19",
      FILEDECK_MOUNT_FILL: "off",
    } as never),
  );
  const srv = await new Promise<ReturnType<typeof serve>>((res) => {
    const s = serve({ fetch: agent.fetch, port: 0 }, () => res(s));
  });
  const agentUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  const hub = createHub(
    loadConfig({
      FILEDECK_MODE: "hub",
      FILEDECK_AUTH: "on",
      FILEDECK_AGENT_TOKEN: "tok-d19",
      FILEDECK_STATIC: tmp,
      FILEDECK_ADMINS: "alice",
      NODES: `n1=${agentUrl}`,
      FILEDECK_AUTH_FILE: path.join(tmp, "auth.db"),
      FILEDECK_DIFF_DIR: path.join(tmp, "diff"),
    } as never),
    undefined,
    () => {},
    { agentsConfirm: true },
  );
  const peer = { incoming: { socket: { remoteAddress: "127.0.0.1", encrypted: false } } };
  try {
    hub.auth!.accounts.create({
      name: "has-n1",
      password: "pw-has-n1-1234",
      admin: false,
      nodes: { n1: { runAs: "guest", grants: [{ path: "/", write: true }] } },
    });
    hub.auth!.accounts.create({
      name: "no-n1",
      password: "pw-no-n1-1234",
      admin: false,
      nodes: {},
    });

    const cookie = (kind: "sys" | "virt", name: string) => `__Host-filedeck=${hub.auth!.sessions.create(kind, name)}`;
    const call = (c: string | null, p: string, init: RequestInit = {}) =>
      hub.request(
        "http://localhost" + p,
        { ...init, headers: { ...(init.headers as Record<string, string>), ...(c ? { cookie: c } : {}) } },
        peer as never,
      );

    // 1. Unauthenticated requests are rejected with 401
    assert.equal((await call(null, "/api/cleanup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ node: "n1", paths: ["/.cache/stale"] }) })).status, 401);
    assert.equal((await call(null, "/api/nodes/n1/api/v1/mac/cleanup-candidates")).status, 401);

    // 2. Account without node access is rejected with 403
    const noAccess = cookie("virt", "no-n1");
    assert.equal((await call(noAccess, "/api/nodes/n1/api/v1/mac/cleanup-candidates")).status, 403);
    assert.equal(
      (await call(noAccess, "/api/cleanup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ node: "n1", paths: ["/.cache/stale"] }) })).status,
      403,
    );
    assert.equal(
      (await call(noAccess, "/api/ops/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "trash", node: "n1", paths: ["/.cache/stale"] }) })).status,
      403,
    );

    // 3. Invalid payloads are rejected with 400
    const allowed = cookie("virt", "has-n1");
    assert.equal(
      (await call(allowed, "/api/cleanup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ node: "n1", paths: [] }) })).status,
      400,
    );
    assert.equal(
      (await call(allowed, "/api/cleanup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ node: "n1", paths: ["/"] }) })).status,
      400,
    );
    assert.equal(
      (await call(allowed, "/api/ops/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "trash", node: "n1", paths: ["relative/path"] }) })).status,
      400,
    );

    // 4. Authorised caller can list cleanup candidates
    const candRes = await call(allowed, "/api/nodes/n1/api/v1/mac/cleanup-candidates");
    assert.equal(candRes.status, 200, await candRes.clone().text());
    const groups = (await candRes.json()) as Array<{ id: string; items: Array<{ path: string; bytes: number }> }>;
    assert.ok(groups.some((g) => g.id === "cache-linux" && g.items.some((i) => i.path === "/.cache/stale")));

    // 5. View-as admin cannot read cleanup candidates or invoke POST /api/cleanup
    const admin = cookie("sys", "alice");
    assert.equal(
      (await call(admin, "/api/nodes/n1/api/v1/mac/cleanup-candidates", { headers: { "x-filedeck-view-as": "virt:has-n1" } })).status,
      403,
    );
    assert.equal(
      (await call(admin, "/api/cleanup", { method: "POST", headers: { "content-type": "application/json", "x-filedeck-view-as": "virt:has-n1" }, body: JSON.stringify({ node: "n1", paths: ["/.cache/stale"] }) })).status,
      403,
    );

    // 6. Authorised caller can queue desktop-format trash job via POST /api/ops/jobs AND via POST /api/cleanup
    const opsJobRes = await call(allowed, "/api/ops/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "trash", node: "n1", paths: ["/.cache/stale"] }),
    });
    assert.equal(opsJobRes.status, 202, await opsJobRes.clone().text());
    const opsJob = (await opsJobRes.json()) as { id: string; state: string; op: string };
    assert.ok(opsJob.id);
    assert.equal(opsJob.op, "trash");

    const cleanupRes = await call(allowed, "/api/cleanup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node: "n1", paths: ["/.cache/stale"] }),
    });
    assert.equal(cleanupRes.status, 202, await cleanupRes.clone().text());
    const cleanupJob = (await cleanupRes.json()) as { id: string; state: string; op: string };
    assert.ok(cleanupJob.id);
    assert.equal(cleanupJob.op, "trash");
  } finally {
    await hub.close();
    srv.close();
    (srv as unknown as { closeAllConnections?(): void }).closeAllConnections?.();
    await agent.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
