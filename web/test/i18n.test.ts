import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  LOCALES,
  MESSAGES,
  enGB,
  formatDate,
  formatDateTime,
  formatNumber,
  formatTime,
  getLocale,
  interpolate,
  normalizeLocale,
  reloadLocaleFromStorage,
  setLocale,
  th,
  translate,
  type Locale,
  type MessageKey,
} from "../src/i18n/index.ts";

function placeholders(template: string): string[] {
  const found = new Set<string>();
  for (const match of template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    if (match[1]) found.add(match[1]);
  }
  return Array.from(found).sort();
}

test("en-GB and th catalogues have 100% key parity", () => {
  const enKeys = Object.keys(enGB).sort();
  const thKeys = Object.keys(th).sort();

  const missingInTh = enKeys.filter((k) => !(k in th));
  const extraInTh = thKeys.filter((k) => !(k in enGB));

  assert.deepEqual(missingInTh, [], `Keys missing in th: ${missingInTh.join(", ")}`);
  assert.deepEqual(extraInTh, [], `Extra keys in th: ${extraInTh.join(", ")}`);
  assert.equal(enKeys.length, thKeys.length);
  assert.ok(enKeys.length > 500, `Expected substantial catalogue, found ${enKeys.length} keys`);
});

test("no empty or whitespace-only values in any locale catalogue", () => {
  for (const locale of LOCALES) {
    const catalogue = MESSAGES[locale];
    const emptyKeys = Object.entries(catalogue)
      .filter(([, value]) => typeof value !== "string" || value.trim().length === 0)
      .map(([key]) => key);
    assert.deepEqual(emptyKeys, [], `Empty values in ${locale}: ${emptyKeys.join(", ")}`);
  }
});

test("every key has matching interpolation placeholders across en-GB and th", () => {
  const mismatches: string[] = [];
  for (const key of Object.keys(enGB) as MessageKey[]) {
    const enVars = placeholders(enGB[key]);
    const thVars = placeholders(th[key]);
    if (enVars.join(",") !== thVars.join(",")) {
      mismatches.push(`${key}: en-GB=[${enVars.join(",")}] vs th=[${thVars.join(",")}]`);
    }
  }
  assert.deepEqual(mismatches, [], `Placeholder mismatches:\n${mismatches.join("\n")}`);
});

test("Thai catalogue translates user-facing prose instead of leaving English fallbacks", () => {
  const ALLOWED_IDENTICAL = new Set<string>([
    "lang.enGB",
    "lang.enGB.short",
    "lang.th",
    "lang.th.short",
    "common.ok",
    "common.sha256",
    "nav.git",
    "props.tab.git",
    "git.branch",
    "git.badgeAria",
    "preview.hex",
    "preview.pdf",
    "preview.csv",
    "preview.tsv",
    "preview.json",
    "preview.markdown",
    "preview.utf8",
    "sr.mode.glob",
    "sr.mode.regex",
    "acc.tailscale",
    "sys.colTailscale",
    "tl.tailscale",
    "conn.url",
    "conn.sftp",
    "conn.s3",
    "conn.smb",
    "conn.webdav",
    "st.fanotify",
    "gloss.abbr.SFTP",
    "gloss.abbr.S3",
    "gloss.abbr.SMB",
    "gloss.abbr.WebDAV",
    "gloss.abbr.SHA-256",
    "st.mbPerSec",
  ]);
  const untranslated: string[] = [];
  for (const key of Object.keys(enGB) as MessageKey[]) {
    if (ALLOWED_IDENTICAL.has(key)) continue;
    const enVal = enGB[key];
    const thVal = th[key];
    // Ignore purely numeric / punctuation / placeholder-only strings
    const stripped = enVal.replace(/\{[a-zA-Z0-9_]+\}/g, "").trim();
    if (!/[a-zA-Z]{2,}/.test(stripped)) continue;
    if (enVal === thVal) {
      untranslated.push(`${key} = ${JSON.stringify(enVal)}`);
    }
  }
  assert.deepEqual(untranslated, [], `Untranslated keys in th:\n${untranslated.join("\n")}`);
});

test("normalizeLocale maps supported and unknown values safely", () => {
  assert.equal(normalizeLocale("en-GB"), "en-GB");
  assert.equal(normalizeLocale("en-gb"), "en-GB");
  assert.equal(normalizeLocale("en"), "en-GB");
  assert.equal(normalizeLocale("en-US"), "en-GB");
  assert.equal(normalizeLocale("th"), "th");
  assert.equal(normalizeLocale("th-TH"), "th");
  assert.equal(normalizeLocale("  TH-th "), "th");
  assert.equal(normalizeLocale("fr-FR"), DEFAULT_LOCALE);
  assert.equal(normalizeLocale(""), DEFAULT_LOCALE);
  assert.equal(normalizeLocale(null), DEFAULT_LOCALE);
  assert.equal(normalizeLocale(undefined), DEFAULT_LOCALE);
});

