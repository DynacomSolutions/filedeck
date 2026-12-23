import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { emitAccessChanged, onAccessChanged } from "../src/api.ts";
import { getStorageOwner, scopedStorageKey, setStorageOwner } from "../src/accountStorage.ts";
import { addBookmark, getBookmarks, removeBookmark } from "../src/bookmarks.ts";
import { DISK_STATE_LABELS } from "../src/disks.ts";
import { isComposing } from "../src/ime.ts";
import { getJobsSnapshot, publishJobsSnapshot, subscribeJobsSnapshot } from "../src/jobsStore.ts";
import { getRecents, pushRecent } from "../src/recents.ts";
import {
  appendViewAsQuery,
  getViewAs,
  setViewAs,
  shouldAttachViewAs,
  VIEW_AS_HEADER,
  viewAsParam,
  withViewAsInit,
} from "../src/viewAs.ts";

const webSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const readSrc = (rel: string) => fs.readFileSync(path.join(webSrc, rel), "utf8");

function withFakeStorage(run: () => void) {
  const real = globalThis.localStorage;
  const map = new Map<string, string>();
  const fake = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
  } as Storage;
  Object.defineProperty(globalThis, "localStorage", { value: fake, configurable: true, writable: true });
  try {
    run();
  } finally {
    Object.defineProperty(globalThis, "localStorage", { value: real, configurable: true, writable: true });
  }
}

test("W03: viewAs attaches header only on read-only non-auth/non-admin API requests", () => {
  setViewAs(null);
  assert.equal(getViewAs(), null);
  assert.equal(shouldAttachViewAs("/api/nodes"), false);

  let accessEvents = 0;
  const off = onAccessChanged(() => {
    accessEvents += 1;
  });
  try {
    setStorageOwner("sys:admin");
    setViewAs({ kind: "virt", name: "alice" });
    assert.equal(viewAsParam(getViewAs()), "virt:alice");
    assert.equal(getStorageOwner(), null, "account storage is suspended while viewing as another account");
    assert.equal(accessEvents, 1);

    assert.equal(shouldAttachViewAs("/api/nodes"), true);
    assert.equal(shouldAttachViewAs("/api/nodes/hq0/list?path=/", { method: "GET" }), true);
    assert.equal(shouldAttachViewAs("/api/nodes/hq0/list", { method: "HEAD" }), true);
    assert.equal(shouldAttachViewAs("/api/nodes/hq0/mkdir", { method: "POST" }), false);
    assert.equal(shouldAttachViewAs("/api/auth/me"), false);
    assert.equal(shouldAttachViewAs("/api/admin/accounts"), false);

    const init = withViewAsInit("/api/nodes", { method: "GET" });
    assert.equal(new Headers(init?.headers).get(VIEW_AS_HEADER), "virt:alice");
    assert.equal(withViewAsInit("/api/auth/me", { method: "GET" })?.headers, undefined);
    assert.equal(appendViewAsQuery("/api/nodes/hq0/events?path=/"), "/api/nodes/hq0/events?path=/&viewAs=virt%3Aalice");

    setViewAs(null);
    assert.equal(getStorageOwner(), "sys:admin", "original storage owner is restored on exit");
    assert.equal(accessEvents, 2);
  } finally {
    off();
    setViewAs(null);
    setStorageOwner("anon");
  }
});

test("W05: emitAccessChanged notifies subscribers immediately", () => {
  let hits = 0;
  const off = onAccessChanged(() => {
    hits += 1;
  });
  try {
    emitAccessChanged();
    assert.equal(hits, 1);
  } finally {
    off();
  }
});

test("W07: bookmarks and recents are isolated per signed-in account", () => {
  withFakeStorage(() => {
    setStorageOwner("sys:alice");
    assert.equal(scopedStorageKey("filedeck.bookmarks"), "filedeck.bookmarks.sys:alice");
    addBookmark({ node: "hq0", path: "/srv/alice" });
    pushRecent({ node: "hq0", path: "/srv/alice" });
    assert.deepEqual(getBookmarks(), [{ node: "hq0", path: "/srv/alice" }]);
    assert.equal(getRecents().length, 1);

    setStorageOwner("virt:bob");
    assert.deepEqual(getBookmarks(), []);
    assert.deepEqual(getRecents(), []);
    addBookmark({ node: "hq1", path: "/srv/bob" });
    pushRecent({ node: "hq1", path: "/srv/bob" });

    setStorageOwner("sys:alice");
    assert.deepEqual(getBookmarks(), [{ node: "hq0", path: "/srv/alice" }]);
    assert.deepEqual(getRecents().map((r) => r.path), ["/srv/alice"]);

    setStorageOwner(null);
    assert.equal(scopedStorageKey("filedeck.bookmarks"), null);
    assert.deepEqual(getBookmarks(), []);
    assert.deepEqual(getRecents(), []);

    setStorageOwner("sys:alice");
    removeBookmark({ node: "hq0", path: "/srv/alice" });
    setStorageOwner("anon");
  });
});

