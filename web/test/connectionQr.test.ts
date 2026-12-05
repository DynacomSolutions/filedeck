import assert from "node:assert/strict";
import test from "node:test";
import { connectionQr } from "../src/connectionQr.ts";
import { createQrReader, decodeQrPixels, readQrImage } from "../src/qrDecoder.ts";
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

function pngHeader(width: number, height: number): File {
  const header = Buffer.from("89504e470d0a1a0a0000000d494844520000000000000000", "hex");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return new File([header], "photo.png", { type: "image/png" });
}

test("an oversized image is refused before bitmap decode", async () => {
  await assert.rejects(readQrImage(pngHeader(8_000, 8_000)), /too many pixels/);
  const largeFile = { size: 25 * 1024 * 1024, slice: () => assert.fail("the file was read") };
  await assert.rejects(readQrImage(largeFile as unknown as File), /too large/);
});

test("a timed-out bitmap decode releases a bitmap that arrives late", async (t) => {
  let resolveBitmap: (bitmap: { close: () => void }) => void = () => {};
  const decode = new Promise((resolve) => { resolveBitmap = resolve; });
  Object.defineProperty(globalThis, "createImageBitmap", { configurable: true, value: () => decode });
  t.after(() => Reflect.deleteProperty(globalThis, "createImageBitmap"));
  await assert.rejects(readQrImage(pngHeader(250, 250), 10), /too long to decode/);
  let closed = false;
  resolveBitmap({ close: () => { closed = true; } });
  await decode;
  assert.equal(closed, true);
});

test("a slow native detector times out and the fallback still reads the QR", async (t) => {
  const frame = pixels();
  let calls = 0;
  Object.defineProperty(globalThis, "window", { configurable: true, value: { BarcodeDetector: class {
    detect() {
      calls++;
      return new Promise(() => {});
    }
  } } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => ({
    getContext: () => ({ fillRect() {}, drawImage() {}, getImageData: () => frame }),
  }) } });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "document");
  });
  const read = await createQrReader(10);
  assert.deepEqual(decodeConnection((await read({} as HTMLCanvasElement, frame.width, frame.height, true))!), connection);
  await read({} as HTMLCanvasElement, frame.width, frame.height, true);
  assert.equal(calls, 1);
});
