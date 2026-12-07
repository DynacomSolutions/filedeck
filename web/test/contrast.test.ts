import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
// @ts-expect-error plain ES module shared with the browser checks
import { composite, contrastBetween, contrastRatio } from "./browser/contrast.mjs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const accessibility = read("../src/accessibility.css");
const designTokens = read("../src/designTokens.css");
const styles = read("../src/styles.css");
const columns = read("../src/columns.css");
const sidebar = read("../src/sidebar.css");
const theme = read("../public/assets/theme.css");
const bars = read("../src/bars.css");
const viewPanel = read("../src/viewPanel.css");
const status = read("../src/status.css");
const sunburst = read("../src/storageSunburst.css");
const message = read("../src/message.css");

type Mode = "dark" | "light";
const DARK = ':root:not([data-theme="light"])';
const LIGHT = ':root[data-theme="light"]';

function block(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(m, `selector ${selector} not found`);
  return m[1]!;
}
function token(css: string, selector: string, name: string): string {
  const m = block(css, selector).match(new RegExp(`${name}\\s*:\\s*([^;]+);`));
  assert.ok(m, `${name} not declared in ${selector}`);
  return m[1]!.trim();
}
const surfaces: Record<Mode, string[]> = {
  dark: ["--surface", "--surface-2", "--surface-3"].map((n) => token(theme, ":root", n)),
  light: ["--surface", "--surface-2", "--surface-3"].map((n) => token(theme, ':root[data-theme="light"]', n)),
};
const sel: Record<Mode, string> = { dark: DARK, light: LIGHT };

