import type { ReportMessage } from "./Message";
// In-place folder compare (Total Commander / WinMerge style): two open panels show the two
// sides of one diff result, rows aligned by relative path, scrolling and navigation synced.
// The diff itself is the existing hub job (/api/diff/jobs); sync actions are one hub op job.
import { useSettings } from "./settings";
import { ArrowLeft, ArrowRight, ArrowUp, ChevronDown, ChevronRight, CircleAlert, Equal, EqualNot, LoaderCircle, TriangleAlert, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, fmtDate, fmtSize, opLive, type DiffApiOptions, type DiffCounts, type DiffJobView, type DiffMode, type DiffRow, type SyncStepSpec } from "./api";
import { CompareCtx, ROW_H, useCompareCtl, type CompareCtl, type CompareExec, type CompareHookArgs, type ComparePresets, type CompareSummary, type Side } from "./compareCtx";
export { CompareCtx, ROW_H, useCompareCtl, type CompareCtl, type CompareSummary, type Side };
import { flattenFolders, joinRoot, rangeBetween, relUnder, singleFlight, type CNode, type FolderData } from "./compareModel";
import { parsePresets, sanitizeOpts } from "./comparePresets";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { usePhone } from "./viewport";
import { Modal } from "./ArchiveDialog";
import { FileIcon } from "./FileIcon";
import { Tip } from "./Tooltip";
import { getPresentation, usePresentation } from "./presentation";
import { joinRel, pickedForPlan, planSync, type Plan, type Step, type SyncAction } from "./folderSync";
import { DIFF_STATUSES, type DiffStatus, type FolderState, type Leaf, type UiOpts } from "./urlState";
import * as Ic from "lucide-react";
import { backoff, classify, gaveUp } from "./jobPoll";
import { Dropdown } from "./Dropdown";
import { t, useI18n, type MessageKey } from "./i18n";

const modeLabel = (id: DiffMode) => t(`cmp.mode.${id}` as MessageKey);
const modeShort = (id: DiffMode) => t(`cmp.mode.${id}.short` as MessageKey);
const modeHelp = (id: DiffMode) => t(`cmp.mode.${id}.help` as MessageKey);
const statusLabel = (s: DiffStatus) => t(`cmp.status.${s}` as MessageKey);
const actionLabel = (a: SyncAction) => t(`cmp.action.${a}` as MessageKey);
const sideLabel = (s: Side) => t(`cmp.side.${s}` as MessageKey);
const sideCapLabel = (s: Side) => t(`cmp.sideCap.${s}` as MessageKey);

/* ------------------------------------------------------------------ options and presets */

