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

/** Fillet radius, as a fraction of the shorter edge next to a rounded corner. */
export const CORNER_RADIUS_FRACTION = 0.12;
/** A fillet never eats more than this share of either neighboring edge, so two fillets never overlap. */
const CORNER_MAX_EDGE_SHARE = 0.45;

/**
 * Photoshop-style rounded corners for a closed polygon. Each corner index in `rounded` is replaced
 * by a circular arc tangent to both of its edges; the other corners stay sharp. Returns one list of
 * points per corner (a single point when sharp), in order, so callers can draw an open preview.
 * `step` is the largest gap between arc samples, in the points' own units (image pixels).
 */
export function filletCorners(points: Pt[], rounded: Iterable<number>, step = 1): Pt[][] {
  const n = points.length;
  const want = new Set(rounded);
  return points.map((p, i) => {
    if (n < 3 || !want.has(i)) return [p];
    const a = points[(i + n - 1) % n], b = points[(i + 1) % n];
    const ax = a[0] - p[0], ay = a[1] - p[1], bx = b[0] - p[0], by = b[1] - p[1];
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la < 1e-6 || lb < 1e-6) return [p];
    const ux = ax / la, uy = ay / la, vx = bx / lb, vy = by / lb;
    const theta = Math.acos(Math.max(-1, Math.min(1, ux * vx + uy * vy))); // corner angle
    if (theta < 1e-3 || theta > Math.PI - 1e-3) return [p]; // spike or straight: nothing to round
    const half = Math.tan(theta / 2);
    // distance from the corner to where the arc meets each edge
    let t = (CORNER_RADIUS_FRACTION * Math.min(la, lb)) / half;
    t = Math.min(t, CORNER_MAX_EDGE_SHARE * la, CORNER_MAX_EDGE_SHARE * lb);
    const r = t * half;
    if (r < 0.25) return [p];
    // the arc's centre sits on the corner's bisector
    const bxn = ux + vx, byn = uy + vy, bl = Math.hypot(bxn, byn);
    const d = t / Math.cos(theta / 2);
    const cx = p[0] + (bxn / bl) * d, cy = p[1] + (byn / bl) * d;
    const s0 = Math.atan2(p[1] + uy * t - cy, p[0] + ux * t - cx);
    const s1 = Math.atan2(p[1] + vy * t - cy, p[0] + vx * t - cx);
    let sweep = s1 - s0;
    while (sweep > Math.PI) sweep -= 2 * Math.PI;
    while (sweep < -Math.PI) sweep += 2 * Math.PI;
    const segs = Math.max(4, Math.min(512, Math.ceil((Math.abs(sweep) * r) / Math.max(step, 1e-3))));
    const arc: Pt[] = [];
    for (let k = 0; k <= segs; k++) {
      const ang = s0 + (sweep * k) / segs;
      arc.push([cx + r * Math.cos(ang), cy + r * Math.sin(ang)]);
    }
    return arc;
  });
}

/** The polygon outline with the `rounded` corners filleted (see filletCorners). */
export function roundCorners(points: Pt[], rounded: Iterable<number>, step = 1): Pt[] {
  return filletCorners(points, rounded, step).flat();
}

/** A stretch double-clicked in the polygon tool bows out by this share of its length. */
export const EDGE_BEND_DEFAULT = 0.15;
/** Edge key for the closing stretch (last corner back to the first). */
export const CLOSING_EDGE = -1;

/**
 * Curved stretches: edge key -> bend, a signed fraction of the edge's length measured along the
 * edge's left normal n = (dy, -dx) / length (image y points down). Edge i runs from corner i to
 * corner i + 1; the closing edge is CLOSING_EDGE, so appending corners never renumbers it.
 */
export type Bends = ReadonlyMap<number, number>;

