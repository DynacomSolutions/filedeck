import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { enGB } from "./en-GB.ts";
import { th } from "./th.ts";

export type Locale = "en-GB" | "th";
export const DEFAULT_LOCALE: Locale = "en-GB";
export const LOCALES: readonly Locale[] = ["en-GB", "th"] as const;
export const LOCALE_STORAGE_KEY = "filedeck.locale";

export type MessageKey = keyof typeof enGB;
export type MessageCatalogue = Record<MessageKey, string>;
export type MessageVars = Record<string, string | number | boolean | null | undefined>;

export const MESSAGES: Record<Locale, MessageCatalogue> = {
  "en-GB": enGB,
  th,
};

export function normalizeLocale(value: unknown): Locale {
  if (typeof value !== "string") return DEFAULT_LOCALE;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "th" || trimmed.startsWith("th-")) return "th";
  if (trimmed === "en-gb" || trimmed === "en" || trimmed.startsWith("en-")) return "en-GB";
  return DEFAULT_LOCALE;
}

function readStoredLocale(): Locale {
  try {
    if (typeof localStorage === "undefined") return DEFAULT_LOCALE;
    const raw = localStorage.getItem(LOCALE_STORAGE_KEY);
    return raw ? normalizeLocale(raw) : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

export function syncDocumentLang(locale: Locale): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = locale;
  }
}

let currentLocale: Locale = readStoredLocale();
syncDocumentLang(currentLocale);

const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(next: Locale): void {
  const normalized = normalizeLocale(next);
  currentLocale = normalized;
  syncDocumentLang(normalized);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LOCALE_STORAGE_KEY, normalized);
    }
  } catch {
    /* storage unavailable: keep in-memory locale for this session */
  }
  notify();
}

export function reloadLocaleFromStorage(): Locale {
  currentLocale = readStoredLocale();
  syncDocumentLang(currentLocale);
  notify();
  return currentLocale;
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === LOCALE_STORAGE_KEY || e.key === null) {
      reloadLocaleFromStorage();
    }
  });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function interpolate(template: string, vars?: MessageVars): string {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    if (!(name in vars)) return match;
    const value = vars[name];
    return value === null || value === undefined ? "" : String(value);
  });
}

export function translate(key: MessageKey, vars?: MessageVars, locale: Locale = currentLocale): string {
  const catalogue = MESSAGES[locale] ?? MESSAGES[DEFAULT_LOCALE];
  const raw = catalogue[key] ?? MESSAGES[DEFAULT_LOCALE][key] ?? String(key);
  return interpolate(raw, vars);
}

/** Shorthand translator for non-React helpers and callbacks. */
export const t = translate;

export function formatNumber(value: number, options?: Intl.NumberFormatOptions, locale: Locale = currentLocale): string {
  if (!Number.isFinite(value)) return String(value);
  try {
    return new Intl.NumberFormat(locale, options).format(value);
  } catch {
    return value.toLocaleString(locale);
  }
}

export function formatDate(value: number | Date, options?: Intl.DateTimeFormatOptions, locale: Locale = currentLocale): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(locale, options ?? { dateStyle: "medium" }).format(d);
  } catch {
    return d.toLocaleDateString(locale);
  }
}

export function formatTime(value: number | Date, options?: Intl.DateTimeFormatOptions, locale: Locale = currentLocale): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(locale, options ?? { hour: "2-digit", minute: "2-digit" }).format(d);
  } catch {
    return d.toLocaleTimeString(locale);
  }
}

export function formatDateTime(value: number | Date, options?: Intl.DateTimeFormatOptions, locale: Locale = currentLocale): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(locale, options ?? { dateStyle: "medium", timeStyle: "short" }).format(d);
  } catch {
    return d.toLocaleString(locale);
  }
}

const LocaleOverrideContext = createContext<Locale | null>(null);

export function I18nProvider({ locale, children }: { locale?: Locale; children: ReactNode }) {
  return createElement(LocaleOverrideContext.Provider, { value: locale ?? null }, children);
}

export function useLocale(): readonly [Locale, (next: Locale) => void] {
  const override = useContext(LocaleOverrideContext);
  const storeLocale = useSyncExternalStore(subscribe, getLocale, getLocale);
  const active = override ?? storeLocale;
  return [active, setLocale] as const;
}

export function useT(): (key: MessageKey, vars?: MessageVars) => string {
  const [locale] = useLocale();
  return useMemo(() => (key: MessageKey, vars?: MessageVars) => translate(key, vars, locale), [locale]);
}

export function useI18n() {
  const [locale, updateLocale] = useLocale();
  return useMemo(
    () => ({
      locale,
      setLocale: updateLocale,
      t: (key: MessageKey, vars?: MessageVars) => translate(key, vars, locale),
      formatNumber: (value: number, options?: Intl.NumberFormatOptions) => formatNumber(value, options, locale),
      formatDate: (value: number | Date, options?: Intl.DateTimeFormatOptions) => formatDate(value, options, locale),
      formatTime: (value: number | Date, options?: Intl.DateTimeFormatOptions) => formatTime(value, options, locale),
      formatDateTime: (value: number | Date, options?: Intl.DateTimeFormatOptions) => formatDateTime(value, options, locale),
    }),
    [locale, updateLocale],
  );
}

export { enGB, th };
