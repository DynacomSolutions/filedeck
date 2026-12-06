import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import type { WorkerOptions } from "node:worker_threads";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { compileGlobs } from "../src/glob.ts";
import * as searchMod from "../src/search.ts";
const { safeRegex, searchLimits, searchHooks } = searchMod;

let tmp: string, outside: string, agent: ReturnType<typeof createAgent>;
const write = (rel: string, data: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
  fs.writeFileSync(path.join(tmp, rel), data);
};

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-search-")));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-search-out-")));
  fs.writeFileSync(path.join(outside, "secret.txt"), "needle outside");
  write("s/Readme.md", "hello\nthe Needle is here\nbye\n");
  write("s/src/main.ts", "const a = 1;\n// needle two\n// needle three\n");
  write("s/src/deep/util.ts", "nothing");
  write("s/notes.txt", "x".repeat(100) + "\nneedle at line two\n");
  write("s/.hidden/h.txt", "needle hidden");
  write("s/bin.dat", Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("needle")]));
  write("s/big.txt", "needle " + "y".repeat(2000));
  fs.symlinkSync(outside, path.join(tmp, "s/out"));
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(tmp, "s/link.txt"));
  agent = createAgent(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t", FILEDECK_SEARCH_MAX_FILE: "1000" } as never));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

interface Line {
  e?: { h: { p: string; t: string; l?: number; x?: string; n?: number }[]; sc: number };
  done?: { scanned: number; grepped: number; skipped: number; capped: boolean; truncated: boolean; depthLimited: boolean };
  error?: string;
}
async function search(qs: string) {
  const r = await agent.request("/api/fs/search?" + qs);
  if (r.status !== 200) return { status: r.status, hits: [], done: undefined };
  const lines = (await r.text()).trim().split("\n").map((l) => JSON.parse(l) as Line);
  return { status: 200, hits: lines.flatMap((l) => l.e?.h ?? []), done: lines.at(-1)?.done, lines };
}
const names = (h: { p: string }[]) => h.map((x) => x.p).sort();

test("name search: substring (case-insensitive by default), case-sensitive, types", async () => {
  assert.deepEqual(names((await search("path=/s&q=MAIN")).hits), ["src/main.ts"]);
  assert.deepEqual(names((await search("path=/s&q=MAIN&ic=0")).hits), []);
  assert.deepEqual(names((await search("path=/s&q=src&types=dir")).hits), ["src"]);
  assert.deepEqual(names((await search("path=/s&q=util&types=file")).hits), ["src/deep/util.ts"]);
  const r = await search("path=/s&q=e");
  assert.ok(r.done && r.done.scanned > 5);
});

test("glob and regex name search", async () => {
  assert.deepEqual(names((await search("path=/s&q=*.ts&mode=glob")).hits), ["src/deep/util.ts", "src/main.ts"]);
  assert.deepEqual(names((await search("path=/s&q=src/*.ts&mode=glob")).hits), ["src/main.ts"]);
  assert.deepEqual(names((await search("path=/s&q=" + encodeURIComponent("^(main|util)\\.ts$") + "&mode=regex")).hits), ["src/deep/util.ts", "src/main.ts"]);
  assert.equal((await search("path=/s&q=" + encodeURIComponent("(") + "&mode=regex")).status, 400);
  assert.equal((await search("path=/s&q=" + encodeURIComponent("(a+)+$") + "&mode=regex")).status, 400);
  assert.equal((await search("path=/s&q=" + encodeURIComponent("a".repeat(500)) + "&mode=regex")).status, 400);
  assert.throws(() => safeRegex("(x*)*", ""));
  assert.throws(() => safeRegex("(a)\\1", ""));
  assert.ok(safeRegex("^[a-z]+\\.(ts|js)$", "i").test("A.TS"));
});

test("content search: lines, counts, binary and oversized files skipped, hidden only on request", async () => {
  const r = await search("path=/s&content=needle");
  const by = Object.fromEntries(r.hits.map((h) => [h.p, h]));
  assert.deepEqual(names(r.hits), ["Readme.md", "notes.txt", "src/main.ts"]);
  assert.equal(by["Readme.md"]!.l, 2);
  assert.match(by["Readme.md"]!.x!, /Needle is here/);
  assert.equal(by["src/main.ts"]!.n, 2);
  assert.equal(by["notes.txt"]!.l, 2);
  assert.equal(r.done!.skipped, 2, "binary + oversized"); // bin.dat, big.txt (> 1000 bytes)
  assert.deepEqual(names((await search("path=/s&content=needle&hidden=1")).hits), [".hidden/h.txt", "Readme.md", "notes.txt", "src/main.ts"]);
  assert.deepEqual(names((await search("path=/s&content=NEEDLE&cic=0")).hits), []);
  assert.deepEqual(names((await search("path=/s&content=" + encodeURIComponent("needle \\w+$") + "&cre=1")).hits), ["src/main.ts"]);
  // name filter + content together
  assert.deepEqual(names((await search("path=/s&q=*.md&mode=glob&content=needle")).hits), ["Readme.md"]);
});

test("symlinks are never followed or read, and the walk stays under the start folder", async () => {
  const all = await search("path=/s&q=&types=file");
  assert.ok(names(all.hits).includes("link.txt"));
  const r = await search("path=/s&content=outside&hidden=1");
  assert.deepEqual(r.hits, []);
  assert.equal((await search("path=/../x&q=a")).status, 400);
  assert.equal((await search("path=/s/notes.txt&q=a")).status, 400);
  assert.equal((await search("path=/nope&q=a")).status, 404);
  assert.equal((await search("path=/s")).status, 400); // empty search
});

test("caps: result cap, entry cap, depth cap", async () => {
  const a = await search("path=/s&q=e&maxResults=2");
  assert.equal(a.hits.length, 2);
  assert.equal(a.done!.capped, true);
  const b = await search("path=/s&q=e&max=3");
  assert.equal(b.done!.truncated, true);
  const c = await search("path=/s&q=util&depth=2");
  assert.deepEqual(c.hits, []);
  assert.equal(c.done!.depthLimited, true);
});

test("total content byte budget ends the search early", async () => {
  const tiny = createAgent(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t", FILEDECK_SEARCH_MAX_BYTES: "60" } as never));
  const r = await tiny.request("/api/fs/search?path=/s&content=needle");
  const lines = (await r.text()).trim().split("\n").map((l) => JSON.parse(l) as Line);
  assert.equal(lines.at(-1)!.done!.capped, true);
});

test("a cancelled request stops the walk", async () => {
  for (let i = 0; i < 300; i++) write(`many/d${i % 10}/f${i}.txt`, "x");
  const ac = new AbortController();
  const r = await agent.request("/api/fs/search?path=/many&q=f", { signal: ac.signal });
  const reader = r.body!.getReader();
  await reader.read();
  ac.abort();
  await reader.cancel().catch(() => undefined);
  // a new search still works (the gate slot was released)
  assert.equal((await search("path=/many&q=f1")).status, 200);
});

test("concurrency gate answers 429 beyond the limit", async () => {
  const one = createAgent(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t", FILEDECK_SEARCH_CONCURRENCY: "1" } as never));
  const first = await one.request("/api/fs/search?path=/many&q=f");
  const rd = first.body!.getReader();
  await rd.read();
  const second = await one.request("/api/fs/search?path=/many&q=f");
  assert.equal(second.status, 429);
  await rd.cancel();
});

test("a glob that would backtrack badly is answered at once and does not hold up the agent", async () => {
  write("slow/" + "a".repeat(44), "x");
  const t0 = Date.now();
  const [r, health] = await Promise.all([search("path=/slow&q=" + encodeURIComponent("*a*a*a*a*a*a*a*a*b") + "&mode=glob"), agent.request("/healthz")]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.hits, []);
  assert.equal(health.status, 200);
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
  assert.equal(compileGlobs(["*a".repeat(30) + "*b"], false).test("a".repeat(200), false), false);
});

test("a regular expression the heuristics let through is cut off with a 400 instead of stalling the agent", async () => {
  write("slowre/" + "a".repeat(40), "x");
  const saved = searchLimits.regexTotalMs;
  searchLimits.regexTotalMs = 400;
  const t0 = Date.now();
  const r = await search("path=/slowre&q=" + encodeURIComponent("^(a|a)*b$") + "&mode=regex");
  const failed = r.status === 400 || (r.lines ?? []).some((l) => /too long/.test(l.error ?? ""));
  assert.ok(failed, `status ${r.status}`);
  assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0} ms`);
  // content search: same limit, and a fast pattern still works on the same data
  write("slowre/c.txt", "a".repeat(40) + "\nneedle\n");
  const c = await search("path=/slowre&q=c.txt&content=" + encodeURIComponent("^(a|a)*b$") + "&cre=1");
  assert.ok(c.status === 400 || (c.lines ?? []).some((l) => /too long/.test(l.error ?? "")), `content status ${c.status}`);
  const ok = await search("path=/slowre&q=c.txt&content=" + encodeURIComponent("^nee+dle$") + "&cre=1");
  assert.deepEqual(names(ok.hits), ["c.txt"]);
  searchLimits.regexTotalMs = saved;
});

test("makeTester runs a slow pattern in a worker, cuts it off at the budget and still matches fast ones", async () => {
  const slow = searchMod.makeTester("^(a|a)*b$", true, false, { leftMs: 150 });
  await assert.rejects(slow.testMany(["a".repeat(60)]), /too long/);
  slow.close();
  const fast = searchMod.makeTester("^(x|y)+$", true, false);
  assert.deepEqual(await fast.testMany(["xyxy", "xz"]), [true, false]);
  fast.close();
});

/**
 * How many /healthz requests were answered while `work` was still running. A search that blocked the event loop would leave
 * almost none; no latency bound is asserted (a loaded runner can delay any single request).
 */
async function healthWhile<T>(work: Promise<T>): Promise<{ result: T; pings: number }> {
  let pings = 0;
  let done = false;
  const pinger = (async () => {
    while (!done) {
      await agent.request("/healthz");
      if (!done) pings++;
      await new Promise((r) => setTimeout(r, 10));
    }
  })();
  try {
    const result = await work;
    return { result, pings };
  } finally {
    done = true;
    await pinger;
  }
}

test("a slow regular expression runs off the event loop and is cut off at a total deadline for the whole search", async () => {
  write("slowre2/" + "a".repeat(40), "x");
  const saved = searchLimits.regexTotalMs;
  searchLimits.regexTotalMs = 1200;
  try {
    const t0 = performance.now();
    const { result: r, pings } = await healthWhile(search("path=/slowre2&q=" + encodeURIComponent("^(a|a)*b$") + "&mode=regex"));
    assert.ok(r.status === 400 || (r.lines ?? []).some((l) => /too long/.test(l.error ?? "")), `status ${r.status}`);
    assert.ok(performance.now() - t0 < 60_000, `took ${performance.now() - t0} ms`); // only a hang guard
    assert.ok(pings >= 3, `only ${pings} health checks were answered while the search ran: the event loop was blocked`);
    // many chunks, each costing some time: the deadline is for the whole search, not for each chunk.
    // One line costs about `cost` ms to match here; the budget is 2.5 times that, and the file has 32 chunks with such a line,
    // so the search still overruns when the worker runs several times faster than this measurement (it is taken under load).
    const re = /^(a|a)*b$/;
    let n = 16;
    let cost = 0;
    while (cost < 80 && n < 34) {
      n++;
      const t = performance.now();
      re.test("a".repeat(n));
      cost = performance.now() - t;
    }
    const slowLine = "a".repeat(n) + "\n";
    let block = slowLine;
    while (block.length + 100 <= 65536) block += "x".repeat(99) + "\n";
    write("slowre2/chunks.txt", block.padEnd(65536, "y").repeat(32));
    searchLimits.regexTotalMs = Math.max(300, cost * 2.5);
    const t1 = performance.now();
    const big = createAgent(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t" } as never)); // the shared agent skips files over 1000 bytes
    const { result: c, pings: p2 } = await healthWhile(
      (async () => {
        const r = await big.request("/api/fs/search?path=/slowre2&q=chunks&content=" + encodeURIComponent("^(a|a)*b$") + "&cre=1");
        const lines = (await r.text()).trim().split("\n").map((l) => JSON.parse(l) as Line);
        return { status: r.status, lines };
      })(),
    );
    assert.ok(c.status === 400 || (c.lines ?? []).some((l) => /too long/.test(l.error ?? "")), `content status ${c.status}`);
    assert.ok(performance.now() - t1 < 60_000, `took ${performance.now() - t1} ms`); // only a hang guard
    assert.ok(p2 >= 3, `only ${p2} health checks were answered while the search ran: the event loop was blocked`);
  } finally {
    searchLimits.regexTotalMs = saved;
  }
});

test("regular-expression searches are bounded in number, and a cancelled request releases its worker", async () => {
  write("slowre3/" + "a".repeat(40), "x");
  const saved = searchLimits.regexTotalMs;
  searchLimits.regexTotalMs = 30_000;
  const url = "/api/fs/search?path=/slowre3&mode=regex&q=" + encodeURIComponent("^(a|a)*b$");
  const ctls = Array.from({ length: searchLimits.maxWorkers }, () => new AbortController());
  try {
    const running = ctls.map((c) => Promise.resolve(agent.request(url, { signal: c.signal })).then((r) => r.text(), () => ""));
    await new Promise((r) => setTimeout(r, 300));
    const extra = await agent.request(url);
    assert.equal(extra.status, 429);
    ctls.forEach((c) => c.abort());
    await Promise.all(running);
    await new Promise((r) => setTimeout(r, 300));
    const again = await agent.request("/api/fs/search?path=/s&mode=regex&q=" + encodeURIComponent("^main\\.ts$"));
    assert.equal(again.status, 200);
    await again.text();
  } finally {
    ctls.forEach((c) => c.abort());
    searchLimits.regexTotalMs = saved;
  }
});

test("a glob matcher with too many expanded alternatives is refused with a 400, and ordinary excludes are fast", async () => {
  const braces = "{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}";
  const qs = Array.from({ length: 100 }, (_, i) => "exclude=" + encodeURIComponent(braces + "**?".repeat(20) + "z" + i)).join("&");
  const t0 = performance.now();
  const r = await agent.request("/api/fs/walk?path=/s&" + qs);
  await r.text();
  assert.equal(r.status, 400);
  assert.ok(performance.now() - t0 < 30_000, "hang guard");
  assert.throws(() => compileGlobs(Array.from({ length: 100 }, (_, i) => `{a,b}{c,d}{e,f}x${i}`), false), /too large/);
  // ordinary patterns stay cheap: 100,000 paths against six common excludes (about 40 ms here; the old matcher about the same)
  const m = compileGlobs(["*.log", "node_modules/", ".git/", "**/*.tmp", "build/**", "*.{png,jpg}"], true);
  const paths = Array.from({ length: 100_000 }, (_, i) => `src/pkg${i % 50}/dir${i % 7}/file${i}.${["ts", "js", "md", "log", "png"][i % 5]}`);
  const t1 = performance.now();
  let n = 0;
  for (const p of paths) if (m.test(p, false)) n++;
  assert.equal(n, 40_000);
  assert.ok(performance.now() - t1 < 2000, `matching took ${Math.round(performance.now() - t1)} ms`);
  // the shortcuts keep the meaning: `**/x` at any depth including the top, `dir/**` for the folder and everything below
  const sc = compileGlobs(["**/*.tmp", "build/**", "**.map"], false);
  assert.deepEqual(["a.tmp", "x/y/a.tmp", "build", "build/", "build/a/b", "src/a.map", "a.txt", "xbuild/a", "a.tmp/b"].map((p) => sc.test(p, false)), [true, true, false, true, true, true, false, false, false]);
});

test("no single match can hold the event loop: a path the patterns are too expensive for is skipped, and the walk and the compare go on", async () => {
  const exclude = Array.from({ length: 4 }, (_, i) => "**?".repeat(80) + "z" + i);
  const m = compileGlobs(exclude, false);
  const longName = "a".repeat(251);
  const t0 = performance.now();
  assert.equal(m.test(`d/${longName}`, false), "skip");
  assert.ok(performance.now() - t0 < 5000, `took ${Math.round(performance.now() - t0)} ms`); // a hang guard: the work is bounded by the step budget, not by this
  assert.equal(m.test("d/short", false), false, "a short path is still judged (each call starts with a fresh allowance)");
  // each call starts with a fresh allowance, and ordinary patterns on long paths stay far below it
  const ok = compileGlobs(["*a*a*a*a*a*b", "src/**/*.test.ts", "[Tt]humbs.db"], false);
  const t1 = performance.now();
  for (let i = 0; i < 200; i++) assert.equal(ok.test("x/".repeat(60) + longName, false), false);
  assert.ok(performance.now() - t1 < 10_000, "hang guard");
  // the walk: one odd name is left out and counted, the other entries are listed
  write("skipwalk/ok1.txt", "1");
  write("skipwalk/ok2.txt", "2");
  write("skipwalk/" + longName, "3");
  const qs = exclude.map((x) => "exclude=" + encodeURIComponent(x)).join("&");
  const r = await agent.request("/api/fs/walk?path=/skipwalk&" + qs);
  assert.equal(r.status, 200);
  const lines = (await r.text()).trim().split("\n").map((l) => JSON.parse(l) as { e?: { p: string }[]; done?: { errors: number } });
  assert.deepEqual(lines.flatMap((l) => l.e ?? []).map((e) => e.p).sort(), ["ok1.txt", "ok2.txt"]);
  assert.ok((lines.at(-1)!.done?.errors ?? 0) >= 1, "the skipped path is counted");
  // the compare: the same, with a warning that says why
  for (const d of ["skipcmp-l", "skipcmp-r"]) {
    write(`${d}/same.txt`, "x");
    write(`${d}/${longName}`, "y");
  }
  const { compareTrees, localSource, normalizeOptions } = await import("../src/folderdiff.ts");
  const res = await compareTrees(localSource(path.join(tmp, "skipcmp-l"), "/"), localSource(path.join(tmp, "skipcmp-r"), "/"), normalizeOptions({ mode: "size", exclude }), { signal: new AbortController().signal, progress: () => undefined } as never);
  assert.deepEqual(res.rows.map((x: { p: string }) => x.p), ["same.txt"]);
  const r2 = res as { warnings: string[]; skipped: { count: number; paths: string[] }; incomplete: boolean };
  assert.ok(r2.warnings.some((w) => /too expensive/.test(w) && w.includes(longName.slice(0, 20))), JSON.stringify(r2.warnings));
  assert.deepEqual([r2.skipped.count, r2.skipped.paths, r2.incomplete], [1, [longName], true], "the count, the path and the incomplete mark");
});

test("a cancelled compare writes nothing after the cancel (the rows of a folder whose entries were still being judged)", async () => {
  const L = path.join(tmp, "cancel-l");
  const R = path.join(tmp, "cancel-r");
  for (const d of [L, R]) {
    fs.mkdirSync(d, { recursive: true });
    for (let i = 0; i < 2500; i++) fs.writeFileSync(path.join(d, "a".repeat(240) + String(i).padStart(5, "0")), "");
  }
  const { CompareSession } = await import("../src/cmp-engine.ts");
  const { localSource, normalizeOptions } = await import("../src/folderdiff.ts");
  const o = normalizeOptions({ mode: "size", exclude: Array.from({ length: 12 }, () => "*a*a*a*a*a*b") });
  const sess = new CompareSession(localSource(L, "/"), localSource(R, "/"), o as never);
  const ctl = new AbortController();
  const count = () => (sess as unknown as { db: { prepare(s: string): { get(): { n: number } } } }).db.prepare("SELECT COUNT(*) n FROM rows").get().n;
  // cancel the moment the folder's entries start to be judged (that pass yields now and then, so the cancel lands in the middle of it)
  const proto = CompareSession.prototype as unknown as { children: (...a: unknown[]) => Promise<unknown> };
  const orig = proto.children;
  let rowsAtCancel = -1;
  proto.children = function (this: unknown, ...a: unknown[]) {
    ctl.abort();
    rowsAtCancel = count();
    return orig.apply(this, a);
  };
  try {
    await sess.run(ctl.signal).catch(() => undefined);
  } finally {
    proto.children = orig;
  }
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(rowsAtCancel >= 0, "the folder was judged");
  assert.equal(count(), rowsAtCancel, "rows were inserted after the cancel");
  sess.close?.();
});

test("a folder compare with many entries and many patterns gives the event loop turns", async () => {
  const L = path.join(tmp, "cmp-l");
  const R = path.join(tmp, "cmp-r");
  for (const d of [L, R]) {
    fs.mkdirSync(d, { recursive: true });
    for (let i = 0; i < 2500; i++) fs.writeFileSync(path.join(d, "a".repeat(240) + String(i).padStart(5, "0")), "");
  }
  const exclude = Array.from({ length: 12 }, () => "*a*a*a*a*a*b"); // each name costs a fraction of a millisecond, 5,000 names in one pass
  const { sliceStats } = await import("../src/glob.ts");
  const turnsBefore = sliceStats.turns;
  const { compareTrees, localSource, normalizeOptions } = await import("../src/folderdiff.ts");
  const o = normalizeOptions({ mode: "size", exclude });
  const r = await compareTrees(localSource(L, "/"), localSource(R, "/"), o, { signal: new AbortController().signal, progress: () => undefined } as never);
  assert.ok(r.rows.length >= 0);
  // counted, not timed: the 5,000 names are judged in time slices, each of which gave the event loop a turn
  assert.ok(sliceStats.turns - turnsBefore >= 3, `only ${sliceStats.turns - turnsBefore} turns were given while 5,000 names were judged`);
});

test("timeSlicer gives the event loop a turn once a loop has run for a slice", async () => {
  const { timeSlicer } = await import("../src/glob.ts");
  const tick = timeSlicer(5);
  assert.equal(tick(), null);
  const end = performance.now() + 12;
  while (performance.now() < end);
  const w = tick();
  assert.ok(w);
  await w;
  assert.equal(tick(), null);
});

test("content search reads across 64 KiB chunk boundaries: split characters and split words are found", async () => {
  const big = createAgent(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t" } as never));
  const head = "a".repeat(99) + "\n";
  const lead = head.repeat(655); // 65500 bytes
  // bytes 65535 and 65536 are the two bytes of the "\u00e9": the first read ends in the middle of the character
  write("chunk/split-char.txt", lead + "b".repeat(35) + "\u00e9 marker\nend\n");
  // "needle" starts 3 bytes before the boundary
  write("chunk/split-word.txt", lead + "b".repeat(33) + "needle tail\nend\n");
  // a long line that begins well before the boundary and runs past it: a match near its start must still be found
  write("chunk/long-line.txt", head.repeat(600) + "needle start " + "z".repeat(6000) + "\nend\n");
  const run = async (q: string) => {
    const r = await big.request("/api/fs/search?path=/chunk&" + q);
    const lines = (await r.text()).trim().split("\n").map((l) => JSON.parse(l) as Line);
    return lines.flatMap((l) => l.e?.h ?? []);
  };
  const c = await run("content=" + encodeURIComponent("\u00e9 marker"));
  assert.deepEqual(names(c), ["split-char.txt"]);
  assert.equal(c[0]!.l, 656);
  assert.deepEqual(names(await run("content=needle")), ["long-line.txt", "split-word.txt"]);
  assert.deepEqual(names(await run("content=" + encodeURIComponent("b+needle") + "&cre=1")), ["split-word.txt"]);
  const ll = (await run("content=needle")).find((h) => h.p === "long-line.txt")!;
  assert.equal(ll.l, 601);
  assert.ok(!(c[0]!.x ?? "").includes("\ufffd"));
});

/** The previous implementation (a regular expression per glob), kept here as the reference for the semantics. */
function refGlob(g: string, ic: boolean): RegExp {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i] as string;
    if (c === "*") {
      if (g[i + 1] === "*") {
        while (g[i + 1] === "*") i++;
        if (g[i + 1] === "/") (i++, (re += "(?:.*/)?"));
        else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = g.indexOf("]", i + 2);
      if (end < 0) re += "\\[";
      else {
        let body = g.slice(i + 1, end);
        const neg = body[0] === "!" || body[0] === "^";
        if (neg) body = body.slice(1);
        re += "[" + (neg ? "^" : "") + body.replace(/[\\\]^]/g, "\\$&") + "]";
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\/]/g, "\\$&");
  }
  return new RegExp("^" + re + "$", ic ? "i" : "");
}

test("linear-time glob matcher agrees with the regular-expression semantics it replaced", () => {
  let seed = 12345;
  const rnd = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff), (seed >>> 8) % n);
  const pat = ["a", "b", "A", "/", ".", "*", "**", "?", "[ab]", "[!a]", "[a-c]", "[^b]", "**/", "-"];
  const txt = ["a", "b", "A", "B", "c", "/", ".", "-"];
  const distinct = new Set<string>();
  for (let n = 0; n < 6000; n++) {
    const g = Array.from({ length: 1 + rnd(6) }, () => pat[rnd(pat.length)]).join("");
    const text = Array.from({ length: rnd(9) }, () => txt[rnd(txt.length)]).join("");
    distinct.add(`${g}\0${text}`);
    for (const ic of [false, true]) {
      // a leading "/" or a trailing "/" has a meaning of its own (anchoring, directories only): compare full-path rules only
      if (g.startsWith("/") || g.endsWith("/") || !g.includes("/")) continue;
      assert.equal(compileGlobs([g], ic).test(text, true), refGlob(g, ic).test(text), `${g} vs ${text} (ic=${ic})`);
    }
    if (!g.includes("/")) {
      const base = text.slice(text.lastIndexOf("/") + 1);
      assert.equal(compileGlobs([g], false).test(text, true), refGlob(g, false).test(base), `${g} vs ${text}`);
    }
  }
  assert.ok(distinct.size > 5000, `only ${distinct.size} distinct cases`);
});

