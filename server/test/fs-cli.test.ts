import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { parseArgs, parseRange, parseTarget, modeString, formatEntry, runFs, UsageError, type FsIo } from "../src/fs-cli.ts";

test("parseArgs: ls, stat, cat and cp operands and options", () => {
  const ls = parseArgs("ls", ["-la", "--json", "eu4:/a b"]);
  assert.deepEqual([ls.long, ls.hidden, ls.json, ls.target], [true, true, true, { node: "eu4", path: "/a b" }]);
  assert.equal(parseArgs("stat", ["--json", "n:/x"]).json, true);
  assert.deepEqual(parseArgs("cat", ["--range", "5-9", "n:/x"]).range, { start: 5, end: 9 });
  assert.deepEqual(parseArgs("cat", ["--range=5-", "n:/x"]).range, { start: 5, end: undefined });
  const cp = parseArgs("cp", ["-r", "--progress", "n:/x", "/tmp/y"]);
  assert.deepEqual([cp.recursive, cp.progress, cp.dest, cp.target], [true, true, "/tmp/y", { node: "n", path: "/x" }]);
  assert.equal(parseArgs("cp", ["-R", "n:/x", "y"]).recursive, true);
  assert.equal(parseArgs("cat", ["--", "n:/-odd"]).target.path, "/-odd");
});

test("parseArgs: errors", () => {
  const bad: [string, string[]][] = [
    ["ls", []],
    ["ls", ["a"]],
    ["ls", ["a:/x", "b:/y"]],
    ["cp", ["a:/x"]],
    ["cp", ["a:/x", "b", "c"]],
    ["cat", ["--range", "9-5", "a:/x"]],
    ["cat", ["--range", "x", "a:/x"]],
    ["cat", ["--range"]],
    ["ls", ["-x", "a:/"]],
    ["ls", ["--nope", "a:/"]],
    ["cat", ["-l", "a:/x"]],
    ["ls", ["-r", "a:/x"]],
    ["cp", ["--json", "a:/x", "y"]],
    ["rm", ["a:/x"]],
  ];
  for (const [c, a] of bad) assert.throws(() => parseArgs(c, a), UsageError, `${c} ${JSON.stringify(a)}`);
  assert.throws(() => parseTarget("nopath"), UsageError);
  assert.deepEqual(parseRange("0-1048575"), { start: 0, end: 1048575 });
});

test("ls -l formatting", () => {
  assert.equal(modeString("dir", 0o755), "drwxr-xr-x");
  assert.equal(modeString("file", 0o640), "-rw-r-----");
  const e = { name: "a", path: "/a", type: "symlink", size: 3, mtime: Date.UTC(2024, 0, 28, 1, 18), mode: 0o777, target: "b" };
  assert.equal(formatEntry(e, false), "a -> b");
  assert.equal(formatEntry(e, true), "lrwxrwxrwx            3 2024-01-28 01:18 a -> b");
});

// ---- a fake hub that serves Range ----

interface Hub {
  url: string;
  hits: string[];
  headers: IncomingMessage["headers"][];
  /** Per request number (1 based): an action before the normal answer. */
  plan: Map<number, "503" | "cut" | "ignore-range">;
  close(): Promise<void>;
}
interface Node {
  type: "file" | "dir";
  data?: Buffer;
  children?: string[];
}

async function hub(tree: Record<string, Node>): Promise<Hub> {
  const h: Hub = { url: "", hits: [], headers: [], plan: new Map(), close: async () => undefined };
  let n = 0;
  const entry = (p: string) => {
    const t = tree[p] as Node;
    return { name: p.split("/").pop() as string, path: p, type: t.type, size: t.data?.length ?? 4096, mtime: 1706404689587.5, mode: 0o644 };
  };
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url as string, "http://x");
    const p = u.searchParams.get("path") as string;
    h.hits.push(req.url as string);
    h.headers.push({ ...req.headers });
    const act = h.plan.get(++n);
    const json = (code: number, b: unknown) => (res.writeHead(code, { "content-type": "application/json" }), res.end(JSON.stringify(b)));
    if (act === "503") return json(503, { error: "busy" });
    const node = tree[p];
    if (!node) return json(404, { error: "not found" });
    if (u.pathname.endsWith("/fs/stat")) return json(200, entry(p));
    if (u.pathname.endsWith("/fs/list")) return json(200, { path: p, entries: (node.children ?? []).map((c) => entry(c)), truncated: false });
    if (u.pathname.endsWith("/fs/read")) {
      const data = node.data as Buffer;
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      if (!m || act === "ignore-range") {
        res.writeHead(200, { "content-length": data.length });
        return void res.end(data);
      }
      const start = Number(m[1]);
      const end = Math.min(m[2] === "" ? data.length - 1 : Number(m[2]), data.length - 1);
      if (start >= data.length) {
        res.writeHead(416, { "content-range": `bytes */${data.length}` });
        return void res.end();
      }
      const body = data.subarray(start, end + 1);
      res.writeHead(206, { "content-range": `bytes ${start}-${end}/${data.length}`, "content-length": body.length });
      if (act === "cut") {
        // send half of the body, then drop the connection
        res.write(body.subarray(0, Math.floor(body.length / 2)));
        setTimeout(() => req.socket.destroy(), 20);
        return;
      }
      return void res.end(body);
    }
    json(404, { error: "no route" });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  h.url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  h.close = () => new Promise((r) => (srv.closeAllConnections(), srv.close(() => r())));
  return h;
}

