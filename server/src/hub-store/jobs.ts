import type { StoreMethods } from "./index.ts";
import type { JobRow, JobStore } from "../job-store.ts";

export type JobLease = { id: string; owner: string; fence: bigint };
export type HubJobRow = JobRow & { fence: bigint; checkpoint: string | null };

export interface HubJobStore extends StoreMethods<Pick<JobStore,
  "promote" | "seen" | "seenAt" | "stateOf" | "setCancel" | "flagCancel" | "paramsBytes" | "liveCount" | "prune"
>> {
  get(id: string, scope: string): Promise<HubJobRow | undefined>;
  list(scope: string): Promise<HubJobRow[]>;
  create(row: Omit<JobRow, "cancel">, leaseMs: number): Promise<JobLease | undefined>;
  /** Claim only an expired lease. Resume external work only from a confirmed checkpoint. */
  claim(id: string, owner: string, leaseMs: number): Promise<{ lease: JobLease; job: HubJobRow } | undefined>;
  /** Return false after lease loss. Check the fence on each worker update, including release. */
  update(lease: JobLease, patch: Partial<Pick<HubJobRow, "view" | "state" | "finished_at" | "checkpoint">>): Promise<boolean>;
  beat(lease: JobLease, leaseMs: number): Promise<boolean>;
  release(lease: JobLease): Promise<boolean>;
}
