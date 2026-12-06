import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cleanupError, cleanupUnreadable, DiskOverviewSources } from "../src/disk-overview-sources.ts";
import { DAY } from "../src/disk-history-types.ts";

const at = Date.parse("2026-12-06T00:00:00Z");
const base = "http://queries.test:8427";
const cfg = { vmQueryUrl: base, vlogsQueryUrl: base, diskAgentCleanup: true };
const nodes = new Set(["hq0", "macbook-m3-max", 'bad" OR *']);
const fixture = (name: string) => readFileSync(new URL(`./fixtures/disks-overview/${name}`, import.meta.url), "utf8");
const signal = new AbortController().signal;
const failFetch: typeof fetch = async () => assert.fail("unexpected query");

test("Mac reads exactly the fixed metric names and retains both bounded history windows", async () => {
  const seen = new Map<string, URLSearchParams>();
  const source = new DiskOverviewSources(cfg, nodes, async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    assert.equal(init?.redirect, "error");
    const instant = pathname === "/api/v1/query";
    assert.ok(instant || pathname === "/api/v1/query_range");
    seen.set(instant ? "instant" : searchParams.get("step")!, searchParams);
    return new Response(fixture(instant ? "mac-vector.json" : "mac-matrix.json"));
  });
  const result = await source.macMetrics(at, signal);
  assert.ok(result && "current" in result);
  assert.deepEqual(result.current.map(({ pod, value }) => [pod, value]), [
    [undefined, 1073741824], ["runner-one", 16777216], ["runner-two", 8388608],
  ]);
  assert.equal(result.day[0]?.points[1]?.time, at);
  assert.equal(result.week[1]?.points[0]?.value, 67108864);
  const names = [
    "mac_node_image_cache_total_bytes", "mac_node_vm_disk_grown_bytes", "mac_node_vm_admission_admitted_total",
    "mac_node_vm_admission_enabled", "mac_node_vm_admission_free_bytes", "mac_node_vm_admission_min_free_bytes",
    "mac_node_vm_admission_refused_total", "mac_node_vm_admission_reserve_per_vm_bytes",
    "mac_node_vm_admission_reserved_bytes", "mac_node_vm_admission_waiting",
  ];
  const instant = seen.get("instant")!;
  const query = /^\{__name__=~"([^"]+)",node="macbook-m3-max"\}$/.exec(instant.get("query")!);
  assert.deepEqual(query?.[1]?.split("|").sort(), names.sort());
  assert.equal(instant.get("time"), String(at / 1000));
  assert.equal(seen.size, 3);
  for (const [step, days] of [["300", 1], ["1800", 7]] as const) {
    const params = seen.get(step)!;
    assert.equal(params.get("start"), String((at - days * DAY) / 1000));
    assert.equal(params.get("end"), String(at / 1000));
    assert.equal(params.get("query"), '{__name__=~"mac_node_vm_admission_free_bytes|mac_node_image_cache_total_bytes",node="macbook-m3-max"}');
  }
});

test("cleanup uses fixed query bounds, merges both sources and removes duplicate events", async () => {
  const source = new DiskOverviewSources(cfg, nodes, async (raw) => {
    const url = new URL(String(raw));
    assert.equal(url.pathname, "/select/logsql/query");
    assert.equal(url.searchParams.get("start"), "2026-12-05T00:00:00.000Z");
    assert.equal(url.searchParams.get("end"), "2026-12-06T00:00:00.000Z");
    assert.equal(url.searchParams.get("limit"), "200");
    assert.equal(url.searchParams.get("query"),
      'node:="hq0" ((unit:="systemd-journald" _msg:"Vacuuming done, freed") OR ' +
      '(unit:in("kubelet","k3s","k3s-agent") (_msg:"Disk usage on image filesystem is over the high threshold" OR ' +
      '_msg:"Removing image to free bytes" OR _msg:"Image garbage collection failed multiple times in a row"))) ' +
      '| sort by (_time desc) | limit 200 | fields _time,node,unit,_msg');
    // Ignore a foreign node, an unrelated message and an event outside the time window.
    const logs = fixture("vlogs.jsonl");
    const foreign = logs.replaceAll("hq0", "other");
    const unrelated = logs.replaceAll("Removing image to free bytes", "Started a container").split("\n")[0];
    const old = logs.replaceAll("2026-12-05", "2026-12-04");
    return new Response(logs + foreign + unrelated + "\n" + old);
  });
  const { events, error } = await source.cleanupEvents("hq0", at, signal, async (node, rest) => {
    assert.equal(node, "hq0");
    assert.equal(rest, `/api/cleanup/recent?sinceMs=${at - DAY}&limit=200`);
    return new Response(fixture("agent-cleanup.json"));
  });
  assert.equal(error, undefined);
  assert.deepEqual(events.map(({ ts, source, bytesFreed }) => [ts, source, bytesFreed]), [
    ["2026-12-05T23:55:01.085Z", "image-gc", null],
    ["2026-12-05T23:50:00.000Z", "sweep", 4096],
    ["2026-12-05T23:30:00.000Z", "journal", 17301504],
  ]);
});

