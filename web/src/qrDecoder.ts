import { imageDimensions } from "./qrImageHeader";

const IMAGE_BYTES = 24 * 1024 * 1024;
const HEADER_BYTES = 1024 * 1024;
const IMAGE_PIXELS = 24_000_000;
const DECODE_TIMEOUT_MS = 10_000;

export class QrImageError extends Error {}

function withDeadline<T>(result: Promise<T>, timeoutMs: number, message: string, dispose?: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(new QrImageError(message));
    }, timeoutMs);
    void result.then((value) => {
      clearTimeout(timer);
      if (expired) dispose?.(value);
      else resolve(value);
    }, (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

interface NativeDetector {
  detect(source: HTMLCanvasElement): Promise<{ rawValue: string }[]>;
}

type DetectorClass = {
  new (options: { formats: string[] }): NativeDetector;
  getSupportedFormats?: () => Promise<string[]>;
};

export async function decodeQrPixels({ data, width, height }: ImageData): Promise<string | null> {
  const { default: jsQR } = await import("jsqr");
  const result = jsQR(data, width, height);
  if (result) return result.data;

  // A faded image can fall below the decoder's local contrast threshold.
  const levels = new Uint8ClampedArray(width * height);
  let low = 255;
  let high = 0;
  for (let pixel = 0; pixel < levels.length; pixel++) {
    const i = pixel * 4;
    const level = Math.round(0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!);
    levels[pixel] = level;
    if (level < low) low = level;
    if (level > high) high = level;
  }
  if (high - low < 8 || high - low >= 128) return null;
  const stretched = new Uint8ClampedArray(data.length);
  const scale = 255 / (high - low);
  for (let pixel = 0; pixel < levels.length; pixel++) {
    const i = pixel * 4;
    stretched.fill((levels[pixel]! - low) * scale, i, i + 3);
    stretched[i + 3] = 255;
  }
  return jsQR(stretched, width, height)?.data ?? null;
}

export async function createQrReader(timeoutMs = DECODE_TIMEOUT_MS) {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Image decoding is unavailable in this browser.");
  const Detector = (window as Window & { BarcodeDetector?: DetectorClass }).BarcodeDetector;
  let detector: NativeDetector | undefined;
  try {
    if (Detector && (!Detector.getSupportedFormats || (await withDeadline(
      Detector.getSupportedFormats(), timeoutMs, "The browser QR detector did not start in time.",
    )).includes("qr_code"))) {
      detector = new Detector({ formats: ["qr_code"] });
    }
  } catch {
    // Some browsers expose the API even when QR detection is unavailable.
  }

  return async (source: CanvasImageSource, width: number, height: number, stillImage = false): Promise<string | null> => {
    const scale = Math.min(1, (stillImage ? 1600 : 800) / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    context.fillStyle = "white";
    context.fillRect(0, 0, w, h);
    context.drawImage(source, 0, 0, w, h);
    if (detector) {
      try {
        const result = (await withDeadline(detector.detect(canvas), timeoutMs, "The browser QR detector did not respond in time."))[0]?.rawValue ?? null;
        if (result || !stillImage) return result;
      } catch {
        detector = undefined;
      }
    }
    return decodeQrPixels(context.getImageData(0, 0, w, h));
  };
}

export async function readQrImage(file: File, timeoutMs = DECODE_TIMEOUT_MS): Promise<string | null> {
  if (file.size > IMAGE_BYTES) throw new QrImageError("This image is too large. Choose a file of 24 MiB or less.");
  const header = await withDeadline(file.slice(0, HEADER_BYTES).arrayBuffer(), timeoutMs, "The image took too long to read. Try a smaller image.");
  const dimensions = imageDimensions(new DataView(header));
  if (!dimensions?.width || !dimensions.height) throw new QrImageError("This image could not be read. Try a PNG, JPEG or GIF.");
  if (dimensions.width * dimensions.height > IMAGE_PIXELS || Math.max(dimensions.width, dimensions.height) > 16_384) {
    throw new QrImageError("This image has too many pixels. Try a smaller photo.");
  }
  const image = await withDeadline(createImageBitmap(file), timeoutMs, "The image took too long to decode. Try a smaller image.", (late) => late.close());
  try {
    const read = await createQrReader(timeoutMs);
    return await read(image, image.width, image.height, true);
  } finally {
    image.close();
  }
}
