import { constants, type Dirent } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { direntsOf } from "./dirnames.ts";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import {
  PathError,
  TRASH_DIR,
  isReservedName,
  assertNotReserved,
  assertNotTrash,
  openChecked,
  pinParent,
  resolveReadLinkFromParent,
  resolveRead,
  resolveWrite,
  virtualJoin,
  type Resolved,
} from "./paths.ts";
import { renameNoReplace } from "./noreplace.ts";
import { trashScope } from "./trash-scope.ts";
import { assertWritableAt, copyTree, pinDirW, pinParentW, rmTree, stagedEntry, walkGuard, withStaging } from "./pinwalk.ts";

export interface Entry {
  name: string;
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtime: number | null;
  mode: number;
  /** For symlinks: whether the target resolves to a directory */
  linkDir?: boolean;
  /** For symlinks: the link text exactly as stored */
  target?: string;
  /** For symlinks: the target does not exist (inside this volume) */
  broken?: boolean;
  /** Object stores: listed, but every request on it is refused by the store's policy */
  locked?: "policy";
}

export class FsError extends Error {
  constructor(
    public status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 416 | 428 | 429 | 500 | 501 | 502 | 503 | 504 | 507,
    message: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function mapError(e: unknown): { status: number; message: string } {
  if (e instanceof PathError || e instanceof FsError) return { status: e.status, message: e.message };
  const code = (e as NodeJS.ErrnoException)?.code;
  switch (code) {
    case "ENOENT":
      return { status: 404, message: "not found" };
    case "ENOTDIR":
      return { status: 400, message: "not a directory" };
    case "EISDIR":
      return { status: 400, message: "is a directory" };
    case "EEXIST":
    case "ENOTEMPTY":
      return { status: 409, message: "already exists" };
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return { status: 403, message: "permission denied" };
    case "ENOSPC":
      return { status: 507, message: "no space left on device" };
    case "EXDEV":
      return { status: 409, message: "cross-device operation" };
  }
  return { status: 500, message: "internal error" };
}

function kind(st: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): Entry["type"] {
  return st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
}

/** Longest file name the filesystems we serve accept, in bytes. */
const NAME_MAX = 255;

/** `name` cut at a character boundary to at most `max` UTF-8 bytes. */
export function clipName(name: string, max: number): string {
  const b = Buffer.from(name);
  if (b.length <= max) return name;
  return b.subarray(0, Math.max(0, max)).toString("utf8").replace(/\uFFFD+$/, "");
}

/**
 * Name of a hidden working file beside `name`: `.<name><suffix>`. The name is clipped so the whole thing stays within
 * the file-name limit, otherwise a long (but valid) name would fail only when a temporary file is made for it.
 */
export function tempName(name: string, suffix: string): string {
  return `.${clipName(name, NAME_MAX - 1 - Buffer.byteLength(suffix))}${suffix}`;
}

interface LinkInfo {
  target?: string;
  linkDir: boolean;
  broken?: boolean;
}

async function resolveLinkInfo(root: string, parentVirtual: string, parentReal: string, name: string): Promise<LinkInfo> {
  const target = await fs.readlink(path.join(parentReal, name)).catch(() => undefined);
  if (target === undefined) return { linkDir: false, broken: true };
  try {
    const resolved = resolveReadLinkFromParent(root, parentVirtual, target); // confined, never the container fs
    const t = await fs.stat(resolved.real);
    return { target, linkDir: t.isDirectory() };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      target,
      linkDir: false,
      broken: code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR",
    };
  }
}

async function toEntry(root: string, parentVirtual: string, parentReal: string, name: string, virtualPath?: string, prefetchedLink?: LinkInfo): Promise<Entry | null> {
  try {
    const st = await fs.lstat(path.join(parentReal, name));
    const e: Entry = {
      name,
      path: virtualPath ?? virtualJoin(parentVirtual, name),
      type: kind(st),
      size: st.size,
      mtime: st.mtimeMs,
      mode: st.mode & 0o7777,
    };
    if (e.type === "symlink") {
      const info = prefetchedLink ?? await resolveLinkInfo(root, parentVirtual, parentReal, name);
      if (info.target !== undefined) e.target = info.target;
      e.linkDir = info.linkDir;
      if (info.broken !== undefined) e.broken = info.broken;
    }
    return e;
  } catch {
    return null; // vanished between readdir and lstat
  }
}

export const MAX_LIST = 20000;

/** Bounded max-heap selecting the `k` lexicographically smallest names (code-unit order) without holding the whole folder in memory. */
function smallestNames(names: string[], k: number): string[] {
  if (names.length <= k) return names.slice().sort();
  const heap: string[] = [];
  const up = (i: number) => {
    while (i > 0) {
      const q = (i - 1) >> 1;
      if (heap[i]! <= heap[q]!) break;
      [heap[i], heap[q]] = [heap[q]!, heap[i]!];
      i = q;
    }
  };
  const down = (i: number) => {
    for (;;) {
      let m = i;
      for (const c of [2 * i + 1, 2 * i + 2]) if (c < heap.length && heap[c]! > heap[m]!) m = c;
      if (m === i) return;
      [heap[i], heap[m]] = [heap[m]!, heap[i]!];
      i = m;
    }
  };
  for (const name of names) {
    if (heap.length < k) {
      heap.push(name);
      up(heap.length - 1);
    } else if (name < heap[0]!) {
      heap[0] = name;
      down(0);
    }
  }
  return heap.sort();
}

export async function list(root: string, p: string, hidden: boolean, opts?: { after?: string; limit?: number }) {
  const r = resolveRead(root, p);
  const st = await fs.stat(r.real);
  if (!st.isDirectory()) throw new FsError(400, "not a directory");
  const limit = opts?.limit !== undefined ? Math.max(1, Math.min(MAX_LIST, Math.floor(opts.limit))) : MAX_LIST;
  const after = opts?.after;
  const paged = after !== undefined || opts?.limit !== undefined;
  let truncated = false;
  let slice: string[] = [];
  if (paged) {
    let chunk: string[] = [];
    let kept: string[] = [];
    let count = 0;
    for await (const n of direntsOf(r.real)) {
      if (isReservedName(n.name) || (!hidden && n.name.startsWith("."))) continue;
      if (after !== undefined && n.name <= after) continue;
      count++;
      chunk.push(n.name);
      if (chunk.length >= 4096) {
        kept = smallestNames([...kept, ...chunk], limit);
        chunk = [];
      }
    }
    if (chunk.length) kept = smallestNames([...kept, ...chunk], limit);
    slice = kept;
    truncated = count > limit;
  } else {
    let chunk: string[] = [];
    let kept: string[] = [];
    let count = 0;
    for await (const n of direntsOf(r.real)) {
      if (isReservedName(n.name) || (!hidden && n.name.startsWith("."))) continue;
      count++;
      if (count <= limit) {
        slice.push(n.name);
      } else {
        if (!truncated) {
          truncated = true;
          kept = smallestNames(slice, limit);
          slice = [];
        }
        chunk.push(n.name);
        if (chunk.length >= 4096) {
          kept = smallestNames([...kept, ...chunk], limit);
          chunk = [];
        }
      }
    }
    if (truncated) {
      if (chunk.length) kept = smallestNames([...kept, ...chunk], limit);
      slice = kept;
    }
  }
  const out: Entry[] = [];
  // bounded concurrency
  const batch = 64;
  for (let i = 0; i < slice.length; i += batch) {
    const got = await Promise.all(slice.slice(i, i + batch).map((n) => toEntry(root, r.virtual, r.real, n)));
    for (const g of got) if (g) out.push(g);
  }
  const nextCursor = truncated && slice.length ? slice[slice.length - 1] : undefined;
  return { path: r.virtual, entries: out, truncated, ...(nextCursor !== undefined ? { nextCursor } : {}) };
}

/** The order the file list shows by default (folders first, then natural name order); the web app sorts the same way. */
const natural = new Intl.Collator(undefined, { numeric: true }); // one collator: localeCompare with options builds a new one per call, far too slow for 20 000 names
// Names the collator calls equal ("01" and "1") fall back to code-unit order, so the order is total and a partial selection agrees with a full sort.
export const listOrder = (a: { name: string; dir: boolean }, b: { name: string; dir: boolean }) =>
  Number(b.dir) - Number(a.dir) || natural.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** The `k` first rows of `rows` in `listOrder` without sorting all of them: a bounded max-heap, one comparison per row in the usual case. */
export function smallest<T extends { name: string; dir: boolean }>(rows: T[], k: number): T[] {
  if (rows.length <= k) return rows.slice().sort(listOrder);
  const heap: T[] = []; // max-heap: heap[0] is the last row of the best k so far
  const up = (i: number) => {
    while (i > 0) {
      const q = (i - 1) >> 1;
      if (listOrder(heap[i]!, heap[q]!) <= 0) break;
      [heap[i], heap[q]] = [heap[q]!, heap[i]!];
      i = q;
    }
  };
  const down = (i: number) => {
    for (;;) {
      let m = i;
      for (const c of [2 * i + 1, 2 * i + 2]) if (c < heap.length && listOrder(heap[c]!, heap[m]!) > 0) m = c;
      if (m === i) return;
      [heap[i], heap[m]] = [heap[m]!, heap[i]!];
      i = m;
    }
  };
  for (const r of rows) {
    if (heap.length < k) {
      heap.push(r);
      up(heap.length - 1);
    } else if (listOrder(r, heap[0]!) < 0) {
      heap[0] = r;
      down(0);
    }
  }
  return heap.sort(listOrder);
}

/** Rows in the first batch: few, so the first paint is quick; later batches use the full batch size. */
export const FIRST_BATCH = 100;

/**
 * The same listing as `list`, in the default order and in batches, so a huge folder paints its first rows while the rest is still being
 * prepared. Names and types come from one readdir; only symbolic links need a stat before ordering (a link to a folder sorts as a folder).
 * The first batch is picked by a partial selection and sent before the remaining names are sorted, and the details of the next batch are
 * read while the current one is on its way out.
 */
export async function* listStream(root: string, p: string, hidden: boolean, batchSize = 500): AsyncGenerator<{ entries: Entry[] } | { done: { path: string; truncated: boolean } }> {
  const r = resolveRead(root, p);
  const st = await fs.stat(r.real);
  if (!st.isDirectory()) throw new FsError(400, "not a directory");
  // Streamed in chunks of 4096 names; only the best MAX_LIST rows are kept, so memory stays at the cap however large the folder is.
  let all: { name: string; dir: boolean }[] = [];
  let count = 0;
  // Cache resolved symlink info from pass 1 so pass 2 (toEntry) does not re-readlink/re-resolve/re-stat each link.
  const linkInfo = new Map<string, LinkInfo>();
  const flush = async (chunk: Dirent[]) => {
    count += chunk.length;
    const isDir = async (n: string) => {
      const info = await resolveLinkInfo(root, r.virtual, r.real, n);
      linkInfo.set(n, info);
    };
    const linkNames = chunk.filter((d) => d.isSymbolicLink()).map((d) => d.name);
    for (let i = 0; i < linkNames.length; i += 256) await Promise.all(linkNames.slice(i, i + 256).map(isDir));
    all = smallest([...all, ...chunk.map((d) => ({ name: d.name, dir: d.isDirectory() || (linkInfo.get(d.name)?.linkDir ?? false) }))], MAX_LIST);
    // Prune cached linkInfo for entries evicted past MAX_LIST so memory stays bounded.
    if (linkInfo.size > MAX_LIST) {
      const kept = new Set(all.map((x) => x.name));
      for (const k of linkInfo.keys()) if (!kept.has(k)) linkInfo.delete(k);
    }
  };
  let chunk: Dirent[] = [];
  for await (const d of direntsOf(r.real)) {
    if (isReservedName(d.name) || (!hidden && d.name.startsWith("."))) continue;
    chunk.push(d);
    if (chunk.length >= 4096) {
      await flush(chunk);
      chunk = [];
    }
  }
  await flush(chunk);
  const truncated = count > MAX_LIST;
  const details = async (slice: { name: string }[]) => {
    const out: Entry[] = [];
    for (let k = 0; k < slice.length; k += 64) {
      const got = await Promise.all(slice.slice(k, k + 64).map((x) => toEntry(root, r.virtual, r.real, x.name, undefined, linkInfo.get(x.name))));
      for (const g of got) if (g) out.push(g);
    }
    return out;
  };
  const head = smallest(all, Math.min(FIRST_BATCH, batchSize, MAX_LIST));
  const first = await details(head);
  if (first.length) yield { entries: first };
  const rest = all.slice(head.length); // `all` is already in listOrder
  let ahead = details(rest.slice(0, batchSize));
  for (let i = 0; i < rest.length; i += batchSize) {
    const out = await ahead;
    ahead = details(rest.slice(i + batchSize, i + 2 * batchSize));
    if (out.length) yield { entries: out };
  }
  yield { done: { path: r.virtual, truncated } };
}

export async function stat(root: string, p: string) {
  const r = resolveWrite(root, p); // lstat semantics for the final component
  assertNotReserved(r.virtual);
  const parent = path.posix.dirname(r.virtual);
  const name = path.basename(r.real);
  const e = name
    ? await toEntry(root, parent, path.dirname(r.real), name)
    : await toEntry(root, parent, r.real, r.virtual, r.virtual);
  if (!e) throw new FsError(404, "not found");
  if (r.virtual === "/") e.path = "/";
  return e;
}

export interface Opened {
  r: Resolved;
  /** descriptor opened inside the root and checked there; close it, or stream it with `streamFile` */
  fh: FileHandle;
  size: number;
  mtime: number;
  mime: string;
}

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime",
  mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", wav: "audio/wav", flac: "audio/flac", opus: "audio/ogg",
  pdf: "application/pdf", json: "application/json", html: "text/plain", htm: "text/plain",
  txt: "text/plain", md: "text/plain", log: "text/plain", csv: "text/plain", xml: "text/plain",
  yaml: "text/plain", yml: "text/plain", ts: "text/plain", js: "text/plain", css: "text/plain",
};

