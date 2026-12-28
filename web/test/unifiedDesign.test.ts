import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { resetDialogScroll } from "../src/dialogFocus.ts";
import { ErrorBoundary } from "../src/ErrorBoundary.tsx";
import { diskTabLabel, passwordPromptText } from "../src/passwordPrompt.ts";

const readSrc = (rel: string) => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");

test("I03: toast styles wrap long messages and keep the action button visible", () => {
  const css = readSrc("message.css");
  assert.match(css, /\.app-feedback\s*\{[^}]*max-width:\s*100%/);
  assert.match(css, /\.app-feedback\s+\.app-message:not\(:empty\)\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.app-feedback\s+button\s*\{[^}]*flex-shrink:\s*0/);
});

test("I04: nodes and status pages clip sideways overflow and keep Read only badges intact", () => {
  const statusCss = readSrc("status.css");
  const stylesCss = readSrc("styles.css");
  const disksCss = readSrc("disksPanel.css");
  assert.match(statusCss, /\.status-page\s*\{[^}]*overflow-x:\s*clip/);
  assert.match(stylesCss, /\.pill\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(disksCss, /\.disks-badge\s*\{[^}]*white-space:\s*nowrap/);
});

test("I05: resetDialogScroll resets the dialog and inner scroll panes to the top", () => {
  const childA = { scrollTop: 180 };
  const childB = { scrollTop: 95 };
  const dialog = {
    scrollTop: 120,
    querySelectorAll: () => [childA, childB],
  } as unknown as HTMLElement;
  resetDialogScroll(dialog);
  assert.equal(dialog.scrollTop, 0);
  assert.equal(childA.scrollTop, 0);
  assert.equal(childB.scrollTop, 0);
});

test("I06: touch media query hides keyboard and mouse hints while keeping submenu arrows", () => {
  const css = readSrc("styles.css");
  const ctx = readSrc("ContextMenu.tsx");
  assert.match(css, /@media\(pointer:coarse\),\(hover:none\)\{\.ctx \.hint,\.tip-bubble kbd\{display:none\}\}/);
  assert.match(ctx, /className="ctx-sub-arrow"/);
});

test("I07: PasswordInput names the specific PDF, archive, or network source on its own line", () => {
  const pdfCopy = passwordPromptText("required", "pdf", "report.pdf");
  assert.equal(pdfCopy.label, "Password for report.pdf");
  assert.doesNotMatch(pdfCopy.placeholder, /archive/i);
  assert.match(pdfCopy.placeholder, /report\.pdf/);

  const sourceCopy = passwordPromptText("required", "source", "nas-backup");
  assert.equal(sourceCopy.label, "Password for nas-backup");
  assert.match(sourceCopy.placeholder, /nas-backup/);

  const genericSource = passwordPromptText("required", "source");
  assert.match(genericSource.placeholder, /network source/);

  const pdfView = readSrc("PdfView.tsx");
  assert.match(pdfView, /<PasswordInput[^>]*targetKind="pdf"[^>]*targetName=\{name\}/);

  const archiveView = readSrc("ArchiveView.tsx");
  assert.match(archiveView, /<PasswordInput[^>]*targetKind="archive"[^>]*targetName=\{entry\.name\}/);

  const css = readSrc("archive.css");
  assert.match(css, /\.ad-pw\{[^}]*flex-direction:column/);
});

import { enGB } from "../src/i18n/en-GB.ts";

test("I08: wording and units align across GitUi, ErrorBoundary, and ArchiveDialog", () => {
  const gitUi = readSrc("GitUi.tsx");
  assert.doesNotMatch(gitUi, /Branch comparison/);
  assert.equal(enGB["git.branchDiff"], "Branch diff");
  assert.match(gitUi, /aria-label=\{t\("git\.branchDiff"\)\}/);

  const boundary = new ErrorBoundary({ what: "FileDeck", scope: "root", children: null });
  boundary.state = { error: new Error("boom"), failed: true };
  const html = renderToStaticMarkup(boundary.render() as React.ReactElement);
  assert.match(html, /Reload the page to open FileDeck again\./);
  assert.doesNotMatch(html, /other views are not affected/);

  const archiveDialog = readSrc("ArchiveDialog.tsx");
  assert.match(archiveDialog, /u: "MiB"/);
  assert.match(archiveDialog, /u: "GiB"/);
  assert.match(enGB["arc.volTooSmall"], /64 KiB/);
  assert.match(archiveDialog, /t\("arc\.volTooSmall"\)/);
});

test("I09: view toolbars keep 44px targets and 4px inset hover/active fills", () => {
  const viewCss = readSrc("viewPanel.css");
  const barsCss = readSrc("bars.css");
  assert.match(viewCss, /\.fp-bar\.view-bar\s*\{[^}]*min-height:\s*44px/);
  assert.match(viewCss, /\.view-tabs button\s*\{[^}]*min-height:\s*44px/);
  assert.match(barsCss, /\.view-tabs button::before\{[^}]*inset:var\(--gap-hl\)/);
});

test("I10 & I11: phone compare wraps full file names and Save preset requires a non-empty name", () => {
  const css = readSrc("styles.css");
  const cmp = readSrc("Compare.tsx");
  assert.match(css, /\.cmp-phone \.cmp-name\{[^}]*white-space:normal[^}]*overflow-wrap:anywhere/);
  assert.match(cmp, /disabled=\{!presetName\.trim\(\)\}/);
});

