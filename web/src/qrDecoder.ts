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

export async function createQrReader() {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Image decoding is unavailable in this browser.");
  const Detector = (window as Window & { BarcodeDetector?: DetectorClass }).BarcodeDetector;
  let detector: NativeDetector | undefined;
  try {
    if (Detector && (!Detector.getSupportedFormats || (await Detector.getSupportedFormats()).includes("qr_code"))) {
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
        const result = (await detector.detect(canvas))[0]?.rawValue ?? null;
        if (result || !stillImage) return result;
      } catch {
        detector = undefined;
      }
    }
    return decodeQrPixels(context.getImageData(0, 0, w, h));
  };
}

export async function readQrImage(file: File): Promise<string | null> {
  const image = await createImageBitmap(file);
  try {
    const read = await createQrReader();
    return await read(image, image.width, image.height, true);
  } finally {
    image.close();
  }
}
