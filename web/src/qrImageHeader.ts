type Dimensions = { width: number; height: number };

function jpegDimensions(header: DataView): Dimensions | undefined {
  for (let offset = 2; offset + 3 < header.byteLength;) {
    if (header.getUint8(offset++) !== 0xff) return;
    while (offset + 2 < header.byteLength && header.getUint8(offset) === 0xff) offset++;
    const marker = header.getUint8(offset++);
    if (marker === 0xda || marker === 0xd9 || offset + 2 > header.byteLength) return;
    const length = header.getUint16(offset);
    if (length < 2 || offset + length > header.byteLength) return;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && length >= 8) {
      return { width: header.getUint16(offset + 5), height: header.getUint16(offset + 3) };
    }
    offset += length;
  }
}

function gifDimensions(header: DataView): Dimensions | undefined {
  const width = header.getUint16(6, true);
  const height = header.getUint16(8, true);
  const flags = header.getUint8(10);
  let offset = 13 + (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
  while (offset + 1 < header.byteLength && header.getUint8(offset) === 0x21) {
    offset += 2;
    // Skip extension sub-blocks before the first image descriptor.
    while (offset < header.byteLength) {
      const length = header.getUint8(offset++);
      if (!length) break;
      offset += length;
    }
  }
  if (offset + 10 > header.byteLength || header.getUint8(offset) !== 0x2c) return;
  const right = header.getUint16(offset + 1, true) + header.getUint16(offset + 5, true);
  const bottom = header.getUint16(offset + 3, true) + header.getUint16(offset + 7, true);
  return { width: Math.max(width, right), height: Math.max(height, bottom) };
}

export function imageDimensions(header: DataView): Dimensions | undefined {
  if (header.byteLength >= 24 && header.getUint32(0) === 0x89504e47 && header.getUint32(4) === 0x0d0a1a0a
    && header.getUint32(8) === 13 && header.getUint32(12) === 0x49484452) {
    return { width: header.getUint32(16), height: header.getUint32(20) };
  }
  if (header.byteLength >= 13 && header.getUint32(0) === 0x47494638
    && (header.getUint16(4) === 0x3761 || header.getUint16(4) === 0x3961)) {
    return gifDimensions(header);
  }
  if (header.byteLength >= 6 && header.getUint16(0) === 0xffd8) return jpegDimensions(header);
}