test("I12: disk display badges use OK, Low space, Critical, and No history without hardcoding thresholds", () => {
  const panel = readSrc("DisksPanel.tsx");
  const statusDisk = readSrc("StatusDisk.tsx");
  assert.equal(enGB["disk.stateOk"], "OK");
  assert.equal(enGB["disk.stateLowSpace"], "Low space");
  assert.equal(enGB["disk.stateCritical"], "Critical");
  assert.equal(enGB["disk.stateNoHistory"], "No history");
  assert.match(panel, /green:\s*\{\s*labelKey:\s*"disk\.stateOk"/);
  assert.match(panel, /amber:\s*\{\s*labelKey:\s*"disk\.stateLowSpace"/);
  assert.match(panel, /red:\s*\{\s*labelKey:\s*"disk\.stateCritical"/);
  assert.match(panel, /"no data":\s*\{\s*labelKey:\s*"disk\.stateNoHistory"/);
  assert.match(statusDisk, /reserve:\s*"disk\.stateLowSpace"/);
});

test("I13 & I14: web uses Invite a device and hides desktop-only settings", () => {
  const app = readSrc("App.tsx");
  const sidebar = readSrc("SidebarTree.tsx");
  const settings = readSrc("SettingsView.tsx");
  const appSettings = readSrc("AppSettings.tsx");
  assert.equal(enGB["app.inviteDevice"], "Invite a device");
  assert.match(enGB["appSettings.install"], /Install/);
  assert.match(app, /t\("app\.inviteDevice"\)/);
  assert.match(sidebar, /label:\s*tr\("app\.inviteDevice"\)/);
  assert.doesNotMatch(settings + appSettings, /Share this device|Check for updates/i);
  assert.match(appSettings, /t\("appSettings\.install"\)/);
});

test("I16: single-node disk tab is Live disks and fleet-wide view stays Disk pressure", () => {
  assert.equal(diskTabLabel("hq0"), "Live disks");
  assert.equal(diskTabLabel(null), "Disk pressure");
  assert.equal(diskTabLabel(undefined), "Disk pressure");
});

test("I17: phone Settings uses a single top Settings section dropdown", () => {
  const settings = readSrc("SettingsView.tsx");
  assert.equal(enGB["settings.section"], "Settings section");
  assert.match(settings, /className="set-phone-nav"/);
  assert.match(settings, /label=\{t\("settings\.section"\)\}/);
  assert.match(settings, /const show = \(id: SettingsSectionId\) => !phone \|\| section === id/);
});

test("I18: AGENTS.md documents cross-app consistency and links the unified design standard", () => {
  const agents = readFileSync(new URL("../../AGENTS.md", import.meta.url), "utf8");
  assert.match(agents, /web, desktop, Android, and iOS/i);
  assert.match(agents, /https:\/\/artifacts\.dynacom\.dev\/filedeck\/design\//);
});