test("sources are off by default and LogsQL accepts only safe configured names", async () => {
  const off = new DiskOverviewSources({}, nodes, failFetch);
  assert.equal(await off.macMetrics(at, signal), null);
  assert.deepEqual(await off.cleanupEvents("hq0", at, signal, assert.fail), { events: [] });
  const enabled = new DiskOverviewSources(cfg, nodes, failFetch);
  assert.deepEqual(await enabled.cleanupEvents("unlisted", at, signal, assert.fail), { events: [] });
  let queries = 0;
  const logs = new DiskOverviewSources({ vlogsQueryUrl: base }, nodes, async () => {
    queries++;
    return new Response("");
  });
  assert.deepEqual(await logs.cleanupEvents('bad" OR *', at, signal), { events: [] });
  assert.equal(queries, 0);
});

test("invalid JSON, unexpected metrics and responses over 1 MiB fail closed", async () => {
  const start = fixture("mac-vector.json");
  for (const [response, error] of [
    ["{bad", "invalid response"],
    ["{}", "invalid response"],
    [start.replace("mac_node_vm_admission_free_bytes", "unrelated_metric"), "invalid response"],
    [start.replaceAll("macbook-m3-max", "other-node"), "invalid response"],
    [" ".repeat(1024 * 1024 + 1), "response too large"],
  ]) {
    const source = new DiskOverviewSources(cfg, nodes, async (url) =>
      new Response(new URL(String(url)).pathname.endsWith("_range") ? fixture("mac-matrix.json") : response));
    assert.deepEqual(await source.macMetrics(at, signal), { error });
  }
  for (const response of ["{bad", "{}", " ".repeat(1024 * 1024 + 1)]) {
    const source = new DiskOverviewSources(cfg, nodes, async () => new Response(response));
    // A body with no readable line gives the unreadable text. An oversize body is a failed source.
    const failed = { error: response.length > 100 ? cleanupError : cleanupUnreadable };
    assert.deepEqual(await source.cleanupEvents("hq0", at, signal), { events: [], ...failed });
    const merged = await source.cleanupEvents("hq0", at, signal, async () => new Response(fixture("agent-cleanup.json")));
    assert.equal(merged.events.length, 2);
    assert.equal(merged.error, failed.error);
  }
});

test("the five-second deadline covers the response body of both sources", async (t) => {
  const keepAlive = setTimeout(() => {}, 10_000);
  t.after(() => clearTimeout(keepAlive));
  const mock: typeof fetch = async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      const abort = init?.signal;
      assert.ok(abort);
      abort.addEventListener("abort", () => controller.error(abort.reason), { once: true });
    },
  }));
  const sources = new DiskOverviewSources(cfg, nodes, mock);
  const [mac, logs] = await Promise.all([sources.macMetrics(at, signal), sources.cleanupEvents("hq0", at, signal)]);
  assert.deepEqual(mac, { error: "metrics query timed out" });
  assert.deepEqual(logs, { events: [], error: cleanupError });
});