const FWD = (ip: string) => ({ headers: { "x-forwarded-for": ip } });
async function searchAs(ip: string, qs: string) {
  const r = await agent.request("/api/fs/search?" + qs, FWD(ip));
  return r;
}

/** A clock and a timer the test drives by hand, so the deadlines need no real waiting and no wall-clock margin. */
function fakeTime() {
  let t = 1_000_000;
  const ticks = new Set<() => void>();
  const real = { now: searchHooks.now, every: searchHooks.every };
  searchHooks.now = () => t;
  searchHooks.every = (fn) => {
    ticks.add(fn);
    return () => void ticks.delete(fn);
  };
  return {
    /** move the clock on and run the deadline check once */
    advance(ms: number) {
      t += ms;
      for (const f of [...ticks]) f();
    },
    restore() {
      searchHooks.now = real.now;
      searchHooks.every = real.every;
    },
  };
}
/** Resolves when `ok()` is true, checked at every release event and now; fails after a generous limit (a hang guard, not a margin). */
async function until(ok: () => boolean, limitMs = 60_000) {
  const prev = searchHooks.onRelease;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for the condition")), limitMs);
      timer.unref();
      let inCheck = false; // the predicate may itself cause a release event
      const check = () => {
        if (inCheck) return;
        inCheck = true;
        const good = (() => {
          try {
            return ok();
          } finally {
            inCheck = false;
          }
        })();
        if (good) {
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        }
      };
      const poll: NodeJS.Timeout = setInterval(() => check(), 5);
      searchHooks.onRelease = () => (prev?.(), check()); // the events are the trigger; this only covers a state that changes without one
      poll.unref();
      check();
    });
  } finally {
    searchHooks.onRelease = prev;
  }
}
const idle = async function* (n: number, done: { closed: boolean }, wait?: (signal: AbortSignal) => Promise<void>, signal?: AbortSignal) {
  try {
    for (let i = 0; i < n; i++) {
      if (wait) await wait(signal!);
      yield i;
    }
  } finally {
    done.closed = true;
  }
};

