// The hub's drain: readiness fails first; then it stops accepting, finishes what is in flight, and exits when drained. No timer decides any of it: the grace period of
// the pod is only the ceiling at which the process is killed.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createConnection, type AddressInfo } from "node:net";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { CompareSession } from "../src/cmp-engine.ts";
import { registerHubDiff } from "../src/diff-hub.ts";
import { VaultSwitch, VaultWriteFailed } from "../src/vault-switch.ts";
import { StreamDrain } from "../src/hub-ready.ts";
import { installShutdown } from "../src/shutdown.ts";
import { trackTimers } from "./timer-probe.ts";

const listen = async (server: http.Server) => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const agent = () => new http.Agent({ keepAlive: true, maxSockets: 4 });
const fetchText = (port: number, a: http.Agent, p = "/") =>
  new Promise<string>((resolve, reject) =>
    http.get({ host: "127.0.0.1", port, path: p, agent: a }, (res) => {
      let b = "";
      res.on("data", (d) => (b += d));
      res.on("end", () => resolve(b));
    }).on("error", reject),
  );

// A fresh connection can fail before headers while the listener closes.
async function waitForListenerToClose(url: string, signal: AbortSignal): Promise<void> {
  for (;;) {
    const response = await fetch(url + "/healthz", { headers: { Connection: "close" }, signal: signal }).catch((error: NodeJS.ErrnoException) => {
      const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "UND_ERR_SOCKET") return undefined;
      throw error;
    });
    if (!response) return;
    await response.text();
  }
}

test("untimed drain: it waits for the request in flight with no timer, closes idle connections, and exits when drained", async () => {
  const log: string[] = [];
  let finish!: () => void;
  const inFlight = new Promise<void>((r) => (finish = r));
  const server = http.createServer((q, r) => {
    if (q.url === "/slow") void inFlight.then(() => r.end("slow done"));
    else r.end("ok");
  });
  const port = await listen(server);
  // (the shutdown is installed at start, as in main.ts: it returns the function that a signal calls)
  const probe = trackTimers();
  const stop = installShutdown(server, () => void log.push("cleanup"), {
    untimed: true,
    onSignal: () => void log.push("readiness fails"),
    afterClose: () => void log.push("streams end"),
    exit: (code) => void log.push(`exit ${code}`),
  });
  const keep = agent();
  assert.equal(await fetchText(port, keep), "ok"); // an idle keep-alive connection is left open
  const slow = fetchText(port, keep, "/slow");
  await sleep(50);
  try {
    stop();
    assert.deepEqual(log, ["readiness fails", "streams end"], "readiness fails first, then the work that never ends is ended");
    assert.equal(server.listening, false, "no new connection is accepted");
    await assert.rejects(fetchText(port, agent()), /ECONNREFUSED/);
    await sleep(100);
    assert.deepEqual(log, ["readiness fails", "streams end"], "the request in flight holds the exit, however long it takes");
    assert.equal(probe.active(), 0, "no timer runs the drain: nothing cuts a socket and nothing exits on a clock");
    finish();
    assert.equal(await slow, "slow done", "the request in flight finished");
    await sleep(50);
    assert.deepEqual(log, ["readiness fails", "streams end", "cleanup", "exit 0"]);
    assert.equal(probe.active(), 0);
  } finally {
    probe.restore();
    keep.destroy();
  }
});

test("untimed drain with nothing in flight exits at once, and a second signal exits at once", async () => {
  const codes: number[] = [];
  const server = http.createServer((_q, r) => r.end("ok"));
  const port = await listen(server);
  const keep = agent();
  await fetchText(port, keep);
  const stop = installShutdown(server, () => undefined, { untimed: true, exit: (c) => void codes.push(c) });
  stop();
  await sleep(50);
  assert.deepEqual(codes, [0], "the idle keep-alive connection did not hold the drain");
  stop();
  assert.deepEqual(codes, [0, 1]);
  keep.destroy();
});

