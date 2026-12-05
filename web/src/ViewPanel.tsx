import { lazy, Suspense, useEffect, useRef } from "react";
import { Activity, ExternalLink, Gauge, GripVertical, HardDrive, HeartPulse, Radio, X } from "lucide-react";
import { useNodes } from "./data";
import type { JobsSnapshot } from "./Jobs";
import { StatusDisk } from "./StatusDisk";
import { StatusEvents } from "./StatusEvents";
import { StatusJobsPanel } from "./StatusJobsPanel";
import { StatusNodes } from "./StatusNodes";
import { routeOfView, viewOfRoute } from "./statusRoute";
import { Tip } from "./Tooltip";
import type { Leaf, LeafView } from "./urlState";
import type { StorageView } from "./storageSunburst";
import "./status.css";
import "./viewPanel.css";

const StorageSunburst = lazy(() => import("./StorageSunburst").then((module) => ({ default: module.StorageSunburst })));

/** What each view panel is called, and its icon. Every account may open every view: each shows only the nodes, drives and folders that account may open. */
export const VIEWS = {
  storage: { title: "Storage", Icon: HardDrive },
  jobs: { title: "Job status", Icon: Activity },
  nodes: { title: "Node health", Icon: HeartPulse },
  events: { title: "Live events", Icon: Radio },
  disk: { title: "Disk pressure", Icon: Gauge },
} as const satisfies Record<LeafView["kind"], { title: string; Icon: typeof HardDrive }>;

const NO_JOBS_YET: JobsSnapshot = { jobs: {}, ops: [], compares: [], uploads: [], stale: new Set(), loading: true };

/** the order of the sidebar buttons */
export const VIEW_ORDER = ["storage", "jobs", "disk", "nodes", "events"] as const satisfies readonly LeafView["kind"][];

type Props = {
  leaf: Leaf & { view: LeafView };
  active: boolean;
  /** raised each time the panel is opened from a button or key: focus moves into the panel (0: never asked, as when restored from the address) */
  focusKey: number;
  onFocus: () => void;
  onPatch: (view: LeafView) => void;
  /** a folder of a storage group: opened in a file panel next to this one */
  onOpenFolder: (node: string, path: string) => void;
  onShare: (node: string) => void;
  onClose: () => void;
  /** the app's one jobs tray polls for this panel (no second poll): its latest snapshot */
  jobsSnapshot?: JobsSnapshot;
  onSwitch: (dir: 1 | -1) => boolean;
  onDock?: (key: string) => boolean;
  dragProps?: React.HTMLAttributes<HTMLElement>;
  /** open this panel in a new browser window (absent when it is the only panel) */
  onPopOut?: () => void;
};

/**
 * A status view as a panel of the app: it splits, docks and closes like a file panel, takes the keyboard focus, and its node and options
 * are part of the address. The sections are the ones the old status page showed; each reads and gives back a status route.
 */
