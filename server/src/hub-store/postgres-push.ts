import { randomUUID } from "node:crypto";
import type { HubPushStore } from "./push.ts";
import type { WriteGate } from "./jobs.ts";
import { SqliteWriteUnavailable } from "./sqlite-fence.ts";
import type { PostgresCallLimits, PostgresDatabase } from "./postgres.ts";
import { makeVapidKeys, type VapidKeys } from "../push/webpush.ts";
import type { PushSub } from "../push/store.ts";

/** The database clock in milliseconds. Hub clocks may differ, so every claim lease comes from the database. A subscription keeps the hub clock, as job times do. */
const DB_NOW = "(floor(extract(epoch FROM clock_timestamp()) * 1000))::bigint";
/** sent and expired claims are kept this long: well past the 24 h a job end is looked back on */
const CLAIM_KEEP_MS = 2 * 86_400_000;

type SubRow = { endpoint: string; p256dh: string; auth: string; owner: string; session: string | null; until: string | null; created: string };

/** Default per-call server-side limits for push store statements. */
const PUSH_CALL_LIMITS: PostgresCallLimits = { statementMs: 8000, lockMs: 3000 };

/**
 * Web Push in Postgres, shared by every hub. One key pair, one subscription row per browser endpoint, and one `push_sent` row per delivery key.
 * The first hub to insert a delivery key holds a lease on it. It sends, then marks the key as sent. A hub that dies during the send leaves
 * a claim that expires, and another hub sends again. A crash between the push service accepting a push and the mark can send it twice.
 */
export class PostgresPushStore implements HubPushStore {
  private readonly limits: PostgresCallLimits;

  constructor(private readonly db: PostgresDatabase, private readonly gate?: WriteGate, private readonly now: () => number = Date.now, limits: PostgresCallLimits = PUSH_CALL_LIMITS) {
    this.limits = limits;
  }

  private write(): void {
    if (this.gate && !this.gate.allowsWrites()) throw new SqliteWriteUnavailable();
  }

  async keysIfPresent(): Promise<VapidKeys | undefined> {
    const { rows: [r] } = await this.db.query<{ public: string; private: string }>("SELECT public, private FROM filedeck.push_vapid WHERE id = 1", undefined, this.limits);
    return r && { publicKey: r.public, privateKey: r.private };
  }

  /** The key pair, made on first use. A pair that another hub wrote first wins, so every hub signs with the same key. */
  async keys(): Promise<VapidKeys> {
    const found = await this.keysIfPresent();
    if (found) return found;
    this.write();
    const made = makeVapidKeys();
    await this.db.query("INSERT INTO filedeck.push_vapid (id, public, private) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING", [made.publicKey, made.privateKey], this.limits);
    return (await this.keysIfPresent())!;
  }

  async add(s: Omit<PushSub, "created" | "until">): Promise<void> {
    this.write();
    await this.db.query(`
      INSERT INTO filedeck.push_subs (endpoint, p256dh, auth, owner, session, until, created)
      VALUES ($1, $2, $3, $4, $5, NULL, $6)
      ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, session = excluded.session, until = NULL,
        created = CASE WHEN push_subs.owner = excluded.owner THEN push_subs.created ELSE excluded.created END, owner = excluded.owner
    `, [s.endpoint, s.p256dh, s.auth, s.owner, s.session, this.now()], this.limits);
  }

  private async count(sql: string, values: unknown[]): Promise<number> {
    this.write();
    return (await this.db.query(sql, values, this.limits)).rowCount ?? 0;
  }

  detach(session: string, until: number): Promise<number> {
    return this.count("UPDATE filedeck.push_subs SET session = NULL, until = $2 WHERE session = $1", [session, until]);
  }

  async owners(): Promise<string[]> {
    const { rows } = await this.db.query<{ owner: string }>("SELECT DISTINCT owner FROM filedeck.push_subs", undefined, this.limits);
    return rows.map((r) => r.owner);
  }

  async of(owner: string): Promise<PushSub[]> {
    const { rows } = await this.db.query<SubRow>(
      "SELECT endpoint, p256dh, auth, owner, session, until, created FROM filedeck.push_subs WHERE owner = $1 ORDER BY created, endpoint", [owner], this.limits);
    return rows.map((r) => ({ ...r, until: r.until === null ? null : Number(r.until), created: Number(r.created) }));
  }

  remove(endpoint: string, owner: string): Promise<number> {
    return this.count("DELETE FROM filedeck.push_subs WHERE endpoint = $1 AND owner = $2", [endpoint, owner]);
  }
  drop(endpoint: string): Promise<number> {
    return this.count("DELETE FROM filedeck.push_subs WHERE endpoint = $1", [endpoint]);
  }
  removeSession(session: string): Promise<number> {
    return this.count("DELETE FROM filedeck.push_subs WHERE session = $1", [session]);
  }
  removeOwner(owner: string): Promise<number> {
    return this.count("DELETE FROM filedeck.push_subs WHERE owner = $1", [owner]);
  }

  /**
   * One statement decides. A new key inserts our claim. An existing claim that expired moves to us. A sent key, or a live claim of another hub,
   * leaves the row as it is and returns nothing.
   */
  async claimSend(key: string, leaseMs: number): Promise<string | undefined> {
    this.write();
    const claim = randomUUID();
    const { rows: [r] } = await this.db.query<{ claim: string }>(`
      INSERT INTO filedeck.push_sent (key, claim, claim_until) VALUES ($1, $2, ${DB_NOW} + $3)
      ON CONFLICT (key) DO UPDATE SET claim = excluded.claim, claim_until = excluded.claim_until
        WHERE push_sent.claim IS NOT NULL AND push_sent.claim_until < ${DB_NOW}
      RETURNING claim
    `, [key, claim, leaseMs], this.limits);
    return r?.claim;
  }

  async markSent(key: string, claim: string): Promise<boolean> {
    this.write();
    return (await this.db.query(
      `UPDATE filedeck.push_sent SET claim = NULL, claim_until = NULL, at = ${DB_NOW} WHERE key = $1 AND claim = $2`, [key, claim], this.limits)).rowCount === 1;
  }

  async releaseSend(key: string, claim: string): Promise<boolean> {
    this.write();
    return (await this.db.query("DELETE FROM filedeck.push_sent WHERE key = $1 AND claim = $2", [key, claim], this.limits)).rowCount === 1;
  }

  async prune(): Promise<void> {
    this.write();
    await this.db.query(
      `DELETE FROM filedeck.push_sent WHERE coalesce(at, claim_until) < ${DB_NOW} - $1`, [CLAIM_KEEP_MS], this.limits);
  }

  /** The pool belongs to the hub, which closes it once. */
  close(): void {}
}
