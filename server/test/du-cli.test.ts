import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { parseArgs, humanSize, blocks, run, DEFAULT_HUB, USAGE, type RunIo, UsageError } from "../src/du-cli.ts";

test("flags: combined short flags, attached depth, long forms, operands", () => {
  const o = parseArgs(["-sh", "--apparent-size", "--fresh", "--json", "a:/x", "b:/y z"]);
  assert.deepEqual([o.summarize, o.human, o.apparent, o.fresh, o.json, o.depth], [true, true, true, true, true, 0]);
  assert.deepEqual(o.targets, [{ node: "a", path: "/x" }, { node: "b", path: "/y z" }]);
  assert.equal(parseArgs(["-d2", "a:/"]).depth, 2);
  assert.equal(parseArgs(["-d", "3", "-a", "a:/"]).depth, 3);
  assert.equal(parseArgs(["--max-depth=1", "a:/"]).depth, 1);
  assert.equal(parseArgs(["--max-depth", "4", "--all", "a:/"]).all, true);
  assert.equal(parseArgs(["-shx", "a:/"]).oneFileSystem, true);
  assert.equal(parseArgs(["--one-file-system", "a:/"]).oneFileSystem, true);
  assert.equal(parseArgs(["a:/"]).oneFileSystem, false);
});

test("flags: errors", () => {
  for (const bad of [[], ["a"], ["--one-file-system=no", "a:/"], ["-d", "x", "a:/"], ["--nope", "a:/"], ["-s", "-d", "2", "a:/"], ["-d", "65", "a:/"]]) {
    assert.throws(() => parseArgs(bad), UsageError, JSON.stringify(bad));
  }
});

test("humanSize rounds up like GNU du -h", () => {
  const cases: [number, string][] = [
    [0, "0"], [500, "500"], [1023, "1023"], [1024, "1.0K"], [1025, "1.1K"], [1536, "1.5K"], [10239, "10K"], [10240, "10K"], [10241, "11K"],
    [1024 * 1024, "1.0M"], [1024 * 1024 + 1, "1.1M"], [1024 ** 2 * 1023 + 1, "1.0G"], [1024 ** 3 * 5, "5.0G"], [1024 ** 4, "1.0T"],
  ];
  for (const [n, s] of cases) assert.equal(humanSize(n), s, String(n));
  assert.equal(blocks(1), 1);
  assert.equal(blocks(1025), 2);
  assert.equal(blocks(0), 0);
});

