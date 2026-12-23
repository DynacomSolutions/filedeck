import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectionPanel } from "../src/ConnectionPanel.tsx";
import type { ConnectionPanelRoute } from "../src/connectionShare.ts";

const render = (route: ConnectionPanelRoute, canMint = false) => renderToStaticMarkup(createElement(ConnectionPanel, {
  route, canMint, base: "https://example.test", serverName: "Fixture hub", onClose: () => {},
}));

test("the share panel shows the selected name, URL, copy control and QR image", () => {
  const html = render({ kind: "share", node: "Lab 1" });
  assert.match(html, /<dialog[^>]+aria-labelledby="connection-title"/);
  assert.match(html, /Invite a device/);
  assert.match(html, /<bdi>Lab 1<\/bdi>/);
  assert.match(html, /value="https:\/\/example.test\/devices\/~Lab%201"/);
  assert.match(html, /<button[^>]*>Copy URL<\/button>/);
  assert.match(html, /<img[^>]+src="data:image\/gif;base64,[^"]+"[^>]+alt="QR code for Lab 1"/);
  assert.match(render({ kind: "share" }), /<bdi>Fixture hub<\/bdi>/);
});

test("the add panel offers camera and image upload without starting the camera", () => {
  const html = render({ kind: "add" });
  assert.match(html, /<button[^>]*>Start camera<\/button>/);
  assert.match(html, /<button[^>]*class="btn--secondary"[^>]*>.*Upload QR image/);
  assert.match(html, /<button[^>]*class="btn--secondary"[^>]*>.*Take QR photo/);
  assert.match(html, /<input type="file" accept="image\/\*" capture="environment"[^>]+hidden/);
  assert.match(html, /Saved connections/);
  assert.doesNotMatch(html, /<video/);
});

test("a signed-in share begins with the 24-hour token option", () => {
  const html = render({ kind: "share" }, true);
  assert.match(html, /Token lifetime/);
  assert.match(html, /<option value="24" selected="">24 hours/);
  assert.match(html, /Create sharing token/);
  assert.match(html, /Manage sharing tokens/);
  assert.doesNotMatch(html, /data:image\/gif/);
});
