import { ViewLede } from "./TechnicalGlossary";
import { Message } from "./Message";
import { ChevronRight } from "lucide-react";
import { fmtSize, type OpJob } from "./api";
import { formatDateTime, formatNumber, useI18n } from "./i18n";
import type { JobsSnapshot } from "./Jobs";
import { jobLines, progressPercent, statusPill } from "./jobRow";
import { isActive, jobDuration, statusJobs, type StatusJob } from "./statusJobs";
import { JOB_FILTERS, type StatusRoute } from "./statusRoute";

export function StatusTime({ at }: { at: number | null | undefined }) {
  const { t } = useI18n();
  return at == null ? t("disk.unavailable") : <time dateTime={new Date(at).toISOString()}>{formatDateTime(at)}</time>;
}

function JobDetails({ row, detail }: { row: StatusJob; detail?: OpJob }) {
  const { t } = useI18n();
  const job = row.job;
  const op = "op" in job ? detail?.id === job.id ? detail : job : undefined;
  const lines = "op" in job ? [] : jobLines(job, Date.now());
  return (
    <div className="status-job-detail">
      <dl className="status-facts">
        <div><dt>{t("st.jobId")}</dt><dd><code>{job.id}</code></dd></div>
        <div><dt>{t("st.origin")}</dt><dd>{"origin" in job ? job.origin ?? (job.kind === "du" ? "cli" : "ui") : "ui"}</dd></div>
        <div><dt>{t("st.created")}</dt><dd><StatusTime at={job.createdAt} /></dd></div>
        <div><dt>{t("st.finished")}</dt><dd>{job.finishedAt ? <StatusTime at={job.finishedAt} /> : t("st.pending")}</dd></div>
        <div><dt>{t("st.dataProcessed")}</dt><dd>{fmtSize(job.progress.bytes)}{job.progress.totalBytes > 0 && t("st.ofTotal", { total: fmtSize(job.progress.totalBytes) })}</dd></div>
        <div><dt>{t("st.entriesProcessed")}</dt><dd>{formatNumber(job.progress.entries)}{job.progress.totalEntries > 0 && t("st.ofTotal", { total: formatNumber(job.progress.totalEntries) })}</dd></div>
        {op && <div><dt>{t("st.items")}</dt><dd>{t("st.itemCounts", { done: op.counts.done, skipped: op.counts.skipped, failed: op.counts.failed })}</dd></div>}
        {"queue" in job && job.queue && <div><dt>{t("st.queuePos")}</dt><dd>{job.queue.position}</dd></div>}
      </dl>
      {job.progress.current && <p>{job.progress.current}</p>}
      {lines.filter((line) => line !== job.error && line !== job.progress.current).map((line, i) => <p key={i}>{line}</p>)}
      {op?.conflict && <p>{t("st.waitingDecision", { target: op.conflict.target })}</p>}
      {op?.items && <ul className="status-items" aria-label={t("st.jobItemsAria")}>
        {op.items.map((item, i) => <li key={i}>{item.label} · {item.state}{item.error || item.note ? ` · ${item.error ?? item.note}` : ""}</li>)}
        {op.itemsTruncated && <li>{t("st.firstItemsOnly")}</li>}
      </ul>}
    </div>
  );
}

export function StatusJobsPanel({ snapshot, route, navigate }: {
  snapshot: JobsSnapshot;
  route: StatusRoute;
  navigate: (route: StatusRoute) => void;
}) {
  const { t } = useI18n();
  const rows = statusJobs(snapshot, route);
  const active = rows.filter(({ job }) => isActive(job));
  const queued = active.filter(({ job }) => job.state === "queued").length;
  const recent = rows.length - active.length;
  const failures = [...snapshot.stale].flatMap((key) => {
    if (!key.startsWith("agent:")) return [key];
    const node = key.slice(6);
    return route.node && route.node !== node ? [] : [node];
  });
  return (
    <div className="status-section">
      <ViewLede>{t("st.jobsLede")}</ViewLede>
      <div className="status-section-head">
        <div>
          {!snapshot.loading && <p>{t("st.jobsSummary", { running: active.length - queued, queued, recent })}</p>}
        </div>
        <label>{t("st.showLabel")} <select value={route.jobs ?? ""} onChange={(e) => navigate({ ...route, job: undefined, jobs: JOB_FILTERS.find((x) => x === e.target.value) })}>
          <option value="">{t("st.allJobs")}</option><option value="active">{t("st.active")}</option><option value="recent">{t("st.recent")}</option><option value="failed">{t("st.failed")}</option>
        </select></label>
      </div>
      {failures.length > 0 && <Message kind="error">{t("st.updateFailed", { nodes: failures.join(", ") })}</Message>}
      {snapshot.loading && <p role="status">{t("st.loadingJobs")}</p>}
      {!snapshot.loading && !rows.length && <Message>{t("st.noJobsView")}</Message>}
      {route.job && !snapshot.loading && !rows.some((row) => row.key === route.job) && <Message>{t("st.jobNoLonger")}</Message>}
      <ul className="status-rows status-job-rows" aria-label={t("st.jobsAria")}>
        {rows.map((row) => {
          const { job, key, nodes, source } = row;
          const selected = key === route.job;
          const percent = progressPercent(job.progress);
          const pill = statusPill(job.state, { pct: percent });
          const where = nodes.join(", ") || (source === "compares" ? t("st.hubCompare") : t("st.hub"));
          const stale = snapshot.stale.has(source === "agent" ? `agent:${nodes[0]}` : source);
          return (
            <li className="status-row" key={key}>
              <div className="status-job-summary">
                <div>
                  <button type="button" aria-expanded={selected} onClick={() => navigate({ ...route, job: selected ? undefined : key })}>
                    <ChevronRight size={16} aria-hidden="true" /> {job.title}
                  </button>
                  <div className="status-subtitle">{where} · {"op" in job ? job.op : job.kind}{stale ? t("st.updateDelayed") : ""}</div>
                </div>
                <span className={"job-pill " + pill.tone}>{pill.label}</span>
                <div className="status-job-time">{job.startedAt === undefined ? t("st.notStarted") : <><StatusTime at={job.startedAt} /> · {jobDuration(job, Date.now())}</>}</div>
              </div>
              {isActive(job) && job.state !== "queued" && <progress max={100} value={percent} aria-label={t("st.progressForAria", { title: job.title })} />}
              {job.error && <p className="status-job-error">{job.error}</p>}
              {selected && <JobDetails row={row} detail={snapshot.opDetail} />}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
