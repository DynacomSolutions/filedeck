import { apiErrorText } from "./agentPending";
import type { DiffMode, DiffStatus, Loc, SearchForm } from "./urlState";
import type { DiskOverview } from "./disks";
import { noteXhr } from "./auth";
import { splitConnectionPath } from "./connectionShare";
export interface Entry {
  name: string;
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  /** null when the source has no modification time (S3 folders) */
  mtime: number | null;
  mode: number;
  linkDir?: boolean;
  /** symlinks: the link text as stored */
  target?: string;
  /** symlinks: the target does not exist */
  broken?: boolean;
  /** object stores: listed, but the store refuses every request on it by policy ("hidden by policy") */
  locked?: "policy";
}
export interface Mount {
  device: string;
  mountpoint: string;
  fstype: string;
  total: number;
  used: number;
  free: number;
  /** NFS, SMB/CIFS, other network filesystems and FUSE mounts */
  network?: boolean;
  /** e.g. "NFS", "SMB/CIFS", "SSHFS", "FUSE" */
  netKind?: string;
  /** network mount that did not answer in time */
  unreachable?: boolean;
  /** Included when the request asks for runtime mounts. */
  runtime?: true;
  group?: true;
  count?: number;
  sampled?: true;
  /** the agent refuses changes here */
  readOnly?: boolean;
  walkedBytes?: number;
  walkedAt?: number;
  unaccountedBytes?: number;
  alert?: "high";
}
export interface DiskHistory {
  points: { time: number; total: number; used: number; free: number; alert?: "high" }[];
  delta: number | null;
  alert?: "high";
}
export interface NodeInfo {
  name: string;
  online: boolean;
  /** "source" = network server configured on the hub (SFTP, ...), served like a node; absent = cluster node */
  kind?: "node" | "source";
  /** source protocol, e.g. "sftp" */
  type?: string;
  host?: string;
  /** why a source is offline when the hub knows: "host-key-changed" (SFTP server key is not the pinned or remembered one) */
  offlineReason?: string;
  /** a virtual account's granted folders on this machine, in the administrator's order; absent for everyone else */
  roots?: string[];
  /** a source the account may only read */
  readOnly?: boolean;
}

const enc = encodeURIComponent;
export const isDotNode = (name: string) => name === "." || name === "..";
export const DOT_NODE_UNAVAILABLE = "This server does not support devices named “.” or “..”. Update the server to open this device.";

export const nodeBase = (node: string) => isDotNode(node) ? `/api/dot-nodes/@${node}` : `/api/nodes/${enc(node)}`;

let dotNodeSupport: Promise<boolean> | undefined;
export function supportsDotNodeRoutes(): Promise<boolean> {
  const { basePath } = splitConnectionPath(window.location.pathname);
  return dotNodeSupport ??= fetch(`${basePath}/api/info`, { cache: "no-store" })
    .then((r) => j<{ dotNodeRoutes?: boolean }>(r))
    .then((info) => info.dotNodeRoutes === true)
    .catch(() => {
      dotNodeSupport = undefined;
      return false;
    });
}

async function requireDotNodeRoutes(): Promise<void> {
  if (!(await supportsDotNodeRoutes())) throw new ApiError(DOT_NODE_UNAVAILABLE, 404);
}
export interface MediaInfo {
  duration: number | null;
  video: { codec: string; width: number; height: number } | null;
  audio: { codec: string } | null;
}
/** On-the-fly transcode stream (H.264/AAC MP4 or MP3), starting `t` seconds in. */
export const transcodeUrl = (node: string, path: string, kind: "video" | "audio", t = 0) =>
  `${nodeBase(node)}/api/fs/transcode?path=${enc(path)}&kind=${kind}${t > 0 ? `&t=${Math.floor(t)}` : ""}`;
export const fileUrl = (node: string, path: string, kind: "read" | "download" = "read") =>
  `${nodeBase(node)}/api/fs/${kind}?path=${enc(path)}`;

/** A failed API call; `code` is set for the machine-readable cases (password_required, password_incorrect). */
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message);
  }
}
export type PasswordState = "required" | "incorrect";
/** Whether an error means "ask for (or re-ask) a password". */
export const passwordState = (e: unknown): PasswordState | null =>
  e instanceof ApiError ? (e.code === "password_required" ? "required" : e.code === "password_incorrect" ? "incorrect" : null) : null;
/**
 * A password the user typed, plus what to do with it: by default the hub keeps it encrypted with a sliding
 * expiry; `remember` keeps it until forgotten; `folder` applies it to every file in the same folder.
 */
export interface Pw {
  password: string;
  remember?: boolean;
  folder?: boolean;
}
/** Passwords travel base64 in a header, never in a URL or JSON body (so they stay out of logs). */
export const pwHeaders = (pw?: Pw): Record<string, string> =>
  pw?.password
    ? {
        "x-filedeck-password": btoa(String.fromCharCode(...new TextEncoder().encode(pw.password))),
        "x-filedeck-save": pw.remember ? "forever" : "ttl",
        "x-filedeck-scope": pw.folder ? "folder" : "file",
      }
    : {};

