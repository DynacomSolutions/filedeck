import { createHash, randomBytes, randomUUID } from "node:crypto";
import { wouldLockOut, type LockoutChange } from "../auth/admin-routes.ts";
import { MAX_KEYS as MAX_ACCOUNT_KEYS } from "../auth/account-input.ts";
import type { Identity, NodeAccess } from "../auth/identity.ts";
import {
  addressKey, liveEntry, MAX_KEYS, recordFailure, refundFailure, WINDOW_MS,
  type Entry, type NameFamily, type Recorded,
} from "../auth/limiter.ts";
import type { SessionInfo, SessionRecord, SignInHow, SignInMethod } from "../auth/sessions.ts";
import { publicId } from "../auth/sessions.ts";
import { keyFingerprint } from "../auth/sshkey.ts";
import { AccountError, HASH_RE, NAME_RE, type AccountRecord } from "../auth/store.ts";
import type { AccountKind, Link, LinkKind } from "../auth/tailnet-links.ts";
import type { SourceAccess } from "../auth/source-grants.ts";
import type {
  AccountChangeResult, AccountMutation, AuthChange, HubAuthStore, OwnerToken, RateReservation, SignInProof, ValidatedSession,
} from "./auth.ts";
import { authChangeTransaction, endSwitch, postgresRootSwitches } from "./postgres-auth.ts";
import { checkPostgresAuthDurability, type PostgresDatabase, type PostgresSession } from "./postgres.ts";
import { CHALLENGE_LOCK, LIMIT_PRUNE_LOCK, TAKE_PRUNE_LOCK } from "./schema.ts";

export type PostgresAuthOptions = {
  /** Idle and absolute session limits, and the longest act-as-root switch (ms). */
  idleMs: number;
  maxMs: number;
  maxSwitchMs: number;
  /** FILEDECK_ADMINS. Virtual administrators come from the account rows. */
  admins: readonly string[];
  /** The tailnet source, as it decides which links count for the last administrator. */
  tailscale: "socket" | "headers" | null;
  challengeTtlMs?: number;
  /** The most expired sessions that one auth change transaction deletes. A test can lower it. */
  pruneBatch?: number;
  /** Receives one sanitised line when the removal of a session backlog fails. The default is `console.error`. */
  log?: (message: string) => void;
  /** A monotonic clock in ms. The default is `performance.now`. A test can replace it. */
  clock?: () => number;
};

/** Most expired sessions removed in one transaction, so the auth change lock is held briefly. */
const PRUNE_BATCH = 200;
/** Most extra transactions that one sign-in runs to remove a backlog of expired sessions. */
const PRUNE_DRAIN_MAX = 25;
/** The longest wall time that a sign-in spends on the extra session pruning after it. The rest waits for the next sign-in. */
const PRUNE_DRAIN_MS = 250;

const TOUCH_MS = 60_000;
const CHALLENGE_TTL_MS = 60_000;
const MAX_OUTSTANDING = 10_000;
const MAX_PER_ASKER = 5;
const CHALLENGES_PER_MINUTE = 20;
const RESERVATION_MS = 5 * 60_000;
/** The hold for a fixed-window rule, as the rule names it. */
const FIXED_RULES: Record<string, { limit: number; windowMs: number }> = {
  challenge: { limit: CHALLENGES_PER_MINUTE, windowMs: 60_000 },
};
const SIGN_IN_RULES = ["name", "tailnet", "address", "token"];

const NOW = "floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint";
const METHODS = new Set<string>(["password", "key", "tailscale"]);

/** A refusal decided inside a transaction. Thrown so the transaction rolls back, answered as a status. */
class Refusal extends Error {
  constructor(readonly status: Exclude<AccountChangeResult["status"], "committed">) {
    super(status);
  }
}

type Tx = PostgresSession;
type SessionRow = {
  id: string; kind: AccountKind; name: string; created: string; last_used: string; epoch: string;
  as_root_until: string | null; root_switch_id: string | null; address: string | null; method: string | null;
  tailnet_subject: string | null; tailnet_login: string | null; tailnet_node: string | null;
  tailnet_source: string | null; tailnet_device: string | null; now: string; account_ok: boolean;
};

const SESSION_COLUMNS = `s.id, s.kind, s.name, s.created, s.last_used, s.epoch, s.as_root_until, s.root_switch_id, s.address,
  s.method, s.tailnet_subject, s.tailnet_login, s.tailnet_node, s.tailnet_source, s.tailnet_device, t.now,
  ((s.kind = 'sys' OR a.name IS NOT NULL) AND s.epoch = coalesce(a.epoch, u.epoch, 0)) AS account_ok`;
const SESSION_FROM = `FROM filedeck.sessions s
  LEFT JOIN filedeck.accounts a ON s.kind = 'virt' AND a.name = s.name
  LEFT JOIN filedeck.sys_users u ON s.kind = 'sys' AND u.name = s.name
  CROSS JOIN (SELECT ${NOW} AS now) t`;

function howOf(r: Pick<SessionRow, "method" | "tailnet_subject" | "tailnet_login" | "tailnet_node" | "tailnet_source" | "tailnet_device">): Partial<SignInHow> {
  return {
    ...(r.method !== null && METHODS.has(r.method) ? { method: r.method as SignInMethod } : {}),
    ...(r.tailnet_subject !== null ? { tailnetSubject: r.tailnet_subject } : {}),
    ...(r.tailnet_login !== null ? { tailnetLogin: r.tailnet_login } : {}),
    ...(r.tailnet_node !== null ? { tailnetNode: r.tailnet_node } : {}),
    ...(r.tailnet_source === "socket" || r.tailnet_source === "headers" || r.tailnet_source === "handoff" ? { tailnetSource: r.tailnet_source } : {}),
    ...(r.tailnet_device !== null ? { tailnetDevice: r.tailnet_device } : {}),
  };
}

const sha = (raw: string) => createHash("sha256").update(raw).digest("hex");

function changeOf(row: { id: string; event: Record<string, unknown>; switch_id: string | null }): AuthChange {
  const id = BigInt(row.id);
  const { event } = row;
  if (typeof event.throughEpoch === "number" && typeof event.kind === "string") {
    return { id, end: { kind: event.kind as AccountKind, name: String(event.name) }, throughEpoch: event.throughEpoch };
  }
  if (event.asRoot === true && row.switch_id !== null) {
    return { id, end: { key: String(event.key), asRoot: true }, switchId: BigInt(row.switch_id) };
  }
  return {
    id,
    end: {
      key: String(event.key),
      ...(event.idle === true ? { idle: true as const } : {}),
      ...(typeof event.until === "number" ? { until: event.until } : {}),
    },
  };
}