export function ViewPanel({ leaf, active, focusKey, onFocus, onPatch, onOpenFolder, onShare, onClose, jobsSnapshot, onSwitch, onDock, dragProps, onPopOut }: Props) {
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { nodes, error } = useNodes();
  const view = leaf.view;
  const { title, Icon } = VIEWS[view.kind];
  const devices = nodes?.filter((node) => node.kind !== "source");
  const selected = devices?.find((node) => node.name === view.node);
  const missing = !!devices && !!view.node && !selected;
  const waitingForNode = !!view.node && devices === undefined;
  useEffect(() => {
    if (focusKey > 0) heading.current?.focus({ preventScroll: true });
  }, [focusKey]);
  const body = () => {
    if (view.kind === "storage") {
      const shown: StorageView = { mode: view.mode, node: view.node, selected: view.slice };
      return (
        <>
          <p className="view-lede">Storage, read and write pressure{view.node ? ` on ${view.node}` : ""}. Your account sees only the nodes and folders it may open.</p>
          <Suspense fallback={<p className="storage-message" role="status">Loading storage data…</p>}>
            <StorageSunburst view={shown} openFolder={onOpenFolder}
              update={(patch) => onPatch({ ...view, ...(patch.mode ? { mode: patch.mode } : {}), ...("selected" in patch ? { slice: patch.selected ?? null } : {}) })} />
          </Suspense>
        </>
      );
    }
    if (error) return <p className="status-message" role="status">The node list is unavailable.</p>;
    if (devices && devices.length === 0 && view.kind !== "jobs") return <p className="status-message" role="status">Your account may not open any node, so there is nothing to show.</p>;
    if (missing) return <p className="status-message" role="status">This node is unavailable to your account.</p>;
    if (waitingForNode) return <p className="status-message" role="status">Loading node…</p>;
    const route = routeOfView(view);
    const navigate = (next: typeof route) => onPatch(viewOfRoute(next));
    if (view.kind === "jobs") return <StatusJobsPanel snapshot={jobsSnapshot ?? NO_JOBS_YET} route={route} navigate={navigate} />;
    if (view.kind === "nodes") return <StatusNodes node={view.node} onShare={onShare} />;
    if (view.kind === "events") return <StatusEvents key={view.node ?? ""} route={route} navigate={navigate} />;
    return <StatusDisk route={route} navigate={navigate} />;
  };
  return (
    <section
      ref={section}
      data-fp={leaf.id}
      data-view={view.kind}
      tabIndex={-1}
      aria-labelledby={`${leaf.id}-title`}
      className={"fp view-panel" + (active ? " active" : "")}
      onMouseDown={(e) => {
        onFocus();
        if (!(e.target as Element).closest("input,button,select,textarea,a,[role=button]")) section.current?.focus({ preventScroll: true });
      }}
      onKeyDown={(e) => {
        if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.key.startsWith("Arrow") && onDock) {
          if (onDock(e.key)) e.preventDefault();
        } else if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && (e.key === "PageDown" || e.key === "PageUp")) {
          if (onSwitch(e.key === "PageDown" ? 1 : -1)) e.preventDefault();
        }
      }}
    >
      <header className="fp-bar view-bar">
        <div className="fp-row">
          <Tip label="Drag to move this panel, or use Alt+Shift+Arrow keys" shortcut="Alt+Shift+Arrows">
            <div
              className="fp-grip"
              role="button"
              tabIndex={0}
              aria-label="Move panel: drag, or press Alt+Shift with an arrow key"
              aria-keyshortcuts="Alt+Shift+ArrowLeft Alt+Shift+ArrowRight Alt+Shift+ArrowUp Alt+Shift+ArrowDown"
              {...dragProps}
            ><GripVertical aria-hidden="true" /></div>
          </Tip>
          <Icon className="view-icon" size={18} aria-hidden="true" />
          <h2 id={`${leaf.id}-title`} className="view-title" tabIndex={-1} ref={heading}>{title}</h2>
          <label className="view-node"><span className="view-node-text">Node</span>
            <select aria-label="Node" value={view.node ?? ""} onChange={(e) => onPatch(view.kind === "storage" ? { ...view, node: e.target.value || null, slice: null } : { kind: view.kind, node: e.target.value || null } as LeafView)}>
              <option value="">All nodes</option>
              {view.node && !selected && <option value={view.node}>{view.node}{devices ? " (unavailable)" : ""}</option>}
              {devices?.map((node) => <option value={node.name} key={node.name}>{node.name}{node.online ? "" : " (offline)"}</option>)}
            </select>
          </label>
          <div className="fp-actions">
            {onPopOut && <Tip label="Pop out to new window"><button type="button" aria-label="Pop out to new window" onClick={onPopOut}><ExternalLink /></button></Tip>}
            <Tip label={`Close ${title.toLowerCase()}`}><button type="button" aria-label={`Close the ${title.toLowerCase()} view`} onClick={onClose}><X /></button></Tip>
          </div>
        </div>
      </header>
      <div className="view-body status-page" role="region" aria-label={`${title} content`} tabIndex={0}>
        <div className="status-wrap">{body()}</div>
      </div>
    </section>
  );
}
