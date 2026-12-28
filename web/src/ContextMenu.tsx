import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Tip } from "./Tooltip";
import { scrollElementIntoContainer } from "./Dropdown";
import { isOpenerPress, lastPress, liveReturnTarget, pressedFocusable, resolveOpener, resolveReturnFocus, swallowNextClick, trackPresses } from "./menuOpener";
import { useT } from "./i18n";
import { Check, Eraser, Archive, ChevronRight, CircleX, ClipboardPaste, Copy, CopyPlus, Diff, Download, FilePen, FilePlus, FolderInput, FolderOpen, FolderPlus, GitCompareArrows, GitPullRequest, Info, Link, LogOut, MousePointer2, PackageOpen, Pencil, Eye, RefreshCw, Scissors, SquareCheck, Star, StarOff, KeyRound, Trash2, Upload, X, ArrowLeft, ArrowRight, Columns2, type LucideIcon } from "lucide-react";

export type MenuItem =
  | "sep"
  | {
      label: string;
      /** shown instead of `label` (which still names the row for type-ahead and the icon), for text that needs markup such as <bdi> */
      content?: ReactNode;
      /** marks items that modify the filesystem, used to hide write actions on read-only nodes regardless of locale */
      mutates?: boolean;
      onSelect?: () => void;
      disabled?: boolean;
      /** checkable item: true or false renders as a menuitemcheckbox with a tick */
      checked?: boolean;
      danger?: boolean;
      /** shortcut text shown on the right */
      hint?: string;
      /** one nested level */
      sub?: MenuItem[];
      /** icon for the row; by default one is chosen from the label */
      icon?: LucideIcon;
      /** tooltip with a short explanation (shown on hover and focus, also when disabled) */
      tip?: string;
    };

type Item = Exclude<MenuItem, "sep">;
/** Icon for a menu row, chosen from its label so every item carries one (flat lucide line icon, 16px). */
const ICONS: [RegExp, LucideIcon][] = [
  [/^Open trash|^เปิดถังขยะ/i, Trash2], [/^Pull request diff|^ความต่างของ Pull Request/i, GitPullRequest], [/^Open in new panel|^Show in new panel|^เปิดในแผงใหม่|^แสดงในแผงใหม่/i, Columns2], [/^Open here|^เปิดที่นี่/i, FolderOpen], [/^Open|^เปิด/i, FolderOpen],
  [/^Remove bookmark|^ลบบุ๊กมาร์ก/i, StarOff], [/bookmark|บุ๊กมาร์ก/i, Star], [/^Preview|^ดูตัวอย่าง/i, Eye], [/^Edit link|^Edit|^แก้ไข/i, FilePen], [/^Cut|^ตัด/i, Scissors], [/^Copy path|^คัดลอกพาธ/i, Copy],
  [/^Copy to|^Copy|^คัดลอก/i, Copy], [/^Paste|^วาง/i, ClipboardPaste], [/^Rename|^เปลี่ยนชื่อ/i, Pencil], [/^Duplicate|^ทำสำเนา/i, CopyPlus], [/^Compress|^บีบอัด/i, Archive], [/^Extract|^แตกไฟล์/i, PackageOpen], [/^Forget saved|^ลืมรหัสผ่าน/i, KeyRound],
  [/^Download|^ดาวน์โหลด/i, Download], [/^Move to trash|^Delete left|^Delete right|^ย้ายไปถังขยะ|^ลบด้านซ้าย|^ลบด้านขวา/i, Trash2], [/^Delete|^ลบ/i, CircleX], [/^Properties|^คุณสมบัติ/i, Info], [/^New file|^ไฟล์ใหม่/i, FilePlus],
  [/^New folder|^โฟลเดอร์ใหม่/i, FolderPlus], [/^New symbolic|^ลิงก์สัญลักษณ์ใหม่/i, Link], [/^Select all|^เลือกทั้งหมด/i, SquareCheck], [/^Upload|^อัปโหลด/i, Upload], [/^Refresh|^รีเฟรช/i, RefreshCw],
  [/^Clear|^ล้าง/i, Eraser], [/^Exit compare|^ออกจากโหมดเปรียบเทียบ/i, LogOut], [/^Compare|^Selected in|^เปรียบเทียบ/i, GitCompareArrows], [/^Mark for diff|^Diff|^ทำเครื่องหมายเปรียบเทียบ/i, Diff], [/^Move left|^ย้ายซ้าย/i, ArrowLeft], [/^Move right|^ย้ายขวา/i, ArrowRight],
  [/^Move to|^Move|^ย้าย/i, FolderInput], [/^Close|^ปิด/i, X], [/^No other|^ไม่มีแผงอื่น/i, X],
];
const iconFor = (label: string): LucideIcon => ICONS.find(([re]) => re.test(label))?.[1] ?? MousePointer2;
const actionable = (items: MenuItem[]) => items.map((it, i) => [it, i] as const).filter((p): p is readonly [Item, number] => p[0] !== "sep" && !p[0].disabled).map((p) => p[1]);

