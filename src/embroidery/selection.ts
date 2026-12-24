// Selection masks (one byte per pixel, 1 = selected) and the tools that build them.
import { binIndex, makeDistanceLookup, rgbToLab } from "./color";
import { ctx2d, makeCanvas } from "./imageio";

export type Mask = Uint8Array;
export type SelectMode = "new" | "add" | "subtract";
export type Pt = [number, number];

export type Shape =
  | { kind: "rect"; x: number; y: number; w: number; h: number }
  | { kind: "ellipse"; x: number; y: number; w: number; h: number }
  | { kind: "poly"; points: Pt[] };

/** Rasterize a shape (image coordinates) to a mask using the canvas fill rules. */
export function rasterizeShape(shape: Shape, W: number, H: number): Mask {
  const c = makeCanvas(W, H);
  const ctx = ctx2d(c, true);
  ctx.fillStyle = "#fff";
  ctx.beginPath();
  if (shape.kind === "rect") {
    ctx.rect(shape.x, shape.y, shape.w, shape.h);
  } else if (shape.kind === "ellipse") {
    ctx.ellipse(shape.x + shape.w / 2, shape.y + shape.h / 2, Math.abs(shape.w / 2), Math.abs(shape.h / 2), 0, 0, Math.PI * 2);
  } else {
    shape.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
  }
  ctx.fill();
  const a = ctx.getImageData(0, 0, W, H).data;
  const m = new Uint8Array(W * H);
  for (let i = 0; i < m.length; i++) m[i] = a[i * 4 + 3] >= 128 ? 1 : 0;
  return m;
}

/**
 * Photoshop-style modifier override: Shift adds, Option/Alt subtracts. Both held (or neither)
 * means "use the mode chosen in the panel" (null).
 */
export function modeFromKeys(shift: boolean, alt: boolean): SelectMode | null {
  if (shift === alt) return null;
  return shift ? "add" : "subtract";
}

export function combine(prev: Mask | null, next: Mask, mode: SelectMode): Mask | null {
  if (mode === "new" || !prev) return mode === "subtract" ? prev : next;
  const out = new Uint8Array(next.length);
  if (mode === "add") for (let i = 0; i < out.length; i++) out[i] = prev[i] | next[i];
  else for (let i = 0; i < out.length; i++) out[i] = prev[i] & (next[i] ^ 1);
  return isEmpty(out) ? null : out;
}

export function invert(m: Mask | null, size: number): Mask | null {
  const out = new Uint8Array(size);
  if (!m) return out.fill(1);
  for (let i = 0; i < size; i++) out[i] = m[i] ^ 1;
  return isEmpty(out) ? null : out;
}

export function isEmpty(m: Mask): boolean {
  for (let i = 0; i < m.length; i++) if (m[i]) return false;
  return true;
}

export function countSelected(m: Mask | null): number {
  if (!m) return 0;
  let n = 0;
  for (let i = 0; i < m.length; i++) n += m[i];
  return n;
}

export function maskBounds(m: Mask, W: number, H: number): { x: number; y: number; w: number; h: number } | null {
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      if (m[row + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

export interface ColorSelectOpts {
  x: number;
  y: number;
  /** CIEDE2000 threshold. */
  tolerance: number;
  /** true: only pixels connected to the tapped one ("touching only"). */
  contiguous: boolean;
  /** Optional area limit (e.g. a lasso). */
  limit?: Mask | null;
}

/** Select pixels perceptually close to the color at (x, y). */
export function colorSelect(img: ImageData, o: ColorSelectOpts): Mask {
  const { width: W, height: H, data } = img;
  const sx = Math.max(0, Math.min(W - 1, Math.floor(o.x)));
  const sy = Math.max(0, Math.min(H - 1, Math.floor(o.y)));
  const si = (sy * W + sx) * 4;
  const seedTransparent = data[si + 3] < 128;
  const dist = makeDistanceLookup(rgbToLab(data[si], data[si + 1], data[si + 2]));
  const tol = o.tolerance;
  const limit = o.limit || null;
  const match = (p: number): boolean => {
    if (limit && !limit[p]) return false;
    const q = p * 4;
    const transparent = data[q + 3] < 128;
    if (seedTransparent || transparent) return seedTransparent === transparent;
    return dist(binIndex(data[q], data[q + 1], data[q + 2])) <= tol;
  };
  const m = new Uint8Array(W * H);
  if (!o.contiguous) {
    for (let p = 0; p < W * H; p++) if (match(p)) m[p] = 1;
    return m;
  }
  const seed = sy * W + sx;
  if (!match(seed)) return m;
  const visited = new Uint8Array(W * H);
  const stack = new Int32Array(W * H);
  let sp = 0;
  stack[sp++] = seed;
  visited[seed] = 1;
  while (sp) {
    const p = stack[--sp];
    m[p] = 1;
    const x = p % W;
    const y = (p - x) / W;
    if (x > 0 && !visited[p - 1]) { visited[p - 1] = 1; if (match(p - 1)) stack[sp++] = p - 1; }
    if (x < W - 1 && !visited[p + 1]) { visited[p + 1] = 1; if (match(p + 1)) stack[sp++] = p + 1; }
    if (y > 0 && !visited[p - W]) { visited[p - W] = 1; if (match(p - W)) stack[sp++] = p - W; }
    if (y < H - 1 && !visited[p + W]) { visited[p + W] = 1; if (match(p + W)) stack[sp++] = p + W; }
  }
  return m;
}

/**
 * Overlay image for a mask: a light tint inside plus a black/white dashed edge
 * ("static marching ants") so it reads on any background.
 */
export function renderMaskOverlay(
  m: Mask,
  W: number,
  H: number,
  tint: [number, number, number, number],
  thickness = 1,
  outlineOnly = false,
): HTMLCanvasElement {
  const c = makeCanvas(W, H);
  const ctx = ctx2d(c);
  const out = ctx.createImageData(W, H);
  const d = out.data;
  const [tr, tg, tb, ta] = tint;
  const k = Math.max(1, Math.round(thickness));
  const dash = 4 * k;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (!m[p]) continue;
      let edge = false;
      for (let j = 1; j <= k && !edge; j++) {
        if (x - j < 0 || y - j < 0 || x + j >= W || y + j >= H) edge = true;
        else if (!m[p - j] || !m[p + j] || !m[p - j * W] || !m[p + j * W]) edge = true;
      }
      const q = p * 4;
      if (edge) {
        const v = Math.floor((x + y) / dash) & 1 ? 255 : 0;
        d[q] = v; d[q + 1] = v; d[q + 2] = v; d[q + 3] = 255;
      } else if (!outlineOnly) {
        d[q] = tr; d[q + 1] = tg; d[q + 2] = tb; d[q + 3] = ta;
      }
    }
  }
  ctx.putImageData(out, 0, 0);
  return c;
}
