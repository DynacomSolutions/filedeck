import { useRef, useSyncExternalStore } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { fmtDate, fmtMode, fmtSize, type Entry } from "./api";
import { sizeAge, type StoredSize } from "./folderSizes";
import { Tip } from "./Tooltip";
import type { MenuItem } from "./ContextMenu";
import type { SortKey } from "./urlState";
import {
  COLUMNS, COLUMN_KEY, KEY_STEP, clampWidth, isDefault, isShown, parseColumns, resetColumns, resetWidth, serialiseColumns, setWidth, toggleColumn,
  totalWidth, visibleColumns, widthOf, type ColDef, type ColId, type ColumnState,
} from "./columns";
import { t, useT, type MessageKey } from "./i18n";
import "./columns.css";

const colLabel = (c: ColDef) => t(`col.${c.id}` as MessageKey);

/** Width of the optional Git column, which is not user-configurable. */
export const GIT_COL_W = 144;

let state: ColumnState | null = null;
const subs = new Set<() => void>();
const load = (): ColumnState => {
  if (!state) {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(COLUMN_KEY);
    } catch { /* storage may be blocked */ }
    state = parseColumns(raw);
  }
  return state;
};
const commit = (next: ColumnState, persist = true) => {
  state = next;
  if (persist) {
    try {
      if (isDefault(next)) localStorage.removeItem(COLUMN_KEY);
      else localStorage.setItem(COLUMN_KEY, serialiseColumns(next));
    } catch { /* storage may be blocked */ }
  }
  subs.forEach((f) => f());
};
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};

/** Shared column state (all panels use one set of columns), persisted in localStorage. */
export function useColumns() {
  const s = useSyncExternalStore(subscribe, load, () => parseColumns(null));
  return { state: s, cols: visibleColumns(s) };
}

export function ColGroup({ state: s, cols, git }: { state: ColumnState; cols: ColDef[]; git: boolean }) {
  return (
    <colgroup>
      {cols.flatMap((c, i) => [
        <col key={c.id} className={"c-" + c.id} style={{ "--column-preferred": widthOf(s, c.id) } as React.CSSProperties} />,
        ...(i === 0 && git ? [<col key="git" className="c-git" style={{ "--column-preferred": GIT_COL_W } as React.CSSProperties} />] : []),
      ])}
      <col className="c-fill" />
    </colgroup>
  );
}

/** Preserve room for the Up button and the resize targets when the preferred widths need to shrink. */
export const tableStyle = (s: ColumnState, git: boolean): React.CSSProperties => ({
  "--column-total": totalWidth(s) + (git ? GIT_COL_W : 0),
  "--column-floor-total": 112 + (visibleColumns(s).length - 1) * 64 + (git ? 44 : 0),
} as React.CSSProperties);

/** Number of cells in a full row (visible columns, Git, and the filler). */
export const cellCount = (cols: ColDef[], git: boolean) => cols.length + (git ? 1 : 0) + 1;

export const FillCell = () => <td className="colh-fill" role="gridcell" aria-hidden="true" />;

/** Cell for every column except Name (which the panel renders itself). */
export function dataCell(c: ColDef, en: Entry, isDir: boolean, stored?: StoredSize, calculating?: boolean, sizesTruncated?: boolean) {
  const cls = (c.align ? "num" : "txt") + " c-" + c.id;
  switch (c.id) {
    case "size": return <td key={c.id} role="gridcell" className={cls}>{
      stored ? <Tip label={calculating ? t("col.calculatingSize", { age: sizeAge(stored) }) : sizeAge(stored)}><span>{fmtSize(stored.bytes)}{calculating && <span className="muted"> …</span>}</span></Tip>
        : calculating ? <span className="muted">{t("col.calculating")}</span>
        : isDir ? (sizesTruncated
          ? <Tip label={t("col.sizeUnknownIncomplete")}><span className="muted" aria-label={t("col.sizeUnknown")}>–</span></Tip>
          : <span className="muted" aria-label={t("col.sizeUnknown")}>–</span>)
        : fmtSize(en.size)
    }</td>;
    case "mtime": return <td key={c.id} role="gridcell" className={cls}>{en.locked ? <span className="net-badge locked" title={t("col.hiddenByPolicyTip")}>{t("col.hiddenByPolicy")}</span> : fmtDate(en.mtime)}</td>;
    case "type": return <td key={c.id} role="gridcell" className={cls}>{typeLabel(en, isDir)}</td>;
    case "mode": return <td key={c.id} role="gridcell" className={cls + " mono"}>{fmtMode(en.mode, en.type)}</td>;
    default: return null;
  }
}

export function typeLabel(en: Entry, isDir: boolean): string {
  if (en.type === "symlink") return isDir ? t("col.folderLink") : t("col.link");
  if (isDir) return t("col.folder");
  const dot = en.name.lastIndexOf(".");
  return dot > 0 && dot < en.name.length - 1 ? t("col.extFile", { ext: en.name.slice(dot + 1).toUpperCase() }) : t("col.file");
}

/** Widest content of one column, measured with canvas text metrics (cheap even for thousands of rows). */
function autoFit(th: HTMLElement, id: ColId): number {
  const table = th.closest("table");
  const ctx = document.createElement("canvas").getContext("2d");
  const idx = [...th.parentElement!.children].indexOf(th);
  if (!table || !ctx || idx < 0) return COLUMNS.find((c) => c.id === id)!.def;
  let best = 0;
  const measure = (el: Element, extra: number) => {
    const cs = getComputedStyle(el);
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    best = Math.max(best, ctx.measureText(el.textContent ?? "").width + pad + extra);
  };
  measure(th, 40);
  for (const tr of table.tBodies[0]?.rows ?? []) {
    if (tr.classList.contains("more") || tr.classList.contains("creating") || tr.classList.contains("up")) continue;
    const td = tr.cells[idx];
    if (td) measure(td, id === "name" ? 34 : 4);
  }
  return Math.ceil(best);
}