export function mimeFor(name: string): string {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return MIME[ext] ?? "application/octet-stream";
}

export const SANDBOXED_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
export const MEDIA_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

/**
 * Non-scriptable media types (`video/*`, `audio/*`, and raster `image/*`) served inline
 * drop `sandbox` so browsers do not render them in an opaque (`origin: null`) document
 * that triggers CORS failures on native media fetches. Scriptable/active types (including
 * `image/svg+xml` and any SVG/XML variant) and all non-media types keep `sandbox`.
 */
export function isNonScriptableMediaMime(mime: string): boolean {
  const base = mime.split(";", 1)[0]!.trim().toLowerCase();
  if (base.includes("svg") || base.endsWith("+xml") || base.endsWith("/xml")) return false;
  return base.startsWith("video/") || base.startsWith("audio/") || base.startsWith("image/");
}

export function cspForFileRead(mime: string, download: boolean): string {
  return !download && isNonScriptableMediaMime(mime) ? MEDIA_CSP : SANDBOXED_CSP;
}

export async function openFile(root: string, p: string): Promise<Opened> {
  const r = resolveRead(root, p);
  // O_NONBLOCK: a FIFO swapped in after resolution must not hang the open; the type is checked on the descriptor.
  const fh = await openChecked(root, r.real, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (st.isDirectory()) throw new FsError(400, "is a directory");
    if (!st.isFile()) throw new FsError(400, "not a regular file");
    return { r, fh, size: st.size, mtime: st.mtimeMs, mime: mimeFor(r.real) };
  } catch (e) {
    await fh.close().catch(() => undefined);
    throw e;
  }
}

