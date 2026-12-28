import { Abbreviation } from "./TechnicalGlossary";
import { Message, type MessageKind, type ReportMessage } from "./Message";
import { ErrorBoundary } from "./ErrorBoundary";
import { brand } from "./brand";
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import useSWRImmutable from "swr/immutable";
import { useSWRConfig } from "swr";
import { Group, Panel, Separator } from "react-resizable-panels";
import { api, DOT_NODE_UNAVAILABLE, isDotNode, onJobStarted, supportsDotNodeRoutes, type Entry, type NodeInfo } from "./api";
import { FilePanel } from "./FilePanel";
import { DEFAULT_UI, decodeState, encodeState, splitWorkspacePath, workspaceUrl, folderLeaves, isSyncPreviewReady, leaves, maxId, withView, viewCloseTarget, viewHistoryAction, viewIdentity, type FolderState, type Leaf, type LeafView, type SyncState, type Tree, type TrashState } from "./urlState";
import { comparePairs, isMultiPanel, panelsAfterClick, pruneMissing, togglePanelSelection, type ClickKind } from "./panelSelection";
import { panelGhost } from "./panelGhost";
import type { FileRef } from "./EditorViews";
import { VIEWS, VIEW_ORDER, ViewPanel } from "./ViewPanel";

// Monaco (several MB) lives in its own chunks, fetched on first use.
const AccountsView = lazy(() => import("./AccountsView").then((m) => ({ default: m.AccountsView })));
const DiffViewer = lazy(() => import("./EditorViews").then((m) => ({ default: m.DiffViewer })));
import { JobsTray, type JobsInfo, type JobsSnapshot } from "./Jobs";
import { FolderJobsProvider } from "./FolderJobs";
import { useNodes } from "./data";
import { SideTree, type How, type NodesState } from "./SidebarTree";
import { useTheme } from "./ThemeMenu";
import { ShortcutHelp } from "./Shortcuts";
import { TrashBrowser } from "./Trash";
import { SettingsView } from "./SettingsView";
import { CompareCtx, type CompareCtl } from "./compareCtx";
const CompareSession = lazy(() => import("./Compare").then((m) => ({ default: m.CompareSession })));
const CompareInfo = lazy(() => import("./Compare").then((m) => ({ default: m.CompareInfo })));
const SyncDialog = lazy(() => import("./Compare").then((m) => ({ default: m.SyncDialog })));
import { SelectionBar, type SelRef } from "./Selection";
import { GitCompareArrows, Keyboard, X } from "lucide-react";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { Tip } from "./Tooltip";
import { PHONE_QUERY, usePhone } from "./viewport";
import { PANEL_MIME, dockPanel, insertLeaf, keyDock, minWorkspaceWidth, pickZone, type DropZone } from "./dock";
import { PendingTabs, WINDOW_ID, dragEndPoint, isTabDrag, openTabChannel, popupFeatures, readTab, releasedOutside, sourceRemoval, tearOffUrl, writeTab, type Point, type TabPayload } from "./windowTabs";
import * as Ic from "lucide-react";
import { AccountMenu } from "./AccountMenu";
import { AsRootBanner, useAsRoot } from "./AsRootBanner";
import { ViewAsBanner } from "./ViewAsBanner";
import { setViewAs, useViewAs, type ViewAsTarget } from "./viewAs";
import type { Account } from "./auth";
import { openPath } from "./nodeHome";
import { connectionPanelFromPath, connectionPanelPath, deviceFromPath, devicePath, splitConnectionPath, type ConnectionPanelRoute } from "./connectionShare";
import "./connectionPanel.css";
import { DisksPanel } from "./DisksPanel";
import { DISKS_ROUTE, disksUrl, parseDisksRoute, type DisksRoute } from "./disks";
import { LanguageSwitcher } from "./LanguageSwitcher";
import { t as translate, useT, type MessageKey } from "./i18n";

const ConnectionPanel = lazy(() => import("./ConnectionPanel").then((m) => ({ default: m.ConnectionPanel })));

