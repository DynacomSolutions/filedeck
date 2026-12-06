import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DARK, LIGHT, NEUTRAL, SURFACE, childShade, contrast, labelInk, mix, nodeColour, nodeTone, pressureColour } from "../src/storagePalette";
import { ringMaximums, slicePaint, storageSlices } from "../src/storageSunburst";
import type { StorageNode } from "../../server/src/group-types";

const modes = ["light", "dark"] as const;

test("the storage series and node tones reach 3:1 against the chart surface", () => {
  const theme = readFileSync(new URL("../public/assets/theme.css", import.meta.url), "utf8");
  const surfaces = [...theme.matchAll(/--surface:\s*(#[0-9a-f]{6});/gi)].map((match) => match[1]!);
  const foregrounds = [...theme.matchAll(/--fg:\s*(#[0-9a-f]{6});/gi)].map((match) => match[1]!);
  assert.equal(surfaces.length, 2);
  assert.equal(foregrounds.length, 2);
  for (const mode of modes) {
    const themeIndex = mode === "dark" ? 0 : 1;
    const surface = surfaces[themeIndex]!;
    const ink = foregrounds[themeIndex]!;
    const check = (fill: string, context: string) => {
      const ratio = contrast(fill, surface);
      assert.ok(ratio >= 3, `${mode} ${context}: ${fill} on ${surface} is ${ratio.toFixed(2)}:1`);
    };
    check(NEUTRAL[mode], "neutral");
    for (let i = 0; i < 2; i++) check(mix(surface, ink, 100 * nodeTone(i, mode)), `node tone ${i}`);
    // Sample the generated hues at each lightness after the fixed series.
    for (let index = 0; index < 3 * 360 + LIGHT.length; index++) {
      const hue = nodeColour(index, mode);
      check(hue, `series ${index}`);
      for (let shade = 1; shade < 3; shade++) check(nodeColour(index, mode, shade), `series ${index}, shade ${shade}`);
      for (let band = 0; band < 4; band++) check(pressureColour(hue, band, mode), `series ${index}, band ${band}`);
    }
  }
});

test("the colours retain the headlamp dashboard hues", () => {
  assert.deepEqual([...LIGHT], ["#0072B2", "#BF8400", "#009E73", "#CC79A7", "#4999C6", "#D55E00", "#6A51A3", "#8A6D3B"]);
  assert.deepEqual([...DARK], ["#56B4E9", "#F5B841", "#2FBF9B", "#E59BC4", "#8FD0F5", "#F07F3C", "#B39DDB", "#C9A66B"]);
  // childShade: the same hue, 0, 14 and 26 percent towards black (light) or white (dark)
  assert.equal(childShade("#0072B2", 0, "light"), "#0072B2");
  assert.equal(childShade("#0072B2", 1, "light"), mix("#0072B2", "#000000", 14));
  assert.equal(childShade("#56B4E9", 2, "dark"), mix("#56B4E9", "#ffffff", 26));
  assert.equal(childShade("#0072B2", 3, "light"), "#0072B2");
  assert.equal(nodeColour(1, "light", 1), "#c68900");
  assert.equal(nodeColour(1, "light", 2), "#aa7600");
  assert.equal(nodeColour(4, "light", 1), "#4a9bc8");
  assert.equal(nodeColour(4, "light", 2), "#4085ac");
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

test("the pressure bands step away from the surface, and the neutral grey stays visible against it", () => {
  for (const mode of modes) {
    const steps = [0, 1, 2, 3].map((band) => contrast(pressureColour(nodeColour(0, mode), band, mode), SURFACE[mode]));
    assert.deepEqual([...steps].sort((a, b) => a - b), steps);
    assert.ok(contrast(NEUTRAL[mode], SURFACE[mode]) >= 3, `neutral grey in ${mode}`);
    // a node keeps its own hue in the pressure views: two nodes never share a band colour
    assert.notEqual(pressureColour(nodeColour(0, mode), 3, mode), pressureColour(nodeColour(1, mode), 3, mode));
    assert.equal(pressureColour(nodeColour(2, mode), 3, mode).toLowerCase(), nodeColour(2, mode).toLowerCase());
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
  assert.deepEqual(paint("Media"), { kind: "fill", fill: "#c68900" });
  assert.deepEqual(paint("Backups"), { kind: "fill", fill: childShade(LIGHT[0], 0, "light") });
  assert.deepEqual(paint("Projects", "dark"), { kind: "fill", fill: childShade(DARK[1], 0, "dark") });
  // what is not attributed is a crosshatch, and what the account has no access to is stripes
  assert.deepEqual(paint("Unattributed"), { kind: "hatch" });
  assert.deepEqual(paint("No access"), { kind: "stripes" });
  // pressure views: the same hue in bands; no sample is the crosshatch; no access stays stripes
  assert.deepEqual(slicePaint(slices.find((s) => s.label === "No access")!, "read", ringMaximums(slices, "read"), "light"), { kind: "stripes" });
  assert.deepEqual(slicePaint(slices.find((s) => s.label === "Projects")!, "read", ringMaximums(slices, "read"), "light"), { kind: "hatch" });
});
