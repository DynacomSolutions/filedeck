import assert from "node:assert/strict";
import test from "node:test";
import { connectionQr } from "../src/connectionQr.ts";
import { decodeQrPixels } from "../src/qrDecoder.ts";
import { decodeConnection } from "../src/connectionShare.ts";

const connection = { name: "Lab 雪", url: "https://example.test/devices/~Lab%20%E9%9B%AA" };
const qr = connectionQr(connection);

function pixels(angle = 0, dark = 0, light = 255): ImageData {
  const count = qr.getModuleCount();
  const moduleSize = 6;
  const size = Math.ceil((count + 8) * moduleSize * (angle ? Math.SQRT2 : 1));
  const data = new Uint8ClampedArray(size * size * 4);
  const cos = Math.cos(angle), sin = Math.sin(angle);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - size / 2, dy = y - size / 2;
      const col = Math.floor((dx * cos + dy * sin) / moduleSize + count / 2);
      const row = Math.floor((-dx * sin + dy * cos) / moduleSize + count / 2);
      const inside = row >= 0 && row < count && col >= 0 && col < count;
      const offset = (y * size + x) * 4;
      data.fill(inside && qr.isDark(row, col) ? dark : light, offset, offset + 3);
      data[offset + 3] = 255;
    }
  }
  return { data, width: size, height: size, colorSpace: "srgb" };
}

for (const [name, frame] of [
  ["generated", pixels()],
  ["rotated", pixels(Math.PI / 6)],
  ["low-contrast", pixels(0, 105, 152)],
] as const) {
  test(`the fallback decodes a ${name} QR code`, async () => {
    const text = await decodeQrPixels(frame);
    assert.ok(text);
    assert.deepEqual(decodeConnection(text), connection);
  });
}

test("the fallback rejects an image without a QR code", async () => {
  assert.equal(await decodeQrPixels(pixels(0, 255, 255)), null);
});
