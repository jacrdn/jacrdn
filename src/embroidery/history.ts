// Undo/redo for the Edit step, kept small for iPhone memory.
// - Alpha-only edits (delete / keep only) store run-length-encoded alpha for the
//   affected bounding box: usually a few KB, even on a 2048 px image.
// - Geometry edits (crop) store PNG-compressed snapshots as Blobs.
import { blobToImageData, imageDataToBlob } from "./imageio";

export const HISTORY_LIMIT = 40;

interface Rle {
  values: Uint8Array;
  counts: Uint32Array;
}

function rleEncode(a: Uint8Array): Rle {
  const values: number[] = [];
  const counts: number[] = [];
  let i = 0;
  while (i < a.length) {
    const v = a[i];
    let j = i + 1;
    while (j < a.length && a[j] === v) j++;
    values.push(v);
    counts.push(j - i);
    i = j;
  }
  return { values: Uint8Array.from(values), counts: Uint32Array.from(counts) };
}

function rleDecode(r: Rle, len: number): Uint8Array {
  const out = new Uint8Array(len);
  let p = 0;
  for (let i = 0; i < r.values.length; i++) {
    out.fill(r.values[i], p, p + r.counts[i]);
    p += r.counts[i];
  }
  return out;
}

export type Box = { x: number; y: number; w: number; h: number };

export function readAlpha(img: ImageData, b: Box): Uint8Array {
  const out = new Uint8Array(b.w * b.h);
  for (let y = 0; y < b.h; y++) {
    let q = ((b.y + y) * img.width + b.x) * 4 + 3;
    const row = y * b.w;
    for (let x = 0; x < b.w; x++, q += 4) out[row + x] = img.data[q];
  }
  return out;
}

function writeAlpha(img: ImageData, b: Box, a: Uint8Array) {
  for (let y = 0; y < b.h; y++) {
    let q = ((b.y + y) * img.width + b.x) * 4 + 3;
    const row = y * b.w;
    for (let x = 0; x < b.w; x++, q += 4) img.data[q] = a[row + x];
  }
}

type Entry =
  | { kind: "alpha"; label: string; box: Box; before: Rle; after: Rle }
  | { kind: "full"; label: string; before: Snapshot; after: Snapshot };

/**
 * A full image snapshot: RGB as an opaque PNG (exact, because canvas would otherwise
 * drop the color of fully transparent pixels) plus alpha as RLE.
 */
interface Snapshot {
  rgb: Blob;
  alpha: Rle;
  w: number;
  h: number;
}

async function snapshot(img: ImageData): Promise<Snapshot> {
  const box = { x: 0, y: 0, w: img.width, h: img.height };
  const alpha = rleEncode(readAlpha(img, box));
  const opaque = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
  for (let i = 3; i < opaque.data.length; i += 4) opaque.data[i] = 255;
  return { rgb: await imageDataToBlob(opaque), alpha, w: img.width, h: img.height };
}

async function restore(s: Snapshot): Promise<ImageData> {
  const img = await blobToImageData(s.rgb);
  writeAlpha(img, { x: 0, y: 0, w: s.w, h: s.h }, rleDecode(s.alpha, s.w * s.h));
  return img;
}

export class History {
  private undoStack: Entry[] = [];
  private redoStack: Entry[] = [];

  clear() {
    this.undoStack = [];
    this.redoStack = [];
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }
  get canRedo() {
    return this.redoStack.length > 0;
  }
  get size() {
    return this.undoStack.length;
  }

  private push(e: Entry) {
    this.undoStack.push(e);
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack = [];
  }

  pushAlpha(label: string, box: Box, before: Uint8Array, after: Uint8Array) {
    this.push({ kind: "alpha", label, box, before: rleEncode(before), after: rleEncode(after) });
  }

  async pushFull(label: string, before: ImageData, after: ImageData) {
    const [b, a] = await Promise.all([snapshot(before), snapshot(after)]);
    this.push({ kind: "full", label, before: b, after: a });
  }

  /** Returns the new image (may be the same object, mutated) or null. */
  async undo(img: ImageData): Promise<ImageData | null> {
    const e = this.undoStack.pop();
    if (!e) return null;
    this.redoStack.push(e);
    return this.apply(img, e, "before");
  }

  async redo(img: ImageData): Promise<ImageData | null> {
    const e = this.redoStack.pop();
    if (!e) return null;
    this.undoStack.push(e);
    return this.apply(img, e, "after");
  }

  private async apply(img: ImageData, e: Entry, which: "before" | "after"): Promise<ImageData> {
    if (e.kind === "alpha") {
      writeAlpha(img, e.box, rleDecode(e[which], e.box.w * e.box.h));
      return img;
    }
    return restore(e[which]);
  }
}