test("agent SIGTERM withdraws readiness for all pipelined probes on an active connection", { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "filedeck-agent-drain-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const preload = `
    import { Server } from "node:http";
    const emit = Server.prototype.emit;
    let held;
    Server.prototype.emit = function (event, ...args) {
      if (event === "request") {
        const [req, res] = args;
        if (req.url === "/hold") {
          held = res;
          console.log("agent request held");
          return true;
        }
        if (held && req.url === "/readyz" && req.headers.connection === "close") {
          held.end("done");
          held = undefined;
        }
      }
      return emit.call(this, event, ...args);
    };
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--import", `data:text/javascript,${encodeURIComponent(preload)}`, "src/main.ts"], {
    cwd: join(import.meta.dirname, ".."),
    env: {
      PATH: process.env.PATH,
      FILEDECK_MODE: "agent",
      FILEDECK_HOST: "127.0.0.1",
      FILEDECK_ROOT: dir,
      FILEDECK_GROUPS_FILL: "off",
      XDG_STATE_HOME: dir,
      PORT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  const exited = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  const lines = createInterface({ input: child.stdout });
  t.after(() => lines.close());
  const listening = deferred<number>();
  const held = deferred();
  lines.on("line", (line) => {
    const port = /^filedeck agent listening on :(\d+)/.exec(line)?.[1];
    if (port) listening.resolve(Number(port));
    if (line === "agent request held") held.resolve();
  });
  const port = await Promise.race([
    listening.promise,
    exited.then(([code, signal]) => assert.fail(`agent stopped early (${code ?? signal}): ${errors}`)),
  ]);
  const url = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(url + "/readyz")).status, 200);
  const socket = createConnection({ port, host: "127.0.0.1" });
  t.after(() => socket.destroy());
  let replies = "";
  socket.setEncoding("utf8").on("data", (chunk: string) => { replies += chunk; });
  const ended = once(socket, "end");
  void ended.catch(() => undefined);
  socket.write("GET /hold HTTP/1.1\r\nHost: localhost\r\n\r\n");
  await held.promise;
  assert.equal(child.kill("SIGTERM"), true);
  await waitForListenerToClose(url, t.signal);
  socket.write(
    "GET /readyz HTTP/1.1\r\nHost: localhost\r\n\r\n" +
    "GET /readyz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
  );
  await ended;
  assert.deepEqual([...replies.matchAll(/HTTP\/1\.1 (\d+)/g)].map((match) => match[1]), ["200", "503", "503"]);
  assert.deepEqual(await exited, [0, null], errors);
});

