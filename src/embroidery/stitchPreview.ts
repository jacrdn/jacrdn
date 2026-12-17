// Simulated-stitch rendering: thread-like strokes per color region, so the preview
// reads as embroidery instead of pixels.
import { shade } from "./color";
import { ctx2d, makeCanvas } from "./imageio";
import { TRANSPARENT, type Group } from "./quantize";

export const FILL_ANGLES = [45, -45, 0, 90, 30, -60, 15, -30, 60, -15, 75, -75];

function maskCanvas(map: Uint8Array, w: number, h: number, g: number): HTMLCanvasElement {
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < map.length; i++) if (map[i] === g) img.data[i * 4 + 3] = 255;
  ctx.putImageData(img, 0, 0);
  return c;
}

export interface PreviewOpts {
  mode: "stitches" | "flat";
  /** device pixels per mm at the drawn size, for realistic thread spacing */
  pxPerMm: number;
}

/** Draw the design into ctx at (dx, dy, dw, dh) in device pixels. */
export function drawDesign(
  ctx: CanvasRenderingContext2D,
  map: Uint8Array,
  w: number,
  h: number,
  groups: Group[],
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  opts: PreviewOpts,
) {
  const W = Math.max(1, Math.ceil(dw));
  const H = Math.max(1, Math.ceil(dh));
  groups.forEach((g, gi) => {
    if (g.skip) return;
    const mask = maskCanvas(map, w, h, gi);
    const layer = makeCanvas(W, H);
    const lc = ctx2d(layer);
    lc.imageSmoothingEnabled = opts.mode === "stitches";
    lc.drawImage(mask, 0, 0, W, H);
    lc.globalCompositeOperation = "source-in";
    if (opts.mode === "flat") {
      lc.fillStyle = g.hex;
      lc.fillRect(0, 0, W, H);
    } else {
      lc.fillStyle = shade(g.hex, -0.35);
      lc.fillRect(0, 0, W, H);
      lc.globalCompositeOperation = "source-atop";
      const s = Math.max(2.2, 0.42 * opts.pxPerMm); // row spacing
      const L = Math.max(9, 3.5 * opts.pxPerMm); // stitch length
      const angle = (FILL_ANGLES[gi % FILL_ANGLES.length] * Math.PI) / 180;
      const D = Math.hypot(W, H) / 2 + L;
      const path = new Path2D();
      let row = 0;
      for (let y = -D; y <= D; y += s, row++) {
        const off = ((row * 0.37) % 1) * L;
        for (let x = -D - off; x < D; x += L) {
          path.moveTo(x + 0.6, y);
          path.lineTo(x + L - 0.6, y);
        }
      }
      lc.save();
      lc.translate(W / 2, H / 2);
      lc.rotate(angle);
      lc.lineCap = "round";
      lc.strokeStyle = g.hex;
      lc.lineWidth = s * 0.8;
      lc.stroke(path);
      lc.translate(0, -s * 0.18);
      lc.strokeStyle = shade(g.hex, 0.38);
      lc.globalAlpha = 0.55;
      lc.lineWidth = Math.max(0.6, s * 0.22);
      lc.stroke(path);
      lc.restore();
    }
    ctx.save();
    if (opts.mode === "stitches") {
      ctx.shadowColor = "rgba(0,0,0,0.28)";
      ctx.shadowBlur = Math.max(1, opts.pxPerMm * 0.3);
      ctx.shadowOffsetY = Math.max(0.5, opts.pxPerMm * 0.12);
    }
    ctx.drawImage(layer, dx, dy, dw, dh);
    ctx.restore();
  });
}

/** Magenta overlay of removed specks. */
export function removedOverlay(removed: Uint8Array, w: number, h: number): HTMLCanvasElement {
  const c = makeCanvas(w, h);
  const ctx = ctx2d(c);
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < removed.length; i++)
    if (removed[i]) {
      img.data[i * 4] = 236;
      img.data[i * 4 + 1] = 0;
      img.data[i * 4 + 2] = 140;
      img.data[i * 4 + 3] = 255;
    }
  ctx.putImageData(img, 0, 0);
  return c;
}

export { TRANSPARENT };