function harness(extra: Partial<FsIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const bytes: Buffer[] = [];
  const sleeps: number[] = [];
  let t = 0;
  const io: FsIo = {
    fetch,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    write: async (b) => void bytes.push(Buffer.from(b)),
    sleep: async (ms) => void sleeps.push(ms),
    now: () => (t += 1500),
    ...extra,
  };
  return { io, out, err, bytes, sleeps };
}

const payload = Buffer.from(Array.from({ length: 100_000 }, (_, i) => (i * 7 + 3) % 251));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const tree = (): Record<string, Node> => ({
  "/d": { type: "dir", children: ["/d/a.bin", "/d/sub", "/d/empty"] },
  "/d/a.bin": { type: "file", data: payload },
  "/d/empty": { type: "file", data: Buffer.alloc(0) },
  "/d/sub": { type: "dir", children: ["/d/sub/b.txt"] },
  "/d/sub/b.txt": { type: "file", data: Buffer.from("hello\n") },
});
function tmp() {
  const d = mkdtempSync(join(tmpdir(), "fs-cli-"));
  return { d, done: () => rmSync(d, { recursive: true, force: true }) };
}

test("ls and stat: path is encoded, token goes as a bearer, never the agent token", async () => {
  const h = await hub({ "/a b": { type: "dir", children: ["/a b/z", "/a b/y"] }, "/a b/z": { type: "file", data: Buffer.alloc(2) }, "/a b/y": { type: "file", data: Buffer.alloc(1) } });
  try {
    const x = harness();
    const env = { FILEDECK_URL: h.url + "/", FILEDECK_TOKEN: "tok", FILEDECK_AGENT_TOKEN: "agent-secret" };
    assert.equal(await runFs("ls", ["n:/a b"], env, x.io), 0);
    assert.deepEqual(x.out, ["y\n", "z\n"]);
    assert.match(h.hits[0] as string, /^\/api\/nodes\/n\/api\/fs\/list\?path=%2Fa%20b$/);
    assert.equal(h.headers[0]?.authorization, "Bearer tok");
    assert.equal(h.headers[0]?.["x-filedeck-token"], undefined);
    assert.ok(!JSON.stringify(h.headers).includes("agent-secret"));
    const y = harness();
    assert.equal(await runFs("stat", ["--json", "n:/a b/z"], { FILEDECK_URL: h.url }, y.io), 0);
    assert.equal(JSON.parse(y.out.join("")).size, 2);
    assert.equal(h.headers.at(-1)?.authorization, undefined);
    const z = harness();
    assert.equal(await runFs("ls", ["n:/missing"], { FILEDECK_URL: h.url }, z.io), 1);
    assert.match(z.err.join(""), /HTTP 404: not found/);
  } finally {
    await h.close();
  }
});

test("cat: whole file, range, and a range past the end", async () => {
  const h = await hub(tree());
  try {
    const env = { FILEDECK_URL: h.url };
    const a = harness();
    assert.equal(await runFs("cat", ["n:/d/a.bin"], env, a.io), 0);
    assert.equal(sha(Buffer.concat(a.bytes)), sha(payload));
    const b = harness();
    assert.equal(await runFs("cat", ["--range", "10-19", "n:/d/a.bin"], env, b.io), 0);
    assert.deepEqual(Buffer.concat(b.bytes), payload.subarray(10, 20));
    const c = harness();
    assert.equal(await runFs("cat", ["--range", "99990-", "n:/d/a.bin"], env, c.io), 0);
    assert.deepEqual(Buffer.concat(c.bytes), payload.subarray(99990));
    const d = harness();
    assert.equal(await runFs("cat", ["--range", "500000-600000", "n:/d/a.bin"], env, d.io), 0);
    assert.equal(Buffer.concat(d.bytes).length, 0);
    const e = harness();
    assert.equal(await runFs("cat", ["n:/d/empty"], env, e.io), 0);
    assert.equal(Buffer.concat(e.bytes).length, 0);
  } finally {
    await h.close();
  }
});