export function createPostgresAuthStore(db: PostgresDatabase, options: PostgresAuthOptions): HubAuthStore {
  for (const value of [options.idleMs, options.maxMs, options.maxSwitchMs]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid auth store time limit");
  }
  const { idleMs, maxMs } = options;
  const challengeTtl = options.challengeTtlMs ?? CHALLENGE_TTL_MS;
  const isAdmin = (name: string) => options.admins.includes(name);
  const timeHolds = `t.now - s.last_used <= ${idleMs} AND t.now - s.created < ${maxMs}`;

  /** A read on the writable primary with a synchronous commit guarantee. Nothing here trusts a replica or a stale answer. */
  const read = <T>(run: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await checkPostgresAuthDurability(tx);
      return run(tx);
    });
  const write = <T>(run: (tx: Tx) => Promise<T>): Promise<T> => authChangeTransaction(db, run);

  const nowOf = async (tx: Tx): Promise<number> => {
    const { rows } = await tx.query<{ now: string }>(`SELECT ${NOW} AS now`);
    return Number(rows[0]!.now);
  };

  const publish = async (tx: Tx, event: Record<string, unknown>, switchId: string | null, now: number) => {
    await tx.query("INSERT INTO filedeck.auth_changes(event, switch_id, created) VALUES ($1, $2, $3)", [JSON.stringify(event), switchId, now]);
  };

  /** Delete matching sessions. Publish the end of each root switch they held, with its ID. */
  const deleteSessions = async (tx: Tx, where: string, params: unknown[], now: number) => {
    const { rows } = await tx.query<{ id: string; root_switch_id: string | null; created: string }>(
      `DELETE FROM filedeck.sessions WHERE ${where} RETURNING id, root_switch_id, created`, params,
    );
    for (const row of rows) if (row.root_switch_id !== null) await endSwitch(tx, row.id, row.root_switch_id, String(now));
    return rows;
  };

  const sessionRecord = (r: SessionRow, validated: boolean): ValidatedSession => {
    const until = r.as_root_until === null ? undefined : Number(r.as_root_until);
    const switched = validated && r.root_switch_id !== null && until !== undefined && until > Number(r.now);
    return {
      kind: r.kind, name: r.name,
      ...(switched ? { switchId: BigInt(r.root_switch_id!), asRootUntil: until } : {}),
      ...howOf(r),
    } as ValidatedSession;
  };

  const liveSession = `${SESSION_FROM} WHERE s.id = $1 AND ((s.kind = 'sys' OR a.name IS NOT NULL) AND s.epoch = coalesce(a.epoch, u.epoch, 0))
    AND ${timeHolds}`;
  const holds = (r: SessionRow) =>
    r.account_ok && Number(r.now) - Number(r.last_used) <= idleMs && Number(r.now) - Number(r.created) < maxMs;

  /* ---------------------------------------------------------------- accounts */

  const accountRecord = (r: { name: string; password_hash: string | null; admin: boolean; epoch: string; nodes: string }): AccountRecord => ({
    name: r.name, admin: r.admin, epoch: Number(r.epoch), passwordHash: r.password_hash,
    nodes: JSON.parse(r.nodes) as Record<string, NodeAccess>,
  });
  const accountColumns = "name, password_hash, admin, epoch, nodes";

  const setGrants = async (tx: Tx, kind: AccountKind, name: string, grants: Record<string, SourceAccess>) => {
    await tx.query("DELETE FROM filedeck.source_grants WHERE kind = $1 AND name = $2", [kind, name]);
    for (const [source, access] of Object.entries(grants)) {
      await tx.query("INSERT INTO filedeck.source_grants (source, kind, name, write) VALUES ($1, $2, $3, $4)", [source, kind, name, access.write === true]);
    }
  };
  const setLinks = async (tx: Tx, kind: AccountKind, name: string, links: readonly Link[], now: number) => {
    const { rows: kept } = await tx.query<{ subject: string; created: string }>(
      "SELECT subject, created FROM filedeck.tailnet_links WHERE account_kind = $1 AND name = $2", [kind, name],
    );
    const created = new Map(kept.map((r) => [r.subject, Number(r.created)]));
    await tx.query("DELETE FROM filedeck.tailnet_links WHERE account_kind = $1 AND name = $2", [kind, name]);
    const seen = new Set<string>();
    for (const link of links) {
      if (seen.has(link.subject)) continue;
      seen.add(link.subject);
      const linkKind: LinkKind = link.subject.startsWith("tag:") ? "tag" : "login";
      // The primary key decides: of two hubs that link one subject at the same time, one wins.
      const { rowCount } = await tx.query(`
        INSERT INTO filedeck.tailnet_links (subject, kind, account_kind, name, created) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (subject) DO NOTHING
      `, [link.subject, linkKind, kind, name, created.get(link.subject) ?? now]);
      if (rowCount !== 1) throw new Refusal("conflict");
    }
  };

  const lockedOut = async (tx: Tx, change: LockoutChange): Promise<boolean> => {
    if (options.admins.length > 0) return false;
    const { rows } = await tx.query<{ name: string; admin: boolean; has_password: boolean; keys: string; linked: boolean }>(`
      SELECT a.name, a.admin, a.password_hash IS NOT NULL AS has_password,
        (SELECT count(*) FROM filedeck.account_keys k WHERE k.name = a.name) AS keys,
        CASE $1::text WHEN 'socket' THEN EXISTS (SELECT FROM filedeck.tailnet_links l WHERE l.account_kind = 'virt' AND l.name = a.name)
          WHEN 'headers' THEN EXISTS (SELECT FROM filedeck.tailnet_links l WHERE l.account_kind = 'virt' AND l.name = a.name AND l.kind = 'login')
          ELSE false END AS linked
      FROM filedeck.accounts a ORDER BY a.name
    `, [options.tailscale]);
    return wouldLockOut(options.admins.length, rows.map((r) => ({
      name: r.name, admin: r.admin, hasPassword: r.has_password, keys: Number(r.keys), linked: r.linked,
    })), options.tailscale, change);
  };

  /** Raise the epoch, end the account's sessions and publish the end with the epoch it covers. Return the epoch before. */
  const revoke = async (tx: Tx, kind: AccountKind, name: string, now: number): Promise<number> => {
    let prior: number;
    if (kind === "sys") {
      await tx.query("INSERT INTO filedeck.sys_users(name) VALUES ($1) ON CONFLICT DO NOTHING", [name]);
      const { rows } = await tx.query<{ epoch: string }>("UPDATE filedeck.sys_users SET epoch = epoch + 1 WHERE name = $1 RETURNING epoch", [name]);
      prior = Number(rows[0]!.epoch) - 1;
    } else {
      const { rows } = await tx.query<{ epoch: string }>("UPDATE filedeck.accounts SET epoch = epoch + 1 WHERE name = $1 RETURNING epoch", [name]);
      if (!rows[0]) throw new Refusal("not-found");
      prior = Number(rows[0].epoch) - 1;
    }
    await deleteSessions(tx, "kind = $1 AND name = $2", [kind, name], now);
    await publish(tx, { kind, name, throughEpoch: prior }, null, now);
    return prior;
  };

  const callerHolds = async (tx: Tx, key: string): Promise<boolean> => {
    const { rows } = await tx.query<SessionRow & { admin: boolean | null }>(
      `SELECT ${SESSION_COLUMNS}, a.admin ${SESSION_FROM} WHERE s.id = $1 FOR SHARE OF s`, [key],
    );
    const row = rows[0];
    if (!row || !holds(row)) return false;
    return row.kind === "sys" ? isAdmin(row.name) : row.admin === true;
  };

  const keyLines = async (tx: Tx, name: string): Promise<string[]> =>
    (await tx.query<{ public_key: string }>("SELECT public_key FROM filedeck.account_keys WHERE name = $1 ORDER BY public_key", [name]))
      .rows.map((r) => r.public_key);

  const applyMutation = async (tx: Tx, change: AccountMutation): Promise<AccountChangeResult> => {
    const now = await nowOf(tx);
    switch (change.type) {
      case "create": {
        const a = change.account;
        if (!NAME_RE.test(a.name) || a.name === "root") throw new Refusal("conflict");
        if (a.passwordHash !== undefined && !HASH_RE.test(a.passwordHash)) throw new AccountError("not a scrypt hash");
        const keys = a.keys ?? [];
        const fingerprints = keys.map(keyFingerprint);
        if (keys.length > MAX_ACCOUNT_KEYS || fingerprints.includes(null) || new Set(fingerprints).size !== keys.length) throw new Refusal("conflict");
        const { rows: retired } = await tx.query<{ epoch: string }>("SELECT epoch FROM filedeck.retired_accounts WHERE name = $1 FOR UPDATE", [a.name]);
        const { rowCount } = await tx.query(`
          INSERT INTO filedeck.accounts (name, password_hash, admin, epoch, nodes) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (name) DO NOTHING
        `, [a.name, a.passwordHash ?? null, a.admin, retired[0] ? Number(retired[0].epoch) + 1 : 0, JSON.stringify(a.nodes)]);
        if (rowCount !== 1) throw new Refusal("conflict");
        await tx.query("DELETE FROM filedeck.retired_accounts WHERE name = $1", [a.name]);
        for (const key of keys) await tx.query("INSERT INTO filedeck.account_keys (name, public_key) VALUES ($1, $2) ON CONFLICT DO NOTHING", [a.name, key]);
        // Always, `{}` and `[]` too: grants and links left under the name are never the new account's.
        await setGrants(tx, "virt", a.name, a.sources ?? {});
        await setLinks(tx, "virt", a.name, a.links ?? [], now);
        // A new account has no sessions and no work: nothing ends.
        return { status: "committed" };
      }
      case "update": {
        const patch = change.patch;
        // Check the input before any read, so a bad hash fails the same way for every account.
        if (patch.passwordHash !== undefined && !HASH_RE.test(patch.passwordHash)) throw new AccountError("not a scrypt hash");
        const { rows } = await tx.query<{ epoch: string }>("SELECT epoch FROM filedeck.accounts WHERE name = $1 FOR UPDATE", [change.name]);
        if (!rows[0]) throw new Refusal("not-found");
        if (
          (patch.admin === false || patch.password === null || patch.links !== undefined) &&
          await lockedOut(tx, {
            name: change.name,
            ...(patch.admin === false ? { admin: false } : {}),
            ...(patch.password === null && patch.passwordHash === undefined ? { password: null } : {}),
            ...(patch.links !== undefined ? { links: patch.links } : {}),
          })
        ) throw new Refusal("last-admin");
        const sets: string[] = [];
        const args: unknown[] = [change.name];
        const set = (column: string, value: unknown) => {
          args.push(value);
          sets.push(`${column} = $${args.length}`);
        };
        if (patch.passwordHash !== undefined) {
          if (!HASH_RE.test(patch.passwordHash)) throw new AccountError("not a scrypt hash");
          set("password_hash", patch.passwordHash);
        } else if (patch.password === null) set("password_hash", null);
        if (patch.admin !== undefined) set("admin", patch.admin);
        if (patch.nodes !== undefined) set("nodes", JSON.stringify(patch.nodes));
        if (sets.length > 0) await tx.query(`UPDATE filedeck.accounts SET ${sets.join(", ")} WHERE name = $1`, args);
        if (patch.sources) await setGrants(tx, "virt", change.name, patch.sources);
        if (patch.links) await setLinks(tx, "virt", change.name, patch.links, now);
        return { status: "committed", priorEpoch: await revoke(tx, "virt", change.name, now) };
      }
      case "remove": {
        const { rows } = await tx.query<{ epoch: string }>("SELECT epoch FROM filedeck.accounts WHERE name = $1 FOR UPDATE", [change.name]);
        if (!rows[0]) throw new Refusal("not-found");
        if (await lockedOut(tx, { name: change.name, deleted: true })) throw new Refusal("last-admin");
        await tx.query("DELETE FROM filedeck.source_grants WHERE kind = 'virt' AND name = $1", [change.name]);
        await tx.query("DELETE FROM filedeck.tailnet_links WHERE account_kind = 'virt' AND name = $1", [change.name]);
        const prior = await revoke(tx, "virt", change.name, now);
        // The retired epoch is above every epoch a session, agent or job saw. A name made again starts above it.
        await tx.query(`
          INSERT INTO filedeck.retired_accounts (name, epoch) VALUES ($1, $2)
          ON CONFLICT (name) DO UPDATE SET epoch = greatest(filedeck.retired_accounts.epoch, excluded.epoch)
        `, [change.name, prior + 2]);
        await tx.query("DELETE FROM filedeck.account_keys WHERE name = $1", [change.name]);
        await tx.query("DELETE FROM filedeck.accounts WHERE name = $1", [change.name]);
        return { status: "committed", priorEpoch: prior };
      }
      case "add-key": {
        const { rows } = await tx.query("SELECT 1 FROM filedeck.accounts WHERE name = $1 FOR UPDATE", [change.name]);
        if (!rows[0]) throw new Refusal("not-found");
        const fingerprint = keyFingerprint(change.publicKey);
        const have = await keyLines(tx, change.name);
        if (fingerprint === null || have.some((line) => keyFingerprint(line) === fingerprint) || have.length >= MAX_ACCOUNT_KEYS) {
          throw new Refusal("conflict");
        }
        await tx.query("INSERT INTO filedeck.account_keys (name, public_key) VALUES ($1, $2) ON CONFLICT DO NOTHING", [change.name, change.publicKey]);
        return { status: "committed", priorEpoch: await revoke(tx, "virt", change.name, now) };
      }
      case "remove-key": {
        const { rows } = await tx.query("SELECT 1 FROM filedeck.accounts WHERE name = $1 FOR UPDATE", [change.name]);
        if (!rows[0]) throw new Refusal("not-found");
        const have = await keyLines(tx, change.name);
        const left = have.filter((line) => keyFingerprint(line) !== change.fingerprint);
        if (left.length === have.length) throw new Refusal("not-found");
        if (await lockedOut(tx, { name: change.name, keysLeft: left.length })) throw new Refusal("last-admin");
        await tx.query("DELETE FROM filedeck.account_keys WHERE name = $1 AND NOT (public_key = ANY($2::text[]))", [change.name, left]);
        return { status: "committed", priorEpoch: await revoke(tx, "virt", change.name, now) };
      }
      case "system-access": {
        if (change.name === "root") throw new Refusal("forbidden");
        await tx.query("INSERT INTO filedeck.sys_users(name) VALUES ($1) ON CONFLICT DO NOTHING", [change.name]);
        await tx.query("SELECT 1 FROM filedeck.sys_users WHERE name = $1 FOR UPDATE", [change.name]);
        if (change.access.sources) await setGrants(tx, "sys", change.name, change.access.sources);
        if (change.access.links) await setLinks(tx, "sys", change.name, change.access.links, now);
        return { status: "committed", priorEpoch: await revoke(tx, "sys", change.name, now) };
      }
      case "revoke": {
        if (change.kind === "sys" && change.name === "root") throw new Refusal("forbidden");
        if (change.kind === "virt") {
          const { rows } = await tx.query("SELECT 1 FROM filedeck.accounts WHERE name = $1 FOR UPDATE", [change.name]);
          if (!rows[0]) throw new Refusal("not-found");
        }
        return { status: "committed", priorEpoch: await revoke(tx, change.kind, change.name, now) };
      }
    }
  };

  const accounts: HubAuthStore["accounts"] = {
    async get(name) {
      return read(async (tx) => {
        const { rows } = await tx.query<Parameters<typeof accountRecord>[0]>(`SELECT ${accountColumns} FROM filedeck.accounts WHERE name = $1`, [name]);
        return rows[0] && accountRecord(rows[0]);
      });
    },
    async list() {
      return read(async (tx) => {
        const { rows } = await tx.query<Parameters<typeof accountRecord>[0]>(`SELECT ${accountColumns} FROM filedeck.accounts ORDER BY name COLLATE "C"`);
        return rows.map(accountRecord);
      });
    },
    async keys(name) {
      return read((tx) => keyLines(tx, name));
    },
    async identity(kind, name): Promise<Identity | undefined> {
      const a = await accounts.get(name);
      return a && { kind, name: a.name, admin: a.admin, epoch: a.epoch, nodes: a.nodes };
    },
    async bootstrapUsed() {
      return read(async (tx) => (await tx.query("SELECT 1 FROM filedeck.hub_flags WHERE name = 'bootstrap_used'")).rowCount === 1);
    },
    async epochOf(kind, name) {
      return read(async (tx) => {
        const { rows } = await tx.query<{ epoch: string }>(kind === "sys"
          ? "SELECT epoch FROM filedeck.sys_users WHERE name = $1"
          // A deleted name keeps the epoch it was retired at.
          : "SELECT epoch FROM filedeck.accounts WHERE name = $1 UNION ALL SELECT epoch FROM filedeck.retired_accounts WHERE name = $1", [name]);
        return rows[0] ? Number(rows[0].epoch) : 0;
      });
    },
    async mutate(callerSessionKey, change) {
      try {
        return await write(async (tx) => {
          if (!await callerHolds(tx, callerSessionKey)) return { status: "forbidden" } as const;
          return applyMutation(tx, change);
        });
      } catch (error) {
        if (error instanceof Refusal) return { status: error.status };
        throw error;
      }
    },
    async bootstrap(name, passwordHash) {
      if (!HASH_RE.test(passwordHash)) throw new AccountError("not a scrypt hash");
      return write(async (tx) => {
        const { rowCount } = await tx.query(
          "INSERT INTO filedeck.hub_flags (name, value) VALUES ('bootstrap_used', $1) ON CONFLICT (name) DO NOTHING", [new Date().toISOString()],
        );
        if (rowCount !== 1) return "used" as const;
        if (!NAME_RE.test(name) || name === "root") return "conflict" as const;
        const { rows: retired } = await tx.query<{ epoch: string }>("SELECT epoch FROM filedeck.retired_accounts WHERE name = $1 FOR UPDATE", [name]);
        const { rowCount: created } = await tx.query(`
          INSERT INTO filedeck.accounts (name, password_hash, admin, epoch, nodes) VALUES ($1, $2, true, $3, '{}') ON CONFLICT (name) DO NOTHING
        `, [name, passwordHash, retired[0] ? Number(retired[0].epoch) + 1 : 0]);
        if (created !== 1) return "conflict" as const;
        await tx.query("DELETE FROM filedeck.retired_accounts WHERE name = $1", [name]);
        return "created" as const;
      });
    },
  };

  /* --------------------------------------------------------- grants and links */

  const grants: HubAuthStore["grants"] = {
    get: (source, kind, name) => read(async (tx) => {
      const { rows } = await tx.query<{ write: boolean }>("SELECT write FROM filedeck.source_grants WHERE source = $1 AND kind = $2 AND name = $3", [source, kind, name]);
      return rows[0] && { write: rows[0].write };
    }),
    forAccount: (kind, name) => read(async (tx) => {
      const { rows } = await tx.query<{ source: string; write: boolean }>(
        'SELECT source, write FROM filedeck.source_grants WHERE kind = $1 AND name = $2 ORDER BY source COLLATE "C"', [kind, name]);
      return Object.fromEntries(rows.map((r) => [r.source, { write: r.write }]));
    }),
    accounts: (kind) => read(async (tx) =>
      (await tx.query<{ name: string }>('SELECT name FROM filedeck.source_grants WHERE kind = $1 GROUP BY name ORDER BY name COLLATE "C"', [kind])).rows.map((r) => r.name)),
  };
  const links: HubAuthStore["links"] = {
    owner: (subject) => read(async (tx) => {
      const { rows } = await tx.query<{ account_kind: AccountKind; name: string }>("SELECT account_kind, name FROM filedeck.tailnet_links WHERE subject = $1", [subject]);
      return rows[0] && { kind: rows[0].account_kind, name: rows[0].name };
    }),
    forAccount: (kind, name) => read(async (tx) =>
      (await tx.query<Link>('SELECT subject, kind FROM filedeck.tailnet_links WHERE account_kind = $1 AND name = $2 ORDER BY subject COLLATE "C"', [kind, name])).rows),
    accounts: (kind) => read(async (tx) =>
      (await tx.query<{ name: string }>('SELECT name FROM filedeck.tailnet_links WHERE account_kind = $1 GROUP BY name ORDER BY name COLLATE "C"', [kind])).rows.map((r) => r.name)),
    counts: (kind, name, mode) => read(async (tx) => {
      if (mode === null) return false;
      const { rowCount } = await tx.query(
        `SELECT 1 FROM filedeck.tailnet_links WHERE account_kind = $1 AND name = $2 ${mode === "headers" ? "AND kind = 'login'" : ""} LIMIT 1`, [kind, name]);
      return rowCount === 1;
    }),
  };

  /* ------------------------------------------------------------------ tokens */

  const tokens: HubAuthStore["tokens"] = {
    async insertWithinOwnerLimit(token: OwnerToken, limit: number) {
      return write(async (tx) => {
        const { kind, name, epoch } = token.owner;
        // Lock the owner through commit, then recheck the epoch and count at database time.
        if (kind === "virt") {
          const { rows } = await tx.query<{ epoch: string }>("SELECT epoch FROM filedeck.accounts WHERE name = $1 FOR SHARE", [name]);
          if (!rows[0] || Number(rows[0].epoch) !== epoch) return "inactive";
        } else {
          await tx.query("INSERT INTO filedeck.sys_users(name) VALUES ($1) ON CONFLICT DO NOTHING", [name]);
          const { rows } = await tx.query<{ epoch: string }>("SELECT epoch FROM filedeck.sys_users WHERE name = $1 FOR SHARE", [name]);
          if (Number(rows[0]!.epoch) !== epoch) return "inactive";
        }
        const now = await nowOf(tx);
        if (token.expiresAt <= now) return "inactive";
        const { rows: [count] } = await tx.query<{ n: string }>(
          "SELECT count(*) AS n FROM filedeck.sharing_tokens WHERE kind = $1 AND name = $2 AND epoch = $3 AND expires_at > $4", [kind, name, epoch, now]);
        if (Number(count!.n) >= limit) return "limit";
        await tx.query(`
          INSERT INTO filedeck.sharing_tokens (id, digest, kind, name, epoch, label, node, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [token.id, token.digest, kind, name, epoch, token.label, token.node, token.expiresAt]);
        return "inserted";
      });
    },
  };

  /* ---------------------------------------------------------------- sessions */

  const pruneBatch = options.pruneBatch ?? PRUNE_BATCH;
  if (!Number.isInteger(pruneBatch) || pruneBatch < 1 || pruneBatch > 1000) throw new Error("Invalid auth store pruneBatch: use an integer from 1 to 1000");
  const log = options.log ?? ((message: string) => console.error(message));
  const clock = options.clock ?? (() => performance.now());

  /** Delete at most one batch of expired sessions. Returns how many it deleted. A full batch means that more can remain. */
  const pruneSessions = async (tx: Tx, now: number): Promise<number> => {
    const { rows } = await tx.query<{ id: string; created: string; root_switch_id: string | null }>(`
      WITH picked AS MATERIALIZED (
        SELECT id FROM filedeck.sessions WHERE $1::bigint - last_used > ${idleMs} OR $1::bigint - created >= ${maxMs}
        ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED)
      DELETE FROM filedeck.sessions WHERE id IN (SELECT id FROM picked)
      RETURNING id, created, root_switch_id`, [now, pruneBatch]);
    for (const row of rows) {
      const until = Number(row.created) + maxMs;
      if (row.root_switch_id !== null) await endSwitch(tx, row.id, row.root_switch_id, String(now));
      await publish(tx, now < until ? { key: row.id, idle: true, until } : { key: row.id }, null, now);
    }
    return rows.length;
  };

  /**
   * Remove the rest of a backlog in separate short transactions, after the sign-in. It starts no new batch after PRUNE_DRAIN_MS of wall time.
   * A failure leaves the rest for the next sign-in. It logs one line without row data, as the text of a database error can carry settings.
   */
  const drainSessions = async () => {
    try {
      const began = clock();
      for (let i = 0; i < PRUNE_DRAIN_MAX; i++) {
        if (clock() - began >= PRUNE_DRAIN_MS) return;
        const n = await write(async (tx) => pruneSessions(tx, await nowOf(tx)));
        if (n < pruneBatch) return;
      }
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      try {
        log(`FileDeck Postgres session drain failed${typeof code === "string" && /^[A-Z0-9]{5}$/.test(code) ? ` (${code})` : ""}`);
      } catch {
        /* a failing log never fails the sign-in */
      }
    }
  };

  const sessions: HubAuthStore["sessions"] = {
    async issue(proof: SignInProof, address?: string, how?: SignInHow) {
      let more = false;
      const raw = await write(async (tx) => {
        let current: number;
        // Recheck the account kind, the credential and the epoch of the proof in this transaction, under a lock on the account.
        if (proof.kind === "virt") {
          const { rows } = await tx.query<{ epoch: string; password_hash: string | null }>(
            "SELECT epoch, password_hash FROM filedeck.accounts WHERE name = $1 FOR SHARE", [proof.name]);
          if (!rows[0]) return undefined;
          current = Number(rows[0].epoch);
          if (proof.method === "password" && (rows[0].password_hash === null || rows[0].password_hash !== proof.passwordHash)) return undefined;
          if (proof.method === "key") {
            const { rowCount } = await tx.query("SELECT 1 FROM filedeck.account_keys WHERE name = $1 AND public_key = $2", [proof.name, proof.publicKey]);
            if (rowCount !== 1) return undefined;
          }
        } else {
          await tx.query("INSERT INTO filedeck.sys_users(name) VALUES ($1) ON CONFLICT DO NOTHING", [proof.name]);
          const { rows } = await tx.query<{ epoch: string }>("SELECT epoch FROM filedeck.sys_users WHERE name = $1 FOR SHARE", [proof.name]);
          current = Number(rows[0]!.epoch);
        }
        if (current !== proof.epoch) return undefined;
        if (proof.method === "tailscale") {
          const { rows } = await tx.query<{ account_kind: string; name: string }>(
            "SELECT account_kind, name FROM filedeck.tailnet_links WHERE subject = $1 FOR SHARE", [proof.subject]);
          if (rows[0]?.account_kind !== proof.kind || rows[0].name !== proof.name) return undefined;
        }
        const now = await nowOf(tx);
        more = await pruneSessions(tx, now) >= pruneBatch;
        const raw = randomBytes(32).toString("base64url");
        await tx.query(`
          INSERT INTO filedeck.sessions (id, kind, name, created, last_used, epoch, address, method, tailnet_subject, tailnet_login, tailnet_node, tailnet_source, tailnet_device)
          VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        `, [sha(raw), proof.kind, proof.name, now, current, address ?? null, how?.method ?? null, how?.tailnetSubject ?? null,
          how?.tailnetLogin ?? null, how?.tailnetNode ?? null, how?.tailnetSource ?? null, how?.tailnetDevice ?? null]);
        return raw;
      });
      if (raw !== undefined && more) await drainSessions();
      return raw;
    },

    async lookup(raw, { touch }) {
      return read(async (tx) => {
        const { rows } = await tx.query<SessionRow>(`
          WITH live AS (SELECT ${SESSION_COLUMNS} ${liveSession}),
          touched AS (
            UPDATE filedeck.sessions SET last_used = live.now FROM live
            WHERE sessions.id = live.id AND $2::boolean AND live.now - live.last_used >= ${TOUCH_MS}
            RETURNING sessions.id
          )
          -- A due touch that hit no row means a concurrent revoke or touch took the row. Do not return the old snapshot then.
          SELECT live.* FROM live LEFT JOIN touched ON touched.id = live.id
          WHERE touched.id IS NOT NULL OR NOT ($2::boolean AND live.now - live.last_used >= ${TOUCH_MS})
        `, [sha(raw), touch]);
        return rows[0] && sessionRecord(rows[0], true);
      });
    },

    async touch(raw) {
      return read(async (tx) => {
        // The row must be live (limits, account and epoch) in the statement that writes it. A dead row stays as it is.
        const { rows } = await tx.query<{ id: string }>(`
          WITH live AS (SELECT s.id, s.last_used, t.now ${liveSession}),
          touched AS (
            UPDATE filedeck.sessions SET last_used = live.now FROM live
            WHERE sessions.id = live.id AND live.now - live.last_used >= ${TOUCH_MS} RETURNING sessions.id
          )
          SELECT live.id FROM live LEFT JOIN touched ON touched.id = live.id
          WHERE touched.id IS NOT NULL OR NOT (live.now - live.last_used >= ${TOUCH_MS})
        `, [sha(raw)]);
        return rows.length === 1;
      });
    },

    async recordOf(key) {
      return read(async (tx) => {
        const { rows } = await tx.query<SessionRow>(`SELECT ${SESSION_COLUMNS} ${liveSession}`, [key]);
        return rows[0] && sessionRecord(rows[0], true);
      });
    },

    async peek(key) {
      return read(async (tx) => (await tx.query(`SELECT 1 ${liveSession}`, [key])).rowCount === 1);
    },

    async state(key) {
      return read(async (tx) => {
        const { rows } = await tx.query<SessionRow>(`SELECT ${SESSION_COLUMNS} ${SESSION_FROM} WHERE s.id = $1`, [key]);
        const r = rows[0];
        if (!r || !r.account_ok) return { state: "gone" } as const;
        const until = Number(r.created) + maxMs;
        const now = Number(r.now);
        if (now - Number(r.created) >= maxMs) return { state: "gone" } as const;
        return now - Number(r.last_used) <= idleMs ? { state: "valid", until } as const : { state: "idle", until } as const;
      });
    },

    async tailnetOf(key) {
      return read(async (tx) => {
        const { rows } = await tx.query<SessionRow>(`SELECT ${SESSION_COLUMNS} ${SESSION_FROM} WHERE s.id = $1`, [key]);
        const r = rows[0];
        if (!r || !r.account_ok || Number(r.now) - Number(r.created) >= maxMs || r.method !== "tailscale") return undefined;
        const record: SessionRecord = { kind: r.kind, name: r.name, ...howOf(r) };
        return { record, ...(r.address !== null ? { address: r.address } : {}) };
      });
    },

    async list() {
      return read(async (tx) => {
        const { rows } = await tx.query<SessionRow>(`
          SELECT ${SESSION_COLUMNS} ${SESSION_FROM}
          WHERE (s.kind = 'sys' OR a.name IS NOT NULL) AND s.epoch = coalesce(a.epoch, u.epoch, 0) AND ${timeHolds}
          ORDER BY s.last_used DESC, s.created DESC
        `);
        return rows.map((r): SessionInfo => ({
          id: publicId(r.id), kind: r.kind, name: r.name, created: Number(r.created), lastUsed: Number(r.last_used),
          ...(r.address !== null ? { address: r.address } : {}),
          ...(r.as_root_until !== null && Number(r.as_root_until) > Number(r.now) ? { asRootUntil: Number(r.as_root_until) } : {}),
          ...(r.method !== null && METHODS.has(r.method) ? { method: r.method as SignInMethod } : {}),
          ...(r.method === "tailscale" && r.tailnet_subject !== null ? { tailnet: r.tailnet_subject } : {}),
          ...(r.method === "tailscale" && (r.tailnet_source === "socket" || r.tailnet_source === "headers" || r.tailnet_source === "handoff") ? { tailnetSource: r.tailnet_source } : {}),
          ...(r.method === "tailscale" && r.tailnet_device !== null ? { tailnetDevice: r.tailnet_device } : {}),
        }));
      });
    },

    async count(kind, name) {
      return read(async (tx) => {
        const { rows } = await tx.query<{ n: string }>(`
          SELECT count(*) AS n ${SESSION_FROM}
          WHERE s.kind = $1 AND s.name = $2 AND (s.kind = 'sys' OR a.name IS NOT NULL) AND s.epoch = coalesce(a.epoch, u.epoch, 0) AND ${timeHolds}
        `, [kind, name]);
        return Number(rows[0]!.n);
      });
    },

    async endsAt(key) {
      return read(async (tx) => {
        const { rows } = await tx.query<{ created: string }>("SELECT created FROM filedeck.sessions WHERE id = $1", [key]);
        return rows[0] ? Number(rows[0].created) + maxMs : undefined;
      });
    },

    async endById(id) {
      return write(async (tx) => {
        const now = await nowOf(tx);
        const ended = await deleteSessions(tx,
          "substr(encode(sha256(convert_to('filedeck-session-id-v1:' || id, 'UTF8')), 'hex'), 1, 32) = $1", [id], now);
        for (const row of ended) await publish(tx, { key: row.id }, null, now);
        return ended.length > 0;
      });
    },

    async endKey(key) {
      await write(async (tx) => {
        const now = await nowOf(tx);
        await deleteSessions(tx, "id = $1", [key], now);
        // Publish also when nothing was there: another hub may still hold a stream of it.
        await publish(tx, { key }, null, now);
      });
    },

    async endAll(kind, name) {
      await write(async (tx) => {
        const now = await nowOf(tx);
        if (kind === "virt") {
          const { rowCount } = await tx.query("SELECT 1 FROM filedeck.accounts WHERE name = $1 FOR UPDATE", [name]);
          if (rowCount !== 1) {
            await deleteSessions(tx, "kind = $1 AND name = $2", [kind, name], now);
            await publish(tx, { kind, name, throughEpoch: await epochOfTx(tx, kind, name) }, null, now);
            return;
          }
        }
        await revoke(tx, kind, name, now);
      });
    },
  };

  const epochOfTx = async (tx: Tx, kind: AccountKind, name: string): Promise<number> => {
    const { rows } = await tx.query<{ epoch: string }>(kind === "sys"
      ? "SELECT epoch FROM filedeck.sys_users WHERE name = $1"
      : "SELECT epoch FROM filedeck.retired_accounts WHERE name = $1", [name]);
    return rows[0] ? Number(rows[0].epoch) : 0;
  };

  /* -------------------------------------------------------------- challenges */

  const challenges: HubAuthStore["challenges"] = {
    async issue(name, address) {
      const id = randomBytes(32);
      await db.transaction(async (tx) => {
        await checkPostgresAuthDurability(tx);
        await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [CHALLENGE_LOCK]);
        const now = await nowOf(tx);
        await tx.query("DELETE FROM filedeck.auth_challenges WHERE expires_at <= $1", [now]);
        await tx.query("INSERT INTO filedeck.auth_challenges (id, name, address, expires_at) VALUES ($1, $2, $3, $4)", [id, name, address, now + challengeTtl]);
        // One address may hold at most five for one name: the oldest of its own goes first. The new one stays on a tie.
        await tx.query(`
          DELETE FROM filedeck.auth_challenges WHERE id IN (
            SELECT id FROM filedeck.auth_challenges WHERE name = $1 AND address = $2
            ORDER BY expires_at DESC, (id = $3) DESC, id OFFSET ${MAX_PER_ASKER})
        `, [name, address, id]);
        await tx.query(`
          DELETE FROM filedeck.auth_challenges WHERE id IN (
            SELECT id FROM filedeck.auth_challenges ORDER BY expires_at DESC, (id = $1) DESC, id OFFSET ${MAX_OUTSTANDING})
        `, [id]);
      });
      return id;
    },

    async consume(name, challenge) {
      if (challenge.length !== 32) return false;
      // One committed delete. The caller verifies the signature only after this returns, and a failed proof leaves it consumed.
      return db.transaction(async (tx) => {
        await checkPostgresAuthDurability(tx);
        const { rowCount } = await tx.query(
          `DELETE FROM filedeck.auth_challenges WHERE id = $1 AND name = $2 AND expires_at > ${NOW}`, [challenge, name]);
        return rowCount === 1;
      });
    },
  };

  /* ------------------------------------------------------------------ limits */

  type LimitRow = {
    rule: string; subject: string; times: string[]; streak: number; blocked_until: string | null; generation: string; window_start?: string; count?: number;
  };
  const limitKey = (rule: string, subject: string) => `${rule}\u0000${subject}`;
  const entryOf = (row: LimitRow): Entry => ({
    times: row.times.map(Number), streak: row.streak, until: row.blocked_until === null ? 0 : Number(row.blocked_until), gen: Number(row.generation),
  });

  /**
   * Create the row if it is missing and lock it, in one statement. A second step could find the row deleted by a concurrent `succeed`.
   * ON CONFLICT DO UPDATE waits for the lock holder, and then it updates the row or inserts it again. It always returns one locked row.
   * The no-op update writes a new row version for each lock, where FOR UPDATE writes none. That is the cost of the single statement:
   * `INSERT ... DO NOTHING` followed by `SELECT ... FOR UPDATE` has the gap that a concurrent `succeed` can fill by deleting the row.
   */
  const lockLimit = async (tx: Tx, rule: string, subject: string, now: number): Promise<LimitRow> => {
    const { rows } = await tx.query<LimitRow>(`
      INSERT INTO filedeck.rate_limits (rule, subject, window_start, count) VALUES ($1, $2, $3, 0)
      ON CONFLICT (rule, subject) DO UPDATE SET rule = excluded.rule
      RETURNING rule, subject, times, streak, blocked_until, generation, window_start, count
    `, [rule, subject, now]);
    return rows[0]!;
  };

  /** Create the empty rows and lock them in one fixed order, so two hubs that touch the same keys cannot deadlock. */
  const lockLimits = async (tx: Tx, now: number, keys: [string, string][]): Promise<Map<string, LimitRow>> => {
    const sorted = [...new Map(keys.map(([rule, subject]) => [limitKey(rule, subject), [rule, subject] as const])).values()]
      .sort((a, b) => (limitKey(...a) < limitKey(...b) ? -1 : 1));
    const out = new Map<string, LimitRow>();
    for (const [rule, subject] of sorted) out.set(limitKey(rule, subject), await lockLimit(tx, rule, subject, now));
    return out;
  };
  /** Lock the rows, then read the clock again. A time read before the wait can be older than the time that the previous holder wrote. */
  const lockLimitsAt = async (tx: Tx, begun: number, keys: [string, string][]) => {
    const rows = await lockLimits(tx, begun, keys);
    return { rows, now: Math.max(begun, await nowOf(tx)) };
  };
  const saveLimit = async (tx: Tx, rule: string, subject: string, e: Entry | undefined) => {
    if (!e) {
      await tx.query("DELETE FROM filedeck.rate_limits WHERE rule = $1 AND subject = $2", [rule, subject]);
      return;
    }
    await tx.query(`
      UPDATE filedeck.rate_limits SET window_start = GREATEST(window_start, $3), count = $4, times = $5::bigint[], streak = $6, blocked_until = $7, generation = $8
      WHERE rule = $1 AND subject = $2
    `, [rule, subject, e.times.at(-1) ?? 0, e.times.length, e.times, e.streak, e.streak > 0 ? e.until : null, e.gen]);
  };
  const nextGen = (previous: number, t: number) => () => Math.max(t, previous + 1);

  const tryPruneLock = async (tx: Tx, key: number): Promise<boolean> => {
    const { rows } = await tx.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock($1::bigint) AS ok", [key]);
    return rows[0]!.ok;
  };

  /** Keep the sign-in keys under the in-memory cap: forgotten keys first, then open keys with fewest failures, then the oldest blocked.
   *  `keep` lists rows locked and written by this transaction, because `FOR UPDATE SKIP LOCKED` does not skip the current transaction's own locks. */
  const pruneLimits = async (tx: Tx, now: number, keep: readonly (readonly [string, string])[] = []) => {
    const { rows } = await tx.query<{ n: string }>("SELECT count(*) AS n FROM filedeck.rate_limits WHERE rule = ANY($1::text[])", [SIGN_IN_RULES]);
    if (Number(rows[0]!.n) <= MAX_KEYS) return;
    // Two pruners that delete many rows in different orders can deadlock. One prunes, and the other skips: the next reserve prunes again.
    if (!await tryPruneLock(tx, LIMIT_PRUNE_LOCK)) return;
    // A reserve locks its two keys in sorted order. This delete skips the rows that a reserve holds, so it never waits for one and cannot deadlock.
    // MATERIALIZED: a plan that scans the subquery again would lock and delete more rows than the first scan picked.
    await tx.query(`
      WITH picked AS MATERIALIZED (
        SELECT rule, subject FROM filedeck.rate_limits WHERE rule = ANY($1::text[]) AND window_start + ${WINDOW_MS} <= $2
          AND (streak = 0 OR blocked_until IS NULL OR $2 >= blocked_until + ${WINDOW_MS})
        FOR UPDATE SKIP LOCKED)
      DELETE FROM filedeck.rate_limits WHERE (rule, subject) IN (SELECT rule, subject FROM picked)
    `, [SIGN_IN_RULES, now]);
    const { rows: [left] } = await tx.query<{ n: string }>("SELECT count(*) AS n FROM filedeck.rate_limits WHERE rule = ANY($1::text[])", [SIGN_IN_RULES]);
    const excess = Number(left!.n) - Math.floor(MAX_KEYS * 0.9);
    if (excess <= 0) return;
    const keepRules = keep.map(([rule]) => rule);
    const keepSubjects = keep.map(([, subject]) => subject);
    // Choose the victims without a lock, and then lock only those. The join checks all the values that the choice read again.
    // A reserve that blocked a victim after the choice changed its generation, so the join drops the row and the block stays.
    // Exclude `keep` explicitly because `FOR UPDATE SKIP LOCKED` ignores locks held by this same transaction.
    await tx.query(`
      WITH victims AS MATERIALIZED (
        SELECT rule, subject, window_start, generation, streak, blocked_until, cardinality(times) AS failures FROM filedeck.rate_limits
        WHERE rule = ANY($1::text[])
          AND NOT EXISTS (
            SELECT 1 FROM unnest($4::text[], $5::text[]) AS k(rule, subject)
            WHERE k.rule = rate_limits.rule AND k.subject = rate_limits.subject)
        ORDER BY (streak > 0 AND blocked_until > $2), cardinality(times), window_start LIMIT $3),
      picked AS MATERIALIZED (
        SELECT r.rule, r.subject FROM filedeck.rate_limits r
        JOIN victims v ON r.rule = v.rule AND r.subject = v.subject AND r.window_start = v.window_start AND r.generation = v.generation
          AND r.streak = v.streak AND r.blocked_until IS NOT DISTINCT FROM v.blocked_until AND cardinality(r.times) = v.failures
        FOR UPDATE OF r SKIP LOCKED)
      DELETE FROM filedeck.rate_limits d USING picked p WHERE d.rule = p.rule AND d.subject = p.subject
    `, [SIGN_IN_RULES, now, excess, keepRules, keepSubjects]);
  };

  const limitTransaction = <T>(run: (tx: Tx, now: number) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await checkPostgresAuthDurability(tx);
      return run(tx, await nowOf(tx));
    });

  const limits: HubAuthStore["limits"] = {
    async reserve(name, address, family: NameFamily) {
      const nameRule = family === "tailnet" ? "tailnet" : "name";
      const nameSubject = name.slice(0, 256);
      const addressSubject = addressKey(address);
      return limitTransaction(async (tx, begun): Promise<RateReservation> => {
        const { rows, now } = await lockLimitsAt(tx, begun, [[nameRule, nameSubject], ["address", addressSubject]]);
        const nameEntry = liveEntry(entryOf(rows.get(limitKey(nameRule, nameSubject))!), now);
        const addressEntry = liveEntry(entryOf(rows.get(limitKey("address", addressSubject))!), now);
        let wait = 0;
        for (const e of [nameEntry, addressEntry]) if (e && e.streak > 0) wait = Math.max(wait, e.until - now);
        if (wait > 0) {
          // Nothing is counted for a blocked attempt. Save the trimmed entries, so an empty row does not stay.
          await saveLimit(tx, nameRule, nameSubject, nameEntry);
          await saveLimit(tx, "address", addressSubject, addressEntry);
          return { ok: false, retryAfterMs: wait };
        }
        const previous = (r: LimitRow) => Number(r.generation);
        const named = recordFailure(nameEntry, now, nextGen(previous(rows.get(limitKey(nameRule, nameSubject))!), now));
        const addressed = recordFailure(addressEntry, now, nextGen(previous(rows.get(limitKey("address", addressSubject))!), now));
        await saveLimit(tx, nameRule, nameSubject, named.entry);
        await saveLimit(tx, "address", addressSubject, addressed.entry);
        const id = randomUUID();
        await tx.query(`
          INSERT INTO filedeck.rate_reservations (id, name_rule, name_subject, address_subject, name_generation, address_generation, expires_at,
            attempt_at, address_raised, address_until, address_previous_until)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        `, [id, nameRule, nameSubject, addressSubject, named.gen, addressed.gen, now + RESERVATION_MS, now, addressed.raised, addressed.until, addressed.previousUntil]);
        // A `succeed` holds its reservation row while it waits for the limit rows that this reserve holds. Skip the rows that it holds,
        // so this reserve never waits for a reservation row after it took limit rows. Waiting for one could deadlock (40P01).
        // Also exclude `id` explicitly: `FOR UPDATE SKIP LOCKED` does not skip rows locked by this transaction (and its expires_at is in the future).
        await tx.query(`
          WITH picked AS MATERIALIZED (SELECT id FROM filedeck.rate_reservations WHERE expires_at <= $1 AND id <> $2 FOR UPDATE SKIP LOCKED)
          DELETE FROM filedeck.rate_reservations WHERE id IN (SELECT id FROM picked)
        `, [now, id]);
        await pruneLimits(tx, now, [[nameRule, nameSubject], ["address", addressSubject]]);
        return { ok: true, id };
      });
    },

    async succeed(reservationId) {
      await limitTransaction(async (tx, begun) => {
        const { rows: [r] } = await tx.query<{
          name_rule: string; name_subject: string; address_subject: string; address_generation: string; attempt_at: string;
          address_raised: boolean; address_until: string; address_previous_until: string;
        }>("DELETE FROM filedeck.rate_reservations WHERE id = $1 RETURNING name_rule, name_subject, address_subject, address_generation, attempt_at, address_raised, address_until, address_previous_until", [reservationId]);
        // A repeated or expired reservation changes nothing.
        if (!r) return;
        const rows = await lockLimits(tx, begun, [[r.name_rule, r.name_subject], ["address", r.address_subject]]);
        // A good sign-in clears its name. The address keeps its count, except this attempt's own failure.
        await saveLimit(tx, r.name_rule, r.name_subject, undefined);
        const row = rows.get(limitKey("address", r.address_subject))!;
        const entry = entryOf(row);
        const own: Recorded = {
          raised: r.address_raised, gen: Number(r.address_generation), until: Number(r.address_until), previousUntil: Number(r.address_previous_until),
        };
        const empty = refundFailure(entry, Number(r.attempt_at), own);
        await saveLimit(tx, "address", r.address_subject, empty ? undefined : entry);
      });
    },

    async take(rule, subject) {
      const fixed = FIXED_RULES[rule];
      if (!fixed) throw new Error("Unknown rate rule");
      return limitTransaction(async (tx, begun) => {
        const row = await lockLimit(tx, rule, subject, begun);
        // Read the clock again, now that the row lock is held. A clock read before the wait can be older than the window start that
        // the previous holder wrote, and then the retry time would be longer than the window.
        const now = Math.max(begun, await nowOf(tx));
        let start = Number(row.window_start);
        let count = row.count!;
        if (now - start >= fixed.windowMs) {
          start = now;
          count = 0;
        }
        if (count >= fixed.limit) return { ok: false, retryAfterMs: start + fixed.windowMs - now } as const;
        await tx.query("UPDATE filedeck.rate_limits SET window_start = $3, count = $4 WHERE rule = $1 AND subject = $2", [rule, subject, start, count + 1]);
        // Bound the keys as the in-memory window does: drop ended windows, then the oldest.
        if (!await tryPruneLock(tx, TAKE_PRUNE_LOCK)) return { ok: true } as const;
        await tx.query(`
          WITH picked AS MATERIALIZED (
            SELECT rule, subject FROM filedeck.rate_limits WHERE rule = $1 AND window_start + $2 <= $3 FOR UPDATE SKIP LOCKED)
          DELETE FROM filedeck.rate_limits WHERE (rule, subject) IN (SELECT rule, subject FROM picked)
        `, [rule, fixed.windowMs, now]);
        // Choose the oldest keys without a lock, and lock only those. FOR UPDATE with OFFSET also locks the rows that the OFFSET skips,
        // and that would hold every live key until the commit, which waits for the synchronous standbys.
        await tx.query(`
          WITH victims AS MATERIALIZED (
            SELECT rule, subject, window_start FROM filedeck.rate_limits WHERE rule = $1 ORDER BY window_start DESC, subject OFFSET ${MAX_KEYS - 1}),
          picked AS MATERIALIZED (
            SELECT r.rule, r.subject FROM filedeck.rate_limits r JOIN victims v ON r.rule = v.rule AND r.subject = v.subject AND r.window_start = v.window_start
            FOR UPDATE OF r SKIP LOCKED)
          DELETE FROM filedeck.rate_limits d USING picked p WHERE d.rule = p.rule AND d.subject = p.subject
        `, [rule]);
        return { ok: true } as const;
      });
    },

    async checkToken(address) {
      const subject = addressKey(address);
      return limitTransaction(async (tx, now) => {
        const { rows } = await tx.query<LimitRow>(
          "SELECT rule, subject, times, streak, blocked_until, generation FROM filedeck.rate_limits WHERE rule = 'token' AND subject = $1", [subject]);
        const e = rows[0] && liveEntry(entryOf(rows[0]), now);
        const retryAfterMs = (e?.until ?? now) - now;
        return retryAfterMs > 0 ? { ok: false, retryAfterMs } as const : { ok: true } as const;
      });
    },

    async failToken(address) {
      const subject = addressKey(address);
      return limitTransaction(async (tx, begun) => {
        const { rows, now } = await lockLimitsAt(tx, begun, [["token", subject]]);
        const row = rows.get(limitKey("token", subject))!;
        const e = liveEntry(entryOf(row), now);
        const retryAfterMs = (e?.until ?? now) - now;
        if (retryAfterMs > 0) {
          await saveLimit(tx, "token", subject, e);
          return { ok: false, retryAfterMs } as const;
        }
        await saveLimit(tx, "token", subject, recordFailure(e, now, nextGen(Number(row.generation), now)).entry);
        await pruneLimits(tx, now, [["token", subject]]);
        return { ok: true } as const;
      });
    },
  };

  /* ----------------------------------------------------------------- changes */

  const changes: HubAuthStore["changes"] = {
    async read(reader, limit) {
      return read(async (tx) => {
        let { rows: [cursor] } = await tx.query<{ change_id: string }>("SELECT change_id FROM filedeck.auth_change_cursors WHERE reader = $1", [reader]);
        if (!cursor) {
          // A new reader has no stream that an old event could end. It starts at the newest change.
          await tx.query(`
            INSERT INTO filedeck.auth_change_cursors (reader, change_id) SELECT $1, coalesce(max(id), 0) FROM filedeck.auth_changes
            ON CONFLICT (reader) DO NOTHING
          `, [reader]);
          ({ rows: [cursor] } = await tx.query<{ change_id: string }>("SELECT change_id FROM filedeck.auth_change_cursors WHERE reader = $1", [reader]));
        }
        const { rows } = await tx.query<{ id: string; event: Record<string, unknown>; switch_id: string | null }>(
          "SELECT id, event, switch_id FROM filedeck.auth_changes WHERE id > $1 ORDER BY id LIMIT $2", [cursor!.change_id, Math.max(1, Math.min(limit, 1000))]);
        return rows.map(changeOf);
      });
    },
    async advance(reader, through) {
      // The cursor never moves back, so a repeated or late call changes nothing.
      await db.query(`
        INSERT INTO filedeck.auth_change_cursors (reader, change_id) VALUES ($1, $2)
        ON CONFLICT (reader) DO UPDATE SET change_id = greatest(filedeck.auth_change_cursors.change_id, excluded.change_id)
      `, [reader, through.toString()]);
    },
  };

  /* ---------------------------------------------------------------- identity */

  let hubIdCache: string | undefined;
  return {
    async hubId() {
      if (hubIdCache) return hubIdCache;
      hubIdCache = await db.transaction(async (tx) => {
        await checkPostgresAuthDurability(tx);
        await tx.query("INSERT INTO filedeck.hub_identity (id, hub_id) VALUES (1, $1) ON CONFLICT (id) DO NOTHING", [randomBytes(16).toString("hex")]);
        const { rows } = await tx.query<{ hub_id: string }>("SELECT hub_id FROM filedeck.hub_identity WHERE id = 1");
        return rows[0]!.hub_id;
      });
      return hubIdCache;
    },
    accounts, grants, links, tokens, sessions, challenges, limits, changes,
    switches: postgresRootSwitches(db, { idleMs, maxMs, maxSwitchMs: options.maxSwitchMs, isAdmin }),
    close: () => db.close(),
  };
}
