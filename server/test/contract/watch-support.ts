/**
 * Helpers for the change watcher contract files (`change-events`, `macwatch-events`, `node-status`, `size-store-fresh-api`): an agent that
 * runs with a change watcher, and a reader for the NDJSON change stream.
 *
 * These files need a real kernel watcher. They run on an agent that started as a child process (`spawn` mode) and whose
 * `/api/node-status` says the watcher is ready: the TS agent and `filedeckd` on macOS. Everywhere else they are skipped with the reason
 * below (the TAP skip gate allows exactly that text).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentUnderTest, ContractUnsupported, contractMode, dropFixtureRoot, fixtureRoot, type AgentUnderTest } from "./agent-under-test.ts";

export const NO_WATCHER = "no change watcher is ready on this agent here";
/** Set where the agent must have a watcher (the macOS leg of the Rust agent): a missing watcher fails the test instead of skipping it. */
const required = (): boolean => process.env.FILEDECK_CONTRACT_REQUIRE_WATCHER === "1";
/** An agent that said it runs no watcher: the other files do not wait for it again. */
let none = false;
/** The event socket belongs to an agent that runs as its own process. */
export const NO_SOCKET = "the event socket needs an agent started as a child process";
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface NodeStatus {
  sampledAt: number;
  sizeStore: { available: boolean; damaged: boolean };
  roots: { path: string; scannedAt: number | null; fullScan: boolean; state: string }[];
  watcher: { kind: string; running: boolean; ready: boolean; mounts: number; watched: number; covered: number; unsupported: number; aliases: number; unwatched: number; excluded: number; backlog: number; lostEvents: number; unresolved: number | null; unwatchedPaths: string[]; coverage: { path: string; state: string }[] };
  journal: { serving: boolean; epoch: string | null; oldestCursor: string | null; newestCursor: string | null; oldestAgeMs: number; bytes: number; subscribers: { socket: number; http: number; internal: number }; lagMs: number; overflows: number; dropped: number };
}

export async function status(app: AgentUnderTest): Promise<NodeStatus> {
  const r = await app.request("/api/node-status");
  if (r.status !== 200) throw new Error(`node-status: ${r.status} ${await r.text()}`);
  return (await r.json()) as NodeStatus;
}

export interface Watched {
  app: AgentUnderTest;
  root: string;
  /** a folder outside the served one, for the tests that look at what is not reported */
  outside: string;
  /** the watcher covers the whole tree (`/`), so stored sizes can be vouched for */
  covers: boolean;
}

/**
 * Starts an agent with a watcher and waits for it to be ready. `ContractUnsupported` (a skip) when it is not, or the harness cannot start
 * an agent of its own.
 */
export async function withWatchedAgent(o: { env?: Record<string, string>; setup?: (root: string) => void; needCoverage?: boolean }, fn: (w: Watched) => Promise<void>): Promise<void> {
  if (contractMode() !== "spawn" || none) {
    if (required()) throw new Error("FILEDECK_CONTRACT_REQUIRE_WATCHER=1 needs the spawn mode and an agent with a watcher");
    throw new ContractUnsupported(NO_WATCHER);
  }
  const root = fixtureRoot("filedeck-watch-");
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-watch-state-")));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-watch-outside-")));
  let app: AgentUnderTest | undefined;
  try {
    o.setup?.(root);
    app = await agentUnderTest({ root, env: { FILEDECK_INDEX_DIR: state, FILEDECK_DU_WAIT_MS: "60000", FILEDECK_NODE: "w1", ...o.env } });
    let st: NodeStatus | undefined;
    for (let i = 0; i < 600; i++) {
      const r = await app.request("/api/node-status");
      if (r.status === 200) {
        st = (await r.json()) as NodeStatus;
        if (st.watcher.ready) break;
        // a watcher that is not running after a few seconds is not going to run (no kernel support, no helper)
        if (!st.watcher.running && i >= 60) break;
      } else {
        await r.body?.cancel();
        if (r.status === 404) break; // an agent without node-status
      }
      await sleep(50);
    }
    if (!st?.watcher.ready) {
      if (required()) throw new Error(`FILEDECK_CONTRACT_REQUIRE_WATCHER=1 and the watcher is not ready: ${JSON.stringify(st?.watcher)}`);
      if (!st?.watcher.running) none = true;
      throw new ContractUnsupported(NO_WATCHER);
    }
    const covers = st.watcher.coverage.some((c) => c.path === "/" && c.state === "watched");
    if (o.needCoverage && !covers) {
      if (required()) throw new Error(`FILEDECK_CONTRACT_REQUIRE_WATCHER=1 and the watcher does not cover the served folder: ${JSON.stringify(st.watcher.coverage)}`);
      throw new ContractUnsupported(NO_WATCHER);
    }
    // (a short pause: the system's first events for the fixture may still be on their way)
    await sleep(300);
    await fn({ app, root, outside, covers });
  } finally {
    await app?.close();
    dropFixtureRoot(root);
    fs.rmSync(state, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

export interface ChangeEvent {
  cursor?: string;
  time?: number;
  node?: string;
  kind: string;
  dir?: boolean;
  path?: string;
  from?: string;
  labels?: Record<string, string>;
  scope?: string;
  reason?: string;
  window?: { from: number; to?: number };
  unwatched?: string[];
}

/** The change stream of an agent, read as it comes. */
export class Stream {
  readonly lines: ChangeEvent[] = [];
  private ac = new AbortController();
  private done: Promise<void>;
  status = 0;

  private constructor(private res: Response) {
    this.status = res.status;
    this.done = this.pump();
  }

  static async open(app: AgentUnderTest, query = ""): Promise<Stream> {
    const ac = new AbortController();
    const res = await app.request("/api/v1/changes" + (query ? "?" + query : ""), { signal: ac.signal });
    const s = new Stream(res);
    s.ac = ac;
    return s;
  }

  private async pump() {
    if (this.res.status !== 200 || !this.res.body) return;
    const reader = this.res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const l = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (l) this.lines.push(JSON.parse(l) as ChangeEvent);
        }
      }
    } catch {
      /* aborted */
    }
  }

  /** Waits until a line passes `f` (and gives it). Throws with what was seen when it does not come. */
  async waitFor(f: (e: ChangeEvent) => boolean, ms = 20_000): Promise<ChangeEvent> {
    const t0 = Date.now();
    for (;;) {
      const hit = this.lines.find(f);
      if (hit) return hit;
      if (Date.now() - t0 > ms) throw new Error(`no such event within ${ms} ms; seen: ${JSON.stringify(this.lines.slice(-12))}`);
      await sleep(25);
    }
  }

  /** Lines of kinds other than `ping` and `ready` */
  get changes(): ChangeEvent[] {
    return this.lines.filter((l) => l.kind !== "ping" && l.kind !== "ready");
  }

  async close() {
    this.ac.abort();
    await this.done;
  }
}

export const is = (kind: string, p: string) => (e: ChangeEvent) => e.kind === kind && e.path === p;

export function write(root: string, rel: string, data = "x") {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
}