function Menu({ items, x, y, onClose, depth = 0, onLeft, onRestore, anchor, label }: { items: MenuItem[]; x: number; y: number; onClose: () => void; depth?: number; onLeft?: () => void; /** put focus back where the user was, before the menu unmounts */ onRestore?: () => void; /** submenus: the row that opened it */ anchor?: DOMRect; label?: string }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [cur, setCur] = useState<number>(() => actionable(items)[0] ?? -1);
  const [openSub, setOpenSub] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const top = anchor ? anchor.top - 5 : y;
    // a submenu opens to the right of its row, or to the left when that does not fit
    const left = !anchor ? x : anchor.right - 2 + r.width + 4 <= window.innerWidth ? anchor.right - 2 : anchor.left - r.width + 2;
    setPos({ x: Math.max(4, Math.min(left, window.innerWidth - r.width - 4)), y: Math.max(4, Math.min(top, window.innerHeight - r.height - 4)) });
  }, [x, y, items, anchor]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (cur < 0) return void el.focus({ preventScroll: true });
    const item = el.querySelector<HTMLElement>(`[data-menu-index="${cur}"]`);
    if (!item) return;
    item.focus({ preventScroll: true });
    // Scroll only the menu container so parent dialogs and panes never jump.
    scrollElementIntoContainer(el, item);
  }, [cur]);

  const run = (it: Item) => {
    if (it.disabled) return;
    if (it.sub) return setOpenSub(items.indexOf(it));
    // focus goes back first, so a dialog the item opens remembers the list and not the vanishing menu item
    onRestore?.();
    onClose();
    it.onSelect?.();
  };
  const move = (d: 1 | -1) => {
    const a = actionable(items);
    if (!a.length) return;
    const at = a.indexOf(cur);
    setCur(a[(at + d + a.length) % a.length]!);
    setOpenSub(null);
  };
  const onKey = (e: React.KeyboardEvent) => {
    const it = cur >= 0 ? items[cur] : undefined;
    const item = it && it !== "sep" ? it : undefined;
    if (e.key === "ArrowDown") move(1);
    else if (e.key === "ArrowUp") move(-1);
    else if (e.key === "Home") setCur(actionable(items)[0] ?? -1);
    else if (e.key === "End") setCur(actionable(items).at(-1) ?? -1);
    else if (e.key === "Enter" || e.key === " ") item && run(item);
    else if (e.key === "ArrowRight") item?.sub && setOpenSub(cur);
    else if (e.key === "ArrowLeft") (depth > 0 ? onLeft?.() : undefined);
    else if (e.key === "Escape" || e.key === "Tab") {
      onRestore?.();
      onClose();
    }
    else if (e.key.length === 1) {
      const k = e.key.toLowerCase();
      const hit = actionable(items).find((i) => (items[i] as Item).label.toLowerCase().startsWith(k));
      if (hit !== undefined) setCur(hit);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const body = (
    <div ref={ref} className={"ctx" + (depth ? " ctx-sub" : "")} role="menu" tabIndex={-1} aria-label={label} style={{ left: pos.x, top: pos.y }} onKeyDown={onKey} onContextMenu={(e) => e.preventDefault()} onMouseDown={(e) => e.stopPropagation()}>
      {items.map((it, i) =>
        it === "sep" ? (
          <div key={i} className="ctx-sep" role="separator" />
        ) : (
          <div key={i} className="ctx-row">
            <Tip label={it.tip}>
            <button
              type="button"
              role={it.checked === undefined ? "menuitem" : "menuitemcheckbox"}
              aria-checked={it.checked}
              data-menu-index={i}
              tabIndex={cur === i ? 0 : -1}
              disabled={it.disabled}
              aria-haspopup={it.sub ? "menu" : undefined}
              aria-expanded={it.sub ? openSub === i : undefined}
              className={(it.danger ? "danger " : "") + (cur === i ? "cur" : "")}
              onFocus={() => {
                if (!it.disabled) setCur(i);
              }}
              onMouseEnter={() => {
                if (it.disabled) return;
                setCur(i);
                setOpenSub(it.sub ? i : null);
              }}
              onClick={() => run(it)}
            >
              <span className="ctx-l">{(() => { if (it.checked !== undefined) return <Check aria-hidden="true" style={{ visibility: it.checked ? "visible" : "hidden" }} />; const I = it.icon ?? iconFor(it.label); return <I aria-hidden="true" />; })()}{it.content ?? it.label}</span>
              {it.sub ? <span className="ctx-sub-arrow"><ChevronRight aria-hidden="true" /></span> : it.hint ? <span className="hint">{it.hint}</span> : null}
            </button>
            </Tip>
            {it.sub && openSub === i && (
              <Menu items={it.sub} x={0} y={0} onClose={onClose} depth={1} onRestore={onRestore} label={it.label} anchor={ref.current?.querySelector<HTMLElement>(`[data-menu-index="${i}"]`)?.getBoundingClientRect()} onLeft={() => {
                setOpenSub(null);
                requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(`[data-menu-index="${i}"]`)?.focus());
              }} />
            )}
          </div>
        ),
      )}
    </div>
  );
  // submenus are portalled too: the menu scrolls when it is taller than the window, and a scroll box would clip a nested one
  return depth === 0 ? createPortal(<div role="region" aria-label={t("ctx.label")}>{body}</div>, document.body) : createPortal(body, document.body);
}

