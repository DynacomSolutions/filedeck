import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HubAuthStore } from "../src/hub-store/auth.ts";
import { AuthChangeReader } from "../src/hub-store/auth-changes.ts";

function store(onRead: () => void): HubAuthStore["changes"] {
  return { read: async () => { onRead(); return []; }, advance: async () => {} } as unknown as HubAuthStore["changes"];
}

test("AuthChangeReader: a wall clock that steps back does not lengthen the stale limit", async (t) => {
  let stale = 0;
  const wall = t.mock.method(Date, "now");
  const reader = new AuthChangeReader({
    // The wall clock steps back 10 s during the poll. A reader on Date.now would wait 10 s longer.
    store: store(() => { const back = Date.now() - 10_000; wall.mock.mockImplementation(() => back); }),
    reader: "test", apply: () => {}, onStale: () => { stale++; }, staleMs: 200,
  });
  reader.start();
  await reader.pollNow();
  assert.equal(reader.current(), true);
  await delay(450);
  assert.equal(reader.current(), false);
  assert.equal(stale, 1);
  reader.stop();
});
