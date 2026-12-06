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
  // Record the tick timers and run them by hand. A tick timer is 0, the retry interval, or a backoff of it. Any other delay is a bounded-query
  // timer and stays real: the write timeout is set to a value that no tick delay can have, so the test does not depend on the defaults.
  const tickDelays = new Set([0, ...Array.from({ length: 12 }, (_, faults) => lockBackoffMs(1000, faults))]);
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (!tickDelays.has(ms ?? 0)) return realSetTimeout(fn, ms, ...rest);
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
  const lock = new PostgresSessionLock({ poolOptions: () => ({}) } as unknown as PostgresConnection, 1, { retryMs: 1000, idleTimeoutMs: 3000, writeTimeoutMs: 123_457, log: () => undefined });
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

test("after a class 25 or 42 write failure the hub replaces its pending ping with a backoff, so it does not retake the lock at full speed", async (t) => {
  const timers: Array<{ ms: number; fn: () => void; cleared: boolean; fired: boolean }> = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  // Tick delays here are 0 and multiples of 7 ms. Anything else is a bounded-query timer and stays real.
  const isTick = (ms?: number) => ms === 0 || (ms !== undefined && ms % 7 === 0);
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (!isTick(ms)) return realSetTimeout(fn, ms, ...rest);
    const entry = { ms: ms ?? 0, fn: () => { entry.fired = true; fn(); }, cleared: false, fired: false };
    timers.push(entry);
    return Object.assign(entry, { unref() { return entry; } }) as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((handle?: { cleared?: boolean }) => {
    if (handle && "fn" in handle) handle.cleared = true;
    else realClearTimeout(handle as never);
  }) as typeof clearTimeout);
  class FakeClient {
    on() { return this; }
    async connect() {}
    async end() {}
    async query(sql: string) {
      if (/pg_try_advisory_lock/.test(sql)) return { rows: [{ ok: true, pid: 7 }] };
      if (/pg_locks/.test(sql)) return { rows: [{ held: true }] };
      return { rows: [] };
    }
  }
  t.mock.method(pg, "Client", function () { return new FakeClient(); });
  const logs: string[] = [];
  const lock = new PostgresSessionLock({ poolOptions: () => ({}) } as unknown as PostgresConnection, 1, {
    retryMs: 7, idleTimeoutMs: 21, writeTimeoutMs: 123_457, log: (error) => logs.push(error.message),
  });
  t.after(() => lock.stop());
  lock.start();
  const first = timers.at(-1)!;
  assert.equal(first.ms, 0);
  const next = new Promise<void>((resolve) => { const n = timers.length; const check = setInterval(() => { if (timers.length > n) { clearInterval(check); resolve(); } }, 1); });
  first.fn();
  await next;
  assert.equal(lock.held, true);
  const ping = timers.at(-1)!;
  assert.equal(ping.ms, 7, "the holder has a ping at the retry interval pending");
  await assert.rejects(lock.run(async () => { throw Object.assign(new Error("read-only"), { code: "25006" }); }));
  assert.equal(lock.held, false, "the failing hub dropped the lock");
  assert.equal(ping.cleared, true, "the short ping set while the hub held the lock is cleared");
  const pending = timers.filter((x) => !x.cleared && !x.fired).at(-1)!;
  assert.equal(pending.ms, lockBackoffMs(7, 1), "the next try waits for the backoff, not the retry interval");
  assert.equal(timers.filter((x) => !x.cleared && !x.fired && x !== first).length, 1, "exactly one timer is pending");
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /\(25006\)/);
});

test("the session lock rejects a retry or idle timeout that is not a finite number above 0", () => {
  for (const retryMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new PostgresSessionLock(connection, 1, { retryMs, idleTimeoutMs: 100, skipTimeoutCheck: true }), /retryMs \(.*\) must be a finite number above 0/, `retryMs ${retryMs}`);
  }
  for (const idleTimeoutMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new PostgresSessionLock(connection, 1, { retryMs: 1000, idleTimeoutMs, skipTimeoutCheck: true }), /idleTimeoutMs \(.*\) must be a finite number above 0/, `idleTimeoutMs ${idleTimeoutMs}`);
  }
  assert.doesNotThrow(() => new PostgresSessionLock(connection, 1, { retryMs: 1, idleTimeoutMs: 2 }));
});

test("the fault log line names only a five-character code", async (t) => {
  const logs: string[] = [];
  class FakeClient {
    on() { return this; }
    async connect() {}
    async end() {}
    async query(sql: string) {
      if (/pg_try_advisory_lock/.test(sql)) return { rows: [{ ok: true, pid: 7 }] };
      if (/pg_locks/.test(sql)) return { rows: [{ held: true }] };
      return { rows: [] };
    }
  }
  t.mock.method(pg, "Client", function () { return new FakeClient(); });
  const lock = new PostgresSessionLock({ poolOptions: () => ({}) } as unknown as PostgresConnection, 1, { retryMs: 5000, log: (error) => logs.push(error.message) });
  t.after(() => lock.stop());
  lock.start();
  while (!lock.held) await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(lock.run(async () => { throw Object.assign(new Error("x"), { code: "25 host=db.internal password=secret" }); }));
  assert.deepEqual(logs, [], "a code with other text is not logged and does not count as a fault");
  assert.equal(lock.held, true, "and it is no fault of class 25 or 42: the lock stays");
});

