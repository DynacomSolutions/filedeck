import type { Hono } from "hono";

/**
 * Readiness of the hub (`/readyz`): a real warm check, and not the liveness answer. Ready means that the page shell renders and the vault answers a read. From the start
 * of a drain (SIGTERM) it is 503, so the pod gets no new work. Liveness (`/healthz`) stays a plain answer on the same listener: a hub that is draining is alive.
 *
 * `registerReadyz` is the same function as in vault-switch.ts of the vault writer switch (FileDeck #328): that branch passes its `VaultSwitch`, which has the same three
 * methods, and the two files then meet in one.
 */
export interface Readiness {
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
export function registerReadyz(app: Hono, sw: Readiness, warm: () => Promise<void>) {
  app.get("/readyz", async (c) => {
    try {
      if (!sw.warm()) return c.text("not ready", 503);
      await warm();
    } catch {
      return c.text("not ready", 503);
    }
    sw.readyServed();
    return c.text("ready");
  });
}

/**
 * The proxied streams of the hub (event feeds of the agents, the merged change feed): they never end by themselves, so a drain would wait for them for ever. `track`
 * passes a long lived answer on and remembers how to end it; `end` ends them all, and each client reconnects through the router to a pod that is ready.
 * Any other answer is returned as it is.
 */
export class StreamDrain {
  private readonly open = new Set<() => void>();
  private ended = false;

  track(res: Response): Response {
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!res.body || !(type.startsWith("text/event-stream") || type.startsWith("application/x-ndjson"))) return res;
    if (this.ended) {
      void res.body.cancel().catch(() => undefined);
      return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
    }
    const reader = res.body.getReader();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const end = () => {
      this.open.delete(end);
      void reader.cancel().catch(() => undefined);
      try {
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
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  /** Ends every tracked stream; a stream that comes later is ended at once. */
  end(): void {
    this.ended = true;
    for (const end of [...this.open]) end();
  }
}
