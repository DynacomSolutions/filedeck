import { Message } from "./Message";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useUploads, pauseUpload, resumeUpload, cancelUpload, retryFailed, dismissUpload, type UpBatch } from "./uploads";
import { api, emitOpFinished, startedOps, fmtSize, onJobStarted, opLive, type DiffJobView, type JobView, type NodeInfo, type OpJob } from "./api";
import { Check, Circle, Loader, Minus, X } from "lucide-react";
import { Tip } from "./Tooltip";
import * as Ic from "lucide-react";
import { splitByOrigin } from "./jobOrigin";
import { gaveUp, JOBS_IDLE_POLL_MS } from "./jobPoll";
import { etaText, jobLines, progressPercent, statusPill } from "./jobRow";
import { notifyJobsEnded } from "./pwa";
import { HISTORY_KEY, addToHistory, announceEnded, endTime, nextExpiry, parseHistory, stillLingering, type HistoryEntry, type Outcome } from "./jobHistory";
import { onStorageOwnerChange, scopedStorageKey } from "./accountStorage";
import { publishJobsSnapshot } from "./jobsStore";
import { formatDateTime, formatNumber, t, useI18n, type MessageKey } from "./i18n";

const live = (j: JobView) => j.state === "queued" || j.state === "running";

const pct = (j: JobView) => progressPercent(j.progress) ?? null;

const cut = (w: HTMLElement) => w.scrollWidth > w.clientWidth || w.scrollHeight > w.clientHeight + 1;
/** One line (or, with `wrap`, up to two) with an ellipsis; the full text opens as a tooltip only when it is cut off, and then the text takes focus so keyboard and touch reach it. */
function Ell({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [isCut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current?.parentElement;
    if (!el) return;
    const measure = () => setCut(cut(el));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text]);
  return (
    <Tip fill label={text} when={cut}>
      <span ref={ref} tabIndex={isCut ? 0 : undefined}>{text}</span>
    </Tip>
  );
}
/** Top right of a row: cancel while live, dismiss once finished (uploads and failed rows keep their dismiss). */
const Corner = ({ title, live, onCancel, onDismiss }: { title: string; live: boolean; onCancel: () => void; onDismiss: () => void }) =>
  live ? (
    <Tip label={t("common.cancel")}><button className="job-x" aria-label={t("jobs.cancelTitle", { title })} onClick={onCancel}><X /></button></Tip>
  ) : (
    <Tip label={t("common.dismiss")}><button className="job-x" aria-label={t("jobs.dismissTitle", { title })} onClick={onDismiss}><X /></button></Tip>
  );
/** Subject line with the corner button, then the server and status pills (row actions sit at the right of the pills). */
function Top({ title, server, pill, corner, children }: { title: string; server: string; pill: ReturnType<typeof statusPill>; corner: React.ReactNode; children?: React.ReactNode }) {
  return (
    <>
      <div className="job-head">
        <b className="job-title"><Ell text={title} /></b>
        {corner}
      </div>
      <div className="job-pills">
        <span className="job-pill">{server}</span>
        <span className={"job-pill " + pill.tone}>{pill.label}</span>
        {children && <span className="job-acts">{children}</span>}
      </div>
    </>
  );
}
const Lines = ({ lines, wrap }: { lines: string[]; wrap?: boolean }) => (
  <>
    {lines.slice(0, 2).map((l, i) => (
      <div key={i} className={"muted job-detail" + (wrap ? " wrap" : "")}><Ell text={l} /></div>
    ))}
  </>
);

function JobRow({ node, job, stale, onChange }: { node: string; job: JobView; stale: boolean; onChange: () => void }) {
  const p = pct(job);
  const act = (fn: () => Promise<unknown>) => void fn().catch(() => undefined).finally(onChange);
  const corner = job.cancelable !== false && (
    <Corner title={job.title} live={live(job)} onCancel={() => act(() => api.cancelJob(node, job.id))} onDismiss={() => act(() => api.dismissJob(node, job.id))} />
  );
  return (
    <li className={"job " + job.state}>
      <Top title={job.title} server={node} pill={statusPill(job.state, { stale, who: "agent", pct: p })} corner={corner} />
      {live(job) && (p === null ? <progress aria-label={job.title} /> : <progress aria-label={job.title} max={100} value={p} />)}
      <Lines lines={jobLines(job, Date.now())} wrap={job.state === "failed"} />
    </li>
  );
}

