import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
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

test("a hub that holds the lock pings every retry interval, whatever the count of write faults", async (t) => {
  const delays: number[] = [];
  const callbacks: Array<() => void> = [];
  let scheduled: (() => void) | undefined;
  const realSetTimeout = globalThis.setTimeout;
  // Record the tick timers and run them by hand. The bounded-query timers (10 s and 60 s here) stay real.
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === 10_000 || ms === 60_000) return realSetTimeout(fn, ms, ...rest);
    delays.push(ms ?? 0);
    callbacks.push(fn);
    scheduled?.();
    return { unref() {}, ref() {}, hasRef: () => false, refresh() {}, [Symbol.toPrimitive]: () => 0 } as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  let lockResult = true;
  class FakeClient {
    on() { return this; }
    async connect() {}
    async end() {}
    async query(sql: string) {
      if (/pg_try_advisory_lock/.test(sql)) return { rows: [{ ok: lockResult, pid: 7 }] };
      if (/pg_locks/.test(sql)) return { rows: [{ held: true }] };
      return { rows: [] };
    }
  }
  t.mock.method(pg, "Client", function () { return new FakeClient(); }); // a plain function: a mocked class keeps the prototype of the real one
  const lock = new PostgresSessionLock({ poolOptions: () => ({}) } as unknown as PostgresConnection, 1, { retryMs: 1000, idleTimeoutMs: 3000, log: () => undefined });
  t.after(() => lock.stop());
  const runNextTick = async () => {
    const before = callbacks.length;
    const added = new Promise<void>((resolve) => { scheduled = resolve; });
    callbacks[before - 1]!();
    await added;
    assert.equal(callbacks.length, before + 1);
  };
  lock.start();
  assert.deepEqual(delays, [0]);
  await runNextTick();
  assert.equal(lock.held, true);
  assert.equal(delays.at(-1), 1000, "the holder pings every retry interval");
  for (let fault = 1; fault <= 3; fault++) {
    // A write fails with a class 25 error: the connection and the lock go, the fault count rises.
    await assert.rejects(lock.run(async () => { throw Object.assign(new Error("read-only"), { code: "25006" }); }));
    await runNextTick(); // the next tick takes the lock again
    assert.equal(lock.held, true);
    assert.equal(delays.at(-1), 1000, `still held after ${fault} fault(s): the ping stays at the retry interval, below the idle timeout`);
  }
  // A hub that does not hold the lock backs off.
  await assert.rejects(lock.run(async () => { throw Object.assign(new Error("read-only"), { code: "25006" }); }));
  lockResult = false;
  await runNextTick();
  assert.equal(lock.held, false);
  assert.equal(delays.at(-1), lockBackoffMs(1000, 4), "a hub without the lock backs off");
});
