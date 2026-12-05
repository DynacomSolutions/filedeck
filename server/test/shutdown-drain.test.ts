// The hub's drain: readiness fails first; then it stops accepting, finishes what is in flight, and exits when drained. No timer decides any of it: the grace period of
// the pod is only the ceiling at which the process is killed.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { setImmediate } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { HubReadiness, registerReadyz, StreamDrain } from "../src/hub-ready.ts";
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

test("HA drain fails readiness and keeps SSE open until admitted work finishes", { timeout: 10_000 }, async (t) => {
  const app = new Hono();
  const readiness = new HubReadiness(() => undefined);
  const streams = new StreamDrain(true);
  let releaseRequest!: () => void;
  const work = new Promise<void>((resolve) => { releaseRequest = resolve; });
  let requestStarted!: () => void;
  const admitted = new Promise<void>((resolve) => { requestStarted = resolve; });
  let upstreamClosed = false;
  app.use("*", streams.admit);
  registerReadyz(app, readiness, async () => {});
  app.get("/slow", async (c) => {
    requestStarted();
    await work;
    return c.text("done");
  });
  app.get("/events", (c) => streams.track(new Response(new ReadableStream({
    start: (ctl) => ctl.enqueue(new TextEncoder().encode("data: live\n\n")),
    cancel: () => { upstreamClosed = true; },
  }), { headers: { "content-type": "text/event-stream" } }), c));
  const server = await new Promise<http.Server>((resolve) => {
    const listener = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(listener as http.Server));
  });
  t.after(() => {
    releaseRequest();
    server.close();
    server.closeAllConnections();
  });
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { exit = resolve; });
  const stop = installShutdown(server, () => undefined, {
    onSignal: () => {
      readiness.drain();
      streams.begin();
    },
    hold: () => streams.finish(new Promise(() => {})),
    boundHold: true,
    exit,
  });
  assert.equal((await fetch(url + "/readyz")).status, 200);
  const sse = (await fetch(url + "/events")).body!.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await sse.read()).value), "data: live\n\n");
  const slow = fetch(url + "/slow");
  await admitted;

  stop();
  assert.equal((await app.request("/readyz")).status, 503);
  assert.equal(upstreamClosed, false);
  releaseRequest();
  assert.equal(await (await slow).text(), "done");
  let final = "";
  for (;;) {
    const chunk = await sse.read();
    if (chunk.done) break;
    final += decoder.decode(chunk.value, { stream: true });
  }
  assert.match(final, /event: reconnect\nretry: 1000\ndata: \{\}/);
  assert.equal(upstreamClosed, true);
  assert.equal(await exited, 0);
});

test("HA shutdown keeps the store open for a handler after the client disconnects", { timeout: 10_000 }, async (t) => {
  const app = new Hono();
  const streams = new StreamDrain(true);
  const started = deferred();
  const release = deferred();
  const exited = deferred<number>();
  const log: string[] = [];
  app.use("*", streams.admit);
  app.get("/slow", async (c) => {
    started.resolve();
    await release.promise;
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
  const stop = installShutdown(server, () => void log.push("store closed"), {
    onSignal: () => streams.begin(),
    hold: () => streams.finish(new Promise(() => {})),
    boundHold: true,
    exit: (code) => {
      log.push("exit");
      exited.resolve(code);
    },
  });
  await started.promise;
  request.destroy();
  await responseClosed.promise;

  const listenerClosed = once(server, "close");
  stop();
  await listenerClosed;
  await setImmediate();
  assert.deepEqual(log, [], "store cleanup and exit wait even after the HTTP listener closes");
  release.resolve();
  assert.equal(await exited.promise, 0);
  assert.deepEqual(log, ["handler finished", "store closed", "exit"]);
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
  const drained = streams.finish(deadline, () => new Promise(() => {}));
  expire();
  await drained;
  assert.match(await stream.text(), /event: reconnect/);
});
