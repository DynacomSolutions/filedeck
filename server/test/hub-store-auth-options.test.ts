import assert from "node:assert/strict";
import { test } from "node:test";
import type { PostgresDatabase } from "../src/hub-store/postgres.ts";
import { createPostgresAuthStore } from "../src/hub-store/postgres-auth-store.ts";

const base = { idleMs: 120_000, maxMs: 240_000, maxSwitchMs: 60_000, admins: [], tailscale: "socket" } as const;

test("createPostgresAuthStore: pruneBatch must be an integer from 1 to 1000", () => {
  const db = {} as PostgresDatabase;
  for (const pruneBatch of [0, -1, 1001, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => createPostgresAuthStore(db, { ...base, pruneBatch }), /Invalid auth store pruneBatch/, String(pruneBatch));
  }
  for (const pruneBatch of [undefined, 1, 200, 1000]) {
    assert.doesNotThrow(() => createPostgresAuthStore(db, { ...base, ...(pruneBatch === undefined ? {} : { pruneBatch }) }));
  }
});
