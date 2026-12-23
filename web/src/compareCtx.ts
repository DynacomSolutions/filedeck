import { createContext, useContext } from "react";
import type { ReportMessage } from "./Message";
import type { DiffCounts, DiffJobView, DiffStats, Loc, OpJob } from "./api";
import type { CNode } from "./compareModel";
import type { Plan, SyncAction } from "./folderSync";
import type { DiffStatus, FolderState, Leaf, UiOpts } from "./urlState";

/** Same height as a normal file-list row (22 px line plus 2 x .5rem padding and the 1 px separator). */
export const ROW_H = 39;

export type Side = "left" | "right";
export type ComparePresets = Record<string, UiOpts>;

export interface CompareExec {
  action: SyncAction;
  plan: Plan;
  state: "plan" | "running" | "done";
  /** the sync job is being created: Run is disabled until the hub answers */
  starting?: boolean;
  done: number;
  errors: string[];
  canceled: boolean;
  jobId?: string;
  job?: OpJob;
}

export interface CompareSummary {
  files: DiffCounts;
  dirs: DiffCounts;
  stats: DiffStats;
  done: boolean;
  /** folders scanned per second (recent) */
  rate: number;
}

export interface CompareCtl {
  st: FolderState;
  sideOf: (panelId: string) => Side | null;
  /** live totals of the running or finished compare (null before the first status) */
  summary: CompareSummary | null;
  job: DiffJobView | null;
  running: boolean;
  err: string;
  rows: CNode[];
  /** nesting depth of a visible row (expanded sub-folders), same list on both sides */
  depthOf: (p: string) => number;
  expanded: ReadonlySet<string>;
  toggleOpen: (p: string) => void;
  hide: ReadonlySet<DiffStatus>;
  selected: ReadonlySet<string>;
  cursor: string | null;
  setCursor: (p: string | null) => void;
  setSelected: (s: Set<string>) => void;
  click: (e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }, n: CNode) => void;
  open: (n: CNode) => void;
  go: (rel: string) => void;
  up: () => void;
  exit: () => void;
  start: (opts?: UiOpts) => void;
  cancel: () => void;
  selectDiffering: () => void;
  /** a row plus every loaded row below it */
  descend: (n: CNode) => string[];
  setOpts: (o: UiOpts) => void;
  setPreset: (p: string) => void;
  toggleStatus: (s: DiffStatus) => void;
  preview: (a: SyncAction, paths?: string[]) => void;
  exec: CompareExec | null;
  runExec: () => void;
  stopExec: () => void;
  closeExec: () => void;
  presets: ComparePresets;
  savePreset: (name: string) => void;
  deletePreset: () => void;
  scrollers: React.MutableRefObject<{ left: HTMLElement | null; right: HTMLElement | null }>;
  syncScroll: (from: Side, top: number) => void;
  onStatus: ReportMessage;
  filtersActive: boolean;
  onKey: (side: Side, e: React.KeyboardEvent) => boolean;
}

export interface CompareHookArgs {
  state: FolderState | null;
  setState: (fn: (s: FolderState | null) => FolderState | null) => void;
  leafOf: (id: string) => Leaf | undefined;
  patchLeaf: (id: string, p: Partial<Leaf>) => void;
  activeId: string;
  onFileDiff: (l: Loc, r: Loc) => void;
  onStatus: ReportMessage;
}

export const CompareCtx = createContext<CompareCtl | null>(null);
export const useCompareCtl = () => useContext(CompareCtx);
