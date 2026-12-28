import { useEffect, useState } from "react";
import { Monitor, Moon, Sun, type LucideIcon } from "lucide-react";
import { brand } from "./brand";
import { useT } from "./i18n";
import { Tip } from "./Tooltip";

type Pref = "light" | "dark" | "auto";

const KEY = brand.themeKey;
const OPTIONS: { value: Pref; labelKey: "theme.light" | "theme.dark" | "theme.auto"; Icon: LucideIcon }[] = [
  { value: "light", labelKey: "theme.light", Icon: Sun },
  { value: "dark", labelKey: "theme.dark", Icon: Moon },
  { value: "auto", labelKey: "theme.auto", Icon: Monitor },
];

const stored = (): Pref => {
  try {
    const p = localStorage.getItem(KEY);
    return p === "light" || p === "dark" ? p : "auto";
  } catch {
    return "auto";
  }
};

const resolve = (p: Pref): "light" | "dark" =>
  p !== "auto" ? p : window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";

export function useTheme() {
  const [pref, setPref] = useState<Pref>(stored);

  // The attribute always holds the resolved scheme; Auto re-resolves live when the system setting changes.
  useEffect(() => {
    document.documentElement.dataset.theme = resolve(pref);
    if (pref !== "auto" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const f = () => (document.documentElement.dataset.theme = resolve("auto"));
    mq.addEventListener("change", f);
    return () => mq.removeEventListener("change", f);
  }, [pref]);

  const pick = (p: Pref) => {
    setPref(p);
    try {
      localStorage.setItem(KEY, p === "auto" ? "system" : p);
    } catch {
      /* storage unavailable */
    }
  };
  return { pref, pick };
}

export function ThemeMenu({ pref, pick }: ReturnType<typeof useTheme>) {
  const t = useT();
  const move = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const n = OPTIONS[(i + d + OPTIONS.length) % OPTIONS.length]!;
    pick(n.value);
    (e.currentTarget.closest("[role=radiogroup]")?.querySelector(`[data-v="${n.value}"]`) as HTMLElement | null)?.focus();
  };

  return (
    <div className="theme-seg" role="radiogroup" aria-label={t("theme.label")}>
      {OPTIONS.map(({ value, labelKey, Icon }, i) => {
        const label = t(labelKey);
        return (
          <Tip key={value} label={label}>
            <button type="button" data-v={value} role="radio" aria-label={label} aria-checked={pref === value} tabIndex={pref === value ? 0 : -1} onClick={() => pick(value)} onKeyDown={(e) => move(e, i)}>
              <Icon aria-hidden="true" />
            </button>
          </Tip>
        );
      })}
    </div>
  );
}