export const MODES: { id: DiffMode; label: string; short: string; help: string }[] = [
  { id: "name", label: "Name only", short: "Name", help: "Present on both sides means identical" },
  { id: "size", label: "Size", short: "Size", help: "Same size means identical" },
  { id: "mtime", label: "Modified time", short: "Time", help: "Same modified time (within the tolerance) means identical" },
  { id: "quick", label: "Quick (size + time, then hash)", short: "Quick", help: "Size differs: different. Size and time match: identical. Otherwise sha256 is compared on the nodes" },
  { id: "content", label: "Content (sha256)", short: "Content", help: "Equal size, then sha256 computed on each node; no file data crosses nodes" },
];
const toApi = (o: UiOpts): DiffApiOptions => ({
  mode: o.mode,
  toleranceMs: Math.max(0, Math.round(o.toleranceSec * 1000)),
  ignoreCase: o.ignoreCase,
  ignoreHidden: o.ignoreHidden,
  include: o.include,
  exclude: o.exclude,
  depth: o.depth,
});
const PRESET_KEY = "filedeck-folderdiff-presets";
type Presets = ComparePresets;
function loadPresets(): Presets {
  try {
    return parsePresets(localStorage.getItem(PRESET_KEY));
  } catch {
    return {};
  }
}
function savePresets(p: Presets) {
  try {
    localStorage.setItem(PRESET_KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable */
  }
}

export const STATUS: Record<DiffStatus, { Icon: LucideIcon; label: string }> = {
  identical: { Icon: Equal, label: "Identical" },
  different: { Icon: EqualNot, label: "Different" },
  "left-only": { Icon: ArrowLeft, label: "Left only" },
  "right-only": { Icon: ArrowRight, label: "Right only" },
  error: { Icon: CircleAlert, label: "Error" },
};
const ACTION_LABEL: Record<SyncAction, string> = {
  "copy-lr": "Copy left to right",
  "copy-rl": "Copy right to left",
  "delete-left": "Delete from left",
  "delete-right": "Delete from right",
};
/** Height of the column header row inside each scroller (same on both sides, so row 0 lines up). */
export const HEAD_H = 28;

type Exec = CompareExec;

/* ------------------------------------------------------------------ controller */

const EMPTY: DiffCounts = { identical: 0, different: 0, leftOnly: 0, rightOnly: 0, error: 0 };
const nameOfRel = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

export function useCompare({ state, setState, leafOf, patchLeaf, activeId, onFileDiff, onStatus }: CompareHookArgs): CompareCtl | null {
  const st = state;
  const stRef = useRef(st);
  stRef.current = st;
  const [job, setJob] = useState<DiffJobView | null>(null);
  /** the hub session (kept after the job finishes, so folders can still be read); dismissed on exit or restart */
  const [jobId, setJobId] = useState("");
  const [err, setErr] = useState("");
  const [folders, setFolders] = useState<ReadonlyMap<string, FolderData>>(new Map());
  const [rate, setRate] = useState(0);
  const [selected, setSelectedState] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState<string | null>(null);
  /** where the current range selection started; Shift+click and Shift+Arrow extend from here */
  const anchor = useRef<string | null>(null);
  /** the selection set made by "Select differing": complete as it is, nothing below it is added for a sync */
  const exactSel = useRef<ReadonlySet<string> | null>(null);
  const runOnce = useRef(singleFlight());
  const [exec, setExec] = useState<Exec | null>(null);
  const [presets, setPresets] = useState<Presets>(loadPresets);
  const scrollers = useRef<{ left: HTMLElement | null; right: HTMLElement | null }>({ left: null, right: null });
  const hide = useMemo(() => new Set<DiffStatus>(st?.hide ?? []), [st?.hide]);
  const rel = st?.rel ?? "";
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const flat = useMemo(() => (jobId ? flattenFolders(folders, rel, hide, expanded) : []), [jobId, folders, rel, hide, expanded]);
  const rows = useMemo(() => flat.map((f) => f.n), [flat]);
  const depths = useMemo(() => new Map(flat.map((f) => [f.n.row.p, f.depth])), [flat]);
  const toggleOpen = (p: string) =>
    setExpanded((x) => {
      const next = new Set(x);
      next.has(p) ? next.delete(p) : next.add(p);
      return next;
    });
  const running = job !== null && (job.state === "queued" || job.state === "running");
  const setSelected = (s: Set<string>) => setSelectedState(s);
  /** right spelling of a shared relative folder (only differs when names match ignoring case) */
  const rightRelOf = useCallback(
    (r: string) => {
      if (!r) return r;
      const row = folders.get(parentOf(r))?.rows.find((x) => x.p === r);
      return row?.rp ?? r;
    },
    [folders],
  );

  const start = useCallback(async (opts?: UiOpts) => {
    const s = stRef.current;
    if (!s) return;
    setErr("");
    setSelectedState(new Set());
    setFolders(new Map());
    setRate(0);
    setJobId((old) => {
      if (old) api.cancelDiff(old).catch(() => undefined).finally(() => api.dismissDiff(old).catch(() => undefined));
      return "";
    });
    try {
      const j = await api.startDiff(s.left, s.right, toApi(opts ?? s.opts));
      setJob(j);
      setJobId(j.id);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);

  // Enter or restore compare mode: run the comparison once.
  const ran = useRef(false);
  useEffect(() => {
    if (!st) {
      ran.current = false;
      setJob(null);
      setFolders(new Map());
      setErr("");
      setExec(null);
      setSelectedState(new Set());
      setJobId((old) => {
        if (old) api.cancelDiff(old).catch(() => undefined).finally(() => api.dismissDiff(old).catch(() => undefined));
        return "";
      });
      return;
    }
    if (!ran.current) {
      ran.current = true;
      void start();
    }
  }, [!st]); // eslint-disable-line react-hooks/exhaustive-deps

  // Folders on screen: the current one and every expanded one below it. The hub lists and hashes these first.
  const visible = useMemo(() => [rel, ...[...expanded].filter((p) => !rel || p.startsWith(rel + "/"))], [rel, expanded]);
  const visibleKey = visible.join("\u0000");
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const fetchFolders = useCallback(async (id: string, rels: string[]) => {
    const got = await Promise.all(rels.map((r) => api.diffRows(id, r).catch(() => null)));
    setFolders((old) => {
      const next = new Map(old);
      got.forEach((f, i) => {
        if (f) next.set(rels[i] as string, { listed: f.listed, rows: f.rows });
      });
      return next;
    });
  }, []);
  useEffect(() => {
    if (!jobId) return;
    api.diffFocus(jobId, visible).catch(() => undefined);
    const missing = visible.filter((r) => !folders.has(r));
    if (missing.length) void fetchFolders(jobId, missing);
  }, [jobId, visibleKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll the session: totals and progress every tick; visible folders again whenever any row changed.
  useEffect(() => {
    if (!jobId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rev = -1;
    let last: { t: number; dirs: number } | null = null;
    let delay = 500;
    let fails = 0;
    let since = 0;
    const tick = async () => {
      try {
        const j = await api.diffJob(jobId);
        if (!live) return;
        fails = 0;
        setJob(j);
        const stt = j.stats;
        if (stt) {
          const now = Date.now();
          if (last && now > last.t) {
            const inst = ((stt.dirsScanned - last.dirs) * 1000) / (now - last.t);
            setRate((r) => (r ? r * 0.6 + inst * 0.4 : inst));
          }
          last = { t: now, dirs: stt.dirsScanned };
          if (stt.rev !== rev) {
            rev = stt.rev;
            await fetchFolders(jobId, visibleRef.current);
          }
        }
        if (j.state === "failed" || j.state === "canceled") {
          setErr(j.state === "failed" ? (j.error ?? t("cmp.failed")) : t("cmp.cancelled"));
          return;
        }
        // A finished compare stays live: the hub follows both sides' change feeds, so keep reading (more slowly).
        delay = j.state === "done" ? 1500 : 500;
      } catch (e) {
        if (live && /not found/i.test((e as Error).message)) {
          // the hub dropped this compare while nobody was reading it (idle tab): run it again
          live = false;
          void start();
          return;
        }
        // the hub is restarting: retry with backoff, give up after five minutes
        if (live && classify(e) === "unreachable") {
          if (!fails++) since = Date.now();
          if (!gaveUp(since, Date.now())) delay = backoff(fails);
          else {
            setErr(t("cmp.hubUnreachable"));
            return;
          }
        } else {
          if (live) setErr((e as Error).message);
          return;
        }
      }
      if (live) timer = setTimeout(() => void tick(), delay);
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [jobId, fetchFolders]);

  /** A row plus every loaded row below it (folders not loaded yet are taken whole by the sync planner). */
  const withLoaded = useCallback(
    (n: CNode, out: string[] = []): string[] => {
      if (n.skel) return out;
      out.push(n.row.p);
      if (n.isDir) for (const r of folders.get(n.row.p)?.rows ?? []) withLoaded({ row: r, name: nameOfRel(r.p), isDir: (r.l?.t ?? r.r?.t) === "dir", children: [] }, out);
      return out;
    },
    [folders],
  );

  /* ---------- navigation: both panels always show the same relative folder ---------- */
  const lp = st ? leafOf(st.lp) : undefined;
  const rp = st ? leafOf(st.rp) : undefined;
  const exit = useCallback(() => {
    const j = jobId;
    if (j) api.cancelDiff(j).catch(() => undefined);
    setState(() => null);
  }, [jobId, setState]);
  const go = useCallback(
    (to: string) => {
      const s = stRef.current;
      if (!s) return;
      setState((x) => (x ? { ...x, rel: to } : x));
      const l = leafOf(s.lp);
      const r = leafOf(s.rp);
      if (l) patchLeaf(s.lp, { node: s.left.node, path: joinRoot(s.left.path, to), sel: undefined, sels: undefined, closed: undefined, sr: undefined, q: undefined });
      if (r) patchLeaf(s.rp, { node: s.right.node, path: joinRoot(s.right.path, rightRelOf(to)), sel: undefined, sels: undefined, closed: undefined, sr: undefined, q: undefined });
      setCursor(null);
      anchor.current = null;
      setSelectedState(new Set());
      setExpanded(new Set());
      scrollers.current.left?.scrollTo?.({ top: 0 });
      scrollers.current.right?.scrollTo?.({ top: 0 });
    },
    [rightRelOf, leafOf, patchLeaf, setState],
  );
  // A panel that navigated by itself (breadcrumb, Up, back button) drags the other one along; leaving the
  // compared roots ends the compare.
  useEffect(() => {
    if (!st || !lp || !rp) return;
    const wantL = joinRoot(st.left.path, st.rel);
    const wantR = joinRoot(st.right.path, rightRelOf(st.rel));
    const okL = lp.node === st.left.node && lp.path === wantL;
    const okR = rp.node === st.right.node && rp.path === wantR;
    if (okL && okR) return;
    const fromLeft = !okL && (okR || activeId === st.lp);
    const side = fromLeft ? { leaf: lp, root: st.left } : { leaf: rp, root: st.right };
    const r = side.leaf.node === side.root.node ? relUnder(side.root.path, side.leaf.path) : null;
    if (r === null) {
      onStatus(t("cmp.leftFolder"));
      setState(() => null);
      return;
    }
    go(fromLeft ? r : sharedOf(r));
  }, [st?.rel, st?.left, st?.right, lp?.node, lp?.path, rp?.node, rp?.path]); // eslint-disable-line react-hooks/exhaustive-deps
  // A closed panel ends the compare.
  useEffect(() => {
    if (st && (!lp || !rp)) setState(() => null);
  }, [st, lp, rp, setState]);

  /** shared relative folder for a right-panel relative folder (differs only for ignore-case matches) */
  function sharedOf(rightSpelling: string): string {
    for (const f of folders.values()) for (const x of f.rows) if (x.rp === rightSpelling) return x.p;
    return rightSpelling;
  }
  const up = () => {
    if (!rel) return;
    go(rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");
  };
  const open = (n: CNode) => {
    const s = stRef.current;
    if (!s) return;
    const r = n.row;
    if (n.skel) return;
    if (n.isDir) return go(r.p);
    if (!r.l || !r.r) return onStatus(t("cmp.existsOnlyOn", { path: r.p, side: sideLabel(r.l ? "left" : "right") }));
    if (r.l.t !== "file" || r.r.t !== "file") return onStatus(t("cmp.onlyRegularFiles"));
    if (r.status === "identical") return onStatus(t("cmp.identicalBothSides", { path: r.p }));
    onFileDiff({ node: s.left.node, path: joinRel(s.left.path, r.p) }, { node: s.right.node, path: joinRel(s.right.path, r.rp ?? r.p) });
  };

  const click: CompareCtl["click"] = (e, n) => {
    if (n.skel) return;
    setCursor(n.row.p);
    const range = e.shiftKey ? rangeBetween(rows.map((x) => x.row.p), anchor.current ?? cursor, n.row.p) : null;
    if (range) {
      const next = new Set<string>();
      const byPath = new Map(rows.map((x) => [x.row.p, x]));
      for (const p of range) withLoaded(byPath.get(p) as CNode).forEach((q) => next.add(q));
      anchor.current ??= cursor;
      return setSelectedState(next);
    }
    anchor.current = n.row.p;
    const all = withLoaded(n);
    if (e.ctrlKey || e.metaKey) {
      setSelectedState((s) => {
        const next = new Set(s);
        const on = !s.has(n.row.p);
        for (const p of all) on ? next.add(p) : next.delete(p);
        return next;
      });
    } else setSelectedState(new Set(all));
  };

  const syncScroll = (from: Side, top: number) => {
    const o = scrollers.current[from === "left" ? "right" : "left"];
    if (o && o.scrollTop !== top) o.scrollTop = top;
  };

  /* ---------- options ---------- */
  const setOpts = (o: UiOpts) => setState((x) => (x ? { ...x, opts: o } : x));
  const setPreset = (p: string) => {
    setState((x) => (x ? { ...x, preset: p, opts: p && presets[p] ? sanitizeOpts(presets[p]) : x.opts } : x));
  };
  const toggleStatus = (s: DiffStatus) => setState((x) => (x ? { ...x, hide: x.hide.includes(s) ? x.hide.filter((h) => h !== s) : [...x.hide, s] } : x));
  const savePreset = (name: string) => {
    if (!st) return;
    const next = { ...presets, [name]: st.opts };
    setPresets(next);
    savePresets(next);
    setState((x) => (x ? { ...x, preset: name } : x));
  };
  const deletePreset = () => {
    if (!st?.preset) return;
    const next = { ...presets };
    delete next[st.preset];
    setPresets(next);
    savePresets(next);
    setState((x) => (x ? { ...x, preset: "" } : x));
  };

  /* ---------- sync ---------- */
  const warnings = job?.stats?.warnings ?? [];
  const filtersActive = !!(st && (st.opts.include.trim() || st.opts.exclude.trim() || st.opts.ignoreHidden)) || warnings.length > 0;
  /** The plan needs every row under the selection, including folders never opened: the hub streams them. */
  const preview = async (action: SyncAction, paths?: string[]) => {
    const chosen = paths ?? [...selected];
    if (!jobId || !chosen.length) return;
    const exact = paths === undefined && exactSel.current === selected;
    const sel = chosen;
    const tops = sel.filter((p) => !sel.some((q) => q !== p && p.startsWith(q + "/")));
    let all: DiffRow[];
    try {
      all = await api.diffSubtree(jobId, tops);
    } catch (e) {
      return onStatus((e as Error).message, "error");
    }
    const final = all.filter((r) => r.status !== "pending") as (DiffRow & { status: DiffStatus })[];
    if (final.length < all.length) onStatus(t("cmp.pendingLeftOut", { count: all.length - final.length }));
    const picked = pickedForPlan(final, chosen, exact);
    const plan = planSync(final, picked, action, { wholeDirs: !filtersActive });
    setExec({ action, plan, state: "plan", done: 0, errors: [], canceled: false });
  };
  const selectDiffering = async () => {
    if (!jobId) return;
    const want = DIFF_STATUSES.filter((x) => x !== "identical" && !hide.has(x));
    try {
      const exact = new Set(await api.diffPaths(jobId, want));
      exactSel.current = exact;
      setSelectedState(exact);
    } catch (e) {
      onStatus((e as Error).message, "error");
    }
  };
  /** The plan becomes one hub job: it keeps running when the compare or the browser is closed. */
  const runExec = () => void runOnce.current(runExecNow);
  const runExecNow = async () => {
    if (!exec || !st || exec.state !== "plan") return;
    setExec({ ...exec, starting: true });
    const loc = (side: Side) => (side === "left" ? st.left : st.right);
    const steps: SyncStepSpec[] = [];
    for (const s of exec.plan.steps) {
      if (s.op === "skip") continue;
      if (s.op === "mkdir") steps.push({ kind: "mkdir", node: loc(s.side).node, path: joinRel(loc(s.side).path, s.rel) });
      else if (s.op === "trash") steps.push({ kind: "trash", node: loc(s.side).node, path: joinRel(loc(s.side).path, s.rel) });
      else {
        const from = loc(s.from);
        const to = loc(s.from === "left" ? "right" : "left");
        steps.push({ kind: "copy", src: { node: from.node, path: joinRel(from.path, s.srcRel) }, dst: { node: to.node, dir: s.destDirRel ? joinRel(to.path, s.destDirRel) : to.path }, bytes: s.bytes });
      }
    }
    try {
      const j = await api.startOp({ op: "sync", steps, title: `${actionLabel(exec.action)}: ${st.left.node}:${st.left.path} / ${st.right.node}:${st.right.path}` });
      setExec({ ...exec, starting: false, state: "running", jobId: j.id, job: j });
    } catch (e) {
      setExec({ ...exec, starting: false, state: "done", errors: [(e as Error).message], done: 0 });
    }
  };
  const execJobId = exec?.state === "running" ? exec.jobId : undefined;
  useEffect(() => {
    if (!execJobId) return;
    let stop = false;
    let fails = 0;
    const tick = async () => {
      try {
        const j = await api.opJob(execJobId);
        if (stop) return;
        fails = 0;
        if (opLive(j)) setExec((x) => (x && x.jobId === execJobId ? { ...x, job: j } : x));
        else {
          const errors = (j.items ?? []).filter((i) => i.error).slice(0, 50).map((i) => `${i.label}: ${i.error}`);
          setExec((x) => (x && x.jobId === execJobId ? { ...x, job: j, state: "done", done: j.counts.done, errors, canceled: j.state === "canceled" } : x));
          return;
        }
      } catch (e) {
        if (classify(e) === "unreachable") fails++; // keep polling, slower while the hub restarts
      }
      if (!stop) setTimeout(() => void tick(), fails ? backoff(fails) : 600);
    };
    void tick();
    return () => {
      stop = true;
    };
  }, [execJobId]);
  const closeExec = () => {
    const ran = exec?.state === "done";
    setExec(null);
    if (ran) void start();
  };

  const summary: CompareSummary | null = useMemo(
    () => (job?.stats ? { files: job.files ?? EMPTY, dirs: job.dirs ?? EMPTY, stats: job.stats, done: job.state === "done", rate } : null),
    [job, rate],
  );
  // Memoise ctl so CompareSession only notifies App when compare state actually changes
  // (preventing a render loop when App stores ctl in state).
  const ctl = useMemo<CompareCtl | null>(() => {
    if (!st) return null;
    const next: CompareCtl = {
      st,
      sideOf: (id) => (id === st.lp ? "left" : id === st.rp ? "right" : null),
      summary,
      job,
      running,
      err,
      rows,
      depthOf: (p) => depths.get(p) ?? 0,
      expanded,
      toggleOpen,
      hide,
      selected,
      cursor,
      setCursor,
      setSelected,
      click,
      open,
      go,
      up,
      exit,
      start: (o?: UiOpts) => void start(o),
      cancel: () => jobId && void api.cancelDiff(jobId).catch(() => undefined),
      selectDiffering: () => void selectDiffering(),
      descend: (n: CNode) => withLoaded(n),
      setOpts,
      setPreset,
      toggleStatus,
      preview: (a: SyncAction, paths?: string[]) => void preview(a, paths),
      exec,
      runExec,
      stopExec: () => exec?.jobId && void api.opAction(exec.jobId, "cancel"),
      closeExec,
      presets,
      savePreset,
      deletePreset,
      scrollers,
      syncScroll,
      onStatus,
      filtersActive,
      onKey: (side, e) => compareKey(next, side, e),
    };
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st, activeId, job, jobId, err, folders, rate, selected, cursor, expanded, exec, presets, rows, depths, hide, summary, filtersActive, setState, leafOf, patchLeaf, onFileDiff, onStatus]);
  return ctl;
}

/** Lazy-loaded host that runs `useCompare` only while a folder compare is active. */
export function CompareSession({ onCtl, state, setState, leafOf, patchLeaf, activeId, onFileDiff, onStatus }: CompareHookArgs & { onCtl: (ctl: CompareCtl | null) => void }) {
  const cbRef = useRef({ setState, leafOf, patchLeaf, onFileDiff, onStatus });
  cbRef.current = { setState, leafOf, patchLeaf, onFileDiff, onStatus };
  const stableSetState = useCallback<CompareHookArgs["setState"]>((u) => cbRef.current.setState(u), []);
  const stableLeafOf = useCallback<CompareHookArgs["leafOf"]>((id) => cbRef.current.leafOf(id), []);
  const stablePatchLeaf = useCallback<CompareHookArgs["patchLeaf"]>((id, loc) => cbRef.current.patchLeaf(id, loc), []);
  const stableOnFileDiff = useCallback<CompareHookArgs["onFileDiff"]>((l, r) => cbRef.current.onFileDiff(l, r), []);
  const stableOnStatus = useCallback<CompareHookArgs["onStatus"]>((m) => cbRef.current.onStatus(m), []);
  const ctl = useCompare({
    state,
    setState: stableSetState,
    leafOf: stableLeafOf,
    patchLeaf: stablePatchLeaf,
    activeId,
    onFileDiff: stableOnFileDiff,
    onStatus: stableOnStatus,
  });
  useLayoutEffect(() => {
    onCtl(ctl);
  }, [ctl, onCtl]);
  useEffect(() => () => onCtl(null), [onCtl]);
  return null;
}

/* ------------------------------------------------------------------ view: one panel's side */

const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);

function Cell({ n, side, ctl }: { n: CNode; side: Side; ctl: CompareCtl }) {
  const { t } = useI18n();
  const r = n.row;
  if (n.skel)
    return (
      <>
        <span className="cmp-name" style={{ paddingLeft: ctl.depthOf(r.p) * 16 }}><span className="cmp-twisty" aria-hidden="true" /><span className="sk sk-ico" /><span className="sk sk-nm" style={{ width: `${[7, 11, 9, 13, 8][r.p.length % 5]}rem` }} /></span>
        <span className="num"><span className="sk sk-num" style={{ "--w": "3rem" } as React.CSSProperties} /></span>
        <span><span className="sk sk-num" style={{ "--w": "7rem" } as React.CSSProperties} /></span>
      </>
    );
  const d = side === "left" ? r.l : r.r;
  const spelling = side === "right" && r.rp ? nameOf(r.rp) : n.name;
  if (!d) return <>
    <span className="cmp-ph" role="gridcell" aria-label={t("cmp.notOnSide", { side: sideLabel(side) })} />
    <span role="gridcell" />
    <span role="gridcell" />
  </>;
  return (
    <>
      <div role="gridcell"><Tip label={r.p} fill><span className="cmp-name" style={{ paddingLeft: ctl.depthOf(r.p) * 16 }}>
        {n.isDir ? (
          <button
            className="cmp-twisty"
            aria-label={ctl.expanded.has(r.p) ? t("cmp.collapseItem", { name: spelling }) : t("cmp.expandItem", { name: spelling })}
            aria-expanded={ctl.expanded.has(r.p)}
            onClick={(e) => (e.stopPropagation(), ctl.toggleOpen(r.p))}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {ctl.expanded.has(r.p) ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
          </button>
        ) : (
          <span className="cmp-twisty" aria-hidden="true" />
        )}
        <FileIcon className="ico" dir={n.isDir} type={d.t === "symlink" ? "symlink" : "file"} /> {spelling}
      </span></Tip></div>
      <span role="gridcell" className="num">{n.isDir ? "" : fmtSize(d.s)}</span>
      <span role="gridcell" className={"cmp-mt" + (r.newer === side ? " fd-newer" : "")}>
        {fmtDate(d.m)}
        {r.newer === side ? <span className="fd-newer-tag" title={t("cmp.newerSide")}><ArrowUp /><span className="visually-hidden">{t("cmp.newerSr")}</span></span> : null}
      </span>
    </>
  );
}

/** Body of a compared panel: the aligned rows of the current folder, this panel's side only. */
export function CompareBody({ ctl, side }: { ctl: CompareCtl; side: Side }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [h, setH] = useState(600);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    ctl.scrollers.current[side] = el;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => setH(el.clientHeight)) : null;
    ro?.observe(el);
    setH(el.clientHeight);
    return () => {
      ro?.disconnect();
      if (ctl.scrollers.current[side] === el) ctl.scrollers.current[side] = null;
    };
  }, [side]); // eslint-disable-line react-hooks/exhaustive-deps
  // The parent row (setting: "..", "Up" or hidden) sits above the aligned rows on both sides, so row 0 still lines up. Only inside a sub-folder of the compare.
  const phone = usePhone();
  const { upRow } = useSettings();
  const presentation = usePresentation();
  const rowHeight = Math.max(ROW_H, Math.ceil(presentation.fontSize * presentation.lineHeight + 5));
  const headHeight = Math.max(HEAD_H, Math.ceil(presentation.fontSize * presentation.lineHeight + 8));
  const showUp = upRow !== "hidden" && !!ctl.st.rel;
  const upH = showUp ? rowHeight : 0;
  const first = phone ? 0 : Math.max(0, Math.floor(Math.max(0, top - headHeight - upH) / rowHeight) - 6);
  const last = phone ? ctl.rows.length : Math.min(ctl.rows.length, Math.ceil((top + h - upH) / rowHeight) + 6);
  const sel = ctl.selected;
  const rowMenu = (e: React.MouseEvent, n: CNode) => {
    e.preventDefault();
    if (!sel.has(n.row.p)) ctl.click({ shiftKey: false, ctrlKey: false, metaKey: false }, n);
    const items: MenuItem[] = [
      { label: n.isDir ? t("cmp.openBothPanels") : t("cmp.diffTwoFiles"), onSelect: () => ctl.open(n) },
      "sep",
      { label: t("cmp.copySelLR"), onSelect: () => ctl.preview("copy-lr") },
      { label: t("cmp.copySelRL"), onSelect: () => ctl.preview("copy-rl") },
      { label: t("cmp.delSelLeft"), danger: true, onSelect: () => ctl.preview("delete-left") },
      { label: t("cmp.delSelRight"), danger: true, onSelect: () => ctl.preview("delete-right") },
    ];
    setMenu({ x: e.clientX, y: e.clientY, items });
  };
  return (
    <div className={"cmp cmp-" + side + (phone ? " cmp-phone" : "")} role="group" aria-label={t("cmp.groupAria", { side: sideLabel(side) })}>
      <div
        className="cmp-scroll"
        ref={ref}
        role="grid"
        aria-multiselectable="true"
        tabIndex={0}
        aria-activedescendant={ctl.cursor ? `${side}-compare-${encodeURIComponent(ctl.cursor)}` : undefined}
        aria-label={t("cmp.gridAria", { side: sideLabel(side) })}
        onScroll={(e) => {
          setTop(e.currentTarget.scrollTop);
          ctl.syncScroll(side, e.currentTarget.scrollTop);
        }}
        onClick={(e) => e.target === e.currentTarget && ctl.setSelected(new Set())}
      >
       <div className="cmp-inner">
        <div className="cmp-head" role="row" style={{ height: headHeight }}>
          <span role="columnheader">{t("cmp.colName", { side: sideCapLabel(side) })}</span>
          <span role="columnheader" className="num">{t("col.size")}</span>
          <span role="columnheader">{t("col.mtime")}</span>
          <span role="columnheader"><span className="visually-hidden">{t("cmp.colStatusSr")}</span></span>
        </div>
        {showUp && (
          <div className="cmp-row up" role="row" style={{ position: "relative", height: rowHeight }} onClick={ctl.up}>
            <span role="gridcell" className="cmp-name"><span className="fl"><Ic.CornerLeftUp className="ico" /><button type="button" className="up-btn" aria-label={t("fp.upOneFolder")}>{upRow === "up" ? t("common.up") : ".."}</button></span></span>
            <span role="gridcell" /><span role="gridcell" /><span role="gridcell" />
          </div>
        )}
        {ctl.running && !ctl.rows.length && Array.from({ length: 10 }, (_, i) => (
          <div key={i} className="cmp-row skel" role="presentation" aria-hidden="true" style={{ position: "relative", height: rowHeight }}>
            <span><span className="sk sk-ico" /><span className="sk sk-nm" style={{ width: `${[7, 11, 9, 13, 8][i % 5]}rem` }} /></span>
            <span><span className="sk sk-num" style={{ "--w": "3rem" } as React.CSSProperties} /></span>
            <span><span className="sk sk-num" style={{ "--w": "7rem" } as React.CSSProperties} /></span>
            <span />
          </div>
        ))}
        <div style={phone ? undefined : { height: ctl.rows.length * rowHeight, position: "relative" }}>
          {ctl.rows.slice(first, last).map((n, k) => {
            const r = n.row;
            return (
              <div
                key={r.p}
                id={`${side}-compare-${encodeURIComponent(r.p)}`}
                role="row"
                aria-selected={sel.has(r.p)}
                data-rel={r.p}
                data-status={r.status}
                aria-busy={r.status === "pending" || undefined}
                className={"cmp-row st-" + r.status + (n.skel ? " skel" : "") + (sel.has(r.p) ? " sel" : "") + (ctl.cursor === r.p ? " cur" : "") + (!n.skel && !(side === "left" ? r.l : r.r) ? " ph" : "")}
                style={phone ? undefined : { top: (first + k) * rowHeight, height: rowHeight }}
                onClick={(e) => ctl.click(e, n)}
                onDoubleClick={() => ctl.open(n)}
                onContextMenu={(e) => rowMenu(e, n)}
              >
                <Cell n={n} side={side} ctl={ctl} />
                {r.status === "pending" ? (
                  <span role="gridcell" className="cmp-status" title={n.skel ? t("cmp.listingFolder") : n.isDir ? t("cmp.comparingInside") : t("cmp.comparing")}>
                    <LoaderCircle className="cmp-spin" aria-hidden="true" />
                    <span className="visually-hidden">{n.skel ? t("common.loading") : t("cmp.comparing")}</span>
                  </span>
                ) : (
                  <span role="gridcell" className="cmp-status" title={r.why ?? statusLabel(r.status)}>
                    {(() => { const I = STATUS[r.status].Icon; return <I aria-hidden="true" />; })()}
                    <span className="visually-hidden">{statusLabel(r.status)}{r.why ? `: ${r.why}` : ""}</span>
                  </span>
                )}
              </div>
            );
          })}
        </div>
        {!ctl.rows.length && !ctl.running && ctl.summary && (
          <div className="cmp-empty muted">
            {ctl.summary.stats.incomplete ? t("cmp.emptyIncomplete") : t("cmp.emptyFiltered")}
          </div>
        )}
       </div>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </div>
  );
}

/** Keyboard handling for compared panels; returns true when the key was used. */
export function compareKey(ctl: CompareCtl, side: Side, e: React.KeyboardEvent): boolean {
  const mod = e.ctrlKey || e.metaKey;
  const rows = ctl.rows;
  const presentation = getPresentation();
  const rowHeight = Math.max(ROW_H, Math.ceil(presentation.fontSize * presentation.lineHeight + 5));
  const headHeight = Math.max(HEAD_H, Math.ceil(presentation.fontSize * presentation.lineHeight + 8));
  const i = ctl.cursor ? rows.findIndex((x) => x.row.p === ctl.cursor) : -1;
  const move = (to: number) => {
    const n = rows[Math.max(0, Math.min(rows.length - 1, to))];
    if (!n) return;
    ctl.setCursor(n.row.p);
    // a plain move starts a new range at this row; Shift keeps the old anchor, so the range keeps growing
    ctl.click({ shiftKey: e.shiftKey, ctrlKey: false, metaKey: false }, n);
    document.querySelectorAll<HTMLElement>(`.cmp-scroll`).forEach((sc) => {
      const off = sc.querySelector(".cmp-row.up") ? rowHeight : 0;
      const y = headHeight + off + rows.indexOf(n) * rowHeight;
      if (y - headHeight < sc.scrollTop) sc.scrollTop = y - headHeight;
      else if (y + rowHeight > sc.scrollTop + sc.clientHeight) sc.scrollTop = y + rowHeight - sc.clientHeight;
    });
  };
  const k = e.key;
  if (k === "ArrowDown") return move(i + 1), true;
  if (k === "ArrowUp") return move(i < 0 ? 0 : i - 1), true;
  if (k === "Home") return move(0), true;
  if (k === "End") return move(rows.length - 1), true;
  if (k === "PageDown") return move(i + 10), true;
  if (k === "PageUp") return move(i - 10), true;
  if (k === "Enter" && !mod) {
    const n = rows[i];
    return !!n && (ctl.open(n), true);
  }
  if (k === " ") {
    const n = rows[i];
    return !!n && (ctl.click({ shiftKey: false, ctrlKey: true, metaKey: false }, n), true);
  }
  if (k === "ArrowRight" && !mod) {
    const n = rows[i];
    return !!n && n.isDir && (!ctl.expanded.has(n.row.p) && ctl.toggleOpen(n.row.p), true);
  }
  if (k === "ArrowLeft" && !mod) {
    const n = rows[i];
    return !!n && n.isDir && (ctl.expanded.has(n.row.p) && ctl.toggleOpen(n.row.p), true);
  }
  if (k === "Backspace" || (e.altKey && k === "ArrowUp")) return ctl.up(), true;
  if (mod && k.toLowerCase() === "a") return ctl.setSelected(new Set(rows.flatMap((n) => ctl.descend(n)))), true;
  if (k === "Escape") return ctl.selected.size > 0 ? (ctl.setSelected(new Set()), true) : (ctl.exit(), true);
  if (k === "F5") return ctl.selected.size > 0 && (ctl.preview(side === "left" ? "copy-lr" : "copy-rl"), true);
  if (k === "F6") return ctl.selected.size > 0 && (ctl.preview(side === "left" ? "copy-lr" : "copy-rl"), true);
  if (k === "Delete") return ctl.selected.size > 0 && (ctl.preview(side === "left" ? "delete-left" : "delete-right"), true);
  return false;
}

/* ------------------------------------------------------------------ view: toolbar in the panel header */

/** The toolbar wraps, so its height depends on its content; the bars of both panels take the tallest one (--cmp-bar-h) and the rows below stay level. */
const barHeights = new Map<HTMLElement, number>();
const publishBarHeight = (el: HTMLElement, h: number | null) => {
  if (h === null) barHeights.delete(el);
  else barHeights.set(el, h);
  const root = document.documentElement.style;
  if (barHeights.size) root.setProperty("--cmp-bar-h", `${Math.max(36, ...barHeights.values())}px`);
  else root.removeProperty("--cmp-bar-h");
};

export function CompareBar({ ctl, side, otherLabel }: { ctl: CompareCtl; side: Side; otherLabel: string }) {
  const { t, formatNumber } = useI18n();
  const { st, summary } = ctl;
  const o = st.opts;
  const c = summary?.files;
  const mode = MODES.find((m) => m.id === o.mode);
  const n = (s: DiffStatus) => (!c ? 0 : s === "identical" ? c.identical : s === "different" ? c.different : s === "left-only" ? c.leftOnly : s === "right-only" ? c.rightOnly : c.error);
  const sel = ctl.selected.size;
  const barRef = useRef<HTMLDivElement>(null);
  const phone = usePhone();
  // Compact: the phone layout, or any panel too narrow for the whole toolbar on one row. Measured: the full toolbar is tried first and
  // the compact one is kept while the panel stays no wider than it was when the full one stopped fitting.
  const [narrow, setNarrow] = useState(false);
  const collapsedAt = useRef(0);
  const compact = phone || narrow;
  const [menu, setMenu] = useState<{ kind: "filter" | "more"; x: number; y: number; opener: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    publishBarHeight(el, el.offsetHeight);
    if (!phone && !narrow && el.scrollHeight > 52) { collapsedAt.current = el.clientWidth; setNarrow(true); }
  });
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    publishBarHeight(el, el.offsetHeight);
    if (typeof ResizeObserver === "undefined") return () => publishBarHeight(el, null);
    const ro = new ResizeObserver(() => {
      publishBarHeight(el, el.offsetHeight);
      if (narrow && el.clientWidth > collapsedAt.current + 8) setNarrow(false);
    });
    ro.observe(el);
    return () => (ro.disconnect(), publishBarHeight(el, null));
  }, [narrow]);
  const openMenu = (kind: "filter" | "more") => (e: React.MouseEvent<HTMLElement>) => {
    if (menu?.kind === kind) return setMenu(null);
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({ kind, x: r.left, y: r.bottom + 2, opener: e.currentTarget });
  };
  const hiddenCount = DIFF_STATUSES.filter((x) => ctl.hide.has(x)).length;
  const filterItems: MenuItem[] = DIFF_STATUSES.filter((x) => x !== "error" || n(x)).map((x) => ({ label: `${statusLabel(x)}${summary ? ` (${formatNumber(n(x))})` : ""}`, checked: !ctl.hide.has(x), onSelect: () => ctl.toggleStatus(x) }));
  const moreItems: MenuItem[] = [
    { label: t("cmp.copyToRight"), icon: ArrowRight, disabled: !sel, tip: t("cmp.copyToRightTip"), onSelect: () => ctl.preview("copy-lr") },
    { label: t("cmp.copyToLeft"), icon: ArrowLeft, disabled: !sel, tip: t("cmp.copyToLeftTip"), onSelect: () => ctl.preview("copy-rl") },
    { label: t("cmp.deleteLeft"), disabled: !sel, tip: t("cmp.deleteLeftTip"), onSelect: () => ctl.preview("delete-left") },
    { label: t("cmp.deleteRight"), disabled: !sel, tip: t("cmp.deleteRightTip"), onSelect: () => ctl.preview("delete-right") },
    "sep",
    { label: t("cmp.selectDiffering"), icon: Ic.ListChecks, disabled: !summary, tip: t("cmp.selectDifferingTip"), onSelect: ctl.selectDiffering },
    { label: t("cmp.clearSelection"), disabled: !sel, onSelect: () => ctl.setSelected(new Set()) },
  ];
  const choose = (id: string) => {
    if (o.mode === id) return;
    const next = { ...o, mode: id as DiffMode };
    ctl.setOpts(next);
    ctl.start(next);
  };
  const withLabel = `${side === "left" ? t("cmp.withLabel", { other: otherLabel }) : t("cmp.againstLabel", { other: otherLabel })}${st.rel ? ` / ${st.rel}` : ""}`;
  return (
    // Same height on both sides (the taller one wins, see publishBarHeight): row 0 of both lists lines up.
    <div className="cmp-barwrap">
    <div className={"cmp-bar" + (compact ? " compact" : "")} ref={barRef} role="toolbar" aria-label={t("cmp.toolbarAria", { side: sideLabel(side) })}>
      <Tip label={`${st.left.node}:${st.left.path}  vs  ${st.right.node}:${st.right.path}`}><span className="cmp-badge">{t("cmp.badge")}</span></Tip>
      <Tip label={withLabel}><span className="muted cmp-with">{compact ? "" : withLabel}</span></Tip>
      {compact ? (
        <Tip label={t("cmp.filterRowsTip")}>
          <button type="button" className={"cmp-filter" + (menu?.kind === "filter" ? " open" : "")} aria-haspopup="menu" aria-expanded={menu?.kind === "filter"} onClick={openMenu("filter")}>
            <Ic.Filter aria-hidden="true" /> {hiddenCount ? t("cmp.filterHidden", { count: hiddenCount }) : t("cmp.filter")}
          </button>
        </Tip>
      ) : (
        <span className="fd-toggles" role="group" aria-label={t("cmp.showAria")}>
          {DIFF_STATUSES.map((s) => {
            if (s === "error" && !n(s)) return null;
            return (
              <button key={s} className={"fd-tog st-" + s} aria-pressed={!ctl.hide.has(s)} onClick={() => ctl.toggleStatus(s)}>
                {(() => { const I = STATUS[s].Icon; return <I aria-hidden="true" />; })()} {statusLabel(s)} <span className="fd-n">{summary ? formatNumber(n(s)) : ""}</span>
              </button>
            );
          })}
        </span>
      )}
      {side === "left" && (
        <>
          {compact ? (
            <Dropdown className="cmp-by" label={t("cmp.compareBy")} value={o.mode} onChange={choose} options={MODES.map((m) => ({ value: m.id, label: t("cmp.byShort", { mode: modeShort(m.id) }) }))} />
          ) : (
            <Tip label={t("cmp.modeTip", { label: mode ? modeLabel(mode.id) : o.mode, help: mode ? modeHelp(mode.id) : "" })}>
              <span className="cmp-mode-label"><Ic.Scale aria-hidden="true" /> {t("cmp.byShort", { mode: mode ? modeShort(mode.id) : o.mode })}</span>
            </Tip>
          )}
          {compact && (
            <Tip label={t("cmp.moreTip")}>
              <button type="button" className={"cmp-more" + (menu?.kind === "more" ? " open" : "")} aria-haspopup="menu" aria-expanded={menu?.kind === "more"} onClick={openMenu("more")}>
                <Ic.Ellipsis aria-hidden="true" /> {t("cmp.more")}
              </button>
            </Tip>
          )}
          <button className="primary" onClick={() => (ctl.running ? ctl.cancel() : ctl.start())}>{ctl.running ? <Ic.X /> : <Ic.RefreshCw />} {ctl.running ? t("common.cancel") : t("cmp.compareAgain")}</button>
          {!compact && (
            <>
              <span className="fd-sep" />
              <span className="fd-sync" role="group" aria-label={t("cmp.syncSelectedAria")}>
                <Tip label={t("cmp.copyToRightTip")}><button disabled={!sel} onClick={() => ctl.preview("copy-lr")}>{t("cmp.copyBtn")} <ArrowRight /></button></Tip>
                <Tip label={t("cmp.copyToLeftTip")}><button disabled={!sel} onClick={() => ctl.preview("copy-rl")}><ArrowLeft /> {t("cmp.copyBtn")}</button></Tip>
                <Tip label={t("cmp.deleteLeftTip")}><button disabled={!sel} onClick={() => ctl.preview("delete-left")}><Ic.Trash2 /> {t("cmp.deleteLeft")}</button></Tip>
                <Tip label={t("cmp.deleteRightTip")}><button disabled={!sel} onClick={() => ctl.preview("delete-right")}><Ic.Trash2 /> {t("cmp.deleteRight")}</button></Tip>
              </span>
              <Tip label={t("cmp.selectDifferingTip")}><button disabled={!summary} onClick={ctl.selectDiffering}><Ic.ListChecks /> {t("cmp.selectDiffering")}</button></Tip>
              <button disabled={!sel} onClick={() => ctl.setSelected(new Set())}><Ic.Eraser /> {t("cmp.clearBtn")}</button>
            </>
          )}
        </>
      )}
      {(!compact || sel > 0) && <span className="muted fd-count">{t("cmp.selectedCount", { count: sel })}</span>}
      <Tip label={t("cmp.exitTip")}><button className="cmp-exit" aria-label={t("cmp.exitAria")} onClick={ctl.exit}><Ic.LogOut /> {compact ? t("cmp.exit") : t("cmp.exitCompare")}</button></Tip>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.kind === "filter" ? filterItems : moreItems} opener={menu.opener} onClose={() => setMenu(null)} />}
    </div>
    </div>
  );
}

/* ------------------------------------------------------------------ sidebar: what the compare found */

/** Warnings from the compare (depth limit, unreadable folders) as a short label plus the full text for the tooltip. */
function warnRow(w: string): { short: string; full: string } {
  const left = /^(\d+) paths? (?:was|were) left out/.exec(w);
  if (left) return { short: left[1] === "1" ? t("cmp.warnSkippedOne", { count: left[1] }) : t("cmp.warnSkippedMany", { count: left[1]! }), full: t("cmp.warnSkippedFull", { warning: w }) };
  const deep = /deeper than (\d+) levels/.exec(w);
  return { short: deep ? t("cmp.warnDepthShort", { depth: deep[1]! }) : w, full: w + (w.endsWith(".") ? "" : ".") + (deep ? t("cmp.warnDepthRaise") : "") };
}

/** "Compare by": always visible in the sidebar, one click re-runs the compare in the new mode. */
function ModeControl({ ctl }: { ctl: CompareCtl }) {
  const { t } = useI18n();
  const o = ctl.st.opts;
  const choose = (id: DiffMode) => {
    if (o.mode === id) return;
    const next = { ...o, mode: id };
    ctl.setOpts(next);
    ctl.start(next);
  };
  // Radio group keyboard model: one Tab stop on the checked radio, arrows move and check.
  const onKeys = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const at = MODES.findIndex((m) => m.id === o.mode);
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    const to = e.key === "Home" ? 0 : e.key === "End" ? MODES.length - 1 : step ? (at + step + MODES.length) % MODES.length : -1;
    if (to < 0) return;
    e.preventDefault();
    e.stopPropagation();
    choose(MODES[to]!.id);
    requestAnimationFrame(() => e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[to]?.focus());
  };
  return (
    <>
    <p className="side-cmp-cap muted" id="cmp-by">{t("cmp.compareBy")}</p>
    <div className="cmp-seg" role="radiogroup" aria-labelledby="cmp-by" onKeyDown={onKeys}>
      {MODES.map((m) => (
        <Tip key={m.id} label={`${modeLabel(m.id)}: ${modeHelp(m.id)}`}>
          <button
            type="button"
            role="radio"
            aria-checked={o.mode === m.id}
            tabIndex={o.mode === m.id ? 0 : -1}
            onClick={() => choose(m.id)}
          >
            {modeShort(m.id)}
          </button>
        </Tip>
      ))}
    </div>
    </>
  );
}