export function parseRange(header: string | undefined, size: number): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return "invalid";
  const [, a, b] = m;
  let start: number;
  let end: number;
  if (a === "" && b === "") return "invalid";
  if (a === "") {
    const n = Number(b);
    if (n === 0) return "invalid";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}

export function streamFile(f: Pick<Opened, "fh">, range?: { start: number; end: number }): Readable {
  return f.fh.createReadStream(range ? { start: range.start, end: range.end } : undefined);
}

export async function mkdir(root: string, p: string) {
  const r = resolveWrite(root, p);
  assertNotReserved(r.virtual);
  if (r.virtual === "/") throw new FsError(409, "already exists");
  await pinParentW(root, r.real, (at) => fs.mkdir(at), false);
  return r.virtual;
}

/**
 * Create a symbolic link at `p` pointing at `target` (stored verbatim: relative
 * stays relative, an absolute target is the host's own path). With `overwrite`
 * an existing *link* is retargeted atomically (temp link + rename); a regular
 * file or folder is never replaced.
 */
export async function symlink(root: string, p: string, target: string, overwrite = false) {
  const r = resolveWrite(root, p);
  assertNotReserved(r.virtual);
  if (r.virtual === "/") throw new FsError(409, "already exists");
  if (typeof target !== "string" || target === "" || target.includes("\0") || target.length > 4096) throw new FsError(400, "invalid link target");
  await pinParentW(root, r.real, async (at) => {
    const cur = await fs.lstat(at).catch(() => null);
    if (!cur) return fs.symlink(target, at);
    if (!overwrite) throw new FsError(409, "already exists");
    if (!cur.isSymbolicLink()) throw new FsError(409, "exists and is not a symbolic link");
    const tmp = path.join(path.dirname(at), tempName(path.basename(at), `.filedeck-ln-${randomUUID().slice(0, 8)}`));
    try {
      await fs.symlink(target, tmp);
      await fs.rename(tmp, at);
    } catch (e) {
      await fs.rm(tmp, { force: true });
      throw e;
    }
  }, false);
  return stat(root, r.virtual);
}

