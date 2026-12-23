import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import useSWR from "swr";
import { api, parent, type JobView } from "./api";
import { folderJobs, readFolderSizes, sizeJobLive, type StoredFolderSizes } from "./folderSizes";
import { getJobsSnapshot, subscribeJobsSnapshot, useNodeJobs } from "./jobsStore";
import { useViewAs, viewAsParam } from "./viewAs";

type JobLists = Record<string, JobView[]>;
type Start = (node: string, path: string, fresh: boolean) => Promise<JobView>;
const FolderJobs = createContext<{ lists: JobLists; starts: ReadonlyMap<string, JobView | null>; start: Start } | null>(null);
const empty: StoredFolderSizes = { sizes: new Map(), truncated: false };
const noJobs: JobView[] = [];
const noLists: JobLists = {};

export function FolderJobsProvider({ lists, children }: { lists?: JobLists; children: ReactNode }) {
  const [starts, setStarts] = useState(new Map<string, JobView | null>());
  const pending = useRef(new Map<string, Promise<JobView>>());
  useEffect(() => {
    if (!starts.size) return;
    const reconcile = (activeLists: JobLists) => {
      setStarts((previous) => {
        const seen = Array.from(previous).filter(([key, job]) => {
          const node = key.slice(0, key.indexOf("\0"));
          const path = key.slice(node.length + 1);
          return job && activeLists[node]?.some((j) => j.id === job.id && (j.path === path || j.requestedPath === path));
        });
        if (!seen.length) return previous;
        const next = new Map(previous);
        for (const [key] of seen) next.delete(key);
        return next;
      });
    };
    reconcile(lists ?? getJobsSnapshot()?.jobs ?? noLists);
    if (lists) return;
    return subscribeJobsSnapshot(() => reconcile(getJobsSnapshot()?.jobs ?? noLists));
  }, [lists, starts.size]);
  const start = useCallback<Start>((node, path, fresh) => {
    const key = `${node}\0${path}`;
    const same = pending.current.get(key);
    if (same) return same;
    const request = api.startSize(node, path, fresh).then((job) => {
      setStarts((previous) => new Map(previous).set(key, job));
      return job;
    }, (error: unknown) => {
      setStarts((previous) => {
        const next = new Map(previous);
        next.delete(key);
        return next;
      });
      throw error;
    }).finally(() => pending.current.delete(key));
    pending.current.set(key, request);
    setStarts((previous) => new Map(previous).set(key, null));
    return request;
  }, []);
  const value = useMemo(() => ({ lists: lists ?? noLists, starts, start }), [lists, starts, start]);
  return <FolderJobs.Provider value={value}>{children}</FolderJobs.Provider>;
}

export function useFolderJob(node: string, path: string, resolvedPath?: string) {
  const context = useContext(FolderJobs);
  const storeJobs = useNodeJobs(node);
  const key = `${node}\0${path}`;
  const jobs = context?.lists[node] ?? storeJobs;
  const byPath = useMemo(() => folderJobs(jobs), [jobs]);
  const started = context?.starts.get(key);
  const listed = byPath.get(path) ?? (resolvedPath === undefined ? undefined : byPath.get(resolvedPath));
  const returned = started && (jobs.find((j) => j.id === started.id) ?? started);
  const job = returned && (!listed || returned.createdAt > listed.createdAt) ? returned : listed;
  return {
    job, starting: started === null,
    start: (fresh: boolean) => sizeJobLive(job) ? Promise.resolve(job) : (context?.start ?? api.startSize)(node, path, fresh),
    cancel: () => job && api.cancelJob(node, job.id),
  };
}

export function useListingSizes(node: string, path: string, hasFolders: boolean, listing: number, listedPath = path) {
  const context = useContext(FolderJobs);
  const storeJobs = useNodeJobs(node);
  const jobs = context?.lists[node] ?? storeJobs;
  const byPath = useMemo(() => folderJobs(jobs), [jobs]);
  // Read the stored rows again after a child scan saves new totals.
  const finished = jobs.reduce((latest, j) => j.state === "done" && j.path && parent(j.path) === listedPath
    ? Math.max(latest, j.finishedAt ?? 0) : latest, 0);
  const viewAs = viewAsParam(useViewAs());
  const { data, mutate } = useSWR(hasFolders ? ["folder-sizes", node, path, viewAs ?? ""] as const : null,
    ([, n, p]) => readFolderSizes(n, p), {
      // SWR's default comparator does not compare Map entries.
      compare: Object.is, revalidateOnFocus: false, shouldRetryOnError: false,
    });
  const last = useRef({ node, path, listing, finished, hasFolders });
  useEffect(() => {
    const before = last.current;
    last.current = { node, path, listing, finished, hasFolders };
    if (hasFolders && before.hasFolders && node === before.node && path === before.path
      && (listing !== before.listing || finished > before.finished)) void mutate();
  }, [node, path, listing, finished, hasFolders, mutate]);
  return { ...(data ?? empty), byPath };
}
