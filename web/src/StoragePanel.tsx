import { lazy, Suspense, useEffect, useRef } from "react";
import { GripVertical, HardDrive, X } from "lucide-react";
import { useNodes } from "./data";
import { Tip } from "./Tooltip";
import type { Leaf, LeafView } from "./urlState";
import type { StorageView } from "./storageSunburst";
import "./storagePanel.css";

const StorageSunburst = lazy(() => import("./StorageSunburst").then((module) => ({ default: module.StorageSunburst })));

type Props = {
  leaf: Leaf & { view: LeafView };
  active: boolean;
  /** raised each time the panel is opened from a button or key: focus moves into the panel (0: never asked, as when restored from the address) */
  focusKey: number;
  onFocus: () => void;
  onPatch: (view: LeafView) => void;
  /** a folder of a group: opened in a file panel next to this one */
  onOpenFolder: (node: string, path: string) => void;
  onClose: () => void;
  onSwitch: (dir: 1 | -1) => boolean;
  onDock?: (key: string) => boolean;
  dragProps?: React.HTMLAttributes<HTMLElement>;
};

/** The storage sunburst as a panel of the app: it splits, docks and closes like a file panel, and its state is part of the address. */
export function StoragePanel({ leaf, active, focusKey, onFocus, onPatch, onOpenFolder, onClose, onSwitch, onDock, dragProps }: Props) {
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { nodes } = useNodes();
  const view = leaf.view;
  const devices = nodes?.filter((node) => node.kind !== "source");
  const shown: StorageView = { mode: view.mode, node: view.node, selected: view.slice };
  useEffect(() => {
    if (focusKey > 0) heading.current?.focus({ preventScroll: true });
  }, [focusKey]);
  return (
    <section
      ref={section}
      data-fp={leaf.id}
      data-view="storage"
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
          <HardDrive className="view-icon" size={18} aria-hidden="true" />
          <h2 id={`${leaf.id}-title`} className="view-title" tabIndex={-1} ref={heading}>Storage</h2>
          <label className="view-node"><span className="view-node-text">Node</span>
            <select aria-label="Node" value={view.node ?? ""} onChange={(e) => onPatch({ ...view, node: e.target.value || null, slice: null })}>
              <option value="">All nodes</option>
              {view.node && !devices?.some((node) => node.name === view.node) && <option value={view.node}>{view.node}{devices ? " (unavailable)" : ""}</option>}
              {devices?.map((node) => <option value={node.name} key={node.name}>{node.name}{node.online ? "" : " (offline)"}</option>)}
            </select>
          </label>
          <div className="fp-actions">
            <Tip label="Close the storage view"><button type="button" aria-label="Close the storage view" onClick={onClose}><X /></button></Tip>
          </div>
        </div>
      </header>
      <div className="view-body">
        <p className="view-lede">Storage, read and write pressure{view.node ? ` on ${view.node}` : ""}. Your account sees only the nodes and folders it may open.</p>
        <Suspense fallback={<p className="storage-message" role="status">Loading storage data…</p>}>
          <StorageSunburst view={shown} openFolder={onOpenFolder}
            update={(patch) => onPatch({ ...view, ...(patch.mode ? { mode: patch.mode } : {}), ...("selected" in patch ? { slice: patch.selected ?? null } : {}) })} />
        </Suspense>
      </div>
    </section>
  );
}
