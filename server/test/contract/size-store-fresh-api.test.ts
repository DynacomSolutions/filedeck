import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { contractTest } from "./agent-under-test.ts";
import { sleep, withWatchedAgent, write } from "./watch-support.ts";

// The HTTP form of the watcher cases of test/size-store-fresh-api.test.ts: a tree that the watcher keeps current and a clean walk has
// validated is answered at once, with no job; a change is applied before the answer is current again. Needs a watcher that covers the
// whole tree (the Rust agent on macOS: a stream at the served folder; the TS agent watches whole volumes, which cover a folder under `/` only).

type Ans = { path: string; cached: boolean; watched: boolean; stale?: boolean; entries: { path: string; bytes: number }[] };
const jobCount = async (app: { request(p: string): Promise<Response> }) => ((await (await app.request("/api/jobs")).json()) as { jobs: unknown[] }).jobs.length;

contractTest("a watched tree whose rows are fresh is answered without a job", async () => {
  await withWatchedAgent({ needCoverage: true, setup: (root) => write(root, "t/sub/f", "abc") }, async ({ app }) => {
    const du = async (q: string) => (await (await app.request("/api/du?" + q)).json()) as Ans;
    // a walk that begins after the watcher was ready validates the tree
    assert.equal((await app.request("/api/du?path=/&depth=0&fresh=1")).status, 200);
    let ans: Ans | undefined;
    for (let i = 0; i < 100; i++) {
      ans = await du("path=/t&depth=1");
      if (ans.watched && !ans.stale) break;
      await sleep(50);
    }
    assert.ok(ans && ans.watched && !ans.stale, "vouched");
    const before = await jobCount(app);
    for (let i = 0; i < 3; i++) {
      const a = await du("path=/t&depth=1");
      assert.deepEqual([a.cached, a.watched, a.stale], [true, true, undefined]);
      assert.equal(a.entries[0]!.bytes, 3);
    }
    assert.equal(await jobCount(app), before, "no job for fresh watched data");
  });
});

contractTest("a change is applied by the watcher: the answer is current again with the new size and no job", async () => {
  await withWatchedAgent({ needCoverage: true, setup: (root) => write(root, "t/a/f", "12345") }, async ({ app, root }) => {
    const du = async (q: string) => (await (await app.request("/api/du?" + q)).json()) as Ans;
    assert.equal((await app.request("/api/du?path=/&depth=0&fresh=1")).status, 200);
    for (let i = 0; i < 100 && (await du("path=/t&depth=0&cachedOnly=1")).stale; i++) await sleep(50);
    const before = await jobCount(app);
    fs.appendFileSync(path.join(root, "t/a/f"), "x".repeat(100));
    write(root, "t/a/g", "y".repeat(10));
    // the folder is read again once the change has settled; until then the stored rows say so
    let ans: Ans | undefined;
    for (let i = 0; i < 600; i++) {
      ans = await du("path=/t&depth=0&cachedOnly=1");
      if (!ans.stale && ans.entries[0]!.bytes === 115) break;
      await sleep(50);
    }
    assert.ok(ans && !ans.stale && ans.entries[0]!.bytes === 115, `applied: ${JSON.stringify(ans)}`);
    const plain = await du("path=/t&depth=0");
    assert.equal(plain.entries[0]!.bytes, 115);
    assert.equal(plain.watched, true);
    assert.equal(await jobCount(app), before, "the watcher's re-read is not a job");
  });
});

contractTest("cachedOnly says stale until the store can vouch for the rows; 204 for a folder that is not stored", async () => {
  await withWatchedAgent({ needCoverage: true, setup: (root) => write(root, "t/f", "abc") }, async ({ app }) => {
    assert.equal((await app.request("/api/du?path=/t&depth=0&cachedOnly=1")).status, 204);
    assert.equal((await app.request("/api/du?path=/t&depth=0")).status, 200);
    // stored by a walk that began before... the watcher was ready for it: the answer is flagged until a validating walk
    const first = (await (await app.request("/api/du?path=/t&depth=0&cachedOnly=1")).json()) as Ans;
    assert.equal(first.entries[0]!.bytes, 3);
    assert.equal((await app.request("/api/du?path=/&depth=0&fresh=1")).status, 200);
    let a: Ans | undefined;
    for (let i = 0; i < 100; i++) {
      a = (await (await app.request("/api/du?path=/t&depth=0&cachedOnly=1")).json()) as Ans;
      if (!a.stale) break;
      await sleep(50);
    }
    assert.ok(a && !a.stale && a.watched);
  });
});
