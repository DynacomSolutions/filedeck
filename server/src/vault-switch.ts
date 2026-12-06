import { SqliteWriteUnavailable, sqliteWriteUnavailable } from "./hub-store/sqlite-fence.ts";
import { DatabaseSync } from "node:sqlite";
import { createHash, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import type { StoreMethods } from "./hub-store/index.ts";
import { Vault, VaultKeyMismatch, type Owner, type PutOptions, type VaultEntryView, type VaultOptions } from "./vault.ts";

/**
 * Writer switch for the saved-password vault (docs/vault-switchover.md).
 *
 * During a rollout two hub pods run beside each other on one node and share the vault file. Only one of them may write at a time: the pod
 * that holds the writer role. The role is an exclusive lock on a lock file next to the vault (a SQLite transaction on its own tiny database:
 * the kernel drops it when the process dies, so a crash never leaves the role stuck, and it needs no native module).
 *
 *  - The first pod takes the role at start.
 *  - A pod that starts while another holds it only reads. Once its readiness probe has been answered with 200, it asks the holder over HTTP
 *    to hand over (`/internal/vault/handoff`). The holder releases the lock, the new pod takes it. Nothing is written in between.
 *  - A write on a pod without the role goes to the pod that has it (`/internal/vault/write`), so no write is refused while the role moves.
 *    If nobody has the role (a crash), the pod takes the free lock and writes itself.
 *  - On SIGTERM the old pod fails readiness and drains. At its end it releases the lock and tells the waiting pod to take it.
 *
 * Without a peer URL or without a persistent vault (a plain install, tests) there is nothing to share: the pod is always the writer.
 */

export type Maybe<T> = T | Promise<T>;

/** What the hub uses of the vault. `Vault` is one (always the writer); `VaultSwitch` is the other (a write may be forwarded and so return a promise). */
export interface VaultStore extends StoreMethods<Pick<Vault,
  "get" | "hasNode" | "list" | "countUnowned" | "put" | "touch" | "extend" | "forget" | "forgetPath" | "forgetAll" | "forgetUnowned"
>> {
  readonly persistent: boolean;
  readonly ttlMs: number;
  readonly maxMs: number;
}

export class VaultWriteFailed extends Error {
  constructor(what: string, why: string) {
    super(`vault: ${what} could not reach a writer (${why})`);
    this.name = "VaultWriteFailed";
  }
}

/** The writer answers a forwarded write with this status when it will not replace a row it cannot decrypt. 409 already means "not the writer". */
const KEY_MISMATCH_STATUS = 422;

const WRITES = ["put", "touch", "extend", "forget", "forgetPath", "forgetAll", "forgetUnowned"] as const;
type WriteMethod = (typeof WRITES)[number];
const isWrite = (m: unknown): m is WriteMethod => WRITES.includes(m as WriteMethod);

export const HANDOFF_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30] as const;
export type HandoffResult = "initial" | "handed_over" | "lock_free" | "refused" | "unreachable";
const RESULTS: HandoffResult[] = ["initial", "handed_over", "lock_free", "refused", "unreachable"];

/** How long a pod that handed the role over leaves the free lock to its successor. */
const YIELD_MS = 5000;
/** How long a write waits for a writer (a hand-over takes milliseconds; a crash waits for the lock only). */
const WRITE_WAIT_MS = 10_000;
/** How long a pod that asked for the role keeps asking before it leaves the rest to its next write and to the end of the old pod. */
const TAKEOVER_WAIT_MS = 15_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The exclusive lock, as a SQLite transaction that is never ended: `BEGIN EXCLUSIVE` on a database of its own, never waiting (busy means taken). */
class WriterLock {
  private db: DatabaseSync | undefined;
  constructor(private readonly file: string) {}
  get held(): boolean {
    return this.db !== undefined;
  }
  tryTake(): boolean {
    if (this.db) return true;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.file);
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("PRAGMA journal_mode = DELETE");
      db.exec("BEGIN EXCLUSIVE");
    } catch {
      try {
        db?.close();
      } catch {
        /* already closed */
      }
      return false;
    }
    this.db = db;
    return true;
  }
  release(): void {
    const db = this.db;
    this.db = undefined;
    if (!db) return;
    try {
      db.exec("ROLLBACK");
    } catch {
      /* the lock goes with the connection */
    }
    db.close();
  }
}

