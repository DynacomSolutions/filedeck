import { CircleCheck, CircleHelp, CircleX, HardDrive, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useRef, type MouseEvent } from "react";
import useSWR, { SWRConfig } from "swr";
import { api, fmtDate, fmtSize } from "./api";
import { diskCounts, diskErrorMessage, diskPercent, disksUrl, filterDisks, mountState, retryDiskRequest, summariseMac, type CleanupEvent, type DiskMount, type DiskNode, type DiskOverview, type DiskState, type DiskTrend, type DisksRoute, type MacValue } from "./disks";
import { browserUrl } from "./diskPressure";
import { formatNumber, useI18n, type MessageKey } from "./i18n";
import { Tip } from "./Tooltip";
import "./disksPanel.css";

const badges = {
  green: { labelKey: "disk.stateOk", Icon: CircleCheck },
  amber: { labelKey: "disk.stateLowSpace", Icon: TriangleAlert },
  red: { labelKey: "disk.stateCritical", Icon: CircleX },
  "no data": { labelKey: "disk.stateNoHistory", Icon: CircleHelp },
} satisfies Record<DiskState, { labelKey: MessageKey; Icon: typeof CircleCheck }>;

function follow(event: MouseEvent<HTMLAnchorElement>, action: () => void) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  action();
}

function Trend({ label, trend }: { label: string; trend: DiskTrend }) {
  const { t } = useI18n();
  const { points, changeBytes } = trend;
  const first = points[0];
  const last = points.at(-1);
  const used = points.map((point) => point.used);
  const min = Math.min(...used);
  const range = Math.max(...used) - min || 1;
  const line = first && last && last.time > first.time
    ? points.map((point) => `${2 + 236 * (point.time - first.time) / (last.time - first.time)},${38 - 36 * (point.used - min) / range}`).join(" ")
    : null;
  const change = changeBytes === null ? t("disk.changeUnavailable")
    : `${changeBytes > 0 ? "+" : changeBytes < 0 ? "−" : ""}${fmtSize(Math.abs(changeBytes))}`;
  return (
    <figure className="disk-graph disks-trend">
      <figcaption><strong>{label}</strong><span title={changeBytes === null ? undefined : t("disk.bytesTitle", { count: formatNumber(changeBytes) })}>{change}</span></figcaption>
      {line ? <svg viewBox="0 0 240 40" preserveAspectRatio="none" aria-hidden="true">
        <path d="M2 38H238" className="disk-graph-axis" fill="none" />
        <polyline points={line} className="disk-graph-line" fill="none" vectorEffect="non-scaling-stroke" />
      </svg> : <p className="muted">{points.length ? t("disk.onlyOneSample") : t("disk.stateNoHistory")}</p>}
    </figure>
  );
}

function FolderList({ consumers, node, at, base, onOpen }: {
  consumers: DiskMount["consumers"]; node: string; at: number; base: string; onOpen: (node: string, path: string) => void;
}) {
  const { t } = useI18n();
  const scanAge = (now: number, scannedAt: number): string => {
    const hours = Math.max(0, Math.floor((now - scannedAt) / 3_600_000));
    if (hours < 1) return t("disk.lessThan1h");
    return hours < 24 ? t("disk.hoursAgo", { count: hours }) : t("disk.daysAgo", { count: Math.floor(hours / 24) });
  };
  return (
    <>
      <h5>{t("disk.largestFolders")}</h5>
      {consumers.state === "stored" ? (
        consumers.children.length ? <ol className="disks-folders">
          {consumers.children.slice(0, 15).map((folder) => {
            const href = base + browserUrl(node, folder.path);
            const owner = folder.owner?.name ?? folder.owner?.uid ?? t("disk.unknownOwner");
            return <li key={folder.path}>
              <a data-nav href={href} onClick={(event) => follow(event, () => onOpen(node, folder.path))}><bdi>{folder.path}</bdi></a>
              <span className="disks-folder-meta">
                <strong>{fmtSize(folder.bytes)}</strong>
                <bdi>{owner}</bdi>
                <span title={fmtDate(folder.scannedAt)}>{scanAge(at, folder.scannedAt)}</span>
                {folder.stale && <span className="pill">{t("disk.stale")}</span>}
              </span>
            </li>;
          })}
        </ol> : <p className="muted">{t("disk.noStoredFolders")}</p>
      ) : <p className="muted">{consumers.state === "not stored yet" ? t("disk.notStoredYetDot") : t("disk.storedSizesUnavailable")}</p>}
      {consumers.truncated && <p className="muted">{t("disk.rankingIncomplete")}</p>}
    </>
  );
}

