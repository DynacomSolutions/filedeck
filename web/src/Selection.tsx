import type { ReportMessage } from "./Message";
// Selection that spans panels: every panel reports what it has selected, App merges the reports,
// and the actions here run on the combined list (hub jobs take items from any node).
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, canEdit, fileUrl, zipFitsInUrl, zipTicketUrl, zipUrl, type Entry, type OpSpec } from "./api";
import { setClip } from "./clipboard";
import { useNodes } from "./data";
import { isFrozen, selectionActions } from "./objectStore";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { CompressDialog } from "./ArchiveDialog";
import { ConfirmDialog } from "./Dialogs";
import { downloadConfirmPrompt, groupDownloadRefs, type DownloadConfirm, type DownloadGroup } from "./download";
import { Tip } from "./Tooltip";
import { usePhone } from "./viewport";
import { selectionBarLayout } from "./phoneBar";
import { useViewAs } from "./viewAs";
import * as Ic from "lucide-react";

export interface SelRef {
  node: string;
  path: string;
  name: string;
  type: Entry["type"];
  /** a folder, or a link to one */
  dir: boolean;
  /** panel the item is selected in */
  panel: string;
  /** a regular file the editor and diff can open */
  editable: boolean;
}
export const refOf = (panel: string, node: string, e: Entry): SelRef => ({ node, path: e.path, name: e.name, type: e.type, dir: e.type === "dir" || !!e.linkDir, panel, editable: canEdit(e) });

export type Group = DownloadGroup<SelRef>;
/** Items grouped by node and parent folder: the archive and zip endpoints take direct children of one folder. */
export const groupRefs = (refs: SelRef[]): Group[] => groupDownloadRefs(refs);

const clickDownload = (href: string, name = "") => {
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
};

/** Start one download per group, spaced out so the browser does not drop them. A long name list is exchanged for a one-use ticket instead of going in the URL. */
export function downloadRefs(refs: SelRef[], onStatus?: ReportMessage) {
  groupRefs(refs).forEach((g, i) => {
    setTimeout(() => {
      if (g.single) return clickDownload(fileUrl(g.node, g.single.path, "download"), g.single.name);
      if (zipFitsInUrl(g.node, g.dir, g.names)) return clickDownload(zipUrl(g.node, g.dir, g.names));
      zipTicketUrl(g.node, g.dir, g.names)
        .then((url) => clickDownload(url))
        .catch((e: Error) => onStatus?.(`Download failed: ${e.message}`, "error"));
    }, i * 600);
  });
}

