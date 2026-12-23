import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { downloadConfirmPrompt, downloadMenuLabel, groupDownloadRefs, isAppName, isSingleFileRef, type DownloadRef } from "../src/download.ts";

const ref = (name: string, type: DownloadRef["type"] = "file", dir = type === "dir", node = "n1", parent = "/Apps"): DownloadRef => ({
  node,
  path: `${parent}/${name}`,
  name,
  type,
  dir,
});

test("isAppName matches .app files and bundles case-insensitively and ignores dotfiles or .app.zip", () => {
  assert.equal(isAppName("FileDeck.app"), true);
  assert.equal(isAppName("My Tool.APP"), true);
  assert.equal(isAppName("FileDeck.app/"), true);
  assert.equal(isAppName(".app"), false);
  assert.equal(isAppName("FileDeck.app.zip"), false);
  assert.equal(isAppName("notes.txt"), false);
});

test("single regular files and symlinks to files download directly without zipping", () => {
  const fileApp = ref("Demo.app", "file", false);
  const linkApp = ref("Alias.app", "symlink", false);
  const bundleApp = ref("Bundle.app", "dir", true);
  const linkBundle = ref("LinkedBundle.app", "symlink", true);

  assert.equal(isSingleFileRef(fileApp), true);
  assert.equal(isSingleFileRef(linkApp), true);
  assert.equal(isSingleFileRef(bundleApp), false);
  assert.equal(isSingleFileRef(linkBundle), false);

  assert.equal(groupDownloadRefs([fileApp])[0]?.single, fileApp);
  assert.equal(groupDownloadRefs([linkApp])[0]?.single, linkApp);
  assert.equal(groupDownloadRefs([bundleApp])[0]?.single, undefined);
  assert.equal(groupDownloadRefs([linkBundle])[0]?.single, undefined);
});

test("context menu label shows Download for single files, file symlinks and .app bundles, and Download as zip otherwise", () => {
  assert.equal(downloadMenuLabel([ref("readme.txt", "file", false)]), "Download");
  assert.equal(downloadMenuLabel([ref("Demo.app", "file", false)]), "Download");
  assert.equal(downloadMenuLabel([ref("Alias.app", "symlink", false)]), "Download");
  assert.equal(downloadMenuLabel([ref("Bundle.app", "dir", true)]), "Download");
  assert.equal(downloadMenuLabel([ref("docs", "dir", true)]), "Download as zip");
  assert.equal(downloadMenuLabel([ref("a.txt", "file", false), ref("b.txt", "file", false)]), "Download as zip");
});

test("downloadConfirmPrompt asks before downloading .app files and bundles, and stays silent for ordinary items", () => {
  assert.equal(downloadConfirmPrompt([ref("readme.txt", "file", false)]), null);
  assert.equal(downloadConfirmPrompt([ref("docs", "dir", true)]), null);

  const filePrompt = downloadConfirmPrompt([ref("Demo.app", "file", false)]);
  assert.ok(filePrompt);
  assert.equal(filePrompt.title, "Download application");
  assert.equal(filePrompt.action, "Download");
  assert.match(filePrompt.message, /Are you sure you want to download "Demo\.app"\?/);
  assert.doesNotMatch(filePrompt.message, /zip/i);

  const bundlePrompt = downloadConfirmPrompt([ref("Bundle.app", "dir", true)]);
  assert.ok(bundlePrompt);
  assert.equal(bundlePrompt.title, "Download application");
  assert.equal(bundlePrompt.action, "Download");
  assert.match(bundlePrompt.message, /Are you sure you want to download "Bundle\.app"\?/);
  assert.match(bundlePrompt.message, /zip archive/);

  const multiPrompt = downloadConfirmPrompt([ref("Demo.app", "file", false), ref("readme.txt", "file", false)]);
  assert.ok(multiPrompt);
  assert.equal(multiPrompt.title, "Download application");
  assert.match(multiPrompt.message, /"Demo\.app"/);
  assert.match(multiPrompt.message, /2-item selection/);
});

test("every web download entry point checks downloadConfirmPrompt and passes single file names cleanly", () => {
  for (const file of ["Selection.tsx", "FilePanel.tsx", "Preview.tsx"]) {
    const src = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    assert.match(src, /downloadConfirmPrompt\(/, `${file} should confirm .app downloads`);
  }
  const sel = readFileSync(new URL("../src/Selection.tsx", import.meta.url), "utf8");
  assert.match(sel, /clickDownload\(fileUrl\(g\.node, g\.single\.path, "download"\), g\.single\.name\)/);
});
