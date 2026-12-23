import { CircleCheck, CircleHelp, CircleX, HardDrive, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useRef, type MouseEvent } from "react";
import useSWR, { SWRConfig } from "swr";
import { api, fmtDate, fmtSize } from "./api";
import { diskCounts, diskErrorMessage, diskPercent, disksUrl, filterDisks, mountState, retryDiskRequest, summariseMac, type CleanupEvent, type DiskMount, type DiskNode, type DiskOverview, type DiskState, type DiskTrend, type DisksRoute, type MacValue } from "./disks";
import { browserUrl } from "./diskPressure";
import { Tip } from "./Tooltip";
import "./disksPanel.css";

const badges = {
  green: { label: "OK", Icon: CircleCheck },
  amber: { label: "Low space", Icon: TriangleAlert },
  red: { label: "Critical", Icon: CircleX },
  "no data": { label: "No history", Icon: CircleHelp },
} satisfies Record<DiskState, { label: string; Icon: typeof CircleCheck }>;

function follow(event: MouseEvent<HTMLAnchorElement>, action: () => void) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  action();
}

function Trend({ label, trend }: { label: string; trend: DiskTrend }) {
  const { points, changeBytes } = trend;
  const first = points[0];
  const last = points.at(-1);
  const used = points.map((point) => point.used);
  const min = Math.min(...used);
  const range = Math.max(...used) - min || 1;
  const line = first && last && last.time > first.time
    ? points.map((point) => `${2 + 236 * (point.time - first.time) / (last.time - first.time)},${38 - 36 * (point.used - min) / range}`).join(" ")
    : null;
  const change = changeBytes === null ? "Change unavailable"
    : `${changeBytes > 0 ? "+" : changeBytes < 0 ? "−" : ""}${fmtSize(Math.abs(changeBytes))}`;
  return (
    <figure className="disk-graph disks-trend">
      <figcaption><strong>{label}</strong><span title={changeBytes === null ? undefined : `${changeBytes.toLocaleString()} bytes`}>{change}</span></figcaption>
      {line ? <svg viewBox="0 0 240 40" preserveAspectRatio="none" aria-hidden="true">
        <path d="M2 38H238" className="disk-graph-axis" fill="none" />
        <polyline points={line} className="disk-graph-line" fill="none" vectorEffect="non-scaling-stroke" />
      </svg> : <p className="muted">{points.length ? "Only one sample" : "No history"}</p>}
    </figure>
  );
}

