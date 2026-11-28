import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeProbe } from "../src/node-probe.ts";

const ok = () => Promise.resolve(new Response("ok"));
const bad = () => Promise.reject(new Error("timeout"));

test("one lost answer is retried", async () => {
  let n = 0;
  const p = nodeProbe({ fetchFn: (() => (n++ === 0 ? bad() : ok())) as never });
  assert.equal(await p("a", "http://x"), true);
});

test("a node stays online during the grace window, then goes offline", async () => {
  let t = 0;
  let up = true;
  const p = nodeProbe({ graceMs: 1000, now: () => t, fetchFn: (() => (up ? ok() : bad())) as never });
  assert.equal(await p("a", "http://x"), true);
  up = false;
  t = 500;
  assert.equal(await p("a", "http://x"), true);
  t = 1500;
  assert.equal(await p("a", "http://x"), false);
});

test("a node never seen online is offline", async () => {
  const p = nodeProbe({ fetchFn: bad as never });
  assert.equal(await p("b", "http://x"), false);
});
