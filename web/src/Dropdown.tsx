import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, type LucideIcon } from "lucide-react";

export interface DropdownOption {
  value: string;
  label: string;
  Icon?: LucideIcon;
  disabled?: boolean;
}

interface Props {
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  /** accessible name of the control (the current option is appended to the trigger's name) */
  label: string;
  /** trigger shows only the selected option's icon (needs an Icon on every option) */
  iconOnly?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  id?: string;
  className?: string;
  /** keeps the trigger focused after a choice (the default); exposed so callers can re-focus after a remount */
  triggerRef?: React.Ref<HTMLButtonElement>;
}

/** Whether a pointerdown at `target` should close an open menu: never when it lands on the trigger, which toggles itself. */
export const shouldCloseOnOutside = (target: Node | null, menu: Node | null, trigger: Node | null): boolean =>
  !!target && !(menu && menu.contains(target)) && !(trigger && trigger.contains(target));

/** Pure: compute a menu's new `scrollTop` so `item` stays visible inside `container` without scrolling any ancestor dialog or page. */
export function scrollItemIntoContainer(
  container: { scrollTop: number; clientHeight: number },
  item: { offsetTop: number; offsetHeight: number },
): number {
  if (item.offsetTop < container.scrollTop) return item.offsetTop;
  const bottom = item.offsetTop + item.offsetHeight;
  if (bottom > container.scrollTop + container.clientHeight) {
    return Math.max(0, bottom - container.clientHeight);
  }
  return container.scrollTop;
}

/** Scroll a DOM item into view inside a specific scroll container using bounding rects, never scrolling ancestors. */
export function scrollElementIntoContainer(container: HTMLElement, item: HTMLElement): void {
  const cr = container.getBoundingClientRect();
  const ir = item.getBoundingClientRect();
  const nextTop = scrollItemIntoContainer(
    container,
    { offsetTop: ir.top - cr.top + container.scrollTop, offsetHeight: ir.height },
  );
  if (nextTop !== container.scrollTop) container.scrollTop = nextTop;
}

/** Pure: position a portalled dropdown relative to its trigger within the viewport. */
export function computeDropdownPosition(
  trigger: { left: number; top: number; bottom: number; width: number },
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number; minWidth: number; maxH: number } {
  const below = viewport.height - trigger.bottom - 8;
  const up = menuSize.height > below && trigger.top > below;
  const maxH = Math.max(120, up ? trigger.top - 8 : below);
  return {
    left: Math.max(4, Math.min(trigger.left, viewport.width - Math.max(menuSize.width, trigger.width) - 4)),
    top: up ? Math.max(4, trigger.top - 4 - Math.min(menuSize.height, maxH)) : trigger.bottom + 4,
    minWidth: trigger.width,
    maxH,
  };
}

