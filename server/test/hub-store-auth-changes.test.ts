import assert from "node:assert/strict";
import { test } from "node:test";
import type { HubAuthStore } from "../src/hub-store/auth.ts";
import { AuthChangeReader } from "../src/hub-store/auth-changes.ts";

function store(onRead: () => void): HubAuthStore["changes"] {
  return { read: async () => { onRead(); return []; }, advance: async () => {} } as unknown as HubAuthStore["changes"];
}

test("AuthChangeReader: a wall clock that steps back does not lengthen the stale limit", async (t) => {
  let stale = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const wall = t.mock.method(Date, "now");
  const reader = new AuthChangeReader({
    // The wall clock steps back 10 s during the poll. A reader on Date.now would wait 10 s longer.
    store: store(() => { const back = Date.now() - 10_000; wall.mock.mockImplementation(() => back); }),
    reader: "test", apply: () => {}, onStale: () => { stale++; }, staleMs: 200,
  });
  reader.start();
  await reader.pollNow();
  assert.equal(reader.current(), true);
  t.mock.timers.tick(450);
  assert.equal(reader.current(), false);
  assert.equal(stale, 1);
  reader.stop();
});

test("AuthChangeReader: after stop and start, failed polls mark the reader stale", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fail = false;
  let stale = 0;
  const reader = new AuthChangeReader({
    store: { read: async () => { if (fail) throw new Error("down"); return []; }, advance: async () => {} } as unknown as HubAuthStore["changes"],
    reader: "test", apply: () => {}, onStale: () => { stale++; }, staleMs: 200, pollMs: 50,
  });
  reader.start();
  await reader.pollNow();
  assert.equal(reader.current(), true);
  reader.stop();
  assert.equal(reader.current(), false, "a stopped reader does not claim to be current");
  fail = true;
  reader.start();
  await reader.pollNow();
  assert.equal(reader.current(), false, "a failed poll after the restart never confirms the reader");
  fail = false;
  await reader.pollNow();
  assert.equal(reader.current(), true);
  fail = true;
  t.mock.timers.tick(450);
  assert.equal(reader.current(), false);
  assert.equal(stale, 1, "the restarted reader goes stale on its own deadline");
  reader.stop();
});