for (const mode of ["dark", "light"] as Mode[]) {
  test(`${mode}: control boundary and focus ring reach 3:1 on every surface`, () => {
    const boundary = token(designTokens, sel[mode], "--a11y-control-boundary");
    const ring = token(designTokens, sel[mode], "--focus-ring");
    for (const surface of surfaces[mode]) {
      assert.ok(contrastRatio(boundary, surface) >= 3, `boundary ${boundary} on ${surface}`);
      assert.ok(contrastRatio(ring, surface) >= 3, `ring ${ring} on ${surface}`);
    }
  });

  test(`${mode}: view text reaches 7:1 and select boundaries reach 3:1`, () => {
    const themeSelector = mode === "dark" ? ":root" : LIGHT;
    const surface = token(theme, themeSelector, "--surface");
    const toolbar = token(theme, themeSelector, "--surface-2");
    const fg = token(theme, themeSelector, "--fg");
    const muted = token(designTokens, sel[mode], "--muted");
    const soft = token(designTokens, sel[mode], "--fg-soft");
    const link = token(designTokens, sel[mode], "--accent-text");
    const boundary = token(designTokens, sel[mode], "--a11y-control-boundary");

    for (const [label, colour, background, minimum] of [
      ["node label", muted, toolbar, 7],
      ["chart and view text", muted, surface, 7],
      ["status text", soft, surface, 7],
      ["disk pressure link", link, surface, 7],
      ["select text", fg, surface, 7],
      ["select border against fill", boundary, surface, 3],
      ["select border against toolbar", boundary, toolbar, 3],
    ] as const) {
      const ratio = contrastRatio(colour, background);
      assert.ok(ratio >= minimum, `${label}: ${ratio.toFixed(2)}:1, required ${minimum}:1`);
    }
  });

  test(`${mode}: warning messages keep the amber border and reach 7:1 text contrast`, () => {
    const rule = block(message, '.app-message[data-kind="warning"]:not(:empty)');
    assert.match(rule, /border-color:\s*var\(--fd-diff\)/);
    const tint = rule.match(/background:\s*color-mix\(in srgb, var\(--fd-diff\) (\d+)%, var\(--surface-2\)\)/);
    assert.ok(tint);
    assert.match(block(message, ".app-message"), /color:\s*var\(--fg\)/);
    const fg = token(theme, mode === "dark" ? ":root" : LIGHT, "--fg");
    const amber = token(designTokens, sel[mode], "--fd-diff");
    const rgb = [1, 3, 5].map((i) => parseInt(amber.slice(i, i + 2), 16));
    const fill = `rgba(${rgb.join(",")},${Number(tint[1]) / 100})`;
    const surface = surfaces[mode][1]!;
    const ratio = contrastBetween(fg, fill, surface);
    assert.ok(ratio >= 7, `warning text: ${ratio.toFixed(2)}:1, required 7:1`);
    assert.ok(contrastBetween(amber, fill, surface) >= 3, "warning border must reach 3:1");
  });

  test(`${mode}: completed job text reaches 7:1 on its tint`, () => {
    const rule = block(styles, ".job-pill.green");
    const tint = rule.match(/background:color-mix\(in srgb,var\((--[^)]+)\) (\d+)%,transparent\)/);
    const ink = rule.match(/;color:var\((--[^,)]+)(?:,var\((--[^)]+)\))?\)/);
    assert.ok(tint);
    assert.ok(ink);
    const tintColour = token(designTokens, sel[mode], tint[1]!);
    const inkToken = mode === "dark" && ink[2] ? ink[2] : ink[1]!;
    const colour = token(designTokens, sel[mode], inkToken);
    const rgb = [1, 3, 5].map((i) => parseInt(tintColour.slice(i, i + 2), 16));
    const fill = `rgba(${rgb.join(",")},${Number(tint[2]) / 100})`;
    const ratio = contrastBetween(colour, fill, surfaces[mode][0]!);
    assert.ok(ratio >= 7, `completed job text: ${ratio.toFixed(2)}:1, required 7:1`);
  });

  test(`${mode}: the selection mark reaches 3:1 against the selection fill on every surface`, () => {
    const mark = token(designTokens, sel[mode], "--sel-mark");
    const fill = token(designTokens, sel[mode], "--sel-bg");
    for (const surface of surfaces[mode]) {
      const filled = `#${composite(fill, surface).map((v: number) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
      assert.ok(contrastRatio(mark, filled) >= 3, `mark ${mark} on ${filled}`);
      assert.ok(contrastBetween(fill, surface, surface) < 3, "the fill alone stays subtle; the mark carries the state");
    }
  });

  test(`${mode}: compare status colours reach 4.5:1 on their own tints`, () => {
    for (const name of ["--fd-diff", "--fd-left", "--fd-right", "--fd-bad"]) {
      const colour = token(designTokens, sel[mode], name);
      for (const surface of surfaces[mode].slice(0, 2)) {
        for (const alpha of [0.1, 0.12, 0.14]) {
          const [r, g, b] = [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16));
          const tinted = `#${composite(`rgba(${r},${g},${b},${alpha})`, surface).map((v: number) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
          assert.ok(contrastRatio(colour, tinted) >= 4.5, `${name} ${colour} on ${tinted}`);
        }
      }
    }
  });
}

test("view links, select borders and chart text use the app styles", () => {
  assert.match(block(viewPanel, ".view-panel a[data-nav]"), /text-decoration-line:\s*underline/);
  for (const rule of [block(viewPanel, ".view-node select"), block(status, ".status-page select")]) {
    assert.match(rule, /border:\s*1px solid var\(--a11y-control-boundary\)/);
  }
  assert.match(block(sunburst, ".storage-centre-label, .storage-centre-sub"), /fill:\s*var\(--muted\)/);
  assert.match(block(sunburst, ".storage-key-value, .storage-key-share"), /color:\s*var\(--muted\)/);
  assert.doesNotMatch(viewPanel + sunburst, /--hl-/);
  assert.doesNotMatch(read("../src/storagePalette.ts"), /textSecondary|textDisabled/);
});

