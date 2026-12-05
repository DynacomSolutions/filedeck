import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DiskAlert, DiskHistoryTable } from "../src/DiskHistory";

test("drives render the high usage marker and the last day's usage and change", () => {
  const marker = renderToStaticMarkup(createElement(DiskAlert));
  assert.match(marker, /aria-label="High disk usage"/);
  const history = { points: [{ time: Date.UTC(2026, 11, 5, 22, 15), total: 100, used: 80, free: 20 }], delta: 12 * 1024 ** 3 };
  const table = renderToStaticMarkup(createElement(DiskHistoryTable, { history }));
  for (const text of ["Used over time", "+12 GiB in 24 hours", "Time (UTC)", "22:15", "80 B"]) assert.ok(table.includes(text));
  const empty = renderToStaticMarkup(createElement(DiskHistoryTable, { history: { points: [], delta: null } }));
  assert.match(empty, /No samples in the last 24 hours/);
  assert.doesNotMatch(empty, /in 24 hours/);
});
