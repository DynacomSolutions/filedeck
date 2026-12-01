import type { Server } from "node:http";

export interface ShutdownOptions {
  /** how long open requests may finish before their sockets are cut */
  drainMs?: number;
  /** absolute limit for the whole shutdown, whatever is still running */
  hardMs?: number;
  exit?: (code: number) => void;
  /** runs at the very start of the shutdown, beside the drain: work the next process waits for (releasing a lease) must not queue behind open connections */
  onSignal?: () => Promise<void> | void;
  /**
   * Work that has no time limit of its own, for example the drain of the MCP server (it waits for its calls in flight). It starts at the signal.
   * `hardMs` starts when it ends, and cleanup waits for it. Until then only the kill of the process by the orchestrator (the grace period of the pod) ends it.
   */
  hold?: () => Promise<void> | void;
  /**
   * Drain by work, not by time: no socket is cut after `drainMs`, and nothing exits at `hardMs`. The listeners stop accepting, idle connections close (and each
   * connection closes as soon as its request is done), and the process exits when the last request is over and `cleanup` has run. Only the kill of the process by the
   * orchestrator (the grace period of the pod) ends it sooner. Work that never ends by itself, such as a stream, ends in `afterClose`.
   */
  untimed?: boolean;
  /** runs once, right after the listeners stop accepting: ends the work that would never be over (the event streams), so the drain can finish */
  afterClose?: () => void;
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
  // untimed: a connection that finishes its request after the drain began is idle, and closes at once, so the drain ends with the last request
  if (o.untimed) for (const s of all) s.on("request", (_req, res) => void res.on("close", () => started && s.closeIdleConnections()));
  return (): void => {
    if (started) return exit(1);
    started = true;
    const held = o.hold ? Promise.resolve(o.hold()).catch(() => undefined) : undefined;
    if (!o.untimed) {
      if (held) void held.then(() => setTimeout(() => exit(1), hardMs).unref());
      else setTimeout(() => exit(1), hardMs).unref();
    }
    void Promise.resolve(o.onSignal?.()).catch(() => undefined);
    const drain = o.untimed ? undefined : setTimeout(() => all.forEach((s) => s.closeAllConnections()), drainMs);
    drain?.unref();
    // Registered before close(): the callback fires only when the last socket is gone, not when listening stops.
    const drained = Promise.all(all.map((s) => new Promise<void>((r) => s.close(() => r())))).then(() => undefined);
    all.forEach((s) => s.closeIdleConnections());
    if (o.untimed) o.afterClose?.();
    void drained.then(() => clearTimeout(drain));
    // Cleanup (database handles, source backends) runs only after in-flight requests are done or cut.
    void Promise.all([drained, held]).then(() => cleanup()).catch(() => undefined).then(() => exit(0));
  };
}
