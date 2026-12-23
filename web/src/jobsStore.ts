import { useSyncExternalStore } from "react";
import type { JobView } from "./api";
import type { JobsSnapshot } from "./Jobs";

const EMPTY_JOBS: JobView[] = [];
let snapshot: JobsSnapshot | undefined;
const listeners = new Set<() => void>();

export function getJobsSnapshot(): JobsSnapshot | undefined {
  return snapshot;
}

export function publishJobsSnapshot(next: JobsSnapshot): void {
  if (
    snapshot &&
    snapshot.jobs === next.jobs &&
    snapshot.ops === next.ops &&
    snapshot.compares === next.compares &&
    snapshot.uploads === next.uploads &&
    snapshot.stale === next.stale &&
    snapshot.opDetail === next.opDetail &&
    snapshot.loading === next.loading
  ) {
    return;
  }
  snapshot = next;
  for (const fn of listeners) fn();
}

export function subscribeJobsSnapshot(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Subscribe to the latest jobs snapshot without causing Workspace to re-render on every poll. */
export function useJobsSnapshot(): JobsSnapshot | undefined {
  return useSyncExternalStore(subscribeJobsSnapshot, getJobsSnapshot);
}

/** Subscribe to only one node's job list, returning a stable array reference when that node's jobs have not changed. */
export function useNodeJobs(node: string): JobView[] {
  return useSyncExternalStore(
    subscribeJobsSnapshot,
    () => snapshot?.jobs[node] ?? EMPTY_JOBS,
  );
}