test("W12: jobsStore external store publishes snapshots without redundant notifications", () => {
  const initial = {
    jobs: {},
    ops: [],
    compares: [],
    uploads: [],
    stale: new Set<string>(),
    loading: false,
    onAction: () => {},
  };
  publishJobsSnapshot(initial);
  let calls = 0;
  const off = subscribeJobsSnapshot(() => {
    calls += 1;
  });
  try {
    publishJobsSnapshot({ ...initial });
    assert.equal(calls, 0);

    const next = { ...initial, jobs: { hq0: [] } };
    publishJobsSnapshot(next);
    assert.equal(calls, 1);
    assert.equal(getJobsSnapshot(), next);
  } finally {
    off();
  }
});

test("W14: disk state labels use Critical and Low space per D2", () => {
  assert.equal(DISK_STATE_LABELS.red, "Critical");
  assert.equal(DISK_STATE_LABELS.amber, "Low space");
  assert.equal(DISK_STATE_LABELS.green, "OK");
  assert.equal(DISK_STATE_LABELS["no data"], "No history");
});

test("W16: isComposing detects IME composition events and keyCode 229", () => {
  assert.equal(isComposing({ nativeEvent: { isComposing: true, keyCode: 13 } }), true);
  assert.equal(isComposing({ nativeEvent: { isComposing: false, keyCode: 229 } }), true);
  assert.equal(isComposing({ isComposing: true, keyCode: 13 }), true);
  assert.equal(isComposing({ nativeEvent: { isComposing: false, keyCode: 13 } }), false);
});

test("W01/W04/W06/W08/W09/W10/W11/W13/W15/W17: source regression guards", () => {
  const selection = readSrc("Selection.tsx");
  assert.match(selection, /useState<SelRef\[\] \| null>\(null\)/, "W01: SelectionBar snapshots delete confirm refs");
  assert.match(selection, /useState<Group\[\] \| null>\(null\)/, "W04: SelectionBar snapshots compress groups");

  const archiveDialog = readSrc("ArchiveDialog.tsx");
  assert.match(archiveDialog, /groups\[0\] \?\? \{ node: "", dir: "\/", names: \[\] \}/, "W04: CompressDialog guards empty groups");
  assert.match(archiveDialog, /e\.stopPropagation\(\)/, "W13: Modal stops Escape propagation");

  const settingsView = readSrc("SettingsView.tsx");
  assert.match(settingsView, /closest\('\[role="dialog"\]'\) !== root\.current/, "W13: SettingsView ignores Escape from nested dialogs");

  const markdownView = readSrc("MarkdownView.tsx");
  assert.match(markdownView, /if \(!r\.ok\)/, "W10: MarkdownView checks HTTP status");
  assert.match(markdownView, /removeAttribute\("class"\)/, "W06: MarkdownView strips untrusted classes");

  const preview = readSrc("Preview.tsx");
  assert.match(preview, /if \(!r\.ok\)/, "W10: Text preview checks HTTP status");
  assert.match(preview, /lazy\(\(\) => import\("\.\/MarkdownView"\)/, "W17: MarkdownView is lazy-loaded");
  assert.doesNotMatch(preview, /^import\s+\{[^}]*MarkdownView[^}]*\}\s+from\s+"\.\/MarkdownView"/m, "W17: no static MarkdownView import");

  const pdfView = readSrc("PdfView.tsx");
  assert.match(pdfView, /const seq = useRef\(0\)/, "W09: PdfView guards async status/unlock with sequence counter");

  const filePanel = readSrc("FilePanel.tsx");
  assert.match(filePanel, /const ok = await transferOp\(cut \? "move" : "copy"/, "W08: paste checks move result before clearing clipboard");
  assert.match(filePanel, /lazy\(\(\) => import\("\.\/Compare"\)/, "W17: FilePanel lazy-loads Compare");
  assert.doesNotMatch(filePanel, /^import\s+\{[^}]*\}\s+from\s+"\.\/Compare"/m, "W17: FilePanel has no static Compare import");

  const app = readSrc("App.tsx");
  assert.match(app, /lazy\(\(\) => import\("\.\/Compare"\)/, "W17: App lazy-loads Compare");
  assert.doesNotMatch(app, /^import\s+\{[^}]*\}\s+from\s+"\.\/Compare"/m, "W17: App has no static Compare import");
  assert.doesNotMatch(app, /useState<JobsSnapshot>/, "W12: Workspace does not store jobsSnapshot in React state");

  const jobs = readSrc("Jobs.tsx");
  assert.match(jobs, /document\.hidden/, "W12: JobsTray skips polls in hidden tabs");
  assert.match(jobs, /fullStatusRef/, "W11: JobsTray reads fullStatus via ref");

  const styles = readSrc("styles.css");
  assert.match(styles, /\.modal h2,\.modal h3\{[^}]*min-width:0[^}]*overflow-wrap:anywhere/, "W15: Modal headings wrap long archive names");
});