export interface SwitchOptions extends Omit<VaultOptions, "canWrite"> {
  /** How the other pods reach this one (http://pod-ip:port). Unset = no sharing, always the writer. */
  peerUrl?: string;
  /** a test replaces the clock of the hand-over seconds */
  clock?: () => number;
  log?: (msg: string) => void;
}

interface RoleFile {
  id: string;
  url: string;
}

export class VaultSwitch implements VaultStore {
  readonly vault: Vault;
  readonly persistent: boolean;
  readonly ttlMs: number;
  readonly maxMs: number;
  /** false: no peers to share with, the pod is always the writer */
  readonly managed: boolean;
  readonly id = randomUUID();
  private writer: boolean;
  private draining = false;
  private writesFenced = false;
  private closed = false;
  private readyAnswered = false;
  private taking: Promise<void> | undefined;
  /** the pod that took the role from this one: writes go there until the role file says otherwise */
  private successor: string | undefined;
  /** after letting go of the role this pod does not take it back before this time, so the pod it was meant for can take it */
  private yieldUntil = 0;
  private readonly lock: WriterLock | undefined;
  private readonly roleFile: string;
  private readonly nextFile: string;
  private readonly selfUrl: string | undefined;
  private readonly token: string | undefined;
  private readonly clock: () => number;
  private readonly log: (m: string) => void;
  private readonly handoffs = new Map<HandoffResult, number>(RESULTS.map((r) => [r, 0]));
  private readonly buckets = HANDOFF_BUCKETS.map(() => 0);
  private seconds = 0;
  private count = 0;
  private failedWrites = 0;
  private forwardedWrites = 0;

  private readonly access: SwitchOptions["access"];

  constructor(o: SwitchOptions = {}) {
    this.access = o.access;
    this.clock = o.clock ?? (() => performance.now());
    this.log = o.log ?? ((m) => console.log(m));
    const persistent = !!(o.secret !== undefined && o.file && o.file !== ":memory:");
    this.managed = persistent && !!o.peerUrl && !o.access?.readOnly;
    this.selfUrl = o.peerUrl?.replace(/\/+$/, "");
    this.roleFile = `${o.file}.writer.json`;
    this.nextFile = `${o.file}.next.json`;
    if (this.managed) {
      fs.mkdirSync(path.dirname(o.file!), { recursive: true, mode: 0o700 });
      this.lock = new WriterLock(`${o.file}.writer-lock`);
      // the peer token comes from the vault secret both pods share: no new secret, and nothing without the key can ask a pod to let go
      this.token = Buffer.from(hkdfSync("sha256", Buffer.from(o.secret!), "filedeck-vault", "peer auth v1", 32)).toString("hex");
      this.writer = this.lock.tryTake();
    } else this.writer = !o.access?.readOnly;
    this.vault = new Vault({ ...o, canWrite: () => this.writer && this.cutoverWritable() });
    this.persistent = this.vault.persistent;
    this.ttlMs = this.vault.ttlMs;
    this.maxMs = this.vault.maxMs;
    if (this.managed && this.writer) {
      this.writeRole();
      this.observe("initial", 0);
    }
  }

  private cutoverWritable(): boolean {
    return !this.access || (!this.access.readOnly && this.access.admission.allowsWrites());
  }

  get isWriter(): boolean {
    return this.writer && this.cutoverWritable();
  }

  /* ----------------------------------------------------------------- the role */

