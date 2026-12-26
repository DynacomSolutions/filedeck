import type { FsState } from "../events/pressure.ts";
import { STATUS_TIMEOUT_MS, type NodeStatus } from "../node-status-types.ts";
import type { Psi } from "../pressure/types.ts";
import type { SizeStore } from "../size-store.ts";
import { HUB_QUERY_MS } from "./postgres-jobs.ts";
import type { PostgresDatabase } from "./postgres.ts";

export interface LiveSnapshot {
  status: NodeStatus;
  sizes: Awaited<ReturnType<SizeStore["liveSummary"]>>;
  jobs: { running: number; queued: number };
  pressure: { io: Psi | null; filesystems: Omit<FsState, "thresholds">[] };
}

export type NodeSample = { node: string } & (
  | { state: "available"; snapshot: LiveSnapshot }
  | { state: "unavailable" | "unsupported"; snapshot: null }
);
export type LiveRow = NodeSample & { observedAt: number; updatedAt: number; stale: boolean };

export interface LiveStore {
  /** The start time also fences a late response from an earlier poll. */
  claim(intervalMs: number): Promise<number | undefined>;
  publish(at: number, batch: NodeSample[]): Promise<boolean>;
  read(nodes: string[], maxAgeMs: number): Promise<LiveRow[]>;
}

/** One process in SQLite mode. Live data has no replay or restart requirement. */
export class MemoryLiveStore implements LiveStore {
  private started?: number;
  private rows = new Map<string, LiveRow>();

  constructor(private now = Date.now) {}

  async claim(intervalMs: number) {
    const at = this.now();
    if (this.started !== undefined && at - this.started < intervalMs) return;
    return this.started = at;
  }

  async publish(observedAt: number, batch: NodeSample[]) {
    if (this.started !== observedAt) return false;
    const updatedAt = this.now();
    this.rows = new Map(batch.map((sample) => [sample.node, { ...sample, observedAt, updatedAt, stale: false }]));
    return true;
  }

  async read(nodes: string[], maxAgeMs: number) {
    const now = this.now();
    return nodes.flatMap((node) => {
      const row = this.rows.get(node);
      return row ? [{ ...row, stale: now - row.updatedAt > maxAgeMs }] : [];
    });
  }
}

const limits = { statementMs: HUB_QUERY_MS, lockMs: STATUS_TIMEOUT_MS };
const millis = "floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint";

/** The database clock, including the age test, avoids assumptions about replica clocks. */
export class PostgresLiveStore implements LiveStore {
  constructor(private db: PostgresDatabase) {}

  async claim(intervalMs: number) {
    const { rows } = await this.db.query<{ started_at: string }>(`
      INSERT INTO filedeck.live_cycle AS c (id, started_at) VALUES (1, ${millis})
      ON CONFLICT (id) DO UPDATE SET started_at = excluded.started_at
        WHERE c.started_at <= excluded.started_at - $1::bigint
      RETURNING started_at`, [intervalMs], limits);
    return rows.length ? Number(rows[0]!.started_at) : undefined;
  }

  async publish(at: number, batch: NodeSample[]) {
    // Lock only during publication. If another replica took over while agents
    // were answering, neither the upsert nor removal of retired nodes may run.
    const { rows } = await this.db.query<{ published: boolean }>(`
      WITH held AS (
        SELECT started_at FROM filedeck.live_cycle WHERE id = 1 AND started_at = $1 FOR UPDATE
      ), samples AS (
        SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(node text, state text, snapshot jsonb)
      ), written AS (
        INSERT INTO filedeck.live_nodes (node, observed_at, updated_at, state, snapshot)
          SELECT node, started_at, ${millis}, state, snapshot FROM samples CROSS JOIN held
        ON CONFLICT (node) DO UPDATE SET observed_at = excluded.observed_at,
          updated_at = excluded.updated_at, state = excluded.state, snapshot = excluded.snapshot
      ), retired AS (
        DELETE FROM filedeck.live_nodes n USING held
          WHERE NOT EXISTS (SELECT FROM samples WHERE node = n.node)
      )
      SELECT EXISTS (SELECT FROM held) AS published`, [at, JSON.stringify(batch)], limits);
    return rows[0]!.published;
  }

