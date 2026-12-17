// Color reduction in Lab, thread grouping, speck cleanup and size analysis.
import { binIndex, ciede2000, getLabLut, rgbToHex, type Lab, type RGB } from "./color";
import { alphaBounds, ctx2d, imageDataToCanvas, makeCanvas } from "./imageio";
import { rankThreads, type Thread } from "./threads";

/** Longest side of the label map (and of the palette image we send). Contract max is 1600. */
export const MAP_MAX = 1200;
export const TRANSPARENT = 255;

export interface Cluster {
  lab: Lab;
  rgb: RGB;
  count: number;
}

export interface Quantized {
  w: number;
  h: number;
  /** cluster index per pixel, or TRANSPARENT */
  labels: Uint8Array;
  clusters: Cluster[];
  /** auto-chosen color count (for the UI) */
  autoN: number;
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function d2(a: Float32Array, i: number, c: number[]): number {
  const x = a[i * 3] - c[0], y = a[i * 3 + 1] - c[1], z = a[i * 3 + 2] - c[2];
  return x * x + y * y + z * z;
}

/** k-means in Lab with k-means++ seeding; deterministic for a given seed. */
function kmeans(samples: Float32Array, n: number, k: number, seed: number, init?: number[][]): { centers: number[][]; counts: number[] } {
  const rnd = mulberry32(seed);
  let centers: number[][] = init ? init.map((c) => c.slice()) : [];
  if (!init) {
    const first = Math.floor(rnd() * n);
    centers.push([samples[first * 3], samples[first * 3 + 1], samples[first * 3 + 2]]);
    const dist = new Float64Array(n).fill(Infinity);
    while (centers.length < k) {
      const c = centers[centers.length - 1];
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const d = d2(samples, i, c);
        if (d < dist[i]) dist[i] = d;
        sum += dist[i];
      }
      if (sum === 0) break;
      let r = rnd() * sum;
      let pick = 0;
      for (let i = 0; i < n; i++) {
        r -= dist[i];
        if (r <= 0) { pick = i; break; }
      }
      centers.push([samples[pick * 3], samples[pick * 3 + 1], samples[pick * 3 + 2]]);
    }
  }
  const assign = new Int32Array(n);
  let counts: number[] = [];
  for (let iter = 0; iter < 16; iter++) {
    const sums = centers.map(() => [0, 0, 0]);
    counts = centers.map(() => 0);
    let moved = 0;
    for (let i = 0; i < n; i++) {
      let best = 0, bd = Infinity;
      for (let c = 0; c < centers.length; c++) {
        const d = d2(samples, i, centers[c]);
        if (d < bd) { bd = d; best = c; }
      }
      if (assign[i] !== best) moved++;
      assign[i] = best;
      sums[best][0] += samples[i * 3];
      sums[best][1] += samples[i * 3 + 1];
      sums[best][2] += samples[i * 3 + 2];
      counts[best]++;
    }
    centers = centers.map((c, j) => (counts[j] ? sums[j].map((s) => s / counts[j]) : c));
    if (iter > 0 && moved < n * 0.001) break;
  }
  const keep = centers.map((_, j) => j).filter((j) => counts[j] > 0);
  return { centers: keep.map((j) => centers[j]), counts: keep.map((j) => counts[j]) };
}

/** Merge near-identical and tiny clusters; returns the reduced center list. */
function autoReduce(centers: number[][], counts: number[], total: number): number[][] {
  const cs = centers.map((c, i) => ({ c: c.slice(), n: counts[i] }));
  const merge = (a: number, b: number) => {
    const A = cs[a], B = cs[b];
    const n = A.n + B.n;
    A.c = A.c.map((v, i) => (v * A.n + B.c[i] * B.n) / n);
    A.n = n;
    cs.splice(b, 1);
  };
  for (;;) {
    let best = -1, bj = -1, bd = Infinity;
    for (let i = 0; i < cs.length; i++)
      for (let j = i + 1; j < cs.length; j++) {
        const d = ciede2000(cs[i].c as Lab, cs[j].c as Lab);
        if (d < bd) { bd = d; best = i; bj = j; }
      }
    if (best < 0) break;
    const tiny = cs.findIndex((x) => x.n < total * 0.004);
    if (bd < 9) merge(best, bj);
    else if (tiny >= 0 && cs.length > 1) {
      let nj = -1, nd = Infinity;
      cs.forEach((x, j) => {
        if (j === tiny) return;
        const d = ciede2000(cs[tiny].c as Lab, x.c as Lab);
        if (d < nd) { nd = d; nj = j; }
      });
      merge(Math.min(tiny, nj), Math.max(tiny, nj));
    } else break;
  }
  return cs.map((x) => x.c);
}

