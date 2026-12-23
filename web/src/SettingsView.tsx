import { GlossaryButton } from "./TechnicalGlossary";
import { useRef, useState } from "react";
import { SavedPasswords } from "./SavedPasswords";
import { PresentationSettings } from "./PresentationSettings";
import { AppSettings } from "./AppSettings";
import { PanelCloseButton } from "./PanelCloseButton";
import { ThemeMenu } from "./ThemeMenu";
import { Dropdown } from "./Dropdown";
import { TREE_FOLDS, UP_ROWS, setSettings, useSettings, type TreeFold, type UpRow } from "./settings";
import { usePhone } from "./viewport";
import * as Ic from "lucide-react";
import { useDialogFocus } from "./dialogFocus";

const ICON: Record<UpRow, Ic.LucideIcon> = { dots: Ic.CornerLeftUp, up: Ic.ArrowUp, hidden: Ic.EyeOff };
const FOLD_ICON: Record<TreeFold, Ic.LucideIcon> = { 0: Ic.ListTree, 2: Ic.Ellipsis, 3: Ic.Ellipsis, 4: Ic.Ellipsis, 5: Ic.Ellipsis };

export type SettingsSectionId = "theme" | "up" | "fold" | "reading" | "disks" | "app" | "passwords";

export const SETTINGS_SECTIONS: readonly { value: SettingsSectionId; label: string }[] = [
  { value: "theme", label: "Theme" },
  { value: "up", label: "Parent folder row" },
  { value: "fold", label: "Sidebar folder paths" },
  { value: "reading", label: "Reading" },
  { value: "disks", label: "Disks and mounts" },
  { value: "app", label: "App" },
  { value: "passwords", label: "Saved passwords" },
];

/** Settings view (overlay like the trash browser). Choices are kept in this browser. */
export function SettingsView({ onClose, onOpenDisks, theme }: { onClose: () => void; onOpenDisks: () => void; theme: React.ComponentProps<typeof ThemeMenu> }) {
  const s = useSettings();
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
      aria-label="Settings"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        // A confirmation dialog opened from inside Settings handles its own Escape.
        if ((e.target as Element | null)?.closest('[role="dialog"]') !== root.current) return;
        onClose();
      }}
    >
      <div className="ed-head" role="group" aria-label="Toolbar">
        {phone ? (
          <div className="set-phone-nav">
            <b>Settings</b>
            <Ic.ChevronRight className="set-phone-sep" size={14} aria-hidden="true" />
            <Dropdown
              label="Settings section"
              value={section}
              onChange={(v) => setSection(v as SettingsSectionId)}
              options={SETTINGS_SECTIONS.map((sec) => ({ value: sec.value, label: sec.label }))}
              className="set-phone-dd"
            />
          </div>
        ) : (
          <b>Settings</b>
        )}
        <span className="ed-spacer" />
        <GlossaryButton />
        <PanelCloseButton label="Close Settings" shortcut="Esc" onClose={onClose} />
      </div>
      <div className="ed-body set-body">
        {show("theme") && (
          <section className="set-sec" aria-labelledby="set-theme">
            <h2 id="set-theme">Theme</h2>
            <ThemeMenu {...theme} />
          </section>
        )}
        {show("up") && (
          <section className="set-sec" aria-labelledby="set-up">
            <h2 id="set-up">Parent folder row</h2>
            <p className="muted">The row at the top of a folder listing that goes up one level. It stays visible while a folder loads, in the grid and in compare mode.</p>
            <div className="set-opts" role="radiogroup" aria-labelledby="set-up">
              {UP_ROWS.map((o) => {
                const Icon = ICON[o.value];
                return (
                  <label key={o.value} className={"set-opt" + (s.upRow === o.value ? " on" : "")}>
                    <input type="radio" name="upRow" value={o.value} checked={s.upRow === o.value} onChange={() => setSettings({ upRow: o.value })} />
                    <Icon aria-hidden="true" />
                    <span><b>{o.label}</b><span className="muted">{o.help}</span></span>
                  </label>
                );
              })}
            </div>
          </section>
        )}
        {show("fold") && (
          <section className="set-sec" aria-labelledby="set-fold">
            <h2 id="set-fold">Sidebar folder paths</h2>
            <p className="muted">Long paths in the sidebar collapse their middle folders into a "..." row.</p>
            <div className="set-opts" role="radiogroup" aria-labelledby="set-fold">
              {TREE_FOLDS.map((o) => {
                const Icon = FOLD_ICON[o.value];
                return (
                  <label key={o.value} className={"set-opt" + (s.treeFold === o.value ? " on" : "")}>
                    <input type="radio" name="treeFold" value={o.value} checked={s.treeFold === o.value} onChange={() => setSettings({ treeFold: o.value })} />
                    <Icon aria-hidden="true" />
                    <span><b>{o.label}</b><span className="muted">{o.help}</span></span>
                  </label>
                );
              })}
            </div>
          </section>
        )}
        {show("reading") && <PresentationSettings />}
        {show("disks") && (
          <section className="set-sec phone-only set-disks" aria-labelledby="set-disks">
            <h2 id="set-disks">Disks and mounts</h2>
            <p className="muted">Shows the disks and mounts of each machine, with their free space.</p>
            <button type="button" className="set-disks-btn" onClick={onOpenDisks}><Ic.HardDrive aria-hidden="true" /> Open Disks</button>
          </section>
        )}
        {show("app") && <AppSettings />}
        {show("passwords") && <SavedPasswords />}
      </div>
    </div>
  );
}
