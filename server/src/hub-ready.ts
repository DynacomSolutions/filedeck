import type { Context, Hono, MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import type { ServerResponse } from "node:http";
import type { DrainResult } from "./shutdown.ts";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Readiness of the hub (`/readyz`): a real warm check, and not the liveness answer. Ready means that the page shell renders and the vault answers a read. From the start
 * of a drain (SIGTERM) it is 503, so the pod gets no new work. Liveness (`/healthz`) stays a plain answer on the same listener: a hub that is draining is alive.
 */
export interface Readiness {
  readonly isDraining: boolean;
  /** not draining, and the vault answers a read */
  warm(): boolean;
  /** the readiness answer was 200 (the vault writer switch uses it to ask for the writer role; nothing here) */
  readyServed(): void;
}

export class HubReadiness implements Readiness {
  private draining = false;

  constructor(private readonly vaultRead: () => unknown) {}

  get isDraining(): boolean {
    return this.draining;
  }

  warm(): boolean {
    if (this.draining) return false;
    try {
      this.vaultRead();
      return true;
    } catch {
      return false;
    }
  }

  readyServed(): void {}

  /** SIGTERM: readiness fails from now on, and it never turns back. */
  drain(): void {
    this.draining = true;
  }
}

/**
 * `GET /readyz`: 200 "ready" after `warm` (the page shell renders) and the readiness' own check (the vault answers a read, not draining), else 503 "not ready".
 */
export function registerReadyz(app: Hono, sw: Readiness, warm: () => Promise<void>, onReady?: () => void) {
  app.get("/readyz", async (c) => {
    try {
      if (!sw.warm()) return c.text("not ready", 503);
      await warm();
    } catch {
      return c.text("not ready", 503);
    }
    if (sw.isDraining) return c.text("not ready", 503);
    sw.readyServed();
    onReady?.();
    return c.text("ready");
  });
}

declare module "hono" {
  interface ContextVariableMap {
    /** Aborts at the drain deadline, including after a client disconnects. */
    hubDrainSignal?: AbortSignal;
  }
}

const outgoing = (c: Context) => (c.env as { outgoing?: ServerResponse } | undefined)?.outgoing;
const reconnect = new TextEncoder().encode("\n\nevent: reconnect\nretry: 1000\ndata: {}\n\n");

/**
 * The streams of the hub that never end by themselves (the event feeds of the agents, the merged change feed, the disk pressure feed): a drain would wait for them for
 * ever. The caller decides which answer is one (hub.ts); a finite answer, such as an NDJSON listing or search, is never given to `track` and finishes as it was.
 * `track` passes the answer on and remembers how to end it; `end` ends them all, and each client reconnects through the router to a pod that is ready.
 */
export class StreamDrain {
  private readonly open = new Set<() => void>();
  private readonly pending = new Map<ServerResponse, { finished: Promise<void>; done: () => void }>();
  private readonly handlers = new Map<Promise<void>, { cancel: AbortController; route: string }>();
  private draining = false;
  private ended = false;

  constructor(private readonly announce = false) {}

  /** Track the handler and the response separately. A disconnect can close the response first. */
  readonly admit: MiddlewareHandler = async (c, next) => {
    const res = outgoing(c);
    if (!res || c.req.path === "/readyz" || c.req.path === "/healthz") return next();
    if (this.draining) return c.text("draining", 503, { "Retry-After": "1", Connection: "close" });
    let resolve!: () => void;
    const finished = new Promise<void>((done) => { resolve = done; });
    const done = () => {
      res.off("close", done);
      this.pending.delete(res);
      resolve();
    };
    this.pending.set(res, { finished, done });
    res.once("close", done);
    const cancel = new AbortController();
    c.set("hubDrainSignal", cancel.signal);
    const raw = c.req.raw;
    Object.defineProperty(raw, "signal", { value: AbortSignal.any([raw.signal, cancel.signal]) });
    const handling = next();
    this.handlers.set(handling, { cancel, route: `${c.req.method} ${routePath(c, -1)}` });
    try {
      await handling;
    } finally {
      this.handlers.delete(handling);
    }
  };

  begin(): void {
    this.draining = true;
  }

  async finish(
    deadline: Promise<void>,
    finishWork: (signal: AbortSignal) => Promise<unknown> = async () => {},
    cancelMs = 4_000,
  ): Promise<DrainResult> {
    const responses = [...this.pending.values()].map(({ finished }) => finished);
    const cancelWork = new AbortController();
    let expired = false;
    let background: Promise<unknown> | undefined;
    let backgroundDone = false;
    const waitForWork = () => background ??= Promise.resolve().then(() => finishWork(cancelWork.signal)).then(() => {
      backgroundDone = true;
    });
    const work = Promise.allSettled([...this.handlers.keys(), ...responses]).then(async () => {
      if (!expired) await waitForWork();
      return "done" as const;
    });
    try {
      expired = await Promise.race([work, deadline]) !== "done";
    } finally {
      this.end();
    }
    if (!expired) return;

    const active = [...this.handlers];
    console.error(`hub: forced drain at the deadline; cancelling handlers: ${active.map(([, h]) => h.route).join(", ") || "none"}`);
    const reason = new Error("Hub drain deadline expired");
    for (const [, { cancel }] of active) cancel.abort(reason);
    cancelWork.abort(reason);
    const timer = new AbortController();
    try {
      await Promise.race([
        Promise.allSettled([...active.map(([handling]) => handling), waitForWork()]),
        delay(cancelMs, undefined, { signal: timer.signal }).catch(() => undefined),
      ]);
    } finally {
      timer.abort();
    }
    if (this.handlers.size > 0) {
      console.error(`hub: handlers still active after the cancellation grace: ${[...this.handlers.values()].map((h) => h.route).join(", ")}`);
      return "active";
    }
    if (!backgroundDone) {
      console.error("hub: background work did not finish during the cancellation grace");
      return "active";
    }
    return "forced";
  }

  track(res: Response, c?: Context): Response {
    if (!res.body) return res;
    const response = c && outgoing(c);
    const notify = this.announce && res.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream");
    const headers = notify ? new Headers(res.headers) : res.headers;
    if (notify) headers.delete("content-length");
    const init = { status: res.status, statusText: res.statusText, headers };
    if (this.ended) {
      void res.body.cancel().catch(() => undefined);
      return new Response(notify ? reconnect : null, init);
    }
    const reader = res.body.getReader();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const end = () => {
      this.open.delete(end);
      void reader.cancel().catch(() => undefined);
      try {
        if (notify) controller.enqueue(reconnect);
        controller.close();
      } catch {
        /* already closed */
      }
    };
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
        this.open.add(end);
      },
      pull: async (c) => {
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await reader.read();
        } catch (error) {
          // an upstream that fails (or is cut by the account rules) fails the answer too: it must never read as a complete one
          this.open.delete(end);
          try {
            c.error(error);
          } catch {
            /* ended by `end` */
          }
          return;
        }
        if (this.ended) return;
        if (next.done) {
          this.open.delete(end);
          try {
            c.close();
          } catch {
            /* ended by `end` */
          }
        } else c.enqueue(next.value);
      },
      cancel: (reason) => {
        this.open.delete(end);
        return reader.cancel(reason);
      },
    });
    if (response) this.pending.get(response)?.done();
    return new Response(body, init);
  }

  /** Ends every tracked stream; a stream that comes later is ended at once. */
  end(): void {
    this.ended = true;
    for (const end of [...this.open]) end();
  }
}
