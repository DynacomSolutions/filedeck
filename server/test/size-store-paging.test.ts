import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { SizeStore, tmp, at, sleep } from "./size-store-support.ts";
import { decodeDuCursor, encodeDuCursor, type DuEntry } from "../src/size-store.ts";
import { registerSizeRoutes } from "../src/props.ts";
import { Jobs } from "../src/jobs.ts";
import type { Config } from "../src/config.ts";
import { FsError } from "../src/fsops.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const METRICS = ["bytes", "disk", "files", "symlinks", "other", "dirs", "mounts", "errors"];
const until = async (f: () => boolean | Promise<boolean>, ms = 20_000) => {
  for (const t0 = Date.now(); !(await f()) && Date.now() - t0 < ms; ) await sleep(20);
};

async function seedLargeTree(file: string, nDepth1: number, nDepth2: number, nDepth3: number) {
  new SizeStore(file, { root: tmp, ttlMs: 60_000, maxEntries: 1_000_000 }).close();
  await until(() => fs.existsSync(file));
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=5000");
  const put = db.prepare(
    `INSERT OR REPLACE INTO sizes (path, parent, ino, dev, mtime_ms, scanned_at, seen_at, ver, ${METRICS.map((m) => `own_${m}`).join(",")}, ${METRICS.map((m) => `tot_${m}`).join(",")}) VALUES (?, ?, 1, 7, 1, 1000, 1000, 1, ${METRICS.map(() => "0").join(",")}, ${METRICS.map(() => "1").join(",")})`,
  );
  db.exec("BEGIN");
  put.run("/big", "/");
  for (let i = 0; i < nDepth1; i++) {
    const a = `/big/w${String(i).padStart(4, "0")}`;
    put.run(a, "/big");
    for (let j = 0; j < nDepth2; j++) {
      const b = `${a}/s${String(j).padStart(2, "0")}`;
      put.run(b, a);
      for (let k = 0; k < nDepth3; k++) {
        put.run(`${b}/leaf${k}`, b);
      }
    }
  }
  db.exec("COMMIT");
  db.close();
}

test("depth 1 and depth 2 reads on 2,600 entries use sizes_parent index, stay fast, and match paged traversal exactly", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, "paged-"));
  const file = path.join(dir, "sizes.db");
  const n1 = 2600;
  const n2 = 2;
  const n3 = 2;
  await seedLargeTree(file, n1, n2, n3);

  const s = new SizeStore(file, { root: tmp, ttlMs: 60_000, maxEntries: 1_000_000 });
  let reads = 0;
  const origPost = (s as Any).post.bind(s);
  (s as Any).post = (m: { op: string }, r: boolean) => (m.op === "read" && reads++, origPost(m, r));

  try {
    // Unpaged depth 1
    reads = 0;
    const t0 = performance.now();
    const d1All: DuEntry[] = [];
    const d1End = await s.treeEach("/big", 1, false, (e) => void d1All.push(e));
    const d1Ms = performance.now() - t0;
    assert.equal(d1End.found, true);
    assert.equal(d1End.truncated, false);
    assert.equal(d1End.nextCursor, undefined);
    assert.equal(d1All.length, 1 + n1);
    assert.equal(d1All[0]!.path, "/big");
    assert.equal(d1All[1]!.path, "/big/w0000");
    assert.equal(d1All[n1]!.path, `/big/w${String(n1 - 1).padStart(4, "0")}`);
    assert.ok(reads <= 30, `expected <= 30 reads for depth 1 of ${n1} entries, got ${reads}`);
    assert.ok(d1Ms < 5000, `depth 1 took ${Math.round(d1Ms)} ms`);

    // Paged depth 1 (limit=500)
    const d1Paged: DuEntry[] = [];
    let cursorRaw: string | undefined;
    let pages = 0;
    do {
      const page: DuEntry[] = [];
      const cursor = cursorRaw ? decodeDuCursor(cursorRaw, "/big", 1) : undefined;
      assert.ok(!cursorRaw || cursor, "cursor should decode");
      const res = await s.treeEach("/big", 1, false, (e) => void page.push(e), false, undefined, { limit: 500, cursor });
      assert.equal(res.truncated, false);
      assert.ok(page.length > 0 && page.length <= 500, `unexpected page length ${page.length}`);
      d1Paged.push(...page);
      cursorRaw = res.nextCursor;
      pages++;
    } while (cursorRaw);
    assert.equal(pages, Math.ceil((1 + n1) / 500));
    assert.deepEqual(
      d1Paged.map((e) => e.path),
      d1All.map((e) => e.path),
    );

    // Unpaged depth 2
    reads = 0;
    const t1 = performance.now();
    const d2All: DuEntry[] = [];
    const d2End = await s.treeEach("/big", 2, false, (e) => void d2All.push(e));
    const d2Ms = performance.now() - t1;
    assert.equal(d2End.found, true);
    assert.equal(d2End.truncated, false);
    assert.equal(d2End.nextCursor, undefined);
    assert.equal(d2All.length, 1 + n1 * (1 + n2));
    assert.ok(reads <= 120, `expected <= 120 reads for depth 2 of ${n1}x${n2} entries, got ${reads}`);
    assert.ok(d2Ms < 10_000, `depth 2 took ${Math.round(d2Ms)} ms`);

    // Paged depth 2 (limit=500) — splits mid-branch across depth-1 and depth-2 boundaries
    const d2Paged: DuEntry[] = [];
    cursorRaw = undefined;
    pages = 0;
    do {
      const page: DuEntry[] = [];
      const cursor = cursorRaw ? decodeDuCursor(cursorRaw, "/big", 2) : undefined;
      const res = await s.treeEach("/big", 2, false, (e) => void page.push(e), false, undefined, { limit: 500, cursor });
      assert.equal(res.truncated, false);
      assert.ok(page.length > 0 && page.length <= 500, `unexpected page length ${page.length}`);
      d2Paged.push(...page);
      cursorRaw = res.nextCursor;
      pages++;
    } while (cursorRaw);
    assert.equal(pages, Math.ceil((1 + n1 * (1 + n2)) / 500));
    assert.deepEqual(
      d2Paged.map((e) => e.path),
      d2All.map((e) => e.path),
    );
  } finally {
    await s.close();
  }
});