for (const phase of ["vault migration", "listener setup"]) {
  test(`hub SIGTERM during ${phase} exits cleanly before serving`, { timeout: 30_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "filedeck-startup-drain-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const vault = join(dir, "vault.sqlite");
    const migrating = phase === "vault migration";
    if (migrating) {
      const db = new DatabaseSync(vault);
      db.exec(`
        CREATE TABLE entries (
          id TEXT PRIMARY KEY, node TEXT, scope TEXT, path TEXT, fid TEXT,
          remembered INTEGER, created INTEGER, last_used INTEGER, blob BLOB
        );
        INSERT INTO entries VALUES ('old-entry', 'n', 'archive', '/x', NULL, 1, 0, 0, X'01');
      `);
      db.close();
    }

    const preload = `
      import { Server } from "node:net";
      import { DatabaseSync } from "node:sqlite";
      const listen = Server.prototype.listen;
      Server.prototype.listen = function (...args) {
        console.log("web listen called");
        if (!${migrating}) process.kill(process.pid, "SIGTERM");
        return listen.apply(this, args);
      };
      if (${migrating}) {
        const exec = DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec = function (sql) {
          const result = exec.call(this, sql);
          if (sql === "BEGIN IMMEDIATE") {
            console.log("migration transaction started");
            process.kill(process.pid, "SIGTERM");
          }
          return result;
        };
      }
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--import", `data:text/javascript,${encodeURIComponent(preload)}`, "src/main.ts"], {
      cwd: join(import.meta.dirname, ".."),
      env: {
        PATH: process.env.PATH,
        FILEDECK_MODE: "hub",
        FILEDECK_HOST: "127.0.0.1",
        FILEDECK_HUB_HA_DRAIN: "1",
        FILEDECK_VAULT_FILE: vault,
        FILEDECK_VAULT_KEY: "test-key-long-enough-for-the-startup-vault",
        FILEDECK_JOBS_FILE: join(dir, "jobs.sqlite"),
        FILEDECK_PUSH_FILE: join(dir, "push.sqlite"),
        XDG_STATE_HOME: dir,
        PORT: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    const exited = once(child, "close");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    });
    const status = await exited;
    assert.deepEqual(status, [0, null], output);
    assert.doesNotMatch(output, /filedeck hub listening/);
    if (migrating) {
      assert.match(output, /migration transaction started/);
      assert.doesNotMatch(output, /web listen called/);
      const db = new DatabaseSync(vault, { readOnly: true });
      t.after(() => db.close());
      assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
      assert.equal(db.prepare("SELECT owner FROM entries WHERE id = 'old-entry'").get()?.owner, null);
      assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'entries_key'").get()?.name, "entries_key");
    } else {
      assert.match(output, /web listen called/);
    }
  });
}

for (const mcpStarting of [false, true]) {
  test(mcpStarting
    ? "HA SIGTERM while MCP waits for grants withdraws readiness and finishes an admitted request"
    : "HA SIGTERM finishes an in-flight request, sends the SSE reconnect event and exits cleanly", { timeout: 60_000 }, async (t) => {
    const requestStarted = deferred();
    const release = deferred();
    const upstream = http.createServer((req, res) => {
      if (req.url === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: live\n\n");
      } else if (req.url === "/api/slow") {
        requestStarted.resolve();
        void release.promise.then(() => res.end("done"));
      } else {
        res.writeHead(404).end();
      }
    });
    const upstreamPort = await listen(upstream);
    t.after(() => {
      release.resolve();
      upstream.close();
      upstream.closeAllConnections();
    });
    const dir = await mkdtemp(join(tmpdir(), "filedeck-ha-drain-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "index.html"), "<!doctype html><title>FileDeck</title>");
    const args = ["--import", "tsx"];
    const mcpEnv: Record<string, string> = {};
    if (mcpStarting) {
      const grants = join(dir, "grants.json");
      await writeFile(grants, "[]");
      const preload = `
        import fs from "node:fs";
        import { once } from "node:events";
        import { syncBuiltinESMExports } from "node:module";
        const readFile = fs.promises.readFile;
        fs.promises.readFile = async (file, options) => {
          if (file !== process.env.FILEDECK_MCP_GRANTS_FILE) return readFile(file, options);
          console.log("MCP grants read started");
          const signal = options?.signal;
          await (signal ? once(signal, "abort") : new Promise(() => {}));
          console.log("MCP grants read cancelled");
          signal.throwIfAborted();
        };
        syncBuiltinESMExports();
      `;
      args.push("--import", `data:text/javascript,${encodeURIComponent(preload)}`);
      Object.assign(mcpEnv, {
        FILEDECK_MCP_PORT: String(upstreamPort),
        FILEDECK_MCP_ALLOW_PLAINTEXT: "1",
        FILEDECK_MCP_GRANTS_FILE: grants,
      });
    }
    const child = spawn(process.execPath, [...args, "src/main.ts"], {
      cwd: join(import.meta.dirname, ".."),
      env: {
        PATH: process.env.PATH,
        FILEDECK_MODE: "hub",
        FILEDECK_HOST: "127.0.0.1",
        FILEDECK_HUB_HA_DRAIN: "1",
        FILEDECK_STATIC: dir,
        FILEDECK_VAULT_FILE: ":memory:",
        FILEDECK_JOBS_FILE: join(dir, "jobs.sqlite"),
        FILEDECK_PUSH_FILE: join(dir, "push.sqlite"),
        NODES: `n=http://127.0.0.1:${upstreamPort}`,
        PORT: "0",
        ...mcpEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
    const exited = once(child, "close");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    });
    const lines = createInterface({ input: child.stdout });
    t.after(() => lines.close());
    const listening = deferred<number>();
    const grantsStarted = deferred();
    const grantsCancelled = deferred();
    lines.on("line", (line) => {
      if (line === "MCP grants read started") grantsStarted.resolve();
      if (line === "MCP grants read cancelled") grantsCancelled.resolve();
      const port = /^filedeck hub listening on :(\d+)/.exec(line)?.[1];
      if (port) listening.resolve(Number(port));
    });
    const port = await Promise.race([
      listening.promise,
      exited.then(([code, signal]) => assert.fail(`hub stopped before listening: ${code ?? signal}`)),
    ]);
    const url = `http://127.0.0.1:${port}`;
    if (mcpStarting) await grantsStarted.promise;
    assert.equal((await fetch(url + "/readyz")).status, 200);
    const response = await fetch(url + "/api/nodes/n/api/events");
    assert.equal(response.status, 200);
    const sse = response.body!.getReader();
    const decoder = new TextDecoder();
    assert.equal(decoder.decode((await sse.read()).value), "data: live\n\n");

    const socket = createConnection({ port, host: "127.0.0.1" });
    t.after(() => socket.destroy());
    let replies = "";
    socket.setEncoding("utf8").on("data", (chunk: string) => { replies += chunk; });
    const repliesEnded = once(socket, "end");
    void repliesEnded.catch(() => undefined);
    socket.write("GET /api/nodes/n/api/slow HTTP/1.1\r\nHost: localhost\r\n\r\n");
    await requestStarted.promise;
    assert.equal(child.kill("SIGTERM"), true);
    await waitForListenerToClose(url, t.signal);
    assert.equal(child.exitCode, null, "the admitted request holds the process open");
    assert.equal(child.signalCode, null);
    if (mcpStarting) await grantsCancelled.promise;
    // This connection still accepts a pipelined probe. Its response follows the earlier response.
    socket.write("GET /readyz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    release.resolve();
    await repliesEnded;
    assert.match(replies, /^HTTP\/1\.1 200 [^\r]+\r\n[\s\S]*\r\n\r\ndoneHTTP\/1\.1 503 /);
    assert.match(replies, /not ready$/);
    let final = "";
    for (;;) {
      const chunk = await sse.read();
      if (chunk.done) break;
      final += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(final, /event: reconnect\nretry: 1000\ndata: \{\}/);
    assert.deepEqual(await exited, [0, null], errors);
    assert.doesNotMatch(errors, /AbortError|cannot start|not started|EADDRINUSE/);
  });
}