test("a ping that fires during a failing write does not retake the lock or start a second timer chain", async (t) => {
  const timers: Array<{ ms: number; fn: () => void; cleared: boolean; fired: boolean }> = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const isTick = (ms?: number) => ms === 0 || (ms !== undefined && ms % 7 === 0);
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (!isTick(ms)) return realSetTimeout(fn, ms, ...rest);
    const entry = { ms: ms ?? 0, fn: () => { entry.fired = true; fn(); }, cleared: false, fired: false };
    timers.push(entry);
    return Object.assign(entry, { unref() { return entry; } }) as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((handle?: { cleared?: boolean }) => {
    if (handle && "fn" in handle) handle.cleared = true;
    else realClearTimeout(handle as never);
  }) as typeof clearTimeout);
  let lockQueries = 0;
  class FakeClient {
    on() { return this; }
    async connect() {}
    async end() {}
    async query(sql: string) {
      if (/pg_try_advisory_lock/.test(sql)) { lockQueries++; return { rows: [{ ok: true, pid: 7 }] }; }
      if (/pg_locks/.test(sql)) return { rows: [{ held: true }] };
      return { rows: [] };
    }
  }
  t.mock.method(pg, "Client", function () { return new FakeClient(); });
  const lock = new PostgresSessionLock({ poolOptions: () => ({}) } as unknown as PostgresConnection, 1, {
    retryMs: 7, idleTimeoutMs: 21, writeTimeoutMs: 123_457, log: () => undefined,
  });
  t.after(() => lock.stop());
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  const pending = () => timers.filter((x) => !x.cleared && !x.fired);
  lock.start();
  timers.at(-1)!.fn();
  await settle();
  assert.equal(lock.held, true);
  assert.equal(pending().length, 1);
  const ping = pending()[0]!;
  assert.equal(ping.ms, 7);
  // A write is in progress and gated. The ping fires now: its tick waits behind the write.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const write = lock.run(async () => { await gate; throw Object.assign(new Error("read-only"), { code: "25006" }); });
  const failed = assert.rejects(write);
  ping.fn();
  await settle();
  const lockQueriesBefore = lockQueries;
  release();
  await failed;
  await settle();
  assert.equal(lock.held, false, "the tick that waited did not retake the lock");
  assert.equal(lockQueries, lockQueriesBefore, "and it did not ask for the lock again");
  assert.equal(pending().length, 1, "exactly one tick timer is pending");
  assert.equal(pending()[0]!.ms, lockBackoffMs(7, 1), "and it waits for the backoff");
});

test("a committed write between a fault and a waiting ping does not hide the fault, so the ping does not retake the lock", async (t) => {
  const timers: Array<{ ms: number; fn: () => void; cleared: boolean; fired: boolean }> = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const isTick = (ms?: number) => ms === 0 || (ms !== undefined && ms % 7 === 0);
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (!isTick(ms)) return realSetTimeout(fn, ms, ...rest);
    const entry = { ms: ms ?? 0, fn: () => { entry.fired = true; fn(); }, cleared: false, fired: false };
    timers.push(entry);
    return Object.assign(entry, { unref() { return entry; } }) as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((handle?: { cleared?: boolean }) => {
    if (handle && "fn" in handle) handle.cleared = true;
    else realClearTimeout(handle as never);
  }) as typeof clearTimeout);
  let lockQueries = 0;
  class FakeClient {
    on() { return this; }
    async connect() {}
    async end() {}
    async query(sql: string) {
      if (/pg_try_advisory_lock/.test(sql)) { lockQueries++; return { rows: [{ ok: true, pid: 7 }] }; }
      if (/pg_locks/.test(sql)) return { rows: [{ held: true }] };
      return { rows: [] };
    }
  }
  t.mock.method(pg, "Client", function () { return new FakeClient(); });
  const lock = new PostgresSessionLock({ poolOptions: () => ({}) } as unknown as PostgresConnection, 1, {
    retryMs: 7, idleTimeoutMs: 21, writeTimeoutMs: 123_457, log: () => undefined,
  });
  t.after(() => lock.stop());
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  const pending = () => timers.filter((x) => !x.cleared && !x.fired);
  lock.start();
  timers.at(-1)!.fn();
  await settle();
  assert.equal(lock.held, true);
  // First fault: the backoff counter is 1. The hub retakes the lock when the backoff timer fires.
  await assert.rejects(lock.run(async () => { throw Object.assign(new Error("read-only"), { code: "25006" }); }));
  assert.equal(lock.held, false);
  assert.equal(pending()[0]!.ms, lockBackoffMs(7, 1));
  pending()[0]!.fn();
  await settle();
  assert.equal(lock.held, true, "the hub holds the lock again");
  const ping = pending()[0]!;
  assert.equal(ping.ms, 7);
  // A write commits (this resets the backoff counter), and then a second write fails. The ping fires before both and waits behind them.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const committed = lock.run(async () => { await gate; });
  const failed = assert.rejects(lock.run(async () => { throw Object.assign(new Error("read-only"), { code: "25006" }); }));
  ping.fn();
  await settle();
  const lockQueriesBefore = lockQueries;
  release();
  await committed;
  await failed;
  await settle();
  assert.equal(lock.held, false, "the ping saw the fault and did not retake the lock");
  assert.equal(lockQueries, lockQueriesBefore, "and it did not ask for the lock again");
  assert.equal(pending().length, 1, "exactly one tick timer is pending");
});
