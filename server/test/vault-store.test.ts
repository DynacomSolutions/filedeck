import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { rootCertificates } from "node:tls";
import { inspect } from "node:util";
import { test } from "node:test";
import { loadPostgresConnection } from "../src/config.ts";
import { createPostgresDatabase } from "../src/hub-store/postgres.ts";
import { PostgresVault } from "../src/hub-store/vault.ts";
import { Vault } from "../src/vault.ts";
import { clock, KEY, SECRET, vaultStoreCases, type Backend } from "./vault-store-cases.ts";

/** The SQLite vault is the reference for the shared cases. The Postgres run is in test/integration/vault-store.test.ts. */
export const sqliteBackend: Backend = {
  name: "sqlite",
  async fresh() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-vault-store-"));
    const file = path.join(dir, "vault.sqlite");
    return {
      async open(o = {}) {
        return new Vault({ file, ...o });
      },
      async rawBlobs() {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          const rows = db.prepare("SELECT id, blob FROM entries").all() as { id: string; blob: Uint8Array }[];
          return new Map(rows.map((r) => [r.id, Buffer.from(r.blob)]));
        } finally {
          db.close();
        }
      },
      async cleanup() {
        fs.rmSync(dir, { recursive: true, force: true });
      },
    };
  },
};

vaultStoreCases(sqliteBackend);

test("the Postgres vault needs a key of at least 16 bytes", () => {
  const db = createPostgresDatabase(connection("pw"));
  assert.throws(() => new PostgresVault(db, { secret: "short" }), /at least 16 bytes/);
  void db.close();
});

function connection(password: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-vault-store-ca-"));
  try {
    fs.writeFileSync(path.join(dir, "ca.pem"), rootCertificates[0]!);
    return loadPostgresConnection({
      FILEDECK_POSTGRES_URL: `postgresql://runtime:${password}@127.0.0.1:1/filedeck?sslmode=verify-full`,
      FILEDECK_POSTGRES_CA_FILE: path.join(dir, "ca.pem"),
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a failed Postgres vault call never shows the connection string, login or password", async () => {
  const password = "Sup3r-secret-Pw%21";
  const db = createPostgresDatabase(connection(password));
  const v = new PostgresVault(db, { secret: KEY, now: clock().now });
  const calls: Promise<unknown>[] = [
    v.put("n", "/f.zip", SECRET), v.get("n", "/f.zip"), v.list(), v.probe(), v.hasNode("n"), v.forgetAll(), v.countUnowned(), v.rows(),
    v.extend("id"), v.forgetPath("n", "/"), v.touch("id"),
  ];
  const results = await Promise.allSettled(calls);
  assert.equal(results.filter((r) => r.status === "rejected").length, calls.length, "every call fails");
  for (const r of results) {
    if (r.status !== "rejected") continue;
    const text = [String(r.reason), inspect(r.reason, { depth: 5, showHidden: true }), JSON.stringify(r.reason, Object.getOwnPropertyNames(r.reason))].join("\n");
    assert.doesNotMatch(text, /Sup3r|secret-Pw|postgres(ql)?:\/\/|127\.0\.0\.1|runtime:|filedeck\?/);
    assert.equal((r.reason as Error).message, "FileDeck Postgres operation failed");
  }
  await v.close().catch(() => undefined);
});