test("interpolate substitutes variables, handles nullish values, and preserves unknown placeholders", () => {
  assert.equal(interpolate("Hello {name}, {count} items", { name: "Ada", count: 3 }), "Hello Ada, 3 items");
  assert.equal(interpolate("Value: {v}", { v: null }), "Value: ");
  assert.equal(interpolate("Value: {v}", { v: undefined }), "Value: ");
  assert.equal(interpolate("Keep {missing}", { other: 1 }), "Keep {missing}");
  assert.equal(interpolate("No vars"), "No vars");
});

test("translate resolves active locale, explicit locale, and fallback safely", () => {
  const prev = getLocale();
  try {
    setLocale("en-GB");
    assert.equal(translate("common.save"), "Save");
    assert.equal(translate("common.save", undefined, "th"), "บันทึก");

    setLocale("th");
    assert.equal(translate("common.save"), "บันทึก");
    assert.equal(translate("common.save", undefined, "en-GB"), "Save");

    // Fallback for unknown key returns key string rather than throwing
    assert.equal(translate("nonexistent.key" as MessageKey), "nonexistent.key");
    // Fallback for invalid locale uses DEFAULT_LOCALE
    assert.equal(translate("common.save", undefined, "zz" as Locale), "Save");
  } finally {
    setLocale(prev);
  }
});

test("setLocale persists to localStorage and updates document.documentElement.lang", () => {
  const store = new Map<string, string>();
  const prevLocalStorage = globalThis.localStorage;
  const prevDocument = globalThis.document;
  const fakeDoc = { documentElement: { lang: "en-GB" } };

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: fakeDoc,
  });

  try {
    setLocale("th");
    assert.equal(getLocale(), "th");
    assert.equal(store.get(LOCALE_STORAGE_KEY), "th");
    assert.equal(fakeDoc.documentElement.lang, "th");

    // Reload from storage after external change
    store.set(LOCALE_STORAGE_KEY, "en-GB");
    assert.equal(reloadLocaleFromStorage(), "en-GB");
    assert.equal(getLocale(), "en-GB");
    assert.equal(fakeDoc.documentElement.lang, "en-GB");

    // Invalid stored value falls back to DEFAULT_LOCALE
    store.set(LOCALE_STORAGE_KEY, "invalid-locale");
    assert.equal(reloadLocaleFromStorage(), DEFAULT_LOCALE);
    assert.equal(fakeDoc.documentElement.lang, DEFAULT_LOCALE);
  } finally {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevLocalStorage });
    Object.defineProperty(globalThis, "document", { configurable: true, value: prevDocument });
    setLocale(DEFAULT_LOCALE);
  }
});

test("locale-aware number, date, time, and date-time formatters work for en-GB and th", () => {
  const sample = Date.UTC(2026, 4, 15, 14, 30, 0);

  assert.equal(formatNumber(12345.67, undefined, "en-GB"), "12,345.67");
  assert.equal(formatNumber(12345.67, undefined, "th"), "12,345.67");
  assert.equal(formatNumber(Number.NaN, undefined, "en-GB"), "NaN");

  const enDate = formatDate(sample, { dateStyle: "medium", timeZone: "UTC" }, "en-GB");
  const thDate = formatDate(sample, { dateStyle: "medium", timeZone: "UTC" }, "th");
  assert.ok(enDate.length > 0);
  assert.ok(thDate.length > 0);
  assert.notEqual(enDate, thDate);

  const enTime = formatTime(sample, { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }, "en-GB");
  const thTime = formatTime(sample, { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }, "th");
  assert.ok(enTime.includes("14"));
  assert.ok(thTime.includes("14"));

  const enDateTime = formatDateTime(sample, { dateStyle: "short", timeStyle: "short", timeZone: "UTC" }, "en-GB");
  const thDateTime = formatDateTime(sample, { dateStyle: "short", timeStyle: "short", timeZone: "UTC" }, "th");
  assert.ok(enDateTime.length > 0);
  assert.ok(thDateTime.length > 0);

  assert.equal(formatDate(Number.NaN), "");
  assert.equal(formatTime(Number.NaN), "");
  assert.equal(formatDateTime(Number.NaN), "");
});
