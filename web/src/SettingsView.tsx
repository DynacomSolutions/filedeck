import { GlossaryButton } from "./TechnicalGlossary";
import { useRef, useState } from "react";
import { SavedPasswords } from "./SavedPasswords";
import { PresentationSettings } from "./PresentationSettings";
import { AppSettings } from "./AppSettings";
import { PanelCloseButton } from "./PanelCloseButton";
import { ThemeMenu } from "./ThemeMenu";
import { LanguageSwitcher } from "./LanguageSwitcher";
import { Dropdown } from "./Dropdown";
import { TREE_FOLDS, UP_ROWS, setSettings, useSettings, type TreeFold, type UpRow } from "./settings";
import { useT, type MessageKey } from "./i18n";
import { usePhone } from "./viewport";
import * as Ic from "lucide-react";
import { useDialogFocus } from "./dialogFocus";

const ICON: Record<UpRow, Ic.LucideIcon> = { dots: Ic.CornerLeftUp, up: Ic.ArrowUp, hidden: Ic.EyeOff };
const FOLD_ICON: Record<TreeFold, Ic.LucideIcon> = { 0: Ic.ListTree, 2: Ic.Ellipsis, 3: Ic.Ellipsis, 4: Ic.Ellipsis, 5: Ic.Ellipsis };
const UP_KEYS: Record<UpRow, { label: MessageKey; help: MessageKey }> = {
  dots: { label: "settings.up.dots", help: "settings.up.dots.help" },
  up: { label: "settings.up.up", help: "settings.up.up.help" },
  hidden: { label: "settings.up.hidden", help: "settings.up.hidden.help" },
};
const FOLD_KEYS: Record<TreeFold, { label: MessageKey; help: MessageKey }> = {
  0: { label: "settings.fold.0", help: "settings.fold.0.help" },
  2: { label: "settings.fold.2", help: "settings.fold.2.help" },
  3: { label: "settings.fold.3", help: "settings.fold.3.help" },
  4: { label: "settings.fold.4", help: "settings.fold.4.help" },
  5: { label: "settings.fold.5", help: "settings.fold.5.help" },
};

export type SettingsSectionId = "theme" | "language" | "up" | "fold" | "reading" | "disks" | "app" | "passwords";

export const SETTINGS_SECTIONS: readonly { value: SettingsSectionId; label: string; labelKey: MessageKey }[] = [
  { value: "theme", label: "Theme", labelKey: "settings.section.theme" },
  { value: "language", label: "Language", labelKey: "settings.section.language" },
  { value: "up", label: "Parent folder row", labelKey: "settings.section.up" },
  { value: "fold", label: "Sidebar folder paths", labelKey: "settings.section.fold" },
  { value: "reading", label: "Reading", labelKey: "settings.section.reading" },
  { value: "disks", label: "Disks and mounts", labelKey: "settings.section.disks" },
  { value: "app", label: "App", labelKey: "settings.section.app" },
  { value: "passwords", label: "Saved passwords", labelKey: "settings.section.passwords" },
];

/** Settings view (overlay like the trash browser). Choices are kept in this browser. */
export function SettingsView({ onClose, onOpenDisks, theme }: { onClose: () => void; onOpenDisks: () => void; theme: React.ComponentProps<typeof ThemeMenu> }) {
  const s = useSettings();
  const t = useT();
  const phone = usePhone();
  const [section, setSection] = useState<SettingsSectionId>("theme");
  const root = useRef<HTMLDivElement>(null);
  useDialogFocus(root, ".drawer-btn", { modal: false });
  const show = (id: SettingsSectionId) => !phone || section === id;
  return (
    <div
      ref={root}
      className="ed settings over"
      role="dialog"
      aria-label={t("settings.title")}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        // A confirmation dialog opened from inside Settings handles its own Escape.
        if ((e.target as Element | null)?.closest('[role="dialog"]') !== root.current) return;
        onClose();
      }}
    >
      <div className="ed-head" role="group" aria-label={t("common.toolbar")}>
        {phone ? (
          <div className="set-phone-nav">
            <b>{t("settings.title")}</b>
            <Ic.ChevronRight className="set-phone-sep" size={14} aria-hidden="true" />
            <Dropdown
              label={t("settings.section")}
              value={section}
              onChange={(v) => setSection(v as SettingsSectionId)}
              options={SETTINGS_SECTIONS.map((sec) => ({ value: sec.value, label: t(sec.labelKey) }))}
              className="set-phone-dd"
            />
          </div>
        ) : (
          <b>{t("settings.title")}</b>
        )}
        <span className="ed-spacer" />
        <GlossaryButton />
        <PanelCloseButton label={t("settings.close")} shortcut="Esc" onClose={onClose} />
      </div>
      <div className="ed-body set-body">
        {show("theme") && (
          <section className="set-sec" aria-labelledby="set-theme">
            <h2 id="set-theme">{t("settings.section.theme")}</h2>
            <ThemeMenu {...theme} />
          </section>
        )}
        {show("language") && (
          <section className="set-sec" aria-labelledby="set-language">
            <h2 id="set-language">{t("settings.section.language")}</h2>
            <p className="muted">{t("lang.help")}</p>
            <LanguageSwitcher />
          </section>
        )}
        {show("up") && (
          <section className="set-sec" aria-labelledby="set-up">
            <h2 id="set-up">{t("settings.section.up")}</h2>
            <p className="muted">{t("settings.up.help")}</p>
            <div className="set-opts" role="radiogroup" aria-labelledby="set-up">
              {UP_ROWS.map((o) => {
                const Icon = ICON[o.value];
                const k = UP_KEYS[o.value];
                return (
                  <label key={o.value} className={"set-opt" + (s.upRow === o.value ? " on" : "")}>
                    <input type="radio" name="upRow" value={o.value} checked={s.upRow === o.value} onChange={() => setSettings({ upRow: o.value })} />
                    <Icon aria-hidden="true" />
                    <span><b>{t(k.label)}</b><span className="muted">{t(k.help)}</span></span>
                  </label>
                );
              })}
            </div>
          </section>
        )}
        {show("fold") && (
          <section className="set-sec" aria-labelledby="set-fold">
            <h2 id="set-fold">{t("settings.section.fold")}</h2>
            <p className="muted">{t("settings.fold.help")}</p>
            <div className="set-opts" role="radiogroup" aria-labelledby="set-fold">
              {TREE_FOLDS.map((o) => {
                const Icon = FOLD_ICON[o.value];
                const k = FOLD_KEYS[o.value];
                return (
                  <label key={o.value} className={"set-opt" + (s.treeFold === o.value ? " on" : "")}>
                    <input type="radio" name="treeFold" value={o.value} checked={s.treeFold === o.value} onChange={() => setSettings({ treeFold: o.value })} />
                    <Icon aria-hidden="true" />
                    <span><b>{t(k.label)}</b><span className="muted">{t(k.help)}</span></span>
                  </label>
                );
              })}
            </div>
          </section>
        )}
        {show("reading") && <PresentationSettings />}
        {show("disks") && (
          <section className="set-sec phone-only set-disks" aria-labelledby="set-disks">
            <h2 id="set-disks">{t("settings.section.disks")}</h2>
            <p className="muted">{t("settings.disks.help")}</p>
            <button type="button" className="set-disks-btn" onClick={onOpenDisks}><Ic.HardDrive aria-hidden="true" /> {t("settings.disks.open")}</button>
          </section>
        )}
        {show("app") && <AppSettings />}
        {show("passwords") && <SavedPasswords />}
      </div>
    </div>
  );
}
