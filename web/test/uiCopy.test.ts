import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_BRAND } from "../../server/src/brand";
import { brand } from "../src/brand";
import { statusPill } from "../src/jobRow";
import { Message } from "../src/Message";
import { Abbreviation, GlossaryButton, TECHNICAL_TERMS } from "../src/TechnicalGlossary";
import { enGB } from "../src/i18n/en-GB";

const source = new URL("../src/", import.meta.url);

test("FileDeck uses the same case in the client, hub, manifest and wordmark", () => {
  const manifest = JSON.parse(readFileSync(new URL("../public/site.webmanifest", import.meta.url), "utf8"));
  for (const value of [brand.name, brand.title, DEFAULT_BRAND.name, DEFAULT_BRAND.title, manifest.name, manifest.short_name]) {
    assert.equal(value, "FileDeck");
  }
  assert.match(readFileSync(new URL("../public/logo-wordmark.svg", import.meta.url), "utf8"), /aria-label="FileDeck".*>FileDeck<\/text>/);
  const css = readFileSync(new URL("styles.css", source), "utf8");
  assert.doesNotMatch(css, /\.brand-name\s*\{[^}]*text-transform\s*:\s*uppercase/);
  const release = readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.match(release, /org\.opencontainers\.image\.title=FileDeck\b/);
  assert.match(release, /--title "FileDeck \$tag"/);
  assert.doesNotMatch(readFileSync(new URL("browser/README.md", import.meta.url), "utf8"), /\bFiledeck\b/);
});

test("UI copy uses British spelling and Refresh for list actions", () => {
  const checks = [
    /\bFiledeck\b/,
    /\b(?:favorite|organize|behavior|labeled|labeling|customize)\b/i,
    /\bComparison canceled\b|\blabel:\s*"canceled"|>\s*canceled\s*</i,
    /<Tip label="Reload[^"\n]*">.*>\s*Refresh</,
  ];
  for (const file of readdirSync(source).filter((file) => /\.tsx?$/.test(file))) {
    const lines = readFileSync(new URL(file, source), "utf8").split("\n");
    for (const [index, line] of lines.entries()) {
      if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) continue;
      for (const pattern of checks) assert.doesNotMatch(line, pattern, `${file}:${index + 1} ${line.trim()}`);
    }
  }
  assert.equal(statusPill("canceled").label, "cancelled");
});

test("messages report status politely and announce errors and warnings as alerts", () => {
  assert.match(renderToStaticMarkup(createElement(Message, { children: "Copied" })), /role="status">Copied</);
  assert.match(renderToStaticMarkup(createElement(Message, { id: "save-error", kind: "error", children: "Save failed" })),
    /id="save-error"[^>]+role="alert">Save failed</);
  assert.match(renderToStaticMarkup(createElement(Message, { kind: "warning", children: "Password expires soon" })),
    /role="alert">Password expires soon</);
  assert.match(renderToStaticMarkup(createElement(Message, { children: "" })), /role="status"><\/div>/);
});

test("the glossary gives expansions and has a named dialog", () => {
  const terms = new Set(TECHNICAL_TERMS.map(({ term }) => term));
  for (const term of ["GiB", "TiB", "Inode", "SFTP", "S3", "SMB", "WebDAV", "QR", "Unattributed", "Pressure", "Watcher", "Event journal"] as const) {
    assert.ok(terms.has(term), term);
  }
  assert.equal(renderToStaticMarkup(createElement(Abbreviation, { term: "QR" })), '<abbr title="quick response">QR</abbr>');
  const glossary = renderToStaticMarkup(createElement(GlossaryButton));
  assert.match(glossary, /<button [^>]+aria-haspopup="dialog"[^>]*>.*Glossary<\/button><dialog[^>]+aria-labelledby=/);
});

test("dismissing app feedback focuses the programmatically focusable workspace", () => {
  const app = readFileSync(new URL("App.tsx", source), "utf8");
  assert.equal(enGB["common.dismissMessage"], "Dismiss message");
  assert.match(app, /<main [^>]*ref=\{mainRef\}[^>]*tabIndex=\{-1\}/);
  assert.match(app, /aria-label=\{t\("common\.dismissMessage"\)\} onClick=\{\(\) => \{\s*mainRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
});

test("routine workspace feedback has a visually hidden status region", () => {
  const app = readFileSync(new URL("App.tsx", source), "utf8");
  assert.equal(enGB["app.backView"], "Back: view");
  assert.equal(enGB["app.forwardView"], "Forward: view");
  assert.equal(enGB["app.backTarget"], "Back: {target}");
  assert.equal(enGB["app.forwardTarget"], "Forward: {target}");
  assert.equal(enGB["app.diffMarkCleared"], "Diff mark cleared");
  assert.equal(enGB["app.swappedPanels"], "Swapped the two panels");
  assert.equal(enGB["app.movedPanel"], "Moved panel to the {zone}");
  assert.match(app, /<div className="sr-only" role="status"><span key=\{routineStatus\.revision\}>\{routineStatus\.text\}<\/span><\/div>/);
  assert.match(app, /setRoutineStatus\(translate\(back \? "app\.backView" : "app\.forwardView"\)\)/);
  assert.match(app, /setRoutineStatus\(translate\(back \? "app\.backTarget" : "app\.forwardTarget"/);
  assert.match(app, /setRoutineStatus\(t\("app\.diffMarkCleared"\)\)/);
  assert.match(app, /setRoutineStatus\(zone === "center" \? t\("app\.swappedPanels"\) : t\("app\.movedPanel"/);
});

test("failed job items keep their errors as inline details", () => {
  const jobs = readFileSync(new URL("Jobs.tsx", source), "utf8");
  for (const item of ["it", "f"]) {
    assert.ok(jobs.includes(`${item}.error ? <span className="it-error">{${item}.error}</span>`));
  }
});
