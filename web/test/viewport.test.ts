import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { KEYBOARD_MIN_INSET, PHONE_QUERY, installViewportTracking, isEditableTarget, scrollDeltaToReveal, viewportMetrics } from "../src/viewport.ts";

test("full-height viewport: no keyboard", () => {
  assert.deepEqual(viewportMetrics(667, { height: 667, offsetTop: 0 }), { height: 667, top: 0, keyboard: 0, keyboardOpen: false });
});

test("shrunk visual viewport reports the keyboard height and the usable area", () => {
  const m = viewportMetrics(844, { height: 520, offsetTop: 0 });
  assert.equal(m.height, 520);
  assert.equal(m.keyboard, 324);
  assert.ok(m.keyboardOpen);
});

test("a panned viewport (iOS) counts the offset and never goes negative", () => {
  assert.deepEqual(viewportMetrics(844, { height: 500, offsetTop: 40 }), { height: 500, top: 40, keyboard: 304, keyboardOpen: true });
  assert.equal(viewportMetrics(600, { height: 650, offsetTop: 0 }).keyboard, 0);
});

test("a pinch-zoomed page is not a keyboard", () => {
  // zoomed to 2x and scrolled to the top: the visual viewport is half the layout height
  assert.deepEqual(viewportMetrics(800, { height: 400, offsetTop: 0, scale: 2 }), { height: 800, top: 0, keyboard: 0, keyboardOpen: false });
  assert.ok(viewportMetrics(800, { height: 400, offsetTop: 0, scale: 1 }).keyboardOpen);
});

test("phone layout also applies to a short, landscape-sized window", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.equal(PHONE_QUERY, "(max-width: 700px), (max-height: 500px) and (max-width: 1000px)");
  assert.ok(!/@media ?\(max-width: ?700px\) ?\{/.test(css), "every phone rule uses the shared query");
});

test("a small bar change (browser chrome) is not a keyboard", () => {
  assert.ok(!viewportMetrics(800, { height: 800 - (KEYBOARD_MIN_INSET - 1), offsetTop: 0 }).keyboardOpen);
});

test("scrollDeltaToReveal moves a hidden control above the keyboard into view", () => {
  assert.equal(scrollDeltaToReveal({ top: 100, bottom: 140 }, 400), 0);
  assert.equal(scrollDeltaToReveal({ top: 380, bottom: 420 }, 350), 78);
  assert.equal(scrollDeltaToReveal({ top: -30, bottom: 10 }, 350), -38);
  // taller than the area: show its top edge instead of scrolling past it
  assert.equal(scrollDeltaToReveal({ top: 20, bottom: 900 }, 300), 12);
});

test("editable targets are recognised, buttons and checkboxes are not", () => {
  const el = (sel: string[]) => ({ matches: (q: string) => sel.some((s) => q.includes(s)) }) as unknown as Element;
  assert.ok(isEditableTarget(el(["textarea"])));
  assert.ok(!isEditableTarget(el(["div"])));
  assert.ok(!isEditableTarget(null));
});

function fakeWindow(layout: number, vv: { height: number; offsetTop: number }) {
  const handlers = new Map<string, () => void>();
  const style = new Map<string, string>();
  const classes = new Set<string>();
  const root = {
    style: { setProperty: (k: string, v: string) => style.set(k, v), removeProperty: (k: string) => style.delete(k) },
    classList: { toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)), remove: (c: string) => classes.delete(c) },
  };
  const visualViewport = { ...vv, addEventListener: (n: string, f: () => void) => handlers.set(n, f), removeEventListener: (n: string) => handlers.delete(n) };
  const win = {
    innerHeight: layout,
    visualViewport,
    document: { documentElement: root, activeElement: null, addEventListener: () => {}, removeEventListener: () => {} },
    requestAnimationFrame: (cb: () => void) => (cb(), 0),
  };
  return { win, visualViewport, handlers, style, classes };
}

