import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { FsError, mapError } from "../src/fsops.ts";
import { spawnSandboxed } from "../src/sandbox.ts";
import { Hono } from "hono";
import { BLENDER_SCRIPT, ModelConverter, convertKind, converterFor, findProgram, hasOfflineMode, parseBlenderVersion, registerModelRoutes, type ModelInput } from "../src/model-convert.ts";

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-model-")));
let dir: string, outside: string, cache: string, bin: string;

/** A "converter" that writes a small GLB to its last argument but one (Blender's layout) or its second argument (a plain program), counting its runs. */
const fake = (name: string, body: string) => {
  const f = path.join(bin, name);
  fs.writeFileSync(f, `#!/bin/sh\necho x >> "${bin}/${name}.runs"\n${body}\n`, { mode: 0o755 });
  return f;
};
// Runs are counted where the program is started (the script cannot always write beside itself: a confined converter has no write access there)
// and, for the route tests, by the script's own counter file.
const started = new Map<string, number>();
const runs = (name: string) => Math.max(started.get(path.join(bin, name)) ?? 0, fs.existsSync(path.join(bin, name + ".runs")) ? fs.readFileSync(path.join(bin, name + ".runs"), "utf8").split("\n").filter(Boolean).length : 0);
const GLB = `printf 'glTF\\002\\000\\000\\000................' > "$OUT"`;

before(() => {
  dir = tmp();
  outside = tmp();
  cache = path.join(tmp(), "c");
  fs.chmodSync(path.dirname(cache), 0o711);
  bin = tmp();
  // as root the converter runs as user 65534 (CI runs the tests as root): it must reach its program and append to its run counter
  fs.chmodSync(bin, 0o777);
  fs.writeFileSync(path.join(dir, "scene.usda"), "#usda 1.0\n");
  fs.writeFileSync(path.join(dir, "level.uasset"), "UASSET");
  fs.writeFileSync(path.join(dir, "mesh.stl"), "solid x\nendsolid x\n");
  fs.writeFileSync(path.join(outside, "secret.usda"), "#usda 1.0\n");
  fs.symlinkSync(path.join(outside, "secret.usda"), path.join(dir, "link.usda"));
  fs.writeFileSync(path.join(dir, "locked.usda"), "#usda 1.0\n", { mode: 0o000 });
});
after(() => {
  for (const d of [dir, outside, path.dirname(cache), bin]) fs.rmSync(d, { recursive: true, force: true });
});

test("the extension mapping: USD, Blender and Unreal files are converted, nothing else", () => {
  assert.equal(convertKind("a.usd"), "usd");
  assert.equal(convertKind("a.USDA"), "usd");
  assert.equal(convertKind("dir/a.usdc"), "usd");
  assert.equal(convertKind("a.blend"), "blend");
  assert.equal(convertKind("A.Uasset"), "uasset");
  for (const n of ["a.glb", "a.stl", "a.usdz", "a.blend1", "a.txt", "a.constructor", "a.__proto__", "usd", ".usd", ""]) assert.equal(convertKind(n), null, n);
});

test("a converter exists only where its program is on the host", () => {
  const found = (c: string) => (c === "blender" ? "/opt/b/blender" : null);
  const o = { blender: "blender", uasset: undefined };
  assert.equal(converterFor("usd", o, found)?.cmd, "/opt/b/blender");
  assert.equal(converterFor("blend", o, found)?.cmd, "/opt/b/blender");
  assert.equal(converterFor("uasset", o, found), null);
  assert.equal(converterFor("usd", { ...o, blender: "nope" }, found), null);
  assert.equal(converterFor("uasset", { ...o, uasset: "blender" }, found)?.cmd, "/opt/b/blender");
  const args = converterFor("blend", o, found)!.args("/w/input.blend", "/w/output.glb", "blend");
  assert.ok(args.includes("--disable-autoexec"), "scripts inside a .blend must not run");
  assert.ok(!args.includes("--offline-mode"), "no version known: no flag an old Blender may not know");
  assert.ok(converterFor("blend", o, found, [4, 2])!.args("/i", "/o", "blend").includes("--offline-mode"));
  assert.ok(converterFor("usd", o, found, [3, 6])!.args("/i", "/o", "usd").every((a) => a !== "--offline-mode"));
  assert.deepEqual(args.slice(-4), ["--", "/w/input.blend", "/w/output.glb", "blend"]);
  assert.match(BLENDER_SCRIPT, /export_scene\.gltf/);
  assert.match(BLENDER_SCRIPT, /use_scripts=False, load_ui=False/);
});