test("cat: a 503 and a cut connection are tried again and the bytes stay whole", async () => {
  const h = await hub(tree());
  h.plan.set(1, "503");
  h.plan.set(2, "cut");
  try {
    const x = harness();
    assert.equal(await runFs("cat", ["n:/d/a.bin"], { FILEDECK_URL: h.url }, x.io), 0);
    assert.equal(sha(Buffer.concat(x.bytes)), sha(payload));
    assert.deepEqual(x.sleeps, [1000, 1000]); // the second failure came after progress, so the backoff starts again
    assert.match(x.err.join(""), /hub answered HTTP 503/);
    assert.match(x.err.join(""), /connection broke at byte/);
  } finally {
    await h.close();
  }
});

test("a hub that always answers 5xx: backoff doubles, gives up after 5 tries, exit 1", async () => {
  const h = await hub(tree());
  for (let i = 1; i <= 20; i++) h.plan.set(i, "503");
  try {
    const x = harness();
    assert.equal(await runFs("cat", ["n:/d/a.bin"], { FILEDECK_URL: h.url }, x.io), 1);
    assert.deepEqual(x.sleeps, [1000, 2000, 4000, 8000, 15000]);
    assert.match(x.err.join(""), /gave up after 5 tries/);
  } finally {
    await h.close();
  }
});

test("a 4xx answer is not tried again", async () => {
  const h = await hub(tree());
  try {
    const x = harness();
    assert.equal(await runFs("cat", ["n:/nope"], { FILEDECK_URL: h.url }, x.io), 1);
    assert.equal(x.sleeps.length, 0);
    assert.equal(h.hits.length, 1);
  } finally {
    await h.close();
  }
});

test("a network error is tried again, then fails", async () => {
  const x = harness({ fetch: (async () => Promise.reject(new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }))) as never });
  assert.equal(await runFs("ls", ["n:/"], { FILEDECK_URL: "http://127.0.0.1:1" }, x.io), 1);
  assert.equal(x.sleeps.length, 5);
  assert.match(x.err.join(""), /ECONNREFUSED/);
});

test("cp: a new file is written through .part and renamed when the size matches", async () => {
  const h = await hub(tree());
  const t = tmp();
  try {
    const dest = join(t.d, "a.bin");
    const x = harness();
    assert.equal(await runFs("cp", ["--progress", "n:/d/a.bin", dest], { FILEDECK_URL: h.url }, x.io), 0);
    assert.equal(sha(readFileSync(dest)), sha(payload));
    assert.ok(!existsSync(dest + ".part"));
    assert.match(x.err.join(""), /100000\/100000 bytes \(100%\)/);
    // a second run finds a complete file and asks for nothing
    const before = h.hits.length;
    const y = harness();
    assert.equal(await runFs("cp", ["n:/d/a.bin", dest], { FILEDECK_URL: h.url }, y.io), 0);
    assert.equal(h.hits.length, before + 1); // the stat only
    assert.match(y.err.join(""), /already complete/);
    // an empty file
    assert.equal(await runFs("cp", ["n:/d/empty", join(t.d, "empty")], { FILEDECK_URL: h.url }, harness().io), 0);
    assert.equal(statSync(join(t.d, "empty")).size, 0);
    // a target folder takes the name of the source
    assert.equal(await runFs("cp", ["n:/d/sub/b.txt", t.d], { FILEDECK_URL: h.url }, harness().io), 0);
    assert.equal(readFileSync(join(t.d, "b.txt"), "utf8"), "hello\n");
  } finally {
    t.done();
    await h.close();
  }
});

test("cp resume: continues from the size of <local>.part with a Range request", async () => {
  const h = await hub(tree());
  const t = tmp();
  try {
    const dest = join(t.d, "a.bin");
    writeFileSync(dest + ".part", payload.subarray(0, 40_000));
    const x = harness();
    assert.equal(await runFs("cp", ["n:/d/a.bin", dest], { FILEDECK_URL: h.url }, x.io), 0);
    assert.equal(sha(readFileSync(dest)), sha(payload));
    assert.ok(!existsSync(dest + ".part"));
    const reads = h.headers.filter((_, i) => (h.hits[i] as string).includes("/fs/read"));
    assert.equal(reads.length, 1);
    assert.equal(reads[0]?.range, "bytes=40000-");
    assert.match(x.err.join(""), /resuming at byte 40000 of 100000/);
  } finally {
    t.done();
    await h.close();
  }
});

test("cp resume: a smaller <local> continues from its size", async () => {
  const h = await hub(tree());
  const t = tmp();
  try {
    const dest = join(t.d, "a.bin");
    writeFileSync(dest, payload.subarray(0, 123));
    assert.equal(await runFs("cp", ["n:/d/a.bin", dest], { FILEDECK_URL: h.url }, harness().io), 0);
    assert.equal(sha(readFileSync(dest)), sha(payload));
    assert.ok(h.headers.some((x) => x.range === "bytes=123-"));
  } finally {
    t.done();
    await h.close();
  }
});

