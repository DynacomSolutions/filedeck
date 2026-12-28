import useSWR from "swr";
import { api, fmtSize, type DiskHistory } from "./api";
import { useI18n } from "./i18n";
import { useViewAs, viewAsParam } from "./viewAs";

export function DiskAlert() {
  const { t } = useI18n();
  return <span className="st-disk-alert" role="img" aria-label={t("disk.stateCritical")}>!</span>;
}

export function DiskHistoryTable({ history }: { history: DiskHistory }) {
  const { t } = useI18n();
  const { points, delta } = history;
  return <>
    <b>{t("disk.usedOverTime")}</b>
    {delta !== null && <span>{t("disk.delta24h", { sign: delta > 0 ? "+" : delta < 0 ? "−" : "", size: fmtSize(Math.abs(delta)) })}</span>}
    {points.length ? (
      <table className="st-history">
        <thead><tr><th>{t("disk.timeUtc")}</th><th>{t("disk.used")}</th></tr></thead>
        <tbody>
          {points.map(({ time, used }) => <tr key={time}><td>{new Date(time).toISOString().slice(11, 16)}</td><td>{fmtSize(used)}</td></tr>)}
        </tbody>
      </table>
    ) : <span>{t("disk.noSamples24h")}</span>}
  </>;
}

export function DriveHistory({ node, mount }: { node: string; mount: string }) {
  const { t } = useI18n();
  const viewAs = viewAsParam(useViewAs());
  const { data, error } = useSWR(["disk-history", node, mount, viewAs ?? ""] as const, ([, n, m]) => api.diskHistory(n, m), {
    shouldRetryOnError: false,
  });
  if (Array.isArray(data?.points)) return <DiskHistoryTable history={data} />;
  return <span>{error || data ? t("disk.historyUnavailable") : t("disk.loadingHistory")}</span>;
}