test("a reader that stops reading: after the grace period the search is closed, its slot and its worker are released (clock driven by the test)", async () => {
  const time = fakeTime();
  try {
    const gate = new searchMod.SearchGate(2);
    // 1. a search nobody reads past its first batch: the grace period closes it, and the slot comes back
    const closed = { closed: false };
    const it = searchMod.limitSearch(gate.wrap(idle(5, closed), "10.0.0.1"), () => undefined, 600_000, 1_000);
    assert.deepEqual((await it.next()).value, 0); // the reader takes one batch and then goes quiet
    assert.equal(closed.closed, false);
    time.advance(500); // inside the grace period: nothing happens
    assert.equal(closed.closed, false);
    time.advance(600); // past it
    await until(() => closed.closed);
    // the slot is free again: two more searches can start
    const a = gate.wrap(idle(1, { closed: false }), "10.0.0.2");
    const b = gate.wrap(idle(1, { closed: false }), "10.0.0.3");
    assert.equal((await a.next()).done, false);
    assert.equal((await b.next()).done, false);
    await a.return(undefined);
    await b.return(undefined);
    // the abandoned reader, if it comes back, is told why
    await assert.rejects(it.next(), /not read in time/);
    // 2. the same with a real regular-expression search: its worker is given back too
    const opts = { q: "^main", mode: "regex", ignoreCase: true, content: "", contentRegex: false, contentIgnoreCase: true, types: "all", maxResults: 100, maxFileBytes: 1, maxTotalBytes: 1 } as never;
    const searches = [] as AsyncGenerator<unknown>[];
    for (let i = 0; i < searchLimits.maxWorkers; i++) {
      const w = (async function* () {
        yield [{ p: "main.ts", t: "file", s: 1, m: 1 }];
        yield [{ p: "other.ts", t: "file", s: 1, m: 1 }];
        return { truncated: false, depthLimited: false, errors: 0 };
      })() as never;
      const g = searchMod.limitSearch(searchMod.searchTree(w, opts, async () => { throw new Error("no reads"); }), () => undefined, 600_000, 1_000);
      await g.next(); // one batch read, then silence
      searches.push(g);
    }
    assert.throws(() => searchMod.makeTester("^x$", true, false), (e: Error & { status?: number }) => e.status === 429, "every worker slot is held by a silent reader");
    time.advance(2_000);
    await until(() => {
      try {
        searchMod.makeTester("^x$", true, false).close();
        return true;
      } catch {
        return false;
      }
    });
    for (const g of searches) await assert.rejects(g.next(), /not read in time/);
  } finally {
    time.restore();
  }
});

