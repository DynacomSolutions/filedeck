import assert from "node:assert/strict";
import test from "node:test";
import type { Entry, JobView, SizeResult } from "../src/api";
import { compareEntrySize, folderJobs, readFolderSizes, sizeResult } from "../src/folderSizes";

const dir = (name: string): Entry => ({ name, path: `/work/${name}`, type: "dir", size: 4096, mtime: 1, mode: 0o755 });

test("a truncated cache read keeps stored sizes and sorts children with unknown sizes last", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    path: "/work",
    truncated: true,
    entries: [
      { path: "/work/empty", bytes: 0, scannedAt: 1 },
      { path: "/work/large", bytes: 20, scannedAt: 2 },
      { path: "/work/partial", bytes: 30, scannedAt: 0 },
      { path: "/work/large/nested", bytes: 40, scannedAt: 2 },
    ],
  }));
  const { sizes, truncated } = await readFolderSizes("node 1", "/work");
  assert.equal(truncated, true);
  assert.equal(sizes.get("absent"), undefined);
  assert.equal(fetch.mock.callCount(), 1);
  const url = new URL(String(fetch.mock.calls[0]?.arguments[0]), "https://example.test");
  assert.equal(url.pathname, "/api/nodes/node%201/api/du");
  assert.deepEqual(Object.fromEntries(url.searchParams), { path: "/work", cachedOnly: "1", children: "1" });
  assert.deepEqual([...sizes.keys()], ["empty", "large"]);
  const entries = ["partial", "large", "empty"].map(dir);
  assert.deepEqual(entries.sort((a, b) => compareEntrySize(a, b, sizes, true)).map((e) => e.name), ["empty", "large", "partial"]);
  assert.deepEqual(entries.sort((a, b) => compareEntrySize(a, b, sizes, false)).map((e) => e.name), ["large", "empty", "partial"]);
});

test("a fresh job list restores the live job by its root path and returns its result after completion", () => {
  const path = "/work/large";
  const progress = { entries: 3, totalEntries: 0, bytes: 5, totalBytes: 0, current: `${path}/child` };
  const running: JobView = { id: "same-job", path, kind: "du", state: "running", title: "Size of large", createdAt: 1, progress };
  const old = { ...running, id: "old", state: "canceled" as const, createdAt: 2 };
  const sibling = { ...running, id: "sibling", path: "/other/large" };
  assert.equal(folderJobs([old, sibling, running]).get(path)?.id, "same-job");
  assert.equal(sizeResult(running), undefined);
  const result: SizeResult = { path, bytes: 20, diskBytes: 4096, files: 1, dirs: 1, symlinks: 0, other: 0, mountsSkipped: 0, truncated: false, errors: 0 };
  const finished = { ...running, state: "done" as const, result: { res: result }, createdAt: 3 };
  assert.deepEqual(sizeResult(folderJobs([sibling, old, finished]).get(path)), result);
  assert.deepEqual(sizeResult({ ...finished, result }), result);
});

test("a fresh job list restores a scan by either the requested alias or the resolved path", () => {
  const job: JobView = {
    id: "aliased-job", path: "/work/real/child", requestedPath: "/work/alias/child",
    kind: "size", state: "running", title: "Size of child", createdAt: 1,
    progress: { entries: 0, totalEntries: 0, bytes: 0, totalBytes: 0, current: "" },
  };
  const restored = folderJobs([job]);
  assert.equal(restored.get("/work/alias/child"), job);
  assert.equal(restored.get("/work/real/child"), job);
});