/** Compare options live inline in the sidebar's Compare section (no popover over the panels). */
function CompareOptions({ ctl }: { ctl: CompareCtl }) {
  const { t } = useI18n();
  const { st } = ctl;
  const o = st.opts;
  const [presetName, setPresetName] = useState("");
  return (
        <div className="fd-opts side-opts" role="group" aria-label={t("cmp.optionsAria")}>
          <label>
            {t("cmp.timeTolerance")}
            <input type="number" min={0} step={1} value={o.toleranceSec} onChange={(e) => ctl.setOpts({ ...o, toleranceSec: Number(e.target.value) })} />
          </label>
          <label>
            {t("cmp.includeGlobs")}
            <input type="text" value={o.include} placeholder="*.ts, src/**" onChange={(e) => ctl.setOpts({ ...o, include: e.target.value })} />
          </label>
          <label>
            {t("cmp.excludeGlobs")}
            <input type="text" value={o.exclude} placeholder="node_modules/, *.log, .git/" onChange={(e) => ctl.setOpts({ ...o, exclude: e.target.value })} />
          </label>
          <label>
            {t("cmp.maxDepth")}
            <input type="number" min={1} max={256} value={o.depth} onChange={(e) => ctl.setOpts({ ...o, depth: Number(e.target.value) })} />
          </label>
          <label className="chk"><input type="checkbox" checked={o.ignoreCase} onChange={(e) => ctl.setOpts({ ...o, ignoreCase: e.target.checked })} /> {t("cmp.ignoreCase")}</label>
          <label className="chk"><input type="checkbox" checked={o.ignoreHidden} onChange={(e) => ctl.setOpts({ ...o, ignoreHidden: e.target.checked })} /> {t("cmp.ignoreHidden")}</label>
          <div className="fd-presets">
            <label>
              {t("cmp.preset")}
              <Dropdown label={t("cmp.preset")} value={st.preset} onChange={ctl.setPreset} options={[{ value: "", label: t("cmp.presetNone") }, ...Object.keys(ctl.presets).sort().map((p) => ({ value: p, label: p }))]} />
            </label>
            <label>
              {t("cmp.savePresetAs")}
              <input type="text" value={presetName} placeholder={t("cmp.presetNamePlaceholder")} onChange={(e) => setPresetName(e.target.value)} />
            </label>
            <button disabled={!presetName.trim()} onClick={() => (ctl.savePreset(presetName.trim()), setPresetName(""))}><Ic.Save /> {t("cmp.savePreset")}</button>
            <button disabled={!st.preset} onClick={ctl.deletePreset}><Ic.Trash2 /> {t("cmp.deletePreset")}</button>
            <button className="primary" onClick={() => ctl.start()}><Ic.GitCompareArrows /> {t("cmp.applyAndCompare")}</button>
          </div>
        </div>
  );
}