export async function rename(root: string, from: string, to: string, overwrite = false) {
  const a = resolveWrite(root, from);
  const b = resolveWrite(root, to);
  assertNotReserved(a.virtual);
  assertNotReserved(b.virtual);
  if (a.virtual === "/" || b.virtual === "/") throw new FsError(400, "cannot move root");
  if (b.virtual === a.virtual) return b.virtual;
  if (b.virtual.startsWith(a.virtual + "/")) throw new FsError(400, "cannot move into itself");
  let caseOnly = false;
  if (!overwrite && (await exists(b.real))) {
    // On a case-insensitive volume "a.txt" -> "A.txt" finds the file itself at the destination: that is a rename, not a clash.
    if (!(await isCaseChange(a.real, b.real))) throw new FsError(409, "destination exists");
    caseOnly = true;
  }
  await pinParentW(root, a.real, (from) => pinParentW(root, b.real, (to) => (caseOnly ? moveCaseOnly(from, to) : moveReal(from, to, overwrite, root))));
  return b.virtual;
}

/** The destination is the source itself under another spelling of the same name (same folder, same file). */
async function isCaseChange(from: string, to: string): Promise<boolean> {
  const [fa, fb] = [path.basename(from), path.basename(to)];
  if (path.dirname(from) !== path.dirname(to) || fa === fb || fa.toLowerCase() !== fb.toLowerCase()) return false;
  const [x, y] = await Promise.all([fs.lstat(from), fs.lstat(to)]);
  return x.dev === y.dev && x.ino === y.ino;
}

/**
 * Change the case of a name in two steps through a temporary name. When the volume tells the two spellings apart
 * (a second link to the same file, say) the destination still exists after the first step: undo it and refuse.
 */
