import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectionPanel } from "../src/ConnectionPanel.tsx";
import type { ConnectionPanelRoute } from "../src/connectionShare.ts";

const render = (route: ConnectionPanelRoute) => renderToStaticMarkup(createElement(ConnectionPanel, {
  route, origin: "https://example.test", serverName: "Fixture hub", onClose: () => {},
}));

test("the share panel shows the selected name, URL, copy control and QR image", () => {
  const html = render({ kind: "share", node: "Lab 1" });
  assert.match(html, /<dialog[^>]+aria-labelledby="connection-title"/);
  assert.match(html, /Share device/);
  assert.match(html, /<bdi>Lab 1<\/bdi>/);
  assert.match(html, /value="https:\/\/example.test\/devices\/~Lab%201"/);
  assert.match(html, /<button[^>]*>Copy URL<\/button>/);
  assert.match(html, /<img[^>]+src="data:image\/gif;base64,[^"]+"[^>]+alt="QR code for Lab 1"/);
  assert.match(render({ kind: "share" }), /<bdi>Fixture hub<\/bdi>/);
});

test("the add panel offers camera and image upload without starting the camera", () => {
  const html = render({ kind: "add" });
  assert.match(html, /<button[^>]*>Start camera<\/button>/);
  assert.match(html, /<input type="file" accept="image\/\*" capture="environment"/);
  assert.match(html, /Saved connections/);
  assert.doesNotMatch(html, /<video/);
});