export interface VaultEntry {
  id: string;
  node: string;
  scope: "file" | "folder";
  path: string;
  remembered: boolean;
  createdAt: number;
  lastUsed: number;
  expiresAt: number | null;
  /** The server holds the row but cannot decrypt it (a wrong or new vault key). Forget it to save a new password. */
  undecryptable?: boolean;
}

async function j<T>(r: Response): Promise<T> {
  if (!r.ok) {
    let msg = r.statusText;
    let code: string | undefined;
    try {
      const b = (await r.json()) as { error?: string; code?: string };
      msg = b.error ?? msg;
      code = b.code;
    } catch {
      /* not json */
    }
    throw new ApiError(apiErrorText(r.status, msg), r.status, code);
  }
  return (await r.json()) as T;
}

const post = <T,>(node: string, op: string, body: unknown) =>
  fetch(`${nodeBase(node)}/api/fs/${op}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
    .then((r) => j<T>(r))
    .then((v) => (fsChanged(node), v));

/** Node names that are network sources (they push no change events, so other panels are told by hand). */
const sourceNames = new Set<string>();
export const noteSources = (nodes: { name: string; kind?: string }[]) => {
  sourceNames.clear();
  for (const n of nodes) if (n.kind === "source") sourceNames.add(n.name);
};
const accessListeners = new Set<() => void>();
/** Fires when the effective access level changes (act-as-root toggled or View-as switched). */
export const onAccessChanged = (fn: () => void) => {
  accessListeners.add(fn);
  return () => void accessListeners.delete(fn);
};
export function emitAccessChanged() {
  accessListeners.forEach((f) => f());
}

const fsListeners = new Set<(node?: string) => void>();
/** Fires after a change this tab made to a folder tree (create, rename, delete, upload, job end); `node` is absent when unknown. */
export const onFsChanged = (fn: (node?: string) => void) => {
  fsListeners.add(fn);
  return () => void fsListeners.delete(fn);
};
/** A change was made on `node`: refresh listings that would otherwise stay stale (the sidebar tree; every panel for a network source). */
export function fsChanged(node?: string) {
  fsListeners.forEach((f) => f(node));
  if (node !== undefined && sourceNames.has(node)) emitOpFinished();
}

export class ConflictError extends Error {
  constructor(
    message: string,
    public etag: string,
  ) {
    super(message);
  }
}

export interface TextFile {
  path: string;
  content: string;
  size: number;
  mtime: number;
  etag: string;
}
export interface WriteResult {
  path: string;
  size: number;
  mtime: number;
  etag: string;
}
export type JobState = "queued" | "running" | "done" | "failed" | "canceled";
/** Who started a job; only `ui` jobs belong in the main jobs list. Absent on agents from before origins existed. */
export type JobOrigin = "ui" | "cli" | "watcher" | "adopted";
export interface JobView {
  id: string;
  kind: string;
  title: string;
  state: JobState;
  origin?: JobOrigin;
  path?: string;
  requestedPath?: string;
  cancelable?: false;
  progress: { bytes: number; totalBytes: number; entries: number; totalEntries: number; current: string };
  error?: string;
  result?: { path?: string; size?: number; files?: number; skipped?: { symlinks: number; hardlinks: number; special: number } };
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** queued compare jobs: what runs or waits ahead of this one */
  queue?: {
    position: number;
    aheadCount?: number;
    /** @deprecated Use aheadCount for the count. List responses return an empty array. */
    ahead?: { id: string; title: string; state: JobState }[];
  };
}
export interface ArchiveEntry {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  date: string;
  link?: string;
  encrypted?: boolean;
}
export type ArchiveFormat = "zip" | "tar.gz" | "tar.zst" | "tar.xz" | "7z";
export interface CompressOpts {
  level?: number;
  encryptHeaders?: boolean;
  splitBytes?: number;
  exclude?: string[];
  destDir?: string;
}
export type OverwritePolicy = "rename" | "overwrite" | "skip";
export const ARCHIVE_EXT = [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tar.lz4", ".tgz", ".tbz2", ".txz", ".tzst", ".tar", ".zip", ".7z", ".7z.001", ".zip.001", ".jar", ".war", ".whl", ".rar"];
export const isArchive = (name: string) => ARCHIVE_EXT.some((e) => name.toLowerCase().endsWith(e));
/** A decrypted copy of a password-protected PDF (the hub adds the saved password; it never reaches the browser). */
export const pdfDecryptedUrl = (node: string, path: string) => `${nodeBase(node)}/api/pdf/decrypted?path=${enc(path)}`;
/** Streamed zip of several direct children of `dir` (files and folders). */
export const zipUrl = (node: string, dir: string, names: string[]) =>
  `${nodeBase(node)}/api/fs/zip?dir=${enc(dir)}${names.map((n) => `&name=${enc(n)}`).join("")}`;

/** Longest zip download URL (query form) that proxies and servers accept everywhere; longer selections are sent in a POST body. */
export const ZIP_URL_LIMIT = 4000;
export const zipFitsInUrl = (node: string, dir: string, names: string[]) => zipUrl(node, dir, names).length <= ZIP_URL_LIMIT;
/**
 * A zip of several items for a selection too long for a URL: the name list is posted for a one-use,
 * short-lived ticket, and the returned URL is a plain GET the browser's download manager streams to disk.
 */
export async function zipTicketUrl(node: string, dir: string, names: string[]): Promise<string> {
  const r = await fetch(`${nodeBase(node)}/api/fs/zip-ticket`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dir, names }) });
  const { id } = await j<{ id: string }>(r);
  return `${nodeBase(node)}/api/fs/zip?ticket=${enc(id)}`;
}

const postJob = (node: string, kind: string, body: unknown, password?: Pw) =>
  fetch(`${nodeBase(node)}/api/jobs/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...pwHeaders(password) },
    body: JSON.stringify(body),
  })
    .then((r) => j<JobView>(r))
    .then((v) => {
      jobStarted(node);
      return v;
    });