test("a client that never reads over a real connection holds a slot only until the search is closed, and the slot comes back (waits for the release event)", async () => {
  // 20,000 long names: the answer is far bigger than the socket buffers of a loopback connection on a fast runner as well
  const dir = path.join(tmp, "bigout");
  fs.mkdirSync(dir);
  for (let i = 0; i < 4000; i++) fs.writeFileSync(path.join(dir, "n".repeat(200) + String(i).padStart(5, "0")), "");
  const cfg = loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t", FILEDECK_SEARCH_CONCURRENCY: "3" } as never);
  const app = createAgent(cfg);
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const sockets: import("node:net").Socket[] = [];
  let releases = 0;
  const saved = { ...searchLimits };
  const prev = searchHooks.onRelease;
  searchHooks.onRelease = () => (prev?.(), releases++);
  const time = fakeTime();
  try {
    const { connect } = await import("node:net");
    // a client that sends its request and never reads: the socket is paused before any data arrives
    const quiet = connect(port, "127.0.0.1");
    sockets.push(quiet);
    quiet.pause();
    quiet.write(`GET /api/fs/search?path=/bigout&q=n HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`);
    // the reader never reads: move the clock past the grace period and the deadline until the slot is given back. Whether the
    // search was waiting for its reader (buffers full) or still walking, one of the two limits closes it; no real time passes.
    await until(() => {
      if (releases === 0) time.advance(searchLimits.stallMs + searchLimits.wallMs + 1);
      return releases > 0;
    });
    // a fresh client is served normally
    time.restore();
    const ok = await fetch(`http://127.0.0.1:${port}/api/fs/search?path=/s&q=main`);
    assert.equal(ok.status, 200);
    await ok.text();
  } finally {
    time.restore();
    searchHooks.onRelease = prev;
    Object.assign(searchLimits, saved);
    for (const s of sockets) s.destroy();
    server.close();
  }
});

