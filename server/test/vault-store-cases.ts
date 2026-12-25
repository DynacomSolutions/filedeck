import assert from "node:assert/strict";
import { test } from "node:test";
import type { HubVaultStore } from "../src/hub-store/vault.ts";
import {
  NotWriter, VaultKeyMismatch, openVault, openVaultV1, openVaultV2, sealVault, sealVaultV1, sealVaultV2, vaultBlobVersion, vaultKey,
  type VaultAuthMeta,
} from "../src/vault.ts";

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const SECRET = "vault-pw: s3cr3t / unicode!";
export const KEY = "unit-test-vault-key-for-store-tests";

export interface OpenOptions {
  secret?: string;
  ttlMs?: number;
  maxMs?: number;
  now?: () => number;
  canWrite?: () => boolean;
  warn?: (line: string) => void;
}

/** One empty place where vault rows are kept. Every `open` is another hub on the same place. */
export interface Storage {
  open(o?: OpenOptions): Promise<HubVaultStore>;
  /** Every stored row, read outside the vault, for ciphertext checks. */
  rawBlobs(): Promise<Map<string, Buffer>>;
  cleanup(): Promise<void>;
}

export interface Backend {
  name: string;
  fresh(): Promise<Storage>;
}

/** A clock the tests move by hand. All hubs of a test share it. */
export function clock(start = 1_000_000) {
  const c = { t: start };
  return { c, now: () => c.t };
}

/**
 * The vault behaviour both backends must show. SQLite is the reference: each case here also runs against the SQLite vault.
 * `open` is called twice for the cases with two hubs.
 */