/** Custom replacement for the native select: a trigger button plus a themed `menu` of `menuitemradio` rows (arrows, Home/End, Enter/Space, Esc, type-ahead off). */
export function Dropdown({ value, options, onChange, label, iconOnly, disabled, autoFocus, id, className, triggerRef }: Props) {
  const [open, setOpen] = useState(false);
  const [cur, setCur] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; minWidth: number; maxH: number } | null>(null);
  const btn = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const selected = options.find((o) => o.value === value) ?? options[0];
  const enabled = options.map((o, i) => [o, i] as const).filter(([o]) => !o.disabled).map(([, i]) => i);

  const setBtn = useCallback((el: HTMLButtonElement | null) => {
    btn.current = el;
    if (typeof triggerRef === "function") triggerRef(el);
    else if (triggerRef) (triggerRef as React.MutableRefObject<HTMLButtonElement | null>).current = el;
  }, [triggerRef]);

  const close = useCallback((restore: boolean) => {
    setOpen(false);
    if (restore) btn.current?.focus({ preventScroll: true });
  }, []);
  const show = () => {
    setCur(Math.max(0, options.findIndex((o) => o.value === value)));
    setOpen(true);
  };

  const reposition = useCallback(() => {
    const triggerEl = btn.current;
    if (!triggerEl) return;
    const r = triggerEl.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) {
      setOpen(false);
      return;
    }
    const next = computeDropdownPosition(
      r,
      { width: menu.current?.offsetWidth ?? 0, height: menu.current?.offsetHeight ?? 0 },
      { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
    );
    setPos((prev) =>
      prev && prev.left === next.left && prev.top === next.top && prev.minWidth === next.minWidth && prev.maxH === next.maxH ? prev : next,
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    reposition();
  }, [open, options.length, reposition]);

  useEffect(() => {
    if (!open) return;
    const down = (e: Event) => shouldCloseOnOutside(e.target as Node, menu.current, btn.current) && setOpen(false);
    const away = () => setOpen(false);
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && menu.current?.contains(e.target)) return;
      reposition();
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", away);
    const ro = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reposition);
    if (ro && btn.current) {
      ro.observe(btn.current);
      const pane = btn.current.closest<HTMLElement>(".modal, .ed-body, .set-body, .acc-body, .view-body, .fp, .side-scroll, dialog");
      if (pane) ro.observe(pane);
    }
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", away);
      ro?.disconnect();
    };
  }, [open, reposition]);

  useEffect(() => {
    if (!open || !menu.current) return;
    const item = menu.current.querySelector<HTMLElement>(`[data-i="${cur}"]`);
    if (!item) return;
    item.focus({ preventScroll: true });
    // Scroll only the dropdown list itself so parent dialogs and panes never jump.
    scrollElementIntoContainer(menu.current, item);
  }, [open, cur, pos]);

  const choose = (o: DropdownOption) => {
    if (o.disabled) return;
    close(true);
    if (o.value !== value) onChange(o.value);
  };
  const onMenuKey = (e: React.KeyboardEvent) => {
    const at = enabled.indexOf(cur);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (enabled.length) setCur(enabled[(Math.max(at, 0) + (e.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length]!);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      if (enabled.length) setCur(enabled[e.key === "Home" ? 0 : enabled.length - 1]!);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const o = options[cur];
      if (o) choose(o);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === "Tab") {
      e.preventDefault();
      close(true);
    }
  };
  const onTriggerKey = (e: React.KeyboardEvent) => {
    if (open || disabled) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      show();
    }
  };

  // the visible text of a text trigger must be part of its accessible name (WCAG 2.5.3), so the current option is always appended
  const name = `${label}: ${selected?.label ?? ""}`;
  const Sel = selected?.Icon;
  return (
    <>
      <button
        ref={setBtn}
        id={id}
        type="button"
        className={"dd-btn" + (iconOnly ? " dd-icon" : "") + (open ? " open" : "") + (className ? " " + className : "")}
        aria-label={name}
        title={iconOnly ? name : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        autoFocus={autoFocus}
        onClick={() => (open ? close(false) : show())}
        onKeyDown={onTriggerKey}
      >
        {Sel && <Sel aria-hidden="true" />}
        {!iconOnly && <span className="dd-text">{selected?.label}</span>}
        {!iconOnly && <ChevronDown className="dd-caret" aria-hidden="true" />}
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            id={menuId}
            role="menu"
            aria-label={label}
            className="dd-menu"
            style={pos ? { left: pos.left, top: pos.top, minWidth: pos.minWidth, maxHeight: pos.maxH } : { left: -9999, top: 0 }}
            onKeyDown={onMenuKey}
          >
            {options.map((o, i) => (
              <button
                key={o.value}
                type="button"
                role="menuitemradio"
                aria-checked={o.value === value}
                data-i={i}
                tabIndex={i === cur ? 0 : -1}
                disabled={o.disabled}
                className={"dd-item" + (i === cur ? " cur" : "")}
                onMouseMove={() => !o.disabled && cur !== i && setCur(i)}
                onClick={() => choose(o)}
              >
                {o.Icon && <o.Icon aria-hidden="true" />}
                <span className="dd-text">{o.label}</span>
                {o.value === value && <Check className="dd-check" aria-hidden="true" />}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
