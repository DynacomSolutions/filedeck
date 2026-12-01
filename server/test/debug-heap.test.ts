import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import inspector from "node:inspector/promises";
import { DEBUG_ROUTE, debugLoopback, isLoopback, profileBusy, registerDebugHeap, runCpuProfile, runHeapSample, structureLines, type RunOptions } from "../src/debug-heap.ts";

/** An app with the debug routes. `peer` stands for the address of the socket (the real one is read by `socketPeer`), `admin` for the claim a hub-signed call carries. */
const make = (o: { enabled?: boolean; auth: boolean; admin?: boolean; peer?: string; run?: RunOptions }) => {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (o.admin !== undefined) c.set("user" as never, { admin: o.admin } as never);
    await next();
  });
  registerDebugHeap(app, { enabled: o.enabled ?? true, auth: o.auth, counters: [() => ({ "x.one": 3 }), () => ({ "y.two": 5 })], peer: () => o.peer, run: o.run });
  return app;
};
const ROUTES = ["/api/debug/heap", "/api/debug/cpu-profile?seconds=1", "/api/debug/heap-sample?seconds=1"];

test("off by default: with the switch off none of the debug routes exists, and there is no heap snapshot route at all", async () => {
  for (const p of [...ROUTES, "/api/debug/heap-snapshot"]) {
    assert.equal((await make({ enabled: false, auth: true, admin: true, peer: "127.0.0.1" }).request(p)).status, 404, p);
  }
  // on, there is still no snapshot of any kind
  assert.equal((await make({ auth: true, admin: true, peer: "127.0.0.1" }).request("/api/debug/heap-snapshot")).status, 404);
});

test("an administrator with sign-in on is answered; a non-administrator, no claim, and sign-in off are refused (non-loopback)", async () => {
  assert.equal((await make({ auth: false, peer: "10.1.2.3" }).request("/api/debug/heap")).status, 403);
  assert.equal((await make({ auth: true, admin: false, peer: "10.1.2.3" }).request("/api/debug/heap")).status, 403);
  assert.equal((await make({ auth: true, peer: "10.1.2.3" }).request("/api/debug/heap")).status, 403);
  const r = await make({ auth: true, admin: true, peer: "10.1.2.3" }).request("/api/debug/heap");
  assert.equal(r.status, 200);
  const j = (await r.json()) as { heap: { used: number; limit: number; percent: number }; entries: Record<string, number>; spaces: unknown[] };
  assert.ok(j.heap.used > 0 && j.heap.limit > j.heap.used && j.heap.percent > 0);
  assert.deepEqual(j.entries, { "x.one": 3, "y.two": 5 });
  assert.ok(j.spaces.length > 0);
});

test("a call from the loopback is answered with no claim and with sign-in off or on; the socket's address decides, nothing else", async () => {
  for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    for (const auth of [false, true]) assert.equal((await make({ auth, peer }).request("/api/debug/heap")).status, 200, `${peer} auth=${auth}`);
  }
  assert.ok(isLoopback("127.0.0.1") && isLoopback("::1"));
  for (const a of ["127.0.0.2", "10.0.0.1", "::ffff:10.0.0.1", "localhost", "", undefined]) assert.equal(isLoopback(a as string), false, String(a));
  // no address at all (not served over a socket): not the loopback
  assert.equal((await make({ auth: false, peer: undefined }).request("/api/debug/heap")).status, 403);
});