test("Blender versions: --offline-mode from 4.2", () => {
  assert.deepEqual(parseBlenderVersion("Blender 4.2.1 LTS\n\tbuild date: x"), [4, 2]);
  assert.equal(parseBlenderVersion("not blender"), null);
  assert.equal(hasOfflineMode([4, 1]), false);
  assert.equal(hasOfflineMode([4, 2]), true);
  assert.equal(hasOfflineMode([5, 0]), true);
  assert.equal(hasOfflineMode(null), false);
});

test("findProgram searches only absolute PATH folders and wants an executable file", async () => {
  const p = fake("prog", "true");
  assert.equal(await findProgram("prog", bin), p);
  assert.equal(await findProgram("prog", "relative:" + bin), p);
  assert.equal(await findProgram("prog", "relative"), null);
  assert.equal(await findProgram("missing", bin), null);
  assert.equal(await findProgram(p), p);
  assert.equal(await findProgram(path.join(bin, "prog.runs")), null);
});

const limits = { enabled: true, maxMemoryBytes: 4 * 1024 ** 3, maxWorkBytes: 64 * 1024 ** 2, hostSlots: 0, lockDir: "", maxInputBytes: 1024, maxOutputBytes: 4096, timeoutMs: 5000, concurrency: 1, cacheMax: 1 << 20, blender: "blender", uasset: undefined as string | undefined };
const input = (over: Partial<ModelInput> = {}): ModelInput => ({ id: "id1", name: "x.uasset", size: 6, open: async () => Readable.from([Buffer.from("UASSET")]), ...over });
const landlock = async () => ({ state: "landlock" });
const pids: number[] = [];
/** Runs are counted where the program starts: the shell that sets the limits has the program as its seventh argument (after -c, the script, the name and three limits). */
const counting = (cmd: string, args: string[], o: Parameters<typeof spawnSandboxed>[2]) =>
  spawnSandboxed(cmd, args, o).then((c) => {
    const prog = cmd === "/bin/sh" ? args[6]! : cmd;
    started.set(prog, (started.get(prog) ?? 0) + 1);
    if (c.pid) pids.push(c.pid);
    return c;
  });
const make = (prog: string, o: Partial<typeof limits> & { retryMs?: number } = {}, dirName = "c1") =>
  new ModelConverter({ ...limits, uasset: prog, ...o, dir: path.join(cache, dirName), find: async (c) => (c === prog ? prog : null), spawn: counting, sandbox: landlock });
// the plain converter is called `<program> <input> <output>`
const wrap = (name: string, body: string) => fake(name, `OUT="$2"\n${body}`);

test("conversion is off by default, and a converter is never run without the sandbox", async () => {
  const prog = wrap("off", GLB);
  const off = make(prog, { enabled: false }, "c-off");
  await assert.rejects(off.get(input()), (e: FsError) => e.status === 501 && e.message === "conversion not available for .uasset");
  assert.equal(loadConfig({} as never).modelConvert.enabled, false);
  assert.equal(loadConfig({ FILEDECK_MODEL_CONVERT: "1" } as never).modelConvert.enabled, true);
  for (const state of ["fallback", "off", "unavailable"]) {
    const m = new ModelConverter({ ...limits, uasset: prog, dir: path.join(cache, "c-sb-" + state), find: async (c) => c, spawn: counting, sandbox: async () => ({ state }) });
    await assert.rejects(m.get(input({ id: state })), (e: FsError) => e.status === 501 && e.message === "conversion needs the sandbox", state);
  }
  assert.equal(runs("off"), 0);
});

