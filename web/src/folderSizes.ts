import { BACKGROUND_HEADER, fmtDate, nodeBase, parent, type Entry, type JobView, type SizeResult } from "./api";

export interface StoredSize {
  path: string;
  bytes: number;
  scannedAt: number;
}

export interface StoredFolderSizes {
  sizes: ReadonlyMap<string, StoredSize>;
  truncated: boolean;
}

export async function readFolderSizes(node: string, path: string): Promise<StoredFolderSizes> {
  const q = new URLSearchParams({ path, cachedOnly: "1", children: "1" });
  const response = await fetch(`${nodeBase(node)}/api/du?${q}`, { headers: BACKGROUND_HEADER });
  if (!response.ok || response.status === 204) return { sizes: new Map(), truncated: false };
  const data = await response.json() as { path: string; entries: StoredSize[]; truncated?: boolean };
  // An older agent can answer with the whole depth-one tree. A partial row or an
  // unmeasured mount has no usable timestamp.
  const sizes = new Map((data.entries ?? []).filter((e) => e.scannedAt > 0 && e.path !== data.path && parent(e.path) === data.path)
    .map((e) => [e.path.slice(e.path.lastIndexOf("/") + 1), e]));
  return { sizes, truncated: data.truncated === true };
}

export const sizeAge = (size: StoredSize) => `As of ${fmtDate(size.scannedAt)}`;
export const isSizeJob = (job: JobView) => job.kind === "size" || job.kind === "du";
export const sizeJobLive = (job?: JobView) => job?.state === "queued" || job?.state === "running";

export function folderJobs(jobs: readonly JobView[]) {
  const byPath = new Map<string, JobView>();
  for (const job of jobs) {
    if (!isSizeJob(job)) continue;
    for (const path of [job.path, job.requestedPath]) {
      if (path === undefined) continue;
      const previous = byPath.get(path);
      if (!previous || (sizeJobLive(job) && !sizeJobLive(previous))
        || (sizeJobLive(job) === sizeJobLive(previous) && job.createdAt > previous.createdAt)) byPath.set(path, job);
    }
  }
  return byPath;
}

export function sizeResult(job?: JobView): SizeResult | undefined {
  if (job?.state !== "done" || !job.result) return undefined;
  const result = job.result as Partial<SizeResult> & { res?: SizeResult };
  const size = result.res ?? result;
  return typeof size.bytes === "number" && typeof size.diskBytes === "number" ? size as SizeResult : undefined;
}

export function compareEntrySize(a: Entry, b: Entry, sizes: ReadonlyMap<string, StoredSize>, asc: boolean): number {
  const bytes = (e: Entry) => e.type === "dir" ? (e.locked ? undefined : sizes.get(e.name)?.bytes) : e.linkDir ? undefined : e.size;
  const left = bytes(a);
  const right = bytes(b);
  if (left === undefined) return right === undefined ? 0 : 1;
  if (right === undefined) return -1;
  return asc ? left - right : right - left;
}
