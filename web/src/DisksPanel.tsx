import { CircleCheck, CircleHelp, CircleX, HardDrive, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useRef, type MouseEvent } from "react";
import useSWR from "swr";
import { api, fmtDate, fmtSize } from "./api";
import { diskCounts, diskPercent, disksUrl, filterDisks, type DiskMount, type DiskNode, type DiskState, type DiskTrend, type DisksRoute } from "./disks";
import { browserUrl } from "./diskPressure";
import { Tip } from "./Tooltip";
import "./disksPanel.css";

const badges = {
  green: { label: "Green", Icon: CircleCheck },
  amber: { label: "Amber", Icon: TriangleAlert },
  red: { label: "Red", Icon: CircleX },
  "no data": { label: "No data", Icon: CircleHelp },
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
  const { Icon, label } = badges[mount.state];
  return (
    <article className="disks-card" aria-labelledby={heading}>
      <header className="disks-mount-head">
        <div>
          <h4 id={heading}><bdi>{mount.path}</bdi></h4>
          {mount.device && <small className="muted"><bdi>{mount.device}</bdi></small>}
        </div>
        <span className="disks-badge" data-capacity={mount.state}><Icon aria-hidden="true" size={16} /> {label}</span>
      </header>
      <div className="disks-capacity" data-capacity={mount.state}>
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

// These API fields have no record schema yet. Display supplied values as text.
const recordText = (record: unknown) => typeof record === "string" ? record : (JSON.stringify(record, null, 2) ?? "");

function NodeDisks({ node, at, base, onOpen }: {
  node: DiskNode; at: number; base: string; onOpen: (node: string, path: string) => void;
}) {
  const repeats = new Map<string, number>();
  return (
    <section className="disks-node">
      <h3><bdi>{node.node}</bdi></h3>
      {node.error && <p className="disks-error"><bdi>{node.error}</bdi></p>}
      {node.state === "no data" && <p className="muted">No disk data.</p>}
      {node.mounts.length > 0 && <div className="disks-mounts">
        {node.mounts.map((mount) => <MountCard key={mount.path} mount={mount} node={node.node} at={at} base={base} onOpen={onOpen} />)}
      </div>}
      <h4>Recently cleaned (24 h)</h4>
      {node.cleanup.length ? <ul className="disks-records">{node.cleanup.map((record) => {
        const value = recordText(record);
        const occurrence = (repeats.get(value) ?? 0) + 1;
        repeats.set(value, occurrence);
        return <li key={`${occurrence}:${value}`}><pre>{value}</pre></li>;
      })}</ul> : <p className="muted">No cleanup record.</p>}
      {node.mac != null && <><h4>Mac metrics</h4><pre>{recordText(node.mac)}</pre></>}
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

export function DisksPanel({ route, base, onFilter, onOpen, onClose }: {
  route: DisksRoute; base: string; onFilter: (route: DisksRoute) => void; onOpen: (node: string, path: string) => void; onClose: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const { data, error } = useSWR(`${base}/api/disks`, api.disks);
  const nodes = data?.nodes ?? [];
  const shown = filterDisks(nodes, route);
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
        {error && <p role="status">{data ? "The disk overview could not refresh." : "Disk overview unavailable."}</p>}
        {!data && !error && <p role="status">Loading disk overview…</p>}
        {data && <>
          <DiskSummary nodes={nodes} route={route} base={base} onFilter={onFilter} />
          {!shown.length && <p className="muted">{route.node && !nodeAvailable ? "This node is unavailable." : route.state ? "No mounts match these filters." : "No disk data."}</p>}
          {shown.map((node) => <NodeDisks key={node.node} node={node} at={data.at} base={base} onOpen={onOpen} />)}
        </>}
      </div>
    </section>
  );
}