test("no converter on the host: a clear 501 and no run", async () => {
  const m = new ModelConverter({ ...limits, dir: path.join(cache, "none"), find: async () => null, sandbox: landlock });
  await assert.rejects(m.get(input({ name: "a.blend" })), (e: FsError) => e.status === 501 && e.message === "conversion not available for .blend");
  await assert.rejects(m.get(input({ name: "a.usdc" })), (e: FsError) => e.status === 501 && e.message === "conversion not available for .usdc");
  await assert.rejects(m.get(input({ name: "a.uasset" })), (e: FsError) => e.status === 501);
  await assert.rejects(m.get(input({ name: "a.stl" })), (e: FsError) => e.status === 415);
});

test("a conversion gives a GLB, is cached, and a changed file converts again", async () => {
  const prog = wrap("ok", GLB);
  const m = make(prog);
  const a = await m.get(input());
  assert.ok("file" in a);
  assert.equal(fs.readFileSync(a.file).subarray(0, 4).toString(), "glTF");
  const b = await m.get(input());
  assert.deepEqual(b, a);
  assert.equal(runs("ok"), 1, "the second request is served from the cache");
  await m.get(input({ id: "id2" }));
  assert.equal(runs("ok"), 2);
  assert.deepEqual(fs.readdirSync(path.join(cache, "c1")).filter((n) => n.startsWith("work-")), [], "no work folder is left");
  assert.equal(fs.statSync(path.join(cache, "c1")).mode & 0o022, 0, "the cache folder is not writable by others");
});

test("a version that cannot be told apart is not cached", async () => {
  const prog = wrap("nocache", GLB);
  const m = make(prog, {}, "c-nc");
  const a = await m.get(input({ cacheable: false }));
  assert.ok("data" in a);
  await m.get(input({ cacheable: false }));
  assert.equal(runs("nocache"), 2);
  assert.deepEqual(fs.readdirSync(path.join(cache, "c-nc")).filter((n) => !n.startsWith("work-")), []);
});

test("limits: input size, output size, work folder size, time", async () => {
  const big = make(wrap("big", GLB), { maxInputBytes: 5 });
  await assert.rejects(big.get(input()), (e: FsError) => e.status === 413 && /too large to convert/.test(e.message));
  assert.equal(runs("big"), 0);
  // the size the file reports is not trusted: a stream that is longer than the limit stops the copy
  const liar = make(wrap("liar", GLB), { maxInputBytes: 8 }, "c-liar");
  await assert.rejects(liar.get(input({ size: 1, open: async () => Readable.from([Buffer.alloc(64)]) })), (e: FsError) => e.status === 413);
  assert.equal(runs("liar"), 0);
  const huge = make(wrap("huge", `yes gggggggggggggggggggggggggggggggg | head -c 100000 > "$OUT"; sleep 5`), { maxOutputBytes: 4096, timeoutMs: 20000 }, "c-huge");
  const t0 = Date.now();
  await assert.rejects(huge.get(input()), (e: FsError) => e.status === 413 && /converted model too large/.test(e.message));
  assert.ok(Date.now() - t0 < 4000, "the program is stopped as soon as its output passes the limit");
  const many = make(wrap("many", `D="$(dirname "$OUT")"; head -c 3000 /dev/null; for n in 1 2 3; do yes x | head -c 3000 > "$D/junk$n"; done; sleep 5`), { maxWorkBytes: 6000, maxOutputBytes: 100000, timeoutMs: 20000 }, "c-many");
  const t1 = Date.now();
  await assert.rejects(many.get(input()), (e: FsError) => e.status === 413 && /too much disk space/.test(e.message));
  assert.ok(Date.now() - t1 < 4000, "stopped when the work folder passes its limit");
  const slow = make(wrap("slow", "sleep 30"), { timeoutMs: 300 }, "c-slow");
  await assert.rejects(slow.get(input()), (e: FsError) => e.status === 504);
  const bad = make(wrap("bad", "exit 3"), {}, "c-bad");
  await assert.rejects(bad.get(input()), (e: FsError) => e.status === 415);
  await assert.rejects(bad.get(input()), (e: FsError) => e.status === 415);
  assert.equal(runs("bad"), 1, "a file that failed is not tried again at once");
  const notGlb = make(wrap("notglb", `printf 'not a glb at all, no' > "$OUT"`), {}, "c-ng");
  await assert.rejects(notGlb.get(input()), (e: FsError) => e.status === 415);
});