export const counts = (refs: SelRef[]) => ({ files: refs.filter((r) => !r.dir).length, folders: refs.filter((r) => r.dir).length });
export const summary = (refs: SelRef[], panels: number) => {
  const c = counts(refs);
  const parts = [c.files ? `${c.files} file${c.files === 1 ? "" : "s"}` : "", c.folders ? `${c.folders} folder${c.folders === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
  return `${refs.length} selected (${parts}) in ${panels} panel${panels === 1 ? "" : "s"}`;
};

export const trashSpec = (refs: SelRef[]): OpSpec => ({ op: "trash", items: refs.map((r) => ({ node: r.node, path: r.path })) });
export const deleteSpec = (refs: SelRef[]): OpSpec => ({ op: "delete", items: refs.map((r) => ({ node: r.node, path: r.path })) });

export interface Dest {
  id: string;
  node: string;
  path: string;
}
const isEditable = (r: SelRef) => r.editable;

export interface BarProps {
  refs: SelRef[];
  panelCount: number;
  /** panels picked as a whole */
  picked: string[];
  dests: Dest[];
  onClear: () => void;
  onDiff: (a: SelRef, b: SelRef) => void;
  /** starts the compare (picked panels, the only two panels, or a picker) */
  onStatus: ReportMessage;
}

export function SelectionBar({ refs, panelCount, picked, dests, onClear, onDiff, onStatus }: BarProps) {
  // An object store (or a source the account only reads) is never changed: a selection in one keeps Download, and nothing is copied into one.
  const { nodes: nodeList } = useNodes();
  const viewAs = useViewAs();
  const frozenNode = (node: string) => !!viewAs || isFrozen(nodeList?.find((n) => n.name === node));
  const anyFrozen = !!viewAs || refs.some((r) => frozenNode(r.node));
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [compress, setCompress] = useState<Group[] | null>(null);
  const [confirm, setConfirm] = useState<SelRef[] | null>(null);
  const [downloadConfirm, setDownloadConfirm] = useState<{ refs: SelRef[]; prompt: DownloadConfirm } | null>(null);
  const phone = usePhone();
  const barRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<{ hideLabels: boolean; fit: number }>({ hideLabels: false, fit: Infinity });
  const queue = async (label: string, spec: OpSpec) => {
    try {
      await api.startOp(spec);
      onStatus(`${label} queued (see Active jobs)`);
    } catch (e) {
      onStatus(`${label} failed: ${(e as Error).message}`, "error");
    }
  };
  const destItems = (op: "copy" | "move"): MenuItem[] => {
    const label = op === "copy" ? "Copy" : "Move";
    const items: MenuItem[] = dests.filter((d) => !frozenNode(d.node)).map((d) => ({
      label: `${label} to ${d.node}:${d.path}`,
      onSelect: () => void queue(label, { op, items: refs.map((x) => ({ node: x.node, path: x.path })), dst: { node: d.node, dir: d.path }, conflict: "ask" }),
    }));
    return items.length ? items : [{ label: "No other panel", disabled: true }];
  };
  const files = refs.filter(isEditable);
  const diffable = refs.length === 2 && files.length === 2;
  const nPanels = new Set(refs.map((r) => r.panel)).size || panelCount;
  const nPick = picked.length;
  const text = refs.length ? `${refs.length} selected` : nPick ? `${nPick} panel${nPick === 1 ? "" : "s"} picked` : "No selection";
  const detail = `${refs.length ? summary(refs, nPanels) : text}${refs.length && nPick ? `; ${nPick} panel${nPick === 1 ? "" : "s"} picked` : ""}`;
  const clip = (mode: "copy" | "cut") => () => (setClip({ mode, items: refs.map((r) => ({ node: r.node, path: r.path })) }), onStatus(`${mode === "copy" ? "Copied" : "Cut"} ${refs.length} item(s) to the file clipboard`));
  const doTrash = () => void queue("Trash", trashSpec(refs));
  const requestDownload = () => {
    const prompt = downloadConfirmPrompt(refs);
    if (prompt) setDownloadConfirm({ refs, prompt });
    else downloadRefs(refs, onStatus);
  };
  const primary = [
    { id: "copy", label: "Copy", tip: "Copy the selection to the file clipboard", icon: <Ic.Copy />, mIcon: Ic.Copy, run: clip("copy") },
    { id: "cut", label: "Cut", tip: "Cut the selection to the file clipboard", icon: <Ic.Scissors />, mIcon: Ic.Scissors, run: clip("cut") },
    { id: "download", label: "Download", tip: "Download the selection (several items or folders as a zip)", icon: <Ic.Download />, mIcon: Ic.Download, run: requestDownload },
    { id: "trash", label: "Trash", tip: "Move the selection to the trash", icon: <Ic.Trash2 />, mIcon: Ic.Trash2, run: doTrash },
  ];
  // on a read-only node a selection can be copied out and downloaded; cut and trash would change it
  const offered = selectionActions(primary, anyFrozen);
  // Hide button words first at narrower widths, then move overflow commands into More so every command stays in reach.
  const hasSel = refs.length > 0;
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el || !hasSel) return setLayout({ hideLabels: phone, fit: Infinity });
    const measure = () => {
      const count = el.querySelector("b");
      const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
      const next = selectionBarLayout(el.clientWidth - gap, count ? count.scrollWidth : 0, offered.length, phone);
      setLayout((prev) => (prev.hideLabels === next.hideLabels && prev.fit === next.fit ? prev : next));
    };
    measure();
    const ro = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    ro?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [phone, hasSel, refs.length, offered.length]);
  const shown = offered.slice(0, layout.fit);
  const hidden = offered.slice(shown.length);
  const openMore = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const diffItem: MenuItem = { label: "Diff files", icon: Ic.Diff, ...(diffable ? { onSelect: () => onDiff(refs[0]!, refs[1]!) } : { disabled: true }) };
    setMenu({
      x: r.left,
      y: r.bottom + 2,
      items: anyFrozen ? [...hidden.map((a): MenuItem => ({ label: a.label, icon: a.mIcon, onSelect: a.run })), ...(hidden.length ? ["sep" as const] : []), { label: "Copy to...", icon: Ic.CopyPlus, sub: destItems("copy") }, "sep", diffItem] : [
        ...hidden.map((a): MenuItem => ({ label: a.label, icon: a.mIcon, onSelect: a.run, ...(a.id === "trash" ? { danger: true } : {}) })),
        ...(hidden.length ? ["sep" as const] : []),
        { label: "Copy to...", icon: Ic.CopyPlus, sub: destItems("copy") },
        { label: "Move to...", icon: Ic.FolderInput, sub: destItems("move") },
        { label: "Compress...", icon: Ic.Archive, onSelect: () => { const g = groupRefs(refs); if (g.length) setCompress(g); } },
        "sep",
        diffItem,
        "sep",
        { label: "Delete permanently...", icon: Ic.CircleX, danger: true, hint: "Shift+Del", onSelect: () => { if (refs.length) setConfirm([...refs]); } },
      ],
    });
  };
  return (
    // Lives inside the page header (fixed height, always present): nothing moves when a selection starts or ends.
    <div className={"selbar" + (layout.hideLabels ? " selbar-compact" : "")} ref={barRef} role="region" aria-label="Selection across panels">
      <Tip label={detail}><b role="status" className={refs.length || nPick ? undefined : "selbar-none"}>{text}</b></Tip>
      {(refs.length > 0 || nPick > 0) && (
        <span className="selbar-actions">
          {!viewAs && refs.length > 0 && shown.map((a) => (
            <Tip key={a.id} label={a.tip}>
              <button aria-label={a.label} onClick={a.run}>{a.icon} <span className="bl">{a.label}</span></button>
            </Tip>
          ))}
          {!viewAs && refs.length > 0 && (
            <Tip label="More selection actions">
              <button aria-label="More selection actions" aria-haspopup="menu" onClick={openMore}><Ic.Ellipsis /></button>
            </Tip>
          )}
          <Tip label="Clear the selection and picked panels">
            <button aria-label="Clear" className="selbar-clear" onClick={onClear}><Ic.X /></button>
          </Tip>
        </span>
      )}
      {createPortal(<>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {compress && <CompressDialog groups={compress} onClose={() => setCompress(null)} onStatus={onStatus} />}
      {confirm && (
        <ConfirmDialog
          title="Delete permanently"
          message={
            confirm.length === 1
              ? `Permanently delete ${confirm[0]!.name}? This cannot be undone.`
              : `Permanently delete ${confirm.length} items from ${new Set(confirm.map((r) => r.panel)).size} panel(s)? This cannot be undone.`
          }
          action="Delete permanently"
          danger
          onClose={() => setConfirm(null)}
          onConfirm={() => void queue("Delete", deleteSpec(confirm))}
        />
      )}
      {downloadConfirm && (
        <ConfirmDialog
          title={downloadConfirm.prompt.title}
          message={downloadConfirm.prompt.message}
          action={downloadConfirm.prompt.action}
          onClose={() => setDownloadConfirm(null)}
          onConfirm={() => downloadRefs(downloadConfirm.refs, onStatus)}
        />
      )}
      </>, document.body)}
    </div>
  );
}
