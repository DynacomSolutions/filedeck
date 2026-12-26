import { createHash, timingSafeEqual } from "node:crypto";
import { statSync, watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Grants: each one is a read-only access with its own token and its own scope. The hub reads the list from a JSON file and each token from a file
 * (both mounted by the chart) and reads them again when a folder that holds one of them changes (`fs.watch`, no timer: a kubelet update swaps the
 * `..data` link, which is an event of the folder), so a grant that is removed, or whose token or scope changes, stops working with
 * no restart. A grant never gives more than the tools do (every tool only reads); it gives less: only the tools and resources it names.
 *
 * File format: an array of `{ "id", "tokenFile", "resources": [...], "tools": [...], "account"? }`.
 */

export interface Grant {
  id: string;
  /** hash of the id, the scope, the paths, the account and the token: it changes when any of them changes */
  fingerprint: string;
  resources: readonly string[];
  tools: readonly string[];
  paths?: readonly string[];
  account?: string;
  tokenDigest: Buffer;
}

/**
 * Normalizes a POSIX path for ACL validation and matching.
 * Returns undefined if the path contains NUL bytes, is not absolute, or has `..` traversal segments.
 */
export function normalizeAclPath(raw: string): string | undefined {
  if (!raw || raw.includes("\0") || !raw.startsWith("/")) return undefined;
  const parts = raw.split("/").filter(Boolean);
  if (parts.some((p) => p === ".." || p === ".")) return undefined;
  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

/**
 * Validates and normalizes an optional `paths` array from a grant entry.
 * Returns `{ ok: true, paths }` or `{ ok: false, error }`.
 */
function parseGrantPaths(v: unknown): { ok: true; paths: string[] | undefined } | { ok: false; error: string } {
  if (v === undefined) return { ok: true, paths: undefined };
  if (!Array.isArray(v) || v.length === 0) return { ok: false, error: "paths must be a non-empty array of absolute POSIX paths" };
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string" || !item) return { ok: false, error: "each path in paths must be a non-empty string" };
    const norm = normalizeAclPath(item);
    if (!norm) return { ok: false, error: `invalid path in paths: ${JSON.stringify(item)}` };
    if (!out.includes(norm)) out.push(norm);
  }
  return { ok: true, paths: out };
}

export const GRANT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MIN_TOKEN = 16;
/** Read errors that pass: the grant keeps its last token. Any other error turns the grant off. */
const TRANSIENT = new Set(["EIO", "EBUSY", "EAGAIN", "EINTR", "EMFILE", "ENFILE"]);
const dirId = (d: string): string | undefined => {
  try {
    const st = statSync(d);
    return `${st.dev}:${st.ino}`;
  } catch {
    return undefined;
  }
};
const digest = (s: string) => createHash("sha256").update(s).digest();

/**
 * A resource entry is a URI template (it has `{name}` parts; each matches one path segment), a URI prefix (it ends with `/`: every URI that has it
 * as its beginning, also when it has `{name}` parts) or a single URI (the rest: an exact match only, so `filedeck://nodes` is the node list and
 * nothing below it). Entries and URIs are compared one path segment at a time.
 */
interface Pattern {
  segments: string[];
  /** the entry ends with `/`: a URI that has these segments first, and at least one more, matches */
  prefix: boolean;
}

const patternOf = (entry: string): Pattern => {
  const prefix = entry.endsWith("/");
  const segments = entry.split("/");
  if (prefix) segments.pop();
  return { segments, prefix };
};

const wildcard = (seg: string) => seg.includes("{");
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const segmentRegExp = (seg: string) => new RegExp(`^${seg.split(/\{[^}]*\}/).map(escapeRe).join("[^/]+")}$`);

/** Whether a segment pattern matches a literal segment. */
const segmentMatches = (pattern: string, literal: string): boolean => (wildcard(pattern) ? segmentRegExp(pattern).test(literal) : pattern === literal);

/** Whether some literal segment matches both patterns. With two wildcards the literal beginnings and endings must agree (a safe answer: it can say yes too often, never no). */
function segmentsOverlap(a: string, b: string): boolean {
  if (!wildcard(a)) return segmentMatches(b, a);
  if (!wildcard(b)) return segmentMatches(a, b);
  const head = (s: string) => s.slice(0, s.indexOf("{"));
  const tail = (s: string) => s.slice(s.lastIndexOf("}") + 1);
  const [ha, hb, ta, tb] = [head(a), head(b), tail(a), tail(b)];
  return (ha.startsWith(hb) || hb.startsWith(ha)) && (ta.endsWith(tb) || tb.endsWith(ta));
}

export function uriMatches(entry: string, uri: string): boolean {
  const e = patternOf(entry);
  const u = uri.split("/");
  if (e.prefix ? u.length <= e.segments.length : u.length !== e.segments.length) return false;
  return e.segments.every((seg, i) => segmentMatches(seg, u[i]!));
}

/**
 * Whether some URI of a resource template (`filedeck://nodes/{node}/status`) is matched by an entry. The grant lists a template only when it can read
 * at least one URI of it. The template has a fixed number of segments, and an entry is compared with it segment by segment.
 */
export function couldMatch(entry: string, template: string): boolean {
  const e = patternOf(entry);
  const t = template.split("/");
  if (e.prefix ? t.length <= e.segments.length : t.length !== e.segments.length) return false;
  return e.segments.every((seg, i) => segmentsOverlap(seg, t[i]!));
}

/**
 * Tools that enforce `grant.paths` (or only expose node names).
 * When a grant sets `paths`, every tool outside this allowlist is default-denied
 * so non-path-aware tools (and any future tools) cannot leak paths outside `grant.paths`.
 */
export const PATH_SCOPED_TOOLS: ReadonlySet<string> = new Set([
  "filedeck_nodes",
  "filedeck_du",
  "filedeck_list",
  "filedeck_stat",
  "filedeck_change_events",
]);

/**
 * Resources that are safe when a grant sets `paths`.
 * Every other resource (`status`, `scans`, `jobs`, `hub/jobs`, `jobs/{id}`) is default-denied
 * when `grant.paths` is set, while `allowsNode(node)` still checks `filedeck://nodes/<node>/`.
 */
export const PATH_SCOPED_RESOURCES: ReadonlySet<string> = new Set([
  "filedeck://nodes",
]);

/** What a session may do: the grant's tools, resources, and optional path prefixes. */
export class Scope {
  constructor(private readonly grant: Pick<Grant, "tools" | "resources" | "paths">) {}

  get allowedPaths(): readonly string[] | undefined {
    return this.grant.paths;
  }

  allowsTool(name: string): boolean {
    if (this.grant.paths && !PATH_SCOPED_TOOLS.has(name)) return false;
    return this.grant.tools.includes("*") || this.grant.tools.includes(name);
  }

  /**
   * Checks whether `rawPath` is allowed by the grant's optional `paths` ACL.
   * When `grant.paths` is undefined, returns true (Hub/Agent account ACL still applies).
   * Matches strictly on POSIX path segment boundaries (`/` matches all; `/data/media` matches
   * `/data/media` and `/data/media/sub`, never `/data/media2`). Rejects NUL bytes, relative paths,
   * and `.` / `..` traversal segments.
   */
  allowsPath(rawPath: string): boolean {
    const allowed = this.grant.paths;
    if (!allowed) return true;
    const norm = normalizeAclPath(rawPath);
    if (!norm) return false;
    return allowed.some((prefix) => prefix === "/" || norm === prefix || norm.startsWith(`${prefix}/`));
  }

  allowsResource(uri: string): boolean {
    if (this.grant.paths && !PATH_SCOPED_RESOURCES.has(uri)) return false;
    return this.grant.resources.some((e) => uriMatches(e, uri));
  }

  /** Whether the grant may use a resource template at all (some URI of it may match). */
  allowsTemplate(template: string): boolean {
    if (this.grant.paths) return false;
    return this.grant.resources.some((e) => couldMatch(e, template));
  }

  /**
   * A tool with a `node` argument, and the node watches, need the node itself in the grant: the prefix `filedeck://nodes/<node>/` (or a template
   * such as `filedeck://nodes/{node}/`). A grant for one resource of a node (its status, scans or jobs) does not give the tools on that node.
   */
  allowsNode(node: string): boolean {
    const uri = `filedeck://nodes/${encodeURIComponent(node)}/`;
    return this.grant.resources.some((e) => uriMatches(e, uri));
  }

  get allowsHubJobs(): boolean {
    return this.allowsResource("filedeck://hub/jobs");
  }
}

export interface GrantStoreOptions {
  file: string;
  /** reads a file as text; a test sets it to make a read fail or to count reads */
  read?: (file: string) => Promise<string>;
  log?: (msg: string) => void;
}

export class GrantStore {
  private current = new Map<string, Grant>();
  /** one watcher for each folder, with the identity (device and inode) of the folder when it was watched */
  private readonly watchers = new Map<string, { w: FSWatcher; id: string }>();
  /** the folders that the grants file and the token files need */
  private wanted = new Set<string>();
  private files: string[] = [];
  private again = false;
  private stopped = false;
  private readonly warned = new Set<string>();
  private readonly listeners: ((revoked: string[]) => void)[] = [];
  private loaded = false;
  /** the last good token of each grant, by grant id and token file: a changed path never keeps the old token */
  private tokens = new Map<string, string>();
  /** a token was kept after a transient read error: the next request reads the files again */
  private stale = false;
  private loop?: Promise<void>;
  /** the read in `loop` started in the turn that runs now: a change cannot have come after it began */
  private fresh = false;

  constructor(private readonly o: GrantStoreOptions) {}

  private read(file: string, signal?: AbortSignal): Promise<string> {
    return this.o.read ? this.o.read(file) : readFile(file, { encoding: "utf8", signal });
  }

  get ready(): boolean {
    return this.loaded;
  }

  get grants(): Grant[] {
    return [...this.current.values()];
  }

  /** Called with the ids of grants that were removed or changed, after each reload. */
  onRevoked(f: (revoked: string[]) => void): void {
    this.listeners.push(f);
  }

  /** The grant whose token this is. Every grant is compared, so the time does not tell which one is close. */
  match(token: string): Grant | undefined {
    const d = digest(token);
    let found: Grant | undefined;
    for (const g of this.current.values()) if (timingSafeEqual(d, g.tokenDigest)) found = g;
    return found;
  }

  /** Reads the files. Returns false when the list file is unreadable or invalid (the old list stays: a half-written file must not revoke everyone). */
  async reload(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const log = this.o.log ?? ((m: string) => console.error(m));
    let list: unknown;
    try {
      list = JSON.parse(await this.read(this.o.file, signal));
    } catch (e) {
      signal?.throwIfAborted();
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        log(`MCP grants file is not readable JSON, the grants stay as they were: ${(e as Error).message}`);
        return false;
      }
      list = [];
    }
    signal?.throwIfAborted();
    if (!Array.isArray(list)) {
      log("MCP grants file must hold a JSON array, the grants stay as they were");
      return false;
    }
    const next = new Map<string, Grant>();
    const tokens = new Set<string>();
    const nextTokens = new Map<string, string>();
    let kept = false;
    const files: string[] = [];
    for (const raw of list as Record<string, unknown>[]) {
      const id = typeof raw?.id === "string" ? raw.id : "";
      const strings = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string" && x) ? (v as string[]) : undefined);
      const resources = strings(raw?.resources);
      const tools = strings(raw?.tools);
      const parsedPaths = parseGrantPaths(raw?.paths);
      if (!GRANT_ID.test(id) || next.has(id) || !resources?.length || !tools?.length || typeof raw.tokenFile !== "string") {
        log(`MCP grant ${JSON.stringify(id)} is ignored: it needs a unique id (a-z, 0-9, -), resources, tools and tokenFile`);
        continue;
      }
      if (!parsedPaths.ok) {
        log(`MCP grant ${JSON.stringify(id)} is ignored: ${parsedPaths.error}`);
        continue;
      }
      files.push(raw.tokenFile);
      let token: string;
      try {
        token = (await this.read(raw.tokenFile, signal)).trim();
      } catch (e) {
        signal?.throwIfAborted();
        // A missing file, or any error that is not transient, turns the grant off (fail closed). A transient error (a busy mount, a half-swapped link)
        // keeps the old token of the grant; the grant itself is built from the new list entry, so a changed scope still applies.
        const code = (e as NodeJS.ErrnoException).code ?? "";
        const old = TRANSIENT.has(code) ? this.tokens.get(`${id}\0${raw.tokenFile}`) : undefined;
        if (!old) {
          log(`MCP grant ${id} is off: its token file cannot be read`);
          continue;
        }
        log(`MCP grant ${id} stays as it was: its token file cannot be read now (${(e as Error).message})`);
        token = old;
        kept = true;
      }
      if (token.length < MIN_TOKEN) {
        log(`MCP grant ${id} is off: its token is shorter than ${MIN_TOKEN} characters`);
        continue;
      }
      if (tokens.has(token)) {
        log(`MCP grant ${id} is off: it has the same token as another grant`);
        continue;
      }
      tokens.add(token);
      nextTokens.set(`${id}\0${raw.tokenFile}`, token);
      const account = typeof raw.account === "string" && raw.account ? raw.account : undefined;
      const paths = parsedPaths.paths;
      next.set(id, {
        id,
        resources,
        tools,
        ...(paths ? { paths } : {}),
        account,
        tokenDigest: digest(token),
        fingerprint: createHash("sha256").update(JSON.stringify([id, resources, tools, paths ?? null, account ?? null, token])).digest("hex"),
      });
    }
    signal?.throwIfAborted();
    const revoked = [...this.current.values()].filter((g) => next.get(g.id)?.fingerprint !== g.fingerprint).map((g) => g.id);
    this.current = next;
    this.tokens = nextTokens;
    this.stale = kept;
    this.loaded = true;
    this.arm(files);
    if (revoked.length) for (const f of this.listeners) f(revoked);
    return true;
  }

  /** Watches the folders of the grants file and of each token file, one watcher for each folder. A dead watcher is dropped and set again. */
  private arm(files: string[]): void {
    this.wanted = new Set([path.dirname(this.o.file), ...files.map((f) => path.dirname(f))]);
    this.files = files;
    if (this.stopped || !this.started) return;
    for (const [d, e] of this.watchers) {
      if (this.wanted.has(d) && e.id === dirId(d)) continue;
      e.w.close();
      this.watchers.delete(d);
    }
    for (const d of this.wanted) if (!this.watchers.has(d)) this.watchDir(d);
  }

  /**
   * Whether every wanted folder has a live watcher. A watcher is dead when the folder was replaced (a deleted and made again folder, or a mounted
   * Secret whose parent link was swapped: the watcher keeps the old folder and gets no event), or when `watch()` failed. The hub then reads the files
   * on demand, before it checks a token (see `refresh`). It is also false while a token is kept after a transient read error.
   */
  get watching(): boolean {
    if (!this.started || this.stopped) return true;
    if (this.stale) return false;
    for (const d of this.wanted) {
      const e = this.watchers.get(d);
      if (!e || e.id !== dirId(d)) return false;
    }
    return true;
  }

  /** Reads the files again, and sets the watches again, when a watch is dead. Called before a token is checked; costs one `stat` for each folder otherwise. */
  async refresh(): Promise<void> {
    if (this.watching) return;
    // A read that started in an earlier turn (or from `start()`/`watchDir()`) may have read the files before the change that this request waits
    // for: it gets one more read (the flag is one bit, so many requests share it). A `refresh()` read that started in this same turn is joined.
    await (this.loop && this.fresh ? this.loop : this.schedule(true));
  }

  private watchDir(d: string): void {
    const log = this.o.log ?? ((m: string) => console.error(m));
    const id = dirId(d);
    try {
      const w = watch(d, (kind, name) => {
        // the folder itself was renamed or removed: the watcher is dead from now on
        if (kind === "rename" && name === path.basename(d) && this.watchers.get(d)?.w === w) this.watchers.get(d)!.id = "dead";
        this.schedule();
      });
      w.on("error", (e) => {
        // log once for a folder, then watch it again (no timer: a failed watch does not turn into polling)
        if (!this.warned.has(d)) {
          this.warned.add(d);
          log(`MCP grants: the watch of ${d} failed and is set again: ${e.message}`);
        }
        w.close();
        if (this.watchers.get(d)?.w === w) this.watchers.delete(d);
        if (!this.stopped) {
          this.watchDir(d);
          this.schedule();
        }
      });
      if (id === undefined) w.close();
      else this.watchers.set(d, { w, id });
    } catch (e) {
      // not watched: `watching` is false, so every request reads the files again until a watch can be set
      if (!this.warned.has(d)) {
        this.warned.add(d);
        log(`MCP grants: the folder ${d} cannot be watched, the files are read on demand: ${(e as Error).message}`);
      }
    }
  }

  /** Reads the files again after a folder event. Events that come while a read runs make one more read, in order, so the last state always wins. */
  private schedule(fromRefresh = false): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.loop) {
      this.again = true; // one more read after the one that runs: what changed during it is not missed
      return this.loop;
    }
    this.fresh = fromRefresh;
    if (fromRefresh) queueMicrotask(() => (this.fresh = false));
    this.loop = (async () => {
      try {
        do {
          this.again = false;
          await this.reload().catch(() => false);
        } while (this.again && !this.stopped);
      } finally {
        this.loop = undefined;
      }
    })();
    return this.loop;
  }

  private started = false;

  /** Starts the watches. The first read is `reload()`, which the caller makes before this. */
  start(): void {
    this.started = true;
    this.stopped = false;
    this.arm(this.files);
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    for (const e of this.watchers.values()) e.w.close();
    this.watchers.clear();
  }
}