  /** Takes the role if the lock is free. Safe to call at any time; true when this pod is the writer. */
  tryAcquire(): boolean {
    if (!this.cutoverWritable()) return false;
    if (this.writer) return true;
    if (this.access) return this.access.admission.optional(() => this.takeWriterRole()) ?? false;
    return this.takeWriterRole();
  }

  private takeWriterRole(): boolean {
    if (!this.lock || this.closed || this.writesFenced || Date.now() < this.yieldUntil || !this.lock.tryTake()) return false;
    this.writer = true;
    this.successor = undefined;
    try {
      this.vault.becameWriter();
    } catch (e) {
      // a file that cannot be made current (a full disk): the role goes back, so another pod may try
      this.writer = false;
      this.lock.release();
      this.log(`vault: took the writer role but could not open the vault for writing (${(e as Error).message})`);
      return false;
    }
    this.writeRole();
    this.clearNext();
    return true;
  }

  /** Lets go of the role: the log is flushed into the file first, then the lock goes. Writes on this pod are forwarded from here on. */
  private release(): void {
    if (!this.writer) return;
    this.vault.becameFollower();
    this.writer = false;
    // Remove the role file while the lock is still held. After the release, a successor can publish its own address, and the removal would delete it.
    try {
      this.clearRole();
    } finally {
      this.lock?.release();
    }
    this.yieldUntil = Date.now() + YIELD_MS; // the pod that asked takes the free lock, not this one
  }

  /** The holder's answer to a pod that asks for the role (`/internal/vault/handoff`). */
  handoff(url: string): boolean {
    if (!this.cutoverWritable() || !this.writer || !this.managed) return false;
    this.release();
    this.successor = url;
    this.log(`vault: writer role handed to ${url}`);
    return true;
  }

  /** Asks for the role (after the readiness probe was answered, or when told to). Several calls make one attempt. */
  startTakeover(): Promise<void> {
    if (!this.cutoverWritable() || this.writer || !this.managed || this.closed) return Promise.resolve();
    return (this.taking ??= this.takeover().finally(() => (this.taking = undefined)));
  }

  private async takeover(): Promise<void> {
    const t0 = this.clock();
    const started = Date.now();
    this.writeNext();
    let result: HandoffResult = "lock_free";
    for (let attempt = 0; this.cutoverWritable() && !this.closed && Date.now() - started < TAKEOVER_WAIT_MS; attempt++) {
      if (this.tryAcquire()) {
        this.observe(result, (this.clock() - t0) / 1000);
        return;
      }
      const prev = this.readRole();
      if (prev && prev.id !== this.id && prev.url !== this.selfUrl) {
        try {
          const r = await this.peer(prev.url, "/internal/vault/handoff", { url: this.selfUrl });
          await r.body?.cancel().catch(() => undefined);
          if (r.ok) result = "handed_over";
          else this.handoffs.set("refused", this.handoffs.get("refused")! + 1);
        } catch {
          this.handoffs.set("unreachable", this.handoffs.get("unreachable")! + 1);
        }
        if (this.tryAcquire()) {
          this.observe(result, (this.clock() - t0) / 1000);
          return;
        }
      }
      // The holder is alive and has not let go yet: look again, for a while. Then this pod stays a follower: its writes are forwarded, and the old
      // pod hands the role over when it drains (the `next` file is still there).
      await sleep(Math.min(25 * 2 ** attempt, 1000));
    }
    if (!this.writer && !this.closed) this.log("vault: the writer role was not handed over yet; this pod forwards its writes and takes the role as soon as the lock is free");
  }

  /** The readiness answer was 200: from here this pod may ask for the role. */
  readyServed(): void {
    if (this.readyAnswered) return;
    this.readyAnswered = true;
    void this.startTakeover();
  }

  /** Readiness: not draining, and the vault answers a real read without writing. */
  get isDraining(): boolean {
    return this.draining;
  }

