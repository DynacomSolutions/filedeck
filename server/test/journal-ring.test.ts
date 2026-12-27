import { test } from "node:test";
import assert from "node:assert/strict";
import { Journal } from "../src/events/journal.ts";

test("ring wraps by sequence, evicts by bytes and releases oversized lines", async () => {
  const journal = new Journal({ dir: null, node: "test", ringEvents: 3, ringBytes: 6 });
  const add = (s: string) => journal.write(journal.head + 1, journal.head + 1, Buffer.from(s));
  for (let i = 0; i < 1000; i++) add(String(i % 10));
  assert.equal(journal.oldest, 998);
  add("12345");
  assert.equal(journal.oldest, 1000);
  assert.equal(journal.lastTime, 1001);
  assert.equal(Buffer.concat(await (async () => { const a: Buffer[] = []; for await (const x of journal.read(999, 1001)) a.push(x); return a; })()).toString(), "912345");
  add("1234567");
  assert.equal(journal.oldest, 1003);
  assert.equal(journal.structureEntries()["journal.ringBytes"], 0);
  add("a");
  assert.equal(journal.oldest, 1003);
  await journal.reset();
  assert.equal(journal.oldest, 1);
  assert.equal(journal.lastTime, 0);
});