/** Crop to the visible content and scale to the label-map size. */
export function prepareMapImage(img: ImageData, max = MAP_MAX): ImageData | null {
  const b = alphaBounds(img);
  if (!b) return null;
  const s = Math.min(1, max / Math.max(b.w, b.h));
  const c = makeCanvas(b.w * s, b.h * s);
  const ctx = ctx2d(c, true);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(imageDataToCanvas(img), b.x, b.y, b.w, b.h, 0, 0, c.width, c.height);
  return ctx.getImageData(0, 0, c.width, c.height);
}

export function quantize(src: ImageData, n: number | null, seed = 7): Quantized {
  const { width: w, height: h, data } = src;
  const lut = getLabLut();
  const all = new Int32Array(w * h);
  let nOpaque = 0;
  for (let p = 0; p < w * h; p++) if (data[p * 4 + 3] >= 128) all[nOpaque++] = p;
  const opaque = all.subarray(0, nOpaque);
  const labels = new Uint8Array(w * h).fill(TRANSPARENT);
  if (!opaque.length) return { w, h, labels, clusters: [], autoN: 0 };

  const rnd = mulberry32(seed);
  const maxSamples = 30000;
  const step = Math.max(1, opaque.length / maxSamples);
  const ns = Math.min(opaque.length, maxSamples);
  const samples = new Float32Array(ns * 3);
  for (let i = 0; i < ns; i++) {
    const p = opaque[Math.min(opaque.length - 1, Math.floor(i * step + rnd() * step))];
    const bin = binIndex(data[p * 4], data[p * 4 + 1], data[p * 4 + 2]);
    samples[i * 3] = lut[bin * 3];
    samples[i * 3 + 1] = lut[bin * 3 + 1];
    samples[i * 3 + 2] = lut[bin * 3 + 2];
  }

  const big = kmeans(samples, ns, Math.min(8, ns), seed);
  const reduced = autoReduce(big.centers, big.counts, ns);
  const autoN = Math.max(1, Math.min(8, reduced.length));
  const k = n == null ? autoN : Math.max(1, Math.min(12, n));
  const final = n == null ? kmeans(samples, ns, reduced.length, seed, reduced) : kmeans(samples, ns, Math.min(k, ns), seed + k);
  const centers = final.centers;

  // Assign every pixel (cached per 6-bit bin).
  const binAssign = new Int16Array(262144).fill(-1);
  const sums = centers.map(() => [0, 0, 0, 0]);
  for (const p of opaque) {
    const r = data[p * 4], g = data[p * 4 + 1], b = data[p * 4 + 2];
    const bin = binIndex(r, g, b);
    let a = binAssign[bin];
    if (a < 0) {
      let bd = Infinity;
      for (let c = 0; c < centers.length; c++) {
        const x = lut[bin * 3] - centers[c][0], y = lut[bin * 3 + 1] - centers[c][1], z = lut[bin * 3 + 2] - centers[c][2];
        const d = x * x + y * y + z * z;
        if (d < bd) { bd = d; a = c; }
      }
      binAssign[bin] = a;
    }
    labels[p] = a;
    const s = sums[a];
    s[0] += r; s[1] += g; s[2] += b; s[3]++;
  }
  const clusters: Cluster[] = centers.map((c, i) => ({
    lab: [c[0], c[1], c[2]],
    rgb: sums[i][3] ? [sums[i][0] / sums[i][3], sums[i][1] / sums[i][3], sums[i][2] / sums[i][3]] : [0, 0, 0],
    count: sums[i][3],
  }));
  return { w, h, labels, clusters, autoN };
}

// ---------------- Thread groups ----------------

export type PaletteOp =
  | { type: "merge"; clusters: number[] }
  | { type: "thread"; clusters: number[]; catalog: string }
  | { type: "skip"; clusters: number[]; skip: boolean };

export interface Group {
  /** stable id: sorted cluster indices */
  key: string;
  clusters: number[];
  catalog: string;
  name: string;
  hex: string;
  skip: boolean;
  /** pixel count before speck cleanup */
  count: number;
  /** representative original color */
  sourceHex: string;
}