function scanAge(at: number, scannedAt: number): string {
  const hours = Math.max(0, Math.floor((at - scannedAt) / 3_600_000));
  if (hours < 1) return "Less than 1 h ago";
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

function FolderList({ consumers, node, at, base, onOpen }: {
  consumers: DiskMount["consumers"]; node: string; at: number; base: string; onOpen: (node: string, path: string) => void;
}) {
  return (
    <>
      <h5>Largest folders</h5>
      {consumers.state === "stored" ? (
        consumers.children.length ? <ol className="disks-folders">
          {consumers.children.slice(0, 15).map((folder) => {
            const href = base + browserUrl(node, folder.path);
            const owner = folder.owner?.name ?? folder.owner?.uid ?? "Unknown owner";
            return <li key={folder.path}>
              <a data-nav href={href} onClick={(event) => follow(event, () => onOpen(node, folder.path))}><bdi>{folder.path}</bdi></a>
              <span className="disks-folder-meta">
                <strong>{fmtSize(folder.bytes)}</strong>
                <bdi>{owner}</bdi>
                <span title={fmtDate(folder.scannedAt)}>{scanAge(at, folder.scannedAt)}</span>
                {folder.stale && <span className="pill">Stale</span>}
              </span>
            </li>;
          })}
        </ol> : <p className="muted">No stored folders.</p>
      ) : <p className="muted">{consumers.state === "not stored yet" ? "Not stored yet." : "Stored sizes unavailable."}</p>}
      {consumers.truncated && <p className="muted">The stored ranking is incomplete.</p>}
    </>
  );
}

function MountCard({ mount, node, at, base, onOpen }: {
  mount: DiskMount; node: string; at: number; base: string; onOpen: (node: string, path: string) => void;
}) {
  const heading = useId();
  const percent = diskPercent(mount.percent);
  const capacity = mountState(mount);
  const { Icon, label } = badges[capacity];
  return (
    <article className="disks-card" aria-labelledby={heading}>
      <header className="disks-mount-head">
        <div>
          <h4 id={heading}><bdi>{mount.path}</bdi></h4>
          {mount.device && <small className="muted"><bdi>{mount.device}</bdi></small>}
        </div>
        <span className="disks-badge" data-capacity={capacity}><Icon aria-hidden="true" size={16} /> {label}</span>
      </header>
      <div className="disks-capacity" data-capacity={capacity}>
        <strong>{percent ? `${percent.label} used` : "Usage unavailable"}</strong>
        {percent && <div className="disks-track" aria-hidden="true"><span style={{ width: `${percent.width}%` }} /></div>}
        <dl className="disks-facts">
          {([["Size", mount.size], ["Used", mount.used], ["Free", mount.free]] as const).map(([label, value]) =>
            <div key={label}><dt>{label}</dt><dd>{value === null ? "Unavailable" : fmtSize(value)}</dd></div>)}
        </dl>
      </div>
      <div className="disks-trends">
        <Trend label="24 h" trend={mount.day} />
        <Trend label="7 d" trend={mount.week} />
      </div>
      <FolderList consumers={mount.consumers} node={node} at={at} base={base} onOpen={onOpen} />
    </article>
  );
}

function RecentCleanup({ events, error }: { events: CleanupEvent[] | undefined; error: string | undefined }) {
  // The hub sends an empty list when the caller may not read the whole node or the sources are off.
  // An empty list is not proof that nothing was cleaned, so the text stays neutral.
  const repeats = new Map<string, number>();
  return <>
    <h4>Recently cleaned (24 h)</h4>
    {error && <p className="muted"><bdi>{error}</bdi></p>}
    {events?.length ? <ul className="disks-records">{events.map((event) => {
      const key = JSON.stringify(event);
      const occurrence = (repeats.get(key) ?? 0) + 1;
      repeats.set(key, occurrence);
      return <li key={`${occurrence}:${key}`}>
        <bdi>{event.what}</bdi>
        <span className="disks-folder-meta">
          <time dateTime={event.ts}>{fmtDate(Date.parse(event.ts))}</time>
          <bdi>{event.source}</bdi>
          <span>{event.bytesFreed === null ? "Size unknown" : `${fmtSize(event.bytesFreed)} freed`}</span>
        </span>
      </li>;
    })}</ul> : !error && <p className="muted">No cleanup events to show.</p>}
  </>;
}

function macValue(kind: MacValue, value: number): string {
  if (kind === "bytes") return fmtSize(Math.max(0, value));
  if (kind === "flag") return value ? "On" : "Off";
  return Number.isInteger(value) ? value.toLocaleString() : value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function MacMetrics({ mac }: { mac: NonNullable<DiskNode["mac"]> }) {
  const summary = summariseMac(mac);
  return <>
    <h4>Mac metrics</h4>
    {!summary ? <p className="muted">No metrics.</p>
      : "error" in summary ? <p className="muted"><bdi>{summary.error}</bdi></p>
      : <>
        {summary.current.length > 0 && <dl className="disks-facts disks-mac">
          {summary.current.map((row, i) => <div key={`${i}:${row.label}`}><dt>{row.label}</dt><dd>{macValue(row.kind, row.value)}</dd></div>)}
        </dl>}
        {summary.ranges.length > 0 && <ul className="disks-records disks-mac-ranges">
          {summary.ranges.map((range, i) => <li key={`${range.window}:${range.label}:${i}`}>
            <bdi>{range.label}</bdi>
            <span className="disks-folder-meta">
              <span>{range.window}</span>
              <span>Min {macValue(range.kind, range.min)}</span>
              <span>Max {macValue(range.kind, range.max)}</span>
              <span>Latest {macValue(range.kind, range.latest)}</span>
            </span>
          </li>)}
        </ul>}
      </>}
  </>;
}

function NodeDisks({ node, at, base, onOpen }: {
  node: DiskNode; at: number; base: string; onOpen: (node: string, path: string) => void;
}) {
  return (
    <section className="disks-node">
      <h3><bdi>{node.node}</bdi></h3>
      {node.error && <p className="disks-error"><bdi>{node.error}</bdi></p>}
      {node.state === "no data" && !node.mounts.length && <p className="muted">No disk data.</p>}
      {!!node.omittedMounts && <p className="muted">Mounts omitted on this node: {node.omittedMounts}.</p>}
      {node.mounts.length > 0 && <div className="disks-mounts">
        {node.mounts.map((mount) => <MountCard key={mount.path} mount={mount} node={node.node} at={at} base={base} onOpen={onOpen} />)}
      </div>}
      <RecentCleanup events={node.cleanup} error={node.cleanupError} />
      {node.mac != null && <MacMetrics mac={node.mac} />}
    </section>
  );
}

function DiskSummary({ nodes, route, base, onFilter }: {
  nodes: readonly DiskNode[]; route: DisksRoute; base: string; onFilter: (route: DisksRoute) => void;
}) {
  const firstSummaryLink = useRef<HTMLAnchorElement>(null);
  const counts = diskCounts(nodes);
  const showAll = { node: null, state: null };
  return (
    <nav className="disks-summary" aria-label="Mount capacity across all nodes">
      {(["red", "amber"] as const).map((state) => {
        const next = { node: null, state };
        const { Icon, label } = badges[state];
        return <a data-nav ref={state === "red" ? firstSummaryLink : undefined} className="disks-badge" data-capacity={state} key={state} href={disksUrl(base, next)}
          aria-current={route.state === state && !route.node ? "true" : undefined}
          onClick={(event) => follow(event, () => onFilter(next))}>
          <Icon aria-hidden="true" size={16} /> {counts[state]} {label.toLowerCase()} {counts[state] === 1 ? "mount" : "mounts"}
        </a>;
      })}
      {(route.node || route.state) && <a data-nav href={disksUrl(base, showAll)} onClick={(event) => follow(event, () => {
        onFilter(showAll);
        firstSummaryLink.current?.focus();
      })}>Clear filters</a>}
    </nav>
  );
}

type DisksProps = {
  route: DisksRoute; base: string; onFilter: (route: DisksRoute) => void; onOpen: (node: string, path: string) => void; onClose: () => void;
};

function DiskResults({ data, route, base, onFilter, onOpen, nodeAvailable }: Omit<DisksProps, "onClose"> & { data: DiskOverview; nodeAvailable: boolean }) {
  const { nodes, omittedNodes = 0 } = data;
  const shown = filterDisks(nodes, route);
  const hiddenFailures = route.node ? nodes.filter((node) => node.node !== route.node && node.error) : [];
  const omittedMounts = nodes.reduce((sum, node) => sum + (node.omittedMounts ?? 0), 0);
  const limits = [
    omittedNodes > 0 ? `Nodes omitted: ${omittedNodes}.` : "",
    omittedMounts > 0 ? `Mounts omitted: ${omittedMounts}.` : "",
  ].filter(Boolean);
  const incomplete = limits.length > 0 || nodes.some((node) => node.error);
  const empty = route.node && !nodeAvailable ? "This node is unavailable."
    : route.state && !shown.some((node) => node.mounts.length) ? "No mounts match these filters."
    : shown.length ? null : "No disk data.";
  return <>
    <DiskSummary nodes={nodes} route={route} base={base} onFilter={onFilter} />
    {incomplete && <p className="muted disks-note">{["Incomplete result.", ...limits].join(" ")}</p>}
    {hiddenFailures.map((node) => <p className="disks-error" key={node.node}><bdi>{node.node}</bdi>: <bdi>{node.error}</bdi></p>)}
    {empty && <p className="muted">{empty}</p>}
    {shown.map((node) => <NodeDisks key={node.node} node={node} at={data.at} base={base} onOpen={onOpen} />)}
  </>;
}

const diskCache = { provider: () => new Map() };

export function DisksPanel({ access, ...props }: DisksProps & { access: "root" | "account" | "stopping" }) {
  // Give each access period its own cache, including requests that are still in flight.
  return <SWRConfig key={access} value={diskCache}><DiskOverviewPanel {...props} paused={access === "stopping"} /></SWRConfig>;
}

function DiskOverviewPanel({ route, base, onFilter, onOpen, onClose, paused }: DisksProps & { paused: boolean }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const { data, error } = useSWR(paused ? null : `${base}/api/disks`, api.disks, { shouldRetryOnError: retryDiskRequest });
  const nodes = data?.nodes ?? [];
  const nodeAvailable = nodes.some((node) => node.node === route.node);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return (
    <section id="disks-panel" className="fp view-panel disks-panel" aria-labelledby="disks-title" onKeyDown={(event) => {
      if (event.key === "Escape" && !event.defaultPrevented && !(event.target instanceof HTMLSelectElement)) {
        event.stopPropagation();
        onClose();
      }
    }}>
      <header className="fp-bar view-bar">
        <div className="fp-row">
          <HardDrive className="view-icon" aria-hidden="true" size={18} />
          <h2 id="disks-title" className="view-title" tabIndex={-1} ref={heading}>Disks</h2>
          <label className="view-node"><span className="view-node-text">Node</span>
            <select aria-label="Node" value={route.node ?? ""} onChange={(event) => onFilter({ node: event.target.value || null, state: route.state })}>
              <option value="">All nodes</option>
              {route.node && !nodeAvailable && <option value={route.node}>{route.node}</option>}
              {nodes.map((node) => <option key={node.node} value={node.node}>{node.node}</option>)}
            </select>
          </label>
          <div className="fp-actions"><Tip label="Close Disks"><button type="button" aria-label="Close Disks" onClick={onClose}><X aria-hidden="true" /></button></Tip></div>
        </div>
      </header>
      <div className="view-body" role="region" aria-label="Disk overview" tabIndex={0}>
        {error && <p role="status">{data ? "The disk overview could not refresh." : diskErrorMessage(error)}</p>}
        {!data && !error && <p role="status">Loading disk overview…</p>}
        {data && <DiskResults data={data} route={route} base={base} onFilter={onFilter} onOpen={onOpen} nodeAvailable={nodeAvailable} />}
      </div>
    </section>
  );
}