test("the program gets its memory, file size and CPU limits, and runs in its own process group that the time limit kills", async () => {
  const mem = 1024 ** 3;
  const kb = Math.ceil(mem / 1024);
  const prog = wrap("limited", `[ "$(ulimit -v)" = "${kb}" ] && [ "$(ulimit -c)" = "0" ] && [ "$(ulimit -f)" != "unlimited" ] || exit 7\n${GLB}`);
  const m = make(prog, { maxMemoryBytes: mem }, "c-lim");
  assert.ok("file" in (await m.get(input())), "the limits were set before the program ran");
  // a child of the program is in the same group, so the time limit takes it too
  const before = pids.length;
  const slow = make(wrap("group", "sleep 31 &\nwait"), { timeoutMs: 400 }, "c-grp");
  await assert.rejects(slow.get(input()), (e: FsError) => e.status === 504);
  const leader = pids[before]!;
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(-leader, 0), (e: NodeJS.ErrnoException) => e.code === "ESRCH", "no process of the group is left");
});

test("one conversion at a time on the machine: a second process is refused, and a dead process's lock is cleared", async () => {
  const lockDir = path.join(cache, "locks-" + Date.now());
  const prog = wrap("hostslow", `sleep 1\n${GLB}`);
  const a = make(prog, { hostSlots: 1, lockDir }, "c-h1");
  const b = make(prog, { hostSlots: 1, lockDir }, "c-h2");
  const first = a.get(input({ id: "a" }));
  await new Promise((r) => setTimeout(r, 400));
  await assert.rejects(b.get(input({ id: "b" })), (e: FsError) => e.status === 429 && /another conversion/.test(e.message));
  await first;
  assert.ok("file" in (await b.get(input({ id: "b" }))), "the slot is free again");
  assert.deepEqual(fs.readdirSync(lockDir), [], "the lock files are removed");
  fs.writeFileSync(path.join(lockDir, "slot-0"), "2147483646\n"); // a process that does not exist
  assert.ok("file" in (await b.get(input({ id: "c" }))), "a stale lock does not block");
});

test("the cache folder: a link is never followed, nothing outside is changed, and the cache is tried again after a delay", async () => {
  const root = tmp();
  fs.chmodSync(root, 0o711); // as root the converter runs as user 65534 and must pass through the folders above its work folder
  const target = tmp();
  fs.chmodSync(target, 0o755);
  const before = fs.statSync(os.tmpdir()).mode;
  const prog = wrap("lnk", GLB);
  // `models` is a link to another folder (as an attacker with write access to the thumbnail folder would make it)
  fs.symlinkSync(target, path.join(root, "models"));
  const m = new ModelConverter({ ...limits, uasset: prog, dir: path.join(root, "models"), find: async (c) => c, spawn: counting, sandbox: landlock, retryMs: 300 });
  const a = await m.get(input({ id: "l1" }));
  assert.ok("data" in a, "no cache through a link");
  assert.deepEqual(fs.readdirSync(target), [], "nothing was written where the link leads");
  assert.equal(fs.statSync(target).mode & 0o7777, 0o755, "and its mode was not changed");
  assert.equal(fs.statSync(os.tmpdir()).mode, before, "the shared temporary folder is never changed");
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("filedeck-models-")), [], "the private work folder is removed");
  // the folder is mended; the cache works again once the delay is over
  fs.rmSync(path.join(root, "models"));
  await new Promise((r) => setTimeout(r, 400));
  assert.ok("file" in (await m.get(input({ id: "l2" }))), "the cache is used again");
  // a folder that others may write in is refused too
  const open = path.join(root, "open");
  fs.mkdirSync(open);
  fs.chmodSync(open, 0o777);
  const w = new ModelConverter({ ...limits, uasset: prog, dir: path.join(open, "models"), find: async (c) => c, spawn: counting, sandbox: landlock });
  assert.ok("data" in (await w.get(input({ id: "w" }))));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(target, { recursive: true, force: true });
});

