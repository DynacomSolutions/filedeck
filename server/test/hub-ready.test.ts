// The hub's readiness (/readyz, a real warm check) and its drain. Liveness (/healthz) is a plain answer on the same listener.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { createHub } from "./hub-fixture.ts";
import { loadConfig } from "../src/config.ts";
import { StreamDrain } from "../src/hub-ready.ts";
import { installShutdown } from "../src/shutdown.ts";

const INDEX = `<!doctype html><html><head><title>%%TITLE%%</title><link rel="icon" href="%%ICON%%" /><script>%%BOOT%%</script></head><body><div id="root"></div></body></html>`;
let tmp: string;
let web: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-ready-")));
  web = path.join(tmp, "web");
  fs.mkdirSync(web);
  fs.writeFileSync(path.join(web, "index.html"), INDEX);
});
after(async () => {
  for (const c of closers) await Promise.resolve(c()).catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
});
const hubWith = (env: Record<string, string> = {}, staticDir = web) => {
  const hub = createHub(loadConfig({ FILEDECK_MODE: "hub", FILEDECK_STATIC: staticDir, ...env } as never));
  closers.push(() => hub.close());
  return hub;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("readiness is 200 when the page shell renders and the vault answers a read; liveness is a plain ok", async () => {
  const hub = hubWith();
  const ready = await hub.request("/readyz");
  assert.equal(ready.status, 200);
  assert.equal(await ready.text(), "ready");
  assert.equal(await (await hub.request("/healthz")).text(), "ok");
});

test("readiness is 503 when the page shell does not render, and liveness stays up", async () => {
  const empty = path.join(tmp, "empty");
  fs.mkdirSync(empty);
  const hub = hubWith({}, empty);
  const res = await hub.request("/readyz");
  assert.equal(res.status, 503);
  assert.equal(await res.text(), "not ready");
  assert.equal((await hub.request("/healthz")).status, 200, "a hub without its web files is alive: a restart would not fix it");
  // the files come: the same pod turns ready, with no restart
  fs.writeFileSync(path.join(empty, "index.html"), INDEX);
  assert.equal((await hub.request("/readyz")).status, 200);
});

test("readiness is 503 when the vault does not answer a read", async () => {
  const hub = hubWith();
  assert.equal((await hub.request("/readyz")).status, 200);
  hub.vault.close(); // a closed vault file: every read throws
  assert.equal((await hub.request("/readyz")).status, 503);
  assert.equal((await hub.request("/healthz")).status, 200);
});

test("from the start of the drain readiness is 503 for good, and liveness is still ok", async () => {
  const hub = hubWith();
  assert.equal((await hub.request("/readyz")).status, 200);
  await hub.leave();
  assert.equal((await hub.request("/readyz")).status, 503);
  assert.equal((await hub.request("/healthz")).status, 200);
  assert.equal((await hub.request("/readyz")).status, 503, "it never turns back");
});

test("both probes answer without a sign-in and with a host list, as /healthz does", async () => {
  const hub = hubWith({ FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-secret-ready", FILEDECK_ALLOWED_HOSTS: "files.example" });
  for (const p of ["/healthz", "/readyz"]) {
    const res = await hub.request(p, { headers: { host: "10.1.2.3:8080" } });
    assert.equal(res.status, 200, p);
  }
  assert.equal((await hub.request("/api/nodes", { headers: { host: "10.1.2.3:8080" } })).status === 200, false);
});

test("the streams of a drain: an event stream ends when told, any other answer passes through, and a stream that comes later ends at once", async () => {
  const drain = new StreamDrain();
  let upstreamCancelled = false;
  const endless = () => new Response(new ReadableStream<Uint8Array>({
    start: (c) => void c.enqueue(new TextEncoder().encode("data: x\n\n")),
    cancel: () => void (upstreamCancelled = true),
  }), { headers: { "content-type": "text/event-stream" } });
  const stream = drain.track(endless());
  const reader = stream.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: x\n\n");
  const pending = reader.read();
  drain.end();
  assert.equal((await pending).done, true, "the client's read ends");
  await sleep(10);
  assert.equal(upstreamCancelled, true, "the upstream request is cut");
  // an upstream that fails fails the answer: it never reads as a complete one
  const failing = new StreamDrain().track(new Response(new ReadableStream<Uint8Array>({ pull: (c) => void c.error(new Error("cut")) }), { headers: { "content-type": "application/x-ndjson" } }));
  await assert.rejects(failing.body!.getReader().read(), /cut/);
  const late = drain.track(endless());
  assert.equal((await late.body?.getReader().read())?.done ?? true, true);
});

test("a finite NDJSON answer (a listing, a search) is not ended by the drain: it finishes with every line; an event stream of the same hub is ended", async () => {
  const agent = http.createServer((q, r) => {
    if (q.url?.startsWith("/api/fs/list")) {
      r.writeHead(200, { "content-type": "application/x-ndjson" });
      r.write('{"n":1}\n');
      setTimeout(() => r.end('{"n":2}\n{"done":true}\n'), 300);
    } else if (q.url === "/api/events") {
      r.writeHead(200, { "content-type": "text/event-stream" });
      r.write("data: hello\n\n");
    } else r.end("{}");
  });
  await new Promise<void>((r) => agent.listen(0, "127.0.0.1", r));
  closers.push(() => void (agent.close(), agent.closeAllConnections()));
  const hub = hubWith({ NODES: `n=http://127.0.0.1:${(agent.address() as AddressInfo).port}` });
  const listing = await hub.request("/api/nodes/n/api/fs/list?path=/");
  const events = await hub.request("/api/nodes/n/api/events");
  const eventsReader = events.body!.getReader();
  await eventsReader.read();
  const eventsEnd = eventsReader.read();
  hub.endStreams();
  assert.equal((await eventsEnd).done, true, "the event stream ended");
  const text = await listing.text();
  assert.equal(text, '{"n":1}\n{"n":2}\n{"done":true}\n', "the listing finished with every line, after the drain began");
});

test("readiness reads the vault and writes nothing: no entry is purged, and the file does not change", async () => {
  const file = path.join(tmp, "vault-ready.db");
  const hub = hubWith({ FILEDECK_VAULT_FILE: file, FILEDECK_VAULT_KEY: "k".repeat(32), FILEDECK_VAULT_TTL_SECONDS: "1" });
  hub.vault.put("n", "/secret.zip", "pw");
  await sleep(1200); // the entry has expired: a read that purges would delete it
  const before = fs.statSync(file).mtimeMs;
  for (let i = 0; i < 5; i++) assert.equal((await hub.request("/readyz")).status, 200);
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = (db.prepare("SELECT COUNT(*) AS n FROM entries").get() as { n: number }).n;
  db.close();
  assert.equal(rows, 1, "the expired entry is still in the file: readiness purged nothing");
  assert.equal(fs.statSync(file).mtimeMs, before);
});

test("the drain order on a real listener: readiness fails first, then it stops accepting, the stream ends, the request in flight finishes, and it exits when drained", async () => {
  const agent = http.createServer((q, r) => {
    if (q.url === "/api/events") {
      r.writeHead(200, { "content-type": "text/event-stream" });
      r.write("data: hello\n\n"); // never ends
    } else if (q.url?.endsWith("/slow")) setTimeout(() => r.end("slow done"), 300);
    else r.end("{}");
  });
  await new Promise<void>((r) => agent.listen(0, "127.0.0.1", r));
  closers.push(() => void (agent.close(), agent.closeAllConnections()));
  const hub = hubWith({ NODES: `n=http://127.0.0.1:${(agent.address() as AddressInfo).port}` });
  const server = serve({ fetch: hub.fetch, port: 0, hostname: "127.0.0.1" }) as unknown as http.Server;
  await new Promise<void>((r) => server.once("listening", () => r()));
  const port = (server.address() as AddressInfo).port;
  const log: string[] = [];
  const stop = installShutdown(server, () => void log.push("cleanup"), {
    untimed: true,
    // readiness fails in the same step as the signal (`leave` runs before the listener is closed), and the streams end after the listener is closed
    onSignal: () => {
      log.push("leave");
      return hub.leave();
    },
    afterClose: () => {
      log.push(`listening ${server.listening}`);
      hub.endStreams();
    },
    exit: (code) => void log.push(`exit ${code}`),
  });
  const open = (p: string) => new Promise<http.IncomingMessage>((resolve, reject) => http.get({ host: "127.0.0.1", port, path: p, agent: false }, resolve).on("error", reject));
  const events = await open("/api/nodes/n/api/events");
  assert.equal(events.statusCode, 200);
  let eventsEnded = false;
  events.on("data", () => undefined);
  events.on("end", () => void (eventsEnded = true));
  events.on("error", () => void (eventsEnded = true));
  const slow = open("/api/nodes/n/api/slow").then((res) => new Promise<string>((resolve) => {
    let b = "";
    res.on("data", (d) => (b += d));
    res.on("end", () => resolve(b));
  }));
  await sleep(50);
  stop();
  await sleep(20);
  assert.deepEqual(log.slice(0, 2), ["leave", "listening false"]);
  assert.equal((await hub.request("/readyz")).status, 503);
  assert.equal(eventsEnded, true, "the event stream ended, so it does not hold the drain");
  assert.equal(await slow, "slow done", "the request in flight finished");
  await sleep(50);
  assert.deepEqual(log.slice(-2), ["cleanup", "exit 0"]);
});
