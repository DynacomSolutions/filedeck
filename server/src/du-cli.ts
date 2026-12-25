/** `filedeck du`: GNU du look-alike on top of the hub's `GET /api/nodes/<node>/api/du` (see props.ts for the 202 + job polling contract). */
import { hubToken } from "./cli-auth.ts";

/** The hub a run uses when FILEDECK_URL is not set. The same default as the fs commands (ls, stat, cat, cp). */
export const DEFAULT_HUB = "https://files.dynacom.dev";

export interface DuOptions {
  summarize: boolean;
  human: boolean;
  depth: number | undefined;
  all: boolean;
  oneFileSystem: boolean;
  apparent: boolean;
  fresh: boolean;
  json: boolean;
  /** Answer from stored sizes without waiting for a scan (`cachedOnly=1`). */
  cached: boolean;
  /** Answer from stored sizes at once (`refresh=auto`); the hub starts one background scan for parts that are out of date. Never waits for it. The default; `--fresh` and `--cached` turn it off. */
  refreshAuto: boolean;
  /** Seconds in total; 0 follows a live job with no cap. */
  timeout: number;
  targets: { node: string; path: string }[];
}

/** Default cap in seconds for following a scan; `--timeout 0` removes it. */
export const DEFAULT_TIMEOUT = 600;

export const USAGE = `usage: filedeck du [-s] [-h] [-d N] [-a] [-x] [--apparent-size] [--fresh | --cached] [--json] [--timeout SECONDS] node:/path...
  -s, --summarize     only a total for each argument (same as -d 0)
  -h, --human-readable  sizes like 1.5K, 23M
  -d, --max-depth=N   print entries only N or fewer levels below the argument (0 to 64)
  -a, --all           also print files
  -x, --one-file-system  stay on the argument's filesystem and omit other mounts
      --apparent-size print apparent sizes (bytes) instead of disk usage
      (default)       answer from stored sizes at once; if they are out of date, the hub also starts one background scan (not waited for)
      --fresh         wait for a walk: re-read every folder instead of reusing stored sizes
      --cached        answer from stored sizes only, without waiting for a scan
      --refresh-auto  accepted; the same as the default
      --json          print the hub's answer as JSON, with the mount point for each entry
      --timeout SECONDS  give up after this long in total (default: 600; 0 follows a live job until it ends)
environment: FILEDECK_URL (hub base URL, default https://files.dynacom.dev), FILEDECK_TOKEN (read-only API token) or FILEDECK_TOKEN_FILE (file that holds it)
            in a pod the token is optional: it is /var/run/secrets/filedeck/token (a projected ServiceAccount token)
exit status: 0 success, 1 an argument failed, 2 usage or configuration error, 130 interrupted (Ctrl-C)`;

export class UsageError extends Error {}