export function buildGroups(q: Quantized, threads: Thread[], ops: PaletteOp[], autoMerge: number): Group[] {
  if (!threads.length || !q.clusters.length) return [];
  const byCat = new Map(threads.map((t) => [t.catalog, t]));
  type G = { clusters: number[]; catalog: string; skip: boolean };
  // Initial: biggest clusters pick first; later ones prefer an unused thread if it is nearly as close.
  const order = q.clusters.map((_, i) => i).filter((i) => q.clusters[i].count > 0).sort((a, b) => q.clusters[b].count - q.clusters[a].count);
  const used = new Set<string>();
  let gs: G[] = [];
  for (const ci of order) {
    const ranked = rankThreads(q.clusters[ci].lab, threads);
    const nearest = ranked[0];
    const unused = ranked.find((r) => !used.has(r.thread.catalog));
    const pick = unused && unused.de <= nearest.de + 8 ? unused.thread : nearest.thread;
    used.add(pick.catalog);
    const existing = gs.find((g) => g.catalog === pick.catalog);
    if (existing) existing.clusters.push(ci);
    else gs.push({ clusters: [ci], catalog: pick.catalog, skip: false });
  }
  const countOf = (g: G) => g.clusters.reduce((s, c) => s + q.clusters[c].count, 0);
  const unify = () => {
    const out: G[] = [];
    for (const g of gs) {
      const same = out.find((o) => o.catalog === g.catalog && o.skip === g.skip);
      if (same) same.clusters.push(...g.clusters);
      else out.push(g);
    }
    gs = out;
  };
  for (const op of ops) {
    const hit = gs.filter((g) => g.clusters.some((c) => op.clusters.includes(c)));
    if (!hit.length) continue;
    if (op.type === "merge" && hit.length > 1) {
      const biggest = hit.reduce((a, b) => (countOf(a) >= countOf(b) ? a : b));
      const merged: G = { clusters: hit.flatMap((g) => g.clusters), catalog: biggest.catalog, skip: hit.every((g) => g.skip) };
      gs = gs.filter((g) => !hit.includes(g)).concat(merged);
    } else if (op.type === "thread" && byCat.has(op.catalog)) {
      hit.forEach((g) => (g.catalog = op.catalog));
    } else if (op.type === "skip") {
      hit.forEach((g) => (g.skip = op.skip));
    }
    unify();
  }
  if (autoMerge > 0) {
    for (;;) {
      let bi = -1, bj = -1, bd = Infinity;
      for (let i = 0; i < gs.length; i++)
        for (let j = i + 1; j < gs.length; j++) {
          if (gs[i].skip || gs[j].skip) continue;
          const d = ciede2000(byCat.get(gs[i].catalog)!.lab, byCat.get(gs[j].catalog)!.lab);
          if (d < bd) { bd = d; bi = i; bj = j; }
        }
      if (bi < 0 || bd > autoMerge) break;
      const [a, b] = [gs[bi], gs[bj]];
      const keep = countOf(a) >= countOf(b) ? a : b;
      gs = gs.filter((g) => g !== a && g !== b).concat({ clusters: [...a.clusters, ...b.clusters], catalog: keep.catalog, skip: false });
    }
  }
  return gs
    .map((g) => {
      const t = byCat.get(g.catalog)!;
      const clusters = g.clusters.slice().sort((a, b) => a - b);
      const count = countOf(g);
      const rgb = clusters.reduce(
        (s, c) => s.map((v, i) => v + q.clusters[c].rgb[i] * q.clusters[c].count) as RGB,
        [0, 0, 0] as RGB,
      );
      return {
        key: clusters.join("-"),
        clusters,
        catalog: t.catalog,
        name: t.name,
        hex: t.hex.toLowerCase(),
        skip: g.skip,
        count,
        sourceHex: count ? rgbToHex(rgb[0] / count, rgb[1] / count, rgb[2] / count) : t.hex,
      };
    })
    .sort((a, b) => b.count - a.count);
}

/** Group index per pixel (TRANSPARENT for background and "don't stitch" colors). */
export function groupMap(q: Quantized, groups: Group[]): Uint8Array {
  const lookup = new Uint8Array(256).fill(TRANSPARENT);
  groups.forEach((g, gi) => g.clusters.forEach((c) => (lookup[c] = g.skip ? TRANSPARENT : gi)));
  const out = new Uint8Array(q.labels.length);
  for (let i = 0; i < out.length; i++) out[i] = lookup[q.labels[i]];
  return out;
}