const jobListeners = new Set<(node: string) => void>();
/** The jobs tray subscribes to learn that a job was just started on a node. */
export const onJobStarted = (fn: (node: string) => void) => {
  jobListeners.add(fn);
  return () => void jobListeners.delete(fn);
};
const jobStarted = (node: string) => jobListeners.forEach((f) => f(node));
/** Expand the jobs drawer for work that is not a server job (browser uploads). */
export const announceJob = (node: string) => jobStarted(node);

export type ConflictPolicy = "ask" | "skip" | "overwrite" | "rename";
export type OpState = "queued" | "running" | "paused" | "waiting" | "done" | "failed" | "canceled";
export interface OpItem {
  label: string;
  state: "pending" | "running" | "done" | "skipped" | "failed";
  bytes: number;
  size: number;
  note?: string;
  error?: string;
}
/** A hub-side bulk job (copy, move, trash, delete, folder sync). */
export interface OpJob {
  id: string;
  kind: "ops";
  nodes?: string[];
  op: "copy" | "move" | "trash" | "delete" | "sync";
  title: string;
  state: OpState;
  conflictPolicy?: ConflictPolicy;
  progress: { bytes: number; totalBytes: number; entries: number; totalEntries: number; current: string };
  speed: number;
  counts: { total: number; done: number; skipped: number; failed: number };
  conflict?: { target: string; name: string; srcType: string; dstType: string; srcSize: number; dstSize: number };
  items?: OpItem[];
  itemsTruncated?: boolean;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}
export type OpLoc = { node: string; path: string };
export type SyncStepSpec =
  | { kind: "mkdir"; node: string; path: string }
  | { kind: "trash"; node: string; path: string }
  | { kind: "copy"; src: OpLoc; dst: { node: string; dir: string }; bytes?: number };
export type OpSpec =
  | { op: "copy" | "move"; items: OpLoc[]; dst: { node: string; dir: string }; conflict: ConflictPolicy; preserveTimes?: boolean }
  | { op: "trash" | "delete"; items: OpLoc[] }
  | { op: "sync"; steps: SyncStepSpec[]; title?: string };
export const opLive = (j: { state: OpState }) => j.state === "queued" || j.state === "running" || j.state === "paused" || j.state === "waiting";

const opFinishListeners = new Set<(j?: OpJob) => void>();
/** Panels refresh when a hub job ends (also fired for jobs started in another tab). */
export const onOpFinished = (fn: (j?: OpJob) => void) => {
  opFinishListeners.add(fn);
  return () => void opFinishListeners.delete(fn);
};
/** Jobs this tab started: if one finishes between two polls the panels still refresh. */
export const startedOps = new Set<string>();
export const emitOpFinished = (j?: OpJob) => {
  opFinishListeners.forEach((f) => f(j));
  fsListeners.forEach((f) => f());
};
const opReq = (path: string, method = "GET", body?: unknown) =>
  fetch(`/api/ops/jobs${path}`, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });

/** Options for sync copies: replace what is there, keep modification times. */
export interface SyncOpts {
  overwrite?: boolean;
  preserveTimes?: boolean;
}
export type { DiffMode, Loc };
export interface DiffApiOptions {
  mode: DiffMode;
  toleranceMs: number;
  ignoreCase: boolean;
  ignoreHidden: boolean;
  include: string;
  exclude: string;
  depth: number;
}
export type { DiffStatus };
export interface DiffSide {
  t: "file" | "dir" | "symlink" | "other";
  s: number;
  m: number;
  l?: string;
}
export interface DiffRow {
  p: string;
  rp?: string;
  /** "pending" until the row is final (progressive compare) */
  status: DiffStatus | "pending";
  mask?: number;
  listed?: boolean;
  l?: DiffSide;
  r?: DiffSide;
  newer?: "left" | "right";
  why?: string;
}
export interface DiffCounts {
  identical: number;
  different: number;
  leftOnly: number;
  rightOnly: number;
  error: number;
}
export interface DiffResult {
  left: Loc;
  right: Loc;
  options: DiffApiOptions & { include: string[]; exclude: string[] };
  rows: DiffRow[];
  files: DiffCounts;
  dirs: DiffCounts;
  hashedFiles: number;
  hashedBytes: number;
  warnings: string[];
  skipped?: { count: number; paths: string[] };
  incomplete?: boolean;
  durationMs: number;
}

