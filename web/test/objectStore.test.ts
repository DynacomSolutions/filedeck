import assert from "node:assert/strict";
import test from "node:test";
import { dragCopies, folderSummary, isFrozen, isObjectStore, keyChanges, opChangesFrozen, readOnlyText, selectionActions, withoutChanges } from "../src/objectStore.ts";
import { DEFAULT_LOCALE, setLocale, th } from "../src/i18n/index.ts";

const item = (label: string) => ({ label });
const labels = (l: ReturnType<typeof withoutChanges>) => l.map((i) => (i === "sep" ? "-" : i.label));

test("an object store is a source of type objectstore; it and a read-only source are frozen", () => {
  assert.equal(isObjectStore({ kind: "source", type: "objectstore" }), true);
  assert.equal(isObjectStore({ kind: "source", type: "sftp" }), false);
  assert.equal(isObjectStore({ kind: "node" }), false);
  assert.equal(isObjectStore(undefined), false);
  assert.equal(isFrozen({ kind: "source", type: "objectstore" }), true);
  assert.equal(isFrozen({ kind: "source", type: "sftp", readOnly: true }), true);
  assert.equal(isFrozen({ kind: "source", type: "sftp" }), false);
  assert.equal(isFrozen({ kind: "node" }), false);
  assert.equal(isFrozen(undefined), false);
  assert.match(readOnlyText({ kind: "source", type: "objectstore" }), /object store is read only/);
  assert.match(readOnlyText({ kind: "source", type: "sftp" }), /read only for you/);
});

test("a read-only menu keeps open, preview, copy out, download, paths and properties and loses what writes into it or removes from it", () => {
  const menu = [
    item("Open"), item("Preview"), item("Edit"), "sep" as const,
    item("Cut"), item("Copy"), item("Copy to folder..."), item("Move to folder..."), item("Paste 2 item(s)"), "sep" as const,
    item("Rename"), item("Duplicate"), item("Compress..."), item("Extract..."), item("Forget saved password"), item("Download as zip"), "sep" as const,
    item("Copy path"), item("Copy paths"), item("Move to trash"), item("Delete permanently..."), "sep" as const,
    item("New file..."), item("New folder..."), item("New symbolic link..."), item("Upload..."), item("Upload folder..."), item("Open trash"), "sep" as const,
    item("Properties"),
  ];
  assert.deepEqual(labels(withoutChanges(menu, true)), ["Open", "Preview", "-", "Copy", "Copy to folder...", "-", "Forget saved password", "Download as zip", "-", "Copy path", "Copy paths", "-", "Properties"]);
  // a writable node keeps its whole menu
  assert.equal(withoutChanges(menu, false), menu);
  // a menu of changes only is empty; separators never lead, trail or double
  assert.deepEqual(withoutChanges(["sep", item("New file"), "sep", item("Upload files"), "sep"], true), []);
});

test("the totals of a folder: sizes are summed only for a complete listing", () => {
  const entries = [
    { type: "dir" as const, size: 0 },
    { type: "dir" as const, size: 0 },
    { type: "file" as const, size: 1000 },
    { type: "file" as const, size: 2345 },
  ];
  assert.deepEqual(folderSummary(entries, true), { folders: 2, files: 2, bytes: 3345 });
  assert.deepEqual(folderSummary(entries, false), { folders: 2, files: 2, bytes: null });
  assert.deepEqual(folderSummary([], true), { folders: 0, files: 0, bytes: 0 });
});

test("copy out of a read-only node is a read and is allowed; copy into it, move, trash and delete are not", () => {
  const store = (n: string) => n === "hoard";
  const items = [{ node: "hoard" }];
  assert.equal(opChangesFrozen({ op: "copy", items, dst: { node: "n1" } }, store), false);
  assert.equal(opChangesFrozen({ op: "copy", items: [{ node: "n1" }], dst: { node: "hoard" } }, store), true);
  assert.equal(opChangesFrozen({ op: "move", items, dst: { node: "n1" } }, store), true);
  assert.equal(opChangesFrozen({ op: "move", items: [{ node: "n1" }], dst: { node: "hoard" } }, store), true);
  assert.equal(opChangesFrozen({ op: "trash", items }, store), true);
  assert.equal(opChangesFrozen({ op: "delete", items }, store), true);
  assert.equal(opChangesFrozen({ op: "copy", items: [{ node: "n1" }], dst: { node: "n2" } }, store), false);
  assert.equal(opChangesFrozen({ op: "move", items: [{ node: "n1" }], dst: { node: "n2" } }, store), false);
});

test("keys: copy (Ctrl+C, F5) works on a read-only node; cut, paste, rename, edit, move, new, upload and delete are refused", () => {
  const k = (key: string, mod = false, alt = false, shift = false) => keyChanges(key, mod, alt, shift);
  assert.equal(k("c", true), false);
  assert.equal(k("F5"), false);
  assert.equal(k("a", true), false);
  assert.equal(k("n", false, true), true);
  assert.equal(k("u", false, true), true);
  assert.equal(k("x", true), true);
  assert.equal(k("V", true), true);
  for (const key of ["F2", "F4", "F6", "F7", "Delete"]) assert.equal(k(key), true, key);
  assert.equal(k("Enter"), false);
  assert.equal(k("n"), false);
});

test("the selection bar on a read-only node keeps Copy and Download and drops Cut and Trash", () => {
  const all = [{ id: "copy" }, { id: "cut" }, { id: "download" }, { id: "trash" }];
  assert.deepEqual(selectionActions(all, true).map((a) => a.id), ["copy", "download"]);
  assert.equal(selectionActions(all, false), all);
});

test("a drag out of a read-only node copies by default; elsewhere it moves unless Ctrl or Alt is held", () => {
  assert.equal(dragCopies(false, false, true), true);
  assert.equal(dragCopies(false, false, false), false);
  assert.equal(dragCopies(true, false, false), true);
  assert.equal(dragCopies(false, true, false), true);
});

test("Thai mode keeps Remove bookmark on read-only nodes while mutates: true removes mutating items", () => {
  try {
    setLocale("th");
    const menu = [
      { label: th["common.open"] },
      { label: th["fp.removeBookmark"] },
      { label: th["ctx.rename"], mutates: true },
      { label: th["ctx.deletePermanently"], mutates: true },
      { label: th["ctx.properties"] },
    ];
    assert.deepEqual(labels(withoutChanges(menu, true)), [
      th["common.open"],
      th["fp.removeBookmark"],
      th["ctx.properties"],
    ]);
    assert.equal(readOnlyText({ kind: "source", type: "objectstore" }), th["obj.readOnlyStore"]);
    assert.equal(readOnlyText({ kind: "source", type: "sftp" }), th["obj.readOnlySource"]);
  } finally {
    setLocale(DEFAULT_LOCALE);
  }
});
