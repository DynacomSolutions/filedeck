import { useI18n, type Locale } from "./i18n";
import { Tip } from "./Tooltip";

const OPTIONS: readonly { value: Locale; shortKey: "lang.enGB.short" | "lang.th.short"; fullKey: "lang.enGB" | "lang.th" }[] = [
  { value: "en-GB", shortKey: "lang.enGB.short", fullKey: "lang.enGB" },
  { value: "th", shortKey: "lang.th.short", fullKey: "lang.th" },
];

export function LanguageSwitcher({ compact = false }: { compact?: boolean }) {
  const { locale, setLocale, t } = useI18n();

  const move = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = OPTIONS[(i + d + OPTIONS.length) % OPTIONS.length]!;
    setLocale(next.value);
    (e.currentTarget.closest("[role=radiogroup]")?.querySelector(`[data-lang="${next.value}"]`) as HTMLElement | null)?.focus();
  };

  return (
    <div className={"theme-seg lang-seg" + (compact ? " lang-seg--compact" : "")} role="radiogroup" aria-label={t("lang.label")}>
      {OPTIONS.map(({ value, shortKey, fullKey }, i) => {
        const full = t(fullKey);
        const label = compact ? t(shortKey) : full;
        return (
          <Tip key={value} label={full}>
            <button
              type="button"
              data-lang={value}
              lang={value}
              role="radio"
              aria-label={full}
              aria-checked={locale === value}
              tabIndex={locale === value ? 0 : -1}
              onClick={() => setLocale(value)}
              onKeyDown={(e) => move(e, i)}
            >
              {label}
            </button>
          </Tip>
        );
      })}
    </div>
  );
}