  async read(nodes: string[], maxAgeMs: number): Promise<LiveRow[]> {
    if (!nodes.length) return [];
    const { rows } = await this.db.query<NodeSample & { observed_at: string; updated_at: string; stale: boolean }>(`
      SELECT node, state, snapshot, observed_at, updated_at, ${millis} - updated_at > $2::bigint AS stale
      FROM filedeck.live_nodes WHERE node = ANY($1::text[])`, [nodes, maxAgeMs], limits);
    const byNode = new Map(rows.map(({ observed_at, updated_at, ...sample }) =>
      [sample.node, { ...sample, observedAt: Number(observed_at), updatedAt: Number(updated_at) }]));
    return nodes.flatMap((node) => byNode.get(node) ?? []);
  }
}

interface LiveOptions {
  store: LiveStore;
  nodes: string[];
  intervalMs: number;
  writable: () => boolean;
  fetch: (node: string, signal: AbortSignal) => Promise<Response>;
  log: (message: string) => void;
}

/** Exactly one outstanding poll and one bulk publish. A missed tick never builds a queue. */
export class LiveSampler {
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;
  private pending?: Promise<void>;
  private controller = new AbortController();
  private failures = 0;

  constructor(private o: LiveOptions) {}

  start() {
    if (this.started || this.controller.signal.aborted) return;
    this.started = true;
    const tick = async () => {
      await this.poll();
      if (this.controller.signal.aborted) return;
      // Schedule from completion. A slightly early interval tick must not skip
      // a whole cycle when it reaches the database just short of the deadline.
      this.timer = setTimeout(tick, this.o.intervalMs);
      this.timer.unref();
    };
    void tick();
  }

  async stop() {
    this.controller.abort();
    clearTimeout(this.timer);
    await this.pending;
  }

  poll(): Promise<void> {
    return this.pending ??= this.cycle().catch(() => {
      if (!this.controller.signal.aborted && ++this.failures === 1) this.o.log("live state unavailable, retrying next cycle");
    }).finally(() => { this.pending = undefined; });
  }

  private async cycle() {
    const { nodes, intervalMs, store, writable } = this.o;
    const stopped = () => this.controller.signal.aborted || !writable();
    if (stopped() || nodes.length === 0) return;
    const at = await store.claim(intervalMs);
    if (at === undefined || stopped()) return;
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(STATUS_TIMEOUT_MS)]);
    const batch = await Promise.all(nodes.map(async (node): Promise<NodeSample> => {
      try {
        const res = await this.o.fetch(node, signal);
        if (!res.ok) {
          await res.body?.cancel();
          if (res.status === 404) return { node, state: "unsupported", snapshot: null };
        } else {
          const snapshot = await res.json() as LiveSnapshot;
          if (Number.isFinite(snapshot?.status?.sampledAt) && snapshot.status.watcher && snapshot.status.sizeStore
              && Array.isArray(snapshot.status.roots) && snapshot.jobs && snapshot.pressure && "sizes" in snapshot) {
            const { status, sizes, jobs, pressure } = snapshot;
            return { node, state: "available", snapshot: { status, sizes, jobs, pressure } };
          }
        }
      } catch { /* one offline or incompatible agent must not prevent the rest of the batch */ }
      return { node, state: "unavailable", snapshot: null };
    }));
    if (!stopped() && await store.publish(at, batch)) this.failures = 0;
  }

  read(names: string[]) {
    // Give the next poll its agent response window before declaring a missed refresh.
    return this.o.store.read(names, this.o.intervalMs + STATUS_TIMEOUT_MS);
  }
}
