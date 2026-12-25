import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { addressKey, blockMs, LoginLimiter } from "../../src/auth/limiter.ts";
import { sessionKey } from "../../src/auth/sessions.ts";
import { keyFingerprint } from "../../src/auth/sshkey.ts";
import { loadPostgresConnection } from "../../src/config.ts";
import type { AccountMutation, AuthChange, HubAuthStore, SignInProof } from "../../src/hub-store/auth.ts";
import { AuthChangeReader } from "../../src/hub-store/auth-changes.ts";
import { AUTH_LOCK_TIMEOUT_MS } from "../../src/hub-store/postgres-auth.ts";
import { AUTH_CHANGE_LOCK, LIMIT_PRUNE_LOCK } from "../../src/hub-store/schema.ts";
import { migrateHubStore } from "../../src/hub-store/migrate.ts";
import { createPostgresAuthStore, type PostgresAuthOptions } from "../../src/hub-store/postgres-auth-store.ts";
import { createPostgresDatabase, type PostgresDatabase } from "../../src/hub-store/postgres.ts";
import { openRuntime, until } from "../hub-store-helpers.ts";

// Hub HA item 3. These tests run against the PostgreSQL 17 service of the CI job (and its two synchronous standbys).
// Each test uses names that start with "ha3-" and removes them, so it can share the database with the other Postgres tests.

const SECRET_HASH = "scrypt$15$8$1$SECRETSALTCANARY$SECRETHASHCANARY";
const hash = (tag: string) => `scrypt$15$8$1$${tag}salt$${tag}hash`;
const baseOptions: PostgresAuthOptions = { idleMs: 120_000, maxMs: 240_000, maxSwitchMs: 60_000, admins: [], tailscale: "socket" };

