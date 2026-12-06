import { ViewLede } from "./TechnicalGlossary";
import { Message } from "./Message";
import useSWR from "swr";
import type { HubNodeStatus, NodeStatus } from "../../server/src/node-status-types.ts";
import { BACKGROUND_HEADER } from "./api";
import { JOBS_IDLE_POLL_MS } from "./jobPoll";
import { StatusTime } from "./StatusJobsPanel";

async function getStatus(url: string): Promise<{ nodes: HubNodeStatus[] }> {
  const response = await fetch(url, { headers: BACKGROUND_HEADER, signal: AbortSignal.timeout(JOBS_IDLE_POLL_MS) });
  if (!response.ok) throw new Error(`Node status is unavailable (HTTP ${response.status}).`);
  return response.json();
}

const rootState = { missing: "Not stored yet", partial: "Partial scan", stale: "Stale", current: "Current", unknown: "Unavailable" };

export function coveredMountCount(watcher: { covered?: number; coverage: { state: "watched" | "unwatched" | "unknown" }[] }): number {
  return typeof watcher.covered === "number" ? watcher.covered : watcher.coverage.filter((mount) => mount.state === "watched").length;
}

const noAccess = "You do not have access to this";

type Card = { status: NodeStatus };

/** Size scans: the roots the size store holds, and how fresh each is. Shown in the Storage view. */
export function NodeScans({ status }: Card) {
  const { roots, sizeStore } = status;
  // the roots and mounts the account has no access to are one entry for each list ("No access"): they are not counted
  const own = roots.filter((root) => !root.restricted);
  const scanned = own.filter((root) => root.scannedAt !== null);
  const full = own.filter((root) => root.fullScan).length;
  const lastScan = Math.max(0, ...scanned.map((root) => root.scannedAt ?? 0));
  return (
    <section className="status-card" aria-label="Size scans">
      <h3>Size scans</h3>
      <dl className="status-facts">
        <div><dt>First full scan</dt><dd>{full === own.length ? "Complete for all listed roots" : `${full} of ${own.length} roots fully scanned`}</dd></div>
        <div><dt>Latest scan or refresh</dt><dd><StatusTime at={lastScan || null} /></dd></div>
        <div><dt>Size store</dt><dd>{sizeStore.damaged ? "Damaged" : sizeStore.available ? "Available" : "Unavailable"}</dd></div>
      </dl>
      <ul className="status-paths" aria-label="Scan roots">
        {roots.map((root) => root.restricted
          ? <li key="restricted" title={noAccess}><strong>No access</strong><div>{noAccess}</div></li>
          : <li key={root.path}><code>{root.path}</code><div>{rootState[root.state]}{root.scannedAt !== null && <> · <StatusTime at={root.scannedAt} /></>}</div></li>)}
      </ul>
    </section>
  );
}

/** Watcher: what the node watches for changes. Shown in the Live events view. */
export function NodeWatcher({ status }: Card) {
  const { watcher, journal, roots } = status;
  const hidden = roots.some((root) => root.restricted) || watcher.coverage.some((mount) => mount.restricted);
  const watched = watcher.coverage.filter((mount) => mount.state === "watched");
  const covered = coveredMountCount(watcher);
  const unwatched = [...new Set([...watcher.unwatchedPaths, ...watcher.coverage.filter((mount) => mount.state === "unwatched").map((mount) => mount.path)])];
  const uncertain = watcher.coverage.filter((mount) => mount.state === "unknown" && !mount.restricted);
  return (
    <section className="status-card" aria-label="Watcher">
      <h3>Watcher</h3>
      <dl className="status-facts">
        <div><dt>{watcher.kind === "fanotify" ? "Fanotify" : "Native watcher"}</dt><dd>{watcher.running ? watcher.ready ? "On" : "Starting or degraded" : "Off"}</dd></div>
        <div><dt>Covered mounts</dt><dd>{watcher.running ? covered : 0} of {Math.max(watcher.mounts, watcher.coverage.length)}</dd></div>
        <div><dt>Unwatched mounts</dt><dd>{Math.max(watcher.unwatched, unwatched.length)}</dd></div>
        <div><dt>Excluded mounts</dt><dd>{watcher.excluded}</dd></div>
        <div><dt>Pending reconciliation</dt><dd>{watcher.backlog.toLocaleString()}</dd></div>
        <div><dt>Overflows</dt><dd>{journal.overflows.toLocaleString()}</dd></div>
        <div><dt>Lost events</dt><dd>{watcher.lostEvents.toLocaleString()}</dd></div>
        <div><dt>Unresolved events</dt><dd>{watcher.unresolved?.toLocaleString() ?? "Unavailable"}</dd></div>
      </dl>
      {watched.length > 0 && <p>Covered · {watched.map((mount) => mount.path).join(", ")}</p>}
      {unwatched.length > 0 && <p>Unwatched · {unwatched.join(", ")}</p>}
      {uncertain.length > 0 && <p>Coverage unknown · {uncertain.map((mount) => mount.path).join(", ")}</p>}
      {hidden && <p>No access · {noAccess}</p>}
    </section>
  );
}