test("decodeDuCursor validates shape, path, and depth", () => {
  const valid = encodeDuCursor({ v: "/big", d: 1, p: "/big/w0001", t: "dir" });
  assert.deepEqual(decodeDuCursor(valid, "/big", 1), { v: "/big", d: 1, p: "/big/w0001", t: "dir" });
  assert.equal(decodeDuCursor(valid, "/other", 1), undefined);
  assert.equal(decodeDuCursor(valid, "/big", 2), undefined);
  assert.equal(decodeDuCursor("not-valid-base64!!!", "/big", 1), undefined);
  assert.equal(decodeDuCursor("", "/big", 1), undefined);
});

test("GET /api/du supports limit/cursor paging and rejects invalid paging parameters", async () => {
  const root = at("du-api-paged");
  fs.mkdirSync(root, { recursive: true });
  for (let i = 0; i < 15; i++) {
    fs.mkdirSync(path.join(root, `d${String(i).padStart(2, "0")}`, "sub"), { recursive: true });
  }
  const app = new Hono();
  app.onError((err, c) => c.json({ error: err.message }, (err instanceof FsError ? err.status : 500) as never));
  const indexDir = path.join(tmp, "state-paged");
  fs.mkdirSync(indexDir, { recursive: true });
  const cfg = {
    root: tmp,
    readOnly: [],
    scanDeny: [],
    indexDir,
    procMounts: "/proc/mounts",
    kubeletPodsDir: "",
    duWaitMs: 5000,
    sizeTtlMs: 60_000,
    sizeMaxEntries: 100_000,
    jobConcurrency: 2,
    sizeFlushMs: 0,
    watch: false,
  } as unknown as Config;
  const jobs = new Jobs(2);
  const sizes = registerSizeRoutes(app, cfg, jobs);
  try {
    await sizes.scan("/du-api-paged", undefined, true);

    // Invalid parameters
    assert.equal((await app.request("/api/du?path=/du-api-paged&depth=1&limit=0&cachedOnly=1")).status, 400);
    assert.equal((await app.request("/api/du?path=/du-api-paged&depth=1&limit=10001&cachedOnly=1")).status, 400);
    assert.equal((await app.request("/api/du?path=/du-api-paged&depth=1&cursor=bad!&cachedOnly=1")).status, 400);
    assert.equal((await app.request("/api/du?path=/du-api-paged&depth=1&limit=5&children=1&cachedOnly=1")).status, 400);
    assert.equal((await app.request("/api/du?path=/du-api-paged&depth=1&limit=5&topConsumers=1&cachedOnly=1")).status, 400);

    // Paged walk via HTTP
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const qs = new URLSearchParams({ path: "/du-api-paged", depth: "2", cachedOnly: "1", limit: "7" });
      if (cursor) qs.set("cursor", cursor);
      const res = await app.request(`/api/du?${qs}`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { entries: DuEntry[]; nextCursor?: string; truncated: boolean };
      assert.equal(body.truncated, false);
      seen.push(...body.entries.map((e) => e.path));
      cursor = body.nextCursor;
      pages++;
    } while (cursor);

    const unpagedRes = await app.request("/api/du?path=/du-api-paged&depth=2&cachedOnly=1");
    assert.equal(unpagedRes.status, 200);
    const unpaged = (await unpagedRes.json()) as { entries: DuEntry[]; nextCursor?: string };
    assert.equal(unpaged.nextCursor, undefined);
    assert.deepEqual(seen, unpaged.entries.map((e) => e.path));
    assert.equal(pages, Math.ceil(unpaged.entries.length / 7));
  } finally {
    await sizes.close();
  }
});