/** Wraps a panel as a drop target: while another panel is dragged, shows where it would dock (edge = split there, centre = swap places). */
function DockSlot({ id, dragging, onDock, onDockTab, children }: { id: string; dragging: string | null; onDock: (src: string, target: string, zone: DropZone) => void; onDockTab: (tab: TabPayload, target: string, zone: DropZone) => void; children: React.ReactNode }) {
  const [zone, setZone] = useState<DropZone | null>(null);
  const foreign = dragging !== null && dragging !== id;
  // a panel dragged from another FileDeck window: this window started no drag, yet the drag carries a panel
  const crossing = (e: React.DragEvent) => dragging === null && isTabDrag(e.dataTransfer);
  const pick = (e: React.DragEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return pickZone((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
  };
  return (
    <div
      className={"dock-slot" + (dragging === id ? " dock-src" : "")}
      data-dock-slot={id}
      onDragOver={(e) => {
        if (!(foreign && e.dataTransfer.types.includes(PANEL_MIME)) && !crossing(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setZone(pick(e));
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setZone(null);
      }}
      onDrop={(e) => {
        const cross = crossing(e);
        if (!(foreign && e.dataTransfer.types.includes(PANEL_MIME)) && !cross) return;
        e.preventDefault();
        const z = pick(e);
        setZone(null);
        if (cross) {
          const tab = readTab(e.dataTransfer);
          if (tab) onDockTab(tab, id, z);
          return;
        }
        const src = e.dataTransfer.getData(PANEL_MIME);
        if (src) onDock(src, id, z);
      }}
    >
      {children}
      {(foreign || dragging === null) && zone && <div className={"dock-drop dock-drop-" + zone} aria-hidden="true" />}
    </div>
  );
}

// Restored from the URL before first render so panel ids keep matching.
const workspacePath = splitWorkspacePath(window.location.pathname);
const deployment = splitConnectionPath(workspacePath?.basePath ?? window.location.pathname);
const initialDevice = deviceFromPath(deployment.routePath);
const needsDotRoute = initialDevice !== null && isDotNode(initialDevice);
const urlState = decodeState(deployment.routePath === DISKS_ROUTE ? (history.state as HState | null)?.diskWorkspace ?? "" : window.location.search, window.location.pathname);
const initialState = initialDevice && urlState && !folderLeaves(urlState.tree).some((panel) => panel.node === initialDevice) ? null : urlState;
let seq = initialState ? maxId(initialState.tree) + 1 : 1;
const id = () => `p${seq++}`;
const leaf = (node: string, path = "/"): Leaf => ({ kind: "leaf", id: id(), node, path });

const mapTree = (t: Tree, fn: (l: Leaf) => Tree | null): Tree | null => {
  if (t.kind === "leaf") return fn(t);
  const children = t.children.map((c) => mapTree(c, fn)).filter((c): c is Tree => c !== null);
  if (children.length === 0) return null;
  if (children.length === 1) return children[0] as Tree;
  return { ...t, children };
};
/** every panel, views too: a file panel may be closed as long as another panel (a view) stays, so a layout can hold only views */
const count = (t: Tree): number => leaves(t).length;

interface HState {
  idx: number;
  /** panel whose navigation created this entry ("init" for the first) */
  panel: string;
  /** every panel's node/path right after that navigation */
  paths: Record<string, { node: string; path: string }>;
  /** this entry represents an app view opened through URL navigation */
  view?: boolean;
  route?: string;
  /** first history index for the current view, so Close can leave in-view folder entries */
  routeStart?: number;
  /** The file workspace can be restored while the URL names the Disks panel. */
  diskWorkspace?: string;
}
const pathsOf = (t: Tree) => Object.fromEntries(leaves(t).map((l) => [l.id, { node: l.node, path: l.path }]));

/**
 * The URL always reflects the full app state. A folder change in a panel pushes a
 * history entry tagged with that panel; everything else (layout, sizes, selection,
 * preview, editor) replaces the current entry. Back/forward only walks the entries
 * made by the focused panel and restores that panel's own folder.
 */
function useUrlHistory(tree: Tree | null, active: string, diff: { left: FileRef; right: FileRef } | null, folder: FolderState | null, trash: TrashState | null, panelSel: string[], settings: boolean, help: boolean, sync: SyncState | null, setTree: React.Dispatch<React.SetStateAction<Tree | null>>, setRoutineStatus: (text: string) => void, restoreRoute: (state: NonNullable<ReturnType<typeof decodeState>>) => void, replaceOnClose: React.MutableRefObject<boolean>, replaceNav: React.MutableRefObject<boolean>, closeAtRoot: React.MutableRefObject<{ root: number; fallback: () => void } | null>, connectionPanel: ConnectionPanelRoute | null, setConnectionPanel: (route: ConnectionPanelRoute | null) => void, disks: DisksRoute | null, setDisks: (route: DisksRoute | null) => void, disksButton: React.RefObject<HTMLButtonElement | null>) {
  const cur = useRef<HState | null>((history.state as HState | null) && typeof (history.state as HState).idx === "number" ? (history.state as HState) : null);
  const prev = useRef<Record<string, { node: string; path: string }> | null>(null);
  const fromPop = useRef(false);
  const prevRoute = useRef<string | null>(null);
  const latest = useRef({ active, url: "", paths: {} as HState["paths"] });
  latest.current.active = active;

  useEffect(() => {
    const paths = tree ? pathsOf(tree) : {};
    const route = { ...(diff ? { diff } : {}), ...(folder ? { folder } : {}), ...(trash ? { trash } : {}), ...(settings ? { settings: true } : {}), ...(help ? { help: true } : {}), ...(sync ? { sync } : {}) };
    // Keep the history identity separate from its serialised contents. Choosing
    // another PR file or trash volume updates this view in place, while moving
    // between Settings, Trash, a diff, and a sync plan creates a real entry.
    const panelPath = connectionPanel ? connectionPanelPath(connectionPanel) : disks ? DISKS_ROUTE : "";
    const routeKey = viewIdentity(route) + panelPath;
    const device = initialDevice && (!tree || folderLeaves(tree).some((panel) => panel.node === initialDevice)) ? devicePath(initialDevice) : "";
    const state = tree ? { tree, active, ...route, ...(panelSel.length ? { panelSel } : {}) } : null;
    const diskEntry = disks && !connectionPanel ? { diskWorkspace: state ? encodeState(state) : "" } : {};
    const url = (disks && !connectionPanel ? disksUrl(deployment.basePath, disks)
      : panelPath ? deployment.basePath + panelPath + (state ? encodeState(state) : "")
        : state ? workspaceUrl(state, deployment.basePath + device)
          : deployment.basePath + (device || "/")) + window.location.hash;
    latest.current.url = url;
    latest.current.paths = paths;
    let changed: string | undefined;
    if (prev.current && !fromPop.current) changed = Object.keys(paths).find((k) => prev.current![k] && (prev.current![k]!.node !== paths[k]!.node || prev.current![k]!.path !== paths[k]!.path));
    prev.current = paths;
    const restoring = fromPop.current;
    fromPop.current = false;
    const replaceThisNav = replaceNav.current;
    replaceNav.current = false;
    const routeAction = restoring ? "none" : viewHistoryAction(prevRoute.current, routeKey, replaceOnClose.current);
    const routeChanged = prevRoute.current !== null && routeAction !== "none";
    prevRoute.current = routeKey;
    try {
      if (routeChanged && routeAction === "replace") {
        replaceOnClose.current = false;
        const old = cur.current;
        const st: HState = { ...diskEntry, idx: old?.idx ?? 0, panel: old?.panel ?? active, paths, view: !!routeKey, route: routeKey };
        history.replaceState(st, "", url);
        cur.current = st;
        return;
      }
      if (((changed && !replaceThisNav) || (routeChanged && routeAction === "push")) && cur.current) {
        const idx = cur.current.idx + 1;
        const st: HState = { ...diskEntry, idx, panel: changed ?? active, paths, view: !!routeKey, route: routeKey, ...(routeKey ? { routeStart: routeChanged ? idx : cur.current.routeStart ?? cur.current.idx } : {}) };
        history.pushState(st, "", url);
        cur.current = st;
      } else {
        const old = cur.current;
        const keep = old && !replaceThisNav ? Object.fromEntries(Object.entries(old.paths).filter(([k]) => k in paths)) : {};
        const idx = old?.idx ?? 0;
        const st: HState = { ...diskEntry, idx, panel: old?.panel ?? "init", paths: { ...paths, ...keep }, view: !!routeKey, route: routeKey, ...(routeKey ? { routeStart: old?.routeStart ?? old?.idx ?? 0 } : {}) };
        history.replaceState(st, "", url);
        cur.current = st;
      }
    } catch {
      /* history unavailable (sandboxed frame) */
    }
  }, [tree, active, diff, folder, trash, panelSel, settings, help, sync, connectionPanel, disks]);

  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const arrival = e.state as HState | null;
      const departed = cur.current;
      if (!arrival || typeof arrival.idx !== "number" || !departed) return;
      cur.current = arrival;
      setConnectionPanel(connectionPanelFromPath(window.location.pathname));
      const restoredDisks = parseDisksRoute(splitConnectionPath(window.location.pathname).routePath, window.location.search);
      setDisks(restoredDisks);
      if (!restoredDisks && departed.route?.endsWith(DISKS_ROUTE)) disksButton.current?.focus({ preventScroll: true });
      const close = closeAtRoot.current;
      if (close && arrival.idx === close.root) {
        closeAtRoot.current = null;
        replaceOnClose.current = true;
        const rootState = decodeState(arrival.diskWorkspace ?? window.location.search, window.location.pathname);
        if (rootState) restoreRoute(rootState);
        close.fallback();
        return;
      }
      const restored = decodeState(arrival.diskWorkspace ?? window.location.search, window.location.pathname);
      const focused = latest.current.active;
      const back = arrival.idx < departed.idx;
      const owner = back ? departed.panel : arrival.panel;
      const routeTransition = arrival.route !== departed.route;
      if (routeTransition) {
        fromPop.current = true;
        if (restored) restoreRoute(restored);
        setRoutineStatus(translate(back ? "app.backView" : "app.forwardView"));
        return;
      }
      if (owner !== focused) {
        // Not the focused panel's entry: step over it without touching anything.
        if (back ? arrival.idx > 0 : true) history.go(back ? -1 : 1);
        else history.replaceState({ ...arrival, paths: arrival.paths }, "", latest.current.url);
        return;
      }
      // A panel-navigation entry restores only that panel's own folder; layout, selection and the other panels stay as they are.
      const target = arrival.paths[focused];
      if (!target) return;
      const saved = restored && folderLeaves(restored.tree).find((panel) => panel.id === focused && panel.node === target.node && panel.path === target.path);
      fromPop.current = true;
      setTree((t) => {
        if (!t) return t;
        const go = (n: Tree): Tree => (n.kind === "leaf" ? (n.id === focused && !n.view ? { ...n, node: target.node, path: target.path, sel: saved?.sel, ns: saved?.ns, sels: saved?.sels, closed: undefined, gitDiff: undefined } : n) : { ...n, children: n.children.map(go) });
        return go(t);
      });
      setRoutineStatus(translate(back ? "app.backTarget" : "app.forwardTarget", { target: `${target.node}:${target.path}` }));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [setTree, setRoutineStatus, restoreRoute, replaceOnClose, closeAtRoot, setConnectionPanel, setDisks, disksButton]);
}

/** The header buttons that open a drawer: a tap on one is handled by the button, not as a tap outside. */
const DRAWER_TOGGLE = "[data-drawer-toggle]";

/**
 * Mounted only while a phone drawer is open. The drawer sits under the header and the header stays usable, so it is a dialog without
 * a focus trap: focus moves into it, goes back to the opener on close, Escape and a tap outside (not on a drawer button) close it.
 */
function DrawerGuard({ root, onClose }: { root: React.RefObject<HTMLElement | null>; onClose: () => void }) {
  // Captured during render, before focus moves.
  const opener = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const el = root.current;
      if (!el || el.contains(document.activeElement)) return;
      // The container itself, not its first control: no ring lands on a row; Tab then enters the drawer.
      el.focus({ preventScroll: true });
    });
    const key = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && onClose();
    const outside = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t && !root.current?.contains(t) && !t.closest(`${DRAWER_TOGGLE},dialog[open],[aria-modal="true"]`)) onClose();
    };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", outside, true);
      const active = document.activeElement;
      // Hand focus back unless the user already moved it to something else outside the drawer.
      if (opener.current?.isConnected && (!active || active === document.body || root.current?.contains(active))) opener.current.focus({ preventScroll: true });
    };
  }, [root, onClose]);
  return null;
}

/** The brand mark, as the sidebar header and (on a phone) the top bar show it. */
const BrandMark = () => (
  <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M8 3h8M5.5 6.5h13" />
    <path d="M3 19v-8a1 1 0 0 1 1-1h4a1 1 0 0 1 .7.3L10.5 12H20a1 1 0 0 1 1 1v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </svg>
);

