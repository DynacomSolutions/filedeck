import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DARK, LIGHT, NEUTRAL, SURFACE, childShade, contrast, labelInk, mix, nodeColour, nodeTone, pressureColour } from "../src/storagePalette";
import { nearestRemaining, ringMaximums, slicePaint, storageSlices } from "../src/storageSunburst";
import type { StorageNode } from "../../server/src/group-types";

const modes = ["light", "dark"] as const;
const paletteLength = 3 * 360 + LIGHT.length;

test("the storage series and node tones reach 3:1 against the chart surface", () => {
  const theme = readFileSync(new URL("../public/assets/theme.css", import.meta.url), "utf8");
  for (const mode of modes) {
    const selector = mode === "light" ? /^:root\[data-theme="light"\]\s*\{([^}]+)\}/gm : /^:root\s*\{([^}]+)\}/gm;
    const block = [...theme.matchAll(selector)].map(([, declarations]) => declarations).find((declarations) => declarations?.includes("--surface:"));
    assert.ok(block, `missing ${mode} theme`);
    const surface = block.match(/--surface:\s*(#[0-9a-f]{6});/i)?.[1];
    const ink = block.match(/--fg:\s*(#[0-9a-f]{6});/i)?.[1];
    assert.ok(surface && ink, `missing ${mode} surface or foreground`);
    assert.equal(SURFACE[mode], surface);
    const check = (fill: string, context: string) => {
      const ratio = contrast(fill, surface);
      assert.ok(ratio >= 3, `${mode} ${context}: ${fill} on ${surface} is ${ratio.toFixed(2)}:1`);
    };
    check(NEUTRAL[mode], "neutral");
    for (let i = 0; i < 2; i++) check(mix(surface, ink, 100 * nodeTone(i, mode)), `node tone ${i}`);
    // Sample the generated hues at each lightness after the fixed series.
    for (let index = 0; index < paletteLength; index++) {
      const hue = nodeColour(index, mode);
      check(hue, `series ${index}`);
      for (let shade = 1; shade < 3; shade++) check(nodeColour(index, mode, shade), `series ${index}, shade ${shade}`);
      for (let band = 0; band < 4; band++) check(pressureColour(hue, band, mode), `series ${index}, band ${band}`);
    }
  }
});

for (const kind of ["pressure bands", "sibling shades"] as const) {
  test(`each step in the storage ${kind} increases contrast by at least 1.15:1`, () => {
    for (const mode of modes) {
      for (let index = 0; index < paletteLength; index++) {
        const base = nodeColour(index, mode);
        const colours = kind === "pressure bands"
          ? [0, 1, 2, 3].map((band) => pressureColour(base, band, mode))
          : [0, 1, 2].map((sibling) => nodeColour(index, mode, sibling));
        const steps = colours.map((colour) => contrast(colour, SURFACE[mode]));
        for (let step = 1; step < steps.length; step++) {
          const ratio = steps[step]! / steps[step - 1]!;
          assert.ok(ratio >= 1.15, `${mode} hue ${index}, step ${step}: ${ratio.toFixed(3)}:1`);
        }
      }
    }
  });
}

test("the colours retain the headlamp dashboard hues", () => {
  assert.deepEqual([...LIGHT], ["#0072B2", "#BF8400", "#009E73", "#CC79A7", "#4999C6", "#D55E00", "#6A51A3", "#8A6D3B"]);
  assert.deepEqual([...DARK], ["#56B4E9", "#F5B841", "#2FBF9B", "#E59BC4", "#8FD0F5", "#F07F3C", "#B39DDB", "#C9A66B"]);
  // Keep the original shade steps when they meet the contrast targets.
  assert.equal(childShade("#0072B2", 0, "light"), "#0072B2");
  assert.equal(childShade("#0072B2", 1, "light"), mix("#0072B2", "#000000", 14));
  assert.equal(childShade("#0072B2", 2, "light"), mix("#0072B2", "#000000", 26));
  assert.equal(childShade("#0072B2", 3, "light"), "#0072B2");
  for (const index of [1, 4]) {
    for (const sibling of [1, 2]) {
      assert.equal(nodeColour(index, "light", sibling), childShade(LIGHT[index]!, sibling, "light"));
    }
  }
  // after the eighth node the hue follows the golden angle
  assert.equal(nodeColour(8, "light"), "#ae5529");
  assert.match(nodeColour(30, "dark"), /^#[0-9a-f]{6}$/);
});

test("the label ink reads on every fill, in both themes, at WCAG AA for small text", () => {
  const fills: string[] = [];
  for (const mode of modes) {
    for (let n = 0; n < 14; n++) {
      const base = nodeColour(n, mode);
      fills.push(base, ...[1, 2].map((i) => nodeColour(n, mode, i)));
    }
    for (let n = 0; n < 14; n++) for (let band = 0; band < 4; band++) fills.push(pressureColour(nodeColour(n, mode), band, mode));
    fills.push(NEUTRAL[mode]);
  }
  const worst = fills.map((fill) => ({ fill, ratio: labelInk(fill).ratio })).sort((a, b) => a.ratio - b.ratio)[0]!;
  assert.ok(worst.ratio >= 4.5, `${worst.fill} has only ${worst.ratio.toFixed(2)}:1`);
  // the halo is the other ink, so a label never sits on its own colour
  assert.notEqual(labelInk("#0072B2").ink, labelInk("#0072B2").halo);
});

test("pressure bands retain the drive hue at full strength when it meets the contrast targets", () => {
  for (const mode of modes) {
    const base = nodeColour(0, mode);
    assert.equal(pressureColour(base, 3, mode).toLowerCase(), base.toLowerCase());
    assert.notEqual(pressureColour(base, 3, mode), pressureColour(nodeColour(1, mode), 3, mode));
  }
});

const node = (name: string, groups: StorageNode["drives"][number]["groups"]): StorageNode => ({
  node: name, drives: [{ id: "d", devices: [{ name: "d", model: null }], mounts: ["/"], usedBytes: 10, capacityBytes: 20, overageBytes: 0, groups }],
});
const group = (name: string, extra = {}) => ({ name, bytes: 10, scannedAt: 1, stale: false, notStored: false, errors: 0, hardLinks: "normal" as const, ...extra });

test("the paint follows the dashboard's node-first sunburst: node tones, hues by sorted drive key, shades for groups, hatch and stripes", () => {
  const drive = (id: string, groups: StorageNode["drives"][number]["groups"]) => ({ id, devices: [{ name: id, model: null }], mounts: ["/"], usedBytes: 10, capacityBytes: 20, overageBytes: 0, groups });
  const { slices } = storageSlices([
    { node: "a", drives: [drive("nvme1", [group("Projects"), group("Media"), group("Unattributed", { unattributed: true }), group("No access", { restricted: true })]), drive("nvme0", [group("Backups")])] },
    { node: "b", drives: [drive("nvme1", [group("Other")])] },
  ]);
  const maximums = ringMaximums(slices, "size");
  const paint = (label: string, theme: "light" | "dark" = "light", node = "a") => slicePaint(slices.find((s) => s.label === label && s.node === node)!, "size", maximums, theme);
  // nodes: the text colour at two tones in turn
  assert.deepEqual(paint("a"), { kind: "tone", opacity: nodeTone(0, "light") });
  assert.deepEqual(paint("b", "light", "b"), { kind: "tone", opacity: nodeTone(1, "light") });
  // drives: the hue of the sorted key, the same on every node (nvme0 is the first key, nvme1 the second)
  assert.deepEqual(paint("nvme0"), { kind: "fill", fill: LIGHT[0] });
  assert.deepEqual(paint("nvme1"), { kind: "fill", fill: LIGHT[1] });
  assert.deepEqual(paint("nvme1", "light", "b"), { kind: "fill", fill: LIGHT[1] });
  assert.deepEqual(paint("nvme1", "dark"), { kind: "fill", fill: DARK[1] });
  // groups: shades of their drive's hue by place
  assert.deepEqual(paint("Projects"), { kind: "fill", fill: childShade(LIGHT[1], 0, "light") });
  assert.deepEqual(paint("Media"), { kind: "fill", fill: childShade(LIGHT[1]!, 1, "light") });
  assert.deepEqual(paint("Backups"), { kind: "fill", fill: childShade(LIGHT[0], 0, "light") });
  assert.deepEqual(paint("Projects", "dark"), { kind: "fill", fill: childShade(DARK[1], 0, "dark") });
  // what is not attributed is a crosshatch, and what the account has no access to is stripes
  assert.deepEqual(paint("Unattributed"), { kind: "hatch" });
  assert.deepEqual(paint("No access"), { kind: "stripes" });
  // pressure views: the same hue in bands; no sample is the crosshatch; no access stays stripes
  assert.deepEqual(slicePaint(slices.find((s) => s.label === "No access")!, "read", ringMaximums(slices, "read"), "light"), { kind: "stripes" });
  assert.deepEqual(slicePaint(slices.find((s) => s.label === "Projects")!, "read", ringMaximums(slices, "read"), "light"), { kind: "hatch" });
});

test("focus moves to the nearest slice that remains after a refresh drops the focused one", () => {
  const before = ["a", "b", "c", "d"];
  assert.equal(nearestRemaining(before, "b", ["a", "c", "d"]), "c");
  assert.equal(nearestRemaining(before, "d", ["a", "b", "c"]), "c");
  assert.equal(nearestRemaining(before, "b", ["a", "d"]), "a");
  assert.equal(nearestRemaining(before, "b", []), null);
  assert.equal(nearestRemaining(before, "z", ["c"]), "c");
});

test("the selected or hovered outline differs from the keyboard focus ring and both reach 3:1 on the chart surface", () => {
  const css = readFileSync(new URL("../src/storageSunburst.css", import.meta.url), "utf8");
  const rule = (selector: string) => css.split("\n").find((line) => line.startsWith(selector)) ?? "";
  const highlight = rule(".storage-mark[data-highlighted] {");
  const focus = rule(".storage-mark:focus-visible");
  assert.ok(highlight && focus, "both rules exist");
  assert.match(highlight, /stroke: var\(--fg\)/);
  assert.match(focus, /stroke: var\(--focus-ring\)/);
  assert.notEqual(highlight.match(/stroke-width: ([\d.]+)px/)?.[1], focus.match(/stroke-width: ([\d.]+)px/)?.[1], "the widths differ");
  assert.match(highlight, /stroke-dasharray: \d/);
  const tokens = readFileSync(new URL("../src/designTokens.css", import.meta.url), "utf8");
  for (const mode of modes) {
    const ring = tokens.match(mode === "light" ? /data-theme="light"\]\s*\{[^}]*--focus-ring:\s*(#[0-9a-f]{6})/i : /:not\(\[data-theme="light"\]\)\s*\{[^}]*--focus-ring:\s*(#[0-9a-f]{6})/i)?.[1];
    assert.ok(ring, `${mode} focus ring`);
    assert.ok(contrast(ring, SURFACE[mode]) >= 3, `${mode} focus ring`);
    assert.ok(contrast(mode === "light" ? "#000000" : "#ffffff", SURFACE[mode]) >= 3, `${mode} text-colour outline`);
  }
});
