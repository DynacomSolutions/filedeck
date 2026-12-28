import { useEffect, useMemo, useRef, useState } from "react";
import * as Ic from "lucide-react";
import { TechnicalGlossary } from "./TechnicalGlossary";
import { backdropClose, resetDialogScroll } from "./dialogFocus";
import { useI18n, type MessageKey } from "./i18n";

const GROUPS: { titleKey: MessageKey; rows: { key: string; keyMsg?: MessageKey; descKey: MessageKey }[] }[] = [
  {
    titleKey: "kbd.groupNavigate",
    rows: [
      { key: "Up / Down", descKey: "kbd.navUpDown" },
      { key: "Home / End", descKey: "kbd.navHomeEnd" },
      { key: "Page Up / Page Down", descKey: "kbd.navPage" },
      { key: "Enter", descKey: "kbd.navEnter" },
      { key: "Backspace / Alt+Up", descKey: "kbd.navParent" },
      { key: "Alt+PageDown / Alt+PageUp", descKey: "kbd.navPanels" },
      { key: "Ctrl+F", descKey: "kbd.navFilter" },
      { key: "Alt+P", descKey: "kbd.navMultiPanel" },
      { key: "Alt+Shift+Arrows", descKey: "kbd.navDock" },
      { key: "Alt+S", descKey: "kbd.navStorage" },
      { key: "Ctrl+Shift+F", descKey: "kbd.navSearch" },
      { key: "Esc", descKey: "kbd.navEsc" },
    ],
  },
  {
    titleKey: "kbd.groupSelect",
    rows: [
      { key: "Ctrl+A", descKey: "kbd.selAll" },
      { key: "Ctrl+click / Shift+click", descKey: "kbd.selClick" },
    ],
  },
  {
    titleKey: "kbd.groupAct",
    rows: [
      { key: "F2", descKey: "kbd.actRename" },
      { key: "Alt+Enter", descKey: "kbd.actProps" },
      { key: "F4", descKey: "kbd.actEdit" },
      { key: "F5", descKey: "kbd.actCopyNext" },
      { key: "F6", descKey: "kbd.actMoveNext" },
      { key: "F7", descKey: "kbd.actNewFolder" },
      { key: "Alt+N / Alt+U", descKey: "kbd.actNewUpload" },
      { key: "Alt+R / Alt+C", descKey: "kbd.actRefreshCopy" },
      { key: "Del", descKey: "kbd.actTrash" },
      { key: "Shift+Del", descKey: "kbd.actDelete" },
      { key: "Ctrl+C / Ctrl+X / Ctrl+V", descKey: "kbd.actClipboard" },
      { key: "context-transfer", keyMsg: "kbd.actContextTransferKey", descKey: "kbd.actContextTransfer" },
      { key: "Shift+F10 / Menu key", descKey: "kbd.actContextMenu" },
      { key: "?", descKey: "kbd.actHelp" },
    ],
  },
];

export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(document.activeElement as HTMLElement | null);
  const [helpKeyEnabled, setHelpKeyEnabled] = useState(() => {
    try { return localStorage.getItem("filedeck.help-key-disabled") !== "true"; }
    catch { return true; }
  });
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      resetDialogScroll(el);
      el.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(frame);
      opener.current?.focus({ preventScroll: true });
    };
  }, []);
  const latest = useRef(onClose);
  latest.current = onClose;
  const backdrop = useMemo(() => backdropClose(() => latest.current()), []);
  const trap = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" || (e.key === "?" && e.target === ref.current)) {
      e.preventDefault();
      e.stopPropagation();
      return onClose();
    }
    if (e.key !== "Tab" || !ref.current) return;
    const f = Array.from(ref.current.querySelectorAll<HTMLElement>("button:not([disabled]),input:not([disabled]),summary,a[href],[tabindex]:not([tabindex='-1'])")).filter((el) => el.offsetParent !== null);
    if (!f.length) return;
    const first = f[0]!;
    const last = f[f.length - 1]!;
    if (e.shiftKey && document.activeElement === first) (e.preventDefault(), last.focus());
    else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first.focus());
  };
  return (
    <div className="modal-back" {...backdrop}>
      <div
        ref={ref}
        className="modal wide kbd-help"
        role="dialog"
        aria-modal="true"
        aria-label={t("kbd.title")}
        tabIndex={-1}
        onKeyDown={trap}
      >
        <h2>{t("kbd.title")}</h2>
        {GROUPS.map((g) => (
          <section key={g.titleKey}>
            <h3>{t(g.titleKey)}</h3>
            <dl>
              {g.rows.map((r) => {
                const label = r.keyMsg ? t(r.keyMsg) : r.key;
                return (
                  <div key={r.key}>
                    <dt>{label.split(" / ").map((x, i) => (i ? [" / ", <kbd key={x}>{x}</kbd>] : <kbd key={x}>{x}</kbd>))}</dt>
                    <dd>{t(r.descKey)}</dd>
                  </div>
                );
              })}
            </dl>
          </section>
        ))}
        <label className="shortcut-pref">
          <input
            className="shortcut-pref-input"
            type="checkbox"
            checked={helpKeyEnabled}
            onChange={(e) => {
              const enabled = e.currentTarget.checked;
              setHelpKeyEnabled(enabled);
              try { localStorage.setItem("filedeck.help-key-disabled", String(!enabled)); } catch { /* page-session choice still applies to this dialog */ }
            }}
          />
          {t("kbd.enableHelpKey")}
        </label>
        <TechnicalGlossary />
        <div className="modal-actions">
          <button type="button" onClick={onClose}><Ic.X /> {t("common.close")}</button>
        </div>
      </div>
    </div>
  );
}