test("the cache folder stays within its limit, counting what an earlier run left", async () => {
  const prog = wrap("grow", GLB);
  const m = make(prog, { cacheMax: 60 }, "c-ev");
  for (const id of ["1", "2", "3", "4"]) await m.get(input({ id }));
  await m.evict();
  const left = fs.readdirSync(path.join(cache, "c-ev")).filter((n) => !n.startsWith("work-")).flatMap((d) => fs.readdirSync(path.join(cache, "c-ev", d)));
  assert.ok(left.length < 4, "the oldest entries were removed: " + left.length);
  // a new process starts with files already there: the first store counts them, so the limit holds
  const again = make(prog, { cacheMax: 60 }, "c-ev");
  await again.get(input({ id: "5" }));
  await again.evict();
  const now = fs.readdirSync(path.join(cache, "c-ev")).filter((n) => !n.startsWith("work-")).flatMap((d) => fs.readdirSync(path.join(cache, "c-ev", d)));
  assert.ok(now.length < 4, "still within the limit: " + now.length);
});

test("the waiting line is short and concurrency is limited", async () => {
  // one run holds the only slot; one waits; the next is refused
  const prog = wrap("hold", `sleep 1\n${GLB}`);
  const q = new ModelConverter({ ...limits, uasset: prog, dir: path.join(cache, "q2"), queue: 1, find: async (c) => c, sandbox: landlock });
  const first = q.get(input({ id: "a" }));
  await new Promise((r) => setTimeout(r, 100));
  const second = q.get(input({ id: "b" }));
  await new Promise((r) => setTimeout(r, 50));
  await assert.rejects(q.get(input({ id: "c" })), (e: FsError) => e.status === 429);
  await Promise.all([first, second]);
});

// ---- the route: the access check ----
const cfgFor = (env: Record<string, string> = {}) => loadConfig({ FILEDECK_ROOT: dir, FILEDECK_NODE: "t", FILEDECK_THUMB_DIR: path.join(cache, "route"), ...env } as never);
const agent = (env: Record<string, string> = {}) => createAgent(cfgFor(env));
const get = (a: { request: (u: string) => Response | Promise<Response> }, p: string) => a.request("/api/fs/model?path=" + encodeURIComponent(p));
/** The route with a converter that is on and confined (the agent's own is off by default). */
const routeApp = (prog: string, extra: Partial<typeof limits> = {}) => {
  const app = new Hono();
  app.onError((e, c) => {
    const { status, message } = mapError(e); // the same mapping as the agent
    return c.json({ error: message }, status as 400);
  });
  const cfg = cfgFor();
  registerModelRoutes(app, cfg, new ModelConverter({ ...limits, uasset: prog, blender: prog, ...extra, dir: path.join(cache, "route", "models"), find: (c) => findProgram(c), spawn: counting, sandbox: landlock }));
  return app;
};

test("route: conversion is off in the agent unless it is turned on", async () => {
  const a = agent({ FILEDECK_UASSET_CONVERTER: wrap("route-off", GLB) });
  const r = await get(a, "/level.uasset");
  assert.equal(r.status, 501);
  assert.equal(((await r.json()) as { error: string }).error, "conversion not available for .uasset");
  assert.equal(runs("route-off"), 0);
});

test("route: a file converts for a reader, and the answer is a sandboxed GLB", async () => {
  const a = routeApp(wrap("route-ok", GLB));
  const r = await get(a, "/level.uasset");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "model/gltf-binary");
  assert.match(r.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString(), "glTF");
});