function MountCard({ mount, node, at, base, onOpen }: {
  mount: DiskMount; node: string; at: number; base: string; onOpen: (node: string, path: string) => void;
}) {
  const { t } = useI18n();
  const heading = useId();
  const percent = diskPercent(mount.percent);
  const capacity = mountState(mount);
  const { Icon, labelKey } = badges[capacity];
  return (
    <article className="disks-card" aria-labelledby={heading}>
      <header className="disks-mount-head">
        <div>
          <h4 id={heading}><bdi>{mount.path}</bdi></h4>
          {mount.device && <small className="muted"><bdi>{mount.device}</bdi></small>}
        </div>
        <span className="disks-badge" data-capacity={capacity}><Icon aria-hidden="true" size={16} /> {t(labelKey)}</span>
      </header>
      <div className="disks-capacity" data-capacity={capacity}>
        <strong>{percent ? t("disk.usedPercent", { percent: percent.label }) : t("disk.usageUnavailable")}</strong>
        {percent && <div className="disks-track" aria-hidden="true"><span style={{ width: `${percent.width}%` }} /></div>}
        <dl className="disks-facts">
          {([["disk.size", mount.size], ["disk.used", mount.used], ["disk.free", mount.free]] as const).map(([key, value]) =>
            <div key={key}><dt>{t(key)}</dt><dd>{value === null ? t("disk.unavailable") : fmtSize(value)}</dd></div>)}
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
  const { t } = useI18n();
  // The hub sends an empty list when the caller may not read the whole node or the sources are off.
  // An empty list is not proof that nothing was cleaned, so the text stays neutral.
  const repeats = new Map<string, number>();
  return <>
    <h4>{t("disk.recentlyCleaned")}</h4>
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
          <span>{event.bytesFreed === null ? t("disk.sizeUnknown") : t("disk.freed", { size: fmtSize(event.bytesFreed) })}</span>
        </span>
      </li>;
    })}</ul> : !error && <p className="muted">{t("disk.noCleanup")}</p>}
  </>;
}

function MacMetrics({ mac }: { mac: NonNullable<DiskNode["mac"]> }) {
  const { t } = useI18n();
  const macValue = (kind: MacValue, value: number): string => {
    if (kind === "bytes") return fmtSize(Math.max(0, value));
    if (kind === "flag") return value ? t("disk.on") : t("disk.off");
    return Number.isInteger(value) ? formatNumber(value) : formatNumber(value, { maximumFractionDigits: 2 });
  };
  const summary = summariseMac(mac);
  return <>
    <h4>{t("disk.macMetrics")}</h4>
    {!summary ? <p className="muted">{t("disk.noMetrics")}</p>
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
              <span>{t("disk.min", { value: macValue(range.kind, range.min) })}</span>
              <span>{t("disk.max", { value: macValue(range.kind, range.max) })}</span>
              <span>{t("disk.latest", { value: macValue(range.kind, range.latest) })}</span>
            </span>
          </li>)}
        </ul>}
      </>}
  </>;
}

