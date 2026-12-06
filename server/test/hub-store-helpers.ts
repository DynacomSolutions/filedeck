import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { loadPostgresConnection } from "../src/config.ts";
import { openPostgresRuntime, type PostgresDatabase } from "../src/hub-store/postgres.ts";

// Helpers for the tests that run against the Postgres 17 service of CI: test/integration/ and test/contract/hub-ha.test.ts.

/**
 * The other Postgres test file adds and removes excess grants for a moment, and it can run at the same time. Opening a runtime pool
 * fails while a probe grant exists, so try again. A real grant fault stays and fails the test after 30 s.
 */
export async function openRuntime(env: NodeJS.ProcessEnv = process.env): Promise<PostgresDatabase> {
  for (let attempt = 0;; attempt++) {
    try {
      return await openPostgresRuntime(loadPostgresConnection(env));
    } catch (error) {
      if (attempt >= 60 || !/grants do not match|synchronous|restricted runtime/.test((error as Error).message)) throw error;
      await delay(500);
    }
  }
}

/** Poll `check` every 25 ms until it is true. Fail with `what` after `ms`. */
export async function until(check: () => boolean | Promise<boolean>, ms: number, what: string) {
  const end = Date.now() + ms;
  while (!await check()) {
    assert.ok(Date.now() < end, `Timed out: ${what}`);
    await delay(25);
  }
}