test("a search has a wall-clock deadline (clock driven by the test), and a worker that could not be started holds no slot", async () => {
  const time = fakeTime();
  try {
    const gate = new searchMod.SearchGate(2);
    const closed = { closed: false };
    const ctl = new AbortController();
    // a search that is busy, not waiting for its reader: it never finishes by itself and notices the abort
    const busy = (async function* () {
      try {
        await new Promise<void>((_, reject) => ctl.signal.addEventListener("abort", () => reject(new Error("canceled")), { once: true }));
        yield 1;
      } finally {
        closed.closed = true;
      }
    })();
    const it = searchMod.limitSearch(gate.wrap(busy, "10.0.0.9"), () => ctl.abort(), 5_000, 600_000);
    const next = it.next();
    time.advance(4_000); // inside the deadline
    assert.equal(ctl.signal.aborted, false);
    time.advance(2_000); // past it
    await assert.rejects(next, /took too long/);
    assert.equal(closed.closed, true);
    // the slot is back
    const a = gate.wrap(idle(1, { closed: false }), "10.0.0.9");
    assert.equal((await a.next()).done, false);
    await a.return(undefined);
  } finally {
    time.restore();
  }
  // a constructor that throws, more often than there are slots: the next worker still starts
  const real = searchHooks.newWorker;
  searchHooks.newWorker = () => {
    throw new Error("no threads");
  };
  try {
    for (let i = 0; i < searchLimits.maxWorkers + 2; i++) assert.throws(() => searchMod.makeTester("^x$", true, false), (e: Error & { status?: number }) => e.status === 500);
  } finally {
    searchHooks.newWorker = real as (code: string, o: WorkerOptions) => import("node:worker_threads").Worker;
  }
  const ok = searchMod.makeTester("^x$", true, false);
  assert.deepEqual(await ok.testMany(["x"]), [true]);
  ok.close();
});