export function parseArgs(argv: string[]): DuOptions {
  const o: DuOptions = { summarize: false, human: false, depth: undefined, all: false, oneFileSystem: false, apparent: false, fresh: false, cached: false, refreshAuto: false, json: false, timeout: DEFAULT_TIMEOUT, targets: [] };
  const depth = (v: string | undefined) => {
    if (v === undefined || !/^\d+$/.test(v)) throw new UsageError(`invalid maximum depth '${v ?? ""}'`);
    return Number(v);
  };
  let rest = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (rest || a === "-" || !a.startsWith("-")) {
      const k = a.indexOf(":/");
      if (k < 1) throw new UsageError(`'${a}' is not node:/path`);
      o.targets.push({ node: a.slice(0, k), path: a.slice(k + 1) });
    } else if (a === "--") rest = true;
    else if (a.startsWith("--")) {
      const [name, val] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
      if (name === "--summarize") o.summarize = true;
      else if (name === "--human-readable") o.human = true;
      else if (name === "--all") o.all = true;
      else if (name === "--one-file-system" && val === undefined) o.oneFileSystem = true;
      else if (name === "--apparent-size") o.apparent = true;
      else if (name === "--fresh") o.fresh = true;
      else if (name === "--cached") o.cached = true;
      else if (name === "--refresh-auto") o.refreshAuto = true;
      else if (name === "--json") o.json = true;
      else if (name === "--timeout") {
        const v = val ?? argv[++i];
        if (v === undefined || !/^\d+$/.test(v)) throw new UsageError(`invalid timeout '${v ?? ""}'`);
        o.timeout = Number(v);
      } else if (name === "--max-depth") o.depth = depth(val ?? argv[++i]);
      else throw new UsageError(`unrecognized option '${a}'`);
    } else {
      for (let j = 1; j < a.length; j++) {
        const f = a[j];
        if (f === "s") o.summarize = true;
        else if (f === "h") o.human = true;
        else if (f === "a") o.all = true;
        else if (f === "x") o.oneFileSystem = true;
        else if (f === "d") {
          o.depth = depth(a.slice(j + 1) || argv[++i]);
          break;
        } else throw new UsageError(`invalid option -- '${f}'`);
      }
    }
  }
  if (!o.targets.length) throw new UsageError("missing node:/path operand");
  if (o.summarize && o.depth !== undefined && o.depth !== 0) throw new UsageError("summarizing conflicts with --max-depth=" + o.depth);
  if (o.cached && o.fresh) throw new UsageError("--cached conflicts with --fresh");
  if (o.refreshAuto && (o.fresh || o.cached)) throw new UsageError("--refresh-auto conflicts with --fresh and --cached");
  if (!o.fresh && !o.cached) o.refreshAuto = true; // the default: answer at once, the hub scans stale parts in the background
  if (o.summarize) o.depth = 0;
  if (o.depth !== undefined && o.depth > 64) throw new UsageError("maximum depth is 64");
  return o;
}

/** GNU du -h: powers of 1024, rounded up, one decimal below 10, no suffix below 1024. */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return String(bytes);
  let v = bytes;
  let u = 0;
  const units = "KMGTPEZY";
  while (v >= 1024 && u < units.length) {
    v /= 1024;
    u++;
  }
  // ceil to the precision shown, then carry when rounding reaches 1024 (or 10.0 -> 10)
  let s = v < 10 ? Math.ceil(v * 10) / 10 : Math.ceil(v);
  if (s >= 1024 && u < units.length) {
    s = 1;
    u++;
  }
  return (s < 10 && Number.isInteger(s) ? s.toFixed(1) : String(s)) + units[u - 1];
}

/** Default du unit: 1 KiB blocks, rounded up. */
export const blocks = (bytes: number) => Math.ceil(bytes / 1024);

export interface DuEntryJson {
  path: string;
  mount?: string;
  /** "mount": a mount point below the folder (another filesystem), never counted in it; sizes from its own scan when `scannedAt` is set */
  type: string;
  bytes: number;
  diskBytes: number;
  scannedAt?: number;
  /** a folder a scan has entered and not finished: what it counted so far */
  partial?: boolean;
}
export interface DuAnswer {
  path: string;
  entries: DuEntryJson[];
  cached: boolean;
  truncated: boolean;
  watched: boolean;
  /** milliseconds since the stored row of the folder was scanned (absent when it is not a finished scan) */
  ageMs?: number;
  /** with `refresh=auto` on stale rows: the background scan that was started or joined */
  refreshJobId?: string;
  /** Descendant scans that must end before a complete walk can start. */
  blockedBy?: string[];
  /**
   * the rows may be out of date: another process is writing the store (a rolling deploy) or a scan of an overlapping folder is running (no job was started),
   * the walk reused rows on their age while the change watcher was running, or a change was reported after the scan
   */
  stale?: boolean;
  /** some folders are not finished by a scan (running, or stopped by an agent restart): their sizes are what it counted so far */
  partial?: boolean;
  /** the agent could not read the whole answer (the entries before it are good) */
  error?: string;
  /** opaque cursor when more entries are available on the next page */
  nextCursor?: string;
}

