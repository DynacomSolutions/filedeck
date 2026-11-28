import assert from "node:assert/strict";
import { contractTest } from "./agent-under-test.ts";
import { Stream, is, sleep, status, withWatchedAgent, write } from "./watch-support.ts";
import { getJson, withAgent } from "./fs-fixture.ts";

// The HTTP form of test/node-status.test.ts: what the node reports about its stored sizes, its watcher and its journal, without starting work.

contractTest("without a watcher the report says so: stored roots are missing, every mount is unwatched, and the fields are the same", () =>
  withAgent({ setup: (root) => write(root, "t/f", "abc"), prefix: "fd-status-", env: { FILEDECK_WATCH: "off" } }, async (app) => {
    const anon = await app.anon("/api/node-status");
    assert.equal(anon.status, 401);
    await anon.body?.cancel();
    const first = await getJson(app, "/api/du?path=/&depth=0");
    assert.equal(first.status, 200);
    const r = await app.request("/api/node-status");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const st = await r.json();
    assert.deepEqual(Object.keys(st), ["sampledAt", "sizeStore", "roots", "watcher", "journal"]);
    assert.equal(st.sizeStore.damaged, false);
    assert.equal(st.roots[0].path, "/");
    assert.equal(st.roots[0].fullScan, true);
    assert.equal(typeof st.roots[0].scannedAt, "number");
    assert.ok(["stale", "current"].includes(st.roots[0].state));
    assert.deepEqual(Object.keys(st.watcher), ["kind", "running", "ready", "mounts", "watched", "covered", "unsupported", "aliases", "unwatched", "excluded", "backlog", "lostEvents", "unresolved", "unwatchedPaths", "coverage"]);
    assert.equal(st.watcher.running, false);
    assert.equal(st.watcher.ready, false);
    assert.ok(st.watcher.coverage.every((c: { state: string }) => c.state === "unwatched"));
    assert.deepEqual(Object.keys(st.journal), ["serving", "epoch", "oldestCursor", "newestCursor", "oldestAgeMs", "bytes", "subscribers", "lagMs", "overflows", "dropped"]);
    assert.deepEqual(st.journal.subscribers, { socket: 0, http: 0, internal: 0 });
    assert.equal(st.journal.overflows, 0);
  }),
);

contractTest("node-status needs the token, is never cached by a client, and has the fields of the report", async () => {
  await withWatchedAgent({}, async ({ app }) => {
    const anon = await app.anon("/api/node-status");
    assert.equal(anon.status, 401);
    await anon.body?.cancel();
    const r = await app.request("/api/node-status");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const st = await r.json();
    assert.deepEqual(Object.keys(st), ["sampledAt", "sizeStore", "roots", "watcher", "journal"]);
    assert.equal(typeof st.sampledAt, "number");
    assert.deepEqual(Object.keys(st.sizeStore), ["available", "damaged"]);
    assert.deepEqual(Object.keys(st.watcher), ["kind", "running", "ready", "mounts", "watched", "covered", "unsupported", "aliases", "unwatched", "excluded", "backlog", "lostEvents", "unresolved", "unwatchedPaths", "coverage"]);
    assert.ok(["native", "fanotify"].includes(st.watcher.kind));
    assert.equal(st.watcher.running, true);
    assert.equal(st.watcher.ready, true);
    assert.ok(Array.isArray(st.watcher.coverage));
    for (const c of st.watcher.coverage) assert.ok(["watched", "unwatched", "unknown"].includes(c.state));
    assert.deepEqual(Object.keys(st.journal), ["serving", "epoch", "oldestCursor", "newestCursor", "oldestAgeMs", "bytes", "subscribers", "lagMs", "overflows", "dropped"]);
    assert.equal(st.journal.serving, true);
    assert.equal(typeof st.journal.epoch, "string");
    assert.deepEqual(Object.keys(st.journal.subscribers), ["socket", "http", "internal"]);
    assert.equal(st.roots[0].path, "/");
  });
});

contractTest("the report shows a stored root and the journal cursors, and asking for it starts no job", async () => {
  await withWatchedAgent({ setup: (root) => write(root, "t/f", "abc") }, async ({ app, root }) => {
    const before = await status(app);
    assert.equal(before.roots[0]!.state, "missing");
    assert.equal(before.roots[0]!.scannedAt, null);
    assert.equal(before.roots[0]!.fullScan, false);
    const du = await app.request("/api/du?path=/&depth=0");
    assert.equal(du.status, 200);
    await du.body?.cancel();
    const jobs = async () => ((await (await app.request("/api/jobs")).json()) as { jobs: unknown[] }).jobs.length;
    const n = await jobs();
    // the report is kept for a few seconds: wait for a new sample
    let st = await status(app);
    for (let i = 0; i < 120 && st.roots[0]!.state === "missing"; i++) {
      await sleep(100);
      st = await status(app);
    }
    assert.notEqual(st.roots[0]!.state, "missing");
    assert.equal(st.roots[0]!.fullScan, true);
    assert.equal(typeof st.roots[0]!.scannedAt, "number");
    assert.equal(await jobs(), n, "no job was started by the report");

    const s = await Stream.open(app);
    try {
      write(root, "t/new");
      await s.waitFor(is("create", "/t/new"));
      // (the report is kept for ten seconds: wait for a new sample)
      let after = await status(app);
      for (let i = 0; i < 160 && !(after.journal.newestCursor && after.journal.subscribers.http >= 1); i++) {
        await sleep(100);
        after = await status(app);
      }
      assert.match(after.journal.newestCursor!, /^w1:/);
      assert.match(after.journal.oldestCursor!, /^w1:/);
      assert.ok(after.journal.subscribers.http >= 1, "the open stream is counted");
    } finally {
      await s.close();
    }
  });
});