test("the light usage bar fill is drawn with the text accent, not the 2.6:1 brand blue", () => {
  assert.match(accessibility, /:root\[data-theme="light"\] \.side \.bar i\s*\{\s*background:\s*var\(--accent-text\)/);
  const fill = token(designTokens, LIGHT, "--sel-mark");
  assert.ok(contrastRatio(fill, surfaces.light[2]!) >= 3);
});

test("state is not carried by opacity or an undefined token", () => {
  assert.doesNotMatch(styles, /\.fd-tog\[aria-pressed=false\]\{[^}]*opacity/);
  assert.match(styles, /\.fd-tog\[aria-pressed=false\]\{[^}]*line-through/);
  assert.doesNotMatch(styles, /var\(--(?:ok|danger),#/);
  assert.match(styles, /\.pv-md a\{[^}]*text-decoration:underline/);
});

test("Breadcrumbs, grips and splitters have 44 px resize or click targets", () => {
  assert.match(styles, /\.crumbs button\{min-height:44px!important;height:44px!important;min-width:44px/);
  assert.match(styles, /\.fp-grip\{[^}]*width:44px/);
  assert.match(columns, /\.colh-handle\{[^}]*width:44px/);
  // a 10px visible gap, with an invisible 44px hit area centred on it
  assert.match(styles, /--panel-gap:10px;--sep-hit:44px/);
  assert.match(styles, /\.sep::before\{content:"";position:absolute;inset:0;inset-inline-end:var\(--sep-reach\)\}/);
  assert.match(styles, /\.sep\.vertical::before,[^{]*\{inset:0;inset-block-end:var\(--sep-reach\)\}/);
  assert.match(styles, /\.fp \.sep\.horizontal\{width:var\(--panel-gap\)/);
  assert.match(styles, /\.fp \.sep\.vertical\{height:var\(--panel-gap\)/);
});

test("The sidebar disclosure target is 24 px square", () => {
  assert.match(sidebar, /\.st-chev\{[^}]*width:24px;height:24px/);
});

test("focus rings use the ring token, and forced colours get real outlines", () => {
  assert.match(theme, /:focus-visible \{ outline: 2px solid var\(--focus-ring, var\(--accent\)\)/);
  assert.match(styles, /outline: 2px solid var\(--focus-ring,var\(--accent\)\) !important/);
  assert.match(accessibility, /@media \(forced-colors: active\)[\s\S]*outline: 2px solid Highlight !important/);
  assert.match(accessibility, /@media \(forced-colors: active\)[\s\S]*\.ft tr\.sel[\s\S]*outline: 3px solid Highlight/);
});

test("text fields in dialogs keep a visible boundary", () => {
  assert.match(accessibility, /\.modal :is\(input, textarea\)[\s\S]*border: 1px solid var\(--a11y-control-boundary\)/);
});

for (const mode of ["dark", "light"] as Mode[]) {
  test(`${mode}: text on the duller header band (--band) keeps AA contrast and the band differs from the toolbar`, () => {
    assert.match(bars, /--band:var\(--bg\)/);
    const band = token(theme, mode === "dark" ? ":root" : ':root[data-theme="light"]', "--bg");
    const muted = token(designTokens, sel[mode], "--muted");
    const fg = token(theme, mode === "dark" ? ":root" : ':root[data-theme="light"]', "--fg");
    assert.ok(contrastRatio(muted, band) >= 4.5, `muted ${muted} on ${band}`);
    assert.ok(contrastRatio(fg, band) >= 4.5, `fg ${fg} on ${band}`);
    const bar = token(theme, mode === "dark" ? ":root" : ':root[data-theme="light"]', "--surface-2");
    assert.notEqual(band.toLowerCase(), bar.toLowerCase());
  });
}

test("bar buttons draw the highlight inset and inset the shared keyboard focus ring", () => {
  assert.match(bars, /--gap-hl:4px/);
  assert.match(bars, /::before\{content:"";position:absolute;inset:var\(--gap-hl\)/);
  assert.match(bars, /--control-focus-offset:calc\(-1 \* var\(--gap-hl\)\)/);
  assert.doesNotMatch(bars, /:focus-visible[^}]*outline:1px/);
  assert.match(bars, /\.fp-tools-side button\.tab-on::before\{inset:var\(--gap-hl\) 0 0 0;border-radius:var\(--radius-small\) var\(--radius-small\) 0 0;background:var\(--band\)/);
});

test("buttons in the band bars draw the same inset highlight", () => {
  assert.match(bars, /:is\(\.pv-head,\.ed-head,\.cmp-head,\.jobs-title\) :is\(button,a\.btn-a\)::before\{content:"";position:absolute;inset:var\(--gap-hl\)/);
});