// listen from the start: the press that opens the first menu happens before any menu has rendered
trackPresses();

/** Context menu at viewport coordinates; closes on outside click, Escape, scroll or resize. */
export function ContextMenu({ x, y, items, onClose, opener: openerProp }: { x: number; y: number; items: MenuItem[]; onClose: () => void; /** the trigger element, when the caller knows it (otherwise inferred from the last press / focus) */ opener?: HTMLElement | null }) {
  trackPresses();
  const opener = useRef<Element | null>(null);
  const returnTo = useRef<Element | null>(null);
  const first = useRef(true);
  if (first.current) {
    first.current = false;
    opener.current = openerProp ?? resolveOpener(lastPress(), document.activeElement, Date.now());
    // captured while rendering, before the menu moves focus to its first item
    returnTo.current = resolveReturnFocus(opener.current, document.activeElement, document.body, pressedFocusable(lastPress(), Date.now()));
  }
  const restore = () => {
    const el = liveReturnTarget(returnTo.current, () => document.querySelectorAll("[aria-label]"));
    if (el instanceof HTMLElement) el.focus({ preventScroll: true });
  };
  useEffect(() => {
    const el = opener.current;
    if (!el || !el.hasAttribute("aria-expanded")) return;
    const before = el.getAttribute("aria-expanded");
    el.setAttribute("aria-expanded", "true");
    return () => { el.setAttribute("aria-expanded", before ?? "false"); };
  }, []);
  useEffect(() => {
    const down = (e: Event) => {
      const t = e.target as Element | null;
      if (t?.closest?.(".ctx")) return;
      const el = opener.current;
      if (el && isOpenerPress(t, el) && (e as MouseEvent).button === 0) swallowNextClick(el);
      onClose();
    };
    window.addEventListener("mousedown", down, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    // scrolling the menu itself (it scrolls when taller than the window) must not close it
    const scroll = (e: Event) => { if (!(e.target instanceof Element && e.target.closest(".ctx"))) onClose(); };
    window.addEventListener("scroll", scroll, true);
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", scroll, true);
    };
  }, [onClose]);
  return <Menu items={items} x={x} y={y} onClose={onClose} onRestore={restore} />;
}
