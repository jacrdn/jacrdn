// Builds the CONTRACT palette-image request from the reduced design.
// Rotation and mirroring are baked into the PNG (nearest-neighbor, then every pixel
// is snapped back to an exact palette color), so the request always sends
// rotation_deg 0 / mirror false and width_mm / height_mm are the final stitched size.
import type { DigitizeImageRequest, PaletteEntry } from "./api";
import { canvasToBlob, ctx2d, imageDataToCanvas, makeCanvas, blobToBase64 } from "./imageio";
import { encodeIndexedPng } from "./png";
import { renderFlat, type Group } from "./quantize";

export const SEND_MAX = 1600;

export interface SizeSpec {
  width_mm: number;
  height_mm: number;
  center: [number, number];
  rotation: number;
  mirror: boolean;
}

export async function buildPaletteRequest(
  map: Uint8Array,
  w: number,
  h: number,
  groups: Group[],
  size: SizeSpec,
  preset: DigitizeImageRequest["options"]["preset"],
  maxSide = SEND_MAX,
): Promise<{ req: DigitizeImageRequest; png: Blob; pxLong: number } | null> {
  const flat = imageDataToCanvas(renderFlat(map, w, h, groups));
  const mmx = size.width_mm / w;
  const mmy = size.height_mm / h;
  let r = Math.min(mmx, mmy); // mm per output pixel (square pixels)
  const th = (size.rotation * Math.PI) / 180;
  const c = Math.abs(Math.cos(th)), s = Math.abs(Math.sin(th));
  const bw = size.width_mm * c + size.height_mm * s;
  const bh = size.width_mm * s + size.height_mm * c;
  r = Math.max(r, Math.max(bw, bh) / (maxSide - 2));
  const W = Math.max(1, Math.ceil(bw / r) + 2);
  const H = Math.max(1, Math.ceil(bh / r) + 2);
  const out = makeCanvas(W, H);
  const ctx = ctx2d(out, true);
  ctx.imageSmoothingEnabled = false;
  ctx.translate(W / 2, H / 2);
  ctx.rotate(th);
  ctx.scale(size.mirror ? -1 : 1, 1);
  ctx.scale(size.width_mm / r / w, size.height_mm / r / h);
  ctx.drawImage(flat, -w / 2, -h / 2);
  const img = ctx.getImageData(0, 0, W, H);

  // Snap to exact palette colors; alpha is 0 or 255.
  const used = groups.filter((g) => !g.skip);
  const pal = used.map((g) => {
    const n = parseInt(g.hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  });
  const present = new Set<number>();
  const idx = new Uint8Array(W * H); // 0 = transparent, i + 1 = pal[i]
  const d = img.data;
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let p = 0; p < W * H; p++) {
    const q = p * 4;
    if (d[q + 3] < 128 || !pal.length) {
      d[q] = d[q + 1] = d[q + 2] = d[q + 3] = 0;
      continue;
    }
    let best = 0, bd = Infinity;
    for (let i = 0; i < pal.length; i++) {
      const dr = d[q] - pal[i][0], dg = d[q + 1] - pal[i][1], db = d[q + 2] - pal[i][2];
      const dd = dr * dr + dg * dg + db * db;
      if (dd < bd) { bd = dd; best = i; }
    }
    d[q] = pal[best][0];
    d[q + 1] = pal[best][1];
    d[q + 2] = pal[best][2];
    d[q + 3] = 255;
    idx[p] = best + 1;
    present.add(best);
    const x = p % W, y = (p - x) / W;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (x1 < 0) return null;
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  // Palette-indexed PNG of the trimmed area, with only the colors actually present.
  const order = [...present].sort((a, b) => a - b);
  const remap = new Uint8Array(pal.length + 1);
  order.forEach((pi, i) => (remap[pi + 1] = i + 1));
  const tIdx = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++)
    for (let x = 0; x < cw; x++) tIdx[y * cw + x] = remap[idx[(y0 + y) * W + x0 + x]];
  let png = await encodeIndexedPng(tIdx, cw, ch, order.map((i) => pal[i] as [number, number, number]));
  if (!png) {
    // fallback: RGBA PNG from canvas (older browsers without CompressionStream)
    const trimmed = makeCanvas(cw, ch);
    const tctx = ctx2d(trimmed);
    const part = tctx.createImageData(cw, ch);
    for (let y = 0; y < ch; y++) part.data.set(d.subarray(((y0 + y) * W + x0) * 4, ((y0 + y) * W + x0 + cw) * 4), y * cw * 4);
    tctx.putImageData(part, 0, 0);
    png = await canvasToBlob(trimmed);
  }
  const palette: PaletteEntry[] = order.map((i) => ({ hex: used[i].hex, catalog: used[i].catalog }));
  const offX = (x0 + cw / 2 - W / 2) * r;
  const offY = (y0 + ch / 2 - H / 2) * r;
  const round = (v: number) => Math.round(v * 100) / 100;
  return {
    png,
    pxLong: Math.max(cw, ch),
    req: {
      image_png_base64: await blobToBase64(png),
      palette,
      width_mm: round(cw * r),
      height_mm: round(ch * r),
      center_mm: [round(size.center[0] + offX), round(size.center[1] + offY)],
      rotation_deg: 0,
      mirror: false,
      options: { preset, min_area_mm2: 1.5, density: "normal" },
    },
  };
}
