import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { FsError } from "../src/fsops.ts";
import { spawnSandboxed } from "../src/sandbox.ts";
import { BLENDER_SCRIPT, ModelConverter, convertKind, converterFor, findProgram, type ModelInput } from "../src/model-convert.ts";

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
  assert.deepEqual(args.slice(-4), ["--", "/w/input.blend", "/w/output.glb", "blend"]);
  assert.match(BLENDER_SCRIPT, /export_scene\.gltf/);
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

const limits = { maxInputBytes: 1024, maxOutputBytes: 4096, timeoutMs: 5000, concurrency: 1, cacheMax: 1 << 20, blender: "blender", uasset: undefined as string | undefined };
const input = (over: Partial<ModelInput> = {}): ModelInput => ({ id: "id1", name: "x.uasset", size: 6, open: async () => Readable.from([Buffer.from("UASSET")]), ...over });
const make = (prog: string, o: Partial<typeof limits> = {}, dirName = "c1") =>
  new ModelConverter({ ...limits, uasset: prog, ...o, dir: path.join(cache, dirName), find: async (c) => (c === prog ? prog : null), spawn: (cmd, args, o) => (started.set(cmd, (started.get(cmd) ?? 0) + 1), spawnSandboxed(cmd, args, o)) });
// the plain converter is called `<program> <input> <output>`
const wrap = (name: string, body: string) => fake(name, `OUT="$2"\n${body}`);

test("no converter on the host: a clear 501 and no run", async () => {
  const m = new ModelConverter({ ...limits, dir: path.join(cache, "none"), find: async () => null });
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
});

test("limits: input size, output size, time", async () => {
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
  const slow = make(wrap("slow", "sleep 30"), { timeoutMs: 300 }, "c-slow");
  await assert.rejects(slow.get(input()), (e: FsError) => e.status === 504);
  const bad = make(wrap("bad", "exit 3"), {}, "c-bad");
  await assert.rejects(bad.get(input()), (e: FsError) => e.status === 415);
  await assert.rejects(bad.get(input()), (e: FsError) => e.status === 415);
  assert.equal(runs("bad"), 1, "a file that failed is not tried again at once");
  const notGlb = make(wrap("notglb", `printf 'not a glb at all, no' > "$OUT"`), {}, "c-ng");
  await assert.rejects(notGlb.get(input()), (e: FsError) => e.status === 415);
});

test("the waiting line is short and concurrency is limited", async () => {
  // one run holds the only slot; one waits; the next is refused
  const prog = wrap("hold", `sleep 1\n${GLB}`);
  const q = new ModelConverter({ ...limits, uasset: prog, dir: path.join(cache, "q2"), queue: 1, find: async (c) => c });
  const first = q.get(input({ id: "a" }));
  await new Promise((r) => setTimeout(r, 100));
  const second = q.get(input({ id: "b" }));
  await new Promise((r) => setTimeout(r, 50));
  await assert.rejects(q.get(input({ id: "c" })), (e: FsError) => e.status === 429);
  await Promise.all([first, second]);
});

test("the cache folder stays within its limit", async () => {
  const prog = wrap("grow", GLB);
  const m = make(prog, { cacheMax: 60 }, "c-ev");
  for (const id of ["1", "2", "3", "4"]) await m.get(input({ id }));
  await m.evict();
  const left = fs.readdirSync(path.join(cache, "c-ev")).filter((n) => !n.startsWith("work-")).flatMap((d) => fs.readdirSync(path.join(cache, "c-ev", d)));
  assert.ok(left.length < 4, "the oldest entries were removed: " + left.length);
});

// ---- the route: the access check ----
const agent = (env: Record<string, string> = {}) => createAgent(loadConfig({ FILEDECK_ROOT: dir, FILEDECK_NODE: "t", FILEDECK_THUMB_DIR: path.join(cache, "route"), ...env } as never));
const get = (a: ReturnType<typeof agent>, p: string) => a.request("/api/fs/model?path=" + encodeURIComponent(p));

test("route: a file converts for a reader, and the answer is a sandboxed GLB", async () => {
  const a = agent({ FILEDECK_UASSET_CONVERTER: wrap("route-ok", GLB) });
  const r = await get(a, "/level.uasset");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "model/gltf-binary");
  assert.match(r.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString(), "glTF");
});

test("route: no converter gives 501 with the extension named", async () => {
  const a = agent({ FILEDECK_BLENDER: "/nonexistent/blender" });
  const r = await get(a, "/scene.usda");
  assert.equal(r.status, 501);
  assert.equal(((await r.json()) as { error: string }).error, "conversion not available for .usda");
});

test("route: a file the account may not read, or that lies outside the root, gives no model", async () => {
  const a = agent({ FILEDECK_UASSET_CONVERTER: wrap("route-deny", GLB), FILEDECK_BLENDER: wrap("route-deny-b", GLB) });
  const refused = (st: number) => st >= 400 && st < 500 && st !== 415;
  assert.ok(refused((await get(a, "/../" + path.basename(outside) + "/secret.usda")).status), "a path that climbs out of the root");
  assert.ok(refused((await get(a, outside + "/secret.usda")).status), "a real path outside the root");
  assert.ok(refused((await get(a, "/link.usda")).status), "a link that leads out of the root");
  assert.equal((await get(a, "/missing.usda")).status, 404);
  assert.equal((await get(a, "/")).status, 400, "a folder");
  assert.equal((await get(a, "/mesh.stl")).status, 415, "a type the viewer reads itself");
  if (process.getuid?.() !== 0) assert.equal((await get(a, "/locked.usda")).status, 403, "a mode that denies the reader");
  assert.equal(runs("route-deny-b"), 0, "the converter never saw a refused file");
});

// ---- a network source (an object store too) only supplies a reader ----
test("source route: the backend's own read feeds the converter; a missing or unreadable file gives no model", async () => {
  const { createSourceApp } = await import("../src/sources/source-app.ts");
  const files = new Map([["/lvl.uasset", Buffer.from("UASSET")]]);
  const backend = {
    type: "memory",
    stat: async (p: string) => (files.has(p) ? { type: "file" as const, size: files.get(p)!.length, mtime: 1, mode: 0o644 } : p === "/dir" ? { type: "dir" as const, size: 0, mtime: 1, mode: 0o755 } : null),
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
});
