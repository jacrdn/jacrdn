// Minimal palette-indexed PNG encoder (color type 3, 8-bit, tRNS for transparency).
// Flat-color designs compress far better this way than as RGBA from canvas.toBlob.
// Uses CompressionStream("deflate") (zlib format, as PNG requires); returns null when
// it isn't available so callers can fall back to canvas.toBlob.

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

async function zlib(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === "undefined") return null;
  try {
    const cs = new CompressionStream("deflate");
    const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(cs);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

/**
 * Encode an indexed image. `indices` holds one byte per pixel; index 0 is fully
 * transparent, 1..n map to `colors[i - 1]` (RGB triplets).
 */
export async function encodeIndexedPng(indices: Uint8Array, width: number, height: number, colors: [number, number, number][]): Promise<Blob | null> {
  if (colors.length > 255) return null;
  const raw = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filter: none (recommended for indexed images)
    raw.set(indices.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  const idat = await zlib(raw);
  if (!idat) return null;
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // color type: indexed
  const plte = new Uint8Array(3 * (colors.length + 1));
  colors.forEach(([r, g, b], i) => plte.set([r, g, b], 3 * (i + 1)));
  const trns = new Uint8Array([0]); // index 0 transparent; the rest default to opaque
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk("IHDR", ihdr), chunk("PLTE", plte), chunk("tRNS", trns), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
  return new Blob(parts as Uint8Array<ArrayBuffer>[], { type: "image/png" });
}
