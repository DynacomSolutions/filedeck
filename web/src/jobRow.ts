import { fmtSize } from "./api";
import { formatNumber, t, type MessageKey } from "./i18n/index.ts";

export type Tone = "neutral" | "accent" | "amber" | "green" | "red" | "muted";
type Prog = { bytes: number; totalBytes: number; entries: number; totalEntries: number; current: string };

export function progressPercent(p: Prog): number | undefined {
  if (p.totalBytes > 0) return Math.min(100, Math.round((p.bytes / p.totalBytes) * 100));
  if (p.totalEntries > 0) return Math.min(100, Math.round((p.entries / p.totalEntries) * 100));
  return undefined;
}

const PILLS: Record<string, { key: MessageKey; tone: Tone }> = {
  queued: { key: "job.state.queued", tone: "neutral" },
  running: { key: "job.state.running", tone: "accent" },
  paused: { key: "job.state.paused", tone: "amber" },
  waiting: { key: "job.state.waiting", tone: "amber" },
  done: { key: "job.state.done", tone: "green" },
  failed: { key: "job.state.failed", tone: "red" },
  canceled: { key: "job.state.canceled", tone: "muted" },
};

/** The status pill of a job: text always names the state, the tone only adds to it. `who` is "agent" or "hub" for a lost connection. */
export function statusPill(state: string, o: { stale?: boolean; who?: string; pct?: number | null } = {}): { label: string; tone: Tone } {
  const live = state === "queued" || state === "running" || state === "paused" || state === "waiting";
  if (o.stale && live) {
    const who = o.who === "hub" ? t("job.who.hub") : !o.who || o.who === "agent" ? t("job.who.agent") : o.who;
    return { label: t("job.state.waitingForWho", { who }), tone: "amber" };
  }
  const entry = PILLS[state];
  const p = entry ? { label: t(entry.key), tone: entry.tone } : { label: state, tone: "neutral" as Tone };
  return state === "running" && o.pct != null ? { ...p, label: t("job.state.runningPct", { pct: o.pct }) } : p;
}

/** Seconds left from the rate since `startedAt` against a known total; null when there is no total, no rate or it is too early to say. */
export function etaSec(p: Prog, startedAt: number | undefined, now: number, minMs = 3000): number | null {
  if (!startedAt || now - startedAt < minMs) return null;
  const [done, total] = p.totalEntries > 0 ? [p.entries, p.totalEntries] : p.totalBytes > 0 ? [p.bytes, p.totalBytes] : [0, 0];
  if (done <= 0 || total <= done) return null;
  return ((total - done) * (now - startedAt)) / done / 1000;
}

/** "under a minute left", "about 4 min left", "about 2 h 5 min left" */
export function etaText(sec: number): string {
  if (sec < 60) return t("job.eta.underMinute");
  const m = Math.round(sec / 60);
  if (m < 60) return t("job.eta.minutes", { min: m });
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? t("job.eta.hoursMinutes", { hours: h, min: rem }) : t("job.eta.hours", { hours: h });
}

const n = (v: number) => formatNumber(v);

/** Line 1 of a running job: size and entries (an expected total from an earlier scan only feeds the ETA), then the ETA. */
function progressLine(job: { kind: string; progress: Prog; startedAt?: number }, now: number, totals: boolean): string {
  const p = job.progress;
  const parts: string[] = [];
  if (p.bytes > 0 || p.totalBytes > 0) parts.push(totals && p.totalBytes > 0 ? t("job.progress.bytesOf", { done: fmtSize(p.bytes), total: fmtSize(p.totalBytes) }) : fmtSize(p.bytes));
  if (p.entries > 0 || p.totalEntries > 0) parts.push(totals && p.totalEntries > 0 ? t("job.progress.entriesOf", { done: n(p.entries), total: n(p.totalEntries) }) : t("job.progress.entries", { count: n(p.entries) }));
  const eta = etaSec(p, job.startedAt, now);
  if (eta !== null) parts.push(etaText(eta));
  return parts.join(", ");
}

/** Up to two detail lines of an agent job, empty ones left out. */
export function jobLines(job: { kind: string; state: string; progress: Prog; startedAt?: number; error?: string; result?: { path?: string; skipped?: { symlinks: number; hardlinks: number; special: number } } }, now: number): string[] {
  if (job.state === "failed") return job.error ? [job.error] : [];
  if (job.state === "queued" || job.state === "running") {
    const sized = job.kind === "size" || job.kind === "du";
    return [progressLine(job, now, !sized), job.progress.current].filter(Boolean);
  }
  const s = job.result?.skipped;
  const skipped = s ? s.symlinks + s.hardlinks + s.special : 0;
  return [job.result?.path, skipped > 0 ? t(skipped === 1 ? "job.skipped.one" : "job.skipped.many", { count: skipped }) : ""].filter((x): x is string => !!x);
}