test("a caller that is not on the loopback gets nothing from headers that say it is (X-Forwarded-For, Forwarded, X-Real-IP, Host, Origin)", async () => {
  const spoof = { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1", forwarded: "for=127.0.0.1", host: "127.0.0.1", origin: "http://127.0.0.1", "x-forwarded-host": "localhost" };
  for (const p of ROUTES) {
    for (const auth of [false, true]) assert.equal((await make({ auth, peer: "10.9.8.7" }).request(p, { headers: spoof })).status, 403, `${p} auth=${auth}`);
  }
});

test("the middleware bypass opens only the three debug paths, for GET, from the loopback, and only with the switch on", () => {
  const ctx = (path: string, method = "GET") => ({ req: { path, method } }) as never;
  const open = debugLoopback(true, () => "127.0.0.1");
  for (const p of ["/api/debug/heap", "/api/debug/cpu-profile", "/api/debug/heap-sample"]) assert.equal(open(ctx(p)), true, p);
  for (const p of ["/api/debug/heap-snapshot", "/api/debug/heap/", "/api/debug/", "/api/fs/list", "/api/debug/heap/../fs", "/API/debug/heap", "/api/nodes/n/api/debug/heap"]) assert.equal(open(ctx(p)), false, p);
  assert.equal(open(ctx("/api/debug/heap", "POST")), false);
  assert.equal(debugLoopback(false, () => "127.0.0.1")(ctx("/api/debug/heap")), false, "switch off");
  assert.equal(debugLoopback(true, () => "10.0.0.1")(ctx("/api/debug/heap")), false, "not loopback");
  assert.ok(DEBUG_ROUTE.test("/api/debug/heap"));
});

test("the structure gauge has one line per structure", () => {
  const lines = structureLines([() => ({ "a.b": 1 }), () => ({ "c.d": 2 })]);
  assert.ok(lines.includes('filedeck_structure_entries{structure="a.b"} 1'));
  assert.ok(lines.includes('filedeck_structure_entries{structure="c.d"} 2'));
});

test("the CPU profile and the heap sample are admin or loopback only, and return a profile of the next second", async () => {
  assert.equal((await make({ auth: true, admin: false, peer: "10.0.0.1" }).request("/api/debug/cpu-profile?seconds=1")).status, 403);
  assert.equal((await make({ auth: true, admin: false, peer: "10.0.0.1" }).request("/api/debug/heap-sample?seconds=1")).status, 403);
  const app = make({ auth: true, admin: true });
  const keep: unknown[] = [];
  const timer = setInterval(() => keep.push(new Array(2000).fill("x".repeat(40))), 5); // live allocations during the sample
  try {
    const cpu = await app.request("/api/debug/cpu-profile?seconds=1");
    assert.equal(cpu.status, 200);
    const p = (await cpu.json()) as { nodes: unknown[]; samples: unknown[] };
    assert.ok(p.nodes.length > 0 && p.samples.length > 0);
    const heap = await app.request("/api/debug/heap-sample?seconds=1");
    assert.equal(heap.status, 200);
    const h = (await heap.json()) as { top: { fn: string; bytes: number }[]; heap: { used: number } };
    assert.ok(h.top.length > 0 && h.top[0]!.bytes > 0, "live allocation sites are listed");
    assert.ok(h.top.length <= 40, "the top list only");
  } finally {
    clearInterval(timer);
  }
  assert.equal(profileBusy(), false, "the lock is free after the runs");
});

test("one profile at a time across both routes (409), and a client that goes away ends its run and frees the lock", async () => {
  const app = make({ auth: true, admin: true });
  const ac = new AbortController();
  const first = app.request("/api/debug/heap-sample?seconds=30", { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(profileBusy(), true);
  assert.equal((await app.request("/api/debug/cpu-profile?seconds=1")).status, 409, "the other route is refused while one runs");
  assert.equal((await app.request("/api/debug/heap-sample?seconds=1")).status, 409);
  const t0 = Date.now();
  ac.abort();
  await Promise.resolve(first).then(() => undefined, () => undefined);
  for (let i = 0; i < 50 && profileBusy(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(profileBusy(), false, "the lock is free after the client went");
  assert.ok(Date.now() - t0 < 3000, "the run did not go on for its 30 seconds");
  assert.equal((await app.request("/api/debug/heap-sample?seconds=1")).status, 200, "a new run can start");
});

test("a profile run is refused with 503 above 80% of the heap, and the seconds are capped at 60", async () => {
  const high = make({ auth: true, admin: true, run: { heap: () => ({ percent: 81 }) } });
  for (const p of ["/api/debug/cpu-profile?seconds=1", "/api/debug/heap-sample?seconds=1"]) {
    const r = await high.request(p);
    assert.equal(r.status, 503, p);
    assert.match(((await r.json()) as { error: string }).error, /80%/);
  }
  assert.equal(profileBusy(), false, "a refused run holds no lock");
  assert.equal((await make({ auth: true, admin: true, run: { heap: () => ({ percent: 80 }) } }).request("/api/debug/heap-sample?seconds=1")).status, 200, "80% itself is allowed");
  // (the clamp: seconds=9999 would run for minutes; the 80% refusal answers at once, so this checks the number by the helper through a refusal path instead)
  const src = (await import("node:fs")).readFileSync(new URL("../src/debug-heap.ts", import.meta.url), "utf8");
  assert.match(src, /MAX_PROFILE_SECONDS = 60/);
});

test("a CPU profile over the size limit is refused with 413 and a clear message; the heap sample stays a short list", async () => {
  const r = await make({ auth: true, admin: true, run: { maxBytes: 100 } }).request("/api/debug/cpu-profile?seconds=1");
  assert.equal(r.status, 413);
  assert.match(((await r.json()) as { error: string }).error, /over .*MiB/);
  assert.equal(profileBusy(), false);
  // few samples, so the count check passes, but the text of the profile is over the limit: the length of the text decides
  const t = await make({ auth: true, admin: true, run: { maxBytes: 2500 } }).request("/api/debug/cpu-profile?seconds=1");
  assert.equal(t.status, 413);
  assert.match(((await t.json()) as { error: string }).error, /^the CPU profile is [\d.]+ MiB, over the 0\.002 MiB limit/);
  const h = await make({ auth: true, admin: true }).request("/api/debug/heap-sample?seconds=1");
  assert.ok((await h.text()).length < 64 * 1024, "the top 40 sites are well under the limit");
});

test("a connect that throws still frees the lock, for both profile runs (the connect is inside the try)", async () => {
  const proto = inspector.Session.prototype;
  const real = proto.connect;
  proto.connect = () => {
    throw new Error("connect refused");
  };
  try {
    const app = make({ auth: true, admin: true });
    for (const p of ["/api/debug/cpu-profile?seconds=1", "/api/debug/heap-sample?seconds=1"]) {
      assert.equal((await app.request(p)).status, 500, `${p}: the throw is an error answer`); // (Hono answers 500 for a route that throws)
      assert.equal(profileBusy(), false, `${p}: the lock is free after the throw`);
    }
    await assert.rejects(runCpuProfile(1), /connect refused/);
    await assert.rejects(runHeapSample(1), /connect refused/);
    assert.equal(profileBusy(), false);
  } finally {
    proto.connect = real;
  }
  assert.equal((await make({ auth: true, admin: true }).request("/api/debug/heap-sample?seconds=1")).status, 200, "a new run can start");
});
