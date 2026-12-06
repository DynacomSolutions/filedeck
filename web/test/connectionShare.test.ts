import assert from "node:assert/strict";
import test from "node:test";
import {
  connectionPanelFromPath, connectionPanelPath, decodeConnection, deviceFromPath, devicePath, encodeConnection, savedConnectionTarget,
  shareConnection, splitConnectionPath,
} from "../src/connectionShare.ts";

const origin = "https://example.test:9443";

test("a server share contains only its name and root URL", () => {
  const server = { name: "Hub + café", url: origin + "/" };
  assert.deepEqual(shareConnection(origin, server.name), server);
  const encoded = encodeConnection(server);
  assert.equal(encoded, "filedeck://add?v=1&name=Hub%20%2B%20caf%C3%A9&url=https%3A%2F%2Fexample.test%3A9443%2F");
  assert.deepEqual(decodeConnection(encoded), server);
});

test("device and share panel paths preserve one encoded name segment", () => {
  for (const name of [".", "..", "~", "台 / Lab #1?", "%2F"]) {
    const path = devicePath(name);
    assert.equal(new URL(path, origin).pathname, path);
    assert.equal(deviceFromPath(path), name);
    const device = { name, url: origin + path };
    assert.deepEqual(shareConnection(origin, "Hub", name), device);
    assert.deepEqual(decodeConnection(encodeConnection(device)), device);
    const route = { kind: "share", node: name } as const;
    assert.deepEqual(connectionPanelFromPath(connectionPanelPath(route)), route);
  }
  assert.equal(deviceFromPath("/devices/~"), null);
  assert.equal(deviceFromPath("/devices/~node/extra"), null);
  assert.equal(deviceFromPath("/devices/~%FF"), null);
});

test("a plain HTTPS scan supplies a name from the host or device segment", () => {
  assert.deepEqual(decodeConnection(origin), { name: "example.test", url: origin + "/" });
  assert.deepEqual(decodeConnection(origin + "/devices/~.."), { name: "..", url: origin + "/devices/~.." });
  assert.equal(decodeConnection("http://example.test"), null);
  const connection = { name: "LAN", url: "http://example.test/" };
  assert.deepEqual(decodeConnection(encodeConnection(connection)), connection);
});

test("shares, plain HTTPS imports and routes keep the deployment path", () => {
  const base = origin + "/filedeck";
  const device = { name: "Lab 1", url: base + "/devices/~Lab%201" };
  assert.deepEqual(shareConnection(base, "Hub"), { name: "Hub", url: base + "/" });
  assert.deepEqual(shareConnection(base + "/", "Hub", device.name), device);
  assert.deepEqual(decodeConnection(encodeConnection(device)), device);
  assert.deepEqual(decodeConnection(device.url), device);
  assert.equal(deviceFromPath(new URL(device.url).pathname), device.name);
  assert.deepEqual(splitConnectionPath("/filedeck/devices/~Lab%201"), { basePath: "/filedeck", routePath: "/devices/~Lab%201" });
  assert.deepEqual(splitConnectionPath("/filedeck"), { basePath: "/filedeck", routePath: "/" });
  assert.deepEqual(connectionPanelFromPath("/filedeck/connections/share/devices/~Lab%201"), { kind: "share", node: device.name });
});

test("server and device QR codes preserve deployment paths that contain a device marker", () => {
  const name = "Studio / 台 %&#";
  const encodedName = "Studio%20%2F%20%E5%8F%B0%20%25%26%23";
  for (const mount of ["/filedeck/devices/~bridge/", "/filedeck"]) {
    const base = origin + mount.replace(/\/$/, "");
    const server = { name, url: base + "/" };
    const device = { name, url: base + "/devices/~" + encodedName };
    assert.deepEqual(shareConnection(origin + mount, name), server);
    assert.deepEqual(shareConnection(origin + mount, "Hub", name), device);
    for (const connection of [server, device]) {
      const desktopCode = "filedeck://add?v=1&name=" + encodedName + "&url=" + encodeURIComponent(connection.url);
      assert.equal(encodeConnection(connection), desktopCode);
      assert.deepEqual(decodeConnection(desktopCode), connection);
    }
    assert.deepEqual(decodeConnection(server.url), { name: "example.test", url: server.url });
    assert.deepEqual(decodeConnection(device.url), device);
  }
});

test("saved links block the cookie hostname on a different port or scheme", () => {
  assert.equal(savedConnectionTarget(origin + "/filedeck/", origin), "local");
  assert.equal(savedConnectionTarget("https://example.test:9444/", origin), "shared-cookie-host");
  assert.equal(savedConnectionTarget("http://example.test:9443/", origin), "shared-cookie-host");
  assert.equal(savedConnectionTarget("https://other.example.test:9443/", origin), "external");
});

test("the name limit counts UTF-8 bytes and excludes control characters", () => {
  assert.ok(shareConnection(origin, "😀".repeat(32)));
  for (const name of ["", "😀".repeat(33), "Line\nBreak", "C1\u0085", "\uD800"]) {
    assert.equal(shareConnection(origin, name), null);
    assert.throws(() => encodeConnection({ name, url: origin }));
  }
});

test("invalid versions, fields and web addresses cannot be imported", () => {
  const base = "filedeck://add?v=1&name=Hub&url=";
  for (const url of [
    "https://user:password@example.test/", "https://@example.test/", "https://example.test/?secret=x",
    "https://example.test/#token", "https://example.test/?", "https://example.test/#",
    "javascript:alert(1)", "ftp://example.test/", "https:example.test", "https:///example.test",
    "https://example.test\\target", "https://example.test/devices/~%00",
  ]) {
    assert.equal(decodeConnection(base + encodeURIComponent(url)), null, url);
  }
  for (const code of [
    base + "%FF", base + "%", base + encodeURIComponent(origin) + "&token=x",
    base + encodeURIComponent(origin) + "&name=Other",
    base + encodeURIComponent(origin) + "\n",
    "filedeck://add?v=2&name=Hub&url=https%3A%2F%2Fexample.test",
    "filedeck://add?v=1&url=https%3A%2F%2Fexample.test",
    "filedeck://add/other?v=1&name=Hub&url=https%3A%2F%2Fexample.test",
  ]) assert.equal(decodeConnection(code), null, code);
});

test("version 2 shares carry a token and expiry outside the web address", () => {
  const connection = {
    name: "Hub",
    url: origin + "/filedeck/devices/~Lab%201",
    credential: { token: "fds_" + "A".repeat(43), expiresAt: 1_900_000_000_000 },
  };
  const code = encodeConnection(connection);
  assert.match(code, /^filedeck:\/\/add\?v=2&name=Hub&url=.*&token=fds_A+&expires=1900000000000$/);
  assert.deepEqual(decodeConnection(code), connection);
  assert.equal(decodeConnection(code.replace("v=2", "v=1")), null);
  assert.equal(decodeConnection(code.replace("&expires=1900000000000", "")), null);
  assert.equal(decodeConnection(code.replace("1900000000000", "01900000000000")), null);
  assert.equal(decodeConnection(code.replace("https", "http")), null);
  assert.equal(decodeConnection(code + "&token=fds_repeat"), null);
  assert.deepEqual(decodeConnection(code.replace("1900000000000", "1"))?.credential?.expiresAt, 1);
  const identified = "fds_" + "I".repeat(22) + "." + "S".repeat(43);
  const withLookup = { ...connection, credential: { ...connection.credential, token: identified } };
  assert.deepEqual(decodeConnection(encodeConnection(withLookup)), withLookup);
  assert.equal(decodeConnection(code.replace(connection.credential.token, identified + ".")), null);
});
