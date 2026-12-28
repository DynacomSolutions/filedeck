import { Message, type ReportMessage } from "./Message";
import { PANEL_MIME } from "./dock";
import { usePhone } from "./viewport";
import { Dropdown } from "./Dropdown";
import { Suspense, lazy, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { ApiError, api, listStream, canEdit, fmtSize, onAccessChanged, onOpFinished, type OpSpec, createFile, fileUrl, isArchive, join, parent, zipUrl, type Entry } from "./api";
import { useNodes } from "./data";
import { dragCopies, folderSummary, isFrozen, isObjectStore, keyChanges, opChangesFrozen, readOnlyText, withoutChanges } from "./objectStore";
import { dropEntries, enqueueUpload, gatherDrop, pickedFromInput } from "./uploads";
import { isComposing } from "./ime";
import { CompressDialog, ExtractDialog } from "./ArchiveDialog";
import { getDrag, hasFiles, setDrag } from "./DragData";
import { Preview } from "./Preview";
import { splitConnectionPath } from "./connectionShare";
import { isModelName } from "./modelFormats";
import { isPreviewableEntry, sidePaneToggles, sidePaneView } from "./sidePane";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { ConfirmDialog, LinkDialog, NameDialog } from "./Dialogs";
import { PropertiesMulti, PropertiesPanel } from "./Properties";
import { copyText, getClip, setClip, useClip } from "./clipboard";
import { deleteSpec, downloadRefs, groupRefs, refOf, trashSpec, type SelRef } from "./Selection";
import { downloadConfirmPrompt, downloadMenuLabel, type DownloadConfirm } from "./download";
import type { FileRef } from "./EditorViews";
import { SearchView } from "./Search";
import { wheelX } from "./scrollx";
import { AddressBar } from "./AddressBar";
import { ROW_H, useCompareCtl } from "./compareCtx";
const CompareBar = lazy(() => import("./Compare").then((m) => ({ default: m.CompareBar })));
const CompareBody = lazy(() => import("./Compare").then((m) => ({ default: m.CompareBody })));
import { Thumb } from "./Thumb";
import { ColGroup, FillCell, HeaderRow, cellCount, columnMenu, dataCell, tableStyle, useColumns } from "./Columns";
import { useListingSizes } from "./FolderJobs";
import { compareEntrySize, sizeAge, sizeJobLive } from "./folderSizes";
import { gitApi, type GitListing } from "./git";
import { GitBadge, GitPill } from "./GitUi";
import { isBookmarked, toggleBookmark, useBookmarks } from "./bookmarks";
import { EMPTY_SEARCH, MAX_SELS, splitWorkspacePath, workspaceUrl, type Dock, type Leaf, type Loc, type SearchForm, type SortKey } from "./urlState";
import { selectAllPaths, type ClickKind } from "./panelSelection";
import { ClipboardPaste, Copy, CopyPlus, FolderUp, Link2, ListChecks, RefreshCw, Ellipsis, Eye, EyeOff, ArrowLeft, ArrowRight, ArrowUp, Archive, ChevronDown, ChevronUp, CircleX, Columns2, CornerLeftUp, Diff, Download, ExternalLink, FilePen, FilePlus, FolderPlus, GitBranch, GripVertical, LayoutGrid, List, PackageOpen, PanelBottom, PanelLeft, PanelRight, PanelTop, Pencil, Rows2, Search, SquareCheck, Star, Trash2, Upload, X, type LucideIcon } from "lucide-react";
import { Tip } from "./Tooltip";
import { FileIcon } from "./FileIcon";
import { resolvePanelPreferences, setSettings, useSettings } from "./settings";
import { SkeletonRows, SkeletonTiles } from "./Skeleton";
import { TransferDestination, type TransferKind } from "./TransferDestination";
import { usePresentation } from "./presentation";
import { changeHub } from "./eventStream";
import { useViewAs } from "./viewAs";
import { plainNameError } from "./editDrafts";
import { entryKind, focusPanelList, listAnnouncement, revealRow, rowId } from "./listFocus";
import { CHUNK_ROWS, CHUNK_TILE_ROWS, OVERSCAN_ROWS, OVERSCAN_TILE_ROWS, scrollTopFor, spacerHeight, windowFor, type Geometry, type Win } from "./listWindow";
import { ErrorBoundary } from "./ErrorBoundary";
import { typeAheadMatch, type TypeAheadState } from "./letterNavigation";
import { canGoUp, noAccessHome } from "./nodeHome";
import { useI18n, useT, type MessageKey } from "./i18n";
import * as Ic from "lucide-react";

// Monaco (several MB) stays in its own chunk, fetched on first edit.
const TextEditor = lazy(() => import("./EditorViews").then((m) => ({ default: m.TextEditor })));
const DiffViewer = lazy(() => import("./EditorViews").then((m) => ({ default: m.DiffViewer })));

/** Items rendered before the first measurement (about two screens of rows); after that only those near the viewport are. */
const FIRST_WINDOW = 60;
const selectionEchoKey = (node: string, path: string, sel: string | null | undefined, ns: boolean | undefined, sels: readonly string[] | undefined) =>
  JSON.stringify([node, path, sel ?? null, !!ns, sels ? [...sels].sort() : []]);
const DOCKS: { dock: Dock; icon: LucideIcon; key: MessageKey }[] = [
  { dock: "left", icon: PanelLeft, key: "fp.dock.left" },
  { dock: "right", icon: PanelRight, key: "fp.dock.right" },
  { dock: "top", icon: PanelTop, key: "fp.dock.top" },
  { dock: "bottom", icon: PanelBottom, key: "fp.dock.bottom" },
];
const SORTS: { key: SortKey; nameKey: MessageKey; ascKey: MessageKey; descKey: MessageKey; asc: LucideIcon; desc: LucideIcon }[] = [
  { key: "name", nameKey: "fp.sort.name", ascKey: "fp.sort.name.asc", descKey: "fp.sort.name.desc", asc: Ic.ArrowDownAZ, desc: Ic.ArrowUpZA },
  { key: "mtime", nameKey: "fp.sort.mtime", ascKey: "fp.sort.mtime.asc", descKey: "fp.sort.mtime.desc", asc: Ic.CalendarArrowUp, desc: Ic.CalendarArrowDown },
  { key: "size", nameKey: "fp.sort.size", ascKey: "fp.sort.size.asc", descKey: "fp.sort.size.desc", asc: Ic.ArrowUpNarrowWide, desc: Ic.ArrowDownNarrowWide },
];
export type { Leaf };

interface Props {
  leaf: Leaf;
  active: boolean;
  onFocus: () => void;
  onNavigate: (node: string, path: string, opts?: { replace?: boolean }) => void;
  /** open node:path in a new panel beside this one, optionally with a file selected */
  onOpenPanel: (node: string, path: string, select?: string) => void;
  /** the machine's granted folders (a virtual account's): "up" stops at them */
  roots?: string[];
  onSplit: (dir: "horizontal" | "vertical") => void;
  onClose: (() => void) | null;
  /** HTML5 drag props for the panel's drag handle (the drag image is the whole panel) */
  dragProps?: React.HTMLAttributes<HTMLElement>;
  /** open this panel in a new browser window (absent when it is the only panel) */
  onPopOut?: () => void;
  /** Alt+Shift+Arrow: dock this panel beside its neighbour */
  onDock?: (key: string) => boolean;
  /** non-navigation state (selection, sort, preview dock...) mirrored into the URL */
  onPatch: (p: Partial<Leaf>) => void;
  /** Two selected files diff directly; one selected file is marked, then paired with the next. */
  onDiff: (files: { node: string; path: string }[]) => void;
  /** open the diff editor with the file at HEAD on the left and the file itself on the right */
  onDiffHead?: (node: string, path: string) => void;
  diffMarked: boolean;
  /** Compare this panel with another one in place (both panels switch to compare mode). */
  onCompare: (peerId: string) => void;
  /** the other panels, for "diff with..." / "compare with..." menu entries */
  peers: { id: string; node: string; path: string; sel?: string; picked?: boolean }[];
  /** items selected in the other panels: Shift/Ctrl+click adds to them, a plain click drops them from the action selection (their active items stay), and actions here run on the lot */
  others: SelRef[];
  /** this panel is one of the selected panels (Ctrl/Cmd+click on its items, Alt+P, or Shift/Ctrl+click on its toolbar) */
  panelPicked: boolean;
  /** a plain selection elsewhere asks every other panel to drop its items from the action selection (each keeps its own active item) */
  clearReq: { except: string; n: number } | null;
  onSelection: (refs: SelRef[]) => void;
  onClearOthers: () => void;
  onTogglePanel: () => void;
  /** the panel F5/F6 copy and move to (the next panel in layout order), if any */
  next: { node: string; path: string; id: string } | null;
  /** Alt+PageDown / Alt+PageUp: move to the next / previous panel's list (false when there is none). Tab walks the page in its normal order. */
  onSwitch: (dir: 1 | -1) => boolean;
  /** `?` opens the shortcut overlay */
  onHelp: () => void;
  /** open this node's trash browser */
  onTrash: (node: string) => void;
  /** Ctrl/Cmd+click (toggle) or Shift+click (range) on an item: the selected panels follow */
  onClickSelect: (kind: ClickKind, stillSelectedHere: boolean) => void;
  onStatus: ReportMessage;
}

type Modal =
  | { k: "link"; dir: string; existing?: Entry }
  | { k: "new"; dir: string; type: "file" | "folder" }
  | { k: "transfer"; kind: TransferKind; refs: SelRef[] }
  | { k: "del"; refs: SelRef[] }
  | { k: "download"; refs: SelRef[]; prompt: DownloadConfirm };
const natural = new Intl.Collator(undefined, { numeric: true }); // shared: localeCompare with options builds a collator per call
const UP_DROP = "\0up";
const isDirEntry = (e: Entry) => e.type === "dir" || !!e.linkDir;
const base = (p: string) => p.slice(p.lastIndexOf("/") + 1) || p;

/**
 * The totals under an object store folder. A prefix has no size in S3, so this sums the objects of this level from the listing, and
 * says nothing about size unless the listing is complete.
 */
function StoreSummary({ entries, complete, buckets }: { entries: Entry[]; complete: boolean; buckets: boolean }) {
  const { t, formatNumber } = useI18n();
  const s = folderSummary(entries, complete);
  return (
    <div className="muted pad fp-summary" role="note">
      {buckets
        ? (s.folders === 1 ? t("fp.store.tenantOne") : t("fp.store.tenantMany", { count: formatNumber(s.folders) }))
        : <>{s.folders === 1 ? t("common.folderCountOne") : t("common.folderCount", { count: formatNumber(s.folders) })}, {s.files === 1 ? t("fp.store.objectOne") : t("fp.store.objectMany", { count: formatNumber(s.files) })}</>}
      {buckets
        ? (complete ? null : <>{t("fp.store.incomplete")}</>)
        : s.bytes !== null ? <>{t("fp.store.inFolder", { size: fmtSize(s.bytes) })}</> : <>{t("fp.store.incompleteNoSize")}</>}
    </div>
  );
}

export function FilePanel({ leaf, active, onFocus, onNavigate, onOpenPanel, roots, onSplit, onClose, dragProps, onPopOut, onDock, onPatch, onDiff, onDiffHead, diffMarked, onCompare, peers, others, panelPicked, clearReq, onSelection, onClearOthers, onTogglePanel, onClickSelect, next, onSwitch, onHelp, onTrash, onStatus }: Props) {
  const { t, formatNumber } = useI18n();
  const { node, path } = leaf;
  // An object store (or a source the account only reads) is browsed, never changed: its change actions are hidden and every route to one says so.
  const { nodes: nodeList } = useNodes();
  const viewAs = useViewAs();
  const nodeInfo = nodeList?.find((n) => n.name === node);
  const frozen = !!viewAs || isFrozen(nodeInfo);
  const isStore = isObjectStore(nodeInfo);
  const frozenNode = (name: string) => !!viewAs || isFrozen(nodeList?.find((n) => n.name === name));
  const refuse = () => onStatus(viewAs ? t("fp.viewAsRefuse") : readOnlyText(nodeInfo));
  const presentation = usePresentation();
  const estimatedFileRowHeight = Math.max(ROW_H, Math.ceil(presentation.fontSize * presentation.lineHeight + 17));
  const [entries, setEntries] = useState<Entry[]>([]);
  const [err, setErr] = useState("");
  /** why the last listing failed (null after a good one): a refusal on a machine with granted folders offers the home folder */
  const [listFail, setListFail] = useState<unknown>(null);
  /** the listing for node:path is still on its way (a refresh of a shown folder keeps its rows and is not "loading") */
  const [loading, setLoading] = useState(true);
  const listKey = useRef("");
  /** Git state of the open folder (work-item): fetched after the listing has painted, never part of it */
  const [git, setGit] = useState<GitListing | null>(null);
  const settings = useSettings();
  const { upRow } = settings;
  const preferences = resolvePanelPreferences(settings, leaf);
  /** more entries of the open folder are still arriving */
  const [streaming, setStreaming] = useState(false);
  const sortRef = useRef<{ key: SortKey; asc: boolean }>({ key: "name", asc: true });
  /** the items rendered: only those near the viewport (see listWindow.ts), spacers stand for the rest */
  const [win, setWin] = useState<Win>({ first: 0, last: FIRST_WINDOW });
  /** measured from the rows on screen: row pitch (height plus gap) and items per row */
  const [pitch, setPitch] = useState(estimatedFileRowHeight);
  const [perRow, setPerRow] = useState(1);
  const geoRef = useRef<Geometry & { edge: number; gap: number }>({ offset: 0, pitch: estimatedFileRowHeight, perRow: 1, edge: 0, gap: 0 });
  /** grid view: tiles differ in height (one or two lines of name), so every tile gets the tallest height seen at this tile width and rows are uniform */
  const tileBox = useRef({ width: 0, height: 0 });
  const hidden = preferences.hidden;
  const sort = preferences.sort;
  const [sel, setSel] = useState<Set<string>>(() => new Set(leaf.sels ?? (leaf.sel && !leaf.ns ? [leaf.sel] : [])));
  const setHidden = (h: boolean) => {
    setSettings({ showHidden: h });
    onPatch({ hidden: h });
  };
  const setSort = (fn: (s: { key: SortKey; asc: boolean }) => { key: SortKey; asc: boolean }) => {
    const n = fn(sort);
    setSettings({ sort: n });
    onPatch({ sort: n });
  };
  sortRef.current = sort;
  const [anchor, setAnchor] = useState<string | null>(null);
  /** the panel's ACTIVE item: drives its preview/properties and is never touched by actions in other panels (the action selection is `sel`) */
  const [cursor, setCursor] = useState<string | null>(leaf.sel ?? null);
  const createErrorId = useId();
  /** prefix of this panel's row ids, which the list's aria-activedescendant points at */
  const listId = useId();
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  const selRef = useRef(sel);
  selRef.current = sel;
  /** Selection patches can arrive back through the URL after a newer keyboard event. */
  const pendingSelectionEchoes = useRef<string[]>([]);
  // Browser history restores a new URL-backed leaf into the mounted panel.
  // Keep the panel's local interaction state in step with that restored state.
  useEffect(() => {
    pendingSelectionEchoes.current = [];
  }, [node, path]);
  useEffect(() => {
    const incoming = selectionEchoKey(node, path, leaf.sel, leaf.ns, leaf.sels);
    const echo = pendingSelectionEchoes.current.indexOf(incoming);
    if (echo >= 0) {
      pendingSelectionEchoes.current.splice(0, echo + 1);
      return;
    }
    const next = new Set(leaf.sels ?? (leaf.sel && !leaf.ns ? [leaf.sel] : []));
    setSel((current) => current.size === next.size && [...next].every((path) => current.has(path)) ? current : next);
    setCursor((current) => current === (leaf.sel ?? null) ? current : leaf.sel ?? null);
    setAnchor(leaf.sel ?? null);
  }, [leaf.sel, leaf.ns, leaf.sels]);
  /** the previous listing's paths in display order, to pick the next sibling when the active item disappears */
  const orderRef = useRef<string[]>([]);
  const view = preferences.view;
  const filter = leaf.q ?? "";
  const [filterOpen, setFilterOpen] = useState(!!leaf.q);
  /** the bar is also shown whenever a filter is in force, however it got there (browser history restores one into a mounted panel) */
  const filterShown = filterOpen || !!filter;
  const filterInput = useRef<HTMLInputElement>(null);
  const secRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLElement>(null);
  /** Put focus back on the list after a rename or inline create ends (the input that had it is gone). It must not count as the keyboard arriving, which selects the first row. */
  const skipFocusSelect = useRef(false);
  /** the list had focus when it last had any (cleared when focus goes to another control) */
  const listHadFocus = useRef(false);
  const focusList = () => {
    skipFocusSelect.current = true;
    (listRef.current ?? secRef.current)?.focus({ preventScroll: true });
    skipFocusSelect.current = false;
  };
  const focusAfterNavigation = useRef<{ node: string; path: string } | null>(null);
  const locationRef = useRef({ node, path });
  const fileFallback = useRef<Set<string>>(new Set());
  const goToRef = useRef<(n: string, p: string, select?: string, opts?: { replace?: boolean }) => void>(() => {});
  const typeAhead = useRef<TypeAheadState | null>(null);
  useEffect(() => {
    typeAhead.current = null;
  }, [node, path]);
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const navigate = (n: string, p: string, opts?: { replace?: boolean }) => {
    if (active && (n !== node || p !== path)) focusAfterNavigation.current = { node: n, path: p };
    // A name filter belongs to the folder it was typed in: another folder opens unfiltered.
    if (filter && (n !== node || p !== path)) {
      onPatch({ q: undefined });
      setFilterOpen(false);
    }
    onNavigate(n, p, opts);
  };
  // Browser history and parent-driven restores do not pass through a local click handler.
  // Treat a real location change as navigation, while refreshes (tick changes) leave focus alone.
  useEffect(() => {
    const previous = locationRef.current;
    if (active && (previous.node !== node || previous.path !== path) && !focusAfterNavigation.current) {
      focusAfterNavigation.current = { node, path };
    }
    locationRef.current = { node, path };
  }, [active, node, path]);
  useEffect(() => {
    const request = focusAfterNavigation.current;
    if (!request) return;
    if (!active) {
      focusAfterNavigation.current = null;
      return;
    }
    if (request.node !== node || request.path !== path || loading) return;
    const frame = requestAnimationFrame(() => {
      if (!active || loadingRef.current || focusAfterNavigation.current !== request) return;
      focusAfterNavigation.current = null;
      secRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [active, node, path, loading]);
  const [over, setOver] = useState<string | null>(null); // "." = panel itself, else folder path
  const [renaming, setRenaming] = useState<string | null>(null);
  /** New file/folder typed straight into a row at the top of the listing (no dialog). */
  const [creating, setCreating] = useState<"file" | "folder" | null>(null);
  const [dialog, setDialog] = useState<{ k: "compress"; groups: ReturnType<typeof groupRefs> } | { k: "extract"; node: string; archive: string; defaultDest: string } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [modal, setModal] = useState<Modal | null>(null);
  const clip = useClip();
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  /**
   * The tick of the last refresh the change hub caused (a feed event, a reconnect, a poll): the app's own, so its listing and git status
   * go as background requests (`BACKGROUND_HEADER`) and do not count as use of the session. -1 once the person opens another folder.
   */
  const bgTick = useRef(-1);
  const refreshInBackground = useCallback(
    () =>
      setTick((t) => {
        bgTick.current = t + 1;
        return t + 1;
      }),
    [],
  );

  // Per-panel preview: shown only while exactly one file is selected here (or being edited).
  const editing = frozen ? null : (leaf.edit ?? null);
  const setEditing = (f: FileRef | null) => onPatch({ edit: f ?? undefined });
  const gitDiff = leaf.gitDiff ?? null;
  const setGitDiff = (f: Leaf["gitDiff"] | null) => onPatch({ gitDiff: f ?? undefined });
  const closedFor = leaf.closed ?? null;
  const setClosedFor = (p: string | null) => onPatch({ closed: p ?? undefined });
  const [narrow, setNarrow] = useState(false);
  const phone = usePhone();
  useEffect(() => {
    const el = secRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setNarrow((e?.contentRect.width ?? 999) < 620));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // A narrow panel (phone, deep split) stacks the side pane: top and bottom are honoured, left falls back to top and right to bottom.
  // The saved dock is kept for wide panels.
  const savedDock: Dock = leaf.pv?.dock ?? "right";
  const dock: Dock = narrow ? (savedDock === "left" ? "top" : savedDock === "right" ? "bottom" : savedDock) : savedDock;
  // A stacked pane gets at least 58% of the panel height (the list keeps 30%), so its body is not a sliver.
  const pvSize = narrow ? Math.max(leaf.pv?.size ?? 40, 58) : (leaf.pv?.size ?? 40);
  const dockSelectRef = useRef<HTMLButtonElement>(null);
  const restoreDockSelectFocus = useRef(false);
  useLayoutEffect(() => {
    if (!restoreDockSelectFocus.current) return;
    restoreDockSelectFocus.current = false;
    dockSelectRef.current?.focus();
  }, [leaf.pv?.dock]);
  /** the side panel shows the Properties tab (details of the active item) instead of the Preview */
  const propsOpen = leaf.pv?.tab === "props";
  const pvTab = leaf.pv?.tab;
  const setDock = (d: Dock) => onPatch({ pv: { dock: d, size: pvSize, ...(pvTab ? { tab: pvTab } : {}) } });
  const setTab = (tab: "props" | undefined) => onPatch({ pv: { dock: leaf.pv?.dock ?? "right", size: pvSize, ...(tab ? { tab } : {}) } });
  /** a folder named from a breadcrumb menu (not part of the selection); dropped as soon as the selection or folder changes */
  const propsFor = leaf.wtPath ?? null;
  const setPropsFor = (p: string | null) => { if ((leaf.wtPath ?? null) !== p) onPatch({ wtPath: p ?? undefined }); };
  const openProps = (forPath?: string) => {
    setClosedFor(null);
    setPropsFor(forPath ?? null);
    setTab("props");
  };
  /** Preview mode of the side pane. With nothing previewable selected it opens on the empty state (leaf.pe) instead of staying shut. */
  const showPreview = () => {
    if (viewAs) return refuse();
    onPatch({ closed: undefined, wtPath: undefined, pe: isPreviewableEntry(only) ? undefined : true, pv: { dock: leaf.pv?.dock ?? "right", size: pvSize } });
  };

  useEffect(() => {
    let live = true;
    const key = `${node}\0${path}\0${hidden}`;
    const fresh = listKey.current !== key;
    if (fresh) {
      // A different folder: drop the old rows so skeleton rows (not the previous folder) hold the space until the list arrives.
      listKey.current = key;
      bgTick.current = -1;
      setEntries([]);
      setGit(null);
      setLoading(true);
      setWin({ first: 0, last: FIRST_WINDOW });
    }
    // A folder just opened in the default order shows its rows as they stream in (they arrive in that order, so nothing moves);
    // a refresh, or another sort order, waits for the whole listing and swaps it in at once.
    const progressive = fresh && sortRef.current.key === "name" && sortRef.current.asc;
    const got: Entry[] = [];
    let flush = 0;
    const show = () => {
      flush = 0;
      if (!live) return;
      setEntries(got.slice());
      setLoading(false);
    };
    const ctl = new AbortController();
    const background = !fresh && bgTick.current === tick;
    listStream(
      node,
      path,
      hidden,
      ctl.signal,
      (batch) => {
        got.push(...batch);
        if (!progressive || !live) return;
        setStreaming(true);
        if (!flush) flush = window.setTimeout(show, got.length === batch.length ? 0 : 120);
      },
      { background },
    )
      .then((r) => {
        if (!live) return;
        fileFallback.current.clear();
        window.clearTimeout(flush);
        setEntries(got);
        setLoading(false);
        setStreaming(false);
        setErr(r.truncated ? t("fp.listingTruncated") : "");
        setListFail(null);
        const known = new Set(got.map((e) => e.path));
        const act = cursorRef.current;
        let nextActive = act;
        if (act && !known.has(act)) {
          // The active item vanished (trashed, moved, renamed, external change): the next sibling in the old display order takes over,
          // else the previous one; an emptied folder leaves no active item. A different folder never inherits an item.
          nextActive = null;
          const old = orderRef.current;
          const at = fresh ? -1 : old.indexOf(act);
          if (at >= 0) {
            for (let k = at + 1; k < old.length && !nextActive; k++) if (known.has(old[k]!)) nextActive = old[k]!;
            for (let k = at - 1; k >= 0 && !nextActive; k--) if (known.has(old[k]!)) nextActive = old[k]!;
          }
        }
        const was = selRef.current;
        const kept = [...was].filter((p) => known.has(p));
        const nextSel = kept.length === 0 && act && was.has(act) && nextActive ? new Set([nextActive]) : new Set(kept);
        if (nextActive !== act) {
          setCursor(nextActive);
          setAnchor(nextActive);
        }
        setSel((s) => (nextSel.size === s.size && [...nextSel].every((p) => s.has(p)) ? s : nextSel));
      })
      .catch((e: Error) => {
        if (!live) return;
        window.clearTimeout(flush);
        const notDir = e instanceof ApiError ? e.status === 400 && e.message === "not a directory" : e.message === "not a directory";
        const fallbackKey = `${node}\0${path}`;
        const target = parent(path);
        if (notDir && path !== "/" && target !== path && !fileFallback.current.has(fallbackKey)) {
          fileFallback.current.add(fallbackKey);
          const base = path.replace(/\/+$/, "").split("/").pop() ?? "";
          if (base.startsWith(".") && !hidden) onPatch({ hidden: true });
          goToRef.current(node, target, path, { replace: true });
          return;
        }
        setErr(e.message);
        setListFail(e);
        setEntries([]);
        setLoading(false);
        setStreaming(false);
      });
    return () => {
      live = false;
      window.clearTimeout(flush);
      ctl.abort();
    };
  }, [node, path, hidden, tick]);

  // Live feed: refresh when the watched directory changes.
  useEffect(() => {
    // One shared stream per folder (see eventStream.ts), not one connection per panel.
    // A busy folder (a temp dir, a build output) fires many change events: relist at most once per 700 ms, after the last one.
    let t = 0;
    // (every notification is the app's own doing, so the refresh it causes is a background one)
    const off = changeHub().subscribe(node, path, () => {
      window.clearTimeout(t);
      t = window.setTimeout(refreshInBackground, 700);
    });
    return () => (window.clearTimeout(t), off());
  }, [node, path, refreshInBackground, viewAs?.kind, viewAs?.name]);

  // Git status for the folder, asked for once its listing is on screen. A change event (tick) asks for a fresh read; a repository too big to
  // read within the agent's time budget answers "pending" and is asked again shortly, while the listing stays as it is.
  useEffect(() => {
    if (loading) return;
    let live = true;
    let timer = 0;
    let tries = 0;
    const ctl = new AbortController();
    const background = tick > 0 && bgTick.current === tick;
    const ask = (fresh: boolean) =>
      gitApi.status(node, path, fresh, ctl.signal, { background }).then(
        (g) => {
          if (!live) return;
          setGit(g);
          if (g.pending && ++tries <= 8) timer = window.setTimeout(() => ask(false), 1500);
        },
        () => live && setGit(null),
      );
    void ask(tick > 0);
    return () => {
      live = false;
      window.clearTimeout(timer);
      ctl.abort();
    };
  }, [node, path, loading, tick]);
  const gitMark = (en: Entry, isDir: boolean) => {
    if (!git) return null;
    const child = isDir ? git.children[en.name] : undefined;
    if (child) return <GitPill s={child} />;
    const st = git.entries[en.name] ?? git.base;
    return st ? <GitBadge letters={st} /> : null;
  };
  const gitCol = !!git && (Object.keys(git.children).length > 0 || Object.keys(git.entries).length > 0 || !!git.base);

  const { sizes, truncated: sizesTruncated, byPath: sizeJobs } = useListingSizes(node, path,
    listKey.current === `${node}\0${path}\0${hidden}` && !loading && !streaming && entries.some((e) => e.type === "dir"), tick, entries[0] && parent(entries[0].path));
  const sorted = useMemo(() => {
    const f = [...entries];
    const dirFirst = (e: Entry) => (e.type === "dir" || e.linkDir ? 0 : 1);
    f.sort((a, b) => {
      if (sort.key === "size") return compareEntrySize(a, b, sizes, sort.asc) || natural.compare(a.name, b.name);
      const d = dirFirst(a) - dirFirst(b);
      if (d) return d;
      if (sort.key === "mtime") {
        // unknown times (no modification time at the source) stay together at the end, either direction
        const ua = !a.mtime, ub = !b.mtime;
        if (ua || ub) return ua && ub ? natural.compare(a.name, b.name) : ua ? 1 : -1;
      }
      const c = sort.key === "name" ? natural.compare(a.name, b.name) : (a[sort.key] ?? 0) - (b[sort.key] ?? 0);
      return sort.asc ? c : -c;
    });
    return f;
  }, [entries, sort, sizes]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? sorted.filter((e) => e.name.toLowerCase().includes(q)) : sorted;
  }, [sorted, filter]);

  orderRef.current = sorted.map((e) => e.path);
  const activeEntry = cursor ? entries.find((e) => e.path === cursor) : undefined;
  /** the item the side panel shows: the active one, unless several items are selected here */
  const only = sel.size <= 1 ? activeEntry : undefined;
  const previewEntry = !viewAs && isPreviewableEntry(only) && closedFor !== only!.path ? only! : null; // a broken link has nothing to preview
  const emptyOpen = !viewAs && !!leaf.pe;
  useEffect(() => {
    if (closedFor && closedFor !== cursor) setClosedFor(null);
  }, [cursor, closedFor]); // eslint-disable-line react-hooks/exhaustive-deps
  // The named folder is part of the URL (wp): it must survive a reload, so only a change after the first render drops it.
  const propsScope = useRef(`${node}\0${path}\0${cursor}\0${[...sel].join("\0")}`);
  useEffect(() => {
    const now = `${node}\0${path}\0${cursor}\0${[...sel].join("\0")}`;
    if (propsScope.current === now) return;
    propsScope.current = now;
    setPropsFor(null);
  }, [sel, cursor, node, path]); // eslint-disable-line react-hooks/exhaustive-deps
  // Mirror the active item and the selection into the URL once the listing has confirmed they exist.
  useEffect(() => {
    if (!entries.length && (sel.size || cursor)) return; // a deep-linked selection waits for the listing
    const v = cursor ?? undefined;
    const many = sel.size > 1 && sel.size <= MAX_SELS ? [...sel].sort() : undefined;
    const ns = cursor && !sel.has(cursor) ? (true as const) : undefined;
    const old = leaf.sels ? [...leaf.sels].sort() : undefined;
    if (v !== leaf.sel || ns !== leaf.ns || many?.join("\0") !== old?.join("\0")) {
      pendingSelectionEchoes.current.push(selectionEchoKey(node, path, v, ns, many));
      if (pendingSelectionEchoes.current.length > 32) pendingSelectionEchoes.current.splice(0, pendingSelectionEchoes.current.length - 32);
      onPatch({ sel: v, sels: many, ns });
    }
  }, [sel, cursor, entries.length]); // eslint-disable-line react-hooks/exhaustive-deps
  // Report the selection upward so the other panels and the selection bar see it.
  useEffect(() => {
    onSelection(entries.filter((e) => sel.has(e.path)).map((e) => refOf(leaf.id, node, e)));
  }, [sel, entries, node]); // eslint-disable-line react-hooks/exhaustive-deps
  // A request made before this panel existed (a new panel opened with a selection) is not for it.
  const seenClear = useRef(clearReq?.n);
  useEffect(() => {
    // The active item stays: only the action selection is dropped.
    if (clearReq && clearReq.n !== seenClear.current && clearReq.except !== leaf.id) setSel((s) => (s.size ? new Set() : s));
  }, [clearReq]); // eslint-disable-line react-hooks/exhaustive-deps

  // A finished hub job (copy, move, delete...) changes what this folder holds.
  useEffect(() => onOpFinished(() => refresh()), [refresh]);
  // Effective access changed (act-as-root or View-as): refresh immediately and drop admin-only interactive state.
  useEffect(() => onAccessChanged(() => {
    setMenu(null);
    setModal(null);
    setDialog(null);
    setRenaming(null);
    setCreating(null);
    setEntries([]);
    setGit(null);
    refresh();
  }), [refresh]);
  /** Hand a bulk operation to the hub job queue; progress shows in the jobs drawer and it survives closing the browser. */
  const queueOp = async (label: string, spec: OpSpec): Promise<boolean> => {
    // a copy out of a read-only node is a read; anything that writes into one or removes from one is refused
    if (spec.op !== "sync" && opChangesFrozen(spec, frozenNode)) {
      const names = [...(spec.op === "copy" || spec.op === "move" ? [spec.dst.node] : []), ...spec.items.map((i) => i.node)];
      onStatus(readOnlyText(names.map((nm) => nodeList?.find((n) => n.name === nm)).find((n) => isFrozen(n))));
      return false;
    }
    try {
      await api.startOp(spec);
      onStatus(t("sel.queued", { label }));
      return true;
    } catch (e) {
      onStatus(t("sel.failed", { label, error: (e as Error).message }), "error");
      return false;
    }
  };
  const transferOp = (op: "copy" | "move", items: { node: string; path: string }[], to: string, dir: string) =>
    queueOp(op === "copy" ? t("common.copy") : t("common.move"), { op, items: items.map((i) => ({ node: i.node, path: i.path })), dst: { node: to, dir }, conflict: "ask" });
  const run = async (label: string, fn: () => Promise<unknown>) => {
    if (frozen) return refuse();
    try {
      onStatus(label + "...");
      await fn();
      onStatus(t("fp.opDone", { label }));
    } catch (e) {
      onStatus(t("sel.failed", { label, error: (e as Error).message }), "error");
    }
    refresh();
  };

  const click = (e: React.MouseEvent, en: Entry) => {
    onFocus();
    const mod = e.ctrlKey || e.metaKey;
    // Shift: a range inside this panel. Ctrl/Cmd: toggle, and this panel joins the selected panels. Plain: reset to this one item here.
    const kind: ClickKind = e.shiftKey && anchor ? "range" : mod && !e.shiftKey ? "toggle" : "plain";
    // Ctrl/Cmd on a selected item deselects it: the active item then follows what is left (nothing: the open folder).
    const off = kind === "toggle" && sel.has(en.path);
    if (off) {
      const rest = [...sel].filter((x) => x !== en.path);
      setCursor(rest.length === 1 ? rest[0]! : rest.length === 0 ? null : en.path);
    } else setCursor(en.path);
    if (kind === "plain") onClearOthers();
    else onClickSelect(kind, off ? sel.size > 1 : true);
    if (kind === "range") {
      const a = visible.findIndex((x) => x.path === anchor);
      const b = visible.findIndex((x) => x.path === en.path);
      setSel(new Set(visible.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.path)));
    } else if (kind === "toggle") {
      setSel((s) => {
        const n = new Set(s);
        n.has(en.path) ? n.delete(en.path) : n.add(en.path);
        return n;
      });
      setAnchor(en.path);
    } else {
      setSel(new Set([en.path]));
      setAnchor(en.path);
    }
  };
  const open = (en: Entry) => openFile(en);
  // Search results: show a hit in its own folder (selected and scrolled into view) or open it.
  const scrollTo = useRef<string | null>(null);
  const hitPath = (rel: string) => join(path, rel);
  const revealHit = (rel: string) => {
    const full = hitPath(rel);
    scrollTo.current = full;
    navigate(node, parent(full));
    setSel(new Set([full]));
    setAnchor(full);
    setCursor(full);
  };
  /** Address bar: go to a folder, optionally selecting a file in it (also when it is already the open folder). */
  const goTo = (n: string, p: string, select?: string, opts?: { replace?: boolean }) => {
    if (select) {
      scrollTo.current = select;
      onClearOthers();
      setSel(new Set([select]));
      setAnchor(select);
      setCursor(select);
    }
    navigate(n, p, opts);
  };
  goToRef.current = goTo;
  const openHit = (rel: string, h: { t: Entry["type"] }) => {
    const full = hitPath(rel);
    if (h.t === "dir") navigate(node, full);
    else window.open(fileUrl(node, full), "_blank", "noopener");
  };
  const setSearch = (sr: SearchForm | undefined) => onPatch({ sr });
  const selected = () => [...sel];
  const selEntries = entries.filter((e) => sel.has(e.path));

  // ---- shared actions (context menus, toolbar) ----
  const myRefs = (picked: Entry[]) => picked.map((e) => refOf(leaf.id, node, e));
  /** this panel's picked entries plus whatever is selected in the other panels */
  const combine = (picked: Entry[], extra: SelRef[] = others): SelRef[] => [...myRefs(picked), ...extra];
  const download = (picked: Entry[], extra: SelRef[] = others) => {
    if (viewAs) return refuse();
    const refs = combine(picked, extra);
    const prompt = downloadConfirmPrompt(refs);
    if (prompt) setModal({ k: "download", refs, prompt });
    else downloadRefs(refs, onStatus);
  };
  const setClipboard = (mode: "copy" | "cut", picked: Entry[], extra: SelRef[] = others) => {
    if (frozen && mode === "cut") return refuse();
    if (viewAs) return refuse();
    const refs = combine(picked, extra);
    setClip({ mode, items: refs.map((r) => ({ node: r.node, path: r.path })) });
    onStatus(t(mode === "cut" ? "sel.cutToClip" : "sel.copiedToClip", { count: refs.length }));
  };
  const paste = async (dir: string) => {
    if (frozen) return refuse();
    const c = getClip();
    if (!c) return;
    const cut = c.mode === "cut";
    if (cut && c.items.every((i) => i.node === node && parent(i.path) === dir)) return onStatus(t("fp.alreadyInFolder"));
    const ok = await transferOp(cut ? "move" : "copy", c.items, node, dir);
    if (ok && cut) {
      const cur = getClip();
      if (cur && cur.mode === "cut" && cur.items.length === c.items.length && cur.items.every((x, i) => x.node === c.items[i]!.node && x.path === c.items[i]!.path)) {
        setClip(null);
      }
    }
  };
  const copyPaths = (paths: string[]) =>
    copyText(paths.join("\n")).then(
      () => onStatus(paths.length > 1 ? t("fp.copiedPaths", { count: paths.length }) : t("fp.copiedPath", { path: paths[0] ?? "" })),
      (e: Error) => onStatus(t("fp.copyPathFailed", { error: e.message }), "error"),
    );
  const duplicate = (picked: Entry[]) => run(t("fp.duplicate"), () => api.copy(node, picked.map((x) => x.path), path));
  const trashEntries = (picked: Entry[], extra: SelRef[] = others) => queueOp(t("sel.trash"), trashSpec(combine(picked, extra)));
  const peerLabel = (pr: { node: string; path: string }) => `${pr.node}:${pr.path}`;
  const diffItems = (picked: Entry[], extra: SelRef[] = others): MenuItem[] => {
    if (viewAs) return [];
    const refs = combine(picked, extra);
    if (refs.length === 2 && refs.every((r) => r.editable)) return [{ label: t("fp.diffTwoSelected"), onSelect: () => onDiff(refs.map((r) => ({ node: r.node, path: r.path }))) }];
    const files = picked.filter(canEdit);
    if (refs.length !== 1 || files.length !== 1) return [{ label: t("fp.diffWith"), disabled: true }];
    const f = { node, path: files[0]!.path };
    const sub: MenuItem[] = [
      { label: diffMarked ? t("fp.compareWithMarked") : t("fp.markForDiff"), onSelect: () => onDiff([f]) },
      ...peers.filter((pr) => pr.sel && pr.sel !== f.path || pr.sel && pr.node !== node).map((pr): MenuItem => ({ label: t("fp.selectedInPeer", { peer: peerLabel(pr), name: base(pr.sel!) }), onSelect: () => onDiff([f, { node: pr.node, path: pr.sel! }]) })),
    ];
    return [{ label: t("fp.diffWith"), sub }];
  };
  const cmpCtl = useCompareCtl();
  const cside = cmpCtl?.sideOf(leaf.id) ?? null;
  const compareItems = (): MenuItem[] => {
    if (cside && cmpCtl) return [{ label: t("fp.exitCompare"), onSelect: cmpCtl.exit }];
    if (!peers.length) return [{ label: t("fp.compareWithNeedSecond"), disabled: true }];
    return [{ label: t("fp.compareWith"), sub: peers.map((pr): MenuItem => ({ label: peerLabel(pr), onSelect: () => onCompare(pr.id) })) }];
  };
  const pasteLabel = clip
    ? (clip.items.some((i) => i.node !== node)
      ? t("fp.pasteItemsFrom", { count: clip.items.length, nodes: [...new Set(clip.items.map((i) => i.node))].join(", ") })
      : t("fp.pasteItems", { count: clip.items.length }))
    : t("common.paste");

  /** a 3D model opens in the side pane's viewer (double-click, Enter, "View 3D"), never as a download in a new tab */
  const viewModel = (en: Entry) => {
    setSel(new Set([en.path]));
    setAnchor(en.path);
    onPatch({ closed: undefined, wtPath: undefined, pe: undefined, pv: { dock: leaf.pv?.dock ?? "right", size: pvSize } });
  };
  const openFile = (en: Entry) => {
    if (isDirEntry(en)) navigate(node, en.path);
    else if (viewAs) refuse();
    else if (isModelName(en.name)) viewModel(en);
    else window.open(fileUrl(node, en.path), "_blank", "noopener");
  };
  const showMenu = (e: React.MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, items });
  };
  /** Drop saved archive/PDF passwords for these files or folders (and everything below them). */
  const forgetPasswords = (paths: string[]) =>
    void Promise.all(paths.map((p) => api.vaultForgetPath(node, p)))
      .then((rs) => {
        const n = rs.reduce((a, r) => a + r.removed, 0);
        onStatus(n ? t("fp.forgotPasswords", { count: n }) : t("fp.noSavedPassword"));
      })
      .catch((e: Error) => onStatus(e.message, "error"));
  const startCreate = (dir: string, type: "file" | "folder") => (frozen ? refuse() : dir === path && !cside && !leaf.sr ? setCreating(type) : setModal({ k: "new", dir, type }));
  const rowItemsAll = (picked: Entry[], extra: SelRef[] = others): MenuItem[] => {
    const one = picked.length === 1 ? picked[0]! : undefined;
    const pasteDir = one && isDirEntry(one) ? one.path : path;
    if (viewAs) {
      return [
        ...(one && isDirEntry(one)
          ? ([
              { label: t("fp.openFolder"), hint: "Enter", onSelect: () => openFile(one) },
              { label: t("sidebar.openInNewPanel"), onSelect: () => onOpenPanel(node, one.path) },
            ] as MenuItem[])
          : one
            ? ([{ label: t("fp.showInNewPanel"), onSelect: () => onOpenPanel(node, parent(one.path), one.path) }] as MenuItem[])
            : []),
        { label: picked.length + extra.length > 1 ? t("fp.copyPaths") : t("sidebar.copyPath"), onSelect: () => void copyPaths(combine(picked, extra).map((x) => x.path)) },
        "sep",
        { label: t("fp.properties"), hint: "Alt+Enter", onSelect: () => openProps() },
      ];
    }
    return [
      { label: one && isDirEntry(one) ? t("fp.openFolder") : t("common.open"), disabled: !one || extra.length > 0, hint: "Enter", onSelect: () => one && openFile(one) },
      ...(one && isDirEntry(one)
        ? ([
            { label: t("sidebar.openInNewPanel"), onSelect: () => onOpenPanel(node, one.path) },
            { label: isBookmarked(marks, { node, path: one.path }) ? t("sidebar.removeBookmark") : t("fp.addToBookmarks"), onSelect: () => toggleMark({ node, path: one.path }) },
          ] as MenuItem[])
        : one
          ? ([{ label: t("fp.showInNewPanel"), onSelect: () => onOpenPanel(node, parent(one.path), one.path) }] as MenuItem[])
          : []),
      ...(one && !isDirEntry(one) && isModelName(one.name) ? ([{ label: t("fp.view3d"), icon: Ic.Box, onSelect: () => viewModel(one) }] as MenuItem[]) : []),
      { label: t("fp.preview"), disabled: !one || isDirEntry(one), onSelect: showPreview },
      { label: t("common.edit"), mutates: true, disabled: !one || !canEdit(one), onSelect: () => one && setEditing({ node, path: one.path }) },
      ...diffItems(picked, extra),
      "sep",
      { label: t("common.cut"), mutates: true, hint: "Ctrl+X", onSelect: () => setClipboard("cut", picked, extra) },
      { label: t("common.copy"), hint: "Ctrl+C", onSelect: () => setClipboard("copy", picked, extra) },
      { label: t("fp.copyToFolderMenu"), onSelect: () => setModal({ k: "transfer", kind: "copy", refs: combine(picked, extra) }) },
      { label: t("fp.moveToFolderMenu"), mutates: true, onSelect: () => setModal({ k: "transfer", kind: "move", refs: combine(picked, extra) }) },
      { label: pasteDir !== path ? t("fp.pasteIntoFolder", { label: pasteLabel }) : pasteLabel, mutates: true, hint: "Ctrl+V", disabled: !clip, onSelect: () => void paste(pasteDir) },
      "sep",
      ...(one && one.type === "symlink" ? ([{ label: t("fp.editLinkTargetMenu"), mutates: true, onSelect: () => setModal({ k: "link", dir: path, existing: one }) }] as MenuItem[]) : []),
      { label: t("common.rename"), mutates: true, hint: "F2", disabled: !one || extra.length > 0, onSelect: () => one && setRenaming(one.path) },
      { label: t("fp.duplicate"), mutates: true, disabled: extra.length > 0, onSelect: () => void duplicate(picked) },
      { label: t("sel.compressMenu"), mutates: true, onSelect: () => { const groups = groupRefs(combine(picked, extra)); if (groups.length) setDialog({ k: "compress", groups }); } },
      { label: t("fp.extractMenu"), mutates: true, disabled: !(one && one.type === "file" && isArchive(one.name)), onSelect: () => one && setDialog({ k: "extract", node, archive: one.path, defaultDest: path }) },
      { label: t("fp.forgetSavedPassword"), disabled: !picked.some((x) => isDirEntry(x) || isArchive(x.name) || /\.pdf$/i.test(x.name)), onSelect: () => forgetPasswords(picked.map((x) => x.path)) },
      { label: downloadMenuLabel(combine(picked, extra)), onSelect: () => download(picked, extra) },
      "sep",
      { label: picked.length + extra.length > 1 ? t("fp.copyPaths") : t("sidebar.copyPath"), onSelect: () => void copyPaths(combine(picked, extra).map((x) => x.path)) },
      { label: t("fp.moveToTrash"), mutates: true, hint: "Del", danger: true, onSelect: () => void trashEntries(picked, extra) },
      { label: t("sel.deletePermanentlyMenu"), mutates: true, hint: "Shift+Del", danger: true, onSelect: () => setModal({ k: "del", refs: combine(picked, extra) }) },
      "sep",
      { label: t("fp.properties"), hint: "Alt+Enter", onSelect: () => openProps() },
    ];
  };
  /** Menu for a folder itself: empty space in the listing, or a breadcrumb. */
  const folderItemsAll = (dir: string, here: boolean): MenuItem[] => {
    const selectAllItem: MenuItem = { label: t("fp.selectAll"), hint: "Ctrl+A", onSelect: () => setSel(new Set(selectAllPaths(visible))) };
    if (viewAs) {
      return [
        ...(here ? [] : ([{ label: t("common.open"), onSelect: () => navigate(node, dir) }, { label: t("sidebar.openInNewPanel"), onSelect: () => onOpenPanel(node, dir) }] as MenuItem[])),
        ...(here ? ([selectAllItem, { label: t("common.refresh"), onSelect: refresh }] as MenuItem[]) : []),
        "sep",
        { label: t("sidebar.copyPath"), onSelect: () => void copyPaths([dir]) },
        "sep",
        { label: t("fp.properties"), hint: here ? "Alt+Enter" : undefined, onSelect: () => openProps(dir) },
      ];
    }
    return [
    ...(here ? [] : ([{ label: t("common.open"), onSelect: () => navigate(node, dir) }, { label: t("sidebar.openInNewPanel"), onSelect: () => onOpenPanel(node, dir) }] as MenuItem[])),
    { label: isBookmarked(marks, { node, path: dir }) ? t("sidebar.removeBookmark") : t("fp.addToBookmarks"), onSelect: () => toggleMark({ node, path: dir }) },
    { label: t("fp.newFileMenu"), mutates: true, onSelect: () => startCreate(dir, "file") },
    { label: t("fp.newFolderMenu"), mutates: true, onSelect: () => startCreate(dir, "folder") },
    { label: t("fp.newSymlinkMenu"), mutates: true, onSelect: () => setModal({ k: "link", dir }) },
    { label: pasteLabel, mutates: true, hint: here ? "Ctrl+V" : undefined, disabled: !clip, onSelect: () => void paste(dir) },
    ...(here ? ([selectAllItem, { label: t("fp.uploadMenu"), mutates: true, onSelect: () => fileInput.current?.click() }, { label: t("fp.uploadFolderMenu"), mutates: true, onSelect: () => folderInput.current?.click() }, { label: t("common.refresh"), onSelect: refresh }] as MenuItem[]) : []),
    "sep",
    ...compareItems(),
    { label: t("sidebar.copyPath"), onSelect: () => void copyPaths([dir]) },
    { label: t("fp.forgetSavedPassword"), onSelect: () => forgetPasswords([dir]) },
    { label: t("sidebar.openTrash"), mutates: true, onSelect: () => onTrash(node) },
    "sep",
    { label: t("fp.properties"), hint: here ? "Alt+Enter" : undefined, onSelect: () => openProps(dir) },
  ];
  };

  /** Menu for the picked items / for a folder: without the entries that change things on a read-only node. */
  const rowItems = (picked: Entry[], extra: SelRef[] = others) => withoutChanges(rowItemsAll(picked, extra), frozen);
  const folderItems = (dir: string, here: boolean) => withoutChanges(folderItemsAll(dir, here), frozen);

  const drop = async (e: React.DragEvent, destDir: string) => {
    if (e.dataTransfer.types.includes(PANEL_MIME)) return; // a dragged panel: the dock slot handles it
    e.preventDefault();
    e.stopPropagation();
    setOver(null);
    if (frozen) return refuse();
    const src = getDrag(e);
    // dragging out of a read-only node copies (a move would remove from it)
    const copy = dragCopies(e.ctrlKey, e.altKey, !!src && frozenNode(src.node));
    if (src) {
      if (src.node === node && src.paths.every((p) => parent(p) === destDir) && !copy) return;
      await transferOp(copy ? "copy" : "move", src.paths.map((p) => ({ node: src.node, path: p })), node, destDir);
    } else if (hasFiles(e)) {
      // Entries are only readable during the event, so take them before awaiting anything.
      const dropped = dropEntries(e.dataTransfer);
      onStatus(t("fp.readingDropped"));
      try {
        const { picked, dirs } = await gatherDrop(dropped);
        if (!picked.length && !dirs.length) return onStatus(t("fp.nothingToUpload"));
        enqueueUpload(node, destDir, picked, dirs);
        onStatus(dirs.length ? t("fp.uploadingFilesInFolders", { files: picked.length, dirs: dirs.length }) : t("fp.uploadingFiles", { count: picked.length }));
      } catch (err) {
        onStatus(t("fp.uploadFailed", { error: (err as Error).message }), "error");
      }
    }
  };
  const dragOver = (e: React.DragEvent, target: string) => {
    if (frozen) return;
    if (!getDrag(e) && !hasFiles(e) && !Array.from(e.dataTransfer.types).includes("application/x-filedeck")) return;
    e.preventDefault();
    e.stopPropagation();
    const fromFrozen = getDrag(e);
    e.dataTransfer.dropEffect = dragCopies(e.ctrlKey, e.altKey, !!fromFrozen && frozenNode(fromFrozen.node)) ? "copy" : "move";
    setOver(target);
  };

  const crumbs = path.split("/").filter(Boolean);
  const columns = useColumns();
  const sortBy = (key: SortKey) => setSort((s) => ({ key, asc: s.key === key ? !s.asc : true }));
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const closeSide = () => {
    if (gitDiff) return setGitDiff(null);
    if (editing) return setEditing(null);
    // Closing marks the selected file's preview closed (Properties must not reveal it either) and drops the empty-state flag.
    const closed = only && !isDirEntry(only) ? only.path : undefined;
    setPropsFor(null);
    onPatch({ closed, pe: undefined, ...(propsOpen ? { pv: { dock: leaf.pv?.dock ?? "right", size: pvSize } } : {}) });
  };
  const paneExtra = (
    <span className="pv-extra">
      {!editing && !gitDiff && (
        <span className="pv-dock pv-switch" role="group" aria-label={t("fp.sidePanelContent")}>
          <Tip label={isPreviewableEntry(only) ? t("fp.previewSelectedTip") : t("fp.selectOneToPreviewTip")}>
            <button type="button" className={"pv-dockbtn" + (!propsOpen ? " on" : "")} aria-pressed={!propsOpen} aria-label={t("fp.preview")} onClick={showPreview}><Ic.Eye /></button>
          </Tip>
          <Tip label={t("fp.propertiesActiveTip")} shortcut="Alt+Enter">
            <button type="button" className={"pv-dockbtn" + (propsOpen ? " on" : "")} aria-pressed={propsOpen} aria-label={t("fp.properties")} onClick={() => openProps()}><Ic.Info /></button>
          </Tip>
        </span>
      )}
      <span className="pv-dock">
        <Dropdown
          id={`pv-dock-${leaf.id}`}
          label={t("fp.sidePanelPosition")}
          iconOnly
          className="pv-dockbtn"
          triggerRef={dockSelectRef}
          value={dock}
          options={DOCKS.map((d) => ({ value: d.dock, label: t(d.key) + (narrow && d.dock === "left" ? t("fp.dock.stacksTop") : narrow && d.dock === "right" ? t("fp.dock.stacksBelow") : ""), Icon: d.icon }))}
          onChange={(v) => { restoreDockSelectFocus.current = true; setDock(v as Dock); }}
        />
        {!gitDiff && !editing && (
          <Tip label={propsOpen && !editing ? t("fp.closeProperties") : t("fp.closePreview")}>
            <button
              type="button"
              className="pv-dockbtn"
              aria-label={propsOpen && !editing ? t("fp.closeProperties") : t("fp.closePreview")}
              onClick={closeSide}
            >
              <X />
            </button>
          </Tip>
        )}
      </span>
    </span>
  );
  // Nothing selected: Properties shows the open folder itself.
  const folderProps = !propsFor && sel.size <= 1 && !cursor;
  const propsKey = propsFor ?? (sel.size > 1 ? null : cursor ?? path);
  const paneHeading = `${leaf.id}-side-title`;
  const propsPane =
    propsKey !== null ? (
      <div className="pv" role="region" aria-labelledby={paneHeading}>
        <div className="pv-head">
          <h2 id={paneHeading} className="pv-title">
            <span className="sr-only">{t("fp.propertiesOf")}</span>
            <Tip label={propsKey} fill><span>{propsKey === "/" ? `${node}:/` : base(propsKey)}</span></Tip>
          </h2>
          <span className="muted">{propsFor || folderProps ? t("col.folder") : t("fp.active")}</span>
          {paneExtra}
        </div>
        <div className="pv-body pp-body" data-testid="git-branch-diff-scroll">
          <PropertiesPanel key={`${node}\0${propsKey}`} node={node} path={propsKey} {...(!propsFor && only ? { entry: only } : {})} onChanged={refresh} onStatus={onStatus} gitTick={tick} selectedTab={leaf.pt ?? "details"} onTabChange={(pt) => onPatch({ pt })} onReveal={(p) => goTo(node, parent(p), p)} onOpenWorktree={(p) => { setClosedFor(null); setPropsFor(null); navigate(node, p); }} worktreeHref={(p) => workspaceUrl({ tree: { kind: "leaf", id: leaf.id, node, path: p, pv: { dock: leaf.pv?.dock ?? "right", size: leaf.pv?.size ?? 40, tab: "props" }, pt: "git" }, active: leaf.id }, splitWorkspacePath(location.pathname)?.basePath ?? splitConnectionPath(location.pathname).basePath)} {...(onDiffHead ? { onDiffHead: (p: string) => onDiffHead(node, p) } : {})} />
        </div>
      </div>
    ) : sel.size > 1 ? (
      <div className="pv" role="region" aria-labelledby={paneHeading}>
        <div className="pv-head">
          <h2 id={paneHeading} className="pv-title"><span className="sr-only">{t("fp.propertiesOf")}</span>{t("common.itemCount", { count: formatNumber(sel.size) })}</h2>
          <span className="muted">{t("fp.selected")}</span>
          {paneExtra}
        </div>
        <div className="pv-body pp-body"><PropertiesMulti entries={selEntries} /></div>
      </div>
    ) : null; // no active item: no side panel at all (no placeholder, no folder fallback)
  const pane = cside ? null : editing ? (
    <ErrorBoundary what={t("fp.errorBoundary.editor")} resetKeys={[editing.node, editing.path]} onClose={() => setEditing(null)}>
      <Suspense fallback={<div className="pad muted">{t("app.loadingEditor")}</div>}>
        <TextEditor key={editing.node + editing.path} file={editing} inline onClose={() => setEditing(null)} onStatus={onStatus} extra={paneExtra} />
      </Suspense>
    </ErrorBoundary>
  ) : gitDiff ? (
    <ErrorBoundary what={t("app.errorBoundary.diff")} resetKeys={[gitDiff.node, gitDiff.path, gitDiff.rev]} onClose={() => setGitDiff(null)}>
      <Suspense fallback={<div className="pad muted">{t("app.loadingEditor")}</div>}>
        <DiffViewer left={gitDiff} right={{ node: gitDiff.node, path: gitDiff.path }} inPane onClose={() => setGitDiff(null)} onStatus={onStatus} extra={paneExtra} />
      </Suspense>
    </ErrorBoundary>
  ) : propsOpen ? (
    propsPane
  ) : previewEntry ? (
    <Preview node={node} entry={previewEntry} onEdit={frozen ? undefined : (n, p) => setEditing({ node: n, path: p })} extra={paneExtra} />
  ) : emptyOpen ? (
    <div className="pv" role="region" aria-labelledby={paneHeading}>
      <div className="pv-head">
        <h2 id={paneHeading} className="pv-title">{t("fp.preview")}</h2>
        {paneExtra}
      </div>
      <div className="pv-body pp-empty"><p className="muted pad">{t("fp.selectFileToPreview")}</p></div>
    </div>
  ) : null;
  // ---- bookmarks ----
  const marks = useBookmarks();
  const here = { node, path };
  const toggleMark = (l: Loc) => {
    onStatus(t(isBookmarked(marks, l) ? "fp.removedBookmark" : "fp.bookmarked", { target: `${l.node}:${l.path}` }));
    toggleBookmark(l);
  };

  // Shared by the list rows and the grid tiles: selection, open, context menu, drag and drop.
  const itemProps = (en: Entry, isDir: boolean, cls: string, index: number, role: "row" | "option") => ({
    id: rowId(listId, index),
    role,
    ...(role === "option" && tileBox.current.height ? { style: { height: Math.ceil(tileBox.current.height) } } : {}),
    ...(role === "row" ? { "aria-rowindex": index + 2 } : { "aria-setsize": visible.length, "aria-posinset": index + 1 }),
    "aria-selected": sel.has(en.path),
    "data-path": en.path,
    className: cls + (sel.has(en.path) ? "sel " : "") + (cursor === en.path ? (sel.has(en.path) ? "cur " : "cur act ") : "") + (over === en.path ? "drop" : ""),
    draggable: true,
    onClick: (e: React.MouseEvent) => click(e, en),
    onDoubleClick: () => open(en),
    onAuxClick: isDir ? (e: React.MouseEvent) => e.button === 1 && (e.preventDefault(), onOpenPanel(node, en.path)) : undefined,
    onContextMenu: (e: React.MouseEvent) => {
      onFocus();
      const inSel = sel.has(en.path);
      const picked = inSel ? entries.filter((x) => sel.has(x.path)) : [en];
      if (!inSel) {
        onClearOthers();
        setSel(new Set([en.path]));
        setAnchor(en.path);
        setCursor(en.path);
      }
      showMenu(e, rowItems(picked, inSel ? others : []));
    },
    onDragStart: (e: React.DragEvent) => {
      const paths = sel.has(en.path) ? selected() : [en.path];
      if (!sel.has(en.path)) (onClearOthers(), setSel(new Set([en.path])), setCursor(en.path));
      setDrag(e, { node, paths }, frozen);
    },
    onDragOver: isDir ? (e: React.DragEvent) => dragOver(e, en.path) : undefined,
    onDrop: isDir ? (e: React.DragEvent) => drop(e, en.path) : undefined,
  });
  const nameEditor = (en: Entry) =>
    renaming === en.path ? (
      // A textarea so a name wider than the list wraps onto extra lines instead of scrolling out of view.
      <textarea
        className="rn-input"
        rows={1}
        spellCheck={false}
        aria-label={t("fp.newNameFor", { name: en.name })}
        defaultValue={en.name}
        style={{ "--rn-w": `${Math.min(Math.max(en.name.length + 3, 12), 80)}ch` } as React.CSSProperties}
        ref={(el) => {
          if (!el || el.dataset.init) return;
          el.dataset.init = "1";
          // grow over the columns to the right, but never past the visible list edge (that would scroll the list)
          const box = el.closest(".fp-scroll");
          if (box && !el.closest(".tile")) el.style.maxWidth = `${Math.max(box.clientWidth - (el.getBoundingClientRect().left - box.getBoundingClientRect().left) - 8, 192)}px`;
          el.style.height = "auto";
          el.style.height = `${el.scrollHeight}px`;
          el.focus({ preventScroll: true });
          // select the stem like a desktop file manager: "report.final.pdf" selects "report.final"
          const dot = en.name.lastIndexOf(".");
          el.setSelectionRange(0, dot > 0 && en.type !== "dir" ? dot : en.name.length);
        }}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onChange={(e) => {
          const el = e.currentTarget;
          // file names never hold newlines: strip them (paste) and regrow to the wrapped height
          if (/[\r\n]/.test(el.value)) el.value = el.value.replace(/[\r\n]+/g, "");
          el.style.height = "auto";
          el.style.height = `${el.scrollHeight}px`;
        }}
        onBlur={() => setRenaming(null)}
        onKeyDown={(e) => {
          if (isComposing(e)) return;
          if (e.key === "Escape") (setRenaming(null), focusList());
          if (e.key === "Enter") {
            e.preventDefault();
            const v = e.currentTarget.value.trim();
            if (v && v !== en.name) {
              const bad = plainNameError(v);
              if (bad) return onStatus(t("fp.renameFailed", { error: bad }), "error"); // stay in the editor so the name can be corrected
            }
            setRenaming(null);
            focusList();
            if (v && v !== en.name) void run(t("common.rename"), () => api.rename(node, en.path, join(parent(en.path), v)));
          }
        }}
      />
    ) : (
      <span className="nm">{en.name}</span>
    );
  const createInput = creating ? (
    <input
      className="cr-input"
      autoFocus
      aria-label={creating === "file" ? t("fp.newFileNameAria") : t("fp.newFolderNameAria")}
      aria-invalid={!!err || undefined}
      aria-describedby={err ? createErrorId : undefined}
      placeholder={creating === "file" ? t("fp.newFilePlaceholder") : t("fp.newFolderPlaceholder")}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => setCreating(null)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (isComposing(e)) return;
        if (e.key === "Escape") return (setCreating(null), focusList());
        if (e.key !== "Enter") return;
        const v = e.currentTarget.value.trim();
        if (plainNameError(v)) return setErr(plainNameError(v));
        const target = join(path, v);
        const kind = creating;
        setCreating(null);
        focusList();
        void run(kind === "file" ? t("fp.createFile") : t("fp.createFolder"), () => (kind === "file" ? createFile(node, target) : api.mkdir(node, target))).then(() => scrollTo.current = target);
      }}
    />
  ) : null;
  // ---- parent-folder row (setting: "..", "Up" or hidden); not part of the entries, so never selected or counted ----
  // none at / and none at a granted folder: above it the account has no access
  const upOk = canGoUp({ roots }, path);
  // a folder above or outside the granted ones (typed, an old bookmark, a recent location): offer the home folder, no silent redirect
  const noAccess = listFail ? noAccessHome({ roots }, path, listFail) : null;
  // a source the account has no grant for is not in the node list, and the hub refuses it with 403: one plain state, never content
  const noAccessStore = !!listFail && (listFail as { status?: number }).status === 403 && !!nodeList && !nodeInfo;
  const parentPath = upOk ? parent(path) : null;
  const showUp = parentPath !== null && upRow !== "hidden";
  const upLabel = upRow === "up" ? t("common.up") : "..";
  const upDrop = {
    onDragOver: (e: React.DragEvent) => parentPath !== null && dragOver(e, UP_DROP),
    onDrop: (e: React.DragEvent) => parentPath !== null && drop(e, parentPath),
  };
  const goUp = () => {
    onFocus();
    if (parentPath !== null) navigate(node, parentPath);
  };
  // ---- windowed rendering: only the rows near the viewport are in the DOM ----
  const grid = view === "grid";
  /** grid view: the "up" tile and the new-item tile sit in the first cells, in front of the entries */
  const leadCells = grid ? (showUp ? 1 : 0) + (createInput ? 1 : 0) : 0;
  const totalCells = visible.length + leadCells;
  const windowOpts = grid ? { overscan: OVERSCAN_TILE_ROWS, chunk: CHUNK_TILE_ROWS } : { overscan: OVERSCAN_ROWS, chunk: CHUNK_ROWS };
  const totalRef = useRef(0);
  totalRef.current = totalCells;
  const updateWin = useCallback(() => {
    const sc = listRef.current;
    if (!sc) return;
    const g = geoRef.current;
    const next = windowFor(totalRef.current, sc.scrollTop, sc.clientHeight, g, windowOpts);
    setWin((w) => (w.first === next.first && w.last === next.last ? w : next));
  }, [grid]); // eslint-disable-line react-hooks/exhaustive-deps
  // Measure what is on screen after every render: the row pitch follows the presentation settings and the column widths without any
  // fixed number here. State changes only when a measurement changes, so this settles in one more pass.
  useLayoutEffect(() => {
    const sc = listRef.current;
    if (!sc) return;
    // Window bounds first: an empty window has no rows to measure, and would otherwise never grow when the entries arrive.
    const top = sc.getBoundingClientRect().top - sc.scrollTop;
    const g = geoRef.current;
    if (grid) {
      const box = sc.querySelector<HTMLElement>(".fp-grid");
      const tiles = Array.from(sc.querySelectorAll<HTMLElement>(".fp-grid > .tile:not(.skel)"));
      if (!box || !tiles.length) return updateWin(); // nothing to measure yet: keep the last geometry, but the window still follows the item count
      const cs = getComputedStyle(box);
      const gap = parseFloat(cs.rowGap) || 0;
      const t0 = tiles[0]!.getBoundingClientRect();
      // the number of columns the grid resolves to, not a count of the tiles that happen to be on screen
      const across = Math.max(1, cs.gridTemplateColumns.split(/\s+/).filter(Boolean).length);
      g.offset = box.getBoundingClientRect().top - top + (parseFloat(cs.paddingTop) || 0);
      const w = Math.round(t0.width);
      if (tileBox.current.width !== w) tileBox.current = { width: w, height: 0 };
      tileBox.current.height = Math.max(tileBox.current.height, ...tiles.map((t) => Math.max(t.scrollHeight, t.getBoundingClientRect().height)));
      g.pitch = Math.max(1, Math.ceil(tileBox.current.height) + gap);
      g.perRow = across;
      g.gap = gap;
      g.edge = 0;
    } else {
      const rows = Array.from(sc.querySelectorAll<HTMLElement>("tbody > tr[data-path]"));
      const spacer = sc.querySelector<HTMLElement>("tr[data-wtop]");
      if (!rows.length || !spacer) return updateWin();
      const r0 = rows[0]!.getBoundingClientRect();
      g.pitch = Math.max(1, rows.length > 1 ? rows[1]!.getBoundingClientRect().top - r0.top : r0.height);
      g.offset = spacer.getBoundingClientRect().top - top;
      g.perRow = 1;
      g.gap = 0;
      g.edge = sc.querySelector("thead")?.getBoundingClientRect().height ?? 0;
    }
    setPitch((p) => (Math.abs(p - g.pitch) < 0.01 ? p : g.pitch));
    setPerRow((n) => (n === g.perRow ? n : g.perRow));
    updateWin();
  });
  // The viewport can change size (window, splitter, side pane) without a scroll.
  useEffect(() => {
    const sc = listRef.current;
    if (!sc || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => updateWin());
    ro.observe(sc);
    return () => ro.disconnect();
  }, [updateWin, listRef.current]); // eslint-disable-line react-hooks/exhaustive-deps
  const scrollFrame = useRef(0);
  const onListScroll = () => {
    if (scrollFrame.current) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      updateWin();
    });
  };
  useEffect(() => () => cancelAnimationFrame(scrollFrame.current), []);
  /** entries rendered: cells [first, last) of the grid, minus the leading tiles, or items [first, last) of the list */
  const dataFrom = Math.max(0, win.first - leadCells);
  const dataTo = Math.min(visible.length, Math.max(0, win.last - leadCells));
  const rowsShown = dataTo > dataFrom ? visible.slice(dataFrom, dataTo) : [];
  const leadShown = win.first === 0;
  const aboveRows = Math.floor(win.first / perRow);
  const belowRows = Math.max(0, Math.ceil(totalCells / perRow) - Math.ceil(win.last / perRow));
  const cursorAt = cursor ? rowsShown.findIndex((x) => x.path === cursor) : -1;
  const activeRowId = cursorAt >= 0 ? rowId(listId, dataFrom + cursorAt) : undefined;
  const announced = listAnnouncement({ loading, streaming, total: entries.length, shown: visible.length, filtered: !!filter.trim(), error: !!err });
  // Counts change while a filter is typed: settle for a moment so a screen reader says the last one, not each.
  const [listSays, setListSays] = useState("");
  useEffect(() => {
    const t = window.setTimeout(() => setListSays(announced), announced ? 500 : 0);
    return () => window.clearTimeout(t);
  }, [announced]);
  const searchView = leaf.sr ? (
    <SearchView node={node} dir={path} hidden={hidden} form={leaf.sr} onForm={setSearch} onClose={() => (setSearch(undefined), setTimeout(() => secRef.current?.focus(), 0))} onReveal={revealHit} onOpen={openHit} onStatus={onStatus} />
  ) : null;
  const listing = cside && cmpCtl ? <Suspense fallback={null}><CompareBody ctl={cmpCtl} side={cside} /></Suspense> : searchView ?? (
      <div
        ref={listRef}
        className="fp-scroll"
        tabIndex={0}
        role={view === "grid" ? "listbox" : "grid"}
        aria-multiselectable="true"
        aria-busy={loading}
        aria-activedescendant={activeRowId}
        aria-label={t("fp.filesInAria", { path, node })}
        data-path={path}
        data-node={node}
        onScroll={onListScroll}
        {...(view !== "grid" ? { "aria-rowcount": visible.length + 1 } : {})}
        onFocus={(e) => {
          listHadFocus.current = true;
          const row = (e.target as HTMLElement).closest<HTMLElement>("tr.up");
          if (row) revealRow(e.currentTarget, row);
          // Tabbing into the list selects the first entry so the arrow keys have somewhere to start. A mouse click
          // also focuses the list but must not: selecting (and scrolling to) the first row between mousedown and
          // mouseup made clicks on rows further down land elsewhere. :focus-visible is true for keyboard focus only.
          if (e.target === e.currentTarget && !skipFocusSelect.current && sel.size === 0 && e.currentTarget.matches(":focus-visible")) {
            const keep = cursor ? visible.find((x) => x.path === cursor) : undefined;
            const go = keep ?? visible[0];
            if (go) selectOnly(go.path);
          }
        }}
        onBlur={(e) => {
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) listHadFocus.current = false;
        }}
        onClick={(e) => e.target === e.currentTarget && (onClearOthers(), setSel(new Set()), setCursor(null))}
        onContextMenu={(e) => {
          onFocus();
          onClearOthers();
          setSel(new Set());
          showMenu(e, folderItems(path, true));
        }}
      >
        {view === "grid" ? (
          <div className="fp-grid" role="presentation">
            {showUp && leadShown && (
              // Not an option of the list (it is not a file): Backspace and Alt+Up do the same from the keyboard.
              <div className={"tile up" + (over === UP_DROP ? " drop" : "")} aria-hidden="true" onClick={goUp} {...upDrop}>
                <div className="tile-img"><span className="tile-ico"><CornerLeftUp /></span></div>
                <div className="tile-name"><button type="button" className="up-btn" tabIndex={-1} aria-label={t("fp.upOneFolderTo", { path: parentPath ?? "" })}>{upLabel}</button></div>
              </div>
            )}
            {loading && <SkeletonTiles />}
            {createInput && leadShown && (
              <div className="tile creating">
                <div className="tile-img"><span className="tile-ico">{creating === "file" ? <Ic.FilePlus /> : <Ic.FolderPlus />}</span></div>
                <div className="tile-name">{createInput}</div>
              </div>
            )}
            {aboveRows > 0 && <div data-wtop aria-hidden="true" className="wspace" style={{ gridColumn: "1 / -1", pointerEvents: "none", height: spacerHeight(aboveRows, pitch, geoRef.current.gap) }} />}
            {rowsShown.map((en, i) => {
              const isDir = !!(en.type === "dir" || en.linkDir);
              return (
                <div key={en.path} aria-label={`${entryKind(en)} ${en.name}`} {...itemProps(en, isDir, "tile ", dataFrom + i, "option")}>
                  <Thumb node={node} entry={en} isDir={isDir} />
                  {renaming === en.path ? (
                    // no Tip here: its wrapper clips overflow and its bubble would cover the editor
                    <div className="tile-name renaming">{nameEditor(en)}</div>
                  ) : (
                    <Tip label={en.name} fill><div className="tile-name">{nameEditor(en)}</div></Tip>
                  )}
                  {gitMark(en, isDir) && <div className="tile-git">{gitMark(en, isDir)}</div>}
                </div>
              );
            })}
            {belowRows > 0 && <div aria-hidden="true" className="wspace" style={{ gridColumn: "1 / -1", pointerEvents: "none", height: spacerHeight(belowRows, pitch, geoRef.current.gap) }} />}
          </div>
        ) : (
        <table className="ft cols" role="presentation" style={tableStyle(columns.state, gitCol)}>
          <ColGroup state={columns.state} cols={columns.cols} git={gitCol} />
          <thead
            role="rowgroup"
            onPointerUp={(e) => {
              // A header click (sort, resize handle) leaves focus on the header or the body; hand it back to the list
              // so keyboard navigation shows as focused. Right click opens the column menu, which owns focus.
              if (e.button === 0) listRef.current?.focus({ preventScroll: true });
            }}
          >
            <HeaderRow s={columns.state} cols={columns.cols} git={gitCol} sort={sort} onSort={sortBy} onMenu={(x, y, items) => setMenu({ x, y, items })} />
          </thead>
          <tbody role="rowgroup">
            {showUp && (
              <tr role="row" className={"up" + (over === UP_DROP ? " drop" : "")} onClick={goUp} {...upDrop}>
                <td role="gridcell" className="name">
                  <div className="fl">
                    <CornerLeftUp className="ico" />
                    <button type="button" className="up-btn" aria-label={t("fp.upOneFolderTo", { path: parentPath ?? "" })}>{upLabel}</button>
                  </div>
                </td>
                {gitCol && <td role="gridcell" />}
                {columns.cols.slice(1).map((c) => <td key={c.id} role="gridcell" className={c.align ? "num" : "txt"} />)}
                <FillCell />
              </tr>
            )}
            {loading && <SkeletonRows />}
            {createInput && (
              <tr role="row" className="creating">
                <td role="gridcell" className="name" colSpan={cellCount(columns.cols, gitCol)}>
                  <div className="cr">{creating === "file" ? <Ic.FilePlus className="ico" /> : <Ic.FolderPlus className="ico" />}{createInput}</div>
                </td>
              </tr>
            )}
            <tr data-wtop role="row" aria-hidden="true" className="wspace" style={{ height: spacerHeight(aboveRows, pitch), pointerEvents: "none" }}>
              <td role="gridcell" colSpan={cellCount(columns.cols, gitCol)} style={{ height: spacerHeight(aboveRows, pitch), padding: 0, border: 0, lineHeight: 0 }} />
            </tr>
            {rowsShown.map((en, i) => {
              const isDir = !!(en.type === "dir" || en.linkDir);
              const stored = en.type === "dir" && !en.locked ? sizes.get(en.name) : undefined;
              const calculating = isDir && sizeJobLive(sizeJobs.get(en.path));
              return (
                <tr key={en.path} {...itemProps(en, isDir, "", dataFrom + i, "row")} aria-description={
                  calculating ? t("fp.calculatingSize") : stored ? sizeAge(stored) : isDir ? t("col.sizeUnknown") : undefined
                }>
                  <td role="gridcell" className={"name" + (renaming === en.path ? " renaming" : "")}>
                    <FileIcon className="ico" dir={isDir} type={en.type} locked={!!en.locked} />
                    <span className="visually-hidden">{entryKind(en)}, </span>
                    {en.locked && <span className="visually-hidden">{t("fp.hiddenByPolicyAria")}</span>}
                    {nameEditor(en)}
                    {gitCol && <div className="git-inline">{gitMark(en, isDir)}</div>}
                    {en.type === "symlink" && (
                      <Tip label={en.broken ? t("fp.brokenLinkTip", { target: en.target ?? "" }) : t("fp.linkToTip", { target: en.target ?? "" })}>
                        <span className={"ln-target" + (en.broken ? " broken" : "")}>
                          {en.broken && <span className="visually-hidden">{t("fp.brokenLinkSr")}</span>}
                          <ArrowRight /> {en.target}
                        </span>
                      </Tip>
                    )}
                  </td>
                  {gitCol && <td role="gridcell" className="git-td">{gitMark(en, isDir)}</td>}
                  {columns.cols.slice(1).map((c) => dataCell(c, en, isDir, stored, calculating, sizesTruncated))}
                  <FillCell />
                </tr>
              );
            })}
            {belowRows > 0 && (
              <tr role="row" aria-hidden="true" className="wspace" style={{ height: spacerHeight(belowRows, pitch), pointerEvents: "none" }}>
                <td role="gridcell" colSpan={cellCount(columns.cols, gitCol)} style={{ height: spacerHeight(belowRows, pitch), padding: 0, border: 0, lineHeight: 0 }} />
              </tr>
            )}
          </tbody>
        </table>
        )}
        {/* Shown text only: it is not a row of the list, and the live region below says the same once the list has settled. */}
        {streaming && <div className="muted pad fp-streaming" aria-hidden="true">{t("fp.loadingEntries", { count: formatNumber(entries.length) })}</div>}
        {!loading && !entries.length && !err && !creating && <div className="muted pad" aria-hidden="true">{frozen ? t("fp.emptyFolder") : t("fp.emptyFolderDrop")}</div>}
        {isStore && !loading && !streaming && !noAccessStore && (entries.length > 0 || !err) && <StoreSummary entries={entries} complete={!err && !listFail} buckets={path === "/"} />}
        {entries.length > 0 && !visible.length && <div className="muted pad" aria-hidden="true">{t("fp.noFilterMatch")}</div>}
      </div>
  );
  // ---- keyboard ----
  const selectOnly = (p: string) => {
    onClearOthers();
    setSel(new Set([p]));
    setAnchor(p);
    setCursor(p);
  };
  /** Scroll so entry `at` (index in the filtered listing) is in view: from the rendered row when there is one, else from the measured geometry. */
  const scrollEntryIntoView = (at: number, block: "nearest" | "center") => {
    const sc = listRef.current;
    if (!sc || at < 0) return;
    const g = geoRef.current;
    const row = sc.querySelector<HTMLElement>(`[data-path="${CSS.escape(visible[at]?.path ?? "")}"]`);
    // A table row at the top edge would sit under the sticky header: the geometry below accounts for the header too.
    if (row && block === "nearest" && at > 0) {
      if (row.tagName === "TR") revealRow(sc, row);
      else row.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
    // the first entry: show everything above it too (the "up" row)
    const target = at === 0 && block === "nearest" ? 0 : scrollTopFor(at + leadCells, sc.scrollTop, sc.clientHeight, g, g.edge, block);
    if (target !== null) sc.scrollTop = target;
  };
  useEffect(() => {
    if (!cursor) return;
    scrollEntryIntoView(visible.findIndex((x) => x.path === cursor), "nearest");
  }, [cursor]); // eslint-disable-line react-hooks/exhaustive-deps
  // The row pitch is measured from what is on screen and can change as tiles load: keep the active entry where the user put it.
  const geoSeen = useRef(`${pitch}|${perRow}`);
  useEffect(() => {
    if (geoSeen.current === `${pitch}|${perRow}`) return;
    geoSeen.current = `${pitch}|${perRow}`;
    if (cursor && listHadFocus.current) scrollEntryIntoView(visible.findIndex((x) => x.path === cursor), "nearest");
  }, [pitch, perRow]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const p = scrollTo.current;
    if (!p || !entries.some((e) => e.path === p)) return;
    const at = visible.findIndex((e) => e.path === p);
    if (at < 0) return;
    scrollTo.current = null;
    setTimeout(() => scrollEntryIntoView(at, "center"), 0);
  }, [entries, visible]); // eslint-disable-line react-hooks/exhaustive-deps
  const toOther = (op: "copy" | "move") => {
    if (frozen && op === "move") return refuse();
    if (!next) return onStatus(t("fp.openSecondPanelFirst"));
    const refs = combine(selEntries);
    if (!refs.length) return;
    void transferOp(op, refs, next.node, next.path);
  };
  function onKeyDown(e: React.KeyboardEvent) {
    if (menu || modal || dialog) return;
    const t = e.target as HTMLElement;
    if (t.closest('input,textarea,select,[contenteditable=true],.monaco-editor,dialog,[role="dialog"]')) return;
    if (t.closest("button") && (e.key === "Enter" || e.key === " ")) return;
    if (cside && cmpCtl && e.key !== "Tab" && !(e.altKey && e.key !== "ArrowUp")) {
      if (cmpCtl.onKey(cside, e)) (e.preventDefault(), e.stopPropagation());
      return;
    }
    // File-selection and row actions belong to the file viewport. Let tabs,
    // toolbar buttons, and other focusable widgets keep their own Home/End,
    // Delete, Ctrl+A, and arrow-key behaviour. Alt panel commands remain
    // available from panel chrome for keyboard users.
    const inFileArea = e.target === e.currentTarget || !!t.closest(".fp-scroll");
    if (!inFileArea && !e.altKey) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key;
    const hasText = !!window.getSelection()?.toString();
    const idx = cursor ? visible.findIndex((x) => x.path === cursor) : -1;
    const moveTo = (i: number) => {
      const en = visible[Math.max(0, Math.min(visible.length - 1, i))];
      if (!en) return;
      setCursor(en.path);
      if (e.shiftKey) {
        const a = visible.findIndex((x) => x.path === (anchor ?? en.path));
        const b = visible.findIndex((x) => x.path === en.path);
        setSel(new Set(visible.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.path)));
        if (!anchor) setAnchor(en.path);
      } else selectOnly(en.path);
    };
    const handled = (() => {
      if (e.altKey && e.shiftKey && !mod && key.startsWith("Arrow") && onDock) return onDock(key);
      // While the search results are open the panel's own selection is hidden: no file operations by key.
      if (leaf.sr && !(key === "Tab" || key === "?" || (e.altKey && !mod && "nurcpNURCP".includes(key)) || (mod && e.shiftKey && key.toLowerCase() === "f") || (e.altKey && !mod && (key === "PageDown" || key === "PageUp")))) return false;
      if (!mod && !e.altKey) {
        const r = typeAheadMatch(visible, cursor, key, typeAhead.current, Date.now());
        if (r) {
          typeAhead.current = r.state;
          if (r.match) selectOnly(r.match.path);
          if (r.match || r.continued) return true;
        }
      }
      if (key === "?" && !mod) return onHelp(), true;
      // a read-only node: the keys that write into it or remove from it say so and do nothing (Ctrl+C and F5 copy out, which only reads)
      if (frozen && keyChanges(key, mod, e.altKey, e.shiftKey)) return refuse(), true;
      // Folder actions that used to live only in the header "more" menu (also in the right-click menu of the list and the breadcrumb).
      if (e.altKey && !mod && !e.shiftKey && key.toLowerCase() === "n") return startCreate(path, "file"), true;
      if (e.altKey && !mod && !e.shiftKey && key.toLowerCase() === "u") return fileInput.current?.click(), true;
      if (e.altKey && !mod && !e.shiftKey && key.toLowerCase() === "r") return refresh(), true;
      if (e.altKey && !mod && !e.shiftKey && key.toLowerCase() === "c") return void copyPaths([path]), true;
      // Keyboard alternative to Ctrl/Cmd+click: add this panel to (or remove it from) the selected panels.
      if (e.altKey && !mod && !e.shiftKey && key.toLowerCase() === "p") return onTogglePanel(), true;
      // Quick switch between the panels' lists; Tab keeps its normal order so every control stays reachable.
      if (e.altKey && !mod && !e.shiftKey && (key === "PageDown" || key === "PageUp")) return onSwitch(key === "PageDown" ? 1 : -1);
      if (mod && e.shiftKey && key.toLowerCase() === "f") return setSearch(leaf.sr ?? EMPTY_SEARCH), true;
      if (mod && key.toLowerCase() === "f") {
        if (filterInput.current) {
          filterInput.current.focus();
          filterInput.current.select();
        } else setFilterOpen(true); // the input autofocuses when it mounts
        return true;
      }
      if (mod && key.toLowerCase() === "a") return !hasText && (setSel(new Set(selectAllPaths(visible))), true);
      if (mod && key.toLowerCase() === "c") return !hasText && combine(selEntries).length > 0 && (setClipboard("copy", selEntries), true);
      if (mod && key.toLowerCase() === "x") return combine(selEntries).length > 0 && (setClipboard("cut", selEntries), true);
      if (mod && key.toLowerCase() === "v") return !!getClip() && (void paste(path), true);
      // Grid: left/right step one tile, up/down one row (columns measured from the layout).
      const cols = (() => {
        if (view !== "grid") return 1;
        const tiles = Array.from(secRef.current?.querySelectorAll<HTMLElement>(".tile") ?? []);
        const top = tiles[0]?.offsetTop;
        return Math.max(1, tiles.findIndex((t) => t.offsetTop !== top) < 0 ? tiles.length : tiles.findIndex((t) => t.offsetTop !== top));
      })();
      if (view === "grid" && key === "ArrowRight") return moveTo(idx + 1), true;
      if (view === "grid" && key === "ArrowLeft") return moveTo(idx < 0 ? 0 : idx - 1), true;
      if (key === "ArrowDown") return moveTo(idx + cols), true;
      if (key === "ArrowUp") return moveTo(idx < 0 ? 0 : idx - cols), true;
      if (key === "Home") return moveTo(0), true;
      if (key === "End") return moveTo(visible.length - 1), true;
      if (key === "PageDown") return moveTo(idx + 10), true;
      if (key === "PageUp") return moveTo(idx - 10), true;
      if (key === "Enter" && e.altKey && !mod) return (sideView === "props" ? closeSide() : openProps()), true;
      if (key === "Enter" && !mod) {
        const en = visible[idx];
        return !!en && (open(en), true);
      }
      if (e.altKey && !mod && (key === "ArrowLeft" || key === "ArrowRight")) return histGo(key === "ArrowLeft" ? -1 : 1), true;
      if (key === "Backspace" || (e.altKey && key === "ArrowUp")) return upOk && (navigate(node, parent(path)), true);
      if (key === "F2") return selEntries.length === 1 && (setRenaming(selEntries[0]!.path), true);
      if (key === "F4") return selEntries.length === 1 && canEdit(selEntries[0]!) && (setEditing({ node, path: selEntries[0]!.path }), true);
      if (key === "F5") return toOther("copy"), true;
      if (key === "F6") return toOther("move"), true;
      if (key === "F7") return startCreate(path, "folder"), true;
      if (key === "Delete") {
        const refs = combine(selEntries);
        if (!refs.length) return false;
        if (e.shiftKey) setModal({ k: "del", refs });
        else void trashEntries(selEntries);
        return true;
      }
      if (key === "Escape") {
        if (filter || filterOpen) return onPatch({ q: undefined }), setFilterOpen(false), true;
        if (others.length) onClearOthers();
        return (sel.size > 0 || others.length > 0 || !!cursor) && (setSel(new Set()), setCursor(null), true);
      }
      if (key === "ContextMenu" || (e.shiftKey && key === "F10")) {
        const row = cursor ? secRef.current?.querySelector(`[data-path="${CSS.escape(cursor)}"]`) : null;
        const r = (row ?? secRef.current?.querySelector(".fp-scroll"))?.getBoundingClientRect();
        const x = (r?.left ?? 100) + 48;
        const y = (row ? r!.bottom : (r?.top ?? 100) + 24);
        setMenu({ x, y, items: selEntries.length ? rowItems(selEntries) : folderItems(path, true) });
        return true;
      }
      return false;
    })();
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }
  const horizontal = dock === "left" || dock === "right";
  // The list is mounted again when the side pane opens or closes, or changes dock or layout (it moves into or out of the resizable
  // group), and a focused element that is removed leaves focus on the page body. Put it back on the new list.
  const paneLayout = pane ? (phone ? "phone" : dock + (narrow ? "-n" : "")) : "none";
  const lastLayout = useRef(paneLayout);
  useLayoutEffect(() => {
    if (lastLayout.current === paneLayout) return;
    lastLayout.current = paneLayout;
    const a = document.activeElement;
    if (listHadFocus.current && (!a || a === document.body) && listRef.current?.isConnected) focusList();
  }, [paneLayout]); // eslint-disable-line react-hooks/exhaustive-deps
  // ---- panel toolbar: frequent actions stay visible, the rest live in grouped menus (New, View, More) ----
  const marked = isBookmarked(marks, here);
  // per-pane back/forward history of the folders this panel showed
  const histRef = useRef<{ s: { node: string; path: string }[]; i: number; skip: boolean }>({ s: [], i: -1, skip: false });
  const [, histTick] = useState(0);
  useEffect(() => {
    const h = histRef.current;
    if (h.skip) h.skip = false;
    else if (!h.s[h.i] || h.s[h.i]!.node !== node || h.s[h.i]!.path !== path) {
      h.s = [...h.s.slice(0, h.i + 1), { node, path }].slice(-50);
      h.i = h.s.length - 1;
    }
    histTick((n) => n + 1);
  }, [node, path]);
  const histGo = (d: number) => {
    const h = histRef.current;
    const t = h.s[h.i + d];
    if (!t) return;
    h.i += d;
    h.skip = true;
    navigate(t.node, t.path);
    histTick((n) => n + 1);
  };
  const canBack = histRef.current.i > 0;
  const canFwd = histRef.current.i < histRef.current.s.length - 1;
  // ---- second header row: grouped menus on the left, the buttons that open the RIGHT side panel grouped on the right ----
  const sole = selEntries.length === 1 ? selEntries[0]! : undefined;
  const anySel = combine(selEntries).length > 0;
  const menuAt = (e: React.MouseEvent, items: MenuItem[]) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({ x: r.left, y: r.bottom + 4, items });
  };
  const newItems = (): MenuItem[] => [
    { label: t("fp.newFile"), mutates: true, hint: "Alt+N", icon: FilePlus, onSelect: () => startCreate(path, "file") },
    { label: t("fp.newFolder"), mutates: true, hint: "F7", icon: FolderPlus, onSelect: () => startCreate(path, "folder") },
    { label: t("fp.newSymlink"), mutates: true, icon: Link2, onSelect: () => setModal({ k: "link", dir: path }) },
    "sep",
    { label: t("fp.uploadFiles"), mutates: true, hint: "Alt+U", icon: Upload, onSelect: () => fileInput.current?.click() },
    { label: t("fp.uploadAFolder"), mutates: true, icon: FolderUp, onSelect: () => folderInput.current?.click() },
  ];
  const viewItems = (): MenuItem[] => [
    { label: t("fp.listView"), icon: List, checked: view !== "grid", onSelect: () => (setSettings({ view: "list" }), onPatch({ w: "l" })) },
    { label: t("fp.thumbnailGrid"), icon: LayoutGrid, checked: view === "grid", onSelect: () => (setSettings({ view: "grid" }), onPatch({ w: "g" })) },
    "sep",
    ...SORTS.map((x): MenuItem => {
      const on = sort.key === x.key;
      const Icon = on && !sort.asc ? x.desc : x.asc;
      return { label: on ? t("fp.sortByDir", { name: t(x.nameKey), dir: t(sort.asc ? x.ascKey : x.descKey) }) : t("fp.sortBy", { name: t(x.nameKey) }), icon: Icon, checked: on, onSelect: () => setSort((c) => ({ key: x.key, asc: c.key === x.key ? !c.asc : x.key === "name" })) };
    }),
    "sep",
    { label: hidden ? t("fp.hideHiddenFiles") : t("fp.showHiddenFiles"), icon: hidden ? EyeOff : Eye, checked: hidden, onSelect: () => setHidden(!hidden) },
    // The same column chooser as the column header's context menu, for those who cannot right-click.
    ...(view !== "grid" ? (["sep", ...columnMenu()] as MenuItem[]) : []),
  ];
  /** The split rebuilds this panel inside a new group, so the control that had focus is gone: put focus back on this panel's list. */
  const split = (dir: "horizontal" | "vertical") => {
    onSplit(dir);
    focusPanelList(leaf.id);
  };
  const splitItems = (): MenuItem[] => [
    { label: t("fp.splitRight"), icon: Columns2, onSelect: () => split("horizontal") },
    { label: t("fp.splitDown"), icon: Rows2, onSelect: () => split("vertical") },
  ];
  const moreItems = (): MenuItem[] => {
    const selectAllItem: MenuItem = { label: t("fp.selectAll"), hint: "Ctrl+A", icon: ListChecks, disabled: !visible.length, onSelect: () => setSel(new Set(selectAllPaths(visible))) };
    if (viewAs) {
      return [
        selectAllItem,
        { label: selEntries.length > 1 ? t("fp.copyPaths") : t("sidebar.copyPath"), hint: "Alt+C", icon: Copy, onSelect: () => void copyPaths(selEntries.length ? selEntries.map((x) => x.path) : [path]) },
      ];
    }
    return [
    { label: pasteLabel, mutates: true, hint: "Ctrl+V", icon: ClipboardPaste, disabled: !clip, onSelect: () => void paste(path) },
    selectAllItem,
    { label: selEntries.length > 1 ? t("fp.copyPaths") : t("sidebar.copyPath"), hint: "Alt+C", icon: Copy, onSelect: () => void copyPaths(selEntries.length ? selEntries.map((x) => x.path) : [path]) },
    "sep",
    { label: t("common.rename"), mutates: true, hint: "F2", icon: Pencil, disabled: sel.size !== 1 || others.length > 0, onSelect: () => setRenaming([...sel][0] ?? null) },
    { label: t("fp.duplicate"), mutates: true, icon: CopyPlus, disabled: !selEntries.length || others.length > 0, onSelect: () => void duplicate(selEntries) },
    { label: t("fp.editInEditor"), mutates: true, hint: "F4", icon: FilePen, disabled: !sole || !canEdit(sole), onSelect: () => sole && setEditing({ node, path: sole.path }) },
    {
      label: diffMarked ? t("fp.diffAgainstMarked") : t("sel.diffFiles"),
      tip: t("fp.diffTip"),
      icon: Diff,
      disabled: !combine(selEntries).length || combine(selEntries).length > 2 || !combine(selEntries).every((r) => r.editable),
      onSelect: () => onDiff(combine(selEntries).map((r) => ({ node: r.node, path: r.path }))),
    },
    "sep",
    { label: t("common.download"), icon: Download, disabled: !anySel, onSelect: () => download(selEntries) },
    { label: t("fp.compressSelection"), mutates: true, icon: Archive, disabled: !anySel, onSelect: () => { const groups = groupRefs(combine(selEntries)); if (groups.length) setDialog({ k: "compress", groups }); } },
    { label: t("fp.extractArchive"), mutates: true, icon: PackageOpen, disabled: !(sel.size === 1 && !!sole && sole.type === "file" && isArchive(sole.name)), onSelect: () => sole && setDialog({ k: "extract", node, archive: sole.path, defaultDest: path }) },
    "sep",
    { label: t("fp.moveToTrash"), mutates: true, hint: "Del", icon: Trash2, danger: true, disabled: !anySel, onSelect: () => void trashEntries(selEntries) },
    { label: t("sel.deletePermanently"), mutates: true, hint: "Shift+Del", icon: CircleX, danger: true, disabled: !anySel, onSelect: () => setModal({ k: "del", refs: combine(selEntries) }) },
    { label: t("sidebar.openTrash"), mutates: true, icon: Trash2, onSelect: () => onTrash(node) },
    "sep",
    ...(git?.repo ? ([{ label: t("fp.gitWorktrees"), icon: GitBranch, onSelect: () => showGit() }] as MenuItem[]) : []),
    { label: panelPicked ? t("fp.removePanelSelection") : t("fp.addPanelSelection"), hint: "Alt+P", icon: panelPicked ? Ic.SquareMinus : SquareCheck, onSelect: onTogglePanel },
  ];
  };
  /** Properties in the side panel, on its Git tab. */
  const showGit = () => {
    onPatch({ pt: "git" });
    openProps();
  };
  const sideView = sidePaneView({ editing: !!editing, gitDiff: !!gitDiff, propsOpen, previewable: !!previewEntry, emptyOpen });
  const toggles = sidePaneToggles(sideView);
  const canPreview = isPreviewableEntry(only);

  const first = dock === "left" || dock === "top";
  /** landmark names must differ between panels: the location, and a number when another panel shows the same one */
  const sameBefore = peers.filter((pr) => pr.node === node && pr.path === path && pr.id < leaf.id).length;
  const panelName = `${node}:${path}${sameBefore ? ` (${sameBefore + 1})` : ""}`;

  return (
    <section
      ref={secRef}
      data-fp={leaf.id}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className={"fp" + (phone && pane ? " phone-pane" : "") + (active ? " active" : "") + (panelPicked ? " picked" : "") + (over === "." ? " drop" : "")}
      onMouseDown={(e) => {
        onFocus();
        // .ed = the editor/diff overlay rendered inside this panel: taking focus there would steal it from Monaco
        if (!(e.target as Element).closest("input,button,select,textarea,a,[role=menu],.ed")) secRef.current?.focus({ preventScroll: true });
      }}
      onDragOver={(e) => dragOver(e, ".")}
      onDragLeave={() => setOver(null)}
      onDrop={(e) => drop(e, path)}
    >
      <header
        ref={barRef}
        className="fp-bar"
        onClick={(e) => {
          // Shift/Ctrl/Cmd+click on the toolbar background also selects the whole panel (e.g. two panels to compare).
          if ((e.shiftKey || e.ctrlKey || e.metaKey) && !(e.target as Element).closest("button,input,select,label,a,[role=button]")) {
            e.preventDefault();
            onFocus();
            onTogglePanel();
          }
        }}
      >
      <div className="fp-row">
        <Tip label={t("view.dragMoveTip")} shortcut="Alt+Shift+Arrows">
          <div
            className="fp-grip"
            role="button"
            tabIndex={0}
            aria-label={t("view.dragMoveAria")}
            aria-keyshortcuts="Alt+Shift+ArrowLeft Alt+Shift+ArrowRight Alt+Shift+ArrowUp Alt+Shift+ArrowDown"
            {...dragProps}
          ><GripVertical aria-hidden="true" /></div>
        </Tip>
        <Tip label={t("common.back")} shortcut="Alt+Left"><button type="button" className="fp-up" aria-label={t("common.back")} disabled={!canBack} onClick={() => histGo(-1)}><ArrowLeft /></button></Tip>
        <Tip label={t("common.forward")} shortcut="Alt+Right"><button type="button" className="fp-up" aria-label={t("common.forward")} disabled={!canFwd} onClick={() => histGo(1)}><ArrowRight /></button></Tip>
        <Tip label={t("fp.upOneFolder")} shortcut="Backspace"><button type="button" className="fp-up" aria-label={t("fp.upOneFolder")} disabled={!upOk} onClick={() => navigate(node, parent(path))}><ArrowUp /></button></Tip>
        <AddressBar label={t("fp.breadcrumbFor", { panel: panelName })} node={node} path={path} active={active} hidden={hidden} onGo={goTo} onCrumbMenu={(e, p) => showMenu(e, folderItems(p, false))} />
        <Tip label={t("common.refresh")} shortcut="Alt+R"><button type="button" className="fp-up fp-refresh" aria-label={t("common.refresh")} onClick={refresh}><RefreshCw /></button></Tip>
        {git?.repo && !leaf.sr && <span className="git-chip"><GitPill s={git.repo.summary} /></span>}
        <div className="fp-actions">
          <Tip label={t("fp.splitPanel")}><button type="button" aria-label={t("fp.splitPanel")} aria-haspopup="menu" onClick={(e) => menuAt(e, splitItems())}><Columns2 /></button></Tip>
          {onPopOut && <Tip label={t("view.popOut")}><button type="button" aria-label={t("view.popOut")} onClick={onPopOut}><ExternalLink /></button></Tip>}
          {onClose ? (
            <Tip label={t("fp.closePanel")}><button type="button" aria-label={t("fp.closePanel")} onClick={() => onClose()}><X /></button></Tip>
          ) : (
            // The only panel cannot be closed: an invisible button of the same size keeps the other controls where they are.
            <button type="button" className="fp-close-ph" aria-hidden="true" tabIndex={-1} disabled><X /></button>
          )}
        </div>
      </div>
      <div className="fp-tools" role="toolbar" aria-label={t("fp.actionsFor", { panel: panelName })}>
        <div className="fp-tools-main" role="group" aria-label={t("fp.folderActions")}>
          {!frozen && <Tip label={t("fp.newBtnTip")}><button type="button" className="fp-menubtn" aria-label={t("fp.newBtn")} aria-haspopup="menu" onClick={(e) => menuAt(e, newItems())}><FilePlus />{!narrow && <span className="fp-menubtn-l">{t("fp.newBtn")}</span>}<ChevronDown className="fp-caret" /></button></Tip>}
          <Tip label={t("fp.viewBtnTip")}><button type="button" className="fp-menubtn" aria-label={t("fp.viewBtn")} aria-haspopup="menu" onClick={(e) => menuAt(e, viewItems())}>{view === "grid" ? <LayoutGrid /> : <List />}{!narrow && <span className="fp-menubtn-l">{t("fp.viewBtn")}</span>}<ChevronDown className="fp-caret" /></button></Tip>
          <Tip label={t("fp.searchUnderFolder")} shortcut="Ctrl+Shift+F"><button type="button" aria-label={t("fp.searchUnderFolder")} aria-pressed={!!leaf.sr} className={leaf.sr ? "marked" : ""} onClick={() => setSearch(leaf.sr ? undefined : EMPTY_SEARCH)}><Search /></button></Tip>
          {!viewAs && <Tip label={marked ? t("fp.removeFolderBookmark") : t("fp.bookmarkFolder")}><button type="button" aria-label={marked ? t("fp.removeFolderBookmark") : t("fp.bookmarkFolder")} aria-pressed={marked} className={marked ? "marked" : ""} onClick={() => toggleMark(here)}><Star fill={marked ? "currentColor" : "none"} /></button></Tip>}
          <Tip label={t("fp.moreActions")}><button type="button" aria-label={t("fp.moreActions")} aria-haspopup="menu" onClick={(e) => menuAt(e, withoutChanges(moreItems(), frozen))}><Ellipsis /></button></Tip>
        </div>
        <div className="fp-tools-side" role="group" aria-label={t("fp.sidePanel")}>
          {!viewAs && (
            <Tip label={canPreview ? t("fp.previewSelectedTip") : t("fp.previewPanelEmptyTip")}>
              <button type="button" aria-label={t("fp.previewInSidePanel")} aria-pressed={toggles.preview} className={toggles.preview ? "tab-on" : ""} onClick={() => (toggles.preview ? closeSide() : showPreview())}><Eye /></button>
            </Tip>
          )}
          <Tip label={t("fp.propertiesInSidePanel")} shortcut="Alt+Enter">
            <button type="button" aria-label={t("fp.propertiesInSidePanel")} aria-pressed={toggles.props} className={toggles.props && leaf.pt !== "git" ? "tab-on" : ""} onClick={() => (toggles.props ? closeSide() : openProps())}><Ic.Info /></button>
          </Tip>
          {git?.repo && (
            <Tip label={t("fp.gitDetailsTip")}>
              <button type="button" aria-label={t("fp.gitDetailsAria")} aria-pressed={toggles.props && leaf.pt === "git"} className={toggles.props && leaf.pt === "git" ? "tab-on" : ""} onClick={() => (toggles.props && leaf.pt === "git" ? closeSide() : showGit())}><GitBranch /></button>
            </Tip>
          )}
        </div>
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (!files.length) return;
            enqueueUpload(node, path, pickedFromInput(files));
            onStatus(t("fp.uploadingFiles", { count: files.length }));
          }} />
        <input ref={folderInput} type="file" hidden {...({ webkitdirectory: "", directory: "" } as object)} onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (!files.length) return;
            enqueueUpload(node, path, pickedFromInput(files));
            onStatus(t("fp.uploadingFolder", { count: files.length }));
          }} />
      </div>
      </header>
      {cside && cmpCtl && <Suspense fallback={null}><CompareBar ctl={cmpCtl} side={cside} otherLabel={cside === "left" ? `${cmpCtl.st.right.node}:${cmpCtl.st.right.path}` : `${cmpCtl.st.left.node}:${cmpCtl.st.left.path}`} /></Suspense>}
      {filterShown && !cside && (
        <div className="fp-filter">
          <input
            ref={filterInput}
            autoFocus={filterOpen}
            type="search"
            placeholder={t("fp.filterPlaceholder")}
            aria-label={t("fp.filterAria")}
            value={filter}
            onChange={(e) => onPatch({ q: e.target.value || undefined })}
            onKeyDown={(e) => {
              if (isComposing(e)) return;
              if (e.key === "Escape" || (e.key === "Enter" && !filter)) {
                e.stopPropagation();
                onPatch({ q: undefined });
                setFilterOpen(false);
                secRef.current?.focus();
              } else if (e.key === "Enter" || e.key === "ArrowDown") {
                e.preventDefault();
                e.stopPropagation();
                secRef.current?.focus();
                if (visible[0]) selectOnly(visible[0].path);
              }
            }}
          />
        </div>
      )}
      <div className="visually-hidden" role="status" aria-live="polite">{!cside && !leaf.sr ? listSays : ""}</div>
      {noAccessStore && (
        <Message kind="error" className="fp-noaccess">
          <span>{t("fp.noAccessNodeBefore")}<bdi>{node}</bdi>{t("fp.noAccessNodeAfter")}</span>
        </Message>
      )}
      {err && !noAccess && !noAccessStore && <Message kind="error" id={createErrorId}>{err}</Message>}
      {noAccess && (
        // outside the list (a grid or listbox holds rows only); the message is the alert, the button is next to it
        <Message kind="error" className="fp-noaccess">
          <span>{t("fp.noAccessFolder")}</span>
          <button type="button" className="primary" onClick={() => navigate(node, noAccess)}>{t("common.open")} <bdi>{noAccess}</bdi></button>
        </Message>
      )}
      {pane && phone ? (
        // Phone: one view at a time. The side pane takes the whole panel; its close button returns to the list.
        <div className="fp-phonepane">{pane}</div>
      ) : (
        // The list always sits in this group, at the same position, so opening or closing the side pane does not rebuild it
        // (a rebuilt list drops keyboard focus and the row under the pointer).
        <Group key={dock + (narrow ? "-n" : "")} orientation={horizontal ? "horizontal" : "vertical"} id={`${leaf.id}-pv`} {...(pane ? { defaultLayout: { list: 100 - pvSize, pv: pvSize } } : {})}
          onLayoutChanged={(l) => { const v = l.pv; if (typeof v === "number" && v >= 10 && v <= 90 && Math.abs(v - pvSize) > 0.5) onPatch({ pv: { dock: savedDock, size: v, ...(pvTab ? { tab: pvTab } : {}) } }); }}>
          {first && pane && <Panel id="pv" minSize={narrow ? "40%" : "15%"}>{pane}</Panel>}
          {first && pane && <Separator className={"sep " + (horizontal ? "horizontal" : "vertical")} aria-label={t("fp.resizeSidePanel")} />}
          <Panel id="list" minSize={narrow ? "30%" : "20%"}>{listing}</Panel>
          {!first && pane && <Separator className={"sep " + (horizontal ? "horizontal" : "vertical")} aria-label={t("fp.resizeSidePanel")} />}
          {!first && pane && <Panel id="pv" minSize={narrow ? "40%" : "15%"}>{pane}</Panel>}
        </Group>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {modal?.k === "new" && (
        <NameDialog
          title={modal.type === "file" ? t("fp.newFile") : t("fp.newFolder")}
          label={t("common.name")}
          action={t("common.create")}
          onClose={() => setModal(null)}
          onSubmit={async (name) => {
            const target = join(modal.dir, name);
            if (modal.type === "file") await createFile(node, target);
            else await api.mkdir(node, target);
            onStatus(t("fp.createdTarget", { target }));
            refresh();
          }}
        />
      )}
      {modal?.k === "link" && (
        <LinkDialog
          {...(modal.existing ? { existing: { name: modal.existing.name, target: modal.existing.target ?? "" } } : {})}
          onClose={() => setModal(null)}
          onSubmit={async (name, target) => {
            const at = modal.existing ? modal.existing.path : join(modal.dir, name);
            await api.symlink(node, at, target, !!modal.existing);
            onStatus(modal.existing ? t("fp.retargetedLink", { target: at }) : t("fp.createdLink", { target: at }));
            refresh();
          }}
        />
      )}
      {modal?.k === "transfer" && (
        <TransferDestination
          kind={modal.kind}
          items={modal.refs}
          initialNode={node}
          initialPath={path}
          onClose={() => setModal(null)}
          onChoose={(targetNode, targetDir) => void transferOp(modal.kind, modal.refs.map(({ node: sourceNode, path: sourcePath }) => ({ node: sourceNode, path: sourcePath })), targetNode, targetDir)}
        />
      )}
      {modal?.k === "del" && (
        <ConfirmDialog
          title={t("sel.deletePermanently")}
          message={modal.refs.length === 1 ? t("sel.deleteOneConfirm", { name: modal.refs[0]!.name }) : t("fp.deleteManySimple", { count: modal.refs.length })}
          action={t("sel.deletePermanently")}
          danger
          onClose={() => setModal(null)}
          onConfirm={() => void queueOp(t("common.delete"), deleteSpec(modal.refs))}
        />
      )}
      {modal?.k === "download" && (
        <ConfirmDialog
          title={modal.prompt.title}
          message={modal.prompt.message}
          action={modal.prompt.action}
          onClose={() => setModal(null)}
          onConfirm={() => downloadRefs(modal.refs, onStatus)}
        />
      )}
      {dialog?.k === "compress" && (
        <CompressDialog groups={dialog.groups} onClose={() => setDialog(null)} onStatus={onStatus} />
      )}
      {dialog?.k === "extract" && (
        <ExtractDialog node={dialog.node} archive={dialog.archive} defaultDest={dialog.defaultDest} onClose={() => setDialog(null)} onStatus={onStatus} />
      )}
    </section>
  );
}