async function moveCaseOnly(from: string, to: string) {
  const tmp = path.join(path.dirname(from), tempName(path.basename(from), `.filedeck-case-${randomUUID().slice(0, 8)}`));
  await fs.rename(from, tmp);
  try {
    if (await exists(to)) throw new FsError(409, "destination exists");
    await fs.rename(tmp, to);
  } catch (e) {
    await fs.rename(tmp, from).catch(() => undefined);
    throw e;
  }
}

/** What went wrong, in words for the person who must act on it. */
function reasonOf(e: unknown): string {
  if (e instanceof PathError || e instanceof FsError) return e.message;
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "EBUSY") return "an entry is in use";
  if (code === "EIO") return "an input/output error";
  if (code === "EPERM") return "an entry is protected or may not be removed";
  const m = mapError(e).message;
  return m === "internal error" ? `error ${code ?? "unknown"}` : m;
}

/** The error for a move whose source could not be removed after the copy was put in place; the state is part of the answer (`extra`). */
const sourceNotRemoved = (partly: boolean, why: string) =>
  new FsError(
    409,
    partly
      ? `The copy at the destination is complete. The source could only be removed in part: ${why}. Check the source and remove what is left of it.`
      : `The copy at the destination is complete. The source was not removed: ${why}. Check the source and remove it.`,
    { copyComplete: true, sourceRemoved: partly ? "partly" : "no", reason: why },
  );

const interrupted = (oldRemoved: boolean) =>
  new FsError(
    409,
    oldRemoved
      ? "The operation was stopped for too long, so its working folder was removed. The item it was to replace has already been removed and nothing was put in its place. The source is kept. Start the operation again."
      : "The operation was stopped for too long, so its working folder was removed. Nothing was moved or replaced. Start the operation again.",
    { interrupted: true, oldRemoved },
  );

/**
 * `withStaging` where a working folder that is gone or replaced (a sweep took it while the operation was stopped) is reported as
 * an interruption, never as a missing file, and where the steps that cannot be undone ask first (`assertIntact`). The check comes
 * before the item to be replaced is removed; `oldRemoved()` tells that it has been, so that a later failure says so truthfully.
 */
function withStagingChecked<T>(parentAt: string, fn: (stage: string, assertIntact: (needStaged?: boolean) => Promise<void>, oldRemoved: () => void) => Promise<T>): Promise<T> {
  return withStaging(parentAt, async (stage, intact) => {
    let removedOld = false;
    try {
      return await fn(
        stage,
        async (needStaged = false) => {
          if (!(await intact(needStaged))) throw interrupted(removedOld);
        },
        () => {
          removedOld = true;
        },
      );
    } catch (e) {
      if (e instanceof FsError && e.extra?.interrupted) throw e;
      if (!(await intact(false))) throw interrupted(removedOld);
      throw e;
    }
  });
}

/**
 * rename(2), falling back to copy-beside + swap + remove when source and destination are on different devices.
 * Without `overwrite` nothing at the destination is ever replaced: the final step fails with "already exists" when something
 * appeared there after the caller looked (see `placeNew`).
 */
export async function moveReal(from: string, to: string, overwrite: boolean, root: string) {
  try {
    if (overwrite) await fs.rename(from, to);
    else await placeNew(from, to, true);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    // Copy beside the destination first so a failure midway leaves nothing
    // at the real name and the temp tree can be removed; the source is only
    // deleted once the copy is complete and in place.
    // Built in a private staging folder beside the destination and moved into place with one rename. A move keeps owner and
    // times of every entry, as rename(2) does. `from` and `to` have pinned parents; the walks hold every folder they enter.
    const guard = walkGuard(root);
    await withStagingChecked(path.dirname(to), async (stage, assertIntact, oldRemoved) => {
      const built = stagedEntry(stage);
      const left: string[] = [];
      await copyTree(from, built, { times: true, owner: true, skipped: left });
      // What the copy leaves out (another volume's trash store, a working folder in use) would be lost with the source: keep the source instead.
      if (left.length) throw new FsError(409, "cannot be moved to another volume: it holds a trash store or working folder with content");
      await assertIntact(true); // before anything at the destination is removed
      if (overwrite) {
        await assertWritableAt(root, path.dirname(to), path.basename(to), true); // where `to` really is, and what it holds
        await rmTree(to, { force: true, guard, removed: oldRemoved }); // the message says "removed" only if something really was
        await assertIntact(true); // too late to spare the old item, but the answer must say what happened
        await fs.rename(built, to);
      } else {
        await placeNew(built, to);
      }
    });
    // The copy is in place. From here on a failure must say so: the finished copy is never removed.
    // The refusals that can be known now are made before the first entry of the source is removed; one that only shows during the
    // removal (a folder swapped in meanwhile) leaves the source partly removed, and the error says that.
    let removed = false;
    try {
      await assertWritableAt(root, path.dirname(from), path.basename(from), true);
      await rmTree(from, {
        force: true,
        guard,
        removed: () => {
          removed = true;
        },
      });
    } catch (err) {
      throw Object.assign(sourceNotRemoved(removed, reasonOf(err)), { cause: err });
    }
  }
}