test("one malformed log line is skipped and a failed source is reported with fixed text", async () => {
  const logs = fixture("vlogs.jsonl");
  const source = new DiskOverviewSources({ vlogsQueryUrl: base }, nodes, async () => new Response("{not json /secret/path\n" + logs));
  const good = await new DiskOverviewSources({ vlogsQueryUrl: base }, nodes, async () => new Response(logs)).cleanupEvents("hq0", at, signal);
  const result = await source.cleanupEvents("hq0", at, signal);
  assert.deepEqual(result, good);
  assert.ok(result.events.length > 0);
  const failed = await new DiskOverviewSources(cfg, nodes, async () => new Response("/secret/path", { status: 500 })).cleanupEvents("hq0", at, signal);
  assert.deepEqual(failed, { events: [], error: cleanupError });
  assert.ok(!JSON.stringify(failed).includes("secret"));
});

test("log lines that are all unreadable give a fixed error, while lines that parse and do not match give none", async () => {
  const lines = ["{not json /secret/path", JSON.stringify({ _time: "2026-12-05T20:00:00Z", message: "/secret/renamed" })];
  const unreadable = await new DiskOverviewSources({ vlogsQueryUrl: base }, nodes, async () => new Response(lines.join("\n") + "\n"))
    .cleanupEvents("hq0", at, signal);
  assert.deepEqual(unreadable, { events: [], error: cleanupUnreadable });
  assert.equal(cleanupUnreadable, "cleanup events unreadable");
  assert.ok(!JSON.stringify(unreadable).includes("secret"));
  // Valid lines for another node parse fine and are only filtered out.
  const other = JSON.stringify({ _time: "2026-12-05T20:00:00Z", _msg: "Removing image to free bytes", node: "other", unit: "kubelet" });
  assert.deepEqual(await new DiskOverviewSources({ vlogsQueryUrl: base }, nodes, async () => new Response(other + "\n"))
    .cleanupEvents("hq0", at, signal), { events: [] });
  // No lines is not an error.
  assert.deepEqual(await new DiskOverviewSources({ vlogsQueryUrl: base }, nodes, async () => new Response(""))
    .cleanupEvents("hq0", at, signal), { events: [] });
  // One readable line among bad ones keeps the events and gives no error.
  const good = await new DiskOverviewSources({ vlogsQueryUrl: base }, nodes, async () => new Response(fixture("vlogs.jsonl")))
    .cleanupEvents("hq0", at, signal);
  const mixed = await new DiskOverviewSources({ vlogsQueryUrl: base }, nodes, async () => new Response(lines.join("\n") + "\n" + fixture("vlogs.jsonl")))
    .cleanupEvents("hq0", at, signal);
  assert.deepEqual(mixed, good);
  assert.equal(mixed.error, undefined);
  // A failed agent source still reports the unavailable text, not the unreadable text.
  const both = await new DiskOverviewSources(cfg, nodes, async () => new Response(lines.join("\n")))
    .cleanupEvents("hq0", at, signal, async () => new Response("no", { status: 500 }));
  assert.equal(both.error, cleanupError);
});

test("a UTF-8 failure cancels the body at once and event text never splits a surrogate pair", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([0xff, 0xfe])); },
    cancel() { cancelled = true; },
  });
  const source = new DiskOverviewSources({ vlogsQueryUrl: base }, nodes, async () => new Response(body));
  assert.deepEqual(await source.cleanupEvents("hq0", at, signal), { events: [], error: cleanupError });
  assert.ok(cancelled);
  const line = (msg: string) => JSON.stringify({ node: "hq0", unit: "kubelet", _time: "2026-12-05T23:00:00Z", _msg: msg }) + "\n";
  const what = "Removing image to free bytes " + "a".repeat(482) + "\u{1F600}tail";
  // The high surrogate sits at index 511, so a plain cut at 512 would split the pair.
  assert.ok(what.charCodeAt(511) >= 0xd800 && what.charCodeAt(511) <= 0xdbff);
  const cut = await new DiskOverviewSources({ vlogsQueryUrl: base }, nodes, async () => new Response(line(what))).cleanupEvents("hq0", at, signal);
  const text = cut.events[0]!.what;
  assert.ok(text.length <= 512);
  assert.doesNotMatch(text, /[\ud800-\udbff]$/);
});