  warm(): boolean {
    if (this.draining || this.closed) return false;
    try {
      this.vault.probe();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * SIGTERM: readiness fails from now on. When a ready pod is waiting for the role (its `next` file), the role goes to it now: the listener of this
   * pod is closed from here on, so it could not ask any more, and the writes of the two pods must not wait for the end of the drain. With nobody
   * waiting the role stays here until the work in flight is done (`close`).
   */
  drain(): void {
    this.draining = true;
    if (!this.writer || !this.managed) return;
    const next = this.readNext();
    if (!next || next.id === this.id) return;
    this.handoff(next.url);
    void this.peer(next.url, "/internal/vault/take", {}, 1500).then((r) => r.body?.cancel()).catch(() => undefined);
  }

  /** End of the drain: flush, let go of the role, tell the waiting pod to take it, close the file. */
  async close(): Promise<void> {
    const wasWriter = this.writer;
    this.release();
    this.closed = true;
    if (wasWriter && this.managed) {
      const next = this.readNext(); // the role file is gone already: release() removed it under the lock
      if (next && next.id !== this.id) {
        try {
          const r = await this.peer(next.url, "/internal/vault/take", {}, 1500);
          await r.body?.cancel().catch(() => undefined);
        } catch {
          /* the waiting pod looks again by itself */
        }
      }
    }
    this.vault.close();
  }

  /* ------------------------------------------------------------------ writes */

  fenceWrites(): void {
    this.writesFenced = true;
    this.vault.fenceWrites();
  }

  private assertWritable(m: WriteMethod): void {
    if (this.writesFenced) throw new VaultWriteFailed(m, "hub is shutting down; retry");
  }

  private local(m: WriteMethod, args: unknown[]): unknown {
    return (this.vault[m] as (...a: unknown[]) => unknown)(...args);
  }

  /** The write of a peer that forwarded it here. 409 when this pod cannot take the role either, so the caller looks again. */
  applyForwarded(m: WriteMethod, args: unknown[]): { ok: true; result: unknown } | { ok: false } {
    this.assertWritable(m);
    if (!this.cutoverWritable()) throw new SqliteWriteUnavailable();
    if (!this.writer && !this.tryAcquire()) return { ok: false };
    return { ok: true, result: this.local(m, args.map((a) => (a === null ? undefined : a))) };
  }

  private run<T>(m: WriteMethod, args: unknown[]): Maybe<T> {
    this.assertWritable(m);
    if (!this.cutoverWritable()) throw new SqliteWriteUnavailable();
    if (this.writer) return this.guarded(() => this.local(m, args) as T);
    return this.forward<T>(m, args);
  }

  private async forward<T>(m: WriteMethod, args: unknown[]): Promise<T> {
    let why = "no writer";
    let refused: VaultKeyMismatch | undefined;
    const until = Date.now() + WRITE_WAIT_MS;
    for (let i = 0; Date.now() < until; i++) {
      this.assertWritable(m);
      if (!this.cutoverWritable()) throw new SqliteWriteUnavailable();
      if (this.writer) return this.guarded(() => this.local(m, args) as T);
      if (this.tryAcquire()) continue;
      const role = this.readRole();
      const to = role && role.id !== this.id ? role.url : this.successor;
      if (to && to !== this.selfUrl) {
        try {
          const r = await this.peer(to, "/internal/vault/write", { m, args });
          if (r.ok) {
            this.forwardedWrites++;
            return ((await r.json()) as { result: T }).result;
          }
          if (r.status === KEY_MISMATCH_STATUS) {
            // The writer refused to replace a row it cannot decrypt. That is its answer, as it is on this pod: the same error, counted the same way.
            const b = (await r.json().catch(() => null)) as { code?: unknown; rowId?: unknown } | null;
            await r.body?.cancel().catch(() => undefined);
            if (b?.code === "VaultKeyMismatch") {
              refused = new VaultKeyMismatch(typeof b.rowId === "string" ? b.rowId : undefined);
              break;
            }
            why = `status ${r.status}`;
            break;
          }
          await r.body?.cancel().catch(() => undefined);
          if (r.status !== 409) {
            why = `status ${r.status}`;
            break; // the writer failed to do it: that is its answer, not a hand-over in progress
          }
          why = "writer moved";
        } catch (e) {
          why = (e as Error).message;
        }
      }
      await sleep(Math.min(5 * (i + 1), 100));
    }
    this.failedWrites++;
    if (refused) throw refused;
    throw new VaultWriteFailed(m, why);
  }

  /** A write on this pod that fails (a full disk, a locked file) is counted. */
  private guarded<T>(f: () => T): T {
    try {
      return f();
    } catch (e) {
      this.failedWrites++;
      throw e;
    }
  }

  private sync<T>(m: WriteMethod, args: unknown[]): Maybe<T> {
    return this.run<T>(m, args);
  }

  put(node: string, p: string, password: string, o?: PutOptions) {
    return this.sync<VaultEntryView>("put", [node, p, password, o]);
  }
  touch(id: string) {
    return this.sync<void>("touch", [id]);
  }
  extend(id: string, owner?: Owner) {
    return this.sync<VaultEntryView | undefined>("extend", [id, owner]);
  }
  forget(id: string, owner?: Owner, ifCreated?: number) {
    return this.sync<boolean>("forget", [id, owner, ifCreated]);
  }
  forgetPath(node: string, p: string, owner?: Owner) {
    return this.sync<number>("forgetPath", [node, p, owner]);
  }
  forgetAll(owner?: Owner) {
    return this.sync<number>("forgetAll", [owner]);
  }
  forgetUnowned() {
    return this.sync<number>("forgetUnowned", []);
  }

  /* ------------------------------------------------------------------- reads */

  get(node: string, p: string, fid?: string, touch = true, owner?: Owner) {
    if (this.writer) return this.vault.get(node, p, fid, touch, owner);
    const r = this.vault.get(node, p, fid, false, owner);
    if (r && touch && this.cutoverWritable()) void Promise.resolve().then(() => this.touch(r.id)).catch(() => undefined); // counted in the failed writes
    return r;
  }
  hasNode(node: string, owner?: Owner) {
    return this.vault.hasNode(node, owner);
  }
  list(owner?: Owner) {
    return this.vault.list(owner);
  }
  countUnowned() {
    return this.vault.countUnowned();
  }

  /* ------------------------------------------------------------------- files */

  private writeJson(file: string, v: RoleFile) {
    const tmp = `${file}.${process.pid}.${this.id}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  private readJson(file: string): RoleFile | undefined {
    try {
      const v = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<RoleFile>;
      return typeof v.id === "string" && typeof v.url === "string" ? { id: v.id, url: v.url } : undefined;
    } catch {
      return undefined;
    }
  }
  private writeRole() {
    if (this.selfUrl) this.writeJson(this.roleFile, { id: this.id, url: this.selfUrl });
  }
  private readRole() {
    return this.readJson(this.roleFile);
  }
  private clearRole() {
    if (this.readRole()?.id === this.id) fs.rmSync(this.roleFile, { force: true });
  }
  private writeNext() {
    if (this.selfUrl) this.writeJson(this.nextFile, { id: this.id, url: this.selfUrl });
  }
  private readNext() {
    return this.readJson(this.nextFile);
  }
  private clearNext() {
    if (this.readNext()?.id === this.id) fs.rmSync(this.nextFile, { force: true });
  }

  /* -------------------------------------------------------------------- peers */

  private peer(base: string, route: string, body: unknown, timeoutMs = 3000): Promise<Response> {
    return fetch(base + route, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  /** True when the request carries this vault's peer token. */
  authorised(header: string | undefined): boolean {
    if (!this.token) return false;
    const m = /^Bearer (.+)$/.exec(header ?? "");
    if (!m) return false;
    const h = (s: string) => createHash("sha256").update(s).digest();
    return timingSafeEqual(h(m[1]!), h(this.token));
  }

  /* ------------------------------------------------------------------ metrics */

  private observe(result: HandoffResult, seconds: number) {
    this.handoffs.set(result, this.handoffs.get(result)! + 1);
    HANDOFF_BUCKETS.forEach((le, i) => {
      if (seconds <= le) this.buckets[i]!++;
    });
    this.seconds += seconds;
    this.count++;
  }

  metricLines(): string[] {
    const g = (name: string, help: string, v: number) => [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${v}`];
    const c = (name: string, help: string, v: number) => [`# HELP ${name} ${help}`, `# TYPE ${name} counter`, `${name} ${v}`];
    return [
      ...g("filedeck_vault_persistent", "1 when the vault is a file shared by the pods of a rollout (the writer switch is on)", this.managed ? 1 : 0),
      ...g("filedeck_vault_writer", "1 on the pod that holds the vault writer role", this.writer ? 1 : 0),
      "# HELP filedeck_vault_handoff_total Writer role changes and attempts, by result (initial, handed_over, lock_free, refused, unreachable)",
      "# TYPE filedeck_vault_handoff_total counter",
      ...RESULTS.map((r) => `filedeck_vault_handoff_total{result="${r}"} ${this.handoffs.get(r)}`),
      "# HELP filedeck_vault_handoff_seconds Seconds from asking for the writer role to holding it",
      "# TYPE filedeck_vault_handoff_seconds histogram",
      ...HANDOFF_BUCKETS.map((le, i) => `filedeck_vault_handoff_seconds_bucket{le="${le}"} ${this.buckets[i]}`),
      `filedeck_vault_handoff_seconds_bucket{le="+Inf"} ${this.count}`,
      `filedeck_vault_handoff_seconds_sum ${this.seconds}`,
      `filedeck_vault_handoff_seconds_count ${this.count}`,
      ...c("filedeck_vault_write_failed_total", "Vault writes that failed or found no writer", this.failedWrites),
      ...c("filedeck_vault_writes_forwarded_total", "Vault writes that this pod sent to the writer pod", this.forwardedWrites),
    ];
  }
}

export { registerReadyz } from "./hub-ready.ts";

/**
 * The three peer calls, on the metrics listener only (it is not in the public route). Each needs the peer token, which comes from the vault key
 * that both pods share, and a call that went through a proxy (a forwarded-for header) is a client, not a pod.
 */
export function registerPeerRoutes(app: Hono, sw: VaultSwitch) {
  const peer = (c: { req: { header(n: string): string | undefined } }) => !c.req.header("x-forwarded-for") && !c.req.header("forwarded") && sw.authorised(c.req.header("authorization"));
  app.post("/internal/vault/handoff", async (c) => {
    if (!peer(c)) return c.notFound();
    const b = (await c.req.json().catch(() => null)) as { url?: unknown } | null;
    if (!b || typeof b.url !== "string") return c.json({ error: "url required" }, 400);
    return sw.handoff(b.url) ? c.json({ released: true }) : c.json({ released: false }, 409);
  });
  app.post("/internal/vault/take", (c) => {
    if (!peer(c)) return c.notFound();
    return c.json({ writer: sw.tryAcquire() });
  });
  app.post("/internal/vault/write", async (c) => {
    if (!peer(c)) return c.notFound();
    const b = (await c.req.json().catch(() => null)) as { m?: unknown; args?: unknown } | null;
    if (!b || !isWrite(b.m) || !Array.isArray(b.args)) return c.json({ error: "bad write" }, 400);
    try {
      const r = sw.applyForwarded(b.m, b.args);
      return r.ok ? c.json({ result: r.result ?? null }) : c.json({ error: "not the writer" }, 409);
    } catch (e) {
      if (e instanceof SqliteWriteUnavailable) return sqliteWriteUnavailable();
      if (e instanceof VaultKeyMismatch) return c.json({ code: "VaultKeyMismatch", rowId: e.rowId ?? null, error: e.message }, KEY_MISMATCH_STATUS);
      return c.json({ error: (e as Error).message }, 500);
    }
  });
}