/** The API lists folders level by level; du lists children before their parent, in path order. */
export function postOrder(entries: DuEntryJson[]): DuEntryJson[] {
  const seg = (p: string) => p.split("/").filter(Boolean);
  const sorted = entries.map((e) => ({ e, s: seg(e.path) })).sort((a, b) => {
    for (let i = 0; i < Math.min(a.s.length, b.s.length); i++) if (a.s[i] !== b.s[i]) return (a.s[i] as string) < (b.s[i] as string) ? -1 : 1;
    return a.s.length - b.s.length;
  });
  const out: DuEntryJson[] = [];
  const open: { e: DuEntryJson; s: string[] }[] = [];
  const closeTo = (s: string[]) => {
    while (open.length && !(s.length > open.at(-1)!.s.length && open.at(-1)!.s.every((x, i) => x === s[i]))) out.push(open.pop()!.e);
  };
  for (const x of sorted) {
    closeTo(x.s);
    if (x.e.type === "dir") open.push(x);
    else out.push(x.e);
  }
  closeTo([]);
  return out;
}

/** A mount point never scanned on its own has no size to print: it is only named on stderr (see `mountNotes`). */
export function formatLines(node: string, ans: DuAnswer, o: Pick<DuOptions, "human" | "apparent">): string[] {
  return postOrder(ans.entries.filter((e) => e.type !== "mount" || e.scannedAt !== undefined)).map((e) => {
    const b = o.apparent ? e.bytes : e.diskBytes;
    return `${o.human ? humanSize(b) : blocks(b)}\t${node}:${e.path}`;
  });
}

/** One stderr line per mount point in the answer: like du -x, another filesystem is not counted in the folder above it. */
export function mountNotes(node: string, ans: DuAnswer): string[] {
  return ans.entries
    .filter((e) => e.type === "mount")
    .map((e) => `filedeck du: ${node}:${e.path}: another filesystem (mount point), not counted in the folders above it${e.scannedAt === undefined ? `; run filedeck du ${node}:${e.path} for its size` : "; its line shows its own stored size"}`);
}

