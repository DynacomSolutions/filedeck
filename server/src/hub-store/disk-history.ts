import type { StoreMethods } from "./index.ts";
import type { DiskHistoryStore } from "../disk-history.ts";

export interface HubDiskHistoryStore extends StoreMethods<Pick<DiskHistoryStore,
  "alert" | "history" | "metricLines" | "lastCycle" | "close"
>> {
  /**
   * Claim a due cycle in one transaction. Run collect only if the claim succeeds.
   * Commit the samples, rollups, retention and cycle marker together.
   */
  sampleCycle(at: number, collect: () => Promise<Parameters<DiskHistoryStore["record"]>[1]>): Promise<boolean>;
}
