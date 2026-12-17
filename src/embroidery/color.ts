// Color science helpers: sRGB <-> CIE Lab (D65) and CIEDE2000.

export type Lab = [number, number, number];
export type RGB = [number, number, number];

function srgbToLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function labF(t: number): number {
  return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
}

export function rgbToLab(r: number, g: number, b: number): Lab {
  const R = srgbToLinear(r);
  const G = srgbToLinear(g);
  const B = srgbToLinear(b);
  const x = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
  const y = 0.2126729 * R + 0.7151522 * G + 0.072175 * B;
  const z = (0.0193339 * R + 0.119192 * G + 0.9503041 * B) / 1.08883;
  const fx = labF(x);
  const fy = labF(y);
  const fz = labF(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function hexToRgb(hex: string): RGB {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(r: number, g: number, b: number): string {
  return "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
}

export function hexToLab(hex: string): Lab {
  const [r, g, b] = hexToRgb(hex);
  return rgbToLab(r, g, b);
}

const DEG = Math.PI / 180;

/** CIEDE2000 color difference (Sharma et al. 2005). */
export function ciede2000(l1: Lab, l2: Lab): number {
  const [L1, a1, b1] = l1;
  const [L2, a2, b2] = l2;
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const Cbar7 = Math.pow(Cbar, 7);
  const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + 6103515625))); // 25^7
  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);
  const h1p = C1p === 0 ? 0 : (Math.atan2(b1, a1p) / DEG + 360) % 360;
  const h2p = C2p === 0 ? 0 : (Math.atan2(b2, a2p) / DEG + 360) % 360;
  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    dhp = h2p - h1p;
    if (dhp > 180) dhp -= 360;
    else if (dhp < -180) dhp += 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp * DEG) / 2);
  const Lbarp = (L1 + L2) / 2;
  const Cbarp = (C1p + C2p) / 2;
  let hbarp = h1p + h2p;
  if (C1p * C2p !== 0) {
    if (Math.abs(h1p - h2p) > 180) hbarp = h1p + h2p < 360 ? (h1p + h2p + 360) / 2 : (h1p + h2p - 360) / 2;
    else hbarp = (h1p + h2p) / 2;
  }
  const T =
    1 -
    0.17 * Math.cos((hbarp - 30) * DEG) +
    0.24 * Math.cos(2 * hbarp * DEG) +
    0.32 * Math.cos((3 * hbarp + 6) * DEG) -
    0.2 * Math.cos((4 * hbarp - 63) * DEG);
  const dTheta = 30 * Math.exp(-Math.pow((hbarp - 275) / 25, 2));
  const Cbarp7 = Math.pow(Cbarp, 7);
  const Rc = 2 * Math.sqrt(Cbarp7 / (Cbarp7 + 6103515625));
  const Lb50 = (Lbarp - 50) * (Lbarp - 50);
  const Sl = 1 + (0.015 * Lb50) / Math.sqrt(20 + Lb50);
  const Sc = 1 + 0.045 * Cbarp;
  const Sh = 1 + 0.015 * Cbarp * T;
  const Rt = -Math.sin(2 * dTheta * DEG) * Rc;
  const tl = dLp / Sl;
  const tc = dCp / Sc;
  const th = dHp / Sh;
  return Math.sqrt(tl * tl + tc * tc + th * th + Rt * tc * th);
}

// ---- 6-bit-per-channel Lab lookup table (262,144 bins) for fast per-pixel work ----

let labLut: Float32Array | null = null;

export function binIndex(r: number, g: number, b: number): number {
  return ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
}

function binCenter(i: number): RGB {
  return [(((i >> 12) & 63) << 2) + 2, (((i >> 6) & 63) << 2) + 2, ((i & 63) << 2) + 2];
}

/** Lab for every 6-bit RGB bin, built on first use (~3 MB). */
export function getLabLut(): Float32Array {
  if (labLut) return labLut;
  const lut = new Float32Array(262144 * 3);
  for (let i = 0; i < 262144; i++) {
    const [r, g, b] = binCenter(i);
    const lab = rgbToLab(r, g, b);
    lut[i * 3] = lab[0];
    lut[i * 3 + 1] = lab[1];
    lut[i * 3 + 2] = lab[2];
  }
  labLut = lut;
  return lut;
}

/**
 * Lazily evaluated CIEDE2000 distance from a target color to every 6-bit bin.
 * Only bins that are actually looked up get computed.
 */
export function makeDistanceLookup(target: Lab): (bin: number) => number {
  const cache = new Float32Array(262144).fill(-1);
  const lut = getLabLut();
  return (bin: number) => {
    let d = cache[bin];
    if (d < 0) {
      d = ciede2000(target, [lut[bin * 3], lut[bin * 3 + 1], lut[bin * 3 + 2]]);
      cache[bin] = d;
    }
    return d;
  };
}

/** Readable text color (black or white) for a swatch background. */
export function textOn(hex: string): string {
  const [L] = hexToLab(hex);
  return L > 60 ? "#111" : "#fff";
}

/** Lighten (amt>0) or darken (amt<0) a hex color, amt in -1..1. */
export function shade(hex: string, amt: number): string {
  const [r, g, b] = hexToRgb(hex);
  const f = (c: number) => (amt >= 0 ? c + (255 - c) * amt : c * (1 + amt));
  return rgbToHex(f(r), f(g), f(b));
}