const opPct = (j: OpJob) => progressPercent(j.progress) ?? null;

function detailLines(job: OpJob, eta: number | null, live: boolean): string[] {
  const p = job.progress;
  if (job.state === "queued") return [t("jobs.waitingSlot")];
  if (p.current === "scanning") return [t("jobs.scanning")];
  const unit = job.op === "copy" || job.op === "move" ? t("jobs.unit.files") : job.op === "sync" ? t("jobs.unit.steps") : t("jobs.unit.items");
  const parts: string[] = [];
  if (p.totalBytes > 0 || p.bytes > 0) parts.push(p.totalBytes > 0 ? t("jobs.ofTotal", { done: fmtSize(p.bytes), total: fmtSize(p.totalBytes) }) : fmtSize(p.bytes));
  if (job.state === "running" && job.speed > 0) parts.push(`${fmtSize(job.speed)}/s`);
  if (eta !== null) parts.push(etaText(eta));
  if (p.totalEntries > 0) parts.push(t("jobs.ofTotalUnit", { done: formatNumber(p.entries), total: formatNumber(p.totalEntries), unit }));
  const c = job.counts;
  const tally = t("jobs.tally", {
    done: c.done,
    skipped: c.skipped ? t("jobs.tallySkipped", { count: c.skipped }) : "",
    failed: c.failed ? t("jobs.tallyFailed", { count: c.failed }) : "",
  });
  if (job.state === "failed" && job.error) return [parts.join(", ") || tally, job.error].filter(Boolean);
  return [parts.join(", "), live ? p.current : tally].filter(Boolean);
}

/** A hub-side bulk job: per-item progress, throughput, pause/cancel and the conflict question. */
function OpRow({ job, stale, detail, expanded, onToggle, onChange }: { job: OpJob; stale: boolean; detail?: OpJob; expanded: boolean; onToggle: () => void; onChange: () => void }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const [askErr, setAskErr] = useState("");
  // an answer can be refused while the job moves to a new server: show why
  const answer = (a: "skip" | "overwrite" | "rename") => void api.opResolve(job.id, a, all).then(() => setAskErr(""), (e) => setAskErr((e as Error).message)).finally(onChange);
  const p = opPct(job);
  const act = (fn: () => Promise<unknown>) => void fn().catch(() => undefined).finally(onChange);
  const live = opLive(job);
  const eta = job.state === "running" && job.speed > 0 && job.progress.totalBytes > job.progress.bytes ? (job.progress.totalBytes - job.progress.bytes) / job.speed : null;
  const items = (detail ?? job).items ?? [];
  const c = job.counts;
  return (
    <li className={"job op " + job.state} data-job-id={job.id}>
      <Top
        title={job.title}
        server={t("jobs.hub")}
        pill={statusPill(job.state, { stale, who: "hub", pct: p })}
        corner={<Corner title={job.title} live={live} onCancel={() => act(() => api.opAction(job.id, "cancel"))} onDismiss={() => act(() => api.dismissOp(job.id))} />}
      >
        {live && job.state !== "waiting" && (
          job.state === "paused" ? (
            <button onClick={() => act(() => api.opAction(job.id, "resume"))}><Ic.Play /> {t("jobs.resume")}</button>
          ) : (
            <button onClick={() => act(() => api.opAction(job.id, "pause"))}><Ic.Pause /> {t("jobs.pause")}</button>
          )
        )}
      </Top>
      {live && (p === null ? <progress aria-label={job.title} /> : <progress aria-label={job.title} max={100} value={p} />)}
      {live && job.conflict && (
        <div className="job-ask" role="group" aria-label={t("jobs.conflictAria")}>
          <div>
            <b>{job.conflict.name}</b> {t("jobs.alreadyExistsAt")} <span className="muted">{job.conflict.target}</span>
            {job.conflict.srcType === "file" && job.conflict.dstType === "file" && <span className="muted">{t("jobs.replacesSize", { src: fmtSize(job.conflict.srcSize), dst: fmtSize(job.conflict.dstSize) })}</span>}
          </div>
          <div className="job-ask-btns">
            <button onClick={() => answer("skip")}><Ic.SkipForward /> {t("jobs.skip")}</button>
            <button onClick={() => answer("overwrite")}>{job.conflict.dstType === "dir" && job.conflict.srcType === "dir" ? <Ic.Merge /> : <Ic.Replace />} {job.conflict.dstType === "dir" && job.conflict.srcType === "dir" ? t("jobs.merge") : t("ed.overwrite")}</button>
            <button className="primary" onClick={() => answer("rename")}><Ic.CopyPlus /> {t("jobs.keepBoth")}</button>
          </div>
          {askErr && <Message kind="error">{askErr}</Message>}
          <label className="ck"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /><span className="ck-box" aria-hidden="true"><Ic.Check /></span><span>{t("jobs.applyAllRemaining")}</span></label>
        </div>
      )}
      <Lines lines={detailLines(job, eta, live)} wrap={job.state === "failed"} />
      <button type="button" className="job-more" aria-expanded={expanded} onClick={onToggle}><Ic.List /> {expanded ? t("jobs.hideItems") : t("jobs.itemsCount", { count: c.total })}</button>
      {expanded && (
        <ul className="job-items" aria-label={t("jobs.itemsAria")}>
          {items.map((it, i) => (
            <li key={i} className={"it " + it.state}>
              <span className="it-s">{it.state === "done" ? <Check role="img" aria-label={t("jobs.itemState.done")} /> : it.state === "failed" ? <X role="img" aria-label={t("jobs.itemState.failed")} /> : it.state === "skipped" ? <Minus role="img" aria-label={t("jobs.itemState.skipped")} /> : it.state === "running" ? <Loader role="img" aria-label={t("jobs.itemState.running")} /> : <Circle role="img" aria-label={t("jobs.itemState.pending")} />}</span>
              <span className="it-l">{it.label}</span>
              {it.error ? <span className="it-error">{it.error}</span> : it.note && <span className="muted">{it.note}</span>}
              {it.bytes > 0 && <span className="muted"> {fmtSize(it.bytes)}</span>}
            </li>
          ))}
          {(detail ?? job).itemsTruncated && <li className="muted">{t("jobs.moreItemsHidden")}</li>}
        </ul>
      )}
    </li>
  );
}

