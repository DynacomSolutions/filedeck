import { publicId, sessionKey, type SessionEnd, type SessionInfo, type SessionRecord, type SignInHow } from "../auth/sessions.ts";
import type { NameFamily } from "../auth/limiter.ts";
import type { AccountKind, Link } from "../auth/tailnet-links.ts";
import type { SourceAccess } from "../auth/source-grants.ts";
import type { Identity } from "../auth/identity.ts";
import type { AccountRecord } from "../auth/store.ts";
import type { AccountChangeResult, AccountMutation, AuthChange, HubAuthStore, SignInProof, ValidatedSession } from "./auth.ts";
import { createPostgresAuthStore, type PostgresAuthOptions } from "./postgres-auth-store.ts";
import { checkPostgresAuthDurability, type PostgresDatabase } from "./postgres.ts";

export type PostgresAuthLimits = {
  check(name: string, ip: string, family?: NameFamily): Promise<{ ok: true } | { ok: false; retryAfterMs: number }>;
  reserve(name: string, ip: string, family?: NameFamily): Promise<{ ok: true; succeed(): Promise<void> } | { ok: false; retryAfterMs: number }>;
  checkToken(ip: string): Promise<{ ok: true } | { ok: false; retryAfterMs: number }>;
  failToken(ip: string): Promise<{ ok: true } | { ok: false; retryAfterMs: number }>;
  takeChallenge(subject: string): Promise<{ ok: true } | { ok: false; retryAfterMs: number }>;
};

export interface PostgresAuthAdapter {
  store: HubAuthStore;
  db: {
    hubId: () => Promise<string>;
    optionalWrite(run: () => void | Promise<void>): void;
    close(): Promise<void> | void;
  };
  accounts: {
    get(name: string): Promise<AccountRecord | undefined>;
    list(): Promise<AccountRecord[]>;
    keys(name: string): Promise<string[]>;
    identity(kind: "virt", name: string): Promise<Identity | undefined>;
    bootstrapUsed(): Promise<boolean>;
    epochOf(kind: AccountKind, name: string): Promise<number>;
    mutate(callerSessionKey: string, change: AccountMutation): Promise<AccountChangeResult>;
    bootstrap(name: string, passwordHash: string): Promise<"created" | "used" | "conflict">;
    runAsBinding(name: string, node: string, epoch: number): Promise<string | null | undefined>;
    bindRunAs(name: string, node: string, epoch: number, attestation: string): Promise<string | undefined>;
  };
  sessions: {
    issue(proof: SignInProof, address?: string, how?: SignInHow): Promise<string | undefined>;
    lookup(raw: string, opts?: { touch?: boolean }): Promise<ValidatedSession | undefined>;
    recordOf(key: string): Promise<SessionRecord | undefined>;
    touch(raw: string): Promise<boolean>;
    peek(key: string): Promise<boolean>;
    state(key: string): Promise<{ state: "valid" | "idle"; until: number } | { state: "gone" }>;
    tailnetOf(key: string): Promise<{ record: SessionRecord; address?: string } | undefined>;
    list(): Promise<SessionInfo[]>;
    count(kind: AccountKind, name: string): Promise<number>;
    endsAt(key: string): Promise<number | undefined>;
    endById(id: string): Promise<boolean>;
    endKey(key: string): Promise<void>;
    endAll(kind: AccountKind, name: string): Promise<void>;
    destroy(raw: string): Promise<void>;
    keyOf(raw: string): string;
    publicId(key: string): string;
    asRootOf(key: string): Promise<number | undefined>;
    setAsRoot(raw: string, until: number | null): Promise<boolean>;
    liveAsRootEnds(name: string): Promise<number[]>;
    onEnd(fn: (e: SessionEnd) => void): void;
    emitEnd(e: SessionEnd): void;
  };
  challenges: {
    issue(name: string, address: string): Promise<Buffer>;
    take(name: string, challenge: Buffer): Promise<boolean>;
  };
  limiter: PostgresAuthLimits;
  links: {
    owner(subject: string): Promise<{ kind: AccountKind; name: string } | undefined>;
    forAccount(kind: AccountKind, name: string): Promise<Link[]>;
    accounts(kind: AccountKind): Promise<string[]>;
    counts(kind: AccountKind, name: string, mode: "socket" | "headers" | null): Promise<boolean>;
  };
  sourceGrants: {
    get(source: string, kind: AccountKind, name: string): Promise<SourceAccess | undefined>;
    forAccount(kind: AccountKind, name: string): Promise<Record<string, SourceAccess>>;
    accounts(kind: AccountKind): Promise<string[]>;
  };
  handoffNonces: {
    consume(jti: string, expiresAt: number): Promise<boolean>;
  };
  changes: HubAuthStore["changes"];
  switches: HubAuthStore["switches"];
  applyChange(change: AuthChange): void;
}

