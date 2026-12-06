import type { Server, ServerResponse } from "node:http";

export type DrainResult = "forced" | "active" | void;

export interface ShutdownOptions {
  /** how long open requests may finish before their sockets are cut */
  drainMs?: number;
  /** absolute limit for the whole shutdown, whatever is still running */
  hardMs?: number;
  /** Count the hold against the hard limit. */
  boundHold?: boolean;
  exit?: (code: number) => void;
  /** runs at the very start of the shutdown, beside the drain: work the next process waits for (releasing a lease) must not queue behind open connections */
  onSignal?: () => Promise<void> | void;
  /**
   * Additional drain work that starts at the signal. Cleanup waits for it.
   * The hard limit starts after the hold unless `boundHold` is set.
   */
  hold?: () => Promise<DrainResult> | DrainResult;
  /** Fence writes before a forced exit that cannot safely close the stores. */
  fenceWrites?: () => void;
  /**
   * Drain by work, not by time: no socket is cut after `drainMs`, and nothing exits at `hardMs`. The listeners stop accepting, idle connections close (and each
   * connection closes as soon as its request is done), and the process exits when the last request is over and `cleanup` has run. Only the kill of the process by the
   * orchestrator (the grace period of the pod) ends it sooner. Work that never ends by itself, such as a stream, ends in `afterClose`.
   */
  untimed?: boolean;
  /** runs once, right after the listeners stop accepting: ends the work that would never be over (the event streams), so the drain can finish */
  afterClose?: () => void;
}

/** The failure `runCleanupSteps` throws. Its steps are logged one by one already, so an outer run does not log it again. */
export class CleanupFailed extends AggregateError {}

export type CleanupStep = () => Promise<unknown> | unknown;

/**
 * Run every cleanup step in order, even when an earlier one fails. Each failure is logged with the name of the step (its place in the list when it has
 * no name), and the call rejects at the end so the drain exits with code 1.
 */
export async function runCleanupSteps(steps: Array<CleanupStep | { name: string; run: CleanupStep }>): Promise<void> {
  const errors: unknown[] = [];
  for (const [index, step] of steps.entries()) {
    const run = typeof step === "function" ? step : step.run;
    const name = typeof step === "function" ? `${index + 1} of ${steps.length}` : step.name;
    try {
      await run();
    } catch (error) {
      errors.push(error);
      if (!(error instanceof CleanupFailed)) console.error(`shutdown: cleanup step ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length) throw new CleanupFailed(errors, "cleanup failed");
}

/**
 * Graceful stop that always ends (for one server or several: the hub and its identity listener). `server.close()` alone waits for every open connection, and SSE feeds, long
 * downloads and keep-alive sockets can stay open forever; the pod then sits in Terminating. So: stop accepting,
 * drop idle sockets, cut the rest after `drainMs`, and exit at `hardMs` even if cleanup itself hangs.
 * A second signal exits at once.
 */
export function installShutdown(servers: Server | Server[], cleanup: () => Promise<void> | void, o: ShutdownOptions = {}) {
  const { drainMs = 5_000, hardMs = 15_000, exit = (c: number) => process.exit(c) } = o;
  const all = Array.isArray(servers) ? servers : [servers];
  let started = false;
  let forcedExit = false;
  let cutRequests = false;
  const responses = new Set<ServerResponse>();
  const exitForced = (afterFence?: () => void) => {
    forcedExit = true;
    try {
      o.fenceWrites?.();
    } finally {
      afterFence?.();
      console.error("shutdown: forced exit");
      exit(1);
    }
  };
  for (const s of all) s.on("request", (_req, res) => {
    if (!o.untimed) responses.add(res);
    res.once("close", () => {
      responses.delete(res);
      // Close idle connections when their last response ends.
      if (started && (o.untimed || o.boundHold)) s.closeIdleConnections();
    });
  });
  return (): void => {
    if (started) return exitForced();
    started = true;
    void Promise.resolve(o.onSignal?.()).catch(() => undefined);
    const held = o.hold ? Promise.resolve(o.hold()).catch(() => "active" as const) : undefined;
    let hard: NodeJS.Timeout | undefined;
    if (!o.untimed) {
      const startHardLimit = () => {
        hard = setTimeout(() => exitForced(), hardMs);
        if (!o.boundHold) hard.unref();
      };
      if (held && !o.boundHold) void held.then(startHardLimit);
      else startHardLimit();
    }
    const drain = o.untimed ? undefined : setTimeout(() => {
      const unfinished = [...responses].filter((res) => !res.writableFinished && !res.destroyed);
      cutRequests = unfinished.length > 0;
      if (cutRequests) console.error(`shutdown: forced socket closure cut ${unfinished.length} unfinished request(s)`);
      all.forEach((s) => s.closeAllConnections());
    }, drainMs);
    drain?.unref();
    // Registered before close(): the callback fires only when the last socket is gone, not when listening stops.
    const drained = Promise.all(all.map((s) => new Promise<void>((r) => s.close(() => r())))).then(() => undefined);
    all.forEach((s) => s.closeIdleConnections());
    if (o.untimed) o.afterClose?.();
    void drained.then(() => clearTimeout(drain));
    // A closed socket does not prove that its handler has stopped.
    void (async () => {
      const result = await held;
      if (forcedExit) return;
      if (result === "active") {
        clearTimeout(hard);
        clearTimeout(drain);
        return exitForced(() => all.forEach((s) => s.closeAllConnections()));
      }
      await drained;
      if (forcedExit) return;
      let cleanupFailed = false;
      await Promise.resolve().then(cleanup).catch((error) => {
        cleanupFailed = true;
        console.error(`shutdown: cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      clearTimeout(hard);
      if (forcedExit) return;
      exit(result === "forced" || cutRequests || cleanupFailed ? 1 : 0);
    })();
  };
}