/** Live state of a compare session (the hub keeps the rows; the SPA reads them per folder). */
export interface DiffStats {
  dirsScanned: number;
  dirsQueued: number;
  entries: number;
  hashed: number;
  hashQueued: number;
  hashedBytes: number;
  cacheHits: number;
  cacheMisses: number;
  startedAt: number;
  finishedAt?: number;
  rev: number;
  /** the hub follows both sides' change feeds for this compare */
  live?: boolean;
  warnings: string[];
  /** some paths were left out (patterns too expensive for them): "no differences" does not mean identical */
  incomplete?: boolean;
  skipped?: { count: number; paths: string[] };
}
export type DiffJobView = JobView & { left?: OpLoc; right?: OpLoc; startedAt?: number; finishedAt?: number; stats?: DiffStats; files?: DiffCounts; dirs?: DiffCounts };
export interface DiffFolder {
  rel: string;
  listed: boolean;
  status: DiffStatus | "pending";
  rows: DiffRow[];
  rev: number;
}
async function ndjson<T>(r: Response): Promise<T[]> {
  if (!r.ok) await j<unknown>(r);
  const text = await r.text();
  return text ? text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : [];
}

/** Pull request diff (read-only git on the node that holds the repository). */
export interface GitSide {
  ref: string;
  sha: string;
}
export interface GitFile {
  path: string;
  oldPath?: string;
  status: "A" | "M" | "D" | "R";
  add: number | null;
  del: number | null;
  binary: boolean;
  similarity?: number;
}
export interface GitDiff {
  base: GitSide;
  head: GitSide;
  mergeBase: string;
  files: GitFile[];
  truncated: boolean;
  note?: string;
  pr?: number;
}
export interface GitBlob {
  size: number;
  binary: boolean;
  tooLarge: boolean;
  content: string;
}
export interface GitRefs {
  bare: boolean;
  refs: string[];
  prs: { n: number; subject: string }[];
}
const gitUrl = (node: string, what: string, q: Record<string, string>) => `${nodeBase(node)}/api/git/${what}?${Object.entries(q).map(([k, v]) => `${k}=${enc(v)}`).join("&")}`;

