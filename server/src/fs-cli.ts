/**
 * `filedeck ls`, `filedeck stat`, `filedeck cat` and `filedeck cp`: read-only file access through the hub
 * (`/api/nodes/<node>/api/fs/{list,stat,read}`). The image downloads this file by name next to cli.ts, so it has no
 * imports and uses only Node built-ins.
 */
import fs from "node:fs/promises";
import path from "node:path";

export const FS_USAGE = `       filedeck ls [-l] [-a] [--json] node:/path
       filedeck stat [--json] node:/path
       filedeck cat [--range START-END] node:/path
       filedeck cp [-r] [--progress] node:/path local
  ls      list a folder (-l: type, mode, size, UTC time; -a: include names that start with a dot; --json: the hub's answer)
  stat    size, type, mode and time of one path
  cat     write the bytes of a file to stdout; --range START-END is an inclusive byte range (END is optional)
  cp      download a file with Range requests; -r copies a folder; --progress shows progress on stderr
          A copy that stops can be resumed: run the same command again. The bytes go to <local>.part, and the
          file gets its name only when its size matches the size on the node. If <local> or <local>.part exists,
          the copy continues from its size. A 5xx answer and a network error are tried again 5 times, with backoff.
environment: FILEDECK_URL (hub base URL, default https://files.dynacom.dev), FILEDECK_TOKEN or FILEDECK_TOKEN_FILE
            (sent as a bearer token when set; with sign-in off the hub needs none)
exit status: 0 success, 1 an argument failed, 2 usage error, 130 interrupted (Ctrl-C)`;

export const FS_COMMANDS = ["ls", "stat", "cat", "cp"] as const;
export type FsCommand = (typeof FS_COMMANDS)[number];
export const DEFAULT_HUB = "https://files.dynacom.dev";
/** Tries again after the first failure. */
export const RETRIES = 5;
/** A body that sends nothing for this long is dropped and asked for again (milliseconds). */
export const IDLE_MS = 60_000;

export interface FsIo {
  fetch: typeof fetch;
  out: (s: string) => void;
  err: (s: string) => void;
  /** Raw bytes to stdout; resolves when they are written. */
  write: (b: Uint8Array) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Aborted on Ctrl-C. */
  signal?: AbortSignal;
}

export class UsageError extends Error {}
class Interrupted extends Error {}
class Fatal extends Error {}
class Retryable extends Error {}

export interface Target {
  node: string;
  path: string;
}

export interface FsOptions {
  cmd: FsCommand;
  json: boolean;
  long: boolean;
  hidden: boolean;
  recursive: boolean;
  progress: boolean;
  range: { start: number; end: number | undefined } | undefined;
  target: Target;
  dest: string | undefined;
}

export function parseTarget(a: string): Target {
  const k = a.indexOf(":/");
  if (k < 1) throw new UsageError(`'${a}' is not node:/path`);
  return { node: a.slice(0, k), path: a.slice(k + 1) };
}

export function parseRange(v: string | undefined): { start: number; end: number | undefined } {
  const m = /^(\d+)-(\d*)$/.exec(v ?? "");
  if (!m) throw new UsageError(`invalid range '${v ?? ""}': use START-END, for example 0-1048575`);
  const start = Number(m[1]);
  const end = m[2] === "" ? undefined : Number(m[2]);
  if (!Number.isSafeInteger(start) || (end !== undefined && (!Number.isSafeInteger(end) || end < start))) throw new UsageError(`invalid range '${v}'`);
  return { start, end };
}

