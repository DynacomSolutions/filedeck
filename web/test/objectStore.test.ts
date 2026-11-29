import assert from "node:assert/strict";
import test from "node:test";
import { folderSummary, isFrozen, isObjectStore, readOnlyText, withoutChanges } from "../src/objectStore.ts";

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

test("a read-only menu keeps open, preview, download, paths and properties and loses every change", () => {
  const menu = [
    item("Open"), item("Preview"), item("Edit"), "sep" as const,
    item("Cut"), item("Copy"), item("Copy to folder..."), item("Move to folder..."), item("Paste 2 item(s)"), "sep" as const,
    item("Rename"), item("Duplicate"), item("Compress..."), item("Extract..."), item("Forget saved password"), item("Download as zip"), "sep" as const,
    item("Copy path"), item("Copy paths"), item("Move to trash"), item("Delete permanently..."), "sep" as const,
    item("New file..."), item("New folder..."), item("New symbolic link..."), item("Upload..."), item("Upload folder..."), item("Open trash"), "sep" as const,
    item("Properties"),
  ];
  assert.deepEqual(labels(withoutChanges(menu, true)), ["Open", "Preview", "-", "Download as zip", "-", "Copy path", "Copy paths", "-", "Properties"]);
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