const SIDEBAR_WIDTH_KEY = "filedeck.sidebarWidth";
const SIDEBAR_MIN = 200;
const SIDEBAR_STEP = 16;
const subscribeWindowSize = (update: () => void) => {
  window.addEventListener("resize", update);
  return () => window.removeEventListener("resize", update);
};
const sidebarMax = () => Math.max(SIDEBAR_MIN, Math.floor(window.innerWidth / 2));

function Sidebar({ nodesState, current, onOpen, onTrash, footer, phone, drawer, onCloseDrawer, views, onView, onConnectionPanel }: { nodesState: NodesState; views: { kind: LeafView["kind"]; open: boolean }[]; onView: (kind: LeafView["kind"]) => void; current?: { node: string; path: string }; onOpen: (node: string, path: string, how: How) => void; onTrash: (node: string) => void; footer: React.ReactNode; phone: boolean; drawer: boolean; onCloseDrawer: () => void; onConnectionPanel: (route: ConnectionPanelRoute) => void }) {
  const t = useT();
  const root = useRef<HTMLElement>(null);
  const [savedWidth, setSavedWidth] = useState<number | null>(() => {
    try {
      const width = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
      return Number.isFinite(width) && width >= SIDEBAR_MIN ? width : null;
    } catch {
      return null;
    }
  });
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const max = useSyncExternalStore(subscribeWindowSize, sidebarMax);
  const clamp = (width: number) => Math.max(SIDEBAR_MIN, Math.min(max, width));
  const width = clamp(dragWidth ?? savedWidth ?? 15 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize));
  const save = (next: number | null) => {
    setSavedWidth(next);
    try {
      if (next === null) localStorage.removeItem(SIDEBAR_WIDTH_KEY);
      else localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next));
    } catch {
      /* storage unavailable */
    }
  };
  useEffect(() => {
    const media = window.matchMedia(PHONE_QUERY);
    const cancelDrag = () => {
      if (!media.matches || !drag.current) return;
      drag.current = null;
      setDragWidth(null);
    };
    media.addEventListener("change", cancelDrag);
    return () => media.removeEventListener("change", cancelDrag);
  }, []);
  return (
    <>
    {drawer && <DrawerGuard root={root} onClose={onCloseDrawer} />}
    <aside ref={root} id="side-drawer" className={"side" + (drawer ? " open" : "")} style={phone ? undefined : { flexBasis: width }} {...(drawer ? { role: "dialog", "aria-label": t("app.navigation"), tabIndex: -1 } : {})}>
      <div className="side-brand">
        <span className="brand-name">
          <BrandMark />
          {brand.name}
        </span>
      </div>
      <div className="side-scroll">
        <SideTree nodesState={nodesState} current={current} onOpen={onOpen} onTrash={onTrash} onShare={(node) => onConnectionPanel({ kind: "share", node })} />
      </div>
      <nav className="connection-nav" aria-label={t("app.connections")}>
        <button type="button" onClick={() => onConnectionPanel({ kind: "share" })}>{t("app.inviteDevice")}</button>
        <button type="button" onClick={() => onConnectionPanel({ kind: "add" })}>{t("app.addByQr")} <Abbreviation term="QR" /></button>
      </nav>
      <nav className="side-views" aria-label={t("app.views")}>
        {views.map(({ kind, open }) => {
          const { titleKey, Icon } = VIEWS[kind];
          const title = t(titleKey);
          return (
            <button key={kind} type="button" className="side-view-btn" data-view-kind={kind} aria-pressed={open} aria-keyshortcuts={kind === "storage" ? "Alt+S" : undefined} onClick={() => onView(kind)}>
              <Icon size={16} aria-hidden="true" /> <span>{title}</span>
            </button>
          );
        })}
      </nav>
      <div className="phone-only side-lang">
        <LanguageSwitcher />
      </div>
      {footer}
    </aside>
    {!phone && <div
      className="sep side-resize"
      role="separator"
      aria-label={t("app.resizeLeftPanel")}
      aria-orientation="vertical"
      aria-controls="side-drawer"
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={max}
      aria-valuenow={width}
      data-separator={dragWidth !== null ? "active" : undefined}
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, x: e.clientX, width };
      }}
      onPointerMove={(e) => {
        const start = drag.current;
        if (start?.id === e.pointerId) setDragWidth(clamp(start.width + e.clientX - start.x));
      }}
      onPointerUp={(e) => {
        const start = drag.current;
        if (start?.id === e.pointerId && e.clientX !== start.x) save(clamp(start.width + e.clientX - start.x));
      }}
      onLostPointerCapture={() => {
        drag.current = null;
        setDragWidth(null);
      }}
      onDoubleClick={() => save(null)}
      onKeyDown={(e) => {
        switch (e.key) {
          case "ArrowLeft": save(clamp(width - SIDEBAR_STEP)); break;
          case "ArrowRight": save(clamp(width + SIDEBAR_STEP)); break;
          case "Home": save(null); break;
          case "End": save(max); break;
          default: return;
        }
        e.preventDefault();
        e.stopPropagation();
      }}
    />}
    </>
  );
}

const JOBS_OPEN_KEY = "filedeck-jobs-collapsed";
/** The desktop jobs panel reuses the saved fold state of the old tray ("1" folded); with nothing saved it starts closed. */
const loadJobsOpen = (): boolean => {
  try {
    return localStorage.getItem(JOBS_OPEN_KEY) === "0";
  } catch {
    return false;
  }
};

export function App({ account }: { account?: Account } = {}) {
  const t = useT();
  const { data: dotRoutes } = useSWRImmutable(needsDotRoute ? "dot-node-routes" : null, supportsDotNodeRoutes);
  if (needsDotRoute && dotRoutes === undefined) return <div className="pad muted" role="status">{t("app.checkingServer")}</div>;
  return <Workspace account={account} unsupportedDevice={dotRoutes === false} />;
}