export async function exists(real: string) {
  try {
    await fs.lstat(real);
    return true;
  } catch {
    return false;
  }
}

export async function uniqueName(dirReal: string, name: string): Promise<string> {
  if (!(await exists(path.join(dirReal, name)))) return name;
  const dot = name.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let i = 1; i < 10000; i++) {
    const tail = ` (copy${i > 1 ? " " + i : ""})${ext}`;
    const cand = `${clipName(base, NAME_MAX - Buffer.byteLength(tail))}${tail}`;
    if (!(await exists(path.join(dirReal, cand)))) return cand;
  }
  throw new FsError(409, "cannot find a free name");
}

/**
 * Move `tmp` to `dest` only if nothing is at `dest`: EEXIST otherwise, also when something appeared there after the caller looked.
 * Plain Node cannot call renameat2(RENAME_NOREPLACE); the native helper `filedeck-rename` can (`renameNoReplace` in noreplace.ts,
 * given the descriptors of the two pinned parent folders), and with it the kernel refuses to replace anything of any kind.
 * Starting it costs far more than the copy of a small file (200 single-file copies took about five times as long with it), so it
 * is used only where Node has no exact step of its own. The two kinds are done as follows.
 * - Not a folder: `link` then `unlink`. link(2) never replaces, so this is atomic and exact, and no helper is started. Where the
 *   filesystem has no hard links (FAT, some network mounts) the helper does the rename.
 * - A folder: the helper does the rename (one start per placed folder, not per entry in it).
 * Without the helper (not built or installed, not Linux), or where it answers "not supported" (the filesystem or the kernel does
 * not have the flag), the steps Node allows are used, as before, and these windows remain:
 * - a file on a filesystem without hard links: check, then rename. A file created at `dest` between the two steps is replaced.
 * - a folder: check, then rename. rename(2) onto a name that holds a file fails (ENOTDIR) and onto a non-empty folder fails
 *   (ENOTEMPTY); both are reported as EEXIST. An EMPTY folder created at `dest` in the instant between the check and the rename is
 *   replaced: rename(2) replaces an empty folder. Nothing but that empty folder can be lost.
 * A different device is EXDEV from every one of these steps, so that `moveReal` takes its copy path.
 */
async function placeNew(tmp: string, dest: string, isSource = false): Promise<void> {
  const st = await fs.lstat(tmp);
  const taken = () => Object.assign(new Error("exists"), { code: "EEXIST" });
  /** True when the helper placed the entry; false when the caller must use Node's own steps ("unsupported" or "absent"). */
  const viaHelper = async (): Promise<boolean> => {
    const r = await renameNoReplace(tmp, dest);
    if (r === "exists") throw taken();
    if (r === "xdev") throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
    return r === "done";
  };
  if (st.isDirectory()) {
    if (await exists(dest)) throw taken(); // the early, plain answer; the helper closes the window after it
    if (await viaHelper()) return;
    if (await exists(dest)) throw taken(); // asking the helper took a process start: look again, so the window is as short as before
    try {
      await fs.rename(tmp, dest);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "ENOTDIR") throw taken();
      throw e;
    }
    return;
  }
  try {
    await fs.link(tmp, dest);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "EXDEV") throw e; // EXDEV: the caller falls back to a copy
    // no hard links on this filesystem (FAT, some network mounts): the helper, or else check, then rename
    if (await exists(dest)) throw taken();
    if (await viaHelper()) return;
    if (await exists(dest)) throw taken(); // as for a folder: look again after the helper was asked
    await fs.rename(tmp, dest);
    return;
  }
  try {
    await fs.unlink(tmp);
  } catch (e) {
    if (!isSource) throw e;
    // The file is at the destination and the source name could not be removed: it has two names now. Say so, with the state.
    throw Object.assign(
      new FsError(409, `The file is at the destination. The source name could not be removed: ${reasonOf(e)}. The file now has two names; remove the source name.`, { copyComplete: true, sourceRemoved: "no", reason: reasonOf(e) }),
      { cause: e },
    );
  }
}

export interface CopyOpts {
  /** Replace an existing destination of the same name instead of picking a free "(copy)" name. A folder replaces the whole destination folder, it is not merged. */
  overwrite?: boolean;
  /** Keep the source's modification times (used by folder-diff sync so the copy compares equal). */
  preserveTimes?: boolean;
}