/** Compare status in the sidebar, so the panel headers keep only controls: progress, errors, totals, per-side warnings. */
export function CompareInfo() {
  const { t, formatNumber } = useI18n();
  const ctl = useCompareCtl();
  const [optsOpen, setOptsOpen] = useState(false);
  if (!ctl) return null;
  const { st, summary, job, running, err } = ctl;
  const jobsAhead = job?.queue?.position ?? 0;
  const sum = (c: DiffCounts) => c.identical + c.different + c.leftOnly + c.rightOnly + c.error;
  const s = summary?.stats;
  // duration of the compare itself (the job), not of later live updates
  const secs = job?.startedAt ? ((job.finishedAt ?? Date.now()) - job.startedAt) / 1000 : 0;
  const lookups = s ? s.cacheHits + s.cacheMisses : 0;
  return (
    <section className="side-cmp" aria-label={t("cmp.statusAria")}>
      <h2>{t("cmp.badge")}</h2>
      <Tip label={`${st.left.node}:${st.left.path}  vs  ${st.right.node}:${st.right.path}`}>
        <p className="side-cmp-roots muted">{st.left.node}:{st.left.path} vs {st.right.node}:{st.right.path}</p>
      </Tip>
      <ModeControl ctl={ctl} />
      {err && <p className="side-cmp-err" role="alert">{err}</p>}
      {/* Fixed two-line block while running and after, so the sidebar does not jump as numbers change. */}
      {/* Announced only when the state changes (queued, comparing, done); the numbers below change too often to be read out. */}
      <p className="visually-hidden" role="status">{running ? (job?.state === "queued" ? t("cmp.queuedAnnounce") : t("cmp.comparing")) : s?.finishedAt ? (s.incomplete ? ((s.skipped?.count ?? 0) === 1 ? t("cmp.incompleteAnnounceOne", { count: 1 }) : t("cmp.incompleteAnnounceMany", { count: s.skipped?.count ?? "?" })) : t("cmp.doneAnnounce")) : ""}</p>
      <div className="side-cmp-run">
        {running && job?.state === "queued" && (
          <>
            <b>{jobsAhead ? (jobsAhead === 1 ? t("cmp.queuedBehindOne", { count: jobsAhead }) : t("cmp.queuedBehindMany", { count: jobsAhead })) : t("cmp.queued")}</b>
            <progress aria-label={t("cmp.progressAria")} />
            {job.queue?.ahead?.length ? (
              <ul className="side-cmp-ahead" aria-label={t("cmp.jobsAheadAria")}>
                {job.queue.ahead.map((a) => (
                  <li key={a.id}>
                    <span className="muted side-cmp-ahead-title">{a.title.replace(/^Compare /, "")}</span>
                    <button type="button" className="side-cmp-ahead-cancel" aria-label={t("jobs.cancelTitle", { title: a.title })} onClick={() => void api.cancelDiff(a.id).catch(() => undefined)}>
                      <Ic.X aria-hidden="true" /> {t("common.cancel")}
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        )}
        {s && (
          <>
            <span className="side-cmp-line">
              <b>{running ? t("cmp.comparing") : s.finishedAt ? t("cmp.done") : t("cmp.updating")}</b> {t("cmp.foldersScanned", { count: formatNumber(s.dirsScanned) })}{running && summary ? ` · ${formatNumber(Math.round(summary.rate))}/s` : t("cmp.inSecs", { secs: secs.toFixed(1) })}
              {running && s.dirsQueued > 0 ? t("cmp.dirsQueued", { count: formatNumber(s.dirsQueued) }) : ""}
            </span>
            {running ? <progress aria-label={t("cmp.progressAria")} /> : null}
            <span className="muted">
              {summary ? t("cmp.filesFolders", { files: formatNumber(sum(summary.files)), dirs: formatNumber(sum(summary.dirs)) }) : t("cmp.entriesCount", { count: formatNumber(s.entries) })}
              {s.hashed + s.hashQueued > 0 ? (running && s.hashQueued > 0 ? t("cmp.hashedProgress", { hashed: formatNumber(s.hashed), total: formatNumber(s.hashed + s.hashQueued), size: fmtSize(s.hashedBytes) }) : t("cmp.hashed", { hashed: formatNumber(s.hashed), size: fmtSize(s.hashedBytes) })) : ""}
            </span>
            {lookups > 0 && <span className="muted">{t("cmp.cacheRate", { pct: Math.round((100 * s.cacheHits) / lookups) })}</span>}
            {!running && s.live && (
              <Tip label={t("cmp.liveTip")}>
                <span className="muted side-cmp-live"><Ic.Radio aria-hidden="true" /> {t("cmp.liveLabel")}</span>
              </Tip>
            )}
          </>
        )}
      </div>
      {(s?.warnings ?? []).map((w) => {
        const x = warnRow(w);
        return (
          <Tip key={w} label={x.full}>
            <p className="side-cmp-warn" role="alert"><TriangleAlert aria-hidden="true" /> <span>{x.short}</span></p>
          </Tip>
        );
      })}
      <button type="button" className="side-opts-toggle" aria-expanded={optsOpen} onClick={() => setOptsOpen((v) => !v)}>
        {optsOpen ? <ChevronDown /> : <ChevronRight />} <Ic.SlidersHorizontal /> {t("cmp.options")}
      </button>
      {optsOpen && <CompareOptions ctl={ctl} />}
    </section>
  );
}

/* ------------------------------------------------------------------ sync dialog */

export function SyncDialog({ ctl }: { ctl: CompareCtl }) {
  const { t } = useI18n();
  const exec = ctl.exec;
  if (!exec) return null;
  return (
    <Modal title={actionLabel(exec.action)} onClose={ctl.closeExec} wide>
        {exec.state === "plan" && (
          <>
            <p className="muted">
              {t("cmp.dryRun", {
                copies: exec.plan.copies,
                size: fmtSize(exec.plan.bytes),
                mkdirs: exec.plan.mkdirs,
                trashes: exec.plan.trashes,
                skipped: exec.plan.skipped ? t("cmp.dryRunSkipped", { count: exec.plan.skipped }) : "",
              })}
            </p>
            {exec.plan.notes.map((x) => <p key={x} className="muted">{x}</p>)}
            <PlanList steps={exec.plan.steps} />
            <div className="modal-actions">
              <button onClick={ctl.closeExec}><Ic.X /> {t("common.cancel")}</button>
              <button className="primary" onClick={ctl.runExec} disabled={exec.starting || exec.plan.steps.every((s) => s.op === "skip")}><Ic.Play /> {t("cmp.run")}</button>
            </div>
          </>
        )}
        {exec.state === "running" && (
          <>
            <progress aria-label={t("cmp.syncProgressAria")} max={Math.max(1, exec.job?.counts.total ?? 1)} value={exec.job?.progress.entries ?? 0} />
            <p className="muted">
              {t("cmp.stepsProgress", { done: exec.job?.progress.entries ?? 0, total: exec.job?.counts.total ?? "?" })}
              {exec.job && exec.job.progress.bytes > 0 ? ` - ${fmtSize(exec.job.progress.bytes)}${exec.job.speed > 0 ? t("cmp.atSpeed", { speed: fmtSize(exec.job.speed) }) : ""}` : ""}
              {exec.job?.state === "paused" ? t("cmp.pausedSuffix") : ""} {exec.job?.progress.current ? `- ${exec.job.progress.current}` : ""}
            </p>
            <p className="muted">{t("cmp.runsOnServer")}</p>
            <div className="modal-actions">
              <button onClick={ctl.stopExec}><Ic.Square /> {t("cmp.stop")}</button>
              <button onClick={ctl.closeExec}><Ic.X /> {t("cmp.closeKeepRunning")}</button>
            </div>
          </>
        )}
        {exec.state === "done" && (
          <>
            <p role="status">{exec.canceled ? t("cmp.syncStopped", { done: exec.done, failed: exec.errors.length }) : t("cmp.syncFinished", { done: exec.done, failed: exec.errors.length })}</p>
            {exec.errors.length > 0 && <ul className="fd-errs">{exec.errors.map((e) => <li key={e}>{e}</li>)}</ul>}
            <div className="modal-actions"><button className="primary" onClick={ctl.closeExec}><Ic.RefreshCw /> {t("cmp.closeAndCompare")}</button></div>
          </>
        )}
    </Modal>
  );
}

function PlanList({ steps }: { steps: Step[] }) {
  const { t } = useI18n();
  const shown = steps.slice(0, 400);
  const text = (s: Step) =>
    s.op === "copy"
      ? t(s.replaces ? "cmp.planCopyReplace" : "cmp.planCopy", { path: s.srcRel, arrow: s.from === "left" ? "▶" : "◀" })
      : s.op === "mkdir"
        ? t("cmp.planMkdir", { path: s.rel, side: sideLabel(s.side) })
        : s.op === "trash"
          ? t("cmp.planTrash", { path: s.rel, side: sideLabel(s.side), why: s.why })
          : t("cmp.planSkip", { path: s.rel, reason: s.reason });
  return (
    <ul className="fd-plan" aria-label={t("cmp.plannedActionsAria")}>
      {shown.map((s, i) => <li key={i} className={s.op}>{text(s)}</li>)}
      {steps.length > shown.length && <li className="muted">{t("cmp.planMore", { count: steps.length - shown.length })}</li>}
      {!steps.length && <li className="muted">{t("cmp.planNothing")}</li>}
    </ul>
  );
}
