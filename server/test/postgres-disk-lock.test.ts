import assert from "node:assert/strict";
import { test } from "node:test";
import { lockBackoffMs, PostgresSessionLock } from "../src/hub-store/postgres-disk-history.ts";
import type { PostgresConnection } from "../src/hub-store/settings.ts";

// The constructor only stores the connection. These tests open no database connection.
const connection = {} as PostgresConnection;

test("the session lock needs an idle timeout of at least 2 x the retry interval", () => {
  assert.throws(() => new PostgresSessionLock(connection, 1, { retryMs: 5000, idleTimeoutMs: 9999 }), /idleTimeoutMs \(9999\) must be at least 2 x retryMs \(5000\)/);
  assert.throws(() => new PostgresSessionLock(connection, 1, { retryMs: 60_000, idleTimeoutMs: 600 }), /must be at least 2 x retryMs/);
  assert.doesNotThrow(() => new PostgresSessionLock(connection, 1, { retryMs: 5000, idleTimeoutMs: 10_000 }));
  assert.doesNotThrow(() => new PostgresSessionLock(connection, 1), "the defaults satisfy the rule");
  for (const retryMs of [1, 100, 5000, 20_000, 60_000]) assert.doesNotThrow(() => new PostgresSessionLock(connection, 1, { retryMs }), `default for ${retryMs} ms`);
  assert.doesNotThrow(() => new PostgresSessionLock(connection, 1, { retryMs: 60_000, idleTimeoutMs: 600, skipTimeoutCheck: true }), "the test seam skips the rule");
});

test("the backoff after a persistent class 25 or 42 error doubles up to 60 s and resets after a success", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9, 100].map((faults) => lockBackoffMs(5000, faults)), [5000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000]);
  assert.equal(lockBackoffMs(5000, 0), 5000, "a success sets the count to 0, so the interval is the retry interval again");
  assert.equal(lockBackoffMs(100, 3), 800);
  assert.equal(lockBackoffMs(90_000, 2), 90_000, "a retry interval above the cap is never shortened");
});