function NodeDisks({ node, at, base, onOpen }: {
  node: DiskNode; at: number; base: string; onOpen: (node: string, path: string) => void;
}) {
  const { t } = useI18n();
  return (
    <section className="disks-node">
      <h3><bdi>{node.node}</bdi></h3>
      {node.error && <p className="disks-error"><bdi>{node.error}</bdi></p>}
      {node.state === "no data" && !node.mounts.length && <p className="muted">{t("disk.noDiskData")}</p>}
      {!!node.omittedMounts && <p className="muted">{t("disk.omittedMountsNode", { count: node.omittedMounts })}</p>}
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
  const { t } = useI18n();
  const firstSummaryLink = useRef<HTMLAnchorElement>(null);
  const counts = diskCounts(nodes);
  const showAll = { node: null, state: null };
  return (
    <nav className="disks-summary" aria-label={t("disk.mountCapacityAria")}>
      {(["red", "amber"] as const).map((state) => {
        const next = { node: null, state };
        const { Icon, labelKey } = badges[state];
        const label = t(labelKey).toLowerCase();
        return <a data-nav ref={state === "red" ? firstSummaryLink : undefined} className="disks-badge" data-capacity={state} key={state} href={disksUrl(base, next)}
          aria-current={route.state === state && !route.node ? "true" : undefined}
          onClick={(event) => follow(event, () => onFilter(next))}>
          <Icon aria-hidden="true" size={16} /> {counts[state] === 1 ? t("disk.mountCountOne", { count: counts[state], label }) : t("disk.mountCountMany", { count: counts[state], label })}
        </a>;
      })}
      {(route.node || route.state) && <a data-nav href={disksUrl(base, showAll)} onClick={(event) => follow(event, () => {
        onFilter(showAll);
        firstSummaryLink.current?.focus();
      })}>{t("disk.clearFilters")}</a>}
    </nav>
  );
}

type DisksProps = {
  route: DisksRoute; base: string; onFilter: (route: DisksRoute) => void; onOpen: (node: string, path: string) => void; onClose: () => void;
};

function DiskResults({ data, route, base, onFilter, onOpen, nodeAvailable }: Omit<DisksProps, "onClose"> & { data: DiskOverview; nodeAvailable: boolean }) {
  const { t } = useI18n();
  const { nodes, omittedNodes = 0 } = data;
  const shown = filterDisks(nodes, route);
  const hiddenFailures = route.node ? nodes.filter((node) => node.node !== route.node && node.error) : [];
  const omittedMounts = nodes.reduce((sum, node) => sum + (node.omittedMounts ?? 0), 0);
  const limits = [
    omittedNodes > 0 ? t("disk.nodesOmitted", { count: omittedNodes }) : "",
    omittedMounts > 0 ? t("disk.mountsOmitted", { count: omittedMounts }) : "",
  ].filter(Boolean);
  const incomplete = limits.length > 0 || nodes.some((node) => node.error);
  const empty = route.node && !nodeAvailable ? t("disk.nodeUnavailable")
    : route.state && !shown.some((node) => node.mounts.length) ? t("disk.noMatchingMounts")
    : shown.length ? null : t("disk.noDiskData");
  return <>
    <DiskSummary nodes={nodes} route={route} base={base} onFilter={onFilter} />
    {incomplete && <p className="muted disks-note">{[t("disk.incompleteResult"), ...limits].join(" ")}</p>}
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
  const { t } = useI18n();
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
          <h2 id="disks-title" className="view-title" tabIndex={-1} ref={heading}>{t("disk.title")}</h2>
          <label className="view-node"><span className="view-node-text">{t("disk.node")}</span>
            <select aria-label={t("disk.node")} value={route.node ?? ""} onChange={(event) => onFilter({ node: event.target.value || null, state: route.state })}>
              <option value="">{t("disk.allNodes")}</option>
              {route.node && !nodeAvailable && <option value={route.node}>{route.node}</option>}
              {nodes.map((node) => <option key={node.node} value={node.node}>{node.node}</option>)}
            </select>
          </label>
          <div className="fp-actions"><Tip label={t("disk.closeDisks")}><button type="button" aria-label={t("disk.closeDisks")} onClick={onClose}><X aria-hidden="true" /></button></Tip></div>
        </div>
      </header>
      <div className="view-body" role="region" aria-label={t("disk.overviewAria")} tabIndex={0}>
        {error && <p role="status">{data ? t("disk.refreshFailed") : diskErrorMessage(error)}</p>}
        {!data && !error && <p role="status">{t("disk.loadingOverview")}</p>}
        {data && <DiskResults data={data} route={route} base={base} onFilter={onFilter} onOpen={onOpen} nodeAvailable={nodeAvailable} />}
      </div>
    </section>
  );
}