/**
 * Remove stitched specks smaller than minPx pixels: each one takes the most common
 * neighboring label (which may be transparent). Returns the cleaned map and a mask
 * of the pixels that changed.
 */
export function despeckle(map: Uint8Array, w: number, h: number, minPx: number): { map: Uint8Array; removed: Uint8Array; count: number; centers: [number, number][] } {
  const out = map.slice();
  const removed = new Uint8Array(map.length);
  const seen = new Uint8Array(map.length);
  const stack = new Int32Array(map.length);
  const comp = new Int32Array(map.length);
  let count = 0;
  const centers: [number, number][] = [];
  if (minPx < 2) return { map: out, removed, count, centers };
  for (let s = 0; s < map.length; s++) {
    if (seen[s] || map[s] === TRANSPARENT) continue;
    const label = map[s];
    let sp = 0, n = 0;
    stack[sp++] = s;
    seen[s] = 1;
    while (sp) {
      const p = stack[--sp];
      comp[n++] = p;
      const x = p % w;
      if (x > 0 && !seen[p - 1] && map[p - 1] === label) { seen[p - 1] = 1; stack[sp++] = p - 1; }
      if (x < w - 1 && !seen[p + 1] && map[p + 1] === label) { seen[p + 1] = 1; stack[sp++] = p + 1; }
      if (p >= w && !seen[p - w] && map[p - w] === label) { seen[p - w] = 1; stack[sp++] = p - w; }
      if (p < map.length - w && !seen[p + w] && map[p + w] === label) { seen[p + w] = 1; stack[sp++] = p + w; }
    }
    if (n >= minPx) continue;
    const tally = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const p = comp[i];
      const x = p % w;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w];
      for (const q of nb) {
        if (q < 0 || q >= map.length) continue;
        const l = out[q];
        if (l !== label) tally.set(l, (tally.get(l) || 0) + 1);
      }
    }
    let best = TRANSPARENT, bn = -1;
    tally.forEach((v, l) => { if (v > bn) { bn = v; best = l; } });
    let cx = 0, cy = 0;
    for (let i = 0; i < n; i++) {
      out[comp[i]] = best;
      removed[comp[i]] = 1;
      cx += comp[i] % w;
      cy += Math.floor(comp[i] / w);
    }
    centers.push([cx / n + 0.5, cy / n + 0.5]);
    count++;
  }
  return { map: out, removed, count, centers };
}

/**
 * Crop the label map to what will actually be stitched once stray specks are cleaned
 * up, so the chosen size refers to the visible design, not to dust near the edges.
 */
export function trimToContent(q: Quantized, minPx: number): Quantized {
  const clean = despeckle(q.labels, q.w, q.h, minPx).map;
  let x0 = q.w, y0 = q.h, x1 = -1, y1 = -1;
  for (let y = 0; y < q.h; y++)
    for (let x = 0; x < q.w; x++)
      if (clean[y * q.w + x] !== TRANSPARENT) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  if (x1 < 0 || (x0 === 0 && y0 === 0 && x1 === q.w - 1 && y1 === q.h - 1)) return q;
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const labels = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) labels.set(q.labels.subarray((y0 + y) * q.w + x0, (y0 + y) * q.w + x0 + w), y * w);
  const counts = q.clusters.map(() => 0);
  for (let i = 0; i < labels.length; i++) if (labels[i] !== TRANSPARENT) counts[labels[i]]++;
  return { ...q, w, h, labels, clusters: q.clusters.map((c, i) => ({ ...c, count: counts[i] })) };
}

export function groupAreas(map: Uint8Array, nGroups: number): number[] {
  const a = new Array(nGroups).fill(0);
  for (let i = 0; i < map.length; i++) if (map[i] !== TRANSPARENT) a[map[i]]++;
  return a;
}

// ---------------- Estimates and size checks ----------------

/** Rough stitch count: ~2.8 stitches/mm² for fill, plus underlay/travel overhead. */
export function estimateStitches(areaMm2: number, colors: number): number {
  return Math.round(areaMm2 * 2.8 * 1.15 + colors * 60);
}

/** Rough sewing time on an SE700 (~400 stitches/min average) plus ~1 min per thread change. */
export function estimateMinutes(stitches: number, colors: number): number {
  return Math.max(1, Math.round(stitches / 400 + Math.max(0, colors - 1) * 1));
}

/**
 * Area (mm²) of stitched parts narrower than ~1 mm at the given scale, found with a
 * morphological opening on a 5 px/mm resample of the map.
 */
