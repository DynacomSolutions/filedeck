import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hashPassword } from "../../src/auth/store.ts";
import { loadConfig, loadPostgresConnection } from "../../src/config.ts";
import { createHub } from "../../src/hub.ts";
import { migrateHubStore } from "../../src/hub-store/migrate.ts";
import { createPostgresDatabase } from "../../src/hub-store/postgres.ts";

// End-to-end integration test for Hub HA Postgres mode with FILEDECK_AUTH=on (mo-g17usc).
// Runs against the dedicated Postgres 17 service when FILEDECK_TEST_POSTGRES=1 is set.

function cookieFrom(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  const line = raw.find((c) => c.startsWith("__Host-filedeck=")) ?? res.headers.get("set-cookie") ?? "";
  return line.split(";")[0]!;
}

const localPeer = { incoming: { socket: { remoteAddress: "127.0.0.1" } } } as never;

test("createHub with FILEDECK_HUB_STORE=postgres and FILEDECK_AUTH=on", {
  skip: process.env.FILEDECK_TEST_POSTGRES !== "1" && "Set FILEDECK_TEST_POSTGRES=1 and supply dedicated test database credentials",
}, async () => {
  const env = process.env;
  const migrator = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_MIGRATOR_URL"));
  await migrateHubStore(migrator, env.FILEDECK_POSTGRES_RUNTIME_ROLE!);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-pg-auth-"));
  const staticDir = path.join(dir, "web");
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><html><body>ok</body></html>");

  const adminName = "pgauth-admin";
  const adminPassword = "pgauth-admin-password-1";
  const guestName = "pgauth-guest";
  const guestPassword = "pgauth-guest-password-1";
  const bootstrapFile = path.join(dir, "bootstrap.json");
  fs.writeFileSync(bootstrapFile, JSON.stringify({ name: adminName, passwordHash: hashPassword(adminPassword) }));

  const clean = async () => {
    await migrator.query(`
      DELETE FROM filedeck.sessions WHERE name LIKE 'pgauth-%';
      DELETE FROM filedeck.account_run_as WHERE name LIKE 'pgauth-%';
      DELETE FROM filedeck.account_keys WHERE name LIKE 'pgauth-%';
      DELETE FROM filedeck.source_grants WHERE name LIKE 'pgauth-%';
      DELETE FROM filedeck.tailnet_links WHERE name LIKE 'pgauth-%';
      DELETE FROM filedeck.accounts WHERE name LIKE 'pgauth-%';
      DELETE FROM filedeck.retired_accounts WHERE name LIKE 'pgauth-%';
      DELETE FROM filedeck.hub_flags WHERE name = 'bootstrap_used';
      DELETE FROM filedeck.auth_changes WHERE event->>'name' LIKE 'pgauth-%';
    `);
  };
  await clean();

  const cfg = loadConfig({
    ...env,
    FILEDECK_MODE: "hub",
    FILEDECK_HUB_STORE: "postgres",
    FILEDECK_AUTH: "on",
    FILEDECK_AGENT_TOKEN: randomBytes(32).toString("hex"),
    FILEDECK_VAULT_KEY: randomBytes(32).toString("base64"),
    FILEDECK_BOOTSTRAP_ADMIN_FILE: bootstrapFile,
    FILEDECK_STATIC: staticDir,
    FILEDECK_NODES: "",
    NODES: "",
  } as NodeJS.ProcessEnv);

  const hub = createHub(cfg);
  try {
    assert.equal(hub.hubStoreKind, "postgres");
    assert.ok(hub.pgAuth, "expected pgAuth adapter to be wired");
    assert.ok(hub.authChangeReader, "expected authChangeReader to be wired");

    // 1. Readiness runs schema check, vault probe, one-time bootstrap admin, and starts/polls authChangeReader.
    const readyRes = await hub.fetch(new Request("http://hub.local/readyz"));
    assert.equal(readyRes.status, 200);
    assert.equal(hub.authChangeReader.current(), true);

    // 2. Sign in as the bootstrapped admin.
    const loginRes = await hub.fetch(new Request("http://hub.local/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: adminName, password: adminPassword }),
    }), localPeer);
    assert.equal(loginRes.status, 200);
    const adminCookie = cookieFrom(loginRes);
    assert.ok(adminCookie.startsWith("__Host-filedeck="));

    // 3. Admin routes work against Postgres.
    const listRes = await hub.fetch(new Request("http://hub.local/api/admin/accounts", {
      headers: { cookie: adminCookie },
    }), localPeer);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json() as { accounts: { name: string }[] };
    assert.ok(listBody.accounts.some((a) => a.name === adminName));

    // 4. Create a guest account, sign in as guest, revoke via end-sessions, poll authChangeReader, and verify session ends.
    const createRes = await hub.fetch(new Request("http://hub.local/api/admin/accounts", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ name: guestName, password: guestPassword, admin: false, nodes: {} }),
    }), localPeer);
    assert.equal(createRes.status, 201);

    const guestLogin = await hub.fetch(new Request("http://hub.local/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: guestName, password: guestPassword }),
    }), localPeer);
    assert.equal(guestLogin.status, 200);
    const guestCookie = cookieFrom(guestLogin);

    const meBefore = await hub.fetch(new Request("http://hub.local/api/auth/me", {
      headers: { cookie: guestCookie },
    }), localPeer);
    assert.equal(meBefore.status, 200);

    const revokeRes = await hub.fetch(new Request("http://hub.local/api/admin/end-sessions", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie },
      body: JSON.stringify({ kind: "virt", name: guestName }),
    }), localPeer);
    assert.equal(revokeRes.status, 200);

    await hub.authChangeReader.pollNow();
    assert.equal(hub.authChangeReader.current(), true);

    const meAfter = await hub.fetch(new Request("http://hub.local/api/auth/me", {
      headers: { cookie: guestCookie },
    }), localPeer);
    assert.equal(meAfter.status, 401);
  } finally {
    await hub.close();
    assert.equal(hub.authChangeReader?.current(), false);
    await clean();
    await migrator.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
