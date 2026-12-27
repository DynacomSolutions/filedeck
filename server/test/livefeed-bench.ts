// Run with node --import tsx server/test/livefeed-bench.ts [siblings] [changes] [rounds] [mounts].
// Use this same file on both revisions. Only the scratch directory and the two SizeStore workers are used.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FanWatch } from "../src/fanwatch.ts";
import { fillMountPolicy } from "../src/mounts.ts";
import { SizeStore } from "../src/size-store.ts";

const [width = 384, burst = 128, rounds = 3, mounts = 1024] = process.argv.slice(2).map(Number);
for (const n of [width, burst, rounds, mounts]) assert.ok(Number.isSafeInteger(n) && n > 0);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-livefeed-"));
const root = path.join(dir, "root");
const file = path.join(dir, "sizes.db");
const snaps = "/var/lib/rancher/k3s/agent/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots";
const cache = "/home/builder/.cache/zig/b";
const pods = "/var/lib/kubelet/pods";
const parents = [snaps, pods, cache];
const folder = (i: number) => parents[i % parents.length]!;
const mkdir = (p: string) => fs.mkdirSync(root + p, { recursive: true });
const put = (p: string, bytes: number) => fs.writeFileSync(root + p + "/content", Buffer.alloc(bytes, 1));
const stats = (a: number[]) => {
  const s = a.toSorted((a, b) => a - b);
  const pct = (q: number) => s.length ? +s[Math.ceil(q * s.length) - 1]!.toFixed(3) : null;
  return { n: a.length, p50: pct(.5), p99: pct(.99), max: pct(1) };
};
const procMounts = path.join(dir, "mounts");
fs.writeFileSync(path.join(dir, "mountinfo"), ["1 1 8:1 / / rw - ext4 /dev/root rw",
  ...Array.from({ length: mounts }, (_, i) => `${i + 2} 1 0:${i + 2} / ${pods}/p${i}/volumes/bind rw - tmpfs tmpfs rw`),
].join("\n"));
let policies = 0;
const store = new SizeStore(file, { root, ttlMs: 60_000, maxEntries: 1_000_000,
  mountPolicy: () => { policies++; return fillMountPolicy(root, procMounts, pods); } });
// Run the real helper line decoder, pending journal and drain. Trigger each commit explicitly,
// so that event lag measures the time to reconcile, without a configured debounce interval.
const watch = new FanWatch(store, { helper: "", root, procMounts, settleMs: 0, modifyMs: 60_000, commitMs: 60_000 });
const flush = () => (watch as unknown as { commit(): Promise<void> }).commit();
const self = store as unknown as {
  post(m: { op: string; items?: unknown[] }, read: boolean): Promise<unknown>;
  read(q: string, ...args: unknown[]): Promise<unknown>;
};
const { post, read } = self;
let commits: number[] = [], reads: number[] = [], rows = 0;
const byQuery = new Map<string, number[]>();
self.post = async (m, reader) => {
  const start = performance.now();
  const res = await post.call(self, m, reader);
  if (m.op === "commit") { commits.push(performance.now() - start); rows += m.items?.length ?? 0; }
  return res;
};
self.read = async (q, ...args) => {
  const start = performance.now();
  const res = await read.call(self, q, ...args);
  const ms = performance.now() - start;
  reads.push(ms);
  if (!byQuery.has(q)) byQuery.set(q, []);
  byQuery.get(q)!.push(ms);
  return res;
};
let expected = 0;
const victims = (round: number) => Array.from({ length: burst }, (_, i) => `${folder(i)}/gone-${round}-${i}`);
try {
  for (const p of parents) {
    for (let i = 0; i < width; i++) { mkdir(p + "/" + i + "/fs"); put(p + "/" + i + "/fs", 1); expected++; }
  }
  for (let r = 0; r < rounds; r++) for (const p of victims(r)) { mkdir(p); put(p, 1); expected++; }
  store.covers = () => true;
  store.watchedSince = () => 0;
  assert.equal((await store.scan("/")).bytes, expected);
  const db = new DatabaseSync(file, { readOnly: true });
  const n = (sql: string) => Number(db.prepare(sql).get()!.n);
  try {
    for (const scenario of ["deletions", "writes", "warmWalk"]) {
      commits = []; reads = []; rows = 0; policies = 0; byQuery.clear();
      let cpu = 0, wall = 0, tx = 0, events = 0;
      const lag: number[] = [];
      for (let r = 0; r < rounds; r++) {
        const lines: string[] = [];
        if (scenario === "deletions") {
          for (const p of victims(r)) {
            fs.rmSync(root + p, { recursive: true });
            expected--;
            lines.push("D d " + root + p);
          }
        } else if (scenario === "writes") {
          for (let i = 0; i < Math.min(width, burst); i++) {
            const p = folder(i) + "/" + i + "/fs";
            put(p, 2 + r); expected++;
            lines.push("M f " + root + p + "/content", "W f " + root + p + "/content");
          }
        }
        const prior = store.writeTransactions;
        const c = process.cpuUsage(), t = performance.now();
        for (const line of lines) watch.line(line);
        if (lines.length) await flush();
        else assert.equal((await store.scan("/")).bytes, expected);
        const ms = performance.now() - t, used = process.cpuUsage(c);
        cpu += (used.user + used.system) / 1000;
        wall += ms; tx += store.writeTransactions - prior; events += lines.length;
        if (lines.length) lag.push(ms);
        assert.equal(n("SELECT tot_bytes n FROM sizes WHERE path='/'"), expected);
        assert.equal(n("SELECT count(*) n FROM pending WHERE due_at < 9007199254740991 OR taker IS NOT NULL"), 0);
        assert.equal(n("SELECT count(*) n FROM stale_trees"), 0);
        assert.equal(n("SELECT count(*) n FROM dirty"), 0);
      }
      console.log(JSON.stringify({ scenario, width, burst, rounds, mounts, events, cpuMs: +cpu.toFixed(2), wallMs: +wall.toFixed(2),
        commits: tx, commitsPerSecond: +(1000 * tx / wall).toFixed(2), policies, rows,
        sizeCommitMs: stats(commits), sizeReadMs: stats(reads), batchLagMs: stats(lag),
        queries: Object.fromEntries([...byQuery].map(([key, ms]) => [key, stats(ms)])) }));
    }
  } finally { db.close(); }
} finally {
  watch.stop();
  await store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
