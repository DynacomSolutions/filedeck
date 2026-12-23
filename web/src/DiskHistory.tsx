import useSWR from "swr";
import { api, fmtSize, type DiskHistory } from "./api";
import { DISK_STATE_LABELS } from "./disks";
import { useViewAs, viewAsParam } from "./viewAs";

export function DiskAlert() {
  return <span className="st-disk-alert" role="img" aria-label={DISK_STATE_LABELS.red}>!</span>;
}

export function DiskHistoryTable({ history }: { history: DiskHistory }) {
  const { points, delta } = history;
  return <>
    <b>Used over time</b>
    {delta !== null && <span>{delta > 0 ? "+" : delta < 0 ? "−" : ""}{fmtSize(Math.abs(delta))} in 24 hours</span>}
    {points.length ? (
      <table className="st-history">
        <thead><tr><th>Time (UTC)</th><th>Used</th></tr></thead>
        <tbody>
          {points.map(({ time, used }) => <tr key={time}><td>{new Date(time).toISOString().slice(11, 16)}</td><td>{fmtSize(used)}</td></tr>)}
        </tbody>
      </table>
    ) : <span>No samples in the last 24 hours</span>}
  </>;
}

export function DriveHistory({ node, mount }: { node: string; mount: string }) {
  const viewAs = viewAsParam(useViewAs());
  const { data, error } = useSWR(["disk-history", node, mount, viewAs ?? ""] as const, ([, n, m]) => api.diskHistory(n, m), {
    shouldRetryOnError: false,
  });
  if (Array.isArray(data?.points)) return <DiskHistoryTable history={data} />;
  return <span>{error || data ? "Disk history unavailable" : "Loading disk history…"}</span>;
}