export function parseArgs(cmd: string, argv: string[]): FsOptions {
  if (!(FS_COMMANDS as readonly string[]).includes(cmd)) throw new UsageError(`unknown command '${cmd}'`);
  const c = cmd as FsCommand;
  const o: FsOptions = { cmd: c, json: false, long: false, hidden: false, recursive: false, progress: false, range: undefined, target: { node: "", path: "" }, dest: undefined };
  const ops: string[] = [];
  let rest = false;
  /** Throws unless the option applies to this command. */
  const only = (flag: string, ...cmds: FsCommand[]) => {
    if (!cmds.includes(c)) throw new UsageError(`option '${flag}' does not apply to ${c}`);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (rest || a === "-" || !a.startsWith("-")) ops.push(a);
    else if (a === "--") rest = true;
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      const val = eq < 0 ? undefined : a.slice(eq + 1);
      if (name === "--json") {
        only(a, "ls", "stat");
        o.json = true;
      }
      else if (name === "--long") {
        only(a, "ls");
        o.long = true;
      }
      else if (name === "--all") {
        only(a, "ls");
        o.hidden = true;
      }
      else if (name === "--recursive") {
        only(a, "cp");
        o.recursive = true;
      }
      else if (name === "--progress") {
        only(a, "cp");
        o.progress = true;
      }
      else if (name === "--range") {
        only(a, "cat");
        o.range = parseRange(val ?? argv[++i]);
      }
      else throw new UsageError(`unrecognized option '${a}'`);
    } else {
      for (const f of a.slice(1)) {
        if (f === "l") {
          only("-l", "ls");
          o.long = true;
        }
        else if (f === "a") {
          only("-a", "ls");
          o.hidden = true;
        }
        else if (f === "r" || f === "R") {
          only(`-${f}`, "cp");
          o.recursive = true;
        }
        else throw new UsageError(`invalid option -- '${f}'`);
      }
    }
  }
  const want = c === "cp" ? 2 : 1;
  if (ops.length < want) throw new UsageError(c === "cp" ? "missing node:/path or local operand" : "missing node:/path operand");
  if (ops.length > want) throw new UsageError(`extra operand '${ops[want]}'`);
  o.target = parseTarget(ops[0] as string);
  if (c === "cp") o.dest = ops[1];
  return o;
}

interface Entry {
  name: string;
  path: string;
  type: string;
  size: number;
  mtime: number | null;
  mode: number;
  target?: string;
}
interface ListAnswer {
  path: string;
  entries: Entry[];
  truncated: boolean;
}

/** `rwxr-xr-x` from the permission bits. */
export function modeString(type: string, mode: number): string {
  const t = type === "dir" ? "d" : type === "symlink" ? "l" : type === "file" ? "-" : "?";
  let s = "";
  for (let i = 8; i >= 0; i--) s += mode & (1 << i) ? "rwx"[(8 - i) % 3] : "-";
  return t + s;
}

const utc = (ms: number | null) => (ms === null ? "-" : new Date(ms).toISOString().slice(0, 16).replace("T", " "));

export function formatEntry(e: Entry, long: boolean): string {
  const name = e.type === "symlink" && e.target !== undefined ? `${e.name} -> ${e.target}` : e.name;
  if (!long) return name;
  return `${modeString(e.type, e.mode)} ${String(e.size).padStart(12)} ${utc(e.mtime)} ${name}`;
}

const byName = (a: Entry, b: Entry) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
/** A name the hub sends must stay one path part below the folder it came from. */
const safeName = (n: string) => n !== "" && n !== "." && n !== ".." && !n.includes("/") && !n.includes("\0");

function hubBase(env: Record<string, string | undefined>): string {
  return (env.FILEDECK_URL || DEFAULT_HUB).replace(/\/+$/, "");
}

export async function readToken(env: Record<string, string | undefined>): Promise<string | undefined> {
  if (env.FILEDECK_TOKEN) return env.FILEDECK_TOKEN;
  if (env.FILEDECK_TOKEN_FILE) return (await fs.readFile(env.FILEDECK_TOKEN_FILE, "utf8").catch(() => "")).trim() || undefined;
  return undefined;
}

const backoff = (n: number) => Math.min(1000 * 2 ** (n - 1), 15000);
const msg = (e: unknown) => {
  const x = e as Error & { cause?: { message?: string } };
  return x.cause?.message ? `${x.message}: ${x.cause.message}` : x.message;
};

