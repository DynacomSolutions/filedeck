import { Message } from "./Message";
import useSWR from "swr";
import type { HubNodeStatus, NodeStatus } from "../../server/src/node-status-types.ts";
import { BACKGROUND_HEADER } from "./api";
import { formatNumber, t as translate, useI18n, type MessageKey } from "./i18n";
import { JOBS_IDLE_POLL_MS } from "./jobPoll";
import { StatusTime } from "./StatusJobsPanel";

async function getStatus(url: string): Promise<{ nodes: HubNodeStatus[] }> {
  const response = await fetch(url, { headers: BACKGROUND_HEADER, signal: AbortSignal.timeout(JOBS_IDLE_POLL_MS) });
  if (!response.ok) throw new Error(translate("st.nodeStatusUnavailable", { status: response.status }));
  return response.json();
}

const rootStateKey: Record<"missing" | "partial" | "stale" | "current" | "unknown", MessageKey> = {
  missing: "st.rootMissing",
  partial: "st.rootPartial",
  stale: "disk.stale",
  current: "st.rootCurrent",
  unknown: "disk.unavailable",
};

export function coveredMountCount(watcher: { covered?: number; coverage: { state: "watched" | "unwatched" | "unknown" }[] }): number {
  return typeof watcher.covered === "number" ? watcher.covered : watcher.coverage.filter((mount) => mount.state === "watched").length;
}

type Card = { status: NodeStatus };

/** Size scans: the roots the size store holds, and how fresh each is. Shown in the Storage view. */
export function NodeScans({ status }: Card) {
  const { t } = useI18n();
  const { roots, sizeStore } = status;
  // the roots and mounts the account has no access to are one entry for each list ("No access"): they are not counted
  const own = roots.filter((root) => !root.restricted);
  const scanned = own.filter((root) => root.scannedAt !== null);
  const full = own.filter((root) => root.fullScan).length;
  const lastScan = Math.max(0, ...scanned.map((root) => root.scannedAt ?? 0));
  const noAccess = t("st.noAccessTooltip");
  return (
    <section className="status-card">
      <h3>{t("st.sizeScans")}</h3>
      <dl className="status-facts">
        <div><dt>{t("st.firstFullScan")}</dt><dd>{full === own.length ? t("st.allRootsComplete") : t("st.rootsScannedCount", { full, total: own.length })}</dd></div>
        <div><dt>{t("st.latestScan")}</dt><dd><StatusTime at={lastScan || null} /></dd></div>
        <div><dt>{t("st.sizeStore")}</dt><dd>{sizeStore.damaged ? t("st.damaged") : sizeStore.available ? t("st.available") : t("disk.unavailable")}</dd></div>
      </dl>
      <ul className="status-paths" aria-label={t("st.scanRootsAria")}>
        {roots.map((root) => root.restricted
          ? <li key="restricted" title={noAccess}><strong>{t("st.noAccess")}</strong><div>{noAccess}</div></li>
          : <li key={root.path}><code>{root.path}</code><div>{t(rootStateKey[root.state])}{root.scannedAt !== null && <> · <StatusTime at={root.scannedAt} /></>}</div></li>)}
      </ul>
    </section>
  );
}

