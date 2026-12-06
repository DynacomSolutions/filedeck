// The drain with the real hub: the real `app.fenceWrites` on a forced exit, and a normal drain behind the SQLite fence file.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { serve } from "@hono/node-server";
import type { Server } from "node:http";
import { loadConfig } from "../src/config.ts";
import { createHub } from "../src/hub.ts";
import { openHubSqlite, SqliteWriteUnavailable } from "../src/hub-store/sqlite-fence.ts";
import { sqliteWriteFence } from "../src/readonly.ts";
import { installShutdown } from "../src/shutdown.ts";

function fixture(t: { after: (fn: () => void) => void }, withFence: boolean) {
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
    exit: (c) => { code ??= c; },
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