test("HA SIGTERM exits with code 1 when MCP reaches the shared deadline after web drains", { timeout: 30_000 }, async (t) => {
  const started = deferred();
  const upstream = http.createServer((req, res) => {
    if (req.url?.startsWith("/api/fs/stat?")) started.resolve();
    else res.writeHead(404).end();
  });
  const upstreamPort = await listen(upstream);
  t.after(() => {
    upstream.close();
    upstream.closeAllConnections();
  });
  const reservation = http.createServer();
  const mcpPort = await listen(reservation);
  await new Promise<void>((done) => reservation.close(() => done()));

  const dir = await mkdtemp(join(tmpdir(), "filedeck-mcp-deadline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, "token");
  const grants = join(dir, "grants.json");
  const token = "filedeck-test-token-at-least-32-bytes";
  await writeFile(tokenFile, token);
  await writeFile(grants, JSON.stringify([{ id: "test", tokenFile, resources: ["filedeck://"], tools: ["*"] }]));
  const preload = `
    import timers from "node:timers/promises";
    import { once } from "node:events";
    import { syncBuiltinESMExports } from "node:module";
    const delay = timers.setTimeout;
    timers.setTimeout = (ms, ...args) => ms === 80_000 ? once(process, "SIGUSR2").then(() => undefined) : delay(ms, ...args);
    syncBuiltinESMExports();
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--import", `data:text/javascript,${encodeURIComponent(preload)}`, "src/main.ts"], {
    cwd: join(import.meta.dirname, ".."),
    env: {
      PATH: process.env.PATH,
      FILEDECK_MODE: "hub",
      FILEDECK_HOST: "127.0.0.1",
      FILEDECK_HUB_HA_DRAIN: "1",
      FILEDECK_VAULT_FILE: ":memory:",
      FILEDECK_JOBS_FILE: join(dir, "jobs.sqlite"),
      FILEDECK_PUSH_FILE: join(dir, "push.sqlite"),
      FILEDECK_MCP_PORT: String(mcpPort),
      FILEDECK_MCP_ALLOW_PLAINTEXT: "1",
      FILEDECK_MCP_GRANTS_FILE: grants,
      NODES: `n=http://127.0.0.1:${upstreamPort}`,
      PORT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  const exited = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  const lines = createInterface({ input: child.stdout });
  t.after(() => lines.close());
  const webReady = deferred<number>();
  const mcpReady = deferred();
  lines.on("line", (line) => {
    const port = /^filedeck hub listening on :(\d+)/.exec(line)?.[1];
    if (port) webReady.resolve(Number(port));
    if (line.startsWith("filedeck mcp listening")) mcpReady.resolve();
  });
  const [webPort] = await Promise.race([
    Promise.all([webReady.promise, mcpReady.promise]),
    exited.then(([code, signal]) => assert.fail(`hub stopped early (${code ?? signal}): ${errors}`)),
  ]);
  const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  const init = await fetch(mcpUrl, {
    method: "POST", headers, body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    }),
  });
  assert.equal(init.status, 200);
  const session = init.headers.get("mcp-session-id");
  assert.ok(session);
  await init.text();
  const slow = fetch(mcpUrl, {
    method: "POST", headers: { ...headers, "mcp-session-id": session }, body: JSON.stringify({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "filedeck_stat", arguments: { node: "n", path: "/data/test.txt" } },
    }),
    signal: t.signal,
  }).then((response) => response.text()).catch(() => "");
  await started.promise;
  assert.equal(child.kill("SIGTERM"), true);
  await waitForListenerToClose(`http://127.0.0.1:${webPort}`, t.signal);
  assert.equal(child.exitCode, null, "MCP still holds the process open");
  assert.equal(child.kill("SIGUSR2"), true);
  assert.deepEqual(await exited, [1, null], errors);
  assert.match(errors, /mcp: forced drain at the deadline/);
  assert.doesNotMatch(await slow, /"id":2/);
});

