import type { Awaitable } from "../hub-store/index.ts";
import type { Identity } from "../auth/identity.ts";
import type { PushSub } from "./store.ts";
import type { HubPushStore } from "../hub-store/push.ts";
import { sendPush } from "./webpush.ts";

/**
 * The hub's job watch for Web Push. For each account with a push subscription it lists that account's jobs (hub operations, compares,
 * each machine's jobs, asked as the account) and sends a push for each job started from the app that finished or failed. A
 * subscription whose session no longer holds, or whose account is gone, is removed before anything is sent.
 */

/** A job from one of the account's job lists; `source` names the list (`ops`, `diff`, `node:<name>`). */
export interface SourcedJob {
  source: string;
  id: string;
  title: string;
  state: string;
  origin?: string;
  finishedAt?: number;
  error?: string;
}

/** how far back a job end is looked for, whatever the subscription's age */
const LOOK_BACK_MS = 24 * 3600_000;
/** a machine's clock may be this far behind the hub's: an end stamped this much before the subscription still counts */
const CLOCK_SLACK_MS = 60_000;
/** how long a hub holds the claim of one send: well past the 15 s the send may take, short enough that a hub that died frees the key soon */
const SEND_LEASE_MS = 60_000;
/** accounts looked at side by side in one pass */
const PARALLEL = 4;
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** The ends worth a push: done or failed (never canceled), started from the app, ended at or after `since` and in the last day. */
export function endsToSend(jobs: SourcedJob[], since: number, now: number): SourcedJob[] {
  return jobs.filter(
    (j) =>
      (j.state === "done" || j.state === "failed") &&
      (j.origin === undefined || j.origin === "ui") &&
      typeof j.finishedAt === "number" &&
      j.finishedAt >= since - CLOCK_SLACK_MS &&
      now - j.finishedAt <= LOOK_BACK_MS,
  );
}

const line = (j: SourcedJob) => `${cut(j.title, 120)} ${j.state === "failed" ? "failed" : "finished"}`;

/** The notification: one end as its title and outcome (the first line of its error), several as one count. */
export function payloadFor(ends: SourcedJob[]): { title: string; body: string; tag: string } {
  if (ends.length === 1) {
    const j = ends[0]!;
    return { title: line(j), body: cut((j.error ?? "").split("\n")[0] ?? "", 300), tag: `filedeck-job:${j.source}:${j.id}` };
  }
  const failed = ends.filter((j) => j.state === "failed").length;
  return {
    title: failed ? `${ends.length} jobs ended, ${failed} failed` : `${ends.length} jobs finished`,
    body: cut(ends.map(line).join("\n"), 300),
    tag: "filedeck-jobs",
  };
}

export type SessionState = { state: "valid" | "idle"; until: number } | { state: "gone" };

export interface PushWatchDeps {
  writable?: () => boolean;
  store: HubPushStore;
  /** the VAPID contact */
  subject: string;
  signIn: boolean;
  /** sign-in on: the session kept under a key (sessions.ts `state`) */
  sessionState?: (session: string) => Awaitable<SessionState>;
  /**
   * sign-in on: a check made again before a push goes to a subscription of a session: `ok`, `wait` (cannot be checked now: no push this
   * pass, the subscription stays) or `drop` (the session's binding is lost: the subscription goes). Left out: every session is `ok`.
   */
  bound?: (session: string) => Promise<"ok" | "wait" | "drop">;
  /** sign-in on: the identity of `sys:<name>` / `virt:<name>` now, or undefined when the account is gone */
  identityOf: (owner: string) => Awaitable<Identity | undefined>;
  /** the account's jobs from every list, asked as `id` (undefined: sign-in off); `signal` ends the wait when the hub stops */
  listJobs: (id: Identity | undefined, signal?: AbortSignal) => Promise<SourcedJob[]>;
  send?: (o: Parameters<typeof sendPush>[0]) => Promise<number>;
  now?: () => number;
  log?: (msg: string) => void;
}

export class PushWatch {
  private timer?: NodeJS.Timeout;
  private everyMs = 15_000;
  private started = false;
  /** a pass saw a job that is not over, or could not list one: look again after `everyMs` */
  private busy = false;
  /** a job event came while a pass ran: the pass may have missed it */
  private poked = false;
  private running?: Promise<void>;
  private readonly logged = new Set<string>();
  private readonly stopping = new AbortController();

  constructor(private readonly d: PushWatchDeps) {}

  /**
   * Starts the watch. It runs no free timer: one pass at start (it finds the ends of the time the hub was down), then a pass only after a job event
   * (`poke`), and again after `everyMs` for as long as a pass still sees a job that is not over (the end of a job on a machine has no event here).
   * With no job running, no timer exists.
   */
  start(everyMs = 15_000): void {
    this.everyMs = everyMs;
    this.started = true;
    this.arm(everyMs);
  }

  /** A job may have started, changed or ended (a call that changes something went through the hub): look soon. */
  poke(): void {
    if (!this.started || this.stopping.signal.aborted) return;
    if (this.running) this.poked = true;
    else if (!this.timer) this.arm(Math.min(1000, this.everyMs));
  }