export async function copy(root: string, from: string, toDir: string, opts: CopyOpts = {}) {
  const a = resolveWrite(root, from);
  const d = resolveRead(root, toDir);
  assertNotReserved(a.virtual);
  assertNotReserved(d.virtual);
  if (a.virtual === "/") throw new FsError(400, "cannot copy root");
  if (d.virtual === a.virtual || d.virtual.startsWith(a.virtual + "/")) throw new FsError(400, "cannot copy into itself");
  const tree = { times: opts.preserveTimes === true };
  const name0 = path.basename(a.real);
  if (opts.overwrite && path.join(d.real, name0) === a.real) throw new FsError(400, "source and destination are the same");
  // Both folders are pinned and every folder the copy enters is held, so nothing below can be swapped for a link mid-copy.
  return pinDirW(root, d.real, (dstAt) =>
    pinParent(root, a.real, (srcPath) =>
      // Built in a private staging folder inside the destination folder and moved into place whole: a failed copy leaves nothing under the real name.
      withStagingChecked(dstAt, async (stage, assertIntact, oldRemoved) => {
        const built = stagedEntry(stage);
        await copyTree(srcPath, built, tree);
        await assertIntact(true);
        if (!opts.overwrite) {
          for (let attempt = 0; ; attempt++) {
            const name = await uniqueName(dstAt, name0);
            await assertWritableAt(root, dstAt, name, false);
            try {
              await placeNew(built, path.join(dstAt, name));
              return virtualJoin(d.virtual, name);
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 4) throw e; // somebody took the name meanwhile: pick another
            }
          }
        }
        const dest = path.join(dstAt, name0);
        // The entry that is replaced, where it really is now: it may be, or hold, a read-only folder (the destination folder could have been swapped for a link after the request was checked).
        await assertWritableAt(root, dstAt, name0, true);
        const [src, cur] = [await fs.lstat(built), await fs.lstat(dest).catch(() => null)];
        if (cur && !(src.isFile() && cur.isFile())) {
          await rmTree(dest, { force: true, guard: walkGuard(root), removed: oldRemoved });
        }
        await assertIntact(true);
        await fs.rename(built, dest);
        return virtualJoin(d.virtual, name0);
      }),
    ),
  );
}

export async function move(root: string, from: string, toDir: string) {
  const a = resolveWrite(root, from);
  const d = resolveRead(root, toDir);
  return rename(root, a.virtual, virtualJoin(d.virtual, path.basename(a.real)));
}

/** Walk up until st_dev changes: the topmost directory on the same filesystem. */
export async function volumeRoot(real: string, root: string): Promise<string> {
  let cur = real;
  const dev = (await fs.lstat(cur)).dev;
  while (cur !== root) {
    const parent = path.dirname(cur);
    if ((await fs.lstat(parent)).dev !== dev) break;
    cur = parent;
  }
  return cur;
}

export interface TrashMeta {
  id: string;
  name: string;
  originalPath: string;
  deletedAt: number;
  type: Entry["type"];
  size: number;
}

const trashListeners = new Set<(m: TrashMeta) => void>();
/** Calls `fn` after each item is put in the trash by this process. Returns the function that stops it. */
export function onTrashed(fn: (m: TrashMeta) => void): () => void {
  trashListeners.add(fn);
  return () => void trashListeners.delete(fn);
}

