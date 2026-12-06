import type { Awaitable } from "./index.ts";
import type { JobRow, JobStore } from "../job-store.ts";

/** The Postgres fence gate. A closed gate refuses every write and leaves reads open (requirement 10). */
export interface WriteGate {
  allowsWrites(): boolean;
}

/**
 * The shared hub job store that the operations queue uses. `JobStore` (SQLite) implements it as it is. `PostgresJobStore` implements it
 * with a cache that serves the synchronous reads and a write queue that carries the writes to Postgres.
 *
 * Ownership is a lease. A hub owns a job while it writes heartbeats before the lease ends. Another hub takes an expired job with
 * `claim`, a compare-and-set on the owner and its last heartbeat. Every owner write checks the owner, so a stale owner changes nothing.
 * `refresh` loads the shared state before a decision. `settle` waits until every queued write has reached the database.
 */
export interface HubJobStore extends Pick<JobStore,
  "put" | "beatAll" | "get" | "list" | "setCancel" | "flagCancel" | "setFlag" | "flagged" | "clearFlag" | "paramsBytes" | "canceled"
  | "orphans" | "watch" | "liveCount" | "release" | "delete" | "prune" | "close"
> {
  /** Compare and swap: only one hub wins a given (owner, beat). */
  claim(id: string, from: string, beat: number, me: string, now: number): Awaitable<boolean>;
  /** Load the shared state, after the queued writes. Skipped when the state is newer than `maxAgeMs`. SQLite has nothing to load. */
  refresh?(maxAgeMs?: number): Promise<void>;
  /** Wait for the queued writes. True when the shared store holds all of them; false while a write waits (database down or fence closed). */
  settle?(): Promise<boolean>;
  /** False when the fence closed the store for writes. */
  allowsWrites?(): boolean;
  /**
   * False when this hub could not renew the lease of the job `id` for most of a lease period, or when a write of the owner showed that
   * another hub owns the row now. Another hub may run the job, so this hub must stop it. A job that the hub holds no live row of is true.
   */
  leaseHeld?(id: string): boolean;
}

export type HubJobRow = JobRow;