export function thinDetailArea(map: Uint8Array, w: number, h: number, mmPerPx: number): number {
  const q = 5; // px per mm
  const sw = Math.max(1, Math.round(w * mmPerPx * q));
  const sh = Math.max(1, Math.round(h * mmPerPx * q));
  if (sw * sh > 4_000_000) return 0;
  const small = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    const sy = Math.min(h - 1, Math.floor(((y + 0.5) / sh) * h));
    for (let x = 0; x < sw; x++) {
      const sx = Math.min(w - 1, Math.floor(((x + 0.5) / sw) * w));
      small[y * sw + x] = map[sy * w + sx];
    }
  }
  const labels = new Set<number>();
  small.forEach((v) => v !== TRANSPARENT && labels.add(v));
  const r = 2; // 5x5 square = 1 mm
  let thin = 0;
  const tmp = new Uint8Array(sw * sh);
  const er = new Uint8Array(sw * sh);
  const op = new Uint8Array(sw * sh);
  labels.forEach((L) => {
    // erosion (separable min), then dilation (separable max)
    for (let y = 0; y < sh; y++)
      for (let x = 0; x < sw; x++) {
        let v = 1;
        for (let k = -r; k <= r && v; k++) {
          const xx = x + k;
          if (xx < 0 || xx >= sw || small[y * sw + xx] !== L) v = 0;
        }
        tmp[y * sw + x] = v;
      }
    for (let y = 0; y < sh; y++)
      for (let x = 0; x < sw; x++) {
        let v = 1;
        for (let k = -r; k <= r && v; k++) {
          const yy = y + k;
          if (yy < 0 || yy >= sh || !tmp[yy * sw + x]) v = 0;
        }
        er[y * sw + x] = v;
      }
    for (let y = 0; y < sh; y++)
      for (let x = 0; x < sw; x++) {
        let v = 0;
        for (let k = -r; k <= r && !v; k++) {
          const xx = x + k;
          if (xx >= 0 && xx < sw && er[y * sw + xx]) v = 1;
        }
        tmp[y * sw + x] = v;
      }
    for (let y = 0; y < sh; y++)
      for (let x = 0; x < sw; x++) {
        let v = 0;
        for (let k = -r; k <= r && !v; k++) {
          const yy = y + k;
          if (yy >= 0 && yy < sh && tmp[yy * sw + x]) v = 1;
        }
        op[y * sw + x] = v;
      }
    for (let i = 0; i < small.length; i++) if (small[i] === L && !op[i]) thin++;
  });
  return thin / (q * q);
}

/** Up to ~3000 boundary points of the stitched area, normalized to -0.5..0.5. */
export function outlinePoints(map: Uint8Array, w: number, h: number): [number, number][] {
  const pts: [number, number][] = [];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (map[p] === TRANSPARENT) continue;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || map[p - 1] === TRANSPARENT || map[p + 1] === TRANSPARENT || map[p - w] === TRANSPARENT || map[p + w] === TRANSPARENT) {
        // pixel corners, so extents are exact
        pts.push([x / w - 0.5, y / h - 0.5], [(x + 1) / w - 0.5, (y + 1) / h - 0.5], [(x + 1) / w - 0.5, y / h - 0.5], [x / w - 0.5, (y + 1) / h - 0.5]);
      }
    }
  if (pts.length <= 3000) return pts;
  const step = pts.length / 3000;
  const out: [number, number][] = [];
  for (let i = 0; i < 3000; i++) out.push(pts[Math.floor(i * step)]);
  // always keep the true extremes
  const ext = [0, 1].flatMap((axis) => [
    pts.reduce((a, b) => (b[axis] < a[axis] ? b : a)),
    pts.reduce((a, b) => (b[axis] > a[axis] ? b : a)),
  ]);
  return out.concat(ext);
}

/** Render the map with flat thread colors (exact palette colors, alpha 0/255). */
export function renderFlat(map: Uint8Array, w: number, h: number, groups: Group[]): ImageData {
  const img = new ImageData(w, h);
  const cols = groups.map((g) => {
    const n = parseInt(g.hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  });
  for (let i = 0; i < map.length; i++) {
    const g = map[i];
    if (g === TRANSPARENT) continue;
    const c = cols[g];
    img.data[i * 4] = c[0];
    img.data[i * 4 + 1] = c[1];
    img.data[i * 4 + 2] = c[2];
    img.data[i * 4 + 3] = 255;
  }
  return img;
}