/** A browser-driven upload batch (files or a folder tree): chunked and resumable, with pause. */
function UploadRow({ b, expanded, onToggle }: { b: UpBatch; expanded: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  const live = b.state === "running" || b.state === "paused";
  const sent = b.files.reduce((n, f) => n + (f.state === "done" ? f.file.size : f.sent), 0);
  const p = b.totalBytes > 0 ? Math.min(100, Math.round((sent / b.totalBytes) * 100)) : b.files.every((f) => f.state === "done") ? 100 : 0;
  const done = b.files.filter((f) => f.state === "done").length;
  const failed = b.files.filter((f) => f.state === "failed").length;
  const eta = b.state === "running" && b.speed > 0 ? (b.totalBytes - sent) / b.speed : null;
  return (
    <li className={"job op upload " + b.state} data-job-id={b.id}>
      <Top
        title={b.title}
        server={b.node}
        pill={statusPill(b.state, { pct: b.state === "running" ? p : null })}
        corner={<Corner title={b.title} live={live} onCancel={() => cancelUpload(b.id)} onDismiss={() => dismissUpload(b.id)} />}
      >
        {b.state === "running" && <button onClick={() => pauseUpload(b.id)}><Ic.Pause /> {t("jobs.pause")}</button>}
        {b.state === "paused" && <button onClick={() => resumeUpload(b.id)}><Ic.Play /> {t("jobs.resume")}</button>}
        {failed > 0 && !live && <button onClick={() => retryFailed(b.id)}><Ic.RotateCw /> {t("jobs.retryFailed")}</button>}
      </Top>
      {live && <progress aria-label={b.title} max={100} value={p} />}
      <Lines
        lines={[
          [t("jobs.ofTotal", { done: fmtSize(sent), total: fmtSize(b.totalBytes) }), b.state === "running" && b.speed > 0 ? `${fmtSize(b.speed)}/s` : "", eta !== null ? etaText(eta) : ""].filter(Boolean).join(", "),
          [t("jobs.uploadCounts", { done, total: b.files.length, dirs: b.dirs.length ? t("jobs.uploadDirs", { count: b.dirs.length }) : "" }), failed ? t("jobs.uploadFailed", { count: failed }) : "", t("jobs.toDir", { dir: b.dir })].filter(Boolean).join(", "),
        ]}
      />
      <button type="button" className="job-more" aria-expanded={expanded} onClick={onToggle}><Ic.List /> {expanded ? t("jobs.hideItems") : t("jobs.itemsCount", { count: b.files.length })}</button>
      {expanded && (
        <ul className="job-items" aria-label={t("jobs.itemsAria")}>
          {b.files.slice(0, 500).map((f, i) => (
            <li key={i} className={"it " + (f.state === "pending" ? "pending" : f.state)}>
              <span className="it-s">{f.state === "done" ? <Check role="img" aria-label={t("jobs.itemState.done")} /> : f.state === "failed" ? <X role="img" aria-label={t("jobs.itemState.failed")} /> : f.state === "running" ? <Loader role="img" aria-label={t("jobs.itemState.running")} /> : <Circle role="img" aria-label={t("jobs.itemState.pending")} />}</span>
              <span className="it-l">{f.rel}</span>
              {f.state === "running" && f.file.size > 0 && <span className="muted"> {Math.round((f.sent / f.file.size) * 100)}%</span>}
              {f.error ? <span className="it-error">{f.error}</span> : f.note && <span className="muted">{f.note}</span>}
            </li>
          ))}
          {b.files.length > 500 && <li className="muted">{t("jobs.moreItemsHidden")}</li>}
        </ul>
      )}
    </li>
  );
}

const outcomeOf = (state: string): Outcome => (state === "failed" ? "failed" : state === "canceled" ? "canceled" : "done");
const loadHistory = (): HistoryEntry[] => {
  const k = scopedStorageKey(HISTORY_KEY);
  if (!k) return [];
  try {
    return parseHistory(localStorage.getItem(k));
  } catch {
    return [];
  }
};
const sameJson = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((x) => b.has(x));
const fmtAt = (at: number) => formatDateTime(at, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** A finished job as the tray tracks it: when it ended, whether it needs reading, and its history line. */
interface Finished {
  at: number;
  attention: boolean;
  entry: HistoryEntry;
}

/** What the header button shows: running jobs, and whether an operation waits for an answer. */
export interface JobsInfo {
  running: number;
  total: number;
  asking: boolean;
}

/**
 * Jobs from every node, polled while anything is active. It renders the jobs panel (a right-hand column on a desktop, a drawer on a
 * phone) and stays mounted while that is closed, so polling, notifications and the announcer keep working.
 */
export interface JobsSnapshot {
  jobs: Record<string, JobView[]>;
  ops: OpJob[];
  compares: DiffJobView[];
  uploads: UpBatch[];
  stale: ReadonlySet<string>;
  opDetail?: OpJob;
  loading: boolean;
}

export function JobsTray({ nodes, shown, modal, rootRef, onInfo, renderStatus, statusOp, statusMode, onSnapshot, onOpenStatus, onOpenEvents }: {
  nodes: NodeInfo[];
  shown?: boolean;
  modal?: boolean;
  rootRef?: RefObject<HTMLElement | null>;
  onInfo?: (info: JobsInfo) => void;
  renderStatus?: (snapshot: JobsSnapshot) => ReactNode;
  statusOp?: string;
  /**
   * A Job status panel is open. The tray also polls compare jobs and the open job's detail.
   */
  statusMode?: boolean;
  onSnapshot?: (snapshot: JobsSnapshot) => void;
  /** the tray's link to the full status view (a panel of the app) */
  onOpenStatus?: () => void;
  onOpenEvents?: () => void;
}) {
  const { t } = useI18n();
  const [jobs, setJobs] = useState<Record<string, JobView[]>>({});
  const [ops, setOps] = useState<OpJob[]>([]);
  const [compares, setCompares] = useState<DiffJobView[]>([]);
  const compareRef = useRef<DiffJobView[]>([]);
  const fullStatus = !!renderStatus || !!statusMode;
  const fullStatusRef = useRef(fullStatus);
  fullStatusRef.current = fullStatus;
  // Nodes (and the hub) whose last poll failed: their previous list stays, marked stale, until the outage is five minutes old.
  const [stale, setStale] = useState<Set<string>>(new Set());
  const downSince = useRef(new Map<string, number>());
  const prev = useRef<{ jobs: Record<string, JobView[]>; ops: OpJob[] }>({ jobs: {}, ops: [] });
  const uploads = useUploads();
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<OpJob | undefined>();
  const openRef = useRef<string | null>(null);
  openRef.current = fullStatus ? statusOp ?? null : open;
  const seen = useRef(new Map<string, string>());
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const busy = useRef(false);
  const mounted = useRef(false);
  const again = useRef(false);
  // Finished jobs by key: when they were first seen finished. Clean ones leave the live list soon after, but stay in history.
  const finished = useRef(new Map<string, Finished>());
  const firstLoad = useRef(true);
  // Sources ("hub" or a node) that have answered a poll. Jobs already finished when a source first answers did not just end.
  const polled = useRef(new Set<string>());
  // Jobs seen finishing since the last announcement.
  const justEnded = useRef<HistoryEntry[]>([]);
  const [announce, setAnnounce] = useState({ text: "", batch: 0 });
  const cleared = useRef(new Set<string>());
  const [history, setHistory] = useState<HistoryEntry[]>(loadHistory);
  const [showHistory, setShowHistory] = useState(false);
  const [showBg, setShowBg] = useState(false);
  const [, tick] = useState(0);

  const track = useCallback((key: string, state: string, endedAt: number | undefined, createdAt: number, title: string, where: string | undefined, attention: boolean, detail: string | undefined, initial: boolean = firstLoad.current) => {
    if (state !== "done" && state !== "failed" && state !== "canceled") return;
    if (finished.current.has(key)) return;
    // Already finished when this source first answered: do not let it linger as if it had just ended.
    const at = endTime(endedAt, createdAt, initial, Date.now());
    const entry: HistoryEntry = { key, title, where, outcome: outcomeOf(state), detail, at };
    finished.current.set(key, { at, attention: attention || state === "failed", entry });
    if (!initial) justEnded.current.push(entry);
  }, []);
  const trackOp = useCallback((o: OpJob, initial?: boolean) => {
    const c = o.counts;
    const detail = o.state === "failed" && o.error ? o.error : t("jobs.tally", {
      done: c.done,
      skipped: c.skipped ? t("jobs.tallySkipped", { count: c.skipped }) : "",
      failed: c.failed ? t("jobs.tallyFailed", { count: c.failed }) : "",
    });
    track("o:" + o.id, o.state, o.finishedAt, o.createdAt, o.title, undefined, c.failed > 0 || c.skipped > 0, detail, initial);
  }, [track, t]);
  const flushHistory = useCallback((statusEnded: Pick<HistoryEntry, "title" | "outcome" | "detail">[] = []) => {
    const all = [...finished.current.values()].map((f) => f.entry).filter((e) => !cleared.current.has(e.key));
    setHistory((h) => addToHistory(h, all));
    const ended = justEnded.current.splice(0);
    if (ended.length || statusEnded.length) {
      setAnnounce((last) => ({ text: announceEnded([...ended, ...statusEnded]), batch: last.batch + 1 }));
    }
    if (ended.length) notifyJobsEnded(ended);
  }, []);

  const pollRef = useRef<(background?: boolean) => Promise<void>>(async () => {});
  const poll = useCallback(async (background = true) => {
    if (typeof document !== "undefined" && document.hidden && background) return;
    if (busy.current) {
      again.current = true; // a poll is in flight with the old selection: run once more when it ends
      return;
    }
    busy.current = true;
    const isFull = fullStatusRef.current;
    const next: Record<string, JobView[]> = {};
    const down = new Set<string>();
    const opsP = api.opJobs(background).then((r) => r.jobs, () => (down.add("hub"), prev.current.ops));
    const detailP = openRef.current ? api.opJob(openRef.current, background).catch(() => undefined) : Promise.resolve(undefined);
    const comparesP = isFull ? api.diffJobs().then((r) => r.jobs, () => (down.add("compares"), compareRef.current)) : Promise.resolve([]);
    await Promise.all(
      nodesRef.current
        .filter((n) => n.online || prev.current.jobs[n.name]?.some(live)) // an offline node with live jobs may just be restarting
        .map(async (n) => {
          try {
            next[n.name] = (await api.jobs(n.name, background)).jobs;
          } catch {
            down.add(`agent:${n.name}`);
            next[n.name] = prev.current.jobs[n.name] ?? [];
          }
        }),
    );
    let [opList, det, compareList] = await Promise.all([opsP, detailP, comparesP]);
    busy.current = false;
    if (!mounted.current) return;
    const t = Date.now();
    for (const k of [...downSince.current.keys()]) if (!down.has(k)) downSince.current.delete(k);
    for (const k of down) {
      if (!downSince.current.has(k)) downSince.current.set(k, t);
      if (!gaveUp(downSince.current.get(k) as number, t)) continue;
      down.delete(k);
      if (k === "hub") opList = [];
      else if (k === "compares") compareList = [];
      else next[k.slice(6)] = [];
    }
    const statusEnded = [];
    if (isFull) {
      const completed = (before: JobView[], after: JobView[]) => {
        const active = new Set(before.filter(live).map((job) => job.id));
        return after.filter((job) => active.has(job.id) && !live(job)).map((job) => ({
          title: job.title, outcome: outcomeOf(job.state), detail: job.error,
        }));
      };
      for (const [node, list] of Object.entries(next)) {
        statusEnded.push(...completed(splitByOrigin(prev.current.jobs[node] ?? []).back, splitByOrigin(list).back));
      }
      statusEnded.push(...completed(compareRef.current, compareList));
    }
    // Reuse unchanged per-node arrays so downstream readers do not re-render when nothing changed.
    const mergedNext: Record<string, JobView[]> = {};
    let jobsChanged = Object.keys(next).length !== Object.keys(prev.current.jobs).length;
    for (const [node, list] of Object.entries(next)) {
      const oldList = prev.current.jobs[node];
      if (oldList && sameJson(oldList, list)) {
        mergedNext[node] = oldList;
      } else {
        mergedNext[node] = list;
        jobsChanged = true;
      }
    }
    const nextJobs = jobsChanged ? mergedNext : prev.current.jobs;
    const nextOps = sameJson(prev.current.ops, opList) ? prev.current.ops : opList;
    prev.current = { jobs: nextJobs, ops: nextOps };
    setStale((cur) => (sameSet(cur, down) ? cur : down));
    for (const [node, l] of Object.entries(nextJobs))
      for (const j of splitByOrigin(l).fore) {
        const sk = j.result?.skipped;
        track(`j:${node}:${j.id}`, j.state, j.finishedAt, j.createdAt, j.title, node, !!sk && sk.symlinks + sk.hardlinks + sk.special > 0, j.state === "failed" ? j.error : j.result?.path, !polled.current.has(`agent:${node}`));
      }
    for (const o of nextOps) trackOp(o, !polled.current.has("hub"));
    for (const k of Object.keys(nextJobs)) if (!down.has(`agent:${k}`)) polled.current.add(`agent:${k}`);
    if (!down.has("hub")) polled.current.add("hub");
    firstLoad.current = false;
    flushHistory(statusEnded);
    setJobs((cur) => (cur === nextJobs ? cur : nextJobs));
    setOps((cur) => (cur === nextOps ? cur : nextOps));
    const nextCompares = sameJson(compareRef.current, compareList) ? compareRef.current : compareList;
    compareRef.current = nextCompares;
    if (isFull) setCompares((cur) => (cur === nextCompares ? cur : nextCompares));
    setDetail((cur) => (sameJson(cur, det) ? cur : det));
    // Tell panels when a hub job ends (not on the first sight of an already-finished job).
    for (const o of nextOps) {
      const prev = seen.current.get(o.id) ?? (startedOps.has(o.id) ? "queued" : undefined);
      if (!opLive(o)) startedOps.delete(o.id);
      if (prev !== undefined && opLive({ state: prev as OpJob["state"] }) && !opLive(o)) emitOpFinished(o);
      seen.current.set(o.id, o.state);
    }
    const active = nextOps.some(opLive) || nextCompares.some(live) || Object.values(nextJobs).some((l) => l.some(live));
    clearTimeout(timer.current);
    if (typeof document === "undefined" || !document.hidden) {
      timer.current = setTimeout(() => void pollRef.current(true), down.size ? 2000 : active ? 700 : JOBS_IDLE_POLL_MS);
    }
    if (again.current) {
      again.current = false;
      void pollRef.current(true);
    }
  }, [track, trackOp, flushHistory]);
  pollRef.current = poll;

  // Expanding a job's items or opening the Job status panel fetches them at once; without live jobs the regular poll is 10 s apart.
  useEffect(() => {
    if (open || statusOp || fullStatus) void poll(true);
  }, [open, statusOp, fullStatus, poll]);

  useEffect(() => {
    mounted.current = true;
    void poll(true);
    const off = onJobStarted(() => void poll(true));
    const onVis = () => {
      if (document.hidden) {
        clearTimeout(timer.current);
      } else {
        void pollRef.current(true);
      }
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    return () => {
      mounted.current = false;
      off();
      clearTimeout(timer.current);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
  }, [poll, nodes.length]);

  // Reload/switch job history when the signed-in account changes.
  useEffect(() => onStorageOwnerChange(() => {
    finished.current.clear();
    cleared.current.clear();
    setHistory(loadHistory());
  }), []);

  useEffect(() => {
    const k = scopedStorageKey(HISTORY_KEY);
    if (!k) return;
    try {
      localStorage.setItem(k, JSON.stringify(history));
    } catch {
      /* storage unavailable: history lasts for this page view */
    }
  }, [history]);

  const now = Date.now();
  // Uploads end in this browser, so they are recorded here rather than in the poll.
  for (const u of uploads) {
    const f = u.files.filter((x) => x.state === "done").length;
    track("u:" + u.id, u.state, u.finishedAt, u.createdAt, u.title, `${u.node}:${u.dir}`, u.files.some((x) => x.state === "failed"), t("jobs.uploadHistoryDetail", { done: f, total: u.files.length }));
  }
  useEffect(() => flushHistory(), [uploads, flushHistory]);
  const lingers = (key: string) => {
    const f = finished.current.get(key);
    return !f || stillLingering(f.at, now, f.attention);
  };
  // Clean, finished jobs leave the live list a few seconds after ending (failures linger longer); history keeps them.
  const opRows = ops.filter((o) => opLive(o) || lingers("o:" + o.id));
  const upRows = uploads.filter((u) => !(u.state === "done" || u.state === "failed" || u.state === "canceled") || lingers("u:" + u.id));
  // Background jobs (CLI, watcher) never open the tray, count in its badge or enter its history: they have their own view, live ones only.
  const split = Object.entries(jobs).map(([node, l]) => ({ node, ...splitByOrigin(l) }));
  const rows = split.flatMap(({ node, fore }) => fore.filter((j) => live(j) || lingers(`j:${node}:${j.id}`)).map((job) => ({ node, job })));
  const bgRows = split.flatMap(({ node, back }) => back.filter(live).map((job) => ({ node, job })));
  const running = rows.filter((r) => live(r.job)).length + opRows.filter(opLive).length + upRows.filter((u) => u.state === "running" || u.state === "paused").length;
  const total = rows.length + opRows.length + upRows.length;
  // Questions need attention: the header button shows it, and a desktop opens the panel.
  const asking = opRows.some((o) => o.state === "waiting");

  // Re-render when the next finished job is due to leave the live list.
  const dueIn = nextExpiry([...finished.current.values()], now);
  useEffect(() => {
    if (dueIn === null) return;
    const t = setTimeout(() => tick((n) => n + 1), dueIn + 20);
    return () => clearTimeout(t);
  });
  // The announcement region stays mounted so a result that arrives as the tray appears is still read out.
  const announcer = <span className="sr-only" role="status">{announce.text && <span key={announce.batch}>{announce.text}</span>}</span>;
  useEffect(() => onInfo?.({ running, total, asking }), [running, total, asking, onInfo]);
  const clearHistory = () => {
    setHistory([]);
    setShowHistory(false);
    // Jobs finished so far must not be re-added by the next poll.
    cleared.current = new Set(finished.current.keys());
  };
  useEffect(() => {
    const snap: JobsSnapshot = { jobs, ops, compares, uploads, stale, opDetail: detail, loading: firstLoad.current };
    publishJobsSnapshot(snap);
    onSnapshot?.(snap);
  }, [jobs, ops, compares, uploads, stale, detail, onSnapshot]);
  if (renderStatus) return <>{announcer}{renderStatus({ jobs, ops, compares, uploads, stale, opDetail: detail, loading: firstLoad.current })}</>;
  return (
    <>
    {announcer}
    <aside ref={rootRef} id="jobs-panel" className={"jobs-panel" + (shown ? " open" : "")} {...(modal ? { role: "dialog", "aria-label": t("jobs.activeJobs"), tabIndex: -1 } : { "aria-label": t("jobs.activeJobs") })}>
    <section className="jobs" aria-labelledby="jobs-title">
      <h2 id="jobs-title" className="jobs-title">
        {t("jobs.activeJobs")}
        <span className="n">{asking ? t("jobs.needsAnswer") : running > 0 ? t("jobs.runningCount", { count: running }) : total > 0 ? total : history.length > 0 ? t("jobs.pastCount", { count: history.length }) : t("jobs.idle")}</span>
      </h2>
      <div className="jobs-body">
        <button type="button" className="jobs-status-nav" onClick={onOpenStatus}>{t("jobs.openStatus")}</button>
        {onOpenEvents && <button type="button" className="jobs-status-nav" onClick={onOpenEvents}>{t("jobs.openEvents")}</button>}
        {total > 0 ? (
          <ul>
            {upRows.map((b) => (
              <UploadRow key={b.id} b={b} expanded={open === b.id} onToggle={() => setOpen(open === b.id ? null : b.id)} />
            ))}
            {opRows.map((job) => (
              <OpRow key={job.id} job={job} stale={stale.has("hub")} detail={open === job.id ? detail : undefined} expanded={open === job.id} onToggle={() => setOpen(open === job.id ? null : job.id)} onChange={() => void poll()} />
            ))}
            {rows.map(({ node, job }) => (
              <JobRow key={node + job.id} node={node} job={job} stale={stale.has(`agent:${node}`)} onChange={() => void poll()} />
            ))}
          </ul>
        ) : (
          <p className="muted jobs-idle">{t("jobs.noneRunning")}</p>
        )}
        {history.length > 0 && (
          <div className="jobs-hist">
            <div className="jobs-hist-head">
              <button type="button" aria-expanded={showHistory} aria-controls="jobs-history" onClick={() => setShowHistory(!showHistory)}>
                <Ic.History /> {t("jobs.history", { count: history.length })}
              </button>
              {showHistory && <button type="button" className="jobs-clear" onClick={clearHistory}><Ic.Eraser /> {t("jobs.clearHistory")}</button>}
            </div>
            {showHistory && (
              <ul id="jobs-history" className="jobs-hist-list" aria-label={t("jobs.pastJobsAria")}>
                {history.map((h) => (
                  <li key={h.key}>
                    <div className="h-line">
                      <span className="h-title">{h.title}</span>
                      <span className={"h-out " + h.outcome}>{t(`jobs.outcome.${h.outcome}` as MessageKey)}</span>
                    </div>
                    <div className="muted h-detail">{[fmtAt(h.at), h.where, h.detail].filter(Boolean).join(" · ")}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      {bgRows.length > 0 && (
        <div className="jobs-bg">
          <button type="button" className="jobs-bg-toggle" aria-expanded={showBg} aria-controls="jobs-background" onClick={() => setShowBg(!showBg)}>
            <Ic.Activity /> {t("jobs.backgroundJobs")} <span className="n">{bgRows.length}</span>
          </button>
          {showBg && (
            <ul id="jobs-background" className="jobs-bg-list" aria-label={t("jobs.backgroundJobsAria")}>
              {bgRows.map(({ node, job }) => (
                <JobRow key={node + job.id} node={node} job={job} stale={stale.has(`agent:${node}`)} onChange={() => void poll()} />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
    </aside>
    </>
  );
}