function Workspace({ account, unsupportedDevice }: { account?: Account; unsupportedDevice: boolean }) {
  const t = useT();
  const initial = unsupportedDevice ? null : initialState;
  const nodesState = useNodes();
  const asRoot = useAsRoot(account);
  const viewAs = useViewAs();
  const { mutate } = useSWRConfig();
  const phone = usePhone();
  // Phone: one drawer at a time, the folders from the left or the jobs from the right.
  const [drawer, setDrawer] = useState<"nav" | "jobs" | null>(null);
  const closeDrawer = useCallback(() => setDrawer(null), []);
  const navOpen = phone && drawer === "nav";
  // Desktop: the jobs panel beside the files, open or closed (kept in storage).
  const [jobsOpen, setJobsOpen] = useState(loadJobsOpen);
  const setJobsOpenSaved = useCallback((v: boolean) => {
    setJobsOpen(v);
    try {
      localStorage.setItem(JOBS_OPEN_KEY, v ? "0" : "1");
    } catch {
      /* storage unavailable: the choice lasts for this page view */
    }
  }, []);
  const [jobsInfo, setJobsInfo] = useState<JobsInfo>({ running: 0, total: 0, asking: false });
  const phoneRef = useRef(phone);
  phoneRef.current = phone;
  // A question opens the panel on a desktop (a phone only shows the badge); so does a job started here.
  const onJobsInfo = useCallback((info: JobsInfo) => {
    setJobsInfo(info);
    if (info.asking && !phoneRef.current) setJobsOpen(true);
  }, []);
  useEffect(() => onJobStarted(() => { if (!phoneRef.current) setJobsOpen(true); }), []);
  const jobsShown = phone ? drawer === "jobs" : jobsOpen;
  const toggleJobs = () => {
    if (phone) setDrawer((d) => (d === "jobs" ? null : "jobs"));
    else setJobsOpenSaved(!jobsOpen);
  };
  const jobsRoot = useRef<HTMLElement>(null);
  const [panelGap] = useState(() => Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--panel-gap")) || 0);
  // The phone drawers sit under the header, whatever height it has (a wrapped banner makes it taller).
  const appRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const h = headerRef.current;
    const a = appRef.current;
    if (!h || !a) return;
    const set = () => a.style.setProperty("--hdr-h", `${h.offsetHeight}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(h);
    return () => ro.disconnect();
  }, []);
  const nodes = useMemo(() => nodesState.nodes ?? [], [nodesState.nodes]);
  const [tree, setTree] = useState<Tree | null>(initial?.tree ?? null);
  const [activeId, setActiveId] = useState(initial?.active ?? "");
  const [connectionPanel, setConnectionPanel] = useState(() => connectionPanelFromPath(window.location.pathname));
  const [disks, setDisks] = useState(() => parseDisksRoute(splitConnectionPath(window.location.pathname).routePath, window.location.search));
  const disksButton = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const [routineStatus, setRoutineFeedback] = useState({ text: "", revision: 0 });
  const setRoutineStatus = useCallback((text: string) => {
    setRoutineFeedback(({ revision }) => ({ text, revision: revision + 1 }));
  }, []);
  const [feedback, setFeedback] = useState<{ text: string; kind: MessageKind }>({ text: "", kind: "status" });
  const setStatus: ReportMessage = useCallback((text, kind = "status") => setFeedback({ text, kind }), []);
  const [trash, setTrash] = useState<TrashState | null>(initial?.trash ?? null);
  const theme = useTheme();
  const [settingsOpen, setSettingsOpen] = useState(initial?.settings ?? false);
  const [help, setHelp] = useState(initial?.help ?? false);
  // the Accounts view (administrators): not in the URL, so a shared link never opens it
  const [accountsOpen, setAccountsOpen] = useState(false);
  const closeAccounts = useCallback(() => setAccountsOpen(false), []);
  // one view at a time: Settings or the Trash, opened from anywhere (also by going back in history), closes Accounts
  useEffect(() => {
    if (settingsOpen || trash) setAccountsOpen(false);
  }, [settingsOpen, trash]);
  const openAccounts = useCallback(() => {
    setSettingsOpen(false);
    setTrash(null);
    setAccountsOpen(true);
  }, []);
  const switchViewAs = useCallback((target: ViewAsTarget | null) => {
    setAccountsOpen(false);
    setSettingsOpen(false);
    setTrash(null);
    setDiff(null);
    setDiffMark(null);
    setCompare(null);
    setSyncRoute(null);
    setConnectionPanel(null);
    setDisks(null);
    setSels({});
    setPanelSel([]);
    setTree(null);
    setActiveId("");
    setViewAs(target);
    void mutate(
      (key) => Array.isArray(key) && (key[0] === "dirs" || key[0] === "mounts" || key[0] === "du" || key[0] === "folder-sizes" || key[0] === "disk-history"),
      undefined,
      { revalidate: true },
    );
    void mutate((key) => Array.isArray(key) && key[0] === "nodes");
  }, [mutate]);
  const [syncRoute, setSyncRoute] = useState<SyncState | null>(initial?.sync ?? null);
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.ctrlKey || e.metaKey || e.altKey) return;
      try { if (localStorage.getItem("filedeck.help-key-disabled") === "true") return; } catch { /* keep the shortcut available when storage is blocked */ }
      // The help key is a single-character shortcut. Do not intercept it from any
      // interactive widget, menu, editor, or dialog, even when that widget is not editable.
      if ((e.target as HTMLElement | null)?.closest("input,textarea,select,button,a[href],[role],[tabindex]:not([tabindex='-1']),[contenteditable=true],.monaco-editor")) return;
      e.preventDefault();
      setHelp(true);
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);
  const [diff, setDiff] = useState<{ left: FileRef; right: FileRef } | null>(initial?.diff ?? null);
  const [diffMark, setDiffMark] = useState<FileRef | null>(null);
  const onDiff = (files: FileRef[]) => {
    if (files.length === 2) {
      setDiff({ left: files[0]!, right: files[1]! });
      setDiffMark(null);
    } else if (files.length === 1) {
      const f = files[0]!;
      if (diffMark && !(diffMark.node === f.node && diffMark.path === f.path)) {
        setDiff({ left: diffMark, right: f });
        setDiffMark(null);
      } else if (diffMark) {
        setDiffMark(null);
        setRoutineStatus(t("app.diffMarkCleared"));
      } else {
        setDiffMark(f);
        setStatus(t("app.diffMarked", { path: f.path }));
      }
    }
  };
  // In-place folder compare between two panels; its state (roots, options, folder, filters) is mirrored into the URL.
  const [compare, setCompare] = useState<FolderState | null>(initial?.folder ?? null);
  const suppressSyncCapture = useRef(false);
  const replaceOnClose = useRef(false);
  const replaceNav = useRef(false);
  const closeAtRoot = useRef<{ root: number; fallback: () => void } | null>(null);

  // Selection across panels: each panel reports its own, plain clicks clear the others, header clicks pick whole panels.
  const [sels, setSels] = useState<Record<string, SelRef[]>>({});
  const [panelSel, setPanelSel] = useState<string[]>(initial?.panelSel ?? []);
  const [clearReq, setClearReq] = useState<{ except: string; n: number } | null>(null);
  const reportSel = useCallback((pid: string, refs: SelRef[]) => {
    setSels((m) => {
      const old = m[pid] ?? [];
      if (old.length === refs.length && old.every((o, i) => o.node === refs[i]!.node && o.path === refs[i]!.path)) return m;
      const n = { ...m };
      if (refs.length) n[pid] = refs;
      else delete n[pid];
      return n;
    });
  }, []);
  const clearOthers = useCallback((pid: string) => {
    setClearReq((c) => ({ except: pid, n: (c?.n ?? 0) + 1 }));
    setPanelSel((p) => (p.length ? [] : p));
  }, []);
  const togglePanel = useCallback((pid: string) => setPanelSel((p) => togglePanelSelection(p, pid)), []);
  // Ctrl/Cmd+click (toggle) or Shift+click (range) on an item: the selected panels follow the click (see panelSelection.ts).
  const selsRef = useRef(sels);
  selsRef.current = sels;
  const clickSelect = useCallback((pid: string, kind: ClickKind, stillSelectedHere: boolean) => {
    setPanelSel((p) => panelsAfterClick(p, Object.keys(selsRef.current), pid, kind, stillSelectedHere));
  }, []);

  useEffect(() => {
    if (tree || unsupportedDevice || !nodes.length) return;
    const cluster = nodes.filter((n) => n.kind !== "source");
    const first = initialDevice ? nodes.find((n) => n.name === initialDevice)
      : (cluster.length ? cluster : nodes).find((n) => n.online) ?? nodes[0];
    if (!first) return;
    const l = leaf(first.name, openPath(first, "/"));
    setTree(l);
    setActiveId(l.id);
  }, [nodes, tree, unsupportedDevice]);

  // Panels that no longer exist leave the cross-panel selection.
  useEffect(() => {
    if (!tree) return;
    const ids = new Set(leaves(tree).map((l) => l.id));
    setSels((m) => (Object.keys(m).every((k) => ids.has(k)) ? m : Object.fromEntries(Object.entries(m).filter(([k]) => ids.has(k)))));
    setPanelSel((p) => (p.every((k) => ids.has(k)) ? p : pruneMissing(p, ids)));
  }, [tree]);

  const restoreRoute = useCallback((state: NonNullable<ReturnType<typeof decodeState>>) => {
    setTree(state.tree);
    setActiveId(state.active);
    // Keep only refs represented by the restored URL. File panels report any
    // newly restored refs after their listings settle, while these existing
    // refs preserve their entry metadata when returning to the same selection.
    setSels((current) => Object.fromEntries(leaves(state.tree).flatMap((panel) => {
      const selected = new Set(panel.sels ?? (panel.sel && !panel.ns ? [panel.sel] : []));
      const refs = (current[panel.id] ?? []).filter((ref) => ref.node === panel.node && selected.has(ref.path));
      return refs.length ? [[panel.id, refs]] : [];
    })));
    setPanelSel(state.panelSel ?? []);
    setDiff(state.diff ? { left: state.diff.left, right: state.diff.right } : null);
    setCompare(state.folder ?? null);
    setTrash(state.trash ?? null);
    setSettingsOpen(!!state.settings);
    setHelp(!!state.help);
    suppressSyncCapture.current = !state.sync;
    setSyncRoute(state.sync ?? null);
  }, []);
  useUrlHistory(tree, activeId, diff, compare, trash, panelSel, settingsOpen, help, syncRoute, setTree, setRoutineStatus, restoreRoute, replaceOnClose, replaceNav, closeAtRoot, connectionPanel, setConnectionPanel, disks, setDisks, disksButton);
  const closeView = (fallback: () => void) => {
    const entry = history.state as HState | null;
    if (entry?.view) {
      const root = entry.routeStart ?? entry.idx;
      const target = viewCloseTarget(entry.idx, root);
      if (target !== null && root === 0) {
        closeAtRoot.current = { root, fallback };
        history.go(target - entry.idx);
        return;
      }
      if (target !== null) {
        history.go(target - entry.idx);
        return;
      }
      replaceOnClose.current = true;
      fallback();
      return;
    }
    fallback();
  };

  const closeDisks = () => {
    closeView(() => setDisks(null));
    disksButton.current?.focus();
  };
  const update = (fn: (l: Leaf) => Tree | null) => setTree((t) => (t ? mapTree(t, fn) : t));
  const patchLeaf = (lid: string, p: Partial<Leaf>) => update((l) => (l.id === lid ? { ...l, ...p } : l));
  const leafOf = (lid: string) => (tree ? leaves(tree).find((l) => l.id === lid) : undefined);
  const activeLeaf = leafOf(activeId);
  /** the panel the sidebar and the address bar act on: the active folder panel, else the first one */
  const folderTarget = activeLeaf && !activeLeaf.view ? activeLeaf : tree ? folderLeaves(tree)[0] : undefined;
  // the Job status panel reads the app's one jobs tray via jobsStore: while it is open the tray polls the full lists, and its job detail (`op:` in the address) too
  const jobsView = tree ? leaves(tree).find((l) => l.view?.kind === "jobs")?.view : undefined;
  const jobsOp = jobsView?.kind === "jobs" && jobsView.job?.startsWith("op:") ? jobsView.job.slice(3) : undefined;
  const eventsLeaf = tree ? leaves(tree).find((l) => l.view?.kind === "events") : undefined;
  const openKinds = new Set(tree ? leaves(tree).flatMap((l) => (l.view ? [l.view.kind] : [])) : []);
  // every account has every view: each shows only the nodes, drives and folders that account may open
  const viewButtons = VIEW_ORDER.map((kind) => ({ kind, open: openKinds.has(kind) }));
  const [focusReq, setFocusReq] = useState<{ id: string; n: number } | null>(null);
  const folderFromStorage = useRef<string | null>(null);
  const openViewRef = useRef<(kind: LeafView["kind"]) => void>(() => {});
  const [cmp, setCmp] = useState<CompareCtl | null>(null);
  const restoredSync = useRef<string | null>(null);
  const syncKey = syncRoute ? JSON.stringify(syncRoute) : null;
  const compareRef = useRef(cmp);
  if (cmp) compareRef.current = cmp;
  useEffect(() => {
    if (!cmp) {
      if (!syncRoute) {
        compareRef.current?.closeExec();
        compareRef.current = null;
        restoredSync.current = null;
      }
      return;
    }
    if (suppressSyncCapture.current && !syncRoute) {
      suppressSyncCapture.current = false;
      if (cmp.exec) compareRef.current?.closeExec();
      restoredSync.current = null;
      return;
    }
    if (cmp.exec && syncRoute && (cmp.exec.action !== syncRoute.action || restoredSync.current !== syncKey)) {
      // A Back/Forward transition may arrive while the previous plan is still
      // open. Dispose it before restoring the plan encoded in the destination.
      compareRef.current?.closeExec();
      return;
    }
    if (cmp.exec) {
      const next: SyncState = { action: cmp.exec.action, paths: [...cmp.selected] };
      restoredSync.current = JSON.stringify(next);
      setSyncRoute((current) => current && current.action === next.action && current.paths.join("\0") === next.paths.join("\0") ? current : next);
      return;
    }
    if (!syncRoute) {
      restoredSync.current = null;
      return;
    }
    // A restored URL can arrive before the asynchronous compare has finished.
    // Planning from its pending subtree rows would create an empty/incomplete
    // plan and mark this route as restored without another attempt.
    if (isSyncPreviewReady(cmp.job?.state) && restoredSync.current !== syncKey) {
      restoredSync.current = syncKey;
      compareRef.current?.setSelected(new Set(syncRoute.paths));
      compareRef.current?.preview(syncRoute.action, syncRoute.paths);
    }
  }, [cmp?.exec, cmp?.job, cmp?.selected, syncRoute, syncKey]);
  const routedCompare = cmp && compare ? { ...cmp, exit: () => closeView(() => cmp.exit()) } : cmp;
  const startCompare = (a: string, b: string) => {
    const la = leafOf(a);
    const lb = leafOf(b);
    if (!la || !lb || a === b) return;
    setCompare({ left: { node: la.node, path: la.path }, right: { node: lb.node, path: lb.path }, opts: DEFAULT_UI, preset: "", lp: a, rp: b, rel: "", hide: [] });
    setPanelSel([]);
    setRoutineStatus(t("app.comparing", { a: `${la.node}:${la.path}`, b: `${lb.node}:${lb.path}` }));
  };
  // "Compare panels" lives in the global toolbar and appears once more than one panel is selected: two selected panels compare
  // directly, more offer a menu of pairs.
  const [utilitiesMenu, setUtilitiesMenu] = useState<DOMRect | null>(null);
  const openHelp = () => { closeDrawer(); setHelp(true); };
  const openSettings = () => { closeDrawer(); setSettingsOpen(true); };
  const toggleSettings = () => {
    closeDrawer();
    if (settingsOpen) closeView(() => setSettingsOpen(false));
    else setSettingsOpen(true);
  };
  const [cmpMenu, setCmpMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const leafIds = tree ? folderLeaves(tree).map((l) => l.id) : [];
  // also offered whenever exactly two panels exist: there is only one possible pair
  const multiPanel = isMultiPanel(panelSel) || leafIds.length === 2;
  const compareClick = (e: React.MouseEvent) => {
    if (!tree) return;
    const pairs = comparePairs(isMultiPanel(panelSel) ? panelSel : leafIds, leafIds);
    if (pairs.length === 1) return startCompare(pairs[0]![0], pairs[0]![1]);
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const label = (pid: string) => { const l = leafOf(pid); return l ? `${l.node}:${l.path}` : pid; };
    setCmpMenu({ x: r.left, y: r.bottom + 2, items: pairs.map(([a, b]): MenuItem => ({ label: t("app.comparePair", { a: label(a), b: label(b) }), onSelect: () => startCompare(a, b) })) });
  };
  const patchSizes = (sid: string, sizes: number[]) =>
    setTree((t) => {
      const go = (n: Tree): Tree => (n.kind === "leaf" ? n : n.id === sid ? { ...n, sizes } : { ...n, children: n.children.map(go) });
      return t ? go(t) : t;
    });
  /** A view button (and Alt+S for Storage): the view opens as a panel beside the active one, or the open one gets the focus. */
  const openView = (kind: LeafView["kind"]) => {
    closeDrawer();
    setDisks(null);
    const view: LeafView = kind === "storage" ? { kind, node: null, mode: "size", slice: null } : { kind, node: null };
    const r = tree ? withView(tree, view, activeId, id) : { tree: { kind: "leaf", id: id(), node: "", path: "/", view } as Leaf, focus: "" };
    if (!tree) r.focus = r.tree.id;
    setTree(r.tree);
    setActiveId(r.focus);
    setFocusReq((q) => ({ id: r.focus, n: (q?.n ?? 0) + 1 }));
  };
  openViewRef.current = openView;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.code !== "KeyS" || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (document.querySelector("dialog.glossary-dialog[open]")) return;
      // Option+S types a letter on a Mac: never take it from a field
      if ((e.target as HTMLElement | null)?.closest("input,textarea,select,[contenteditable=true],.monaco-editor")) return;
      e.preventDefault();
      openViewRef.current("storage");
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const navigate = (lid: string) => (node: string, path: string, opts?: { replace?: boolean }) => {
    if (opts?.replace) replaceNav.current = true;
    update((l) => (l.id === lid ? { ...l, node, path, sr: undefined, wtPath: undefined, gitDiff: undefined } : l));
  };
  const openInActive = (node: string, path: string) => update((l) => (l.id === folderTarget?.id ? { ...l, node, path, sr: undefined, wtPath: undefined, gitDiff: undefined } : l));
  /** A new panel split beside the given one (default: the active one) at node:path, optionally with a file selected there. */
  const openPanel = (node: string, path: string, select?: string, beside = activeId) => {
    const fresh: Leaf = { kind: "leaf", id: id(), node, path, ...(select ? { sel: select } : {}) };
    if (!tree) {
      setTree(fresh);
      setActiveId(fresh.id);
      return;
    }
    // (a layout of views only, with no active panel left: beside the first one)
    const at = leafOf(beside) ? beside : tree ? leaves(tree)[0]?.id : undefined;
    update((l) => (l.id === at ? { kind: "split", id: id(), dir: "horizontal", children: [l, fresh] } : l));
    setActiveId(fresh.id);
  };
  /** A folder of a storage group: the same panel is used again for the next one, else a new panel opens beside the view. */
  const openFromStorage = (from: string) => (node: string, path: string) => {
    const reuse = folderFromStorage.current && tree ? folderLeaves(tree).find((l) => l.id === folderFromStorage.current) : undefined;
    if (reuse) {
      navigate(reuse.id)(node, path);
      setActiveId(reuse.id);
      return;
    }
    const fresh: Leaf = { kind: "leaf", id: id(), node, path };
    folderFromStorage.current = fresh.id;
    update((l) => (l.id === from ? { kind: "split", id: id(), dir: "horizontal", children: [l, fresh] } : l));
    setActiveId(fresh.id);
  };
  const closePanelView = (lid: string) => {
    const rest = tree ? leaves(tree).find((l) => l.id !== lid)?.id : undefined;
    const kind = leafOf(lid)?.view?.kind;
    update((l) => (l.id === lid ? null : l));
    if (activeId === lid) setActiveId(rest ?? "");
    // keyboard focus goes back to what opened the view (its sidebar button; on a phone the sidebar is shut, so its menu button), so it is never lost
    // Job status and Live events open from the buttons at the top right, so focus goes to those
    setTimeout(() => document.querySelector<HTMLElement>(phoneRef.current && kind !== "jobs" ? ".drawer-btn" : kind === "jobs" ? 'button[aria-controls="jobs-panel"]' : kind === "events" ? ".site-header .events-btn" : `.side-view-btn[data-view-kind="${kind}"]`)?.focus(), 0);
  };
  // the sidebar gives the folder to open: a machine's own row already opens the machine's home (rowOpens in nodeHome.ts)
  const openFromSide = (node: string, path: string, how: How) => {
    setDisks(null);
    if (how === "panel" || !folderTarget) openPanel(node, path);
    else openInActive(node, path);
  };
  const split = (lid: string) => (dir: "horizontal" | "vertical") =>
    update((l) => (l.id === lid ? { kind: "split", id: id(), dir, children: [l, leaf(l.node, l.path)] } : l));

  const [dragId, setDragId] = useState<string | null>(null);
  const zoneLabel = (zone: DropZone) => t(`app.zone.${zone}` as MessageKey);
  const dock = (src: string, target: string, zone: DropZone): boolean => {
    const next = tree ? dockPanel(tree, src, target, zone, id) : null;
    if (!next) {
      setStatus(t("app.cannotMovePanel"), "error");
      return false;
    }
    setTree(next);
    setActiveId(src);
    setRoutineStatus(zone === "center" ? t("app.swappedPanels") : t("app.movedPanel", { zone: zoneLabel(zone) }));
    return true;
  };
  // Panels between browser windows. A drag started here is "pending" until a target window confirms the drop (then the panel leaves this
  // window), or the drag ends over nothing (then a window opens for it when the pointer left this one).
  const pending = useMemo(() => new PendingTabs(WINDOW_ID), []);
  const channel = useMemo(() => openTabChannel(), []);
  const treeRef = useRef(tree);
  treeRef.current = tree;
  const lastPoint = useRef<Point | null>(null);
  const dragTab = useRef<string | null>(null);
  /** Take a panel out of this window. The last panel of a window that a script opened closes the window; any other window gets a fresh panel. */
  const removePanel = (pid: string) => {
    const t = treeRef.current;
    if (!t) return;
    const rest = leaves(t).filter((l) => l.id !== pid);
    if (rest.length === 0 && window.opener && !window.opener.closed) {
      window.close();
      return;
    }
    update((l) => (l.id === pid ? null : l));
    setActiveId((a) => (a === pid ? rest[0]?.id ?? "" : a));
  };
  const removePanelRef = useRef(removePanel);
  removePanelRef.current = removePanel;
  useEffect(() => channel.subscribe((m) => {
    const pid = sourceRemoval(m, WINDOW_ID, pending);
    if (pid) removePanelRef.current(pid);
  }), [channel, pending]);
  useEffect(() => () => channel.close(), [channel]);
  /** A panel dropped here from another window: add it beside the target, then tell the source window to let go of it. */
  const dockTab = (tab: TabPayload, target: string, zone: DropZone) => {
    if (tab.windowId === WINDOW_ID) return;
    const snap = tab.tabSnapshot;
    if (snap.view && tree && leaves(tree).some((l) => l.view?.kind === snap.view!.kind)) {
      setStatus(t("app.viewAlreadyOpen", { view: t(VIEWS[snap.view.kind].titleKey).toLowerCase() }));
      return;
    }
    const fresh: Leaf = { ...snap, id: id() };
    const next = insertLeaf(tree, fresh, target, zone, id);
    if (!next) {
      setStatus(t("app.cannotMovePanel"), "error");
      return;
    }
    setTree(next);
    setActiveId(fresh.id);
    setStatus(t("app.movedFromWindow", { zone: zoneLabel(zone === "center" ? "right" : zone) }));
    channel.announce({ type: "tab-transferred", tabId: tab.tabId, sourceWindowId: tab.windowId, targetWindowId: WINDOW_ID });
  };
  /** Open the panel in a new browser window and take it out of this one; a blocked pop-up leaves it here and says so. */
  const popOut = (lid: string, at?: Point | null) => {
    const l = leafOf(lid);
    if (!l) return false;
    const w = window.open(tearOffUrl(l, deployment.basePath), "_blank", popupFeatures(at ?? undefined));
    if (!w) {
      setStatus(t("app.popupBlocked"), "error");
      return false;
    }
    removePanel(lid);
    setStatus(t("app.movedToNewWindow"));
    return true;
  };
  const ghostCleanup = useRef<(() => void) | null>(null);
  /** The panel's drag handle: the drag image is the whole panel (a scaled clone), not the handle. */
  const dragProps = (lid: string): React.HTMLAttributes<HTMLElement> => ({
    draggable: true,
    onDrag: (e) => {
      if (e.clientX || e.clientY || e.screenX || e.screenY) lastPoint.current = { clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY };
    },
    onDragStart: (e) => {
      e.dataTransfer.setData(PANEL_MIME, lid);
      const l = leafOf(lid);
      if (l) {
        const tabId = pending.add(lid);
        dragTab.current = tabId;
        writeTab(e.dataTransfer, { windowId: WINDOW_ID, panelId: lid, tabId, tabSnapshot: l });
      }
      lastPoint.current = null;
      e.dataTransfer.effectAllowed = "move";
      const el = document.querySelector<HTMLElement>(`[data-fp="${lid}"]`);
      if (el) {
        ghostCleanup.current?.();
        const cleanup = panelGhost(el, e);
        ghostCleanup.current = cleanup;
        setTimeout(cleanup, 100);
      }
      setDragId(lid);
    },
    onDragEnd: (e) => {
      ghostCleanup.current?.();
      ghostCleanup.current = null;
      setDragId(null);
      const tabId = dragTab.current;
      dragTab.current = null;
      // A drop that a window took ("move") is settled by its "tab-transferred" message; "none" is a drop on nothing.
      if (!tabId || e.dataTransfer.dropEffect !== "none") return;
      pending.drop(tabId);
      const at = dragEndPoint({ clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY }, lastPoint.current);
      const t = treeRef.current;
      if (!at || !t || leaves(t).length < 2 || !releasedOutside(at, window)) return;
      popOut(lid, at);
    },
  });
  const onKeyDock = (lid: string) => (key: string): boolean => {
    const r = tree && keyDock(leaves(tree).map((l) => l.id), lid, key);
    if (!r) return true;
    if (dock(lid, r.target, r.zone)) setTimeout(() => document.querySelector<HTMLElement>(`[data-fp="${lid}"]`)?.focus(), 0);
    return true;
  };
  const switchPanel = (from: string, dir: 1 | -1): boolean => {
    if (!tree) return false;
    const all = leaves(tree);
    const i = all.findIndex((l) => l.id === from);
    const to = all[i + dir];
    if (!to) return false;
    setActiveId(to.id);
    setTimeout(() => (document.querySelector<HTMLElement>(`[data-fp="${to.id}"] .fp-scroll`) ?? document.querySelector<HTMLElement>(`[data-fp="${to.id}"]`))?.focus(), 0);
    return true;
  };
  const render = (node: Tree, total: number): React.ReactNode => {
    if (node.kind === "leaf" && node.view) {
      const view = node.view;
      return (
        <DockSlot id={node.id} dragging={dragId} onDock={dock} onDockTab={dockTab}>
        <ErrorBoundary what={t("app.errorBoundary.view", { view: t(VIEWS[view.kind].titleKey).toLowerCase() })} onClose={() => closePanelView(node.id)}>
          <ViewPanel
            leaf={{ ...node, view }}
            active={node.id === activeId}
            focusKey={focusReq?.id === node.id ? focusReq.n : 0}
            onFocus={() => setActiveId(node.id)}
            onPatch={(next) => patchLeaf(node.id, { view: next })}
            onOpenFolder={openFromStorage(node.id)}
            onClose={() => closePanelView(node.id)}
            onSwitch={(d) => switchPanel(node.id, d)}
            onDock={onKeyDock(node.id)}
            dragProps={dragProps(node.id)}
            onPopOut={count(tree!) > 1 ? () => popOut(node.id) : undefined}
          />
        </ErrorBoundary>
        </DockSlot>
      );
    }
    if (node.kind === "leaf") {
      const all = folderLeaves(tree!);
      const nx = all.length > 1 ? all[(all.findIndex((l) => l.id === node.id) + 1) % all.length] : undefined;
      return (
        <DockSlot id={node.id} dragging={dragId} onDock={dock} onDockTab={dockTab}>
        <ErrorBoundary what={t("app.errorBoundary.thisPanel")} resetKeys={[node.node, node.path]} onClose={total > 1 ? () => update((l) => (l.id === node.id ? null : l)) : undefined}>
        <FilePanel
          dragProps={dragProps(node.id)}
          onPopOut={total > 1 ? () => popOut(node.id) : undefined}
          onDock={onKeyDock(node.id)}
          leaf={node}
          active={node.id === activeId}
          onFocus={() => setActiveId(node.id)}
          onNavigate={navigate(node.id)}
          onOpenPanel={(n, p, sel) => openPanel(n, p, sel, node.id)}
          roots={nodes.find((n) => n.name === node.node)?.roots}
          onSplit={split(node.id)}
          onPatch={(p) => patchLeaf(node.id, p)}
          onClose={total > 1 ? () => update((l) => (l.id === node.id ? null : l)) : null}
          onDiff={onDiff}
          onDiffHead={(n, p) => patchLeaf(node.id, { gitDiff: { node: n, path: p, rev: "HEAD" }, edit: undefined, closed: undefined, pv: { dock: "right", size: node.pv?.size ?? 40 } })}
          diffMarked={diffMark !== null}
          onCompare={(peer) => startCompare(node.id, peer)}
          others={Object.entries(sels).filter(([k]) => k !== node.id).flatMap(([, v]) => v)}
          panelPicked={panelSel.includes(node.id)}
          clearReq={clearReq}
          onSelection={(refs) => reportSel(node.id, refs)}
          onClearOthers={() => clearOthers(node.id)}
          onTogglePanel={() => togglePanel(node.id)}
          onClickSelect={(kind, still) => clickSelect(node.id, kind, still)}
          next={nx ? { node: nx.node, path: nx.path, id: nx.id } : null}
          onSwitch={(d) => switchPanel(node.id, d)}
          onHelp={() => setHelp(true)}
          onTrash={(n) => setTrash({ node: n, volume: "" })}
          peers={all.filter((l) => l.id !== node.id).map((l) => ({ id: l.id, node: l.node, path: l.path, sel: l.sel, picked: panelSel.includes(l.id) }))}
          onStatus={setStatus}
        />
        </ErrorBoundary>
        </DockSlot>
      );
    }
    return (
      <Group
        key={node.id + ":" + node.children.map((c) => c.id).join(",")}
        orientation={node.dir}
        id={node.id}
        style={{ minWidth: minWorkspaceWidth(node, panelGap) }}
        defaultLayout={node.sizes && node.sizes.length === node.children.length ? Object.fromEntries(node.children.map((c, i) => [c.id, node.sizes![i]!])) : undefined}
        onLayoutChanged={(l) => {
          const sizes = node.children.map((c) => l[c.id] ?? 0);
          if (!node.sizes || sizes.some((x, i) => Math.abs(x - (node.sizes![i] ?? 0)) > 0.5)) patchSizes(node.id, sizes);
        }}
      >
        {node.children.flatMap((c, i) => [
          i > 0 ? <Separator key={c.id + "s"} className={"sep " + node.dir} aria-label={t("app.resizeWorkspacePanels", { a: i, b: i + 1 })} /> : null,
          <Panel key={c.id} id={c.id} minSize={node.dir === "horizontal" ? minWorkspaceWidth(c, panelGap) : "10%"}>
            {render(c, total)}
          </Panel>,
        ])}
      </Group>
    );
  };

  return (
    <div className="app" ref={appRef}>
      <FolderJobsProvider>
      <CompareCtx.Provider value={routedCompare}>
      {compare && (
        <Suspense fallback={null}>
          <CompareSession state={compare} setState={setCompare} leafOf={leafOf} patchLeaf={patchLeaf} activeId={activeId} onFileDiff={(l, r) => setDiff({ left: l, right: r })} onStatus={setStatus} onCtl={setCmp} />
        </Suspense>
      )}
      <Sidebar views={viewButtons} onView={openView} phone={phone} drawer={navOpen} onCloseDrawer={closeDrawer} nodesState={nodesState} current={folderTarget && { node: folderTarget.node, path: folderTarget.path }} onConnectionPanel={setConnectionPanel} onOpen={(n, p, h) => { closeDrawer(); openFromSide(n, p, h); }} onTrash={(node) => { closeDrawer(); setTrash({ node, volume: "" }); }} footer={!phone && cmp && <Suspense fallback={null}><CompareInfo /></Suspense>} />
      {connectionPanel && <Suspense fallback={null}><ConnectionPanel route={connectionPanel} base={window.location.origin + deployment.basePath} serverName={brand.name} canMint={!!account && !account.shared} onClose={() => {
        const entry = history.state as HState | null;
        if (entry?.routeStart !== undefined && entry.routeStart > 0) {
          history.go(entry.routeStart - entry.idx - 1);
        } else {
          replaceOnClose.current = true;
          setConnectionPanel(null);
        }
      }} /></Suspense>}
      {phone && drawer && <div className="drawer-back" onClick={closeDrawer} aria-hidden="true" />}
      <div className="app-col">
      <header className="site-header" ref={headerRef}>
        <div className="site-header__inner">
          <Tip label={t("app.folders")}><button type="button" className="phone-only drawer-btn" data-drawer-toggle aria-label={navOpen ? t("app.closeNavigation") : t("app.openNavigation")} aria-controls="side-drawer" aria-expanded={navOpen} onClick={() => setDrawer((d) => (d === "nav" ? null : "nav"))}><Ic.Menu /></button></Tip>
          <span className="hdr-brand phone-only" aria-hidden="true"><BrandMark /></span>
          {!disks && <SelectionBar
            refs={Object.values(sels).flat()}
            panelCount={Object.keys(sels).length}
            picked={panelSel}
            dests={tree ? folderLeaves(tree).map((l) => ({ id: l.id, node: l.node, path: l.path })) : []}
            onClear={() => {
              setClearReq((c) => ({ except: "", n: (c?.n ?? 0) + 1 }));
              setPanelSel([]);
            }}
            onDiff={(a, b) => setDiff({ left: { node: a.node, path: a.path }, right: { node: b.node, path: b.path } })}
            onStatus={setStatus}
          />}
          {asRoot.view.endsAt !== undefined && <AsRootBanner endsAt={asRoot.view.endsAt} stopping={asRoot.view.stopping} stopFailed={asRoot.view.stopFailed} onStop={() => void asRoot.stop()} />}
          {account?.admin && viewAs && <ViewAsBanner target={viewAs} adminName={account.name} onExit={() => switchViewAs(null)} />}
          <div className="site-header__actions">
            {!disks && !viewAs && diffMark && (
              <Tip label={t("app.clearDiffMark")}>
                <button onClick={() => setDiffMark(null)}>
                  <Ic.Diff /> <span className="bl diffmark-label">{t("app.diffMark", { name: diffMark.path.slice(diffMark.path.lastIndexOf("/") + 1) })}</span> <X />
                </button>
              </Tip>
            )}
            {!disks && !viewAs && multiPanel && (
              <Tip label={isMultiPanel(panelSel) ? t("app.comparePanelsMany", { count: panelSel.length }) : t("app.comparePanelsTwo")}>
                <button aria-label={t("app.comparePanels")} aria-haspopup={panelSel.length > 2 ? "menu" : undefined} onClick={compareClick}><GitCompareArrows /> <span className="bl">{t("app.comparePanels")}</span></button>
              </Tip>
            )}
            <LanguageSwitcher compact />
            <Tip label={t("app.keyboardShortcuts")} shortcut="?"><button type="button" className="utility-direct" onClick={openHelp} aria-label={t("app.keyboardShortcuts")}><Keyboard /></button></Tip>
            <Tip label={t("settings.title")}><button type="button" className="utility-direct" aria-label={t("settings.title")} aria-pressed={settingsOpen} onClick={toggleSettings}><Ic.Settings /></button></Tip>
            <Tip label={t("app.utilities")}>
              <button type="button" className="utility-btn" aria-label={t("app.utilities")} aria-haspopup="menu" aria-expanded={false}
                onClick={(event) => setUtilitiesMenu(event.currentTarget.getBoundingClientRect())}><Ic.Ellipsis aria-hidden="true" /></button>
            </Tip>
            <button type="button" ref={disksButton} className="disks-btn hide-phone" aria-pressed={!!disks}
              aria-controls={disks ? "disks-panel" : undefined} onClick={() => {
                if (disks) closeDisks();
                else { closeDrawer(); setDisks({ node: null, state: null }); }
              }}>
              <Ic.HardDrive aria-hidden="true" /> <span className="bl">{t("app.disks")}</span>
            </button>
            {account && <AccountMenu account={account} onAsRoot={asRoot.start} onAccounts={account.admin ? openAccounts : undefined} />}
            <Tip label={t("app.liveEvents")}>
              <button type="button" className="jobs-btn events-btn hide-phone" data-view-kind="events" aria-pressed={!!eventsLeaf} onClick={() => { if (eventsLeaf) closePanelView(eventsLeaf.id); else openView("events"); }}>
                <Ic.Radio aria-hidden="true" /> <span className="bl">{t("app.liveEvents")}</span>
              </button>
            </Tip>
            <Tip label={t("app.activeJobs")}>
              <button type="button" className={"jobs-btn" + (jobsInfo.asking ? " attn" : "")} data-drawer-toggle aria-controls="jobs-panel" aria-expanded={jobsShown} onClick={toggleJobs}>
                <Ic.Activity aria-hidden="true" /> <span className="bl">{t("app.activeJobs")}</span>
                {(jobsInfo.asking || jobsInfo.running > 0) && <><span className="jobs-badge">{jobsInfo.asking ? "!" : jobsInfo.running}</span><span className="sr-only">{jobsInfo.asking ? t("app.jobsNeedsAnswer") : t("app.jobsRunning")}</span></>}
              </button>
            </Tip>
          </div>
        </div>
      </header>
      <div className="sr-only" role="status"><span key={routineStatus.revision}>{routineStatus.text}</span></div>
      <div className="app-feedback">
        <Message>{feedback.kind === "status" ? feedback.text : ""}</Message>
        <Message kind={feedback.kind === "warning" ? "warning" : "error"}>{feedback.kind !== "status" ? feedback.text : ""}</Message>
        {feedback.text && <button type="button" aria-label={t("common.dismissMessage")} onClick={() => {
          mainRef.current?.focus({ preventScroll: true });
          setStatus("");
        }}><Ic.X aria-hidden="true" /></button>}
      </div>
      {utilitiesMenu && <ContextMenu x={utilitiesMenu.left} y={utilitiesMenu.bottom + 2} onClose={() => setUtilitiesMenu(null)} items={[
        { label: t("settings.title"), icon: Ic.Settings, onSelect: openSettings },
        { label: t("app.keyboardShortcuts"), icon: Keyboard, onSelect: openHelp },
      ]} />}
      {cmpMenu && <ContextMenu x={cmpMenu.x} y={cmpMenu.y} items={cmpMenu.items} onClose={() => setCmpMenu(null)} />}
      <div className="body">
        <main className="main" ref={mainRef} tabIndex={-1} aria-label={disks ? t("app.disksWorkspace") : t("app.filePanels")}>
          <h1 className="visually-hidden">{disks ? brand.name : t("app.files")}</h1>
          <div className="workspace" inert={settingsOpen || (accountsOpen && account?.admin)}>
          {disks ? (
            <DisksPanel route={disks} base={deployment.basePath} access={asRoot.view.stopping ? "stopping" : asRoot.view.endsAt !== undefined ? "root" : "account"} onFilter={setDisks} onClose={closeDisks}
              onOpen={(node, path) => {
                setDisks(null);
                openPanel(node, path);
                requestAnimationFrame(() => document.querySelector<HTMLElement>(".main .fp.active")?.focus({ preventScroll: true }));
              }} />
          ) : tree && phone && tree.kind === "split" ? (
            // Phone: panels are not squeezed side by side; one is shown and a strip switches between them.
            <>
              <nav className="phone-tabs" aria-label={t("app.panels")}>
                {leaves(tree).map((l, i) => (
                  <button key={l.id} type="button" aria-current={l.id === (activeLeaf?.id ?? activeId)} onClick={() => setActiveId(l.id)}>
                    {i + 1}. {l.view ? t(VIEWS[l.view.kind].titleKey) : l.path === "/" ? l.node : l.path.slice(l.path.lastIndexOf("/") + 1)}
                  </button>
                ))}
              </nav>
              <div className="phone-leaf" key={activeLeaf?.id}>{render(activeLeaf ?? leaves(tree)[0]!, count(tree))}</div>
            </>
          ) : tree ? render(tree, count(tree)) : <div className="pad muted" role="status">{unsupportedDevice ? DOT_NODE_UNAVAILABLE : initialDevice && nodesState.nodes
            ? t("app.deviceUnavailable")
            : nodesState.error ? t("app.nodeListUnavailable") : t("app.loadingNodes")}</div>}
          {phone && cmp && <div className="phone-foot"><Suspense fallback={null}><CompareInfo /></Suspense></div>}
          </div>
          {trash && (
            <ErrorBoundary what={t("app.errorBoundary.trash")} onClose={() => closeView(() => setTrash(null))}>
              <Suspense fallback={null}>
                <TrashBrowser node={trash.node} volume={trash.volume} onVolume={(volume) => setTrash((t) => (t ? { ...t, volume } : t))} onClose={() => closeView(() => setTrash(null))} onStatus={setStatus} />
              </Suspense>
            </ErrorBoundary>
          )}
          {settingsOpen && <ErrorBoundary what={t("settings.title")} onClose={() => closeView(() => setSettingsOpen(false))}><SettingsView theme={theme} onOpenDisks={() => { setSettingsOpen(false); closeDrawer(); setDisks({ node: null, state: null }); }} onClose={() => closeView(() => setSettingsOpen(false))} /></ErrorBoundary>}
          {accountsOpen && account?.admin && (
            <ErrorBoundary what={t("app.errorBoundary.accounts")} onClose={closeAccounts}>
              <Suspense fallback={null}>
                <AccountsView account={account} onClose={closeAccounts} onViewAs={switchViewAs} />
              </Suspense>
            </ErrorBoundary>
          )}
          {diff && (
            <ErrorBoundary what={t("app.errorBoundary.diff")} resetKeys={[diff.left, diff.right]} onClose={() => closeView(() => setDiff(null))}>
              <Suspense fallback={<div className="ed over"><div className="pad muted">{t("app.loadingEditor")}</div></div>}>
                <DiffViewer overlay left={diff.left} right={diff.right} onClose={() => closeView(() => setDiff(null))} onStatus={setStatus} />
              </Suspense>
            </ErrorBoundary>
          )}
        </main>
        <JobsTray nodes={nodes} statusMode={!!jobsView} statusOp={jobsOp} onOpenStatus={() => { if (phoneRef.current) closeDrawer(); openView("jobs"); }} onOpenEvents={() => { if (phoneRef.current) closeDrawer(); openView("events"); }} shown={jobsShown} modal={phone && jobsShown} rootRef={jobsRoot} onInfo={onJobsInfo} />
        {phone && drawer === "jobs" && <DrawerGuard root={jobsRoot} onClose={closeDrawer} />}
      </div>
      </div>
      {cmp && <Suspense fallback={null}><SyncDialog ctl={{ ...cmp, closeExec: () => closeView(() => { suppressSyncCapture.current = true; cmp.closeExec(); setSyncRoute(null); }) }} /></Suspense>}
      </CompareCtx.Provider>
      {help && <ShortcutHelp onClose={() => closeView(() => setHelp(false))} />}
      </FolderJobsProvider>
    </div>
  );
}
