import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { PostgresDatabase } from "../src/hub-store/postgres.ts";
import { PostgresVault } from "../src/hub-store/vault.ts";
import { Vault, VaultKeyMismatch, sealVault, vaultKey } from "../src/vault.ts";
import { proxyWithVault } from "../src/vault-proxy.ts";
import { VaultSwitch, VaultWriteFailed, registerPeerRoutes, type VaultStore } from "../src/vault-switch.ts";

const KEY = "0123456789abcdef0123456789abcdef";
const OTHER = "another-secret-of-enough-length";
const work = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-vault-mismatch-"));
const servers: Server[] = [];
const switches: VaultSwitch[] = [];
after(async () => {
  for (const s of servers) s.closeAllConnections(), s.close();
  for (const s of switches) await s.close().catch(() => undefined);
  fs.rmSync(work, { recursive: true, force: true });
});
let n = 0;
const folder = () => fs.mkdtempSync(path.join(work, `t${n++}-`));

/* ----------------------------------------------------------------- the proxy */

/** A vault that cannot save: the row at the path is under another key. */
function refusingVault(rowId: string): VaultStore {
  return {
    persistent: true, ttlMs: 1, maxMs: 1,
    get: () => undefined, hasNode: () => false, put: () => { throw new VaultKeyMismatch(rowId); }, touch: () => undefined,
  } as unknown as VaultStore;
}

function archiveRequest(vault: VaultStore, warn: (line: string) => void, put: string) {
  return proxyWithVault({
    vault, node: "n", method: "GET", rest: "/api/archive/list", search: "?path=/secret/dir/a.zip",
    headers: new Headers({ "x-filedeck-password": Buffer.from(put).toString("base64") }), body: null, warn,
    target: { fetch: async () => new Response("listing", { status: 200, headers: { "x-filedeck-pw": "ok" } }) },
  });
}

test("a save refused by VaultKeyMismatch still serves the response and logs once per row, with no path or password", async () => {
  const lines: string[] = [];
  const vault = refusingVault("row-proxy-1");
  const r = await archiveRequest(vault, (l) => lines.push(l), "typed-pw-123");
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "listing");
  assert.equal(lines.length, 1, "one line for the row");
  assert.match(lines[0]!, /row-proxy-1/);
  assert.doesNotMatch(lines[0]!, /secret\/dir|a\.zip|typed-pw-123/);
  await archiveRequest(vault, (l) => lines.push(l), "typed-pw-123");
  assert.equal(lines.length, 1, "the same row does not log again");
  await archiveRequest(refusingVault("row-proxy-2"), (l) => lines.push(l), "typed-pw-123");
  assert.equal(lines.length, 2, "another row logs");
});

test("another error from the save is not swallowed", async () => {
  const vault = { ...refusingVault("x"), put: () => { throw new Error("disk full"); } } as unknown as VaultStore;
  await assert.rejects(archiveRequest(vault, () => undefined, "pw"), /disk full/);
});

/* ------------------------------------------------------- a forwarded write */

async function pod(dir: string) {
  const app = new Hono();
  const port = await new Promise<number>((resolve) => {
    const s = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (i) => resolve(i.port)) as Server;
    servers.push(s);
  });
  const url = `http://127.0.0.1:${port}`;
  const sw = new VaultSwitch({ file: path.join(dir, "vault.sqlite"), secret: KEY, peerUrl: url, log: () => undefined });
  switches.push(sw);
  registerPeerRoutes(app, sw);
  return sw;
}

test("a save forwarded to the writer, which cannot decrypt the row, fails as VaultKeyMismatch on the follower (not VaultWriteFailed)", async () => {
  const dir = folder();
  const stranger = new Vault({ file: path.join(dir, "vault.sqlite"), secret: OTHER });
  const row = stranger.put("n", "/f.zip", "other-pw");
  stranger.close();
  const a = await pod(dir);
  const b = await pod(dir);
  assert.equal(a.isWriter, true);
  assert.equal(b.isWriter, false);
  const err = await Promise.resolve().then(() => b.put("n", "/f.zip", "new-pw")).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof VaultKeyMismatch, `got ${String(err)}`);
  assert.ok(!(err instanceof VaultWriteFailed));
  assert.equal((err as VaultKeyMismatch).rowId, row.id, "the row id travels back");
  assert.ok(b.metricLines().includes("filedeck_vault_write_failed_total 1"), "counted as on the writer path");
  // the same error on the writer itself
  await assert.rejects(Promise.resolve().then(() => a.put("n", "/f.zip", "new-pw")), VaultKeyMismatch);
  assert.ok(a.metricLines().includes("filedeck_vault_write_failed_total 1"));
  // the row is kept, and the list marks it
  assert.deepEqual(a.list().map((e) => [e.path, e.undecryptable]), [["/f.zip", true]]);
});

/* ------------------------------------------------------- the Postgres retry */

interface Script { select: Buffer[]; insert: number[]; selects: number; inserts: number }
/** A database that answers the vault's put from a script: the row it reads, and how many rows each insert changes. */
function scripted(s: Script, id: string): PostgresDatabase {
  const tx = {
    async query(sql: string) {
      if (sql.includes("SELECT id, node, scope, path, owner, blob")) {
        const blob = s.select[Math.min(s.selects++, s.select.length - 1)]!;
        return { rows: [{ id, node: "n", scope: "file", path: "/f.zip", owner: null, blob }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO")) return { rows: [], rowCount: s.insert[Math.min(s.inserts++, s.insert.length - 1)]! };
      return { rows: [], rowCount: 0 };
    },
  };
  return { query: tx.query, transaction: async (run: (x: typeof tx) => Promise<unknown>) => run(tx), close: async () => undefined } as unknown as PostgresDatabase;
}

const mine = (id: string) => sealVault(vaultKey(Buffer.from(KEY)), id, "good-pw");
const theirs = (id: string) => sealVault(vaultKey(Buffer.from(OTHER)), id, "other-pw");

test("PostgresVault.put retries when another hub changed the row, and then succeeds", async () => {
  const s: Script = { select: [mine("r1")], insert: [0, 1], selects: 0, inserts: 0 };
  const v = new PostgresVault(scripted(s, "r1"), { secret: KEY });
  const e = await v.put("n", "/f.zip", "new-pw");
  assert.equal(e.id, "r1");
  assert.equal(s.selects, 2, "the row is read again");
  assert.equal(s.inserts, 2);
});

test("PostgresVault.put gives up with a clear error after three lost races", async () => {
  const s: Script = { select: [mine("r1")], insert: [0], selects: 0, inserts: 0 };
  const v = new PostgresVault(scripted(s, "r1"), { secret: KEY });
  await assert.rejects(v.put("n", "/f.zip", "new-pw"), /changed on another hub/);
  assert.equal(s.inserts, 3);
});

test("PostgresVault.put refuses, after a lost race, a row the other hub saved under another key", async () => {
  const lines: string[] = [];
  const s: Script = { select: [mine("r1"), theirs("r1")], insert: [0, 1], selects: 0, inserts: 0 };
  const v = new PostgresVault(scripted(s, "r1"), { secret: KEY, warn: (l) => lines.push(l) });
  await assert.rejects(v.put("n", "/f.zip", "new-pw"), VaultKeyMismatch);
  assert.equal(s.inserts, 1, "nothing was written after the refusal");
  assert.equal(lines.length, 0, "one bad row stays under the warning threshold");
});