test("route: a file that is replaced with another of the same size and time is converted again (inode and change time are in the key)", async () => {
  const f = path.join(dir, "swap.uasset");
  fs.writeFileSync(f, "AAAAAA");
  const when = new Date(1_700_000_000_000);
  fs.utimesSync(f, when, when);
  const a = routeApp(wrap("route-swap", GLB));
  assert.equal((await get(a, "/swap.uasset")).status, 200);
  assert.equal((await get(a, "/swap.uasset")).status, 200);
  assert.equal(runs("route-swap"), 1, "the same file is cached");
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(f, "BBBBBB"); // same size
  fs.utimesSync(f, when, when); // same modification time: only the change time differs
  assert.equal((await get(a, "/swap.uasset")).status, 200);
  assert.equal(runs("route-swap"), 2, "a new version is not served from the cache");
});

test("route: no converter gives 501 with the extension named", async () => {
  const a = routeApp("/nonexistent/blender");
  const r = await get(a, "/scene.usda");
  assert.equal(r.status, 501);
  assert.equal(((await r.json()) as { error: string }).error, "conversion not available for .usda");
});

test("route: a file the account may not read, or that lies outside the root, gives no model", async () => {
  const a = routeApp(wrap("route-deny", GLB));
  const refused = (st: number) => st >= 400 && st < 500 && st !== 415;
  assert.ok(refused((await get(a, "/../" + path.basename(outside) + "/secret.usda")).status), "a path that climbs out of the root");
  { const st = (await get(a, outside + "/secret.usda")).status; assert.ok(refused(st), "a real path outside the root: " + st); }
  assert.ok(refused((await get(a, "/link.usda")).status), "a link that leads out of the root");
  assert.equal((await get(a, "/missing.usda")).status, 404);
  assert.equal((await get(a, "/")).status, 400, "a folder");
  assert.equal((await get(a, "/mesh.stl")).status, 415, "a type the viewer reads itself");
  if (process.getuid?.() !== 0) assert.equal((await get(a, "/locked.usda")).status, 403, "a mode that denies the reader");
  assert.equal(runs("route-deny"), 0, "the converter never saw a refused file");
});

// ---- a network source (an object store too) only supplies a reader ----
test("source route: the backend's own read feeds the converter; a missing or unreadable file gives no model", async () => {
  const { createSourceApp } = await import("../src/sources/source-app.ts");
  const files = new Map([["/lvl.uasset", Buffer.from("UASSET")]]);
  let mtime: number | null = 1;
  const backend = {
    type: "memory",
    stat: async (p: string) => (files.has(p) ? { type: "file" as const, size: files.get(p)!.length, mtime, mode: 0o644 } : p === "/dir" ? { type: "dir" as const, size: 0, mtime: 1, mode: 0o755 } : null),
    read: async (p: string) => Readable.from([files.get(p)!]),
  };
  const mk = (models?: ModelConverter) => createSourceApp("mem", backend as never, { maxUpload: 1, maxEdit: 1, hashConcurrency: 1, walkMaxEntries: 10, ...(models ? { models } : {}) });
  const conv = make(wrap("src-ok", GLB), {}, "c-src");
  const app = mk(conv);
  const ok = await app.request("/api/fs/model?path=/lvl.uasset");
  assert.equal(ok.status, 200);
  assert.equal(Buffer.from(await ok.arrayBuffer()).subarray(0, 4).toString(), "glTF");
  assert.equal((await app.request("/api/fs/model?path=/nope.uasset")).status, 404);
  assert.equal((await app.request("/api/fs/model?path=/dir")).status, 400);
  assert.equal((await mk().request("/api/fs/model?path=/lvl.uasset")).status, 501);
  // a source with no modification time cannot tell versions apart: every request converts again
  mtime = null;
  await app.request("/api/fs/model?path=/lvl.uasset");
  await app.request("/api/fs/model?path=/lvl.uasset");
  assert.equal(runs("src-ok"), 3, "one run for the first (cached) version, two for the versions with no time");
});