export interface PolyEdge {
  key: number; // edge key (index, or CLOSING_EDGE)
  i: number; // start corner
  j: number; // end corner
  n: Pt; // left unit normal of the full edge
  len: number; // full edge length
  sag: number; // signed bow at the middle, image px (0 = straight)
  mid: Pt; // middle of the stretch as drawn (the bend handle sits here when curved)
  path: Pt[]; // the stretch from where it leaves corner i to where it reaches corner j
}

/**
 * Corners and stretches of a polygon with rounded corners (see filletCorners) and curved stretches.
 * A curved stretch is a parabola (quadratic Bezier) between the ends of its neighboring fillets,
 * bowing `sag` px at the middle. `closed` adds the closing stretch (3+ corners).
 */
export function polygonParts(points: Pt[], rounded: Iterable<number>, bends: Bends, step = 1, closed = true) {
  const n = points.length;
  const arcs = filletCorners(points, n >= 3 ? rounded : [], step);
  const edges: PolyEdge[] = [];
  const last = closed && n >= 3 ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const j = (i + 1) % n;
    const key = j === 0 ? CLOSING_EDGE : i;
    const P = points[i], Q = points[j];
    const len = Math.hypot(Q[0] - P[0], Q[1] - P[1]);
    const nrm: Pt = len > 1e-9 ? [(Q[1] - P[1]) / len, -(Q[0] - P[0]) / len] : [0, 0];
    const S = arcs[i][arcs[i].length - 1], E = arcs[j][0];
    const sag = (bends.get(key) ?? 0) * len;
    const M: Pt = [(S[0] + E[0]) / 2, (S[1] + E[1]) / 2];
    const path: Pt[] = [S];
    if (sag !== 0) {
      const C: Pt = [M[0] + 2 * sag * nrm[0], M[1] + 2 * sag * nrm[1]];
      const chord = Math.hypot(E[0] - S[0], E[1] - S[1]);
      const segs = Math.max(8, Math.min(1024, Math.ceil((chord + 2 * Math.abs(sag)) / Math.max(step, 1e-3))));
      for (let k = 1; k < segs; k++) {
        const u = k / segs, a = (1 - u) * (1 - u), b = 2 * u * (1 - u), c = u * u;
        path.push([a * S[0] + b * C[0] + c * E[0], a * S[1] + b * C[1] + c * E[1]]);
      }
    }
    path.push(E);
    edges.push({ key, i, j, n: nrm, len, sag, mid: [M[0] + sag * nrm[0], M[1] + sag * nrm[1]], path });
  }
  return { arcs, edges };
}

/** The outline as one point list: each corner (or its fillet) followed by the stretch after it. */
export function polygonOutline(points: Pt[], rounded: Iterable<number>, bends: Bends, step = 1, closed = true): Pt[] {
  const { arcs, edges } = polygonParts(points, rounded, bends, step, closed);
  const out: Pt[] = [];
  arcs.forEach((arc, i) => {
    out.push(...arc);
    const e = edges[i];
    if (e) out.push(...e.path.slice(1, -1));
  });
  return out;
}

/** Twice the signed area (shoelace, image coordinates). Positive: the left normal points outward. */
export function orientation(points: Pt[]): number {
  let a = 0;
  for (let i = 0; i < points.length; i++) {
    const [x0, y0] = points[i], [x1, y1] = points[(i + 1) % points.length];
    a += x0 * y1 - x1 * y0;
  }
  return a;
}

/** The sign that makes a bend bow away from the shape (left of the drawing direction below 3 corners). */
export function outwardSign(points: Pt[]): 1 | -1 {
  return points.length >= 3 && orientation(points) < 0 ? -1 : 1;
}

/** Distance from p to a polyline. */
export function distToPath(p: Pt, path: Pt[]): number {
  let best = Infinity;
  for (let k = 1; k < path.length; k++) {
    const [ax, ay] = path[k - 1], [bx, by] = path[k];
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(p[0] - ax - t * dx, p[1] - ay - t * dy));
  }
  return best;
}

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