test("the per-client bound keys on an address the server saw: a forged header gains nothing, ordinary use is not throttled", async () => {
  for (let i = 0; i < 60; i++) write(`stall2/f${i}.txt`, "x");
  const saved = { ...searchLimits };
  searchLimits.stallMs = 5000;
  const held: Response[] = [];
  const mkAgent = (token: string | undefined) => createAgent(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t", FILEDECK_SEARCH_CONCURRENCY: "4", ...(token ? { FILEDECK_AGENT_TOKEN: token } : {}) } as never));
  try {
    // 1. with the shared token the hub's header is believed: a client holds at most three of four slots, whatever else it sends
    const a = mkAgent("tok");
    const hdr = (client: string, forged?: string) => ({ headers: { authorization: "Bearer tok", "x-filedeck-client": client, ...(forged ? { "x-forwarded-for": forged } : {}) } });
    const go = (client: string, forged?: string) => Promise.resolve(a.request("/api/fs/search?path=/stall2&q=f", hdr(client, forged)));
    for (let i = 0; i < 3; i++) held.push(await go("10.1.0.1", `9.9.9.${i}`)); // varying forwarded values do not make it a new client
    assert.equal((await go("10.1.0.1", "9.9.9.99")).status, 429, "the same client again");
    const other = await go("10.1.0.2");
    assert.equal(other.status, 200, "another client has the last slot");
    held.push(other);
    for (const r of held.splice(0)) await r.body?.cancel().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300));
    // 2. without a token the header is not believed: it cannot split a client into many, nor hide one
    const b = mkAgent(undefined);
    const gob = (client: string) => Promise.resolve(b.request("/api/fs/search?path=/stall2&q=f", { headers: { "x-filedeck-client": client } }));
    for (let i = 0; i < 3; i++) held.push(await gob(`10.2.0.${i}`));
    assert.equal((await gob("10.2.0.77")).status, 429, "all of them are one client to this agent");
    for (const r of held.splice(0)) await r.body?.cancel().catch(() => undefined);
    // 3. the default gate is three: a second tab of the same user is not refused, and the per-client cap (two) applies by default,
    //    so one client that reads slowly cannot hold every slot
    const c = createAgent(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t" } as never));
    held.push(await Promise.resolve(c.request("/api/fs/search?path=/stall2&q=f")));
    const second = await Promise.resolve(c.request("/api/fs/search?path=/stall2&q=f"));
    assert.equal(second.status, 200, "a second search from the same address");
    held.push(second);
    assert.equal((await Promise.resolve(c.request("/api/fs/search?path=/s&q=main"))).status, 429, "a third from the same address: the last slot stays free for others");
    assert.equal(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t" } as never).searchConcurrency, 3);
  } finally {
    Object.assign(searchLimits, saved);
    for (const r of held) await r.body?.cancel().catch(() => undefined);
  }
});

test("the hub drops a client-sent client header and sets its own from what it saw", async () => {
  const seen: (string | null)[] = [];
  const upstream = serve({ fetch: (req: Request) => (seen.push(req.headers.get("x-filedeck-client")), new Response("ok")), port: 0 });
  await new Promise((r) => upstream.once("listening", r));
  try {
    const port = (upstream.address() as import("node:net").AddressInfo).port;
    const { createHub } = await import("./hub-fixture.ts");
    const hub = createHub(loadConfig({ NODES: `n1=http://127.0.0.1:${port}`, FILEDECK_MODE: "hub", FILEDECK_TRUSTED_PROXIES: "1" } as never));
    await hub.request("/api/nodes/n1/api/info", { headers: { "x-filedeck-client": "forged-by-client" } });
    await hub.request("/api/nodes/n1/api/info", { headers: { "x-filedeck-client": "forged-by-client", "x-forwarded-for": "1.1.1.1, 203.0.113.9" } });
    assert.equal(seen[0], null, "a forged value must not pass through");
    assert.equal(seen[1], "203.0.113.9", "the last hop of the forwarded chain, as the audit records it");
    await hub.close();
    // by default (no proxy in front) the forwarded chain is not believed: the client chose it
    const plain = createHub(loadConfig({ NODES: `n1=http://127.0.0.1:${port}`, FILEDECK_MODE: "hub" } as never));
    await plain.request("/api/nodes/n1/api/info", { headers: { "x-forwarded-for": "1.1.1.1, 203.0.113.9" } });
    assert.equal(seen[2], null, "a client-written chain must not become the key");
    await plain.close();
  } finally {
    upstream.close();
  }
});

