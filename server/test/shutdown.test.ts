import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { installShutdown, runCleanupSteps } from "../src/shutdown.ts";
import { IndexCache } from "../src/index-cache.ts";

const listen = async (server: http.Server) => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
};
const get = (port: number) =>
  new Promise<string>((resolve, reject) =>
    http.get({ host: "127.0.0.1", port, agent: false }, (res) => {
      let b = "";
      res.on("data", (d) => (b += d));
      res.on("end", () => resolve(b));
    }).on("error", reject),
  );

test("shutdown exits even with an endless stream open", async () => {
  const server = http.createServer((_q, r) => {
    r.writeHead(200, { "content-type": "text/event-stream" });
    r.write("data: x\n\n"); // never ends
  });
  const port = await listen(server);
  const res = await new Promise<http.IncomingMessage>((r) => http.get({ port }, r));
  res.on("error", () => undefined);
  const code = await new Promise<number>((resolve) => installShutdown(server, () => undefined, { drainMs: 100, hardMs: 5_000, exit: resolve })());
  assert.equal(code, 0);
});

test("shutdown exits at the hard limit when cleanup hangs", async () => {
  const server = http.createServer();
  await listen(server);
  const keepAlive = setInterval(() => undefined, 1_000); // stands in for the live handles of a real process
  const code = await new Promise<number>((resolve) => installShutdown(server, () => new Promise(() => undefined), { drainMs: 50, hardMs: 200, exit: resolve })());
  clearInterval(keepAlive);
  assert.equal(code, 1);
});

test("an in-flight request finishes before exit, and cleanup waits for it", async () => {
  let cleaned = false;
  const server = http.createServer((_q, r) => setTimeout(() => r.end(cleaned ? "cleaned" : "open"), 1_000));
  const port = await listen(server);
  const body = get(port);
  await new Promise((r) => setTimeout(r, 100));
  let exited = false;
  const done = new Promise<number>((resolve) =>
    installShutdown(server, () => void (cleaned = true), { drainMs: 5_000, hardMs: 10_000, exit: (c) => ((exited = true), resolve(c)) })(),
  );
  assert.equal(exited, false);
  assert.equal(await body, "open");
  assert.equal(await done, 0);
  assert.equal(cleaned, true);
});

test("two servers (the hub and its identity listener): both stop accepting, and cleanup waits for a request on either", async () => {
  let cleaned = false;
  const slow = (_q: http.IncomingMessage, r: http.ServerResponse) => setTimeout(() => r.end(cleaned ? "cleaned" : "open"), 800);
  const a = http.createServer(slow);
  const b = http.createServer(slow);
  await listen(a);
  const pb = await listen(b);
  const body = get(pb);
  await new Promise((r) => setTimeout(r, 100));
  const done = new Promise<number>((resolve) => installShutdown([a, b], () => void (cleaned = true), { drainMs: 5_000, hardMs: 10_000, exit: resolve })());
  assert.equal(await body, "open", "the request on the second server finished before cleanup");
  assert.equal(await done, 0);
  assert.equal(cleaned, true);
  assert.equal(a.listening, false);
  assert.equal(b.listening, false);
});

test("a busy index file is not deleted", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-busy-"));
  const file = path.join(dir, "index.db");
  const a = new DatabaseSync(file); // rollback-journal mode: switching to WAL needs a lock another process holds
  a.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1); BEGIN EXCLUSIVE");
  const ino = fs.statSync(file).ino;
  new IndexCache(file, (async () => []) as never).close();
  assert.equal(fs.statSync(file).ino, ino); // same file: not deleted and recreated
  a.exec("COMMIT");
  assert.equal((a.prepare("SELECT x FROM t").get() as { x: number }).x, 1);
  a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("shutdown with a hold: the hard limit and the cleanup wait for it, however long it takes", async () => {
  const server = http.createServer();
  await listen(server);
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  const order: string[] = [];
  const done = new Promise<number>((resolve) =>
    installShutdown(server, () => void order.push("cleanup"), { drainMs: 50, hardMs: 100, hold: () => hold.then(() => void order.push("hold ended")), exit: (c) => (order.push(`exit ${c}`), resolve(c)) })(),
  );
  // far beyond hardMs and drainMs: nothing has cut the hold, and nothing has exited
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(order, []);
  release();
  assert.equal(await done, 0);
  assert.deepEqual(order, ["hold ended", "cleanup", "exit 0"]);
});

test("shutdown with a hold that never ends still exits at the hard limit once the hold is over, and a failed hold does not block", async () => {
  const server = http.createServer();
  await listen(server);
  const keepAlive = setInterval(() => undefined, 1_000);
  try {
    const code = await new Promise<number>((resolve) =>
      installShutdown(server, () => new Promise(() => undefined), { drainMs: 50, hardMs: 150, hold: () => Promise.reject(new Error("drain failed")), exit: resolve })(),
    );
    assert.equal(code, 1, "the cleanup hangs, so the hard limit ends it");
  } finally {
    clearInterval(keepAlive);
  }
});

const drainCode = async (cleanup: () => Promise<void> | void, opts: { hold?: () => "forced" | "active" } = {}) => {
  const server = http.createServer();
  await listen(server);
  const keepAlive = setInterval(() => undefined, 1_000);
  const code = await new Promise<number>((resolve) => installShutdown(server, cleanup, { drainMs: 50, hardMs: 5_000, exit: resolve, ...opts })());
  clearInterval(keepAlive);
  return code;
};
const quiet = async <T>(fn: () => Promise<T>) => {
  const original = console.error;
  console.error = () => undefined;
  try {
    return await fn();
  } finally {
    console.error = original;
  }
};

test("cleanup: mcp.stop rejects, app.close still runs, exit code is 1", async () => {
  let appClosed = false;
  const code = await quiet(() => drainCode(() => runCleanupSteps([() => Promise.reject(new Error("mcp stop failed")), () => void (appClosed = true)])));
  assert.equal(appClosed, true);
  assert.equal(code, 1);
});

test("cleanup: app.close rejects, exit code is 1", async () => {
  let mcpStopped = false;
  const code = await quiet(() => drainCode(() => runCleanupSteps([() => void (mcpStopped = true), () => Promise.reject(new Error("close failed"))])));
  assert.equal(mcpStopped, true);
  assert.equal(code, 1);
});

test("cleanup: a failed step is logged with its name, and a nested failure is not logged twice", async () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (line: unknown) => { lines.push(String(line)); };
  try {
    const inner = () => runCleanupSteps([{ name: "inner", run: () => Promise.reject(new Error("boom")) }]);
    await assert.rejects(runCleanupSteps([{ name: "mcp stop", run: () => Promise.reject(new Error("stop failed")) }, () => Promise.reject(new Error("plain")), { name: "app close", run: inner }]));
  } finally {
    console.error = original;
  }
  assert.deepEqual(lines, [
    "shutdown: cleanup step mcp stop failed: stop failed",
    "shutdown: cleanup step 2 of 3 failed: plain",
    "shutdown: cleanup step inner failed: boom",
  ]);
});

test("cleanup: both steps succeed, exit code is 0", async () => {
  const ran: string[] = [];
  const code = await drainCode(() => runCleanupSteps([() => void ran.push("mcp"), () => void ran.push("app")]));
  assert.deepEqual(ran, ["mcp", "app"]);
  assert.equal(code, 0);
});

test("cleanup: a forced drain exits 1 even when cleanup succeeds", async () => {
  const code = await quiet(() => drainCode(() => runCleanupSteps([() => undefined]), { hold: () => "forced" }));
  assert.equal(code, 1);
});
