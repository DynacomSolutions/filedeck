import assert from "node:assert/strict";
import { test } from "node:test";
import { DARK, LIGHT, NEUTRAL, SURFACE, childShade, contrast, labelInk, mix, nodeColour, pressureColour } from "../src/storagePalette";
import { ringMaximums, sliceFill, storageSlices } from "../src/storageSunburst";
import type { StorageNode } from "../../server/src/group-types";

const modes = ["light", "dark"] as const;

test("the colours are the ones of the headlamp fullscreen dashboards", () => {
  assert.deepEqual([...LIGHT], ["#0072B2", "#E69F00", "#009E73", "#CC79A7", "#56B4E9", "#D55E00", "#6A51A3", "#8A6D3B"]);
  assert.deepEqual([...DARK], ["#56B4E9", "#F5B841", "#2FBF9B", "#E59BC4", "#8FD0F5", "#F07F3C", "#B39DDB", "#C9A66B"]);
  // childShade: the same hue, 0, 14 and 26 percent towards black (light) or white (dark)
  assert.equal(childShade("#0072B2", 0, "light"), "#0072B2");
  assert.equal(childShade("#0072B2", 1, "light"), mix("#0072B2", "#000000", 14));
  assert.equal(childShade("#56B4E9", 2, "dark"), mix("#56B4E9", "#ffffff", 26));
  assert.equal(childShade("#0072B2", 3, "light"), "#0072B2");
  // after the eighth node the hue follows the golden angle
  assert.equal(nodeColour(8, "light"), "#ae5529");
  assert.match(nodeColour(30, "dark"), /^#[0-9a-f]{6}$/);
});

test("the label ink reads on every fill, in both themes, at WCAG AA for small text", () => {
  const fills: string[] = [];
  for (const mode of modes) {
    for (let n = 0; n < 14; n++) {
      const base = nodeColour(n, mode);
      fills.push(base, ...[0, 1, 2].map((i) => childShade(base, i, mode)));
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

test("a node has one hue, its drives and groups have shades of it, and gaps stay hatched or grey", () => {
  const { slices } = storageSlices([
    node("a", [group("Projects"), group("Media"), group("Unattributed", { unattributed: true }), group("Other (no access)", { restricted: true })]),
    node("b", [group("Backups")]),
  ]);
  const maximums = ringMaximums(slices, "size");
  const fill = (label: string, mode: "light" | "dark" = "light") => sliceFill(slices.find((s) => s.label === label)!, "size", maximums, mode);
  assert.equal(fill("a"), LIGHT[0]);
  assert.equal(fill("b"), LIGHT[1]);
  assert.equal(fill("Projects"), childShade(LIGHT[0], 2, "light"));
  assert.equal(fill("d"), childShade(LIGHT[0], 1, "light"));
  assert.equal(fill("Media"), childShade(LIGHT[0], 3, "light"));
  assert.equal(fill("Backups"), childShade(LIGHT[1], 2, "light"));
  assert.equal(fill("a", "dark"), DARK[0]);
  assert.equal(fill("Unattributed"), null);
  assert.equal(fill("Other (no access)"), NEUTRAL.light);
  // pressure views: the hatched pattern for a part with no value (a node with samples is checked in storageSunburst.test.ts)
  assert.equal(sliceFill(slices.find((s) => s.label === "Other (no access)")!, "read", ringMaximums(slices, "read"), "light"), null);
});
