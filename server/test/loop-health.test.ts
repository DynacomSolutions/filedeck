import { test } from "node:test";
import assert from "node:assert/strict";
import { LoopHealth } from "../src/loop-health.ts";
import { trackTimers } from "./timer-probe.ts";

const metric = (lines: string[], name: string) => lines.filter((l) => l.startsWith(name + " ") || l.startsWith(name + "{"));

test("a scrape reports loop lag, heap and CPU", async () => {
  const h = new LoopHealth({ dir: "" });
  try {
    const lines = await h.lines();
    assert.equal(metric(lines, "filedeck_event_loop_lag_seconds").length, 3);
    for (const n of ["filedeck_process_heap_used_bytes", "filedeck_process_heap_total_bytes", "filedeck_process_rss_bytes", "filedeck_process_cpu_seconds_total"]) {
      const [l] = metric(lines, n);
      assert.ok(l && Number(l.split(" ")[1]) > 0, n);
    }
  } finally {
    h.close();
  }
});

test("a scrape reports the heap against its limit as a percentage, ready for an alert", async () => {
  const h = new LoopHealth({ dir: "" });
  try {
    const lines = await h.lines();
    const limit = Number(metric(lines, "filedeck_process_heap_limit_bytes")[0]!.split(" ")[1]);
    const pct = Number(metric(lines, "filedeck_process_heap_used_percent")[0]!.split(" ")[1]);
    const used = Number(metric(lines, "filedeck_process_heap_used_bytes")[0]!.split(" ")[1]);
    assert.ok(limit > 64 * 1024 * 1024);
    assert.ok(pct > 0 && pct < 100, `percent ${pct}`);
    assert.ok(Math.abs(pct - (used / limit) * 100) < 5, "the percentage is the used heap over the limit");
  } finally {
    h.close();
  }
});

test("the lag of a blocked main thread is seen by the next scrape", async () => {
  const h = new LoopHealth({ dir: "", resolutionMs: 5 });
  try {
    await h.lines();
    await new Promise((r) => setTimeout(r, 30));
    for (const t0 = Date.now(); Date.now() - t0 < 150; ); // the main thread is busy for 150 ms
    await new Promise((r) => setTimeout(r, 30));
    const max = Number(metric(await h.lines(), "filedeck_event_loop_lag_seconds").find((l) => l.includes('quantile="1"'))!.split(" ")[1]);
    assert.ok(max >= 0.1, `max lag ${max}`);
    // the period was reset: the next one is quiet
    await new Promise((r) => setTimeout(r, 60));
    const again = Number(metric(await h.lines(), "filedeck_event_loop_lag_seconds").find((l) => l.includes('quantile="1"'))!.split(" ")[1]);
    assert.ok(again < 0.1, `after reset ${again}`);
  } finally {
    h.close();
  }
});

test("no timer runs until a scrape asks, and it ends a window after the last scrape", async () => {
  const probe = trackTimers();
  try {
    const h = new LoopHealth({ dir: "", windowMs: 40 });
    assert.equal(probe.active(), 0, "nothing asked: no timer");
    assert.equal(h.on, false);
    await h.lines();
    assert.equal(h.on, true);
    assert.equal(probe.active(), 1, "one one-shot timer for the window");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.on, false, "no scrape for a window: the histogram is off");
    assert.equal(probe.active(), 0);
    h.close();
  } finally {
    probe.restore();
  }
});