export function vaultStoreCases(backend: Backend) {
  const t = (name: string, run: (s: Storage, c: ReturnType<typeof clock>) => Promise<void>) =>
    test(`${backend.name}: ${name}`, async () => {
      const storage = await backend.fresh();
      try {
        await run(storage, clock());
      } finally {
        await storage.cleanup();
      }
    });
  const open = (s: Storage, c: ReturnType<typeof clock>, o: OpenOptions = {}) => s.open({ secret: KEY, ttlMs: 30 * MIN, maxMs: 24 * HOUR, now: c.now, ...o });

  t("sliding TTL: each use refreshes the expiry", async (s, { c, now }) => {
    const v = await open(s, { c, now });
    const e = await v.put("n", "/f/a.zip", SECRET);
    assert.equal(e.remembered, false);
    assert.equal(e.expiresAt, c.t + 30 * MIN);
    c.t += 20 * MIN;
    assert.equal((await v.get("n", "/f/a.zip"))?.password, SECRET);
    c.t += 20 * MIN;
    assert.equal((await v.get("n", "/f/a.zip"))?.password, SECRET);
    c.t += 31 * MIN;
    assert.equal(await v.get("n", "/f/a.zip"), undefined);
    assert.equal((await v.list()).length, 0);
    assert.equal((await v.rows()).length, 0, "expired entries are purged");
    await v.close();
  });

  t("the absolute cap holds and a remembered entry never expires", async (s, { c, now }) => {
    const v = await open(s, { c, now }, { ttlMs: 30 * MIN, maxMs: HOUR });
    const e = await v.put("n", "/f/a.zip", SECRET);
    c.t += 20 * MIN;
    assert.equal((await v.extend(e.id))!.expiresAt, c.t + 30 * MIN);
    c.t = 1_000_000 + 40 * MIN;
    assert.equal((await v.extend(e.id))!.expiresAt, 1_000_000 + HOUR);
    c.t = 1_000_000 + HOUR + 1;
    assert.equal(await v.extend(e.id), undefined);
    assert.equal(await v.get("n", "/f/a.zip"), undefined);
    const r = await v.put("n", "/f/b.zip", SECRET, { remember: true });
    assert.equal(r.expiresAt, null);
    c.t += 1000 * HOUR;
    assert.equal((await v.get("n", "/f/b.zip"))?.remembered, true);
    await v.close();
  });

  t("folder entries, file identity and forgetting a path", async (s, { c, now }) => {
    const v = await open(s, { c, now });
    await v.put("n", "/a/b", "folder-pw", { scope: "folder" });
    assert.equal((await v.get("n", "/a/b/c/d.zip", undefined, false))?.scope, "folder");
    assert.equal(await v.get("n", "/a/x.zip", undefined, false), undefined);
    assert.equal(await v.get("m", "/a/b/c.zip", undefined, false), undefined, "another node");
    await v.put("n", "/old/name.zip", "pw", { fid: "1:2:3" });
    assert.equal((await v.get("n", "/new/name.zip", "1:2:3", false))?.password, "pw");
    assert.equal(await v.hasNode("n"), true);
    assert.equal(await v.hasNode("none"), false);
    await v.put("n", "/a/b/c/e.zip", "own");
    await v.put("n", "/a/other.zip", "other");
    // forgetting a file in the folder removes its own entry and the folder entry that would unlock it
    assert.equal(await v.forgetPath("n", "/a/b/c/e.zip"), 2);
    assert.equal((await v.get("n", "/a/other.zip", undefined, false))?.password, "other");
    assert.equal(await v.forgetPath("n", "/"), 2, "the root takes everything below it");
    assert.equal((await v.list()).length, 0);
    await v.close();
  });

  t("owners see only their own entries", async (s, { c, now }) => {
    const v = await open(s, { c, now });
    await v.put("n", "/x.zip", "one", { owner: "virt:one" });
    await v.put("n", "/x.zip", "two", { owner: "virt:two" });
    await v.put("n", "/x.zip", "nobody");
    assert.equal((await v.list()).length, 3);
    assert.equal((await v.get("n", "/x.zip", undefined, false, "virt:one"))?.password, "one");
    assert.equal((await v.get("n", "/x.zip", undefined, false, "virt:two"))?.password, "two");
    assert.equal(await v.get("n", "/x.zip", undefined, false, "virt:three"), undefined);
    assert.equal(await v.countUnowned(), 1);
    const one = (await v.list("virt:one"))[0]!;
    assert.equal(await v.forget(one.id, "virt:two"), false);
    assert.equal(await v.forget(one.id, "virt:one"), true);
    assert.equal(await v.forgetAll("virt:two"), 1);
    assert.equal(await v.forgetUnowned(), 1);
    assert.equal((await v.list()).length, 0);
    await v.close();
  });

  t("a put of the same key replaces the entry and keeps its id", async (s, { c, now }) => {
    const v = await open(s, { c, now });
    const first = await v.put("n", "/f.zip", "old", { remember: true });
    c.t += 5 * MIN;
    const second = await v.put("n", "/f.zip", "new");
    assert.equal(second.id, first.id);
    assert.equal(second.remembered, false, "typing it again without Remember ends a remembered entry");
    assert.equal((await v.get("n", "/f.zip"))?.password, "new");
    assert.equal((await v.list()).length, 1);
    await v.close();
  });

  t("ciphertext is unchanged by reads, uses and extensions, and v2 binds id, owner, node, scope and path", async (s, { c, now }) => {
    const v = await open(s, { c, now });
    const e = await v.put("n", "/f.zip", SECRET, { owner: "virt:a" });
    const before = await s.rawBlobs();
    assert.equal(before.size, 1);
    c.t += MIN;
    await v.get("n", "/f.zip", undefined, true, "virt:a");
    await v.extend(e.id, "virt:a");
    await v.list();
    await v.probe();
    const after = await s.rawBlobs();
    assert.deepEqual(after, before);
    const [row] = await v.rows();
    assert.equal(row!.id, e.id);
    assert.ok(row!.blob.equals(before.get(e.id)!));
    assert.equal(vaultBlobVersion(row!.blob), 2, "new rows use v2 format");
    const key = vaultKey(Buffer.from(KEY));
    const meta: VaultAuthMeta = { id: e.id, owner: "virt:a", node: "n", scope: "file", path: "/f.zip" };
    assert.equal(openVault(key, e.id, row!.blob, meta), SECRET, "decrypts with matching metadata");
    assert.equal(openVault(key, e.id, row!.blob), undefined, "v2 row fails closed without metadata");
    assert.equal(openVault(key, "another-id", row!.blob, { ...meta, id: "another-id" }), undefined, "mutated id is refused");
    assert.equal(openVault(key, e.id, row!.blob, { ...meta, owner: "virt:b" }), undefined, "mutated owner is refused");
    assert.equal(openVault(key, e.id, row!.blob, { ...meta, owner: null }), undefined, "null owner is refused");
    assert.equal(openVault(key, e.id, row!.blob, { ...meta, node: "m" }), undefined, "mutated node is refused");
    assert.equal(openVault(key, e.id, row!.blob, { ...meta, scope: "folder" }), undefined, "mutated scope is refused");
    assert.equal(openVault(key, e.id, row!.blob, { ...meta, path: "/g.zip" }), undefined, "mutated path is refused");
    await v.close();
  });

  const OTHER = "another-secret-of-enough-length";

  t("a wrong key reads as absent and no row is removed, in SQLite and Postgres alike", async (s, { c, now }) => {
    const v = await open(s, { c, now });
    await v.put("n", "/f.zip", SECRET);
    await v.close();
    const other = await open(s, { c, now }, { secret: OTHER });
    assert.equal(await other.get("n", "/f.zip"), undefined);
    assert.equal((await other.rows()).length, 1, "the row is hidden, never deleted");
    await other.close();
    const again = await open(s, { c, now });
    assert.equal((await again.get("n", "/f.zip", undefined, false))?.password, SECRET, "the right key still reads it");
    await again.close();
  });

  t("a hidden row does not block the fid match or the folder entry", async (s, { c, now }) => {
    const good = await open(s, { c, now });
    await good.put("n", "/a", "folder-pw", { scope: "folder" });
    await good.put("n", "/a/old.zip", "fid-pw", { fid: "1:2:3" });
    await good.close();
    // a hub with another key writes a row at the exact path: the good hub cannot read it, so it must not stop the folder entry
    const other = await open(s, { c, now }, { secret: OTHER });
    await other.put("n", "/a/new.zip", "other-pw");
    await other.close();
    const v = await open(s, { c, now });
    assert.equal((await v.get("n", "/a/new.zip", undefined, false))?.password, "folder-pw", "the folder entry is found past the hidden file row");
    assert.equal((await v.get("n", "/a/gone.zip", "1:2:3", false))?.password, "fid-pw", "the fid match still works");
    // a hidden row at the path while a fid row exists
    const other2 = await open(s, { c, now }, { secret: OTHER });
    await other2.put("n", "/a/moved.zip", "other-pw-2", { fid: "9:9:9" });
    await other2.close();
    assert.equal((await v.get("n", "/a/moved.zip", "1:2:3", false))?.password, "fid-pw", "a hidden path row does not block the fid match");
    await v.close();
  });

  t("a hidden row at the same file ID does not block the file-ID match", async (s, { c, now }) => {
    const good = await open(s, { c, now });
    await good.put("n", "/a/real.zip", "fid-pw", { fid: "5:5:5" });
    await good.close();
    c.t += MIN; // the hidden row is newer, so it is read first
    const other = await open(s, { c, now }, { secret: OTHER });
    await other.put("n", "/a/hidden.zip", "other-pw", { fid: "5:5:5" });
    await other.close();
    const v = await open(s, { c, now });
    assert.equal((await v.get("n", "/a/moved.zip", "5:5:5", false))?.password, "fid-pw");
    await v.close();
  });

  t("a save never replaces a row the hub cannot decrypt, and a forget makes room for it", async (s, { c, now }) => {
    const good = await open(s, { c, now });
    const first = await good.put("n", "/f.zip", "good-pw");
    await good.close();
    const wrong = await open(s, { c, now }, { secret: OTHER });
    await assert.rejects(async () => wrong.put("n", "/f.zip", "other-pw"), VaultKeyMismatch);
    assert.equal((await wrong.rows()).length, 1);
    await wrong.close();
    const back = await open(s, { c, now });
    assert.equal((await back.get("n", "/f.zip", undefined, false))?.password, "good-pw", "the good row is unchanged");
    assert.equal((await back.rows())[0]!.id, first.id);
    await back.close();
    // after a forget (by id) the wrong-key hub saves a new row
    const again = await open(s, { c, now }, { secret: OTHER });
    assert.equal(await again.forget(first.id), true);
    await again.put("n", "/f.zip", "other-pw");
    assert.equal((await again.get("n", "/f.zip", undefined, false))?.password, "other-pw");
    await again.close();
  });

  t("the list shows rows the hub cannot decrypt, marked, and never their text", async (s, { c, now }) => {
    const good = await open(s, { c, now });
    await good.put("n", "/a.zip", "pw-a");
    await good.close();
    c.t += MIN;
    const other = await open(s, { c, now }, { secret: OTHER });
    await other.put("n", "/b.zip", "pw-b");
    assert.deepEqual((await other.list()).map((e) => [e.path, e.undecryptable]), [["/b.zip", undefined], ["/a.zip", true]]);
    await other.close();
    const v = await open(s, { c, now });
    const listed = await v.list();
    assert.deepEqual(listed.map((e) => [e.path, e.undecryptable]), [["/b.zip", true], ["/a.zip", undefined]]);
    assert.doesNotMatch(JSON.stringify(listed), /pw-a|pw-b/);
    assert.equal((await v.rows()).length, 2, "both rows are kept");
    assert.equal(await v.forget(listed[0]!.id), true, "a marked row can be forgotten");
    assert.deepEqual((await v.list()).map((e) => e.path), ["/a.zip"]);
    await v.close();
  });

  t("rows the hub cannot decrypt are counted by id and the hub warns once, with no path, key or password", async (s, { c, now }) => {
    const other = await open(s, { c, now }, { secret: OTHER });
    for (let i = 0; i < 5; i++) await other.put("n", `/secret-dir/f${i}.zip`, `other-pw-${i}`);
    await other.close();
    const lines: string[] = [];
    const v = await open(s, { c, now }, { warn: (l) => lines.push(l) });
    for (let i = 0; i < 3; i++) await v.list();
    assert.equal(lines.length, 1, "one line for the process, however many lookups");
    assert.match(lines[0]!, /cannot be decrypted/);
    assert.doesNotMatch(lines[0]!, /secret-dir|other-pw|f\d\.zip/);
    assert.equal((await v.rows()).length, 5, "the rows are kept");
    await v.close();
  });

  t("a use after the entry expired does not revive it, and a remembered entry is always touched", async (s, { c, now }) => {
    const v = await open(s, { c, now });
    const e = await v.put("n", "/f.zip", SECRET);
    const kept = await v.put("n", "/r.zip", SECRET, { remember: true });
    c.t += 31 * MIN;
    await v.touch(e.id);
    await v.touch(kept.id);
    const rows = new Map((await v.rows()).map((r) => [r.id, r]));
    assert.equal(rows.get(e.id)!.lastUsed, e.lastUsed, "the expired entry is not touched");
    assert.equal(rows.get(kept.id)!.lastUsed, c.t, "a remembered entry has no expiry");
    assert.equal(await v.get("n", "/f.zip", undefined, false), undefined);
    // the absolute cap holds too: a sliding window that is still open does not pass created + max
    const w = await open(s, { c, now }, { ttlMs: 10 * HOUR, maxMs: 2 * HOUR });
    const capped = await w.put("n", "/c.zip", SECRET);
    c.t += 3 * HOUR;
    await w.touch(capped.id);
    assert.equal((await w.rows()).find((r) => r.id === capped.id)!.lastUsed, capped.lastUsed, "past the cap is not touched");
    await v.close();
    await w.close();
  });

  t("forget with the created time removes only the row that was read", async (s, { c, now }) => {
    const v = await open(s, { c, now });
    const first = await v.put("n", "/f.zip", "old");
    c.t += MIN;
    const second = await v.put("n", "/f.zip", "new");
    assert.equal(second.id, first.id);
    assert.equal(await v.forget(first.id, undefined, first.createdAt), false, "a stale 401 does not remove the new password");
    assert.equal((await v.get("n", "/f.zip", undefined, false))?.password, "new");
    assert.equal(await v.forget(second.id, undefined, second.createdAt), true);
    assert.equal((await v.rows()).length, 0);
    await v.close();
  });

  t("a short or damaged ciphertext never opens (v1 and v2)", async () => {
    const key = vaultKey(Buffer.from(KEY));
    const sealedV1 = sealVault(key, "id-1", "pw");
    assert.equal(openVault(key, "id-1", sealedV1), "pw");
    assert.equal(openVault(key, "id-1", sealedV1.subarray(0, 27)), undefined, "v1 shorter than IV and tag");
    assert.equal(openVault(key, "id-1", sealedV1.subarray(0, 12)), undefined);
    // an empty password is valid: IV and a 16 byte tag only
    assert.equal(openVault(key, "id-1", sealVaultV1(key, "id-1", "")), "");
    const badV1 = Buffer.from(sealedV1);
    badV1.writeUInt8(badV1.readUInt8(badV1.length - 1) ^ 1, badV1.length - 1);
    assert.equal(openVault(key, "id-1", badV1), undefined);

    const meta: VaultAuthMeta = { id: "id-2", owner: "virt:a", node: "n1", scope: "file", path: "/a.zip" };
    const sealedV2 = sealVaultV2(key, meta, "pw-v2");
    assert.equal(vaultBlobVersion(sealedV2), 2);
    assert.equal(openVaultV2(key, meta, sealedV2), "pw-v2");
    assert.equal(openVault(key, meta.id, sealedV2, meta), "pw-v2");
    assert.equal(openVault(key, meta.id, sealedV2), undefined, "missing metadata fails closed");
    assert.equal(openVaultV2(key, meta, sealedV2.subarray(0, 35)), undefined, "v2 shorter than magic + IV + tag");
    assert.equal(openVaultV2(key, meta, sealedV2.subarray(8)), undefined, "stripped magic fails closed");
    assert.equal(openVaultV1(key, meta.id, sealedV2.subarray(8)), undefined, "downgrade by stripping magic fails");
    assert.equal(openVaultV2(key, meta, sealVaultV2(key, meta, "")), "");
    const badV2 = Buffer.from(sealedV2);
    badV2.writeUInt8(badV2.readUInt8(badV2.length - 1) ^ 1, badV2.length - 1);
    assert.equal(openVaultV2(key, meta, badV2), undefined);
  });

  t("a hub under the write fence refuses writes and deletes and records nothing", async (s, { c, now }) => {
    const writer = await open(s, { c, now });
    const e = await writer.put("n", "/f.zip", SECRET);
    await writer.put("n", "/g.zip", SECRET);
    const fenced = await open(s, { c, now }, { canWrite: () => false });
    const before = await s.rawBlobs();
    const refused = (call: () => unknown) => assert.rejects(async () => call(), NotWriter);
    await refused(() => fenced.put("n", "/h.zip", "x"));
    await refused(() => fenced.touch(e.id));
    await refused(() => fenced.extend(e.id));
    await refused(() => fenced.forget(e.id));
    await refused(() => fenced.forgetPath("n", "/f.zip"));
    await refused(() => fenced.forgetAll());
    await refused(() => fenced.forgetUnowned());
    assert.equal((await fenced.get("n", "/f.zip", undefined, false))?.password, SECRET, "reads still work");
    assert.equal((await fenced.list()).length, 2);
    await fenced.probe();
    assert.equal(await fenced.purge(), 0);
    // an expired entry is hidden and not deleted
    c.t += 25 * HOUR;
    assert.equal(await fenced.get("n", "/f.zip", undefined, false), undefined);
    assert.equal((await fenced.list()).length, 0);
    assert.equal(await fenced.countUnowned(), 0);
    assert.deepEqual(await s.rawBlobs(), before, "no row was deleted or changed");
    await writer.close();
    await fenced.close();
  });

  t("the entries survive a restart", async (s, { c, now }) => {
    const v = await open(s, { c, now });
    const e = await v.put("n", "/f.zip", SECRET, { remember: true, owner: "virt:a" });
    const folder = await v.put("n", "/dir", "folder-pw", { scope: "folder" });
    const before = await s.rawBlobs();
    await v.close();
    const again = await open(s, { c, now });
    assert.equal(again.persistent, true);
    assert.equal((await again.get("n", "/f.zip", undefined, false, "virt:a"))?.password, SECRET);
    assert.equal((await again.get("n", "/dir/x.zip", undefined, false))?.id, folder.id);
    assert.deepEqual((await again.list("virt:a")).map((x) => x.id), [e.id]);
    assert.deepEqual(await s.rawBlobs(), before);
    await again.close();
  });

  t("two hubs write at once: no write is lost and one key keeps one row", async (s, { c, now }) => {
    const a = await open(s, { c, now });
    const b = await open(s, { c, now });
    const writes: unknown[] = [];
    for (let i = 0; i < 40; i++) {
      writes.push(a.put("n", `/own-a/${i}.zip`, `a-${i}`));
      writes.push(b.put("n", `/own-b/${i}.zip`, `b-${i}`));
      // both hubs save the same key at the same time
      writes.push(a.put("n", `/shared/${i}.zip`, `shared-a-${i}`));
      writes.push(b.put("n", `/shared/${i}.zip`, `shared-b-${i}`));
    }
    await Promise.all(writes);
    const rows = await a.rows();
    assert.equal(rows.length, 120);
    assert.equal(new Set(rows.map((r) => `${r.owner ?? ""}\0${r.node}\0${r.scope}\0${r.path}`)).size, 120);
    for (let i = 0; i < 40; i++) {
      assert.equal((await b.get("n", `/own-a/${i}.zip`, undefined, false))?.password, `a-${i}`);
      assert.equal((await a.get("n", `/own-b/${i}.zip`, undefined, false))?.password, `b-${i}`);
      const winner = (await a.get("n", `/shared/${i}.zip`, undefined, false))?.password;
      assert.ok(winner === `shared-a-${i}` || winner === `shared-b-${i}`, "one whole password wins, never a mix");
      assert.equal((await b.get("n", `/shared/${i}.zip`, undefined, false))?.password, winner, "both hubs read the same one");
    }
    // a forget on one hub is seen by the other, and uses on both hubs are kept
    const victim = (await a.list()).find((x) => x.path === "/own-a/0.zip")!;
    assert.equal(await b.forget(victim.id), true);
    assert.equal(await a.forget(victim.id), false);
    assert.equal(await a.get("n", "/own-a/0.zip"), undefined);
    await Promise.all([a.touch(rows[0]!.id), b.touch(rows[0]!.id), a.extend(rows[1]!.id), b.extend(rows[1]!.id)]);
    await a.close();
    await b.close();
  });
}