const E = (path: string, diskBytes: number, bytes = diskBytes, type = "dir") => ({ path, type, bytes, diskBytes });
function harness(responses: (url: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const io: RunIo = {
    fetch: (async (u: string, init?: RequestInit) => {
      calls.push(u);
      assert.equal((init?.headers as Record<string, string>)["x-filedeck-token"], "tok");
      assert.equal((init?.headers as Record<string, string>).authorization, undefined);
      return responses(u);
    }) as never,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    sleep: async () => undefined,
    now: () => 10_000_000,
  };
  return { io, calls, out, err };
}
const env = { FILEDECK_URL: "https://hub.example/", FILEDECK_TOKEN: "tok" };
const j = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

test("-x sends oneFileSystem and JSON includes each entry's mount", async () => {
  const entry = { ...E("/d", 4096), mount: "/" };
  const answer = { path: "/d", entries: [entry], cached: false, truncated: false, watched: false };
  const h = harness(() => j(answer));
  assert.equal(await run(["-x", "--json", "n:/d"], env, h.io), 0);
  assert.equal(new URL(h.calls[0]!).searchParams.get("oneFileSystem"), "1");
  assert.deepEqual(JSON.parse(h.out[0]!).entries, [entry]);
  assert.match(USAGE, /-x, --one-file-system/);
  const old = harness(() => j({ ...answer, entries: [E("/d", 4096)] }));
  assert.equal(await run(["-x", "n:/d"], env, old.io), 1);
  assert.match(old.err.join(""), /does not support --one-file-system/);
});
test("output: children before parent, 1K blocks, apparent size, -h, node prefix", async () => {
  const entries = [E("/d", 4096 + 100, 3000), E("/d/b", 2048, 10), E("/d/a", 1, 1), E("/d/a/x", 1025, 5), E("/d/f", 7, 7, "file")];
  const h = harness(() => j({ path: "/d", entries, cached: false, truncated: false, watched: false }));
  assert.equal(await run(["-a", "n:/d"], env, h.io), 0);
  assert.equal(h.out.join(""), "2\tn:/d/a/x\n1\tn:/d/a\n2\tn:/d/b\n1\tn:/d/f\n5\tn:/d\n");
  assert.match(h.calls[0]!, /^https:\/\/hub\.example\/api\/nodes\/n\/api\/du\?path=%2Fd&depth=64&all=1&refresh=auto$/);
  const h2 = harness(() => j({ path: "/d", entries: [E("/d", 4196, 3000)], cached: false, truncated: false, watched: false }));
  await run(["-sh", "--apparent-size", "--fresh", "n:/d"], env, h2.io);
  assert.equal(h2.out.join(""), "3.0K\tn:/d\n");
  assert.match(h2.calls[0]!, /depth=0&fresh=1$/);
});

test("the hub defaults to https://files.dynacom.dev, in a pod or not, and FILEDECK_URL overrides it", async () => {
  assert.equal(DEFAULT_HUB, "https://files.dynacom.dev");
  assert.match(USAGE, /default https:\/\/files\.dynacom\.dev/);
  assert.doesNotMatch(USAGE, /filedeck\.dynacom\.svc/);
  const body = { path: "/d", entries: [E("/d", 4096)], cached: false, truncated: false, watched: false };
  for (const where of [{}, { KUBERNETES_SERVICE_HOST: "10.0.0.1" }]) {
    const h = harness(() => j(body));
    assert.equal(await run(["-s", "n:/d"], { ...where, FILEDECK_TOKEN: "tok" }, h.io), 0);
    assert.match(h.calls[0]!, /^https:\/\/files\.dynacom\.dev\/api\/nodes\/n\/api\/du\?path=%2Fd/);
  }
  const g = harness(() => j(body));
  assert.equal(await run(["-s", "n:/d"], { FILEDECK_URL: "https://other.example//", FILEDECK_TOKEN: "tok" }, g.io), 0);
  assert.match(g.calls[0]!, /^https:\/\/other\.example\/api\/nodes\/n\/api\/du/);
  // no token: still a configuration error, and the message does not ask for FILEDECK_URL
  const m = harness(() => j(body));
  assert.equal(await run(["-s", "n:/d"], {}, m.io), 2);
  assert.equal(m.calls.length, 0);
  assert.doesNotMatch(m.err.join(""), /FILEDECK_URL/);
});

test("-d N is sent as depth", async () => {
  const h = harness(() => j({ path: "/", entries: [E("/", 1)], cached: false, truncated: false, watched: false }));
  await run(["-d", "2", "n:/"], env, h.io);
  assert.match(h.calls[0]!, /depth=2/);
  assert.match(h.calls[0]!, /limit=500/);
});

test("-d 1 and -d 2 follow nextCursor across pages using cachedOnly=1 and merge results", async () => {
  const h = harness((u) => {
    const parsed = new URL(u);
    const cursor = parsed.searchParams.get("cursor");
    if (!cursor) {
      assert.equal(parsed.searchParams.get("limit"), "500");
      assert.equal(parsed.searchParams.get("refresh"), "auto");
      return j({ path: "/d", entries: [E("/d", 4096), E("/d/a", 2048)], cached: true, truncated: false, watched: true, nextCursor: "c1" });
    }
    assert.equal(parsed.searchParams.get("cachedOnly"), "1");
    assert.equal(parsed.searchParams.get("refresh"), null);
    assert.equal(parsed.searchParams.get("fresh"), null);
    if (cursor === "c1") {
      return j({ path: "/d", entries: [E("/d/b", 1024)], cached: true, truncated: false, watched: true, nextCursor: "c2" });
    }
    assert.equal(cursor, "c2");
    return j({ path: "/d", entries: [E("/d/c", 1024)], cached: true, truncated: false, watched: true });
  });
  assert.equal(await run(["-d", "1", "--json", "n:/d"], env, h.io), 0);
  assert.equal(h.calls.length, 3);
  const parsed = JSON.parse(h.out[0]!);
  assert.equal(parsed.nextCursor, undefined);
  assert.deepEqual(parsed.entries.map((e: { path: string }) => e.path), ["/d", "/d/a", "/d/b", "/d/c"]);
});

test("repeated pagination cursor fails cleanly instead of looping", async () => {
  const h = harness(() => j({ path: "/d", entries: [E("/d", 4096)], cached: true, truncated: false, watched: true, nextCursor: "loop" }));
  assert.equal(await run(["-d", "1", "n:/d"], env, h.io), 1);
  assert.match(h.err.join(""), /repeated pagination cursor/);
});

test("202 polls the job with progress on stderr, then repeats the request without a cache note", async () => {
  let polls = 0;
  const h = harness((u) => {
    if (u.includes("/jobs/J1")) return j(++polls < 3 ? { state: "running", progress: { entries: 5, totalEntries: 0, bytes: 2048, current: "/d" } } : { state: "done" });
    return h.calls.filter((c) => c.includes("/du?")).length === 1 ? j({ jobId: "J1", state: "running" }, 202) : j({ path: "/d", entries: [E("/d", 1024)], cached: true, truncated: false, watched: false });
  });
  assert.equal(await run(["-s", "n:/d"], env, h.io), 0);
  assert.equal(h.out.join(""), "1\tn:/d\n");
  assert.equal(h.err.filter((l) => l.includes("running, 5 entries, 2.0K")).length, 2);
  assert.ok(!h.err.join("").includes("stored sizes"));
});

test("cached answer says so on stderr; truncated warns", async () => {
  const h = harness(() => j({ path: "/d", entries: [{ ...E("/d", 1024), scannedAt: 10_000_000 - 5 * 60_000 }], cached: true, truncated: true, watched: false }));
  assert.equal(await run(["n:/d"], env, h.io), 0);
  const e = h.err.join("");
  assert.match(e, /answered from stored sizes \(oldest folder scanned 5 min ago\); changes since may be missing, use --fresh/);
  assert.match(e, /hit the entry limit, not every folder is listed/);
});

test("errors: failed job, HTTP error, 401, network, missing env; other targets still run", async () => {
  const h = harness((u) => (u.includes("path=%2Fbad") ? j({ error: "not a directory" }, 400) : j({ path: "/ok", entries: [E("/ok", 1)], cached: false, truncated: false, watched: false })));
  assert.equal(await run(["-s", "n:/bad", "n:/ok"], env, h.io), 1);
  assert.equal(h.out.join(""), "1\tn:/ok\n");
  assert.match(h.err.join(""), /n:\/bad: HTTP 400: not a directory/);
  const u = harness(() => j({ error: "unauthorized" }, 401));
  assert.equal(await run(["n:/"], env, u.io), 1);
  assert.match(u.err.join(""), /rejected FILEDECK_TOKEN/);
  const f = harness((x) => (x.includes("/jobs/") ? j({ state: "failed", error: "boom" }) : j({ jobId: "J", state: "queued" }, 202)));
  assert.equal(await run(["n:/"], env, f.io), 1);
  assert.match(f.err.join(""), /scan failed: boom/);
  const n = harness(() => Promise.reject(new Error("ECONNREFUSED")));
  assert.equal(await run(["n:/"], env, n.io), 1);
  assert.equal(n.calls.length, 3);
  assert.match(n.err.join(""), /cannot reach https:\/\/hub\.example: ECONNREFUSED/);
  const m = harness(() => j({}));
  assert.equal(await run(["n:/"], {}, m.io), 2);
  assert.equal(await run(["--bogus", "n:/"], env, m.io), 2);
});

test("--json prints the answer with the node", async () => {
  const h = harness(() => j({ path: "/", entries: [E("/", 1)], cached: false, truncated: false, watched: false }));
  await run(["--json", "n:/"], env, h.io);
  assert.equal(JSON.parse(h.out.join("")).node, "n");
});

test("--timeout gives up while polling", async () => {
  let t = 0;
  const h = harness((u) => (u.includes("/jobs/") ? j({ state: "running" }) : j({ jobId: "J", state: "running" }, 202)));
  h.io.now = () => (t += 40_000);
  assert.equal(await run(["--timeout", "100", "n:/"], env, h.io), 1);
  assert.match(h.err.join(""), /timed out after 100 s/);
  assert.equal(parseArgs(["--timeout=5", "n:/"]).timeout, 5);
  assert.equal(parseArgs(["--timeout", "0", "n:/"]).timeout, 0);
  assert.throws(() => parseArgs(["--timeout", "-1", "n:/"]), UsageError);
});

test("default timeout is 600 s: a scan that outlasts it is given up, --timeout 0 follows on", async () => {
  assert.equal(parseArgs(["n:/"]).timeout, 600);
  let t = 0;
  const h = harness((u) => (u.includes("/jobs/") ? j({ state: "running" }) : j({ jobId: "J", state: "running" }, 202)));
  h.io.now = () => (t += 400_000);
  assert.equal(await run(["n:/"], env, h.io), 1);
  assert.match(h.err.join(""), /timed out after 600 s/);
});

test("--cached sends cachedOnly=1, never scans, and reports a folder that is not stored", async () => {
  const h = harness(() => new Response(null, { status: 204 }));
  assert.equal(await run(["-s", "--cached", "n:/d", "n:/e"], env, h.io), 1);
  assert.equal(h.calls.length, 2);
  for (const c of h.calls) assert.match(c, /depth=0&cachedOnly=1$/);
  assert.match(h.err.join(""), /n:\/d: not stored yet; run without --cached to scan it/);
  assert.equal(h.out.join(""), "");
  const g = harness(() => j({ path: "/d", entries: [E("/d", 2048)], cached: true, truncated: false, watched: true }));
  assert.equal(await run(["-s", "--cached", "n:/d"], env, g.io), 0);
  assert.equal(g.out.join(""), "2\tn:/d\n");
  assert.throws(() => parseArgs(["--cached", "--fresh", "n:/"]), UsageError);
});

test("--timeout 0: a live job is followed past an hour; timeout and Ctrl-C name the job", async () => {
  assert.equal(parseArgs(["--timeout", "0", "n:/"]).timeout, 0);
  let polls = 0;
  let t = 0;
  const done = ok();
  const h = harness((u) => (u.includes("/jobs/") ? j({ state: ++polls < 5 ? "running" : "done" }) : polls ? done.clone() : j({ jobId: "J", state: "running" }, 202)));
  h.io.now = () => (t += 3_600_000);
  assert.equal(await run(["--timeout", "0", "n:/"], env, h.io), 0);
  assert.equal(polls, 5);
  const ac = new AbortController();
  const g = harness((u) => (u.includes("/jobs/") ? j({ state: "running" }) : j({ jobId: "J", state: "running" }, 202)));
  g.io.signal = ac.signal;
  g.io.sleep = async () => ac.abort();
  assert.equal(await run(["--timeout", "0", "n:/"], env, g.io), 130);
  assert.match(g.err.join(""), /job J keeps running on the server; run the same command again/);
  const k = harness((u) => (u.includes("/jobs/") ? j({ state: "running" }) : j({ jobId: "J", state: "running" }, 202)));
  k.io.now = () => (t += 40_000);
  assert.equal(await run(["--timeout", "100", "n:/"], env, k.io), 1);
  assert.match(k.err.join(""), /job J keeps running/);
});

const ok = () => j({ path: "/", entries: [E("/", 1)], cached: false, truncated: false, watched: false });

test("transient 503 on the first request and on a poll is waited out, one notice per streak", async () => {
  const seq = [503, "202", "job503", "job503", "jobdone", "ok"];
  const sleeps: number[] = [];
  const h = harness(() => {
    const s = seq.shift();
    if (s === 503 || s === "job503") return j({}, 503);
    if (s === "202") return j({ jobId: "J", state: "queued" }, 202);
    return s === "jobdone" ? j({ state: "done" }) : ok();
  });
  h.io.sleep = async (ms) => void sleeps.push(ms);
  assert.equal(await run(["n:/"], env, h.io), 0);
  assert.equal(h.out.join(""), "1\tn:/\n");
  assert.deepEqual(sleeps, [1000, 1000, 2000]);
  assert.equal(h.err.join("").match(/HTTP 503, retrying/g)?.length, 2);
});

test("network error mid-poll is retried", async () => {
  let polls = 0;
  const h = harness((u) => {
    if (!u.includes("/jobs/")) return polls < 2 ? j({ jobId: "J", state: "queued" }, 202) : ok();
    if (polls++ === 0) return Promise.reject(new Error("ECONNRESET"));
    return j({ state: "done" });
  });
  assert.equal(await run(["n:/"], env, h.io), 0);
  assert.match(h.err.join(""), /cannot reach .*ECONNRESET, retrying/);
});

test("404 on a poll re-requests du once; a second 404 fails", async () => {
  let dus = 0;
  const h = harness((u) => {
    if (!u.includes("/jobs/")) return ++dus < 3 ? j({ jobId: `J${dus}`, state: "queued" }, 202) : ok();
    return u.endsWith("/J1") ? j({}, 404) : j({ state: "done" });
  });
  assert.equal(await run(["n:/"], env, h.io), 0);
  assert.equal(dus, 3);
  const g = harness((u) => (u.includes("/jobs/") ? j({}, 404) : j({ jobId: "J", state: "queued" }, 202)));
  assert.equal(await run(["n:/"], env, g.io), 1);
  assert.match(g.err.join(""), /job J: HTTP 404/);
});

test("500 still fails at once; 503 past the deadline times out", async () => {
  const a = harness(() => j({ error: "boom" }, 500));
  assert.equal(await run(["n:/"], env, a.io), 1);
  assert.match(a.err.join(""), /HTTP 500: boom/);
  const b = harness((u) => (u.includes("/jobs/") ? j({}, 503) : j({ jobId: "J", state: "queued" }, 202)));
  let t = 0;
  b.io.now = () => (t += 40_000);
  assert.equal(await run(["--timeout", "100", "n:/"], env, b.io), 1);
  assert.match(b.err.join(""), /timed out after 100 s/);
});

test("413 from the hub prints its message at once and is never retried", async () => {
  const h = harness(() => j({ error: "folder size answer is too large; reduce --max-depth" }, 413));
  assert.equal(await run(["n:/"], env, h.io), 1);
  assert.match(h.err.join(""), /HTTP 413: folder size answer is too large; reduce --max-depth/);
  assert.equal(h.calls.length, 1);
  assert.doesNotMatch(h.err.join(""), /retrying/);
});

test("real CLI process follows a running job with long polls and does not exit 13", async () => {
  let polls = 0;
  const ans = { path: "/u", entries: [E("/u", 4096)], cached: false, truncated: false, watched: false };
  const srv = createServer((req, res) => {
    const body = req.url!.includes("/jobs/")
      ? { state: ++polls < 4 ? "running" : "done", progress: { entries: polls, totalEntries: 0, bytes: 1, current: "/u" } }
      : polls >= 4 ? ans : { jobId: "J" };
    // Connection: close, so no keep-alive socket holds the child's event loop open between polls.
    res.writeHead(req.url!.includes("/jobs/") || polls >= 4 ? 200 : 202, { "content-type": "application/json", connection: "close" });
    // a job request is held, as the hub does for ?wait=: the CLI must not add a sleep of its own
    if (req.url!.includes("/jobs/")) assert.match(req.url!, /\?wait=\d+$/);
    setTimeout(() => res.end(JSON.stringify(body)), req.url!.includes("/jobs/") ? 300 : 0);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const child = spawn(process.execPath, ["--no-warnings", "--import", "tsx", new URL("../src/cli.ts", import.meta.url).pathname, "du", "-s", "n:/u"], {
      env: { ...process.env, FILEDECK_URL: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, FILEDECK_TOKEN: "tok" },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const code = await new Promise((r) => child.on("close", r));
    assert.equal(code, 0);
    assert.equal(out, "4\tn:/u\n");
    assert.ok(polls >= 4);
  } finally {
    srv.close();
  }
});

test("a failure while our job still runs says so and exits non-zero", async () => {
  const h = harness((u) => (u.includes("/jobs/") ? j({}, 500) : j({ jobId: "J" }, 202)));
  assert.equal(await run(["-s", "n:/u"], env, h.io), 1);
  assert.match(h.err.join(""), /job J keeps running on the server; run the same command again to rejoin it/);
});

test("mount points: a stored one prints its own size, every one is named on stderr as not counted; partial and incomplete answers say so", async () => {
  const h = harness(() =>
    j({
      path: "/",
      entries: [{ ...E("/", 4096), partial: true }, { ...E("/srv/projects", 8192, 8192, "mount"), scannedAt: 1 }, E("/mnt/usb", 0, 0, "mount")],
      cached: true,
      truncated: false,
      watched: false,
      partial: true,
      blockedBy: ["/srv/projects/repositories"],
    }),
  );
  assert.equal(await run(["n:/"], env, h.io), 0);
  assert.equal(h.out.join(""), "8\tn:/srv/projects\n4\tn:/\n");
  const e = h.err.join("");
  assert.match(e, /n:\/srv\/projects: another filesystem \(mount point\), not counted in the folders above it; its line shows its own stored size/);
  assert.match(e, /n:\/mnt\/usb: another filesystem \(mount point\), not counted in the folders above it; run filedeck du n:\/mnt\/usb for its size/);
  assert.match(e, /a scan has not finished some of these folders/);
  assert.match(e, /a complete scan waits for running descendant scans of \/srv\/projects\/repositories/);
  const x = harness(() => j({ path: "/", entries: [E("/", 1)], cached: false, truncated: true, watched: false, error: "the size store is busy; try again" }));
  assert.equal(await run(["n:/"], env, x.io), 1);
  assert.match(x.err.join(""), /the answer is incomplete: the size store is busy/);
});

test("--refresh-auto sends refresh=auto, does not wait, and says that a refresh runs", async () => {
  const h = harness(() => j({ path: "/d", entries: [E("/d", 4096)], cached: true, truncated: false, watched: true, stale: true, ageMs: 90_000, refreshJobId: "R1" }));
  assert.equal(await run(["--refresh-auto", "-s", "n:/d"], env, h.io), 0);
  assert.equal(h.calls.length, 1);
  assert.match(h.calls[0] as string, /refresh=auto/);
  assert.equal(h.out.join(""), "4\tn:/d\n");
  assert.match(h.err.join(""), /answered from stored sizes \(90 s old\); a refresh scan runs \(job R1\)/);
  assert.throws(() => parseArgs(["--refresh-auto", "--cached", "n:/"]), UsageError);
  assert.throws(() => parseArgs(["--refresh-auto", "--fresh", "n:/"]), UsageError);
});

test("plain du answers smartly by default; --fresh and --cached switch it off", async () => {
  const h = harness(() => j({ path: "/d", entries: [E("/d", 4096)], cached: true, truncated: false, watched: true, stale: true, ageMs: 5_000, refreshJobId: "R2" }));
  assert.equal(await run(["-s", "n:/d"], env, h.io), 0);
  assert.match(h.calls[0] as string, /refresh=auto/);
  assert.match(h.err.join(""), /a refresh scan runs \(job R2\)/);
  assert.equal(parseArgs(["--fresh", "n:/"]).refreshAuto, false);
  assert.equal(parseArgs(["--cached", "n:/"]).refreshAuto, false);
  assert.equal(parseArgs(["n:/"]).refreshAuto, true);
});

test("jobs are followed with a long poll (?wait=): no sleep between requests when the hub holds them", async () => {
  let polls = 0;
  let t = 0;
  const done = j({ path: "/u", entries: [E("/u", 4096)], cached: true, truncated: false, watched: false });
  const h = harness((u) => (u.includes("/jobs/") ? ((t += 20_000), j({ state: ++polls < 3 ? "running" : "done" })) : polls ? done.clone() : j({ jobId: "J" }, 202)));
  h.io.now = () => t;
  const sleeps: number[] = [];
  h.io.sleep = async (ms) => void sleeps.push(ms);
  assert.equal(await run(["--timeout", "0", "-s", "n:/u"], env, h.io), 0);
  assert.equal(polls, 3);
  assert.deepEqual(sleeps, []);
  assert.ok(h.calls.filter((c) => c.includes("/jobs/")).every((c) => c.endsWith("/jobs/J?wait=20")));
});

test("a hub that ignores ?wait= answers at once: the CLI sleeps one second between requests", async () => {
  let polls = 0;
  const h = harness((u) => (u.includes("/jobs/") ? j({ state: ++polls < 3 ? "running" : "done" }) : polls ? j({ path: "/u", entries: [E("/u", 1)], cached: true, truncated: false, watched: false }) : j({ jobId: "J" }, 202)));
  const sleeps: number[] = [];
  h.io.sleep = async (ms) => void sleeps.push(ms);
  assert.equal(await run(["-s", "n:/u"], env, h.io), 0);
  assert.deepEqual(sleeps, [1000, 1000]);
});

test("FILEDECK_TOKEN_FILE: the token is read from the file; FILEDECK_TOKEN wins; an unreadable file is a configuration error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fd-tok-"));
  try {
    writeFileSync(join(dir, "tok"), "tok\n");
    const h = harness(() => j({ path: "/d", entries: [E("/d", 1)], cached: false, truncated: false, watched: false }));
    assert.equal(await run(["-s", "n:/d"], { FILEDECK_URL: "https://hub.example", FILEDECK_TOKEN_FILE: join(dir, "tok") }, h.io), 0);
    const g = harness(() => j({ path: "/d", entries: [E("/d", 1)], cached: false, truncated: false, watched: false }));
    assert.equal(await run(["-s", "n:/d"], { ...env, FILEDECK_TOKEN_FILE: join(dir, "missing") }, g.io), 0, "FILEDECK_TOKEN wins");
    const k = harness(() => j({}));
    assert.equal(await run(["-s", "n:/d"], { FILEDECK_URL: "https://hub.example", FILEDECK_TOKEN_FILE: join(dir, "missing") }, k.io), 2);
    assert.match(k.err.join(""), /FILEDECK_TOKEN_FILE/);
    assert.equal(k.calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
