import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import { apiTokenAuth } from "../src/api-token.ts";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { runFs } from "../src/fs-cli.ts";
import * as ops from "../src/fsops.ts";

test("apiTokenAuth: fs-read scope permits GET file read routes and refuses writes and debug", async () => {
  const app = new Hono();
  app.use("*", apiTokenAuth("secret-token-1234", undefined, ["fs-read"]));
  app.all("*", (c) => c.json({ ok: true }));

  const req = (method: string, p: string) =>
    app.request(p, { method, headers: { "x-filedeck-token": "secret-token-1234" } });

  assert.equal((await req("GET", "/api/nodes")).status, 200);
  assert.equal((await req("GET", "/api/nodes/hq0/api/mounts")).status, 200);
  assert.equal((await req("GET", "/api/nodes/hq0/api/fs/list?path=/")).status, 200);
  assert.equal((await req("GET", "/api/nodes/hq0/api/fs/stat?path=/a")).status, 200);
  assert.equal((await req("GET", "/api/nodes/hq0/api/fs/read?path=/a")).status, 200);
  assert.equal((await req("GET", "/api/nodes/hq0/api/fs/download?path=/a")).status, 200);
  // Writes, du, and debug are refused
  assert.equal((await req("POST", "/api/nodes/hq0/api/fs/delete")).status, 403);
  assert.equal((await req("PUT", "/api/nodes/hq0/api/fs/write?path=/a")).status, 403);
  assert.equal((await req("GET", "/api/nodes/hq0/api/du?path=/")).status, 403);
  assert.equal((await req("GET", "/api/nodes/hq0/api/debug/heap")).status, 403);
});

test("ops.list and /api/fs/list support cursor paging via after and limit", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-list-page-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const names = Array.from({ length: 12 }, (_, i) => `file-${String(i).padStart(2, "0")}.txt`);
  for (const n of names) fs.writeFileSync(path.join(dir, n), n);

  const p1 = await ops.list(dir, "/", false, { limit: 5 });
  assert.equal(p1.entries.length, 5);
  assert.equal(p1.truncated, true);
  assert.equal(p1.nextCursor, "file-04.txt");

  const p2 = await ops.list(dir, "/", false, { limit: 5, after: p1.nextCursor });
  assert.equal(p2.entries.length, 5);
  assert.equal(p2.truncated, true);
  assert.equal(p2.nextCursor, "file-09.txt");

  const p3 = await ops.list(dir, "/", false, { limit: 5, after: p2.nextCursor });
  assert.equal(p3.entries.length, 2);
  assert.equal(p3.truncated, false);
  assert.equal(p3.nextCursor, undefined);

  assert.deepEqual(
    [...p1.entries, ...p2.entries, ...p3.entries].map((e) => e.name),
    names,
  );

  // Via agent HTTP route
  const agent = createAgent(loadConfig({ FILEDECK_MODE: "agent", FILEDECK_ROOT: dir, FILEDECK_NODE: "n", FILEDECK_INDEX_DIR: "" }));
  t.after(() => (agent as unknown as { close?: () => Promise<void> }).close?.());
  const r1 = await agent.request("/api/fs/list?path=/&limit=4");
  assert.equal(r1.status, 200);
  const b1 = (await r1.json()) as { entries: { name: string }[]; truncated: boolean; nextCursor?: string };
  assert.equal(b1.entries.length, 4);
  assert.equal(b1.nextCursor, "file-03.txt");

  const rBad = await agent.request("/api/fs/list?path=/&limit=0");
  assert.equal(rBad.status, 400);
});

test("fs-cli ls follows nextCursor across pages without truncation warning", async (t) => {
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const after = u.searchParams.get("after");
    res.setHeader("content-type", "application/json");
    if (!after) {
      res.end(JSON.stringify({
        path: "/big",
        truncated: true,
        nextCursor: "b",
        entries: [
          { name: "a", path: "/big/a", type: "file", size: 1, mtime: 0, mode: 0o644 },
          { name: "b", path: "/big/b", type: "file", size: 2, mtime: 0, mode: 0o644 },
        ],
      }));
    } else {
      res.end(JSON.stringify({
        path: "/big",
        truncated: false,
        entries: [{ name: "c", path: "/big/c", type: "file", size: 3, mtime: 0, mode: 0o644 }],
      }));
    }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const port = (srv.address() as { port: number }).port;
  const out: string[] = [];
  const err: string[] = [];
  const code = await runFs("ls", ["n:/big"], { FILEDECK_URL: `http://127.0.0.1:${port}` }, {
    fetch,
    out: (s) => out.push(s),
    write: async () => undefined,
    err: (s) => err.push(s),
    sleep: async () => undefined,
    now: Date.now,
  });
  assert.equal(code, 0);
  assert.deepEqual(out, ["a\n", "b\n", "c\n"]);
  assert.deepEqual(err, []);
  assert.equal(hits.length, 2);
});