for (const mode of ["clean", "cancelled", "forced", "forced-connected"] as const) {
  const remainsConnected = mode === "forced-connected";
  const forced = remainsConnected || mode === "forced";
  test(remainsConnected ? "HA shutdown fences a late vault write while the HTTP connection is still open"
    : `HA shutdown after a client disconnects: ${mode}`, { timeout: 10_000 }, async (t) => {
    const app = new Hono();
    const streams = new StreamDrain(true);
    const started = deferred();
    const release = deferred();
    const exited = deferred<number>();
    const log: string[] = [];
    const cancelled = deferred();
    const write = deferred<unknown>();
    const store = new VaultSwitch();
    let cleanupStarted = false;
    t.after(() => cleanupStarted ? undefined : store.close());
    t.mock.method(console, "error", (message: string) => log.push(message));
    app.use("*", streams.admit);
    app.get("/slow", async (c) => {
      c.get("hubDrainSignal")!.addEventListener("abort", () => {
        log.push("cancel requested");
        cancelled.resolve();
      }, { once: true });
      started.resolve();
      await release.promise;
      try {
        write.resolve(await store.put("n", "/archive.zip", "test"));
      } catch (error) {
        write.resolve(error);
      }
      log.push("handler finished");
      return c.text("done");
    });
    const server = await new Promise<http.Server>((resolve) => {
      const listener = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(listener as http.Server));
    });
    const responseClosed = deferred();
    server.once("request", (_req, res) => res.once("close", responseClosed.resolve));
    const request = http.get({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path: "/slow" });
    request.on("error", () => {});
    t.after(() => {
      release.resolve();
      request.destroy();
      server.close();
      server.closeAllConnections();
    });
    const deadline = deferred();
    const stop = installShutdown(server, async () => {
      cleanupStarted = true;
      assert.ok(store.get("n", "/archive.zip", undefined, false), "the handler wrote before cleanup");
      await store.close();
      log.push("store closed");
    }, {
      fenceWrites: () => store.fenceWrites(),
      onSignal: () => streams.begin(),
      hold: () => streams.finish(deadline.promise, undefined, forced ? 20 : 5_000),
      boundHold: true,
      exit: (code) => {
        log.push("exit");
        exited.resolve(code);
      },
    });
    await started.promise;
    if (!remainsConnected) {
      request.destroy();
      await responseClosed.promise;
    }

    const listenerClosed = once(server, "close");
    stop();
    if (!remainsConnected) await listenerClosed;
    await setImmediate();
    assert.deepEqual(log, [], "store cleanup and exit wait even after the HTTP listener closes");
    if (mode !== "clean") {
      void delay(5).then(() => deadline.resolve());
      await cancelled.promise;
      assert.match(log[0]!, /forced drain .* GET \/slow/);
      assert.deepEqual(log.slice(1), ["cancel requested"], "stores stay open when cancellation starts");
    }
    if (!forced) release.resolve();
    assert.equal(await exited.promise, mode === "clean" ? 0 : 1);
    if (forced) {
      assert.match(log[2]!, /handlers still active after the cancellation grace: GET \/slow/);
      assert.deepEqual(log.slice(3), ["shutdown: forced exit", "exit"]);
      assert.equal(cleanupStarted, false);
      release.resolve();
      const error = await write.promise;
      assert.ok(error instanceof VaultWriteFailed);
      assert.match(error.message, /retry/);
      await responseClosed.promise;
      assert.equal(store.hasNode("n"), false);
      assert.throws(() => store.vault.put("n", "/archive.zip", "test"), /readonly/);
    } else {
      assert.deepEqual(log.slice(-3), ["handler finished", "store closed", "exit"]);
    }
  });
}