/** Event journal: the stream that feeds Live events. Shown in the Live events view. */
export function NodeJournal({ status }: Card) {
  const { journal } = status;
  return (
    <section className="status-card" aria-label="Event journal">
      <h3>Event journal</h3>
      <dl className="status-facts">
        <div><dt>Stream</dt><dd>{journal.serving ? "Available" : "Unavailable"}</dd></div>
        <div><dt>Epoch</dt><dd><code>{journal.epoch ?? "Unavailable"}</code></dd></div>
        <div><dt>Oldest cursor</dt><dd><code>{journal.oldestCursor ?? "Unavailable"}</code></dd></div>
        <div><dt>Newest cursor</dt><dd><code>{journal.newestCursor ?? "Unavailable"}</code></dd></div>
        <div><dt>Subscribers</dt><dd>{Object.values(journal.subscribers).reduce((total, n) => total + n, 0)}</dd></div>
        <div><dt>Delivery lag</dt><dd>{journal.lagMs} ms</dd></div>
        <div><dt>Dropped readers</dt><dd>{journal.dropped}</dd></div>
      </dl>
    </section>
  );
}

/** The status of one node, as the hub reports it (polled while a view that shows it is open). */
export function useNodeStatus(node: string) {
  const url = "/api/status?" + new URLSearchParams({ node });
  const { data, error, isLoading } = useSWR(url, getStatus, {
    refreshInterval: JOBS_IDLE_POLL_MS, revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false,
  });
  const entry = data?.nodes.find((candidate) => candidate.node === node);
  return { entry, error, isLoading, hasData: !!data };
}

type NodeSection = "scans" | "watcher" | "journal";

/** Some cards of one node's status, with the messages for a node that does not answer. `lead` is shown above them. */
export function NodeStatusCards({ node, sections, label }: { node: string; sections: readonly NodeSection[]; label: string }) {
  const { entry, error, isLoading, hasData } = useNodeStatus(node);
  return (
    <section className="status-node" aria-label={label}>
      {isLoading && <p role="status">Loading {label.toLowerCase()}…</p>}
      {error && <Message kind="error">{error.message}{hasData && " Showing the last available data."}</Message>}
      {hasData && !entry && <Message>No accessible nodes.</Message>}
      {entry?.state === "available" && <>
        <p className="status-subtitle">Updated <StatusTime at={entry.status.sampledAt} /></p>
        <div className="status-node-grid">
          {sections.includes("scans") && <NodeScans status={entry.status} />}
          {sections.includes("watcher") && <NodeWatcher status={entry.status} />}
          {sections.includes("journal") && <NodeJournal status={entry.status} />}
        </div>
      </>}
      {entry && entry.state !== "available" && <Message>{entry.state === "unsupported" ? "This agent does not provide node health yet." : entry.reason ?? "Node health is unavailable."}</Message>}
    </section>
  );
}

/** The health of a node (every item of the old Node health view): the content of the Health tab of a node's info panel. */
export function NodeHealth({ node }: { node: string }) {
  return (
    <>
      <ViewLede>Check size scans, the watcher and the event journal on this node.</ViewLede>
      <NodeStatusCards node={node} sections={["scans", "watcher", "journal"]} label="Node health" />
    </>
  );
}