function sshKey(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  const field = (b: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(b.length);
    return Buffer.concat([length, b]);
  };
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(raw)]).toString("base64")} ha3`;
}

/** The streams of one hub, as its change reader closes them. A repeated change does nothing more. */
class Streams {
  readonly open = new Map<string, { kind?: string; name?: string; epoch: number }>();
  readonly closed = new Map<string, number>();
  readonly applied: bigint[] = [];
  stale = 0;
  add(key: string, kind?: string, name?: string, epoch = 0) { this.open.set(key, { kind, name, epoch }); }
  apply = (change: AuthChange) => {
    this.applied.push(change.id);
    for (const [key, stream] of [...this.open]) {
      const end = change.end;
      const hit = "key" in end ? end.key === key && !end.asRoot
        : end.kind === stream.kind && end.name === stream.name && stream.epoch <= (change as { throughEpoch: number }).throughEpoch;
      if (hit) {
        this.open.delete(key);
        this.closed.set(key, Date.now());
      }
    }
  };
  closeAll = () => {
    this.stale++;
    for (const key of this.open.keys()) this.closed.set(key, Date.now());
    this.open.clear();
  };
}

test("Postgres auth store: accounts, sessions, challenges and rate limits", {
  skip: process.env.FILEDECK_TEST_POSTGRES !== "1" && "Set FILEDECK_TEST_POSTGRES=1 and supply dedicated test database credentials",
}, async (t) => {
  const env = process.env;
  const logs: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ["log", "warn", "error"] as const) {
    console[level] = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  }
  const migrator = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_MIGRATOR_URL"));
  await migrateHubStore(migrator, env.FILEDECK_POSTGRES_RUNTIME_ROLE!);
  const dbA = await openRuntime();
  const dbB = await openRuntime();
  const a = createPostgresAuthStore(dbA, baseOptions);
  const b = createPostgresAuthStore(dbB, baseOptions);

  const clean = async () => {
    await migrator.query(`
      DELETE FROM filedeck.sessions WHERE name LIKE 'ha3-%';
      DELETE FROM filedeck.account_keys WHERE name LIKE 'ha3-%';
      DELETE FROM filedeck.accounts WHERE name LIKE 'ha3-%';
      DELETE FROM filedeck.retired_accounts WHERE name LIKE 'ha3-%';
      DELETE FROM filedeck.sys_users WHERE name LIKE 'ha3-%';
      DELETE FROM filedeck.root_switches WHERE name LIKE 'ha3-%';
      DELETE FROM filedeck.source_grants WHERE name LIKE 'ha3-%';
      DELETE FROM filedeck.tailnet_links WHERE name LIKE 'ha3-%';
      DELETE FROM filedeck.sharing_tokens WHERE name LIKE 'ha3-%';
      DELETE FROM filedeck.auth_challenges WHERE name LIKE 'ha3-%' OR address LIKE 'ha3-%';
      DELETE FROM filedeck.rate_reservations WHERE name_subject LIKE 'ha3-%' OR address_subject LIKE '203.0.113.%' OR address_subject LIKE '2001:db8:%';
      DELETE FROM filedeck.rate_limits WHERE subject LIKE 'ha3-%' OR subject LIKE '203.0.113.%' OR subject LIKE '2001:db8:%' OR rule = 'challenge';
      DELETE FROM filedeck.hub_flags WHERE name = 'bootstrap_used';
    `);
  };
  await clean();

  /** A virtual administrator with a live session. Tests use its session key as the caller of account changes. */
  async function admin(name = "ha3-admin", store = a) {
    await migrator.query("INSERT INTO filedeck.accounts(name, password_hash, admin, epoch, nodes) VALUES ($1, $2, true, 0, '{}') ON CONFLICT DO NOTHING", [name, hash("admin")]);
    const raw = await store.sessions.issue({ kind: "virt", name, epoch: 0, method: "password", passwordHash: hash("admin") });
    assert.ok(raw);
    return sessionKey(raw);
  }
  const create = (store: HubAuthStore, caller: string, name: string, extra: Partial<Extract<AccountMutation, { type: "create" }>["account"]> = {}) =>
    store.accounts.mutate(caller, { type: "create", account: { name, admin: false, nodes: {}, passwordHash: hash("one"), ...extra } });

  try {
    await t.test("both hubs share one hub ID, and the first bootstrap wins (requirement 1)", async () => {
      assert.equal(await a.hubId(), await b.hubId());
      const results = await Promise.all([a.accounts.bootstrap("ha3-first", hash("boot")), b.accounts.bootstrap("ha3-second", hash("boot"))]);
      assert.deepEqual(results.toSorted(), ["created", "used"]);
      assert.equal(await a.accounts.bootstrapUsed(), true);
      const created = results[0] === "created" ? "ha3-first" : "ha3-second";
      assert.equal((await b.accounts.get(created))?.admin, true);
      assert.equal(await a.accounts.bootstrap("ha3-third", hash("boot")), "used");
      assert.equal(await a.accounts.get("ha3-third"), undefined);
      await assert.rejects(a.accounts.bootstrap("ha3-bad", "not a hash"), /not a scrypt hash/);
      await clean();
      // A used marker with an existing account creates nothing.
      await migrator.query("INSERT INTO filedeck.accounts(name, password_hash, admin, epoch, nodes) VALUES ('ha3-first', NULL, false, 0, '{}')");
      assert.equal(await a.accounts.bootstrap("ha3-first", hash("boot")), "conflict");
      assert.equal(await b.accounts.bootstrapUsed(), true);
      await clean();
    });

    await t.test("account changes check the caller, the rules and the last administrator on the primary", async () => {
      const caller = await admin();
      assert.deepEqual(await create(a, caller, "ha3-user"), { status: "committed" });
      assert.deepEqual(await create(b, caller, "ha3-user"), { status: "conflict" });
      assert.deepEqual(await create(a, caller, "root"), { status: "conflict" });
      assert.deepEqual(await create(a, caller, "ha3-bad", { passwordHash: undefined, keys: ["not a key"] }), { status: "conflict" });
      assert.equal((await b.accounts.identity("virt", "ha3-user"))?.epoch, 0);
      assert.deepEqual((await a.accounts.list()).map((x) => x.name), ["ha3-admin", "ha3-user"]);

      // A caller who is no administrator, or whose session has gone, changes nothing.
      const userSession = await a.sessions.issue({ kind: "virt", name: "ha3-user", epoch: 0, method: "password", passwordHash: hash("one") });
      assert.deepEqual(await create(a, sessionKey(userSession!), "ha3-other"), { status: "forbidden" });
      assert.deepEqual(await create(a, "no-such-session", "ha3-other"), { status: "forbidden" });

      const updated = await b.accounts.mutate(caller, { type: "update", name: "ha3-user", patch: { passwordHash: hash("two"), admin: true } });
      assert.deepEqual(updated, { status: "committed", priorEpoch: 0 });
      assert.equal((await a.accounts.get("ha3-user"))?.epoch, 1);
      assert.deepEqual(await a.accounts.mutate(caller, { type: "update", name: "ha3-missing", patch: {} }), { status: "not-found" });

      // Only one administrator who can sign in is left: the change that removes it is refused, in the same transaction as the check.
      await a.accounts.mutate(caller, { type: "update", name: "ha3-user", patch: { admin: false } });
      const strict = createPostgresAuthStore(dbA, baseOptions);
      assert.deepEqual(await strict.accounts.mutate(caller, { type: "update", name: "ha3-admin", patch: { admin: false } }), { status: "last-admin" });
      assert.deepEqual(await strict.accounts.mutate(caller, { type: "update", name: "ha3-admin", patch: { password: null } }), { status: "last-admin" });
      assert.deepEqual(await strict.accounts.mutate(caller, { type: "remove", name: "ha3-admin" }), { status: "last-admin" });
      assert.equal((await a.accounts.get("ha3-admin"))?.admin, true);
      await clean();
    });

    await t.test("requirement 1: a session is inserted only while kind, credential and epoch still match", async () => {
      const caller = await admin();
      const fp = (line: string) => keyFingerprint(line)!;
      const issueProof = (name: string): Extract<SignInProof, { kind: "virt"; method: "password" }> =>
        ({ kind: "virt", name, epoch: 0, method: "password", passwordHash: hash("one") });

      // password change versus session insert, from both hubs, repeated
      for (let i = 0; i < 12; i++) {
        const name = `ha3-pw${i}`;
        await create(a, caller, name);
        const [issued, changed] = await Promise.all([
          (i % 2 ? a : b).sessions.issue(issueProof(name), "203.0.113.5", { method: "password" }),
          (i % 2 ? b : a).accounts.mutate(caller, { type: "update", name, patch: { passwordHash: hash("two") } }),
        ]);
        assert.equal(changed.status, "committed");
        if (issued) assert.equal(await b.sessions.peek(sessionKey(issued)), false, "a session of the old password must not survive");
        assert.equal(await a.sessions.issue(issueProof(name)), undefined, "the old proof must fail after the change");
        assert.equal(await a.sessions.count("virt", name), 0);
      }

      // key removal versus session insert
      const key = sshKey();
      await create(a, caller, "ha3-keyed", { keys: [key] });
      for (let i = 0; i < 6; i++) {
        const epoch = (await a.accounts.epochOf("virt", "ha3-keyed"))!;
        const [issued, removed] = await Promise.all([
          (i % 2 ? a : b).sessions.issue({ kind: "virt", name: "ha3-keyed", epoch, method: "key", publicKey: key }),
          (i % 2 ? b : a).accounts.mutate(caller, { type: "remove-key", name: "ha3-keyed", fingerprint: fp(key) }),
        ]);
        assert.equal(removed.status, "committed");
        if (issued) assert.equal(await b.sessions.peek(sessionKey(issued)), false, "a session of a removed key must not survive");
        const next = (await a.accounts.epochOf("virt", "ha3-keyed"))!;
        assert.equal(await a.sessions.issue({ kind: "virt", name: "ha3-keyed", epoch: next, method: "key", publicKey: key }), undefined, "the key is gone");
        assert.equal((await b.accounts.mutate(caller, { type: "add-key", name: "ha3-keyed", publicKey: key })).status, "committed");
      }

      // tailnet unlink versus session insert
      await create(a, caller, "ha3-linked", { links: [{ subject: "ha3@example", kind: "login" }] });
      const [linkedSession, unlinked] = await Promise.all([
        a.sessions.issue({ kind: "virt", name: "ha3-linked", epoch: 0, method: "tailscale", subject: "ha3@example" }, undefined, { method: "tailscale", tailnetSubject: "ha3@example" }),
        b.accounts.mutate(caller, { type: "update", name: "ha3-linked", patch: { links: [] } }),
      ]);
      assert.equal(unlinked.status, "committed");
      if (linkedSession) assert.equal(await b.sessions.peek(sessionKey(linkedSession)), false);
      assert.equal(await a.sessions.issue({ kind: "virt", name: "ha3-linked", epoch: 1, method: "tailscale", subject: "ha3@example" }), undefined);
      // A link taken by another account refuses the whole change.
      await create(a, caller, "ha3-taker", { links: [{ subject: "ha3-taken@example", kind: "login" }] });
      assert.deepEqual(await a.accounts.mutate(caller, { type: "update", name: "ha3-linked", patch: { links: [{ subject: "ha3-taken@example", kind: "login" }] } }), { status: "conflict" });
      assert.deepEqual(await b.links.forAccount("virt", "ha3-linked"), []);
      assert.deepEqual(await b.links.owner("ha3-taken@example"), { kind: "virt", name: "ha3-taker" });

      // account deletion and recreation: the old proof and the old session stay dead
      await create(a, caller, "ha3-again");
      const old = await a.sessions.issue(issueProof("ha3-again"));
      assert.ok(old);
      assert.equal(await b.sessions.peek(sessionKey(old)), true);
      const removedAccount = await b.accounts.mutate(caller, { type: "remove", name: "ha3-again" });
      assert.deepEqual(removedAccount, { status: "committed", priorEpoch: 0 });
      assert.equal(await a.sessions.peek(sessionKey(old)), false);
      assert.equal(await a.sessions.issue(issueProof("ha3-again")), undefined);
      await create(a, caller, "ha3-again");
      assert.equal((await a.accounts.get("ha3-again"))?.epoch, 3, "a name made again starts above its retired epoch");
      assert.equal(await a.sessions.peek(sessionKey(old)), false, "the old session must not return with the new account");
      assert.equal(await a.sessions.issue(issueProof("ha3-again")), undefined, "a proof of the deleted account must fail");
      assert.ok(await a.sessions.issue({ ...issueProof("ha3-again"), epoch: 3 }));

      // a system account: the epoch decides
      const sysOld = await a.sessions.issue({ kind: "sys", name: "ha3-sys", epoch: 0, method: "password" });
      assert.ok(sysOld);
      await a.sessions.endAll("sys", "ha3-sys");
      assert.equal(await b.sessions.peek(sessionKey(sysOld)), false);
      assert.equal(await b.sessions.issue({ kind: "sys", name: "ha3-sys", epoch: 0, method: "password" }), undefined);
      assert.ok(await b.sessions.issue({ kind: "sys", name: "ha3-sys", epoch: 1, method: "password" }));
      // a proof for the wrong account kind fails
      assert.equal(await b.sessions.issue({ kind: "virt", name: "ha3-sys", epoch: 1, method: "password", passwordHash: hash("one") }), undefined);
      await clean();
    });

    await t.test("requirement 1: touch and lookup use only a live row, and revocation has no grace on the primary", async () => {
      const caller = await admin();
      await create(a, caller, "ha3-live");
      const raw = (await a.sessions.issue({ kind: "virt", name: "ha3-live", epoch: 0, method: "password", passwordHash: hash("one") }, "203.0.113.9", { method: "password" }))!;
      const key = sessionKey(raw);
      const lastUsed = async () => Number((await migrator.query("SELECT last_used FROM filedeck.sessions WHERE id = $1", [key])).rows[0]?.last_used);
      const touchedAt = await lastUsed();

      // A touch inside a minute leaves the row. An older one moves it. Lookup with touch false never writes.
      assert.equal(await b.sessions.touch(raw), true);
      assert.equal(await lastUsed(), touchedAt);
      await migrator.query("UPDATE filedeck.sessions SET last_used = last_used - 90000, created = created - 90000 WHERE id = $1", [key]);
      const stale = await lastUsed();
      assert.ok(await b.sessions.lookup(raw, { touch: false }));
      assert.equal(await lastUsed(), stale);
      assert.ok(await b.sessions.lookup(raw, { touch: true }));
      assert.ok(await lastUsed() > stale + 80_000);

      // An idle row, an expired row and a revoked row are not touched and not returned.
      await migrator.query("UPDATE filedeck.sessions SET last_used = last_used - 200000 WHERE id = $1", [key]);
      const idle = await lastUsed();
      assert.equal(await a.sessions.touch(raw), false);
      assert.equal(await a.sessions.lookup(raw, { touch: true }), undefined);
      assert.equal(await lastUsed(), idle);
      assert.deepEqual((await a.sessions.state(key)), { state: "idle", until: Number((await migrator.query("SELECT created FROM filedeck.sessions WHERE id = $1", [key])).rows[0]!.created) + 240_000 });
      await migrator.query("UPDATE filedeck.sessions SET created = created - 300000, last_used = $2 WHERE id = $1", [key, Date.now()]);
      assert.equal(await a.sessions.touch(raw), false);
      assert.deepEqual(await a.sessions.state(key), { state: "gone" });

      const fresh = (await a.sessions.issue({ kind: "virt", name: "ha3-live", epoch: 0, method: "password", passwordHash: hash("one") }))!;
      assert.equal(await b.sessions.lookup(fresh, { touch: true }).then((s) => s?.name), "ha3-live");
      const through = await b.accounts.mutate(caller, { type: "revoke", kind: "virt", name: "ha3-live" });
      assert.equal(through.status, "committed");
      // zero grace: the next call on the other hub already refuses it
      assert.equal(await a.sessions.lookup(fresh, { touch: false }), undefined);
      assert.equal(await a.sessions.touch(fresh), false);
      assert.equal(await a.sessions.recordOf(sessionKey(fresh)), undefined);
      assert.deepEqual((await a.sessions.list()).filter((r) => r.name === "ha3-live"), []);
      await clean();
    });

    await t.test("L4: a lookup whose touch loses to a concurrent revoke does not return the old row", async () => {
      const caller = await admin();
      await create(a, caller, "ha3-race");
      const raw = (await a.sessions.issue({ kind: "virt", name: "ha3-race", epoch: 0, method: "password", passwordHash: hash("one") }))!;
      const key = sessionKey(raw);
      // The touch is due. Another transaction deletes the row and holds the lock while the lookup has its snapshot.
      await migrator.query("UPDATE filedeck.sessions SET last_used = last_used - 90000, created = created - 90000 WHERE id = $1", [key]);
      let lookup!: Promise<unknown>;
      await migrator.transaction(async (tx) => {
        await tx.query("DELETE FROM filedeck.sessions WHERE id = $1", [key]);
        lookup = b.sessions.lookup(raw, { touch: true });
        await delay(500);
      });
      assert.equal(await lookup, undefined);
      // The same for touch().
      const again = (await a.sessions.issue({ kind: "virt", name: "ha3-race", epoch: 0, method: "password", passwordHash: hash("one") }))!;
      await migrator.query("UPDATE filedeck.sessions SET last_used = last_used - 90000, created = created - 90000 WHERE id = $1", [sessionKey(again)]);
      let touch!: Promise<boolean>;
      await migrator.transaction(async (tx) => {
        await tx.query("DELETE FROM filedeck.sessions WHERE id = $1", [sessionKey(again)]);
        touch = b.sessions.touch(again);
        await delay(500);
      });
      assert.equal(await touch, false);
      await clean();
    });

    await t.test("sessions report their sign-in method, list, count and end by public ID", async () => {
      const caller = await admin();
      await create(a, caller, "ha3-info");
      const raw = (await a.sessions.issue({ kind: "virt", name: "ha3-info", epoch: 0, method: "password", passwordHash: hash("one") }, "203.0.113.10", { method: "password" }))!;
      const key = sessionKey(raw);
      assert.deepEqual(await b.sessions.lookup(raw, { touch: false }), { kind: "virt", name: "ha3-info", method: "password" });
      const [info] = (await b.sessions.list()).filter((s) => s.name === "ha3-info");
      assert.equal(info?.address, "203.0.113.10");
      assert.equal(info?.method, "password");
      assert.equal(await a.sessions.count("virt", "ha3-info"), 1);
      assert.equal(await a.sessions.endsAt(key), Number((await migrator.query("SELECT created FROM filedeck.sessions WHERE id = $1", [key])).rows[0]!.created) + 240_000);
      assert.equal(await a.sessions.endById("0".repeat(32)), false);
      assert.equal(await a.sessions.endById(info!.id), true);
      assert.equal(await b.sessions.peek(key), false);
      assert.equal(await a.sessions.endById(info!.id), false);
      await clean();
    });

    await t.test("requirement 2: revocation events commit with the change, in order, with a cursor for each hub", async () => {
      const caller = await admin();
      const readerA = `ha3-a-${randomBytes(4).toString("hex")}`;
      const readerB = `ha3-b-${randomBytes(4).toString("hex")}`;
      // A new reader starts at the newest change.
      assert.deepEqual(await a.changes.read(readerA, 100), []);
      assert.deepEqual(await b.changes.read(readerB, 100), []);
      await create(a, caller, "ha3-order");
      const sessions = await Promise.all([1, 2, 3].map(() => a.sessions.issue({ kind: "virt", name: "ha3-order", epoch: 0, method: "password", passwordHash: hash("one") })));
      await b.sessions.endKey(sessionKey(sessions[0]!));
      await a.accounts.mutate(caller, { type: "update", name: "ha3-order", patch: { admin: false } });

      const first = await a.changes.read(readerA, 100);
      assert.deepEqual(first.map((c) => "key" in c.end ? "key" : "account"), ["key", "account"]);
      assert.ok(first[0]!.id < first[1]!.id);
      assert.equal((first[1] as { throughEpoch: number }).throughEpoch, 0);
      // Reading again without advancing returns the same changes. Another hub's cursor is its own.
      assert.deepEqual(await a.changes.read(readerA, 100), first);
      assert.deepEqual((await b.changes.read(readerB, 100)).map((c) => c.id), first.map((c) => c.id));
      await a.changes.advance(readerA, first[0]!.id);
      assert.deepEqual((await a.changes.read(readerA, 100)).map((c) => c.id), [first[1]!.id]);
      assert.equal((await b.changes.read(readerB, 100)).length, 2);
      // The cursor never moves back, and a repeated advance changes nothing.
      await a.changes.advance(readerA, first[1]!.id);
      await a.changes.advance(readerA, first[0]!.id);
      await a.changes.advance(readerA, first[1]!.id);
      assert.deepEqual(await a.changes.read(readerA, 100), []);
      assert.equal((await b.changes.read(readerB, 1)).length, 1, "the batch size bounds a read");

      // A change that is still open blocks later changes from view: IDs follow the commit order.
      const slow = (async () => {
        const { authChangeTransaction } = await import("../../src/hub-store/postgres-auth.ts");
        await authChangeTransaction(dbA, async (tx) => {
          await tx.query("INSERT INTO filedeck.auth_changes(event, created) VALUES ($1, 0)", [JSON.stringify({ key: "ha3-slow-first" })]);
          await delay(400);
        });
      })();
      await delay(100);
      const second = b.sessions.endKey("ha3-slow-second");
      const seen: string[] = [];
      const watch = (async () => {
        while (seen.length < 2) {
          for (const change of await b.changes.read(readerB, 100)) {
            const key = "key" in change.end ? change.end.key : "";
            if (key.startsWith("ha3-slow") && !seen.includes(key)) seen.push(key);
          }
          await delay(20);
        }
      })();
      await Promise.all([slow, second, watch]);
      assert.deepEqual(seen, ["ha3-slow-first", "ha3-slow-second"]);
      await clean();
    });

    await t.test("requirement 2: a peer hub closes revoked streams within 5 s, also when its reader loses the database", async () => {
      const caller = await admin();
      await create(a, caller, "ha3-stream");
      const issue = async () => (await b.sessions.issue({ kind: "virt", name: "ha3-stream", epoch: 0, method: "password", passwordHash: hash("one") }))!;
      const peerStreams = new Streams();
      const reader = new AuthChangeReader({ store: b.changes, reader: `ha3-peer-${randomBytes(4).toString("hex")}`, apply: peerStreams.apply, onStale: peerStreams.closeAll });
      reader.start();
      try {
        await until(() => reader.current(), 5000, "the reader to confirm");
        const logout = sessionKey(await issue());
        const account = sessionKey(await issue());
        peerStreams.add(logout, "virt", "ha3-stream", 0);
        peerStreams.add(account, "virt", "ha3-stream", 0);

        // Logout on hub A reaches the streams on hub B. No notification exists: the poll alone does it.
        const t0 = Date.now();
        await a.sessions.endKey(logout);
        await until(() => peerStreams.closed.has(logout), 5000, "the logout stream to close");
        assert.ok(peerStreams.closed.get(logout)! - t0 < 5000);
        assert.ok(peerStreams.open.has(account));

        const t1 = Date.now();
        await a.accounts.mutate(caller, { type: "update", name: "ha3-stream", patch: { admin: false } });
        await until(() => peerStreams.closed.has(account), 5000, "the account stream to close");
        assert.ok(peerStreams.closed.get(account)! - t1 < 5000);

        // Cancelling twice is harmless: replay every change from the start and see no new close.
        const closedBefore = new Map(peerStreams.closed);
        await b.changes.advance(`ha3-replay`, 0n);
        for (const change of await b.changes.read(`ha3-replay`, 100)) peerStreams.apply(change);
        assert.deepEqual(peerStreams.closed, closedBefore);

        // A stream opened after the change, under the new epoch, survives the replay of the old account change.
        const later = sessionKey((await b.sessions.issue({ kind: "virt", name: "ha3-stream", epoch: 1, method: "password", passwordHash: hash("one") }))!);
        peerStreams.add(later, "virt", "ha3-stream", 1);
        for (const change of await b.changes.read(`ha3-replay`, 100)) peerStreams.apply(change);
        assert.ok(peerStreams.open.has(later));
      } finally {
        reader.stop();
      }

      // A reader that loses the database closes everything that depends on it before the 5 s limit.
      const lonely = await openRuntime();
      const lonelyStore = createPostgresAuthStore(lonely, baseOptions);
      const lonelyStreams = new Streams();
      const lonelyReader = new AuthChangeReader({ store: lonelyStore.changes, reader: `ha3-lonely-${randomBytes(4).toString("hex")}`, apply: lonelyStreams.apply, onStale: lonelyStreams.closeAll });
      lonelyReader.start();
      try {
        await until(() => lonelyReader.current(), 5000, "the lonely reader to confirm");
        lonelyStreams.add("ha3-lonely-stream");
        const lost = Date.now();
        await lonely.close();
        const logout = sessionKey((await b.sessions.issue({ kind: "virt", name: "ha3-stream", epoch: 1, method: "password", passwordHash: hash("one") }))!);
        await a.sessions.endKey(logout);
        await until(() => lonelyStreams.stale > 0, 5000, "the reader to go stale");
        assert.ok(Date.now() - lost < 5000);
        assert.equal(lonelyReader.current(), false, "protected work must be refused while the reader is not current");
        assert.ok(lonelyStreams.closed.has("ha3-lonely-stream"));
      } finally {
        lonelyReader.stop();
      }
      await clean();
    });

    await t.test("requirement 3: root switches are serialised per account, unique across clear, logout and restart", async () => {
      const sysOptions = { ...baseOptions, admins: ["ha3-root"] };
      const sa = createPostgresAuthStore(dbA, sysOptions);
      const sb = createPostgresAuthStore(dbB, sysOptions);
      const login = async (store: HubAuthStore) => sessionKey((await store.sessions.issue({ kind: "sys", name: "ha3-root", epoch: 0, method: "password" }))!);
      const one = await login(sa);
      const two = await login(sb);
      const until1 = Date.now() + 30_000;

      // allocations race on both hubs: every ID is new and only the newest switch of the account stays
      const ids = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? sa : sb).switches.allocate(i % 2 ? one : two, until1)));
      assert.equal(new Set(ids).size, 8);
      assert.ok(ids.every((id) => id !== undefined));
      const survivors = (await Promise.all([one, two].map((k) => sa.switches.active(k)))).filter(Boolean);
      assert.equal(survivors.length, 1);
      const ended = (await migrator.query("SELECT switch_id FROM filedeck.auth_changes WHERE event->>'asRoot' = 'true' AND event->>'key' = ANY($1) ORDER BY id", [[one, two]])).rows;
      assert.ok(ended.length >= 7, "each replaced switch publishes its ID");

      const live = (await sa.switches.active(one)) ?? (await sa.switches.active(two));
      const liveKey = (await sa.switches.active(one)) ? one : two;
      assert.ok(live);
      assert.equal(await sb.switches.valid(liveKey, live.switchId), true);
      // clear
      assert.equal(await sa.switches.clear(liveKey, live.switchId), true);
      assert.equal(await sb.switches.valid(liveKey, live.switchId), false);
      const afterClear = (await sb.switches.allocate(liveKey, until1))!;
      assert.ok(afterClear > live.switchId, "a cleared ID is never given again");
      assert.equal(await sa.switches.valid(liveKey, live.switchId), false, "an old switch cannot authorise a call");

      // logout publishes the ended switch ID
      const beforeLogout = await migrator.query("SELECT coalesce(max(id), 0) AS id FROM filedeck.auth_changes");
      await sb.sessions.endKey(liveKey);
      const logoutEvents = (await migrator.query<{ switch_id: string | null; event: { key: string; asRoot?: true } }>(
        "SELECT switch_id, event FROM filedeck.auth_changes WHERE id > $1 AND event->>'key' = $2 ORDER BY id", [beforeLogout.rows[0]!.id, liveKey])).rows;
      assert.deepEqual(logoutEvents.map((e) => [e.event.asRoot === true, e.switch_id]), [[true, afterClear.toString()], [false, null]]);
      assert.equal(await sa.switches.valid(liveKey, afterClear), false);

      // restart: a new pool and a new store continue above every earlier ID
      const restarted = await openRuntime();
      try {
        const sr = createPostgresAuthStore(restarted, sysOptions);
        const third = await login(sr);
        const afterRestart = (await sr.switches.allocate(third, until1))!;
        assert.ok(afterRestart > afterClear);
        // an epoch rise, an administrator who leaves, and the deadline each end the switch
        await migrator.query("UPDATE filedeck.sys_users SET epoch = epoch + 1 WHERE name = 'ha3-root'");
        assert.equal(await sa.switches.valid(third, afterRestart), false);
        await migrator.query("UPDATE filedeck.sys_users SET epoch = epoch - 1 WHERE name = 'ha3-root'");
        assert.equal(await sa.switches.valid(third, afterRestart), true);
        assert.equal(await createPostgresAuthStore(dbB, { ...sysOptions, admins: [] }).switches.valid(third, afterRestart), false);
        await migrator.query("UPDATE filedeck.sessions SET as_root_until = $2 WHERE id = $1", [third, Date.now() - 1]);
        assert.equal(await sb.switches.valid(third, afterRestart), false);
        assert.equal(await sb.switches.active(third), undefined);
        // expiry publishes the ended ID, once
        const before = (await migrator.query("SELECT count(*) AS n FROM filedeck.auth_changes WHERE switch_id = $1", [afterRestart.toString()])).rows[0]!.n;
        assert.ok(await sa.switches.expire() >= 1);
        assert.equal(await sa.switches.expire(), 0);
        assert.equal(Number((await migrator.query("SELECT count(*) AS n FROM filedeck.auth_changes WHERE switch_id = $1", [afterRestart.toString()])).rows[0]!.n), Number(before) + 1);
        // account revocation ends a live switch and names its ID
        const fourth = await login(sr);
        const live4 = (await sr.switches.allocate(fourth, until1))!;
        const mark = (await migrator.query("SELECT coalesce(max(id), 0) AS id FROM filedeck.auth_changes")).rows[0]!.id;
        await sa.sessions.endAll("sys", "ha3-root");
        const events = (await migrator.query<{ switch_id: string | null; event: Record<string, unknown> }>("SELECT switch_id, event FROM filedeck.auth_changes WHERE id > $1 ORDER BY id", [mark])).rows;
        assert.ok(events.some((e) => e.switch_id === live4.toString() && e.event.asRoot === true), "the revocation event carries the ended switch ID");
        assert.ok(events.some((e) => e.event.kind === "sys" && e.event.name === "ha3-root" && typeof e.event.throughEpoch === "number"));
        assert.equal(await sa.switches.valid(fourth, live4), false);
      } finally {
        await restarted.close();
      }
      await clean();
    });

    await t.test("requirement 3: a root switch needs a live administrator session", async () => {
      const sysOptions = { ...baseOptions, admins: ["ha3-root"] };
      const sa = createPostgresAuthStore(dbA, sysOptions);
      const plain = sessionKey((await sa.sessions.issue({ kind: "sys", name: "ha3-plain", epoch: 0, method: "password" }))!);
      assert.equal(await sa.switches.allocate(plain, Date.now() + 10_000), undefined, "a system user who is not an administrator gets no switch");
      assert.equal(await sa.switches.allocate("ha3-no-such-session", Date.now() + 10_000), undefined);
      await clean();
    });

    await t.test("requirement 8: authentication fails closed when the synchronous commit guarantee cannot be proved", async () => {
      const unsafe: PostgresDatabase = {
        ...dbA,
        transaction: (run, signal) => dbA.transaction(async (tx) => {
          await tx.query("SET LOCAL synchronous_commit = off");
          return run(tx);
        }, signal),
      };
      const closed = createPostgresAuthStore(unsafe, baseOptions);
      const refuse = /cannot verify synchronous authentication commits/;
      const rejects = (call: () => unknown) => assert.rejects(async () => call(), refuse);
      await rejects(() => closed.sessions.issue({ kind: "sys", name: "ha3-closed", epoch: 0, method: "password" }));
      await rejects(() => closed.sessions.peek("ha3-closed"));
      await rejects(() => closed.sessions.lookup("ha3-closed", { touch: true }));
      await rejects(() => closed.sessions.endKey("ha3-closed"));
      await rejects(() => closed.accounts.mutate("ha3-closed", { type: "revoke", kind: "sys", name: "ha3-closed" }));
      await rejects(() => closed.accounts.bootstrap("ha3-closed", hash("x")));
      await rejects(() => closed.challenges.issue("ha3-closed", "ha3-closed"));
      await rejects(() => closed.challenges.consume("ha3-closed", randomBytes(32)));
      await rejects(() => closed.limits.reserve("ha3-closed", "203.0.113.1", "name"));
      await rejects(() => closed.limits.take("challenge", "ha3-closed"));
      await rejects(() => closed.tokens.insertWithinOwnerLimit({ id: "x", digest: randomBytes(32), owner: { kind: "sys", name: "ha3-closed", epoch: 0 }, label: "", node: null, expiresAt: Date.now() + 1e6 }, 20));
      await rejects(() => closed.changes.read("ha3-closed", 10));
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.sessions WHERE name = 'ha3-closed'")).rowCount, 0);
      // Every auth write waits for a quorum of synchronous standbys.
      const monitor = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_TEST_ADMIN_URL"));
      try {
        const { rows: standbys } = await monitor.query("SELECT count(*) AS n FROM pg_stat_replication WHERE state = 'streaming' AND sync_state = 'quorum'");
        assert.equal(Number(standbys[0]!.n), 2);
        const { rows: [names] } = await monitor.query("SHOW synchronous_standby_names");
        assert.match(names!.synchronous_standby_names, /^ANY 1 /);
      } finally {
        await monitor.close();
      }
      await clean();
    });

    await t.test("L6: a held change lock makes an auth write fail closed after the lock timeout and does not issue a session", async () => {
      const caller = await admin();
      await create(a, caller, "ha3-lock");
      let issue!: Promise<unknown>;
      let waited = 0;
      await migrator.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [AUTH_CHANGE_LOCK]);
        const started = Date.now();
        issue = assert.rejects(async () => b.sessions.issue({ kind: "virt", name: "ha3-lock", epoch: 0, method: "password", passwordHash: hash("one") }, "203.0.113.90"))
          .then(() => { waited = Date.now() - started; });
        await delay(AUTH_LOCK_TIMEOUT_MS + 1500);
      });
      await issue;
      assert.ok(waited >= AUTH_LOCK_TIMEOUT_MS - 200 && waited < AUTH_LOCK_TIMEOUT_MS + 1400, `waited ${waited} ms`);
      assert.equal(Number((await migrator.query("SELECT count(*) AS n FROM filedeck.sessions WHERE name = 'ha3-lock'")).rows[0]!.n), 0);
      // The lock is free again, so the write works.
      assert.ok(await b.sessions.issue({ kind: "virt", name: "ha3-lock", epoch: 0, method: "password", passwordHash: hash("one") }, "203.0.113.90"));
      await clean();
    });

    await t.test("requirement 9: a challenge is consumed once across hubs, before the signature is checked", async () => {
      const challenge = await a.challenges.issue("ha3-chal", "ha3-addr");
      assert.equal(challenge.length, 32);
      assert.equal(await b.challenges.consume("ha3-other", challenge), false, "another name cannot use it");
      assert.equal(await b.challenges.consume("ha3-chal", challenge.subarray(0, 31)), false);
      assert.equal(await b.challenges.consume("ha3-chal", challenge), true);
      // A failed proof after this point still leaves it used: replay on either hub fails.
      assert.equal(await a.challenges.consume("ha3-chal", challenge), false);
      assert.equal(await b.challenges.consume("ha3-chal", challenge), false);

      // many hubs race for one challenge: exactly one wins
      for (let round = 0; round < 5; round++) {
        const fresh = await a.challenges.issue("ha3-chal", "ha3-addr");
        const wins = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).challenges.consume("ha3-chal", fresh)));
        assert.equal(wins.filter(Boolean).length, 1);
      }

      // expiry is the database clock
      const old = await a.challenges.issue("ha3-chal", "ha3-addr");
      await migrator.query("UPDATE filedeck.auth_challenges SET expires_at = expires_at - 61000 WHERE id = $1", [old]);
      assert.equal(await b.challenges.consume("ha3-chal", old), false);
      const lifetime = await a.challenges.issue("ha3-chal", "ha3-addr");
      const { rows: [row] } = await migrator.query("SELECT expires_at - floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS left FROM filedeck.auth_challenges WHERE id = $1", [lifetime]);
      assert.ok(Number(row!.left) > 55_000 && Number(row!.left) <= 60_000, "the lifetime is 60 s");

      // five outstanding for one address and name: the oldest goes first
      const issued: Buffer[] = [];
      for (let i = 0; i < 7; i++) {
        issued.push(await (i % 2 ? a : b).challenges.issue("ha3-bound", "ha3-bound-addr"));
        await delay(3);
      }
      const results = await Promise.all(issued.map((c) => a.challenges.consume("ha3-bound", c)));
      assert.deepEqual(results, [false, false, true, true, true, true, true]);
      // a different address keeps its own five
      const other = await Promise.all(Array.from({ length: 5 }, () => a.challenges.issue("ha3-bound", "ha3-bound-other")));
      assert.deepEqual(await Promise.all(other.map((c) => b.challenges.consume("ha3-bound", c))), [true, true, true, true, true]);
      await clean();
    });

    await t.test("requirement 9: at most 10,000 challenges are outstanding", async () => {
      await migrator.query(`
        INSERT INTO filedeck.auth_challenges (id, name, address, expires_at)
        SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), 'ha3-cap-' || g, 'ha3-cap-addr', floor(extract(epoch FROM now()) * 1000)::bigint + 30000 + g
        FROM generate_series(1, 10000) g
      `);
      const total = async () => Number((await migrator.query("SELECT count(*) AS n FROM filedeck.auth_challenges")).rows[0]!.n);
      assert.ok(await total() >= 10_000);
      const newest = await a.challenges.issue("ha3-cap-new", "ha3-cap-addr");
      assert.ok(await total() <= 10_000, "the global cap holds");
      assert.equal(await b.challenges.consume("ha3-cap-new", newest), true, "the newest challenge stays");
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.auth_challenges WHERE name = 'ha3-cap-1'")).rowCount, 0, "the oldest goes first");
      await clean();
    });

    await t.test("requirement 9: challenge requests are limited per address across hubs", async () => {
      const results = await Promise.all(Array.from({ length: 26 }, (_, i) => (i % 2 ? a : b).limits.take("challenge", "203.0.113.20")));
      assert.equal(results.filter((r) => r.ok).length, 20);
      const blocked = results.find((r) => !r.ok);
      assert.ok(blocked && !blocked.ok && blocked.retryAfterMs > 0 && blocked.retryAfterMs <= 60_000);
      assert.deepEqual(await a.limits.take("challenge", "203.0.113.21"), { ok: true });
      await assert.rejects(a.limits.take("unknown" as "challenge", "x"), /Unknown rate rule/);
      // the window ends
      await migrator.query("UPDATE filedeck.rate_limits SET window_start = window_start - 61000 WHERE rule = 'challenge'");
      assert.deepEqual(await b.limits.take("challenge", "203.0.113.20"), { ok: true });
      await clean();
    });

    await t.test("requirement 9: sign-in limits are shared, keep their bounds and families, and survive a restart", async () => {
      // the same script on the in-memory limiter and on the shared one gives the same answers
      const memory = new LoginLimiter();
      const outcome = (r: { ok: boolean; retryAfterMs?: number }) => r.ok ? "ok" : "blocked";
      for (let i = 0; i < 9; i++) {
        const stores = i % 2 ? a : b;
        const shared = await stores.limits.reserve("ha3-guess", "203.0.113.30", "name");
        const local = memory.check("ha3-guess", "203.0.113.30");
        if (local.ok) memory.reserve("ha3-guess", "203.0.113.30");
        assert.equal(outcome(shared), outcome(local), `attempt ${i}`);
        if (!shared.ok && !local.ok) assert.ok(Math.abs(shared.retryAfterMs - local.retryAfterMs) < 2000);
      }
      const row = (await migrator.query("SELECT streak, blocked_until, cardinality(times) AS n FROM filedeck.rate_limits WHERE rule = 'name' AND subject = 'ha3-guess'")).rows[0]!;
      assert.equal(row.streak, 5);
      assert.equal(row.n, 5, "a blocked attempt is not counted");
      // other names from the blocked address are refused too, a name of the tailnet family is a separate key
      assert.equal((await b.limits.reserve("ha3-fresh", "203.0.113.30", "name")).ok, false);
      assert.equal((await a.limits.reserve("ha3-guess", "203.0.113.31", "name")).ok, false);
      assert.equal((await a.limits.reserve("ha3-guess", "203.0.113.32", "tailnet")).ok, true);

      // the block is durable: a new pool and store see it, as a rollout would
      const restarted = await openRuntime();
      try {
        const fresh = createPostgresAuthStore(restarted, baseOptions);
        assert.equal((await fresh.limits.reserve("ha3-guess", "203.0.113.33", "name")).ok, false);
        assert.equal((await fresh.limits.reserve("ha3-fresh2", "203.0.113.30", "name")).ok, false);
      } finally {
        await restarted.close();
      }

      // IPv6 counts by its /64; long names are cut at 256 characters
      for (let i = 0; i < 5; i++) assert.ok((await a.limits.reserve(`ha3-v6-${i}`, `2001:db8:1:2:${i}::1`, "name")).ok);
      assert.equal((await b.limits.reserve("ha3-v6-x", "2001:db8:1:2:ffff::9", "name")).ok, false);
      assert.equal((await b.limits.reserve("ha3-v6-x", "2001:db8:1:3::9", "name")).ok, true);
      const longName = "ha3-" + "n".repeat(300);
      for (let i = 0; i < 5; i++) assert.ok((await a.limits.reserve(longName + i, `203.0.113.${40 + i}`, "name")).ok);
      assert.equal((await b.limits.reserve(longName + "z", "203.0.113.50", "name")).ok, false);
      await clean();
    });

    await t.test("requirement 9: a good sign-in clears its name and gives back only its own address attempt", async () => {
      const failures = [];
      for (let i = 0; i < 3; i++) failures.push(await a.limits.reserve(`ha3-n${i}`, "203.0.113.60", "name"));
      assert.ok(failures.every((f) => f.ok));
      const good = await b.limits.reserve("ha3-good", "203.0.113.60", "name");
      assert.ok(good.ok);
      const times = async () => Number((await migrator.query("SELECT cardinality(times) AS n FROM filedeck.rate_limits WHERE rule = 'address' AND subject = '203.0.113.60'")).rows[0]!.n);
      assert.equal(await times(), 4);
      await b.limits.succeed((good as { id: string }).id);
      assert.equal(await times(), 3);
      // a repeat refunds nothing more
      await a.limits.succeed((good as { id: string }).id);
      assert.equal(await times(), 3);
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'name' AND subject = 'ha3-good'")).rowCount, 0, "the name is cleared");
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'name' AND subject = 'ha3-n0'")).rowCount, 1, "other names keep their count");
      await a.limits.succeed("no-such-reservation");

      // an attempt that raised the streak gives the streak back, and a later streak is left alone
      const more = [];
      for (let i = 3; i < 5; i++) more.push(await a.limits.reserve(`ha3-n${i}`, "203.0.113.60", "name"));
      const raising = more.at(-1)!;
      assert.ok(raising.ok);
      assert.equal((await migrator.query("SELECT streak FROM filedeck.rate_limits WHERE rule = 'address' AND subject = '203.0.113.60'")).rows[0]!.streak, 5);
      await a.limits.succeed((raising as { id: string }).id);
      assert.equal((await migrator.query("SELECT streak FROM filedeck.rate_limits WHERE rule = 'address' AND subject = '203.0.113.60'")).rows[0]!.streak, 0);
      assert.equal((await a.limits.reserve("ha3-after", "203.0.113.60", "name")).ok, true);

      // concurrent attempts and refunds from both hubs leave the count of the failures only
      const burst = await Promise.all(Array.from({ length: 4 }, (_, i) => (i % 2 ? a : b).limits.reserve(`ha3-burst${i}`, "203.0.113.61", "name")));
      assert.ok(burst.every((r) => r.ok));
      await Promise.all(burst.slice(0, 2).map((r, i) => (i ? a : b).limits.succeed((r as { id: string }).id)));
      assert.equal(Number((await migrator.query("SELECT cardinality(times) AS n FROM filedeck.rate_limits WHERE rule = 'address' AND subject = '203.0.113.61'")).rows[0]!.n), 2);
      await clean();
    });

    await t.test("requirement 9: the sign-in key count stays under its cap", async () => {
      await migrator.query(`
        INSERT INTO filedeck.rate_limits (rule, subject, window_start, count, times)
        SELECT 'name', 'ha3-cap-' || g, floor(extract(epoch FROM now()) * 1000)::bigint - 1000 - g, 1, ARRAY[floor(extract(epoch FROM now()) * 1000)::bigint - 1000 - g]
        FROM generate_series(1, 10002) g
      `);
      assert.ok((await a.limits.reserve("ha3-cap-trigger", "203.0.113.70", "name")).ok);
      const { rows } = await migrator.query("SELECT count(*) AS n FROM filedeck.rate_limits WHERE rule = ANY(ARRAY['name', 'tailnet', 'address', 'token'])");
      assert.ok(Number(rows[0]!.n) <= 10_000);
      const kept = await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'name' AND subject = 'ha3-cap-trigger'");
      assert.equal(kept.rowCount, 1, "the newest key stays");
      await clean();
    });

    await t.test("L2: reserve on one hub races succeed on the other for one name, and no call throws", async () => {
      // Hub B finds the row of the name while hub A deletes it. A step that inserted and then selected would find no row.
      for (let round = 0; round < 25; round++) {
        const name = `ha3-race-${round % 3}`;
        const results = await Promise.allSettled(Array.from({ length: 8 }, async (_, i) => {
          const hub = i % 2 ? a : b;
          const reservation = await hub.limits.reserve(name, `203.0.113.${100 + i}`, "name");
          if (reservation.ok) await (i % 2 ? b : a).limits.succeed(reservation.id);
        }));
        assert.deepEqual(results.filter((r) => r.status === "rejected"), []);
      }
      await clean();
    });

    await t.test("L7: two hubs reserve with more than 10,000 keys and the pruning never deadlocks", async () => {
      await migrator.query(`
        INSERT INTO filedeck.rate_limits (rule, subject, window_start, count)
        SELECT 'name', 'ha3-bulk-' || g, 1, 0 FROM generate_series(1, 10200) g ON CONFLICT DO NOTHING
      `);
      for (let round = 0; round < 5; round++) {
        const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) =>
          (i % 2 ? a : b).limits.reserve(`ha3-prune-${round}-${i}`, `203.0.113.${120 + i}`, "name")));
        assert.deepEqual(results.filter((r) => r.status === "rejected"), []);
      }
      const { rows } = await migrator.query("SELECT count(*) AS n FROM filedeck.rate_limits WHERE rule = ANY($1::text[])", [["name", "tailnet", "address", "token"]]);
      assert.ok(Number(rows[0]!.n) <= 10_000, "the pruning kept the key count under the cap");
      await clean();
    });

    await t.test("L8: challenge pruning has its own lock, so a held sign-in prune lock does not stop it", async () => {
      const old = Date.now() - 120_000;
      await migrator.query("INSERT INTO filedeck.rate_limits (rule, subject, window_start, count) VALUES ('challenge', '203.0.113.141', $1, 3)", [old]);
      await migrator.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [LIMIT_PRUNE_LOCK]);
        assert.deepEqual(await a.limits.take("challenge", "203.0.113.140"), { ok: true });
      });
      const { rows } = await migrator.query("SELECT subject FROM filedeck.rate_limits WHERE rule = 'challenge' ORDER BY subject");
      assert.deepEqual(rows.map((r) => r.subject), ["203.0.113.140"], "the ended window was pruned while the sign-in prune lock was held");
      await clean();
    });

    await t.test("M1: the oldest-key prune of `take` locks only the rows that it deletes", async () => {
      // 10,100 live keys, all newer than the taker's own row would be if it were old. The cap is 10,000, so the prune deletes the oldest keys.
      await migrator.query(`
        INSERT INTO filedeck.rate_limits (rule, subject, window_start, count)
        SELECT 'challenge', 'ha3-live-' || g, floor(extract(epoch FROM now()) * 1000)::bigint - 1000 - g, 1 FROM generate_series(1, 10100) g
      `);
      assert.deepEqual(await a.limits.take("challenge", "203.0.113.150"), { ok: true });
      const gone = await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE subject = 'ha3-live-10100'");
      assert.equal(gone.rowCount, 0, "the oldest key was pruned");
      const kept = await migrator.query("SELECT subject, xmax::text AS xmax FROM filedeck.rate_limits WHERE subject = ANY($1::text[])", [["ha3-live-1", "ha3-live-5000", "ha3-live-9990"]]);
      assert.equal(kept.rowCount, 3);
      // A row lock writes the locker's transaction ID to xmax. A kept key must show none: the prune never locked it.
      assert.deepEqual(kept.rows.map((r) => r.xmax), ["0", "0", "0"], "no kept key was locked by the prune");
      const total = await migrator.query("SELECT count(*) AS n FROM filedeck.rate_limits WHERE rule = 'challenge'");
      assert.equal(Number(total.rows[0]!.n), 9_999, "exactly 9,999 keys stay: the taker's own key and 9,998 of the others");
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'challenge' AND subject = '203.0.113.150'")).rowCount, 1, "the taker's own key stays");
      await clean();
    });

    await t.test("L4: a reserve that waited for a row lock never moves the window start back", async () => {
      const future = Date.now() + 600_000;
      let pending: Promise<unknown> | undefined;
      await migrator.transaction(async (tx) => {
        await tx.query("INSERT INTO filedeck.rate_limits (rule, subject, window_start, count) VALUES ('name', 'ha3-l4', $1, 0)", [future]);
        pending = a.limits.reserve("ha3-l4", "203.0.113.151", "name");
        await delay(300);
      });
      await pending;
      const { rows } = await migrator.query("SELECT window_start FROM filedeck.rate_limits WHERE rule = 'name' AND subject = 'ha3-l4'");
      assert.equal(Number(rows[0]!.window_start), future, "the later time of the previous holder stays");
      await clean();
    });

    await t.test("L4: a token failure that waited for a row lock reads the clock again, so the retry time is not longer than the block", async () => {
      const subject = "203.0.113.82";
      const streak = 5;
      let pending: ReturnType<typeof a.limits.failToken> | undefined;
      await migrator.transaction(async (tx) => {
        await tx.query("INSERT INTO filedeck.rate_limits (rule, subject, window_start, count, times, streak, blocked_until, generation) VALUES ('token', $1, 1, 0, '{}', $2, 1, 1)", [subject, streak]);
        pending = a.limits.failToken(subject);
        await delay(300);
        // The previous holder writes the block at the end of its hold. A time that was read before the wait is about 300 ms too early.
        await tx.query("UPDATE filedeck.rate_limits SET window_start = 1, times = ARRAY[floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint], blocked_until = floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + $2 WHERE rule = 'token' AND subject = $1", [subject, blockMs(streak)]);
      });
      const result = await pending!;
      assert.equal(result.ok, false);
      if (!result.ok) assert.ok(result.retryAfterMs <= blockMs(streak), `the retry time ${result.retryAfterMs} ms is at most the block of ${blockMs(streak)} ms`);
      await clean();
    });

    await t.test("L2: the session backlog drain logs one sanitised line on failure and stops after its time limit", async () => {
      const lines: string[] = [];
      let calls = 0;
      const failing = new Proxy(dbA, {
        get(target, key) {
          if (key !== "transaction") return Reflect.get(target, key, target);
          return (...args: Parameters<typeof dbA.transaction>) => {
            calls++;
            if (calls < 2) return target.transaction(...args);
            return Promise.reject(Object.assign(new Error("password=SECRETCANARY host=db.internal"), { code: "40001" }));
          };
        },
      });
      const store = createPostgresAuthStore(failing, { ...baseOptions, pruneBatch: 5, log: (line) => lines.push(line) });
      await migrator.query(`
        INSERT INTO filedeck.sessions (id, kind, name, created, last_used, epoch)
        SELECT 'ha3-old-' || g, 'sys', 'ha3-old', 1, 1, 0 FROM generate_series(1, 23) g
      `);
      await migrator.query("INSERT INTO filedeck.sys_users(name) VALUES ('ha3-new') ON CONFLICT DO NOTHING");
      assert.ok(await store.sessions.issue({ kind: "sys", name: "ha3-new", epoch: 0, method: "password" } as SignInProof), "the sign-in still succeeds");
      assert.deepEqual(lines, ["FileDeck Postgres session drain failed (40001)"]);
      await clean();

      // A clock that jumps 200 ms for each read ends the drain after one batch.
      let tick = 0;
      const slow = createPostgresAuthStore(dbA, { ...baseOptions, pruneBatch: 5, clock: () => (tick += 200) });
      await migrator.query(`
        INSERT INTO filedeck.sessions (id, kind, name, created, last_used, epoch)
        SELECT 'ha3-old-' || g, 'sys', 'ha3-old', 1, 1, 0 FROM generate_series(1, 23) g
      `);
      assert.ok(await slow.sessions.issue({ kind: "sys", name: "ha3-new", epoch: 0, method: "password" } as SignInProof));
      const left = Number((await migrator.query("SELECT count(*) AS n FROM filedeck.sessions WHERE name = 'ha3-old'")).rows[0]!.n);
      assert.equal(left, 13, "the sign-in pruned one batch and the drain one more, then the time limit stopped it");
      await clean();

      // A clock that jumps 300 ms for each read is past the limit before the first batch, so the drain starts none.
      tick = 0;
      const late = createPostgresAuthStore(dbA, { ...baseOptions, pruneBatch: 5, clock: () => (tick += 300) });
      await migrator.query(`
        INSERT INTO filedeck.sessions (id, kind, name, created, last_used, epoch)
        SELECT 'ha3-old-' || g, 'sys', 'ha3-old', 1, 1, 0 FROM generate_series(1, 23) g
      `);
      assert.ok(await late.sessions.issue({ kind: "sys", name: "ha3-new", epoch: 0, method: "password" } as SignInProof));
      const leftLate = Number((await migrator.query("SELECT count(*) AS n FROM filedeck.sessions WHERE name = 'ha3-old'")).rows[0]!.n);
      assert.equal(leftLate, 18, "the sign-in pruned one batch and the drain started none");
      await clean();
    });

    await t.test("L9: the sign-in prune skips rows that a reserve holds and does not wait for them", async () => {
      await migrator.query(`
        INSERT INTO filedeck.rate_limits (rule, subject, window_start, count)
        SELECT 'name', 'ha3-held-' || g, 1, 0 FROM generate_series(1, 10200) g ON CONFLICT DO NOTHING
      `);
      await migrator.transaction(async (tx) => {
        await tx.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'name' AND subject = 'ha3-held-5' FOR UPDATE");
        const outcome = await Promise.race([
          a.limits.reserve("ha3-held-trigger", "203.0.113.142", "name"),
          delay(20_000, undefined, { ref: false }).then(() => "waited" as const),
        ]);
        assert.notEqual(outcome, "waited", "the prune did not wait for the held row");
      });
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'name' AND subject = 'ha3-held-5'")).rowCount, 1, "the held row stays");
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'name' AND subject = 'ha3-held-6'")).rowCount, 0, "other ended keys go");
      await clean();
    });

    await t.test("L11: a succeed that holds a reservation row and a reserve that deletes expired reservations do not deadlock", async () => {
      // Old order: succeed took the reservation row and then the limit rows, and reserve took the limit rows and then the reservation row.
      // Both reserves use the name "ha3-dl". The first uses address .160 and the second .161. Rows lock in sorted order, so succeed takes
      // address .160 first and the name row last, and the second reserve takes address .161 and the name row.
      const first = await a.limits.reserve("ha3-dl", "203.0.113.160", "name");
      assert.ok(first.ok);
      await migrator.query("UPDATE filedeck.rate_reservations SET expires_at = 1 WHERE name_subject = 'ha3-dl'");
      const waiting = async (xid: string) =>
        Number((await migrator.query("SELECT count(*) AS n FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted AND transactionid = $1::text::xid", [xid])).rows[0]!.n) > 0;
      let succeeded: Promise<void> | undefined;
      let reserved: Promise<unknown> | undefined;
      let reservedDone = false;
      await migrator.transaction(async (tx) => {
        // Hold the first address row, so succeed deletes its reservation row and then waits for this row.
        await tx.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'address' AND subject = $1 FOR UPDATE", [addressKey("203.0.113.160")]);
        const holder = String((await tx.query<{ x: string }>("SELECT pg_current_xact_id()::xid::text AS x")).rows[0]!.x);
        succeeded = b.limits.succeed(first.id);
        await until(() => waiting(holder), 20_000, "succeed waits for the held address row");
        const owner = String((await migrator.query("SELECT xmax::text AS x FROM filedeck.rate_reservations WHERE id = $1", [first.id])).rows[0]!.x);
        assert.notEqual(owner, "0", "succeed holds the reservation row");
        reserved = a.limits.reserve("ha3-dl", "203.0.113.161", "name").finally(() => { reservedDone = true; });
        // Old code: the reserve waits for the reservation row of succeed. New code: it skips that row and ends.
        await until(async () => reservedDone || await waiting(owner), 20_000, "the second reserve ends or waits for the reservation row");
      });
      const results = await Promise.allSettled([succeeded!, reserved!]);
      assert.deepEqual(results.filter((r) => r.status === "rejected"), [], "neither call failed with a deadlock (40P01)");
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_reservations WHERE id = $1", [first.id])).rowCount, 0, "succeed removed its reservation");
      await clean();
    });

    await t.test("L12: the oldest-key prune of the sign-in keys locks its victims again and checks that they did not change", async () => {
      const now = Date.now();
      await migrator.query(`
        INSERT INTO filedeck.rate_limits (rule, subject, window_start, count, times)
        SELECT 'name', 'ha3-open-' || g, $1, 1, ARRAY[$1::bigint] FROM generate_series(1, 10100) g
      `, [now]);
      await migrator.query(`
        INSERT INTO filedeck.rate_limits (rule, subject, window_start, count, times, streak, blocked_until, generation)
        VALUES ('name', 'ha3-blocked', $1, 1, ARRAY[$1::bigint], 5, $2, $1)
      `, [now, now + 600_000]);
      const seen: Array<{ sql: string; params: unknown[] }> = [];
      const spy = new Proxy(dbA, {
        get(target, key) {
          if (key !== "transaction") return Reflect.get(target, key, target);
          return (fn: (tx: { query: (...args: never[]) => unknown }) => unknown, ...rest: unknown[]) =>
            (target.transaction as (...args: unknown[]) => unknown)((tx: { query: (sql: string, params?: unknown[], ...more: unknown[]) => unknown }) =>
              fn({ ...tx, query: (sql: string, params: unknown[] = [], ...more: unknown[]) => { seen.push({ sql, params }); return tx.query(sql, params, ...more); } } as never), ...rest);
        },
      });
      const store = createPostgresAuthStore(spy, baseOptions);
      assert.ok((await store.limits.reserve("ha3-open-trigger", "203.0.113.162", "name")).ok);
      const prune = seen.filter((q) => /ORDER BY \(streak > 0/.test(q.sql));
      assert.equal(prune.length, 1, "the ordered prune ran once");
      assert.match(prune[0]!.sql, /WITH victims AS MATERIALIZED/);
      assert.match(prune[0]!.sql, /FOR UPDATE OF r SKIP LOCKED/);
      assert.match(prune[0]!.sql, /r\.generation = v\.generation/);
      assert.match(prune[0]!.sql, /r\.window_start = v\.window_start/);
      const { rows } = await migrator.query("SELECT count(*) AS n FROM filedeck.rate_limits WHERE rule = ANY($1::text[])", [["name", "tailnet", "address", "token"]]);
      assert.ok(Number(rows[0]!.n) <= 9_000, "the prune went down to 90% of the cap");
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'name' AND subject = 'ha3-blocked'")).rowCount, 1, "an active block is pruned last");
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'name' AND subject = 'ha3-open-trigger'")).rowCount, 1, "the row written by this reserve is kept");
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'address' AND subject = '203.0.113.162'")).rowCount, 1, "the address row written by this reserve is kept");

      // Execute the captured picked + DELETE clause against Postgres after a victim is mutated into an active block:
      // pre-494 SQL (joining only on rule/subject) deletes the newly blocked row; the fixed recheck join keeps it.
      const pickedAndDelete = prune[0]!.sql.match(/picked AS MATERIALIZED[\s\S]+$/);
      assert.ok(pickedAndDelete, "the prune SQL has a separate picked recheck CTE");
      const victimAt = Date.now();
      await migrator.query(`
        INSERT INTO filedeck.rate_limits (rule, subject, window_start, count, times, streak, blocked_until, generation)
        VALUES
          ('name', 'ha3-l12-changed-gen', $1, 1, ARRAY[$1::bigint], 5, $2, $1 + 1),
          ('name', 'ha3-l12-changed-window', $1 + 5000, 1, ARRAY[$1::bigint], 0, NULL, $1),
          ('name', 'ha3-l12-changed-streak', $1, 1, ARRAY[$1::bigint], 5, $2, $1),
          ('name', 'ha3-l12-changed-blocked', $1, 1, ARRAY[$1::bigint], 0, $2, $1),
          ('name', 'ha3-l12-changed-failures', $1, 2, ARRAY[$1::bigint, $1::bigint], 0, NULL, $1),
          ('name', 'ha3-l12-unchanged', $1, 1, ARRAY[$1::bigint], 0, NULL, $1)
      `, [victimAt, victimAt + 600_000]);
      await migrator.query(`
        WITH victims(rule, subject, window_start, generation, streak, blocked_until, failures) AS (
          VALUES
            ('name', 'ha3-l12-changed-gen', $1::bigint, $1::bigint, 0, NULL::bigint, 1),
            ('name', 'ha3-l12-changed-window', $1::bigint, $1::bigint, 0, NULL::bigint, 1),
            ('name', 'ha3-l12-changed-streak', $1::bigint, $1::bigint, 0, NULL::bigint, 1),
            ('name', 'ha3-l12-changed-blocked', $1::bigint, $1::bigint, 0, NULL::bigint, 1),
            ('name', 'ha3-l12-changed-failures', $1::bigint, $1::bigint, 0, NULL::bigint, 1),
            ('name', 'ha3-l12-unchanged', $1::bigint, $1::bigint, 0, NULL::bigint, 1)
        ),
        ${pickedAndDelete[0]}
      `, [victimAt]);
      const surviving = (await migrator.query<{ subject: string }>(
        "SELECT subject FROM filedeck.rate_limits WHERE subject LIKE 'ha3-l12-%' ORDER BY subject",
      )).rows.map((r) => r.subject);
      assert.deepEqual(surviving, [
        "ha3-l12-changed-blocked",
        "ha3-l12-changed-failures",
        "ha3-l12-changed-gen",
        "ha3-l12-changed-streak",
        "ha3-l12-changed-window",
      ], "every mutated victim survived the recheck and only the unchanged victim was deleted");
      await clean();
    });

    await t.test("L13: reserve prune never deletes the rate-limit rows written by the same transaction", async () => {
      const now = Date.now();
      await migrator.query(`
        INSERT INTO filedeck.rate_limits (rule, subject, window_start, count, times)
        SELECT 'name', 'ha3-keep-' || g, $1, 2, ARRAY[$1::bigint, $1::bigint] FROM generate_series(1, 10050) g
      `, [now]);
      const res = await a.limits.reserve("ha3-keep-self", "203.0.113.163", "name");
      assert.ok(res.ok);
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'name' AND subject = 'ha3-keep-self'")).rowCount, 1, "the reserve's own name row stays despite having fewer failures");
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_limits WHERE rule = 'address' AND subject = '203.0.113.163'")).rowCount, 1, "the reserve's own address row stays despite having fewer failures");
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.rate_reservations WHERE id = $1", [res.id])).rowCount, 1, "the reserve's own reservation stays");
      await clean();
    });

    await t.test("L10: a backlog of expired sessions goes in short transactions", async () => {
      const small = createPostgresAuthStore(dbA, { ...baseOptions, pruneBatch: 5 });
      await migrator.query(`
        INSERT INTO filedeck.sessions (id, kind, name, created, last_used, epoch)
        SELECT 'ha3-old-' || g, 'sys', 'ha3-old', 1, 1, 0 FROM generate_series(1, 23) g
      `);
      await migrator.query("INSERT INTO filedeck.sys_users(name) VALUES ('ha3-new') ON CONFLICT DO NOTHING");
      const before = Number((await migrator.query("SELECT coalesce(max(id), 0) AS m FROM filedeck.auth_changes")).rows[0]!.m);
      assert.ok(await small.sessions.issue({ kind: "sys", name: "ha3-new", epoch: 0, method: "password" } as SignInProof));
      assert.equal((await migrator.query("SELECT 1 FROM filedeck.sessions WHERE name = 'ha3-old'")).rowCount, 0, "the whole backlog is gone");
      const { rows } = await migrator.query("SELECT xmin::text AS tx, count(*) AS n FROM filedeck.auth_changes WHERE id > $1 GROUP BY xmin", [before]);
      assert.equal(rows.reduce((sum, r) => sum + Number(r.n), 0), 23, "one change for each deleted session");
      assert.ok(rows.every((r) => Number(r.n) <= 5), "no transaction holds the change lock for more than one batch");
      await clean();
    });

    await t.test("API token failures are limited per address on both hubs", async () => {
      for (let i = 0; i < 5; i++) assert.deepEqual(await (i % 2 ? a : b).limits.failToken("203.0.113.80"), { ok: true });
      const blocked = await a.limits.failToken("203.0.113.80");
      assert.equal(blocked.ok, false);
      assert.equal((await b.limits.checkToken("203.0.113.80")).ok, false);
      assert.equal((await b.limits.checkToken("203.0.113.81")).ok, true);
      await clean();
    });

    await t.test("owner token limits: two hubs insert at once and the limit holds (item 3)", async () => {
      const caller = await admin();
      await create(a, caller, "ha3-owner");
      const token = (epoch: number, expiresAt = Date.now() + 3_600_000): Parameters<HubAuthStore["tokens"]["insertWithinOwnerLimit"]>[0] => ({
        id: randomBytes(16).toString("base64url"), digest: randomBytes(32), owner: { kind: "virt", name: "ha3-owner", epoch }, label: "ha3", node: null, expiresAt,
      });
      const results = await Promise.all(Array.from({ length: 34 }, (_, i) => (i % 2 ? a : b).tokens.insertWithinOwnerLimit(token(0), 20)));
      assert.equal(results.filter((r) => r === "inserted").length, 20);
      assert.equal(results.filter((r) => r === "limit").length, 14);
      assert.equal(Number((await migrator.query("SELECT count(*) AS n FROM filedeck.sharing_tokens WHERE name = 'ha3-owner'")).rows[0]!.n), 20);
      // an expired token does not count, and an expired request is refused
      await migrator.query("UPDATE filedeck.sharing_tokens SET expires_at = 1 WHERE name = 'ha3-owner' AND id IN (SELECT id FROM filedeck.sharing_tokens WHERE name = 'ha3-owner' LIMIT 3)");
      assert.equal(await a.tokens.insertWithinOwnerLimit(token(0), 20), "inserted");
      assert.equal(await a.tokens.insertWithinOwnerLimit(token(0, 1), 20), "inactive");
      // the epoch is rechecked in the transaction: after a change, the old epoch is inactive, also for a system owner
      await a.accounts.mutate(caller, { type: "revoke", kind: "virt", name: "ha3-owner" });
      assert.equal(await b.tokens.insertWithinOwnerLimit(token(0), 20), "inactive");
      assert.equal(await b.tokens.insertWithinOwnerLimit({ ...token(0), owner: { kind: "virt", name: "ha3-missing", epoch: 0 } }, 20), "inactive");
      assert.equal(await b.tokens.insertWithinOwnerLimit(token(1), 20), "inserted");
      assert.equal(await b.tokens.insertWithinOwnerLimit({ ...token(0), owner: { kind: "sys", name: "ha3-sysowner", epoch: 0 } }, 1), "inserted");
      assert.equal(await a.tokens.insertWithinOwnerLimit({ ...token(0), owner: { kind: "sys", name: "ha3-sysowner", epoch: 0 } }, 1), "limit");

      // a token insert races an epoch change: no token of an old epoch is ever counted as current
      for (let i = 0; i < 6; i++) {
        const epoch = (await a.accounts.epochOf("virt", "ha3-owner"))!;
        const [inserted] = await Promise.all([
          b.tokens.insertWithinOwnerLimit(token(epoch), 100),
          a.accounts.mutate(caller, { type: "revoke", kind: "virt", name: "ha3-owner" }),
        ]);
        assert.ok(inserted === "inserted" || inserted === "inactive");
        assert.equal(await b.tokens.insertWithinOwnerLimit(token(epoch), 100), "inactive");
      }
      await clean();
    });

    await t.test("grants and links are read across hubs, and an account change replaces them in one commit", async () => {
      const caller = await admin();
      await create(a, caller, "ha3-grant", { sources: { "src-a": { write: true }, "src-b": { write: false } }, links: [{ subject: "tag:ha3", kind: "tag" }, { subject: "ha3-g@example", kind: "login" }] });
      assert.deepEqual(await b.grants.forAccount("virt", "ha3-grant"), { "src-a": { write: true }, "src-b": { write: false } });
      assert.deepEqual(await b.grants.get("src-a", "virt", "ha3-grant"), { write: true });
      assert.deepEqual(await b.grants.accounts("virt"), ["ha3-grant"]);
      assert.deepEqual(await b.links.forAccount("virt", "ha3-grant"), [{ subject: "ha3-g@example", kind: "login" }, { subject: "tag:ha3", kind: "tag" }]);
      assert.equal(await b.links.counts("virt", "ha3-grant", "socket"), true);
      assert.equal(await b.links.counts("virt", "ha3-grant", null), false);
      await b.accounts.mutate(caller, { type: "update", name: "ha3-grant", patch: { sources: { "src-c": { write: false } }, links: [{ subject: "tag:ha3", kind: "tag" }] } });
      assert.deepEqual(await a.grants.forAccount("virt", "ha3-grant"), { "src-c": { write: false } });
      assert.equal(await a.links.counts("virt", "ha3-grant", "headers"), false, "a tag alone does not count for the header source");
      const sys = await a.accounts.mutate(caller, { type: "system-access", name: "ha3-grant-sys", access: { sources: { "src-a": { write: true } }, links: [{ subject: "ha3-sys@example", kind: "login" }] } });
      assert.deepEqual(sys, { status: "committed", priorEpoch: 0 });
      assert.deepEqual(await b.grants.forAccount("sys", "ha3-grant-sys"), { "src-a": { write: true } });
      assert.equal(await b.accounts.epochOf("sys", "ha3-grant-sys"), 1);
      assert.deepEqual(await a.accounts.mutate(caller, { type: "system-access", name: "root", access: {} }), { status: "forbidden" });
      const removed = await a.accounts.mutate(caller, { type: "remove", name: "ha3-grant" });
      assert.equal(removed.status, "committed");
      assert.deepEqual(await b.grants.forAccount("virt", "ha3-grant"), {});
      assert.deepEqual(await b.links.forAccount("virt", "ha3-grant"), []);
      assert.equal(await b.accounts.epochOf("virt", "ha3-grant"), 3, "a deleted name keeps the epoch it was retired at, two above its last live epoch");
      await clean();
    });

    await t.test("keys: add, duplicate, limit and remove end the sessions of the account", async () => {
      const caller = await admin();
      const one = sshKey();
      const two = sshKey();
      await create(a, caller, "ha3-keys");
      assert.deepEqual(await a.accounts.mutate(caller, { type: "add-key", name: "ha3-keys", publicKey: one }), { status: "committed", priorEpoch: 0 });
      assert.deepEqual(await b.accounts.mutate(caller, { type: "add-key", name: "ha3-keys", publicKey: one.replace(" ha3", " other comment") }), { status: "conflict" });
      assert.deepEqual(await b.accounts.mutate(caller, { type: "add-key", name: "ha3-missing", publicKey: one }), { status: "not-found" });
      await a.accounts.mutate(caller, { type: "add-key", name: "ha3-keys", publicKey: two });
      assert.deepEqual((await a.accounts.keys("ha3-keys")).toSorted(), [one, two].toSorted());
      assert.deepEqual(await b.accounts.mutate(caller, { type: "remove-key", name: "ha3-keys", fingerprint: "SHA256:nothing" }), { status: "not-found" });
      const removed = await b.accounts.mutate(caller, { type: "remove-key", name: "ha3-keys", fingerprint: keyFingerprint(one)! });
      assert.equal(removed.status, "committed");
      assert.deepEqual(await a.accounts.keys("ha3-keys"), [two]);
      await clean();
    });

    await t.test("credentials never appear in errors or logs", async () => {
      const secretKey = sshKey();
      const caller = await admin();
      // errors from invalid input name no credential
      await assert.rejects(a.accounts.mutate(caller, { type: "update", name: "ha3-none", patch: { passwordHash: SECRET_HASH + "!" } }), (e: Error) => !/SECRET/.test(e.message) && !/SECRET/.test(String(e.stack)));
      await assert.rejects(create(a, caller, "ha3-secret", { passwordHash: "SECRET not a hash" }), (e: Error) => !/SECRET/.test(e.message));
      // a database failure names no credential, no hash, no key and no challenge
      const broken = await openRuntime();
      const brokenStore = createPostgresAuthStore(broken, baseOptions);
      await broken.close();
      const challenge = randomBytes(32);
      for (const call of [
        () => brokenStore.sessions.issue({ kind: "virt", name: "ha3-secret", epoch: 0, method: "password", passwordHash: SECRET_HASH }),
        () => brokenStore.sessions.issue({ kind: "virt", name: "ha3-secret", epoch: 0, method: "key", publicKey: secretKey }),
        () => brokenStore.challenges.consume("ha3-secret", challenge),
        () => brokenStore.accounts.mutate(caller, { type: "add-key", name: "ha3-secret", publicKey: secretKey }),
      ]) {
        await assert.rejects(call(), (error: Error) => {
          const text = `${error.message}\n${error.stack}\n${JSON.stringify(error)}`;
          return !text.includes("SECRET") && !text.includes(secretKey.split(" ")[1]!) && !text.includes(challenge.toString("hex")) && !text.includes(challenge.toString("base64"));
        });
      }
      // the unique database errors of a duplicate session or account hide values too
      const duplicate = await a.accounts.mutate(caller, { type: "create", account: { name: "ha3-admin", admin: true, nodes: {}, passwordHash: SECRET_HASH } });
      assert.deepEqual(duplicate, { status: "conflict" });
      assert.deepEqual(logs.filter((line) => /SECRET|scrypt\$|ssh-ed25519|postgresql:\/\//.test(line)), []);
      await clean();
    });
  } finally {
    for (const level of ["log", "warn", "error"] as const) console[level] = original[level];
    await clean().catch(() => undefined);
    await Promise.all([dbA.close(), dbB.close(), migrator.close()]);
  }
  assert.deepEqual(logs.filter((line) => /SECRET|scrypt\$|ssh-ed25519|postgresql:\/\//.test(line)), []);
});