function Handle({ col, s, label }: { col: ColDef; s: ColumnState; label: string }) {
  const drag = useRef<{ x: number; w: number; cur: number; raf: number; colEl: HTMLElement | null; table: HTMLElement | null; total0: string; w0: string } | null>(null);
  const w = widthOf(s, col.id);
  const set = (n: number, persist = true) => commit(setWidth(load(), col.id, n), persist);
  /** live drag: update only this table's width inputs in an animation frame (no React render per pointer move) */
  const paint = () => {
    const d = drag.current;
    if (!d) return;
    d.raf = 0;
    if (d.colEl) d.colEl.style.setProperty("--column-preferred", String(d.cur));
    if (d.table) d.table.style.setProperty("--column-total", String(Number(d.total0) - d.w + d.cur));
  };
  const end = (apply: boolean) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    if (d.raf) cancelAnimationFrame(d.raf);
    document.body.classList.remove("col-resizing");
    if (apply && d.cur !== d.w) {
      commit(setWidth(load(), col.id, d.cur));
    } else {
      if (d.colEl) d.colEl.style.setProperty("--column-preferred", d.w0);
      if (d.table) d.table.style.setProperty("--column-total", d.total0);
    }
  };
  return (
    <div
      className="colh-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label={t("col.resize", { label })}
      aria-valuenow={w}
      aria-valuemin={col.min}
      aria-valuemax={col.max}
      tabIndex={0}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        const table = e.currentTarget.closest("table");
        const colEl = table?.querySelector<HTMLElement>(`:scope > colgroup > col.c-${col.id}`) ?? null;
        const w0 = widthOf(load(), col.id);
        drag.current = { x: e.clientX, w: w0, cur: w0, raf: 0, colEl, table, total0: table?.style.getPropertyValue("--column-total") ?? "", w0: colEl?.style.getPropertyValue("--column-preferred") ?? "" };
        document.body.classList.add("col-resizing");
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        d.cur = clampWidth(col.id, d.w + e.clientX - d.x);
        if (!d.raf) d.raf = requestAnimationFrame(paint);
      }}
      onPointerUp={(e) => {
        if (!drag.current) return;
        e.currentTarget.releasePointerCapture(e.pointerId);
        end(true);
      }}
      onPointerCancel={() => end(false)}
      onLostPointerCapture={() => end(true)}
      onDoubleClick={(e) => {
        e.stopPropagation();
        set(autoFit(e.currentTarget.parentElement!, col.id));
      }}
      onKeyDown={(e) => {
        const step = KEY_STEP * (e.shiftKey ? 4 : 1);
        const cur = widthOf(load(), col.id);
        if (e.key === "ArrowRight") set(cur + step);
        else if (e.key === "ArrowLeft") set(cur - step);
        else if (e.key === "Home") set(col.min);
        else if (e.key === "End") set(col.max);
        else if (e.key === "Enter") commit(resetWidth(load(), col.id));
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    />
  );
}

export function columnMenu(): MenuItem[] {
  const s = load();
  return [
    ...COLUMNS.map((c): MenuItem => ({
      label: colLabel(c),
      checked: isShown(s, c.id),
      disabled: c.id === "name",
      onSelect: () => commit(toggleColumn(load(), c.id)),
    })),
    "sep",
    { label: t("col.resetColumns"), disabled: isDefault(s), onSelect: () => commit(resetColumns()) },
  ];
}

export function HeaderRow({ s, cols, git, sort, onSort, onMenu }: {
  s: ColumnState;
  cols: ColDef[];
  git: boolean;
  sort: { key: SortKey; asc: boolean };
  onSort: (key: SortKey) => void;
  onMenu: (x: number, y: number, items: MenuItem[]) => void;
}) {
  const tr = useT();
  return (
    <tr
      role="row"
      aria-rowindex={1}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        // the keyboard context-menu key reports 0,0: anchor to the header cell instead
        const r = (e.target as HTMLElement).getBoundingClientRect();
        onMenu(e.clientX || r.left, e.clientY || r.bottom, columnMenu());
      }}
    >
      {cols.map((c, i) => {
        const on = c.sort && sort.key === c.sort;
        const lbl = tr(`col.${c.id}` as MessageKey);
        const th = (
          <th
            key={c.id}
            scope="col"
            role="columnheader"
            aria-sort={c.sort ? (on ? (sort.asc ? "ascending" : "descending") : "none") : undefined}
            className={"colh c-" + c.id + (c.sort ? " sortable" : "") + (c.align ? " end" : "")}
            style={{ zIndex: cols.length + 2 - i }}
          >
            {c.sort ? (
              <button type="button" className="colh-btn" onClick={() => onSort(c.sort!)}>
                {lbl}
                {on ? sort.asc ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" /> : null}
              </button>
            ) : (
              <span className="colh-txt">{lbl}</span>
            )}
            <Handle col={c} s={s} label={lbl} />
          </th>
        );
        return i === 0 && git ? [th, <th key="git" scope="col" role="columnheader" className="colh git-th c-git"><span className="colh-txt">Git</span></th>] : th;
      })}
      <th className="colh colh-fill" aria-hidden="true" />
    </tr>
  );
}