test("installViewportTracking publishes --vvh and kb-open as the visual viewport shrinks and recovers", () => {
  const f = fakeWindow(667, { height: 667, offsetTop: 0 });
  const stop = installViewportTracking(f.win as never);
  assert.equal(f.style.get("--vvh"), "667px");
  assert.ok(!f.classes.has("kb-open"));
  f.visualViewport.height = 350;
  f.handlers.get("resize")!();
  assert.equal(f.style.get("--vvh"), "350px");
  assert.ok(f.classes.has("kb-open"));
  f.visualViewport.height = 667;
  f.handlers.get("resize")!();
  assert.ok(!f.classes.has("kb-open"));
  stop();
  assert.equal(f.style.get("--vvh"), undefined);
  assert.equal(f.handlers.size, 0);
});

test("without a visual viewport the tracker is a no-op", () => {
  assert.doesNotThrow(() => installViewportTracking({ innerHeight: 600, document: {} } as never)());
});

test("the viewport meta asks browsers to resize content for the keyboard", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /name="viewport" content="[^"]*interactive-widget=resizes-content/);
});

test("phone layout shows one panel at a time with a switcher", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /phone && tree\.kind === "split"[\s\S]*?className="phone-tabs"/);
  const fp = readFileSync(new URL("../src/FilePanel.tsx", import.meta.url), "utf8");
  assert.match(fp, /pane && phone \? \([\s\S]*?className="fp-phonepane"/);
});

import { enGB } from "../src/i18n/en-GB.ts";

test("phone drawers sit under the header, close on Escape or a tap outside, and one opens at a time", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.equal(enGB["app.closeNavigation"], "Close navigation");
  assert.equal(enGB["app.openNavigation"], "Open navigation");
  assert.match(app, /function DrawerGuard[\s\S]*?e\.key === "Escape"[\s\S]*?pointerdown/);
  assert.match(app, /useState<"nav" \| "jobs" \| null>/);
  assert.match(app, /aria-label=\{navOpen \? t\("app\.closeNavigation"\) : t\("app\.openNavigation"\)\}/);
  assert.match(app, /onOpen=\{\(n, p, h\) => \{ closeDrawer\(\); openFromSide/);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /@media\(max-width:700px\),\(max-height:500px\) and \(max-width:1000px\)\{\s*\.phone-only\{display:inline-flex\}[\s\S]*?\.side,\.jobs-panel\{position:fixed;top:calc\(var\(--vv-top,0px\) \+ var\(--hdr-h,44px\)\)[\s\S]*?\.side\{left:0;transform:translateX\(-100%\)\}[\s\S]*?\.jobs-panel\{[^}]*translateX\(100%\)/);
});

test("Settings, Trash, Accounts and diff overlays cover the active panel outline", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const z = (re: RegExp) => Number(re.exec(css)?.[1]);
  assert.ok(z(/\.ed\.over\{[^}]*z-index:(\d+)/) > z(/\.fp::after\{[^}]*z-index:(\d+)/));
});

test("the editor pane has no second close button that would drop unsaved edits", () => {
  const fp = readFileSync(new URL("../src/FilePanel.tsx", import.meta.url), "utf8");
  assert.match(fp, /\{!gitDiff && !editing && \(\s*<Tip label=\{propsOpen && !editing/);
});

test("phone selection bar clips nothing: it measures what fits and puts the rest in More", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.selbar\{overflow:hidden;gap:0 \.3rem\}/);
  assert.match(css, /\.selbar-actions button,\.selbar-actions button\.selbar-clear\{padding:0;width:44px;min-width:44px/);
  const bar = readFileSync(new URL("../src/Selection.tsx", import.meta.url), "utf8");
  assert.match(bar, /selectionBarLayout\(/);
  assert.match(bar, /\.\.\.hidden\.map\(/);
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const header = app.slice(app.indexOf('<header className="site-header"'), app.indexOf("</header>"));
  assert.equal(enGB["app.keyboardShortcuts"], "Keyboard shortcuts");
  assert.equal(enGB["settings.title"], "Settings");
  assert.match(header, /aria-label=\{t\("app\.keyboardShortcuts"\)\}/);
  assert.match(header, /aria-label=\{t\("settings\.title"\)\}/);
});