  private arm(ms: number) {
    if (this.timer || this.stopping.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.busy = false;
      void this.tick().then(() => {
        if (this.busy || this.poked) this.arm(this.everyMs);
        this.poked = false;
      });
    }, ms);
    this.timer.unref();
  }

  /** Ends a pass at once: its waits are cut and the claims of sends not made are given back, for the next hub to send. */
  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.stopping.abort();
    await this.running;
  }

  /** One pass over every account with a subscription; a pass still running is joined, never doubled. */
  tick(): Promise<void> {
    if (this.stopping.signal.aborted) return Promise.resolve();
    return (this.running ??= this.pass().finally(() => (this.running = undefined)));
  }

  private logOnce(key: string, msg: string) {
    if (this.logged.has(key)) return;
    this.logged.add(key);
    (this.d.log ?? console.error)(msg);
  }

  /**
   * The subscriptions of `owner` that may get a push now. Sign-in on: a valid session; a session gone idle (the app was closed) keeps
   * its subscriptions, without it, until its absolute end; anything else is removed. Rows of the other sign-in mode are removed.
   */
  private async live(owner: string): Promise<PushSub[]> {
    const { store } = this.d;
    const now = (this.d.now ?? Date.now)();
    if (!this.d.signIn) {
      if (owner !== "") await store.removeOwner(owner);
      return owner === "" ? await store.of(owner) : [];
    }
    if (owner === "") {
      await store.removeOwner(owner);
      return [];
    }
    for (const s of await store.of(owner)) {
      if (s.session) {
        const st = (await this.d.sessionState?.(s.session)) ?? { state: "gone" };
        if (st.state === "idle") await store.detach(s.session, st.until);
        else if (st.state === "gone") await store.removeSession(s.session);
      } else if (s.until === null || s.until <= now) await store.drop(s.endpoint);
    }
    return await store.of(owner);
  }

  private async pass(): Promise<void> {
    if (this.d.writable?.() === false) return;
    const { store } = this.d;
    await store.prune();
    const owners = [...(await store.owners())];
    const next = async () => {
      for (let o = owners.shift(); o !== undefined && !this.stopping.signal.aborted; o = owners.shift()) await this.forOwner(o);
    };
    await Promise.all(Array.from({ length: PARALLEL }, next));
  }

  private async forOwner(owner: string): Promise<void> {
    if (this.d.writable?.() === false) return;
    const { store } = this.d;
    const now = this.d.now ?? Date.now;
    try {
      const subs = await this.live(owner);
      if (!subs.length) return;
      let id: Identity | undefined;
      if (this.d.signIn) {
        id = await this.d.identityOf(owner);
        if (!id) return void (await store.removeOwner(owner));
      }
      const since = Math.min(...subs.map((s) => s.created));
      const jobs = await this.d.listJobs(id, this.stopping.signal);
      if (this.d.writable?.() === false) return;
      if (jobs.some((j) => j.state !== "done" && j.state !== "failed" && j.state !== "canceled")) this.busy = true;
      const ends = endsToSend(jobs, since, now());
      if (!ends.length || this.stopping.signal.aborted) return;
      // the sessions are looked at again: one may have ended while the jobs were listed
      const still = new Set((await this.live(owner)).map((s) => s.endpoint));
      const sends: PushSub[] = [];
      for (const s of subs) {
        if (!still.has(s.endpoint)) continue;
        const b = s.session && this.d.bound ? await this.d.bound(s.session).catch(() => "wait" as const) : "ok";
        if (this.d.writable?.() === false) return;
        if (b === "drop") await store.removeSession(s.session!);
        else if (b === "ok") sends.push(s);
      }
      await Promise.all(sends.map((s) => this.sendTo(s, ends)));
    } catch (e) {
      this.busy = true; // not looked at: try again
      if (!this.stopping.signal.aborted) this.logOnce(`owner:${owner}`, `push: job watch for an account failed: ${String((e as Error)?.message ?? e).split("\n")[0]}`);
    }
  }

  /** Each subscription claims each end for itself (shared by the hub pods), so a failed send is tried again and a delivered one never. */
  private async sendTo(s: PushSub, ends: SourcedJob[]): Promise<void> {
    if (this.d.writable?.() === false) return;
    const { store } = this.d;
    const keys = new Map<string, { job: SourcedJob; claim: string }>();
    for (const j of endsToSend(ends, s.created, (this.d.now ?? Date.now)())) {
      const k = `${s.endpoint}|${j.source}|${j.id}`;
      const claim = await store.claimSend(k, SEND_LEASE_MS);
      if (claim !== undefined) keys.set(k, { job: j, claim });
    }
    if (!keys.size) return;
    const giveBack = async () => {
      this.busy = true; // a send that failed is tried again at the next pass
      await Promise.all([...keys].map(([k, v]) => store.releaseSend(k, v.claim)));
    };
    const sent = () => Promise.all([...keys].map(([k, v]) => store.markSent(k, v.claim)));
    const host = new URL(s.endpoint).host;
    try {
      const status = await (this.d.send ?? sendPush)({
        endpoint: s.endpoint,
        keys: { p256dh: s.p256dh, auth: s.auth },
        vapid: await store.keys(),
        subject: this.d.subject,
        payload: payloadFor([...keys.values()].map((v) => v.job)),
        signal: AbortSignal.any([this.stopping.signal, AbortSignal.timeout(15_000)]),
      });
      if (this.d.writable?.() === false) return;
      if (status === 404 || status === 410) {
        await sent();
        await store.drop(s.endpoint);
      } else if (status === 429 || status >= 500) {
        await giveBack();
        this.logOnce(`status:${host}:${status}`, `push: the push service ${host} answered ${status}; tried again at the next pass`);
      } else {
        await sent();
        if (status >= 400) this.logOnce(`status:${host}:${status}`, `push: the push service ${host} answered ${status}`);
      }
    } catch (e) {
      if (this.d.writable?.() === false) return;
      await giveBack().catch(() => undefined);
      if (!this.stopping.signal.aborted) this.logOnce(`send:${host}`, `push: could not reach the push service ${host}: ${String((e as Error)?.message ?? e).split("\n")[0]}`);
    }
  }
}