test("cp: a cut connection resumes inside one run", async () => {
  const h = await hub(tree());
  h.plan.set(2, "cut"); // request 1 is the stat
  const t = tmp();
  try {
    const dest = join(t.d, "a.bin");
    const x = harness();
    assert.equal(await runFs("cp", ["n:/d/a.bin", dest], { FILEDECK_URL: h.url }, x.io), 0);
    assert.equal(sha(readFileSync(dest)), sha(payload));
    const ranges = h.headers.map((x) => x.range).filter(Boolean);
    assert.equal(ranges[0], "bytes=0-");
    assert.match(ranges[1] as string, /^bytes=[1-9]\d*-99999$/);
  } finally {
    t.done();
    await h.close();
  }
});

test("cp: size check. A .part that is too large, a hub that ignores Range, and a short copy do not give a final file", async () => {
  const h = await hub(tree());
  const t = tmp();
  try {
    const dest = join(t.d, "a.bin");
    writeFileSync(dest + ".part", Buffer.alloc(100_001));
    const x = harness();
    assert.equal(await runFs("cp", ["n:/d/a.bin", dest], { FILEDECK_URL: h.url }, x.io), 1);
    assert.match(x.err.join(""), /larger/);
    assert.ok(!existsSync(dest));
    rmSync(dest + ".part");

    // a hub that sends 200 to a resume: the CLI stops and leaves the .part
    writeFileSync(dest + ".part", payload.subarray(0, 10));
    h.plan.set(h.hits.length + 2, "ignore-range");
    const y = harness();
    assert.equal(await runFs("cp", ["n:/d/a.bin", dest], { FILEDECK_URL: h.url }, y.io), 1);
    assert.match(y.err.join(""), /ignored the Range/);
    assert.ok(!existsSync(dest));
    assert.equal(statSync(dest + ".part").size, 10);

    // the file changed on the node: the size is not the size at the stat
    const stat = async () => new Response(JSON.stringify({ name: "a.bin", path: "/d/a.bin", type: "file", size: 100_001, mtime: 1, mode: 0o644 }), { status: 200 });
    const z = harness({ fetch: (async (u: string, i?: RequestInit) => ((u as string).includes("/fs/stat") ? stat() : fetch(u, i))) as never });
    rmSync(dest + ".part");
    assert.equal(await runFs("cp", ["n:/d/a.bin", dest], { FILEDECK_URL: h.url }, z.io), 1);
    assert.match(z.err.join(""), /changed on the node/);
    assert.ok(!existsSync(dest));
  } finally {
    t.done();
    await h.close();
  }
});

test("cp: a folder needs -r, and -r copies it recursively", async () => {
  const h = await hub(tree());
  const t = tmp();
  try {
    const x = harness();
    assert.equal(await runFs("cp", ["n:/d", join(t.d, "out")], { FILEDECK_URL: h.url }, x.io), 1);
    assert.match(x.err.join(""), /use -r/);
    assert.equal(await runFs("cp", ["-r", "n:/d", join(t.d, "out")], { FILEDECK_URL: h.url }, harness().io), 0);
    assert.equal(sha(readFileSync(join(t.d, "out", "a.bin"))), sha(payload));
    assert.equal(readFileSync(join(t.d, "out", "sub", "b.txt"), "utf8"), "hello\n");
    assert.equal(statSync(join(t.d, "out", "empty")).size, 0);
    // into an existing folder, the folder name is kept
    mkdirSync(join(t.d, "into"));
    assert.equal(await runFs("cp", ["-r", "n:/d", join(t.d, "into")], { FILEDECK_URL: h.url }, harness().io), 0);
    assert.equal(readFileSync(join(t.d, "into", "d", "sub", "b.txt"), "utf8"), "hello\n");
  } finally {
    t.done();
    await h.close();
  }
});

test("Ctrl-C stops cp with status 130 and keeps the .part", async () => {
  const h = await hub(tree());
  const t = tmp();
  try {
    const dest = join(t.d, "a.bin");
    const ac = new AbortController();
    const x = harness({ signal: ac.signal });
    const real = x.io.fetch;
    x.io.fetch = ((u: string, i?: RequestInit) => {
      if ((u as string).includes("/fs/read")) queueMicrotask(() => ac.abort());
      return real(u, i);
    }) as never;
    assert.equal(await runFs("cp", ["n:/d/a.bin", dest], { FILEDECK_URL: h.url }, x.io), 130);
    assert.ok(!existsSync(dest));
    assert.match(x.err.join(""), /interrupted; run the same command again/);
  } finally {
    t.done();
    await h.close();
  }
});