/** Watcher: what the node watches for changes. Shown in the Live events view. */
export function NodeWatcher({ status }: Card) {
  const { t } = useI18n();
  const { watcher, journal, roots } = status;
  const hidden = roots.some((root) => root.restricted) || watcher.coverage.some((mount) => mount.restricted);
  const watched = watcher.coverage.filter((mount) => mount.state === "watched");
  const covered = coveredMountCount(watcher);
  const unwatched = [...new Set([...watcher.unwatchedPaths, ...watcher.coverage.filter((mount) => mount.state === "unwatched").map((mount) => mount.path)])];
  const uncertain = watcher.coverage.filter((mount) => mount.state === "unknown" && !mount.restricted);
  return (
    <section className="status-card">
      <h3>{t("st.watcher")}</h3>
      <dl className="status-facts">
        <div><dt>{watcher.kind === "fanotify" ? t("st.fanotify") : t("st.nativeWatcher")}</dt><dd>{watcher.running ? watcher.ready ? t("disk.on") : t("st.startingOrDegraded") : t("disk.off")}</dd></div>
        <div><dt>{t("st.coveredMounts")}</dt><dd>{t("st.countOf", { count: watcher.running ? covered : 0, total: Math.max(watcher.mounts, watcher.coverage.length) })}</dd></div>
        <div><dt>{t("st.unwatchedMountsLabel")}</dt><dd>{Math.max(watcher.unwatched, unwatched.length)}</dd></div>
        <div><dt>{t("st.excludedMounts")}</dt><dd>{watcher.excluded}</dd></div>
        <div><dt>{t("st.pendingRecon")}</dt><dd>{formatNumber(watcher.backlog)}</dd></div>
        <div><dt>{t("st.overflows")}</dt><dd>{formatNumber(journal.overflows)}</dd></div>
        <div><dt>{t("st.lostEvents")}</dt><dd>{formatNumber(watcher.lostEvents)}</dd></div>
        <div><dt>{t("st.unresolvedEvents")}</dt><dd>{watcher.unresolved !== undefined && watcher.unresolved !== null ? formatNumber(watcher.unresolved) : t("disk.unavailable")}</dd></div>
      </dl>
      {watched.length > 0 && <p>{t("st.coveredList", { paths: watched.map((mount) => mount.path).join(", ") })}</p>}
      {unwatched.length > 0 && <p>{t("st.unwatchedList", { paths: unwatched.join(", ") })}</p>}
      {uncertain.length > 0 && <p>{t("st.coverageUnknownList", { paths: uncertain.map((mount) => mount.path).join(", ") })}</p>}
      {hidden && <p>{t("st.noAccess")} · {t("st.noAccessTooltip")}</p>}
    </section>
  );
}

/** Event journal: the stream that feeds Live events. Shown in the Live events view. */
export function NodeJournal({ status }: Card) {
  const { t } = useI18n();
  const { journal } = status;
  return (
    <section className="status-card">
      <h3>{t("st.eventJournal")}</h3>
      <dl className="status-facts">
        <div><dt>{t("st.stream")}</dt><dd>{journal.serving ? t("st.available") : t("disk.unavailable")}</dd></div>
        <div><dt>{t("st.epoch")}</dt><dd><code>{journal.epoch ?? t("disk.unavailable")}</code></dd></div>
        <div><dt>{t("st.oldestCursor")}</dt><dd><code>{journal.oldestCursor ?? t("disk.unavailable")}</code></dd></div>
        <div><dt>{t("st.newestCursor")}</dt><dd><code>{journal.newestCursor ?? t("disk.unavailable")}</code></dd></div>
        <div><dt>{t("st.subscribers")}</dt><dd>{Object.values(journal.subscribers).reduce((total, n) => total + n, 0)}</dd></div>
        <div><dt>{t("st.deliveryLag")}</dt><dd>{journal.lagMs} ms</dd></div>
        <div><dt>{t("st.droppedReaders")}</dt><dd>{journal.dropped}</dd></div>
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
  const { t } = useI18n();
  const { entry, error, isLoading, hasData } = useNodeStatus(node);
  return (
    <section className="status-node" aria-label={t("st.healthOnAria", { label, node })}>
      {isLoading && <p role="status">{t("st.loadingLabel", { label: label.toLowerCase() })}</p>}
      {error && <Message kind="error">{error.message}{hasData && t("st.showingLastData")}</Message>}
      {hasData && !entry && <Message>{t("st.noAccessibleNodes")}</Message>}
      {entry?.state === "available" && <>
        <p className="status-subtitle">{t("st.updated")}<StatusTime at={entry.status.sampledAt} /></p>
        <div className="status-node-grid">
          {sections.includes("scans") && <NodeScans status={entry.status} />}
          {sections.includes("watcher") && <NodeWatcher status={entry.status} />}
          {sections.includes("journal") && <NodeJournal status={entry.status} />}
        </div>
      </>}
      {entry && entry.state !== "available" && <Message>{entry.state === "unsupported" ? t("st.agentNoHealth") : entry.reason ?? t("st.nodeHealthUnavailable")}</Message>}
    </section>
  );
}

/** The health of a node (every item of the old Node health view): the content of the Health tab of a node's info panel. */
export function NodeHealth({ node }: { node: string }) {
  const { t } = useI18n();
  return <NodeStatusCards node={node} sections={["scans", "watcher", "journal"]} label={t("st.healthOf", { node })} />;
}