export interface TrashItem {
  id: string;
  name: string;
  originalPath: string;
  deletedAt: number;
  type: Entry["type"];
  size: number;
  orphan?: boolean;
}
export interface TrashVolume {
  volume: string;
  items: TrashItem[];
  truncated: boolean;
}
export interface TrashResult {
  id: string;
  ok: boolean;
  path?: string;
  error?: string;
  conflict?: boolean;
  /** the item was restored, but something is left to do (its copy in the trash could not be removed) */
  warning?: string;
}
export type TrashConflict = "fail" | "rename" | "replace";
const trashPost = <T,>(node: string, op: string, body: unknown) =>
  fetch(`${nodeBase(node)}/api/trash/${op}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    .then((r) => j<T>(r))
    .then((v) => (fsChanged(node), v));

export interface Props {
  name: string;
  path: string;
  type: Entry["type"];
  size: number;
  diskBytes: number;
  mtime: number;
  atime: number;
  ctime: number;
  mode: number;
  uid: number;
  gid: number;
  owner: string | null;
  group: string | null;
  nlink: number;
  ino: number;
  linkTarget?: string;
  linkDir?: boolean;
  volume?: { mountpoint: string; device: string; fstype: string; network: boolean; netKind?: string; total: number; free: number };
}
export interface SizeResult {
  files: number;
  dirs: number;
  symlinks: number;
  other: number;
  bytes: number;
  diskBytes: number;
  truncated: boolean;
  mountsSkipped: number;
  errors: number;
}
export interface PermsBody {
  path: string;
  mode?: number;
  owner?: string | number;
  group?: string | number;
  recursive?: boolean;
  scope?: "all" | "files" | "dirs";
}
export interface PermsResult {
  changed: number;
  skipped: number;
  errors: number;
}

export interface Worktree {
  /** virtual path on the node; null when outside the agent's folders */
  path: string | null;
  gitPath: string;
  name: string;
  main: boolean;
  bare: boolean;
  branch: string | null;
  detached: boolean;
  head: string;
  locked: boolean;
  lockReason?: string;
  prunable: boolean;
  dirty: boolean | null;
  current: boolean;
}
export interface WorktreeList {
  repo: string | null;
  bare: boolean;
  worktrees: Worktree[];
  truncated: boolean;
}

export const api = {
  worktrees: (node: string, path: string) => fetch(`${nodeBase(node)}/api/git/worktrees?path=${enc(path)}`).then((r) => j<WorktreeList>(r)),
  startOp: (spec: OpSpec) =>
    opReq("", "POST", spec)
      .then((r) => j<OpJob>(r))
      .then((v) => {
        startedOps.add(v.id);
        jobStarted("hub");
        return v;
      }),
  opJobs: (background = false) => fetch("/api/ops/jobs", { headers: background ? BACKGROUND_HEADER : undefined }).then((r) => j<{ jobs: OpJob[] }>(r)),
  opJob: (id: string, background = false) => fetch(`/api/ops/jobs/${enc(id)}`, { headers: background ? BACKGROUND_HEADER : undefined }).then((r) => j<OpJob>(r)),
  opAction: (id: string, action: "pause" | "resume" | "cancel") => opReq(`/${id}/${action}`, "POST").then((r) => j<OpJob>(r)),
  opResolve: (id: string, action: "skip" | "overwrite" | "rename", all: boolean) => opReq(`/${id}/resolve`, "POST", { action, all }).then((r) => j<OpJob>(r)),
  dismissOp: (id: string) => opReq(`/${id}`, "DELETE").then((r) => j<unknown>(r)),
  props: (node: string, path: string) => fetch(`${nodeBase(node)}/api/fs/props?path=${enc(path)}`).then((r) => j<Props>(r)),
  startSize: (node: string, path: string, fresh = false) => postJob(node, "size", { path, fresh }),
  job: (node: string, id: string) => fetch(`${nodeBase(node)}/api/jobs/${id}`).then((r) => j<JobView>(r)),
  /** One entry changes at once (result); a recursive change starts a job (JobView with `id`). */
  perms: (node: string, b: PermsBody) =>
    fetch(`${nodeBase(node)}/api/fs/perms`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })
      .then((r) => j<PermsResult | JobView>(r))
      .then((v) => {
        if ("id" in v) jobStarted(node);
        return v;
      }),
  trashList: (node: string) => fetch(`${nodeBase(node)}/api/trash/list`).then((r) => j<{ volumes: TrashVolume[] }>(r)),
  trashRestore: (node: string, volume: string, ids: string[], o: { conflict?: TrashConflict; toDir?: string } = {}) =>
    trashPost<{ results: TrashResult[] }>(node, "restore", { volume, ids, ...o }),
  trashDelete: (node: string, volume: string, ids: string[]) => trashPost<{ results: TrashResult[] }>(node, "delete", { volume, ids }),
  trashEmpty: (node: string, volume: string, olderThanDays?: number) => trashPost<{ removed: number; failed: number }>(node, "empty", { volume, ...(olderThanDays !== undefined ? { olderThanDays } : {}) }),
  gitRefs: (node: string, path: string) => fetch(gitUrl(node, "refs", { path })).then((r) => j<GitRefs>(r)),
  gitDiff: (node: string, path: string, what: { pr: number } | { base: string; head: string }) =>
    fetch(gitUrl(node, "diff", { path, ...("pr" in what ? { pr: String(what.pr) } : what) })).then((r) => j<GitDiff>(r)),
  gitBlob: (node: string, path: string, sha: string, file: string) => fetch(gitUrl(node, "blob", { path, sha, file })).then((r) => j<GitBlob>(r)),
  readText: (node: string, path: string) => fetch(`${nodeBase(node)}/api/fs/text?path=${enc(path)}`).then((r) => j<TextFile>(r)),
  /** Save with optimistic concurrency. `etag` null creates a new file. 409 -> ConflictError with the current etag. */
  writeText: async (node: string, path: string, content: string, etag: string | null): Promise<WriteResult> => {
    const r = await fetch(`${nodeBase(node)}/api/fs/write?path=${enc(path)}${etag === null ? "&create=1" : ""}`, {
      method: "PUT",
      headers: etag === null ? {} : { "if-match": etag },
      body: content,
    });
    if (r.status === 409) {
      const b = (await r.json().catch(() => ({}))) as { error?: string; etag?: string };
      throw new ConflictError(b.error ?? "conflict", b.etag ?? "");
    }
    const out = await j<WriteResult>(r);
    fsChanged(node);
    return out;
  },
  /** Cluster nodes first, then the network sources (marked kind: "source"). */
  nodes: (background = false) =>
    fetch("/api/nodes", { headers: background ? BACKGROUND_HEADER : undefined })
      .then((r) => j<{ nodes: NodeInfo[]; sources?: NodeInfo[] }>(r))
      .then((r) => ({ nodes: [...r.nodes.map((n) => ({ ...n, kind: "node" as const })), ...(r.sources ?? []).map((s) => ({ ...s, kind: "source" as const }))] }))
      .then(async ({ nodes }) => {
        if (!nodes.some((node) => isDotNode(node.name))) return { nodes };
        return { nodes: await supportsDotNodeRoutes() ? nodes : nodes.filter((node) => !isDotNode(node.name)) };
      })
      .then((r) => (noteSources(r.nodes), r)),
  mounts: (node: string) => fetch(`${nodeBase(node)}/api/mounts`).then((r) => j<{ mounts: Mount[] }>(r)),
  disks: (url: string) => fetch(url, { cache: "no-store" }).then((r) => j<DiskOverview>(r)),
  diskHistory: (node: string, mount: string, until = Date.now()) => {
    const q = new URLSearchParams({ node, mount, since: String(until - 86_400_000), until: String(until), step: "14400" });
    return fetch(`/api/v1/disk-history?${q}`).then((r) => j<DiskHistory>(r));
  },
  /**
   * Stored sizes of a folder and its sub-folders; null (204) when the store has nothing. Never starts a scan. Mount points below the folder are left out:
   * another filesystem is not part of the folder's total (its size is not a share of it).
   */
  duCached: (node: string, path: string) =>
    fetch(`${nodeBase(node)}/api/du?path=${enc(path)}&depth=1&cachedOnly=1`).then((r) =>
      r.status === 204 ? null : j<{ entries: { path: string; type?: string; bytes: number; diskBytes: number; files: number; dirs: number; scannedAt?: number }[] }>(r).then((x) => x.entries.filter((e) => e.type !== "mount")),
    ),
  list: async (node: string, path: string, hidden: boolean, signal?: AbortSignal) => {
    if (isDotNode(node)) await requireDotNodeRoutes();
    return fetch(`${nodeBase(node)}/api/fs/list?path=${enc(path)}${hidden ? "&hidden=1" : ""}`, { signal }).then((r) =>
      j<{ path: string; entries: Entry[]; truncated: boolean }>(r),
    );
  },
  mkdir: (node: string, path: string) => post(node, "mkdir", { path }),
  symlink: (node: string, path: string, target: string, overwrite = false) => post(node, "symlink", { path, target, overwrite }),
  rename: (node: string, from: string, to: string) => post(node, "rename", { from, to }),
  move: (node: string, from: string[], toDir: string) => post(node, "move", { from, toDir }),
  copy: (node: string, from: string[], toDir: string, o: SyncOpts = {}) => post(node, "copy", { from, toDir, ...o }),
  trash: (node: string, paths: string[]) => post(node, "trash", { paths }),
  remove: (node: string, paths: string[]) => post(node, "delete", { paths }),
  startCompress: (node: string, dir: string, names: string[], format: ArchiveFormat, name: string, o: CompressOpts = {}, password?: Pw) =>
    postJob(node, "compress", { dir, names, format, name, ...o }, password),
  startExtract: (node: string, path: string, destDir: string, subfolder: boolean, o: { overwrite?: OverwritePolicy; entries?: string[] } = {}, password?: Pw) =>
    postJob(node, "extract", { path, destDir, subfolder, ...o }, password),
  jobs: (node: string, background = false) => fetch(`${nodeBase(node)}/api/jobs?followedSizes=1`, { headers: background ? BACKGROUND_HEADER : undefined }).then((r) => j<{ jobs: JobView[] }>(r)),
  cancelJob: (node: string, id: string) => fetch(`${nodeBase(node)}/api/jobs/${id}/cancel`, { method: "POST" }).then((r) => j<JobView>(r)),
  dismissJob: (node: string, id: string) => fetch(`${nodeBase(node)}/api/jobs/${id}`, { method: "DELETE" }).then((r) => j<unknown>(r)),
  archiveList: (node: string, path: string, password?: Pw, limit?: number) =>
    fetch(`${nodeBase(node)}/api/archive/list?path=${enc(path)}${limit ? `&limit=${limit}` : ""}`, { headers: pwHeaders(password) }).then(async (r) => {
      const saved = r.headers.get("x-filedeck-pw-source") === "saved";
      return { ...(await j<{ entries: ArchiveEntry[]; truncated: boolean; bytes: number; encrypted?: boolean }>(r)), usedSaved: saved };
    }),
  /** Is this PDF password protected? A saved password (hub vault) or the typed one is used server-side; `usedSaved` says the hub supplied it. */
  pdfStatus: (node: string, path: string, password?: Pw) =>
    fetch(`${nodeBase(node)}/api/pdf/status?path=${enc(path)}`, { headers: pwHeaders(password) }).then(async (r) => {
      const saved = r.headers.get("x-filedeck-pw-source") === "saved";
      return { ...(await j<{ encrypted: boolean; locked: boolean }>(r)), usedSaved: saved };
    }),
  vaultList: () => fetch("/api/vault").then((r) => j<{ entries: VaultEntry[]; persistent: boolean; ttlSeconds: number; maxHours: number }>(r)),
  vaultExtend: (id: string) => fetch(`/api/vault/${enc(id)}/extend`, { method: "POST" }).then((r) => j<VaultEntry>(r)),
  vaultForget: (id: string) => fetch(`/api/vault/${enc(id)}`, { method: "DELETE" }).then((r) => j<unknown>(r)),
  vaultForgetAll: () => fetch("/api/vault", { method: "DELETE" }).then((r) => j<{ removed: number }>(r)),
  vaultForgetPath: (node: string, path: string) =>
    fetch("/api/vault/forget", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ node, path }) }).then((r) => j<{ removed: number }>(r)),
  transfer: (src: { node: string; path: string }, dst: { node: string; dir: string }, op: "copy" | "move", o: SyncOpts = {}) =>
    fetch("/api/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ src, dst, op, ...o }),
    }).then((r) => j<unknown>(r)),
  startDiff: (left: Loc, right: Loc, options: DiffApiOptions) =>
    fetch("/api/diff/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ left, right, options }),
    }).then((r) => j<JobView>(r)),
  diffJobs: () => fetch("/api/diff/jobs", { headers: BACKGROUND_HEADER }).then((r) => j<{ jobs: DiffJobView[] }>(r)),
  diffJob: (id: string) => fetch(`/api/diff/jobs/${id}`).then((r) => j<DiffJobView>(r)),
  diffRows: (id: string, rel: string, signal?: AbortSignal) => fetch(`/api/diff/jobs/${id}/rows?rel=${encodeURIComponent(rel)}`, { signal }).then((r) => j<DiffFolder>(r)),
  diffFocus: (id: string, rels: string[]) =>
    fetch(`/api/diff/jobs/${id}/focus`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rels }) }).then((r) => j<unknown>(r)),
  diffSubtree: (id: string, rels: string[]) =>
    fetch(`/api/diff/jobs/${id}/subtree`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rels }) }).then((r) => ndjson<DiffRow>(r)),
  diffPaths: (id: string, statuses: string[]) => fetch(`/api/diff/jobs/${id}/paths?status=${statuses.join(",")}`).then((r) => ndjson<string>(r)),
  diffResult: (id: string) => fetch(`/api/diff/jobs/${id}/result`).then((r) => j<DiffResult>(r)),
  cancelDiff: (id: string) => fetch(`/api/diff/jobs/${id}/cancel`, { method: "POST" }).then((r) => j<JobView>(r)),
  dismissDiff: (id: string) => fetch(`/api/diff/jobs/${id}`, { method: "DELETE" }).then((r) => j<unknown>(r)),
  upload: (node: string, dir: string, file: File, onProgress?: (f: number) => void) =>
    new Promise<void>((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open("PUT", `${nodeBase(node)}/api/fs/upload?dir=${enc(dir)}&name=${enc(file.name)}`);
      x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
      x.onload = () => {
        noteXhr(x);
        if (x.status < 300) return resolve();
        let msg = x.statusText;
        try {
          msg = (JSON.parse(x.responseText) as { error?: string }).error ?? msg;
        } catch {
          /* ignore */
        }
        reject(new Error(msg));
      };
      x.onerror = () => reject(new Error("network error"));
      x.send(file);
    }),
};

export const join = (dir: string, name: string) => (dir === "/" ? "" : dir) + "/" + name;
export const parent = (p: string) => p.replace(/\/[^/]+\/?$/, "") || "/";

export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ["KiB", "MiB", "GiB", "TiB", "PiB"];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}
export { fmtDate } from "./fmtDate";

export const MAX_EDIT = 5 * 1024 * 1024;
const NOT_TEXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "mp4", "m4v", "webm", "mov", "mkv", "avi", "wmv", "flv", "mpg", "mpeg", "wma", "aiff", "mp3", "m4a", "ogg", "wav", "flac", "opus", "pdf", "zip", "gz", "tgz", "7z", "xz", "bz2", "tar", "iso", "bin", "exe", "so"]);
/** Cheap client-side check; the agent still refuses binary or oversize content. */
export const canEdit = (e: Entry) =>
  (e.type === "file" || (e.type === "symlink" && !e.linkDir)) && e.size <= MAX_EDIT && !NOT_TEXT.has(e.name.slice(e.name.lastIndexOf(".") + 1).toLowerCase());

export const mediaInfo = (node: string, path: string) => fetch(`${nodeBase(node)}/api/fs/mediainfo?path=${enc(path)}`).then((r) => j<MediaInfo>(r));
export const stat = (node: string, path: string, signal?: AbortSignal) => fetch(`${nodeBase(node)}/api/fs/stat?path=${enc(path)}`, { signal }).then((r) => j<Entry>(r));
/** Create an empty file (fails with 409 when it exists). */
export const createFile = (node: string, path: string) => api.writeText(node, path, "", null);
const MODE_BITS = "rwxrwxrwx";
/** `-rw-r--r--` style string for a st_mode. */
export function fmtMode(mode: number, type: Entry["type"]): string {
  let s = type === "dir" ? "d" : type === "symlink" ? "l" : "-";
  for (let i = 0; i < 9; i++) s += mode & (1 << (8 - i)) ? MODE_BITS[i] : "-";
  return s;
}

export interface SearchHit {
  /** path below the searched folder */
  p: string;
  t: Entry["type"];
  s: number;
  m: number;
  /** content hits: first matching line, its text, and the number of matching lines */
  l?: number;
  x?: string;
  n?: number;
}
export interface SearchDone {
  scanned: number;
  grepped: number;
  skipped: number;
  capped: boolean;
  truncated: boolean;
  depthLimited: boolean;
  errors: number;
}

/**
 * The header of a request the app makes by itself, not because of something the person did: a refresh after a change feed event, a
 * reconnect or a poll, and the sign-in check after a dropped feed. The hub does not count such a request as use of the session, so an
 * open tab alone does not keep an idle session alive.
 */
export const BACKGROUND_HEADER: Readonly<Record<string, string>> = Object.freeze({ "x-filedeck-background": "1" });

/** Streams a search (NDJSON from the agent) and reports each batch; abort the signal to cancel the walk on the node. */
/**
 * The folder listing, streamed when the node supports it (the agent sends NDJSON batches in the default order, so a folder with tens of
 * thousands of entries paints its first rows at once); sources that answer with plain JSON are handled the same way as one batch.
 * `onBatch` gets every batch as it arrives; the resolved value says whether the listing was cut off.
 */
export async function listStream(
  node: string,
  path: string,
  hidden: boolean,
  signal: AbortSignal,
  onBatch: (entries: Entry[]) => void,
  o: { background?: boolean } = {},
): Promise<{ truncated: boolean }> {
  if (isDotNode(node)) await requireDotNodeRoutes();
  const r = await fetch(`${nodeBase(node)}/api/fs/list?path=${enc(path)}&stream=1${hidden ? "&hidden=1" : ""}`, { signal, ...(o.background ? { headers: BACKGROUND_HEADER } : {}) });
  if (!r.ok) await j<unknown>(r);
  if (!(r.headers.get("content-type") ?? "").includes("ndjson") || !r.body) {
    const v = (await r.json()) as { entries: Entry[]; truncated: boolean };
    onBatch(v.entries);
    return { truncated: v.truncated };
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let done: { truncated: boolean } | null = null;
  for (;;) {
    const { value, done: end } = await reader.read();
    buf += dec.decode(value, { stream: !end });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const o = JSON.parse(line) as { e?: Entry[]; done?: { truncated: boolean }; error?: string };
      if (o.error) throw new Error(o.error);
      if (o.e) onBatch(o.e);
      if (o.done) done = o.done;
    }
    if (end) break;
  }
  if (!done) throw new Error("listing ended unexpectedly");
  return done;
}

export async function searchStream(node: string, path: string, f: SearchForm, hidden: boolean, signal: AbortSignal, onBatch: (hits: SearchHit[], scanned: number) => void): Promise<SearchDone> {
  const qs = new URLSearchParams({ path, q: f.q, mode: f.mode, ic: f.ic ? "1" : "0", content: f.content, cre: f.cre ? "1" : "0", cic: f.cic ? "1" : "0", types: f.types });
  if (hidden) qs.set("hidden", "1");
  const r = await fetch(`${nodeBase(node)}/api/fs/search?${qs}`, { signal });
  if (!r.ok) await j<unknown>(r);
  const reader = (r.body as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let buf = "";
  let done: SearchDone | null = null;
  for (;;) {
    const { value, done: end } = await reader.read();
    buf += dec.decode(value, { stream: !end });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const o = JSON.parse(line) as { e?: { h: SearchHit[]; sc: number }; done?: SearchDone; error?: string };
      if (o.error) throw new Error(o.error);
      if (o.e) onBatch(o.e.h, o.e.sc);
      if (o.done) done = o.done;
    }
    if (end) break;
  }
  if (!done) throw new Error("search ended unexpectedly");
  return done;
}

const THUMB_IMAGE = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "avif", "ico"]);
const THUMB_VIDEO = new Set(["mp4", "m4v", "mov", "mkv", "webm", "avi", "mpg", "mpeg", "ts", "ogv", "wmv", "flv", "3gp"]);
/** Which files get a thumbnail tile (mirrors the agent); SVG is drawn from the file itself when small. */
export function thumbKind(name: string): "image" | "video" | "svg" | null {
  const i = name.lastIndexOf(".");
  if (i < 1) return null;
  const e = name.slice(i + 1).toLowerCase();
  return e === "svg" ? "svg" : THUMB_IMAGE.has(e) ? "image" : THUMB_VIDEO.has(e) ? "video" : null;
}
export const thumbUrl = (node: string, path: string, mtime: number | null, retry = 0) => `${nodeBase(node)}/api/fs/thumb?path=${enc(path)}&m=${Math.floor(mtime ?? 0)}${retry ? "&r=" + retry : ""}`;