export async function runFs(cmd: string, argv: string[], env: Record<string, string | undefined>, io: FsIo): Promise<number> {
  if (argv.includes("--help")) {
    io.out(FS_USAGE + "\n");
    return 0;
  }
  let o: FsOptions;
  try {
    o = parseArgs(cmd, argv);
  } catch (e) {
    io.err(`filedeck ${cmd}: ${(e as Error).message}\n${FS_USAGE}\n`);
    return 2;
  }
  const base = hubBase(env);
  const token = await readToken(env);
  const apiToken = env.FILEDECK_API_TOKEN || (env.FILEDECK_API_TOKEN_FILE ? (await fs.readFile(env.FILEDECK_API_TOKEN_FILE, "utf8").catch(() => "")).trim() || undefined : undefined);
  const label = `${o.target.node}:${o.target.path}`;
  const api = (op: string, q: Record<string, string>, node = o.target.node) =>
    `${base}/api/nodes/${encodeURIComponent(node)}/api/fs/${op}?${Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
  const stopIfAsked = () => {
    if (io.signal?.aborted) throw new Interrupted();
  };

  /** One request. A network error and a 5xx answer are Retryable; the rest of the bad answers are Fatal. */
  const send = async (url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<Response> => {
    const h: Record<string, string> = { ...headers };
    if (token) h.authorization = `Bearer ${token}`; // never the agent token
    if (apiToken) h["x-filedeck-token"] = apiToken;
    let r: Response;
    try {
      r = await io.fetch(url, { headers: h, redirect: "manual", signal: AbortSignal.any([...(io.signal ? [io.signal] : []), ...(signal ? [signal] : [])]) });
    } catch (e) {
      stopIfAsked();
      throw new Retryable(`cannot reach ${base}: ${msg(e)}`);
    }
    if (r.status >= 500) throw new Retryable(`hub answered HTTP ${r.status}`);
    if (r.status >= 300 && r.status < 400) throw new Fatal(`the hub redirected the request (HTTP ${r.status}); a sign-in page in front of it needs FILEDECK_TOKEN`);
    if (r.status === 401) throw new Fatal("the hub asked for sign-in (401): set FILEDECK_TOKEN or FILEDECK_TOKEN_FILE");
    if (r.status === 403) throw new Fatal("the hub refused the request (403)");
    return r;
  };
  const failText = async (r: Response) => {
    const e = ((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? r.statusText;
    return `HTTP ${r.status}: ${e}`;
  };
  /** Runs `fn` again after a Retryable error, up to RETRIES times in a row; `fn` calls `progress()` to start the count again. */
  const retrying = async <T>(where: string, fn: (progress: () => void) => Promise<T>): Promise<T> => {
    let failures = 0;
    for (;;) {
      try {
        return await fn(() => (failures = 0));
      } catch (e) {
        if (!(e instanceof Retryable)) throw e;
        failures++;
        if (failures > RETRIES) throw new Error(`${e.message} (gave up after ${RETRIES} tries)`);
        io.err(`filedeck ${cmd}: ${where}: ${e.message}, try ${failures} of ${RETRIES} in ${backoff(failures) / 1000} s\n`);
        await io.sleep(backoff(failures));
        stopIfAsked();
      }
    }
  };
  const getJson = <T>(url: string, where: string): Promise<T> =>
    retrying(where, async () => {
      const r = await send(url, {});
      if (!r.ok) throw new Fatal(await failText(r));
      try {
        return (await r.json()) as T;
      } catch (e) {
        throw new Retryable(`the answer was cut: ${msg(e)}`);
      }
    });
  const stat = (p: string) => getJson<Entry>(api("stat", { path: p }), `${o.target.node}:${p}`);
  const list = async (p: string, hidden: boolean): Promise<ListAnswer> => {
    const all: Entry[] = [];
    let cursor: string | undefined;
    let resolvedPath = p;
    let truncated = false;
    for (;;) {
      const q: Record<string, string> = hidden ? { path: p, hidden: "1" } : { path: p };
      if (cursor !== undefined) q.after = cursor;
      const page = await getJson<ListAnswer & { nextCursor?: string }>(api("list", q), `${o.target.node}:${p}`);
      resolvedPath = page.path;
      all.push(...page.entries);
      if (page.nextCursor && page.nextCursor !== cursor) {
        cursor = page.nextCursor;
        continue;
      }
      truncated = Boolean(page.truncated && !page.nextCursor);
      break;
    }
    return { path: resolvedPath, entries: all, truncated };
  };

  /**
   * Reads bytes `start` to `end` (inclusive; to the end of the file when undefined) in order and gives each chunk to `sink`.
   * After a failure it asks again from the next byte it has not given out. Returns the size of the file.
   */
  const readRange = async (p: string, start: number, end: number | undefined, sink: (b: Uint8Array) => Promise<void>, expectTotal?: number): Promise<number> => {
    let pos = start;
    let stop = end;
    let total = expectTotal;
    const where = `${o.target.node}:${p}`;
    await retrying(where, async (progress) => {
      while (stop === undefined || pos <= stop) {
        const idle = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(() => idle.abort(), IDLE_MS);
        };
        try {
          arm();
          const r = await send(api("read", { path: p }), { range: `bytes=${pos}-${stop ?? ""}` }, idle.signal);
          if (r.status === 416) {
            const m = /^bytes \*\/(\d+)$/.exec(r.headers.get("content-range") ?? "");
            const size = m ? Number(m[1]) : undefined;
            if (size !== undefined && pos >= size) {
              if (total !== undefined && total !== size) throw new Fatal("the file changed on the node while it was read");
              total = size;
              return;
            }
            throw new Fatal(await failText(r));
          }
          if (!r.ok) throw new Fatal(await failText(r));
          let size: number;
          if (r.status === 206) {
            const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get("content-range") ?? "");
            if (!m || Number(m[1]) !== pos) throw new Fatal("the hub sent a Content-Range that does not match the request");
            size = Number(m[3]);
          } else {
            if (pos > 0) throw new Fatal("the hub ignored the Range header, so the read cannot continue");
            size = Number(r.headers.get("content-length") ?? NaN);
            if (!Number.isFinite(size)) throw new Fatal("the hub sent no size");
          }
          if (total !== undefined && total !== size) throw new Fatal("the file changed on the node while it was read");
          total = size;
          stop = Math.min(stop ?? size - 1, size - 1);
          if (!r.body) throw new Retryable("the answer has no body");
          const reader = r.body.getReader();
          let got = 0;
          try {
            for (;;) {
              let chunk: ReadableStreamReadResult<Uint8Array>;
              try {
                chunk = await reader.read();
              } catch (e) {
                stopIfAsked();
                throw new Retryable(`the connection broke at byte ${pos}: ${msg(e)}`);
              }
              if (chunk.done) break;
              arm();
              let b = chunk.value;
              if (b.length > stop - pos + 1) b = b.subarray(0, stop - pos + 1);
              if (!b.length) break;
              await sink(b);
              pos += b.length;
              got += b.length;
              progress();
              if (pos > stop) break;
            }
          } finally {
            await reader.cancel().catch(() => undefined);
          }
          if (pos <= stop && !got) throw new Retryable("the answer was empty");
        } catch (e) {
          if (e instanceof Retryable && idle.signal.aborted && !io.signal?.aborted) e = new Retryable(`no data for ${IDLE_MS / 1000} s at byte ${pos}`);
          throw e;
        } finally {
          clearTimeout(timer);
        }
      }
    });
    return total ?? 0;
  };

  /** One file to `dest`: bytes go to `dest.part`, which is renamed to `dest` when its size is the size on the node. */
  const copyFile = async (srcPath: string, dest: string, size: number, mtime: number | null): Promise<void> => {
    const part = dest + ".part";
    const sizeOf = async (f: string) => (await fs.stat(f).catch(() => null))?.size;
    const have = await sizeOf(dest);
    if (have === size) {
      io.err(`filedeck cp: ${dest}: already complete\n`);
      return;
    }
    let from = await sizeOf(part);
    if (from === undefined && have !== undefined) {
      if (have > size) throw new Error(`${dest} is larger (${have} bytes) than the file on the node (${size} bytes); remove it first`);
      io.err(`filedeck cp: ${dest}: continuing from its ${have} bytes\n`);
      await fs.rename(dest, part);
      from = have;
    }
    if (from !== undefined && from > size) throw new Error(`${part} is larger (${from} bytes) than the file on the node (${size} bytes); remove it first`);
    if (from !== undefined && from > 0) io.err(`filedeck cp: ${dest}: resuming at byte ${from} of ${size}\n`);
    from ??= 0;
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const fh = await fs.open(part, from > 0 ? "a" : "w");
    let done = from;
    let last = io.now();
    let lastBytes = from;
    const t0 = last;
    const show = (final: boolean) => {
      if (!o.progress) return;
      const now = io.now();
      if (!final && now - last < 1000) return;
      const rate = (done - lastBytes) / Math.max(1, now - last) * 1000;
      io.err(`filedeck cp: ${dest}: ${done}/${size} bytes (${size ? Math.floor((done / size) * 100) : 100}%)${final ? `, ${((now - t0) / 1000).toFixed(1)} s` : `, ${Math.round(rate)} B/s`}\n`);
      last = now;
      lastBytes = done;
    };
    try {
      if (from < size) {
        await readRange(srcPath, from, undefined, async (b) => {
          let off = 0;
          while (off < b.length) off += (await fh.write(b, off)).bytesWritten;
          done += b.length;
          show(false);
        }, size);
      }
    } finally {
      await fh.close();
    }
    const got = await sizeOf(part);
    if (got !== size) throw new Error(`${part} has ${got ?? 0} bytes, the file on the node has ${size}; run the command again to continue`);
    await fs.rename(part, dest);
    if (mtime !== null) await fs.utimes(dest, new Date(), new Date(mtime)).catch(() => undefined);
    show(true);
  };

  /** A folder to `dest`. Returns false when something was left out. */
  const copyDir = async (srcPath: string, dest: string): Promise<boolean> => {
    stopIfAsked();
    const ans = await list(srcPath, true);
    let ok = true;
    if (ans.truncated) {
      io.err(`filedeck cp: ${o.target.node}:${srcPath}: the hub lists at most 20000 names of a folder, so some are not copied\n`);
      ok = false;
    }
    await fs.mkdir(dest, { recursive: true });
    for (const e of [...ans.entries].sort(byName)) {
      stopIfAsked();
      if (!safeName(e.name)) {
        io.err(`filedeck cp: skipped ${JSON.stringify(e.name)}: not a plain name\n`);
        ok = false;
      } else if (e.type === "dir") ok = (await copyDir(e.path, path.join(dest, e.name))) && ok;
      else if (e.type === "file") {
        try {
          await copyFile(e.path, path.join(dest, e.name), e.size, e.mtime);
        } catch (err) {
          if (err instanceof Interrupted) throw err;
          io.err(`filedeck cp: ${o.target.node}:${e.path}: ${msg(err)}\n`);
          ok = false;
        }
      } else {
        io.err(`filedeck cp: skipped ${o.target.node}:${e.path}: a ${e.type}, not a file or folder\n`);
        ok = false;
      }
    }
    return ok;
  };

  try {
    if (o.cmd === "ls") {
      const ans = await list(o.target.path, o.hidden);
      if (o.json) io.out(JSON.stringify(ans) + "\n");
      else for (const e of [...ans.entries].sort(byName)) io.out(formatEntry(e, o.long) + "\n");
      if (ans.truncated) io.err(`filedeck ls: ${label}: the hub lists at most 20000 names of a folder, so this list is not complete\n`);
    } else if (o.cmd === "stat") {
      const e = await stat(o.target.path);
      if (o.json) io.out(JSON.stringify(e) + "\n");
      else
        io.out(
          [`path: ${e.path}`, `type: ${e.type}`, `size: ${e.size}`, `mode: ${modeString(e.type, e.mode)} (${(e.mode & 0o777).toString(8).padStart(4, "0")})`, `mtime: ${e.mtime === null ? "-" : new Date(e.mtime).toISOString()}`, ...(e.target !== undefined ? [`target: ${e.target}`] : [])].join("\n") + "\n",
        );
    } else if (o.cmd === "cat") {
      await readRange(o.target.path, o.range?.start ?? 0, o.range?.end, io.write);
    } else {
      const src = await stat(o.target.path);
      let dest = o.dest as string;
      const dirDest = dest.endsWith("/") || (await fs.stat(dest).catch(() => null))?.isDirectory();
      if (dirDest) dest = path.join(dest, path.posix.basename(o.target.path) || o.target.node);
      if (src.type === "dir") {
        if (!o.recursive) throw new Fatal(`${label} is a folder; use -r to copy it`);
        return (await copyDir(o.target.path, dest)) ? 0 : 1;
      }
      if (src.type !== "file") throw new Fatal(`${label} is a ${src.type}, not a file or folder`);
      await copyFile(o.target.path, dest, src.size, src.mtime);
    }
    return 0;
  } catch (e) {
    if (e instanceof Interrupted) {
      io.err(`filedeck ${cmd}: ${label}: interrupted${o.cmd === "cp" ? "; run the same command again to continue" : ""}\n`);
      return 130;
    }
    io.err(`filedeck ${cmd}: ${label}: ${msg(e)}\n`);
    return 1;
  }
}
