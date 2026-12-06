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

const source = new URL("../src/", import.meta.url);

test("FileDeck uses the same case in the client, hub, manifest and wordmark", () => {
  const manifest = JSON.parse(readFileSync(new URL("../public/site.webmanifest", import.meta.url), "utf8"));
  for (const value of [brand.name, brand.title, DEFAULT_BRAND.name, DEFAULT_BRAND.title, manifest.name, manifest.short_name]) {
    assert.equal(value, "FileDeck");
  }
  assert.match(readFileSync(new URL("../public/logo-wordmark.svg", import.meta.url), "utf8"), /aria-label="FileDeck".*>FileDeck<\/text>/);
  const css = readFileSync(new URL("styles.css", source), "utf8");
  assert.doesNotMatch(css, /\.brand-name\s*\{[^}]*text-transform\s*:\s*uppercase/);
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
