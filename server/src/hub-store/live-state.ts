import { readLimitedJson } from "../disk-overview.ts";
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

const isMissingTable = (error: unknown) =>
  typeof (error as { code?: unknown } | null)?.code === "string" && (error as { code: string }).code === "42P01";

export interface PostgresLiveStoreOptions {
  /** When false (e.g. rolling upgrade on schema v4 before migration v5), degrade to the in-memory fallback. */
  ready?: () => boolean;
  fallback?: LiveStore;
}

/** The database clock, including the age test, avoids assumptions about replica clocks. */
export class PostgresLiveStore implements LiveStore {
  private readonly ready: () => boolean;
  private readonly fallback: LiveStore;

  constructor(private db: PostgresDatabase, opts: PostgresLiveStoreOptions = {}) {
    this.ready = opts.ready ?? (() => true);
    this.fallback = opts.fallback ?? new MemoryLiveStore();
  }

  async claim(intervalMs: number) {
    if (!this.ready()) return this.fallback.claim(intervalMs);
    try {
      const { rows } = await this.db.query<{ started_at: string }>(`
        INSERT INTO filedeck.live_cycle AS c (id, started_at) VALUES (1, ${millis})
        ON CONFLICT (id) DO UPDATE SET started_at = excluded.started_at
          WHERE c.started_at <= excluded.started_at - GREATEST(1, $1::bigint)
        RETURNING started_at`, [intervalMs], limits);
      return rows.length ? Number(rows[0]!.started_at) : undefined;
    } catch (error) {
      if (isMissingTable(error)) return this.fallback.claim(intervalMs);
      throw error;
    }
  }

  // The cache is just an encoder. The database checks the exact base under
  // the cycle fence. A restart, a different replica or a dropped reply costs
  // at most one full snapshot, and v5 readers always see complete JSON.
  private base = new Map<string, { at: number; folders: string[] }>();

  async publish(at: number, batch: NodeSample[]) {
    if (!this.ready()) return this.fallback.publish(at, batch);
    const next = new Map<string, { at: number; folders: string[] }>();
    const encoded = batch.map(sample => {
      const sizes = sample.snapshot?.sizes;
      if (!sample.snapshot || !Array.isArray(sizes?.folders)) return sample;
      const prior = this.base.get(sample.node);
      const folders = sizes.folders.map(f => JSON.stringify(f));
      next.set(sample.node, { at, folders });
      if (!prior || !folders.length) return sample;
      // Preserve the order and membership of the current projection. Integer
      // slots copy unchanged folders. Objects replace or append changed rows.
      const slots = sizes.folders.map((f, i) => folders[i] === prior.folders[i] ? i : f);
      if (!slots.some(x => typeof x === "number")) return sample;
      return { ...sample, base: prior.at, snapshot: { ...sample.snapshot, sizes: { ...sizes, folders: slots } } };
    });
    try {
      const write = async (samples: typeof encoded) => {
        const { rows } = await this.db.query<{ published: boolean; missed: boolean }>(`
          WITH input AS (
            SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(node text, state text, snapshot jsonb, base bigint)
          ), samples AS (
            SELECT i.node, i.state, i.base IS NOT NULL AND n.node IS NULL AS missed,
              CASE WHEN i.base IS NULL THEN i.snapshot ELSE
                jsonb_set(i.snapshot, '{sizes,folders}', (
                  SELECT jsonb_agg(CASE WHEN jsonb_typeof(slot) = 'number'
                    THEN n.snapshot->'sizes'->'folders'->(slot::integer) ELSE slot END ORDER BY ord)
                  FROM jsonb_array_elements(i.snapshot->'sizes'->'folders') WITH ORDINALITY AS a(slot, ord)
                )) END AS snapshot
            FROM input i LEFT JOIN filedeck.live_nodes n ON n.node = i.node AND n.observed_at = i.base
          ), held AS (
            UPDATE filedeck.live_cycle
              SET published_at = ${millis}
              WHERE id = 1 AND started_at = $1 AND NOT EXISTS (SELECT FROM samples WHERE missed)
              RETURNING started_at, published_at
          ), written AS (
            INSERT INTO filedeck.live_nodes (node, observed_at, updated_at, state, snapshot)
              SELECT node, started_at, published_at, state, snapshot FROM samples CROSS JOIN held
            ON CONFLICT (node) DO UPDATE SET observed_at = excluded.observed_at,
              updated_at = excluded.updated_at, state = excluded.state, snapshot = excluded.snapshot
          ), retired AS (
            DELETE FROM filedeck.live_nodes n USING held
              WHERE NOT EXISTS (SELECT FROM samples WHERE node = n.node)
          )
          SELECT EXISTS (SELECT FROM held) AS published, EXISTS (SELECT FROM samples WHERE missed) AS missed`,
          [at, JSON.stringify(samples)], limits);
        return rows[0]!;
      };
      const first = await write(encoded);
      const published = first.missed ? (await write(batch)).published : first.published;
      if (published) this.base = next;
      return published;
    } catch (error) {
      if (isMissingTable(error)) return this.fallback.publish(at, batch);
      throw error;
    }
  }

  async read(nodes: string[], maxAgeMs: number): Promise<LiveRow[]> {
    if (!nodes.length) return [];
    // Query Postgres even before this replica's readiness probe sees schema v5 so a
    // committed publication from another replica takes effect immediately; on v4 the
    // missing-table (42P01) catch falls back to the local memory store.
    try {
      const { rows } = await this.db.query<{
        published: boolean;
        node: string | null;
        state: NodeSample["state"] | null;
        snapshot: LiveSnapshot | null;
        observed_at: string | null;
        updated_at: string | null;
        stale: boolean | null;
      }>(`
        WITH state AS (
          SELECT EXISTS (
            SELECT 1 FROM filedeck.live_cycle WHERE id = 1 AND published_at IS NOT NULL
          ) AS published
        )
        SELECT
          state.published,
          n.node, n.state, n.snapshot, n.observed_at, n.updated_at,
          CASE WHEN n.node IS NULL THEN NULL ELSE ${millis} - n.updated_at > $2::bigint END AS stale
        FROM state
        LEFT JOIN filedeck.live_nodes n ON n.node = ANY($1::text[])`, [nodes, maxAgeMs], limits);
      if (!rows[0]?.published) return this.fallback.read(nodes, maxAgeMs);
      const byNode = new Map<string, LiveRow>();
      for (const row of rows) {
        if (row.node === null || row.state === null || row.observed_at === null || row.updated_at === null || row.stale === null) continue;
        const sample = row.state === "available"
          ? { node: row.node, state: "available" as const, snapshot: row.snapshot! }
          : { node: row.node, state: row.state, snapshot: null };
        byNode.set(row.node, { ...sample, observedAt: Number(row.observed_at), updatedAt: Number(row.updated_at), stale: row.stale });
      }
      return nodes.flatMap((node) => byNode.get(node) ?? []);
    } catch (error) {
      if (isMissingTable(error)) return this.fallback.read(nodes, maxAgeMs);
      throw error;
    }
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
          const snapshot = await readLimitedJson(res) as LiveSnapshot;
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