export async function trash(root: string, p: string): Promise<TrashMeta> {
  const r = resolveWrite(root, p);
  assertNotReserved(r.virtual);
  if (r.virtual === "/") throw new FsError(400, "cannot trash root");
  const st = await fs.lstat(r.real);
  const vol = await volumeRoot(path.dirname(r.real), root);
  // sign-in on: the account's own folder of the volume's trash store, which the root process makes (trash-scope.ts)
  const scope = trashScope();
  let dir = scope ? await scope.ensure(vol) : path.join(vol, TRASH_DIR);
  if (!scope) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  try {
    await fs.mkdir(path.join(dir, id));
  } catch (e) {
    // the account's folder was removed since the worker asked for it: asked again, once
    if (!scope?.forget || (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    scope.forget(vol);
    dir = await scope.ensure(vol);
    await fs.mkdir(path.join(dir, id));
  }
  const meta: TrashMeta = {
    id,
    name: path.basename(r.real),
    originalPath: r.virtual,
    deletedAt: Date.now(),
    type: kind(st),
    size: st.size,
  };
  await fs.writeFile(path.join(dir, id, "meta.json"), JSON.stringify(meta));
  try {
    await pinParentW(root, r.real, (at) => fs.rename(at, path.join(dir, id, "data")));
  } catch (e) {
    await pinDirW(root, dir, (at) => rmTree(path.join(at, id), { force: true })).catch(() => undefined); // no ghost item without data
    throw e;
  }
  for (const fn of trashListeners) {
    try {
      fn(meta);
    } catch {
      /* a listener never fails a delete */
    }
  }
  return meta;
}

export async function permanentDelete(root: string, p: string) {
  const r = resolveWrite(root, p);
  assertNotReserved(r.virtual);
  if (r.virtual === "/") throw new FsError(400, "cannot delete root");
  await pinParentW(root, r.real, (at) => rmTree(at, { guard: walkGuard(root) }));
}

export async function upload(
  root: string,
  dir: string,
  name: string,
  body: Readable,
  overwrite: boolean,
  maxBytes: number,
  mtimeMs?: number,
) {
  const d = resolveRead(root, dir);
  assertNotReserved(d.virtual);
  const target = resolveWrite(root, virtualJoin(d.virtual, name));
  assertNotReserved(target.virtual); // a file may not take the name of the trash store
  // Work through the pinned destination folder so it cannot be swapped for a link mid-upload.
  return pinDirW(root, d.real, async (at) => {
    await assertWritableAt(root, at, path.basename(target.real), false); // the file that may be replaced, where it really is
    const dest = path.join(at, path.basename(target.real));
    if (!overwrite && (await exists(dest))) {
      body.resume();
      throw new FsError(409, "destination exists");
    }
    const tmp = path.join(at, tempName(name, `.filedeck-${randomUUID().slice(0, 8)}.part`));
    let written = 0;
    const handle = await fs.open(tmp, "wx", 0o644);
    try {
      const out = handle.createWriteStream();
      body.on("data", (c: Buffer) => {
        written += c.length;
        if (written > maxBytes) body.destroy(new FsError(413, "upload too large"));
      });
      await pipeline(body, out);
      if (mtimeMs !== undefined && Number.isFinite(mtimeMs) && mtimeMs > 0) {
        const t = new Date(mtimeMs);
        await fs.utimes(tmp, t, t);
      }
      await fs.rename(tmp, dest);
    } catch (e) {
      await fs.rm(tmp, { force: true });
      throw e;
    }
    return { path: target.virtual, size: written };
  });
}

export const MAX_EDIT = 5 * 1024 * 1024;

export const etagOf = (st: { mtimeMs: number; size: number; ino: number }) => `${st.mtimeMs}-${st.size}-${st.ino}`;

function assertText(buf: Buffer) {
  if (buf.subarray(0, 8192).includes(0)) throw new FsError(415, "binary file");
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new FsError(415, "file is not valid UTF-8 text");
  }
}

/** Read a small UTF-8 text file for the editor, with the etag used for conflict checks. */
export async function readText(root: string, p: string, maxBytes = MAX_EDIT) {
  const r = resolveRead(root, p);
  const fh = await openChecked(root, r.real, constants.O_RDONLY | constants.O_NONBLOCK);
  let st, buf;
  try {
    st = await fh.stat();
    if (!st.isFile()) throw new FsError(400, st.isDirectory() ? "is a directory" : "not a regular file");
    if (st.size > maxBytes) throw new FsError(413, "file too large to edit");
    buf = await fh.readFile();
  } finally {
    await fh.close().catch(() => undefined);
  }
  assertText(buf);
  return { path: r.virtual, content: buf.toString("utf8"), size: st.size, mtime: st.mtimeMs, etag: etagOf(st) };
}

/**
 * Atomic overwrite (temp file + rename in the same directory) with optimistic
 * concurrency: `ifMatch` must equal the file's current etag, otherwise 409 with
 * the current etag. `ifMatch === "*"` is rejected; `null` means create-only.
 */
export async function writeText(root: string, p: string, body: Buffer, ifMatch: string | null, maxBytes = MAX_EDIT) {
  const r = resolveRead(root, p); // follow a final symlink, confined to root
  assertNotReserved(r.virtual);
  if (r.virtual === "/") throw new FsError(400, "is a directory");
  if (body.length > maxBytes) throw new FsError(413, "content too large");
  assertText(body);
  return pinDirW(root, path.dirname(r.real), async (dir) => {
    await assertWritableAt(root, dir, path.basename(r.real), false);
    const at = path.join(dir, path.basename(r.real));
    let cur: Awaited<ReturnType<typeof fs.stat>> | null = null;
    try {
      cur = await fs.stat(at);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (cur && !cur.isFile()) throw new FsError(400, cur.isDirectory() ? "is a directory" : "not a regular file");
    if (ifMatch === null) {
      if (cur) throw new FsError(409, "file already exists", { etag: etagOf(cur), mtime: cur.mtimeMs });
    } else {
      if (!cur) throw new FsError(404, "not found");
      if (etagOf(cur) !== ifMatch) {
        throw new FsError(409, "file changed on disk since it was opened", { etag: etagOf(cur), mtime: cur.mtimeMs });
      }
    }
    const tmp = path.join(dir, tempName(path.basename(r.real), `.filedeck-${randomUUID().slice(0, 8)}.part`));
    try {
      await fs.writeFile(tmp, body, { flag: "wx", mode: cur ? Number(cur.mode) & 0o7777 : 0o644 });
      if (cur) {
        await fs.chmod(tmp, Number(cur.mode) & 0o7777);
        await fs.chown(tmp, Number(cur.uid), Number(cur.gid)).catch(() => undefined);
      }
      await fs.rename(tmp, at);
    } catch (e) {
      await fs.rm(tmp, { force: true });
      throw e;
    }
    const st = await fs.stat(at);
    return { path: r.virtual, size: st.size, mtime: st.mtimeMs, etag: etagOf(st) };
  });
}
