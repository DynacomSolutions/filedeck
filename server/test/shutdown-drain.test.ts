// The hub's drain: readiness fails first; then it stops accepting, finishes what is in flight, and exits when drained. No timer decides any of it: the grace period of
// the pod is only the ceiling at which the process is killed.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { installShutdown } from "../src/shutdown.ts";
import { trackTimers } from "./timer-probe.ts";

const listen = async (server: http.Server) => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
