// Image loading, encoding and canvas helpers.

/** Longest side of the working image, to keep iPhone memory in check. */
export const WORK_MAX = 2048;

export function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

export function ctx2d(c: HTMLCanvasElement, willRead = false): CanvasRenderingContext2D {
  const ctx = c.getContext("2d", willRead ? { willReadFrequently: true } : undefined);
  if (!ctx) throw new Error("Canvas is not available");
  return ctx;
}

function isHeic(file: Blob & { name?: string }): boolean {
  return /hei[cf]/i.test(file.type) || /\.(heic|heif)$/i.test(file.name || "");
}

function isSvg(file: Blob & { name?: string }): boolean {
  return /svg/i.test(file.type) || /\.svg$/i.test(file.name || "");
}

function loadImgElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("decode"));
    img.src = url;
  });
}

/** Draw any image source into ImageData no larger than `max` on its long side. */
export function rasterize(src: CanvasImageSource, w: number, h: number, max = WORK_MAX): ImageData {
  const s = Math.min(1, max / Math.max(w, h));
  const c = makeCanvas(w * s, h * s);
  const ctx = ctx2d(c, true);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return ctx.getImageData(0, 0, c.width, c.height);
}

/**
 * Decode a user file (JPG, PNG, WebP, GIF, SVG, HEIC where the browser supports it).
 * iPhone Safari converts HEIC from Photos to JPEG on its own, and Safari 17+ decodes
 * HEIC natively; other browsers get a friendly error.
 */
export async function decodeFile(file: Blob & { name?: string }): Promise<ImageData> {
  const url = URL.createObjectURL(file);
  try {
    let img: HTMLImageElement;
    try {
      img = await loadImgElement(url);
    } catch {
      if (isHeic(file)) {
        throw new Error(
          "This browser can't open HEIC photos. Use Safari, or pick the photo from the Photos library so the iPhone converts it.",
        );
      }
      throw new Error("That file isn't an image this browser can open. Try a JPG or PNG.");
    }
    let w = img.naturalWidth;
    let h = img.naturalHeight;
    if (isSvg(file) || !w || !h) {
      // SVGs may have no intrinsic size: render them large and crisp.
      const ar = w && h ? w / h : 1;
      w = ar >= 1 ? 1600 : 1600 * ar;
      h = ar >= 1 ? 1600 / ar : 1600;
    }
    return rasterize(img, w, h);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function decodeUrl(url: string): Promise<ImageData> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Couldn't load the image (${res.status})`);
  const blob = await res.blob();
  return decodeFile(Object.assign(blob, { name: url.split("?")[0] }));
}

export function imageDataToCanvas(data: ImageData): HTMLCanvasElement {
  const c = makeCanvas(data.width, data.height);
  ctx2d(c).putImageData(data, 0, 0);
  return c;
}

export function canvasToBlob(c: HTMLCanvasElement, type = "image/png"): Promise<Blob> {
  return new Promise((resolve, reject) => {
    c.toBlob((b) => (b ? resolve(b) : reject(new Error("encode"))), type);
  });
}

export function imageDataToBlob(data: ImageData): Promise<Blob> {
  return canvasToBlob(imageDataToCanvas(data));
}

export async function blobToImageData(blob: Blob): Promise<ImageData> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImgElement(url);
    const c = makeCanvas(img.naturalWidth, img.naturalHeight);
    const ctx = ctx2d(c, true);
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, c.width, c.height);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) {
    s += String.fromCharCode.apply(null, Array.from(buf.subarray(i, i + chunk)));
  }
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function cloneImageData(d: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(d.data), d.width, d.height);
}

export function cropImageData(d: ImageData, x: number, y: number, w: number, h: number): ImageData {
  const out = new ImageData(w, h);
  for (let row = 0; row < h; row++) {
    const src = ((y + row) * d.width + x) * 4;
    out.data.set(d.data.subarray(src, src + w * 4), row * w * 4);
  }
  return out;
}

/** Bounding box of pixels with alpha >= 128, or null if fully transparent. */
export function alphaBounds(d: ImageData): { x: number; y: number; w: number; h: number } | null {
  const { width: W, height: H, data } = d;
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) {
    let rowHas = false;
    const base = y * W * 4;
    for (let x = 0; x < W; x++) {
      if (data[base + x * 4 + 3] >= 128) {
        rowHas = true;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
      }
    }
    if (rowHas) {
      if (y < y0) y0 = y;
      y1 = y;
    }
  }
  if (x1 < 0) return null;
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}
