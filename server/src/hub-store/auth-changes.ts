import type { AuthChange, HubAuthStore } from "./auth.ts";

export type AuthChangeReaderOptions = {
  store: HubAuthStore["changes"];
  /** The durable name of this hub. Its cursor lives under this name, apart from the cursor of every other hub. */
  reader: string;
  /** Cancel what the change ended. A repeated call for one change must do nothing more. */
  apply: (change: AuthChange) => void | Promise<void>;
  /** The reader cannot confirm that it is current. Close every stream and transfer that depends on it, and refuse new protected work. */
  onStale: () => void;
  onCurrent?: () => void;
  pollMs?: number;
  /** The longest time a revocation can wait. A poll that started less than this long ago confirms the reader. */
  staleMs?: number;
  /** A database call that runs longer than this counts as a failed poll. */
  queryTimeoutMs?: number;
  batch?: number;
  /** A monotonic clock in ms. The default is `performance.now`. A wall clock that steps back would lengthen the stale limit. */
  now?: () => number;
};

/**
 * Applies the auth changes of the shared database to the streams, transfers and jobs of this hub, in commit order.
 *
 * A change that commits at time `c` is read by the first poll that starts after `c`. If polls keep failing, the local timer marks the
 * reader stale at `confirmed + staleMs`, with no database call, and the hub closes everything that depends on it. So a revocation reaches
 * every stream within `staleMs` plus the time to apply it, also when the reader loses contact. The default is 3 s, under the 5 s limit.
 * Notifications are not used: the poll alone meets the limit, and a missed wake-up costs nothing.
 */
export class AuthChangeReader {
  private readonly pollMs: number;
  private readonly staleMs: number;
  private readonly queryTimeoutMs: number;
  private readonly batch: number;
  private readonly now: () => number;
  private poller: NodeJS.Timeout | undefined;
  private deadline: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = true;
  private fresh = false;
  private waiting: Promise<void> | undefined;

  constructor(private readonly o: AuthChangeReaderOptions) {
    this.pollMs = o.pollMs ?? 1000;
    this.staleMs = o.staleMs ?? 3000;
    this.queryTimeoutMs = o.queryTimeoutMs ?? 2000;
    this.batch = o.batch ?? 100;
    this.now = o.now ?? (() => performance.now());
  }

  /** True while a poll of the last `staleMs` confirmed that no unapplied change exists. Protected work needs it. */
  current(): boolean {
    return this.fresh;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    // The deadline is gone, so nothing could mark the reader stale later. A restart must confirm again first.
    this.fresh = false;
    clearTimeout(this.poller);
    clearTimeout(this.deadline);
  }

  /** Poll now and wait for it. Tests and shutdown use it. */
  pollNow(): Promise<void> {
    return this.once();
  }

  private async loop(): Promise<void> {
    await this.once();
    if (!this.stopped) this.poller = setTimeout(() => void this.loop(), this.pollMs).unref();
  }

  private once(): Promise<void> {
    if (this.waiting) return this.waiting;
    this.waiting = this.poll().finally(() => { this.waiting = undefined; });
    return this.waiting;
  }

  private async poll(): Promise<void> {
    const started = this.now();
    try {
      let more = true;
      while (more && !this.stopped) {
        const changes = await this.withTimeout(this.o.store.read(this.o.reader, this.batch));
        for (const change of changes) await this.o.apply(change);
        const last = changes.at(-1);
        if (last) await this.withTimeout(this.o.store.advance(this.o.reader, last.id));
        more = changes.length >= this.batch;
      }
      this.confirm(started);
    } catch {
      // Keep the old deadline. It runs without the database and goes off in time.
    }
  }

  private withTimeout<T>(call: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Auth change read timed out")), this.queryTimeoutMs);
    });
    return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
  }

  private confirm(started: number): void {
    if (this.stopped) return;
    const left = started + this.staleMs - this.now();
    if (left <= 0) return;
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.expire(), left).unref();
    if (!this.fresh) {
      this.fresh = true;
      this.o.onCurrent?.();
    }
  }

  private expire(): void {
    this.fresh = false;
    try {
      this.o.onStale();
    } catch {
      /* closing one stream never stops the others */
    }
  }
}