export function createPostgresAuthAdapter(
  pgDb: PostgresDatabase,
  options: PostgresAuthOptions,
  canWrite: () => boolean = () => true,
): PostgresAuthAdapter {
  const store = createPostgresAuthStore(pgDb, options);
  const listeners: ((e: SessionEnd) => void)[] = [];
  const emitEnd = (e: SessionEnd) => {
    for (const fn of listeners) {
      try {
        fn(e);
      } catch {
        /* one listener failure must not stop others */
      }
    }
  };

  const accounts: PostgresAuthAdapter["accounts"] = {
    get: async (name) => await store.accounts.get(name),
    list: async () => await store.accounts.list(),
    keys: async (name) => await store.accounts.keys(name),
    identity: async (kind, name) => await store.accounts.identity(kind, name),
    bootstrapUsed: async () => await store.accounts.bootstrapUsed(),
    epochOf: async (kind, name) => (await store.accounts.epochOf(kind, name)) ?? 0,
    mutate: (callerSessionKey, change) => store.accounts.mutate(callerSessionKey, change),
    bootstrap: (name, passwordHash) => store.accounts.bootstrap(name, passwordHash),
    async runAsBinding(name, node, epoch) {
      return pgDb.transaction(async (tx) => {
        await checkPostgresAuthDurability(tx);
        const { rows } = await tx.query<{ attestation: string | null }>(`
          SELECT binding.attestation FROM filedeck.accounts a
          LEFT JOIN filedeck.account_run_as binding
            ON binding.name = a.name AND binding.node = $1 AND binding.epoch = a.epoch
          WHERE a.name = $2 AND a.epoch = $3
        `, [node, name, epoch]);
        return rows[0]?.attestation;
      });
    },
    async bindRunAs(name, node, epoch, attestation) {
      return pgDb.transaction(async (tx) => {
        await checkPostgresAuthDurability(tx);
        await tx.query(`
          INSERT INTO filedeck.account_run_as (name, node, epoch, attestation)
          SELECT name, $1, epoch, $2 FROM filedeck.accounts WHERE name = $3 AND epoch = $4
          ON CONFLICT (name, node) DO UPDATE SET epoch = excluded.epoch, attestation = excluded.attestation
          WHERE filedeck.account_run_as.epoch < excluded.epoch
        `, [node, attestation, name, epoch]);
        const { rows } = await tx.query<{ attestation: string | null }>(`
          SELECT binding.attestation FROM filedeck.accounts a
          LEFT JOIN filedeck.account_run_as binding
            ON binding.name = a.name AND binding.node = $1 AND binding.epoch = a.epoch
          WHERE a.name = $2 AND a.epoch = $3
        `, [node, name, epoch]);
        return rows[0]?.attestation ?? undefined;
      });
    },
  };

  const sessions: PostgresAuthAdapter["sessions"] = {
    issue: (proof, address, how) => store.sessions.issue(proof, address, how),
    lookup: (raw, opts) => store.sessions.lookup(raw, { touch: opts?.touch ?? true }),
    recordOf: (key) => store.sessions.recordOf(key),
    touch: (raw) => store.sessions.touch(raw),
    peek: async (key) => await store.sessions.peek(key),
    state: async (key) => await store.sessions.state(key),
    tailnetOf: async (key) => await store.sessions.tailnetOf(key),
    list: async () => await store.sessions.list(),
    count: async (kind, name) => await store.sessions.count(kind, name),
    endsAt: async (key) => await store.sessions.endsAt(key),
    endById: async (id) => await store.sessions.endById(id),
    async endKey(key) {
      await store.sessions.endKey(key);
      emitEnd({ key });
    },
    async endAll(kind, name) {
      await store.sessions.endAll(kind, name);
      emitEnd({ kind, name });
    },
    async destroy(raw) {
      const key = sessionKey(raw);
      await store.sessions.endKey(key);
      emitEnd({ key });
    },
    keyOf: sessionKey,
    publicId,
    async asRootOf(key) {
      return (await store.switches.active(key))?.asRootUntil;
    },
    async setAsRoot(raw, until) {
      const key = sessionKey(raw);
      if (until === null) {
        const cur = await store.switches.active(key);
        if (!cur) return false;
        const cleared = await store.switches.clear(key, cur.switchId);
        if (cleared) emitEnd({ key, asRoot: true });
        return cleared;
      }
      const id = await store.switches.allocate(key, until);
      if (id === undefined) return false;
      emitEnd({ key, asRoot: true });
      return true;
    },
    async liveAsRootEnds(name) {
      return pgDb.transaction(async (tx) => {
        await checkPostgresAuthDurability(tx);
        const { rows } = await tx.query<{ as_root_until: string }>(`
          SELECT as_root_until FROM filedeck.sessions
          WHERE kind = 'sys' AND name = $1 AND root_switch_id IS NOT NULL
            AND as_root_until > floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint
        `, [name]);
        return rows.map((r) => Number(r.as_root_until));
      });
    },
    onEnd: (fn) => { listeners.push(fn); },
    emitEnd,
  };

  const challenges: PostgresAuthAdapter["challenges"] = {
    issue: (name, address) => store.challenges.issue(name, address),
    take: (name, challenge) => store.challenges.consume(name, challenge),
  };

  const limiter: PostgresAuthLimits = {
    // Postgres reserve() performs the atomic check-and-count in one transaction.
    check: async () => ({ ok: true }),
    async reserve(name, ip, family = "name") {
      const res = await store.limits.reserve(name, ip, family);
      if (!res.ok) return res;
      return { ok: true, succeed: () => store.limits.succeed(res.id) };
    },
    checkToken: (ip) => store.limits.checkToken(ip),
    failToken: (ip) => store.limits.failToken(ip),
    takeChallenge: (subject) => store.limits.take("challenge", subject),
  };

  const handoffNonces: PostgresAuthAdapter["handoffNonces"] = {
    async consume(jti, expiresAt) {
      if (!canWrite()) return false;
      return pgDb.transaction(async (tx) => {
        await checkPostgresAuthDurability(tx);
        await tx.query(
          "DELETE FROM filedeck.tailnet_handoff_nonces WHERE expires_at <= floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint",
        );
        const { rowCount } = await tx.query(
          "INSERT INTO filedeck.tailnet_handoff_nonces (jti, expires_at) VALUES ($1, $2) ON CONFLICT (jti) DO NOTHING",
          [jti, expiresAt],
        );
        return rowCount === 1;
      });
    },
  };

  const db: PostgresAuthAdapter["db"] = {
    hubId: () => store.hubId(),
    optionalWrite(run) {
      if (!canWrite()) return;
      void Promise.resolve().then(run).catch(() => undefined);
    },
    close: () => undefined, // pgDb lifecycle is owned by createHub
  };

  return {
    store,
    db,
    accounts,
    sessions,
    challenges,
    limiter,
    links: {
      owner: async (subject) => await store.links.owner(subject),
      forAccount: async (kind, name) => await store.links.forAccount(kind, name),
      accounts: async (kind) => await store.links.accounts(kind),
      counts: async (kind, name, mode) => await store.links.counts(kind, name, mode),
    },
    sourceGrants: {
      get: async (source, kind, name) => await store.grants.get(source, kind, name),
      forAccount: async (kind, name) => await store.grants.forAccount(kind, name),
      accounts: async (kind) => await store.grants.accounts(kind),
    },
    handoffNonces,
    changes: store.changes,
    switches: store.switches,
    applyChange(change) {
      emitEnd(change.end);
    },
  };
}
