import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const accessibility = readFileSync(new URL("../src/accessibility.css", import.meta.url), "utf8");
const designTokens = readFileSync(new URL("../src/designTokens.css", import.meta.url), "utf8");
const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const filePanel = readFileSync(new URL("../src/FilePanel.tsx", import.meta.url), "utf8");
const addressBar = readFileSync(new URL("../src/AddressBar.tsx", import.meta.url), "utf8");
const theme = readFileSync(new URL("../public/assets/theme.css", import.meta.url), "utf8");

function declaration(css: string, selector: string, name: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const block = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1];
  const value = block?.match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`))?.[1]?.trim();
  assert.ok(value, `expected ${name} declaration for ${selector}`);
  return value;
}

function luminance(hex: string): number {
  const channels = hex.slice(1).match(/.{2}/g)!.map((part) => parseInt(part, 16) / 255);
  const linear = channels.map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test("dark muted text retains AAA contrast", () => {
  const darkSelector = ':root:not([data-theme="light"])';
  const muted = declaration(designTokens, darkSelector, "--muted");

  const backgrounds = [
    declaration(theme, ":root", "--surface"),
    declaration(theme, ":root", "--surface-2"),
    declaration(theme, ":root", "--surface-3"),
  ];
  for (const background of backgrounds) {
    assert.ok(contrast(muted, background) >= 7, `muted text must reach 7:1 on ${background}`);
  }
  // the size and modified cells of a selected row sit on the selection tint (accent at 12% over the surface)
  const tint = (fg: string, bg: string, a: number) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(fg.slice(i, i + 2), 16) * a + parseInt(bg.slice(i, i + 2), 16) * (1 - a)).toString(16).padStart(2, "0")).join("");
  assert.ok(contrast(muted, tint("#4f8cff", declaration(theme, ":root", "--surface")!, 0.12)) >= 7, "muted text must reach 7:1 on the selected row");
});

test("address edit target keeps its 44px minimum when breadcrumbs shrink", () => {
  assert.match(styles, /\.addr>\.tip:has\(\.addr-fill\)\{[^}]*min-width:44px/);
  assert.match(styles, /\.addr-fill\{[^}]*flex:1 1 44px;min-width:44px/);
});

import { enGB } from "../src/i18n/en-GB.ts";

test("the panel header keeps its navigation and address targets", () => {
  for (const [key, label] of [["common.back", "Back"], ["common.forward", "Forward"], ["fp.upOneFolder", "Up one folder"]] as const) {
    assert.equal(enGB[key], label);
    assert.ok(filePanel.includes(`aria-label={t("${key}")}`), `${label} remains rendered at narrow widths`);
  }
  assert.equal(enGB["fp.splitRight"], "Split right");
  assert.ok(filePanel.includes('label: t("fp.splitRight")'), "Split right remains rendered at narrow widths");
  assert.equal(enGB["addr.recentLocations"], "Recent locations");
  assert.ok(addressBar.includes('aria-label={t("addr.recentLocations")}'), "Recent locations remains rendered at narrow widths");
  assert.match(styles, /\.fp-up,\s*\.fp-actions button,[\s\S]*?min-width: 44px !important/);
  assert.match(styles, /\.addr-recent,[\s\S]*?min-width: 44px !important/);
});

test("active-state controls (buttons, tabs, toggles, options) set no border, underline, inset bar, ring or outline outside forced-colours", () => {
  const active = /(\.on\b|\.marked\b|\.tab-on\b|aria-(pressed|selected|checked|current)=["']?true|aria-current=true|\.set-opt\.on)/;
  const forbidden = /(?:^|;)\s*(?:border(?:-(?:top|right|bottom|left))?(?:-color)?\s*:\s*(?!0\b|none|transparent)[^;]+|outline\s*:\s*(?!0\b|none)[^;]+|text-decoration[^:]*:\s*[^;]*underline[^;]*)/;
  const insetMark = /inset\s+(?:0\s+-?\d+px\s+0|-?\d+px\s+0\s+0|0\s+0\s+0\s+\d)/;
  const offenders: string[] = [];
  for (const [name, source] of [["accessibility.css", accessibility], ["styles.css", styles]] as const) {
    const css = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@media\s*\(forced-colors:\s*active\)\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = m[1]!.split(",").map((x) => x.trim()).filter((x) => active.test(x) && !/::|\.dot\b|\.addr-pop|\.fp\.active/.test(x));
      if (!selectors.length) continue;
      if (forbidden.test(m[2]!) || insetMark.test(m[2]!)) offenders.push(`${name}: ${selectors.join(", ")} { ${m[2]!.trim()} }`);
    }
  }
  assert.deepEqual(offenders, []);
});