export interface RunIo {
  fetch: typeof fetch;
  out: (s: string) => void;
  err: (s: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Aborted on Ctrl-C. */
  signal?: AbortSignal;
}

/** Seconds of one job request: the hub holds it until the job ends (long poll), so there is no poll interval. */
export const JOB_WAIT_S = 20;

/** Page size requested for depth 1 and depth 2 reads so large directories stay responsive across proxies. */
export const DU_PAGE_LIMIT = 500;

interface Job {
  state: string;
  error?: string;
  progress?: { entries: number; totalEntries: number; bytes: number; current: string };
}

class Transient extends Error {}
class Interrupted extends Error {}

export async function run(argv: string[], env: Record<string, string | undefined>, io: RunIo): Promise<number> {
  let o: DuOptions;
  if (argv.includes("--help")) {
    io.out(USAGE + "\n");
    return 0;
  }
  try {
    o = parseArgs(argv);
  } catch (e) {
    io.err(`filedeck du: ${(e as Error).message}\n${USAGE}\n`);
    return 2;
  }
  const base = (env.FILEDECK_URL || DEFAULT_HUB).replace(/\/+$/, "");
  if (!hubToken(env)) {
    io.err("filedeck du: set FILEDECK_TOKEN or FILEDECK_TOKEN_FILE (in a pod: mount the projected token, see the filedeck-du skill)\n");
    return 2;
  }
  const deadline = o.timeout === 0 ? Infinity : io.now() + o.timeout * 1000;
  const stopIfAsked = () => {
    if (io.signal?.aborted) throw new Interrupted();
  };
  const get = async (url: string) => {
    let r: Response;
    try {
      r = await io.fetch(url, { headers: { "x-filedeck-token": hubToken(env) ?? "" }, redirect: "manual", signal: AbortSignal.any([...(io.signal ? [io.signal] : []), ...(deadline === Infinity ? [] : [AbortSignal.timeout(Math.max(1, deadline - io.now()))])]) });
    } catch (e) {
      stopIfAsked();
      throw new Transient(`cannot reach ${base}: ${(e as Error).message}`);
    }
    if (r.status === 401) throw new Error("the hub rejected FILEDECK_TOKEN (401)");
    if (r.status === 403) throw new Error("the hub refused the request (403)");
    return r;
  };
  // Waits through 502/503/504 and network errors (backoff 1 s to 15 s) until the deadline; one notice per streak.
  // With lostOk, a 404 is returned to the caller instead (the job is gone).
  let answered = false; // per target: the hub has given a non-transient answer
  const patient = async (url: string, label: string, lostOk = false): Promise<Response> => {
    let wait = 1000;
    let last = "";
    let plain = "";
    for (let said = false, n = 1; ; said = true, n++) {
      try {
        const r = await get(url);
        if (![502, 503, 504].includes(r.status)) {
          answered = true;
          return r;
        }
        last = `hub answered HTTP ${r.status}`;
        plain = `HTTP ${r.status}: ${r.statusText}`;
      } catch (e) {
        if (!(e instanceof Transient)) throw e;
        last = plain = e.message;
      }
      // A wrong URL or a dead hub must not hang for the whole timeout: patience starts with the first real answer.
      if (!answered && n >= 3) throw new Error(plain);
      stopIfAsked();
      if (io.now() >= deadline) throw new Error(`timed out after ${o.timeout} s (${last})`);
      if (!said) io.err(`filedeck du: ${label}: ${last}, retrying\n`);
      await io.sleep(wait);
      stopIfAsked();
      wait = Math.min(wait * 2, 15000);
    }
  };
  let status = 0;
  for (const t of o.targets) {
    const label = `${t.node}:${t.path}`;
    answered = false;
    let jobId = "";
    let running = false; // a job of ours may still be running on the server
    const api = `${base}/api/nodes/${encodeURIComponent(t.node)}/api`;
    const q = new URLSearchParams({ path: t.path });
    if (o.depth !== undefined) q.set("depth", String(o.depth));
    else q.set("depth", "64");
    if (o.all) q.set("all", "1");
    if (o.oneFileSystem) q.set("oneFileSystem", "1");
    if (o.fresh) q.set("fresh", "1");
    if (o.cached) q.set("cachedOnly", "1");
    if (o.refreshAuto) q.set("refresh", "auto");
    if (o.depth === 1 || o.depth === 2) q.set("limit", String(DU_PAGE_LIMIT));
    const url = `${api}/du?${q}`;
    try {
      let polled = false;
      let r = await patient(url, label);
      if (o.cached && r.status === 204) {
        io.err(`filedeck du: ${label}: not stored yet; run without --cached to scan it\n`);
        status = 1;
        continue;
      }
      let rejoined = false;
      while (r.status === 202) {
        polled = true;
        jobId = ((await r.json()) as { jobId: string }).jobId;
        running = true;
        let lost = false;
        for (;;) {
          stopIfAsked();
          if (io.now() > deadline) throw new Error(`timed out after ${o.timeout} s`);
          const asked = io.now();
          const jr = await patient(`${api}/jobs/${encodeURIComponent(jobId)}?wait=${JOB_WAIT_S}`, label);
          if (jr.status === 404 && !rejoined) {
            // Job lost (agent restart): the same request starts or joins a scan.
            rejoined = true;
            io.err(`filedeck du: ${label}: job lost, asking for the scan again\n`);
            r = await patient(url, label);
            lost = true;
            break;
          }
          rejoined = false;
          if (!jr.ok) throw new Error(`job ${jobId}: HTTP ${jr.status}`);
          const j = (await jr.json()) as Job;
          if (j.state === "done") break;
          if (j.state === "failed" || j.state === "canceled") running = false;
          if (j.state === "failed" || j.state === "canceled") throw new Error(`scan ${j.state}${j.error ? `: ${j.error}` : ""}`);
          const p = j.progress;
          io.err(`filedeck du: ${label}: ${j.state}${p ? `, ${p.entries} entries, ${humanSize(p.bytes)}` : ""}\n`);
          // The hub holds the request until the job ends (`?wait=`), so there is no poll interval. An older hub ignores `wait` and answers at once:
          // then (an answer in under a quarter of a second) the CLI waits one second, so it never spins.
          if (io.now() - asked < 250) await io.sleep(1000);
        }
        if (lost) continue;
        running = false;
        r = await patient(url, label); // for a minute the repeat is answered from the scan that just finished
      }
      if (!r.ok) {
        const msg = ((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? r.statusText;
        throw new Error(`HTTP ${r.status}: ${msg}`);
      }
      const firstPage = (await r.json()) as DuAnswer;
      const ans: DuAnswer = { ...firstPage, entries: [...firstPage.entries] };
      delete ans.nextCursor;
      let nextCursor = firstPage.nextCursor;
      const seenCursors = new Set<string>();
      while (nextCursor) {
        if (seenCursors.has(nextCursor)) throw new Error("server repeated pagination cursor");
        seenCursors.add(nextCursor);
        stopIfAsked();
        if (io.now() >= deadline) throw new Error(`timed out after ${o.timeout} s`);
        const pq = new URLSearchParams(q);
        pq.set("cursor", nextCursor);
        if (!pq.has("limit")) pq.set("limit", String(DU_PAGE_LIMIT));
        // Continuation pages should never start a new scan/refresh job on a stale cache.
        pq.delete("fresh");
        pq.delete("refresh");
        pq.set("cachedOnly", "1");
        const pr = await patient(`${api}/du?${pq}`, label);
        if (pr.status === 204) break;
        if (!pr.ok) {
          const msg = ((await pr.json().catch(() => null)) as { error?: string } | null)?.error ?? pr.statusText;
          throw new Error(`HTTP ${pr.status}: ${msg}`);
        }
        const page = (await pr.json()) as DuAnswer;
        ans.entries.push(...page.entries);
        if (page.truncated) ans.truncated = true;
        if (page.partial) ans.partial = true;
        if (page.stale) ans.stale = true;
        if (page.error && !ans.error) ans.error = page.error;
        nextCursor = page.nextCursor;
      }
      if (o.oneFileSystem && ans.entries.some((e) => e.mount === undefined || e.type === "mount"))
        throw new Error("the agent does not support --one-file-system");
      if (o.json) io.out(JSON.stringify({ node: t.node, ...ans }) + "\n");
      else for (const l of formatLines(t.node, ans, o)) io.out(l + "\n");
      for (const l of mountNotes(t.node, ans)) io.err(l + "\n");
      if (ans.partial) io.err(`filedeck du: ${label}: a scan has not finished some of these folders (it is running, or an agent restart stopped it); their sizes count only what it has finished so far\n`);
      if (ans.blockedBy) io.err(`filedeck du: ${label}: a complete scan waits for running descendant scans${ans.blockedBy.length ? " of " + ans.blockedBy.join(", ") : ""}; run the command again after they finish\n`);
      if (ans.error) throw new Error(`the answer is incomplete: ${ans.error}`);
      if (ans.truncated) io.err(`filedeck du: ${label}: the answer hit the entry limit, not every folder is listed\n`);
      if (o.refreshAuto && ans.stale) io.err(`filedeck du: ${label}: answered from stored sizes${ans.ageMs !== undefined ? ` (${Math.round(ans.ageMs / 1000)} s old)` : ""}; ${ans.refreshJobId ? `a refresh scan runs (job ${ans.refreshJobId}); run the command again later for newer sizes` : "no refresh scan was started"}\n`);
      else if (ans.stale) io.err(`filedeck du: ${label}: sizes may be out of date (another scan or a deploy is running, or rows older than the change watcher were reused); run the command again in a moment, or use --fresh to re-read\n`);
      // A repeat after our own job is cached by contract, but that scan just ran: only say so when nobody scanned for us.
      if (ans.cached && !polled) {
        const oldest = Math.min(...ans.entries.map((e) => e.scannedAt ?? Infinity));
        const age = Number.isFinite(oldest) ? ` (oldest folder scanned ${Math.max(0, Math.round((io.now() - oldest) / 60000))} min ago)` : "";
        io.err(`filedeck du: ${label}: answered from stored sizes${age}${ans.watched ? "" : "; changes since may be missing, use --fresh to re-read"}\n`);
      }
    } catch (e) {
      const stopped = e instanceof Interrupted;
      io.err(`filedeck du: ${label}: ${stopped ? "interrupted" : (e as Error).message}\n`);
      // The job is not cancelled; the same request joins it, so rerunning the command resumes the wait.
      if (jobId && running)
        io.err(`filedeck du: ${label}: job ${jobId} keeps running on the server; run the same command again to rejoin it\n`);
      status = stopped ? 130 : 1;
      if (stopped) break;
    }
  }
  return status;
}
