// The drain with the real hub: the real `app.fenceWrites` on a forced exit, and a normal drain behind the SQLite fence file.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { serve } from "@hono/node-server";
import type { Server } from "node:http";
import { loadConfig } from "../src/config.ts";
import { createHub } from "../src/hub.ts";
import { openHubSqlite, SqliteWriteUnavailable } from "../src/hub-store/sqlite-fence.ts";
import { sqliteWriteFence } from "../src/readonly.ts";
import { installShutdown } from "../src/shutdown.ts";

function fixture(t: { after: (fn: () => void) => void }, withFence: boolean, managedVault = false) {
  const dir = mkdtempSync(join(tmpdir(), "filedeck-shutdown-fence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "static"));
  writeFileSync(join(dir, "static", "index.html"), "<!doctype html><title>FileDeck</title>");
  const publish = (state: string) => {
    writeFileSync(join(dir, "next"), state);
    renameSync(join(dir, "next"), join(dir, "state"));
  };
  if (withFence) publish("sqlite-writable\n");
  const cfg = loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "test-agent-token",
    FILEDECK_VAULT_KEY: "test-vault-key-at-least-16-bytes", FILEDECK_STATIC: join(dir, "static"),
    FILEDECK_VAULT_FILE: join(dir, "vault.sqlite"), NODES: "a=http://127.0.0.1:9",
    ...(withFence ? { FILEDECK_SQLITE_FENCE_FILE: join(dir, "state") } : {}),
    // the writer switch of the vault (role file and WriterLock) is on only with a peer URL and the metrics listener
    ...(managedVault ? { FILEDECK_HUB_METRICS_PORT: "19091", FILEDECK_VAULT_PEER_URL: "http://127.0.0.1:19091" } : {}),
  });
  return { dir, cfg, publish };
}

const listen = (hub: ReturnType<typeof createHub>) => new Promise<Server>((resolve) => {
  const server = serve({ fetch: hub.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(server as Server));
});

test("a forced exit calls the real app.fenceWrites: every store refuses writes and still reads", async (t) => {
  const { cfg } = fixture(t, false);
  const hub = createHub(cfg);
  t.after(() => hub.close().catch(() => undefined)); // a forced exit leaves the stores fenced, so a late close may fail
  hub.vault.put("a", "/before", "test-password", { owner: "virt:alice" });
  const server = await listen(hub);
  t.after(() => { server.closeAllConnections(); server.close(); });
  let code: number | undefined;
  const stop = installShutdown(server, () => hub.close(), {
    fenceWrites: hub.fenceWrites,
    hold: () => new Promise<void>(() => undefined), // never ends: only the second signal can exit
    // The fence comes before the exit: at this point a write to a store already fails.
    exit: (c) => {
      code ??= c;
      assert.throws(() => hub.vault.put("a", "/at-exit", "test-password", { owner: "virt:alice" }), /readonly/);
    },
  });
  t.mock.method(console, "error", () => undefined);
  stop();
  assert.equal(code, undefined, "the first signal starts the drain");
  assert.doesNotThrow(() => hub.vault.put("a", "/during", "test-password", { owner: "virt:alice" }), "writes work until the fence");
  stop(); // a second signal: forced exit, which fences first
  assert.equal(code, 1);
  assert.throws(() => hub.vault.put("a", "/after", "test-password", { owner: "virt:alice" }), /readonly/);
  assert.throws(() => hub.auth!.db.db.exec("INSERT INTO sessions (id) VALUES ('x')"), /readonly/);
  assert.equal(hub.auth!.db.db.prepare("SELECT count(*) AS n FROM sessions").get()?.n, 0, "reads still work");
});

test("a drain behind the SQLite fence file ends with every writer released and the fence kept", async (t) => {
  const { dir, cfg, publish } = fixture(t, true);
  const hub = createHub(cfg);
  hub.vault.put("a", "/kept", "test-password", { owner: "virt:alice" });
  const server = await listen(hub);
  t.after(() => { server.closeAllConnections(); server.close(); });
  let exited: (code: number) => void;
  const exit = new Promise<number>((resolve) => { exited = resolve; });
  const stop = installShutdown(server, () => hub.close(), { fenceWrites: hub.fenceWrites, exit: (c) => exited(c), untimed: true });
  const files = [cfg.vaultFile!, cfg.authFile, cfg.diskHistoryFile!, cfg.jobsFile!, cfg.pushFile].filter((file) => file && existsSync(file)) as string[];
  const controller = sqliteWriteFence(join(dir, "state"));
  // As in the cutover: the controller publishes the fence and waits until idle writers have let go. Then the old hub gets its SIGTERM.
  publish("fenced\n");
  while (!controller.drained(files)) await delay(5, undefined, { signal: t.signal });
  stop();
  assert.equal(await exit, 0, "a clean drain exits with 0");
  assert.equal(controller.drained(files), true, "no writer is left on any store after the drain");
  assert.equal(controller.allowsWrites(), false, "the drain leaves the fence closed");
  assert.throws(() => openHubSqlite(cfg.vaultFile!, { admission: controller.admission, readOnly: false }), SqliteWriteUnavailable, "a late writer is refused");
});

test("a SIGTERM right after the fence, with an idle auth writer still registered, still releases the vault and closes every store", async (t) => {
  const { dir, cfg, publish } = fixture(t, true, true);
  const hub = createHub(cfg);
  const roleFile = `${cfg.vaultFile}.writer.json`;
  const lockFile = `${cfg.vaultFile}.writer-lock`;
  assert.equal(existsSync(roleFile), true, "the pod holds the writer role");
  const server = await listen(hub);
  t.after(() => { server.closeAllConnections(); server.close(); });
  t.mock.method(console, "error", () => undefined);
  let exited: (code: number) => void;
  const exit = new Promise<number>((resolve) => { exited = resolve; });
  const stop = installShutdown(server, () => hub.close(), { fenceWrites: hub.fenceWrites, exit: (c) => exited(c), untimed: true });
  // No wait for the drain: the 100 ms retire timer of the auth store has not run, so its idle writer still holds the shared writers lock.
  publish("fenced\n");
  // Make the set-up certain: the idle auth writer must still hold the shared writers lock here. If the timer has run, this test would prove nothing.
  const writersLock = new DatabaseSync(join(dir, "state.lock.sqlite.writers"));
  try {
    writersLock.exec("PRAGMA busy_timeout = 0");
    assert.throws(() => { writersLock.exec("BEGIN EXCLUSIVE"); }, /locked|busy/i, "set-up: the idle auth writer still holds the writers lock before the SIGTERM");
  } finally {
    writersLock.close();
  }
  stop();
  assert.equal(await exit, 0, "a clean drain exits with 0");
  assert.equal(existsSync(roleFile), false, "the role file is cleared");
  // The lock is free: another connection can take it. A held lock is an open EXCLUSIVE transaction and the file would be busy.
  const probe = new DatabaseSync(lockFile);
  t.after(() => probe.close());
  assert.doesNotThrow(() => { probe.exec("PRAGMA busy_timeout = 0"); probe.exec("BEGIN EXCLUSIVE"); probe.exec("ROLLBACK"); }, "the WriterLock is released");
  assert.throws(() => hub.auth!.db.db.prepare("SELECT 1"), /closed/, "the auth store is closed");
  assert.equal(sqliteWriteFence(join(dir, "state")).drained([cfg.vaultFile!, cfg.authFile].filter((file) => existsSync(file))), true, "no writer is left");
});