test("HA shutdown exits with code 1 when the socket timer cuts a metrics request", { timeout: 5_000 }, async (t) => {
  const web = http.createServer();
  const metrics = http.createServer();
  await listen(web);
  const port = await listen(metrics);
  const log = t.mock.method(console, "error", () => {});
  const cleanup = t.mock.fn();
  const exited = deferred<number>();
  const stop = installShutdown([web, metrics], cleanup, {
    boundHold: true,
    hold: async () => {},
    drainMs: 20,
    exit: exited.resolve,
  });
  const request = http.get({ host: "127.0.0.1", port, path: "/metrics", agent: false });
  t.after(() => {
    request.destroy();
    web.close();
    metrics.close();
    metrics.closeAllConnections();
  });
  const failed = once(request, "error");
  await once(metrics, "request");
  stop();
  const [error] = await failed;
  assert.equal(error.code, "ECONNRESET");
  assert.equal(await exited.promise, 1);
  assert.equal(cleanup.mock.callCount(), 1);
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [
    ["shutdown: forced socket closure cut 1 unfinished request(s)"],
  ]);
});

test("HA shutdown exits with code 1 if the hold exceeds the hard limit", { timeout: 5_000 }, async (t) => {
  const server = http.createServer();
  const port = await listen(server);
  const request = http.get({ host: "127.0.0.1", port, agent: false });
  request.on("error", () => {});
  t.after(() => {
    request.destroy();
    server.close();
    server.closeAllConnections();
  });
  await once(server, "request");
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { exit = resolve; });
  const stop = installShutdown(server, () => assert.fail("cleanup ran before the hold finished"), {
    boundHold: true,
    drainMs: 1_000,
    hardMs: 100,
    hold: () => new Promise(() => {}),
    exit,
  });
  stop();
  assert.equal(await exited, 1);
});

test("HA drain closes streams when the deadline expires with work still pending", async () => {
  const streams = new StreamDrain(true);
  const stream = streams.track(new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } }));
  streams.begin();
  let expire!: () => void;
  const deadline = new Promise<void>((resolve) => { expire = resolve; });
  const drained = streams.finish(deadline, () => new Promise(() => {}), 0);
  expire();
  await drained;
  assert.match(await stream.text(), /event: reconnect/);
});

test("HA shutdown cancels a compare behind a finite download and leaves its active database open", { timeout: 10_000 }, async (t) => {
  const started = deferred<CompareSession>();
  const cancelled = deferred();
  const release = deferred();
  t.mock.method(CompareSession.prototype, "run", async function (this: CompareSession, signal: AbortSignal) {
    signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
    started.resolve(this);
    await release.promise;
  });
  t.mock.method(CompareSession.prototype, "startLive", () => {});
  const app = new Hono();
  const streams = new StreamDrain(true);
  app.use("*", streams.admit);
  app.get("/download", () => new Response(new ReadableStream({
    start: (controller) => controller.enqueue(new Uint8Array([0])),
  }), { headers: { "content-length": "2" } }));
  const diffs = registerHubDiff(app, new Map([["n", { fetch: async () => assert.fail("unexpected agent call") }]]));
  const server = await new Promise<http.Server>((resolve) => {
    const listener = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(listener as http.Server));
  });
  t.after(async () => {
    release.resolve();
    await diffs.finishWork(new AbortController().signal);
    diffs.closeSessions();
    server.close();
    server.closeAllConnections();
  });
  const reply = await app.request("/api/diff/jobs", {
    method: "POST",
    body: JSON.stringify({ left: { node: "n", path: "/left" }, right: { node: "n", path: "/right" } }),
  });
  assert.equal(reply.status, 202);
  const compare = await started.promise;

  const request = http.get({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path: "/download" });
  request.on("error", () => {});
  t.after(() => request.destroy());
  const [response] = await once(request, "response");
  assert.equal(response.statusCode, 200);
  response.on("error", () => {});
  response.resume();
  const socketClosed = once(response, "close").catch(() => undefined);

  const deadline = deferred();
  const exited = deferred<number>();
  const fence = t.mock.fn();
  const cleanup = t.mock.fn(diffs.closeSessions);
  const stop = installShutdown(server, cleanup, {
    onSignal: () => streams.begin(),
    hold: () => streams.finish(deadline.promise, diffs.finishWork, 20),
    fenceWrites: fence,
    boundHold: true,
    exit: exited.resolve,
  });
  stop();
  deadline.resolve();
  assert.equal(await exited.promise, 1);
  await cancelled.promise;
  await socketClosed;
  assert.equal(fence.mock.callCount(), 1);
  assert.equal(cleanup.mock.callCount(), 0);
  assert.doesNotThrow(() => compare.folder(""));
});
