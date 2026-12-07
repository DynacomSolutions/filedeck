import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { minWorkspaceWidth } from "../src/dock";
import type { Leaf, Tree } from "../src/urlState";

const css = readFileSync(new URL("../src/phone.css", import.meta.url), "utf8");
const panel = readFileSync(new URL("../src/FilePanel.tsx", import.meta.url), "utf8");
const workspace = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const status = readFileSync(new URL("../src/status.css", import.meta.url), "utf8");

test("narrow split layouts reserve room for the configured gutters", () => {
  const leaf = (id: string): Leaf => ({ kind: "leaf", id, node: "test", path: "/" });
  const pair: Tree = { kind: "split", id: "pair", dir: "horizontal", children: [leaf("one"), leaf("two")] };
  const stack: Tree = { kind: "split", id: "stack", dir: "vertical", children: [pair, leaf("three")] };
  const split: Tree = { kind: "split", id: "split", dir: "horizontal", children: [stack, leaf("four")] };
  const gutter = Number(workspace.match(/--panel-gap:\s*(\d+)px/)?.[1]);
  assert.equal(gutter, 10);
  assert.equal(minWorkspaceWidth(leaf("one"), gutter), 288);
  assert.equal(minWorkspaceWidth(split, 10), 884);
  assert.equal(minWorkspaceWidth(stack, gutter), 586);
  assert.equal(minWorkspaceWidth(split, gutter), 884);
  assert.match(workspace, /--sep-hit:44px/);
  assert.match(workspace, /\.sep::before\{content:"";position:absolute;inset:0;inset-inline-end:var\(--sep-reach\)\}/);
  assert.match(workspace, /\.sep\.vertical::before,[^{]*\{inset:0;inset-block-end:var\(--sep-reach\)\}/);
  assert.match(workspace, /\.workspace:has\(>\[data-group\]\)\{overflow-x:auto\}/);
});

test("narrow job rows stack and short workspaces release sticky chrome", () => {
  assert.match(status, /@container job-rows \(max-width: 360px\)\s*\{\s*\.status-job-summary\s*\{\s*grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(css, /@media\(max-height:400px\)\s*\{\s*\.app-col\{overflow-y:auto\}[^]*?\.fp-scroll \.ft th\{position:static\}/);
});

test("the top bar and page padding are tighter in a short window", () => {
  assert.match(css, /\.site-header__inner\{height:36px\}/);
  assert.match(css, /\.main\{padding:\.15rem\}/);
});

test("the panel header keeps the .fp > .fp-bar structure the short-window rules select, and the list stays directly under the group", () => {
  assert.match(panel, /<header\s+ref=\{barRef\}\s+className="fp-bar"/);
  assert.match(panel, /<div className="fp-row">/);
  // windowing must not add rendered chrome around the list: only spacers inside it
  assert.doesNotMatch(panel, /className="fp-window"/);
});
