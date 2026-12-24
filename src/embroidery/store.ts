// Embroidery Studio state + actions. Heavy data (pixels, masks) lives here, outside
// React; components subscribe to a version counter.
import { ApiError, checkSession, digitizeImage, isMock, login, setMockThreadNames, type EngineResult } from "./api";
import { buildPaletteRequest } from "./exportImage";
import { History, readAlpha, type Box } from "./history";
import {
  alphaBounds,
  base64ToBytes,
  blobToImageData,
  cloneImageData,
  cropImageData,
  decodeFile,
  decodeUrl,
  imageDataToBlob,
  imageDataToCanvas,
} from "./imageio";
import { clearProject, loadProject, saveProject } from "./persist";
import {
  buildGroups,
  despeckle,
  estimateMinutes,
  estimateStitches,
  groupAreas,
  groupMap,
  outlinePoints,
  prepareMapImage,
  quantize,
  renderFlat,
  thinDetailArea,
  trimToContent,
  type Group,
  type PaletteOp,
  type Quantized,
} from "./quantize";
import {
  colorSelect,
  combine,
  countSelected,
  invert,
  maskBounds,
  rasterizeShape,
  type Mask,
  type SelectMode,
  type Shape,
} from "./selection";
import { loadThreads, type Thread } from "./threads";

export type Step = "edit" | "threads" | "size" | "export";
export const STEPS: { id: Step; label: string }[] = [
  { id: "edit", label: "Edit" },
  { id: "threads", label: "Threads" },
  { id: "size", label: "Size" },
  { id: "export", label: "Export" },
];
export type Tool = "move" | "rect" | "ellipse" | "lasso" | "polygon" | "color" | "crop";
export type Preset = "standard" | "light" | "dense";

export const HOOP_MM = 100;
export const MIN_AREA_MM2 = 1.5;
export const STITCH_WARN = 20000;

export interface SizeState {
  width_mm: number;
  height_mm: number;
  center: [number, number];
  rotation: number;
  mirror: boolean;
  lockAspect: boolean;
  unit: "mm" | "in";
  grid: boolean;
  snap: boolean;
}

export interface ThreadSettings {
  n: number | null;
  ops: PaletteOp[];
  autoMerge: number;
  despeckle: boolean;
  showRemoved: boolean;
  previewMode: "stitches" | "flat";
}

export interface SizeWarning {
  code: string;
  message: string;
  level: "error" | "warn";
}

type Listener = () => void;

function slug(s: string): string {
  return (
    s
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "design"
  );
}

export class Studio {
  version = 0;
  private listeners = new Set<Listener>();

  // general
  step: Step = "edit";
  name = "design";
  busy: string | null = null;
  toast: string | null = null;
  threadsList: Thread[] = [];

  // edit
  image: ImageData | null = null;
  imageCanvas: HTMLCanvasElement | null = null;
  imageVersion = 0;
  selection: Mask | null = null;
  limit: Mask | null = null;
  tool: Tool = "move";
  selectMode: SelectMode = "new";
  /** Mode forced by a held modifier key (Shift = add, Option/Alt = subtract); desktop feedback only. */
  heldMode: SelectMode | null = null;
  tolerance = 14;
  contiguous = true;
  cropSquare = false;
  cropRect: Box | null = null;
  history = new History();
  /** bumped to ask the editor view to fit the image */
  fitToken = 0;
  view = { scale: 1, tx: 0, ty: 0, width: 0, height: 0 };

  // threads
  ts: ThreadSettings = { n: null, ops: [], autoMerge: 0, despeckle: true, showRemoved: false, previewMode: "stitches" };
  selectedGroups: string[] = [];
  q: Quantized | null = null;
  private qKey = "";
  private mapImg: ImageData | null = null;
  private mapImgVersion = -1;
  groups: Group[] = [];
  map: Uint8Array | null = null;
  removed: Uint8Array | null = null;
  speckCenters: [number, number][] = [];
  areasPx: number[] = [];
  outline: [number, number][] = [];
  flatCanvas: HTMLCanvasElement | null = null;
  derivedVersion = 0;
  thinMm2 = 0;

  // size
  size: SizeState = {
    width_mm: 80,
    height_mm: 80,
    center: [0, 0],
    rotation: 0,
    mirror: false,
    lockAspect: true,
    unit: "mm",
    grid: true,
    snap: true,
  };

  // export
  preset: Preset = "standard";
  result: EngineResult | null = null;
  resultKey = "";
  converting = false;
  convertError: string | null = null;
  /** Password is asked once, up front: "checking" until /session answers, then "locked" or "open". */
  auth: "checking" | "locked" | "open" = "checking";
  get needPassword() {
    return this.auth === "locked";
  }
  private pendingConvert: ((r: EngineResult | null) => void)[] = [];

  // ---------------- subscription ----------------
  subscribe = (l: Listener) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  getVersion = () => this.version;
  emit() {
    this.version++;
    this.listeners.forEach((l) => l());
    this.scheduleSave();
  }

  showToast(msg: string) {
    this.toast = msg;
    this.emit();
    const v = msg;
    setTimeout(() => {
      if (this.toast === v) {
        this.toast = null;
        this.emit();
      }
    }, 3500);
  }

  private async withBusy<T>(msg: string, fn: () => Promise<T> | T): Promise<T> {
    this.busy = msg;
    this.emit();
    await new Promise((r) => setTimeout(r, 30)); // let the spinner paint
    try {
      return await fn();
    } finally {
      this.busy = null;
      this.emit();
    }
  }

  // ---------------- init / persistence ----------------
  async init() {
    void checkSession().then((r) => {
      this.auth = r === "needed" ? "locked" : "open";
      this.emit();
    });
    try {
      this.threadsList = await loadThreads();
      setMockThreadNames(Object.fromEntries(this.threadsList.map((t) => [t.catalog, t.name])));
    } catch {
      this.showToast("Couldn't load the Brother thread list. Check the connection and reload.");
    }
    const saved = await loadProject();
    if (saved?.image) {
      try {
        const img = await blobToImageData(new Blob([saved.image], { type: "image/png" }));
        const s = saved.state as Partial<{
          step: Step; name: string; size: SizeState; ts: ThreadSettings; tolerance: number; contiguous: boolean;
          preset: Preset; result: EngineResult | null; resultKey: string;
        }>;
        this.setImage(img, false);
        this.imageVersion = saved.imageVersion;
        this.lastSavedImageVersion = saved.imageVersion;
        if (s.name) this.name = s.name;
        if (s.size) this.size = { ...this.size, ...s.size };
        if (s.ts) this.ts = { ...this.ts, ...s.ts };
        if (typeof s.tolerance === "number") this.tolerance = s.tolerance;
        if (typeof s.contiguous === "boolean") this.contiguous = s.contiguous;
        if (s.preset) this.preset = s.preset;
        if (s.result) {
          this.result = s.result;
          this.resultKey = s.resultKey || "";
        }
        if (s.step && s.step !== "edit") await this.goTo(s.step);
      } catch {
        /* corrupted save: start fresh */
      }
    }
    this.ready = true;
    this.emit();
  }

  ready = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSavedImageVersion = -1;
  private scheduleSave() {
    if (!this.ready) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), 800);
  }

  async save() {
    if (!this.image) return;
    const state = {
      step: this.step,
      name: this.name,
      size: this.size,
      ts: this.ts,
      tolerance: this.tolerance,
      contiguous: this.contiguous,
      preset: this.preset,
      result: this.result,
      resultKey: this.resultKey,
    };
    let image: ArrayBuffer | undefined;
    if (this.lastSavedImageVersion !== this.imageVersion || !this.savedImageBytes) {
      const v = this.imageVersion;
      image = await (await imageDataToBlob(this.image)).arrayBuffer();
      this.savedImageBytes = image;
      this.lastSavedImageVersion = v;
    } else image = this.savedImageBytes;
    await saveProject({ savedAt: Date.now(), imageVersion: this.imageVersion, image, state });
  }
  private savedImageBytes: ArrayBuffer | undefined;

  async startOver() {
    await clearProject();
    this.image = null;
    this.imageCanvas = null;
    this.selection = null;
    this.limit = null;
    this.history.clear();
    this.q = null;
    this.qKey = "";
    this.groups = [];
    this.map = null;
    this.result = null;
    this.ts = { ...this.ts, n: null, ops: [], autoMerge: 0 };
    this.size = { ...this.size, center: [0, 0], rotation: 0, mirror: false };
    this.step = "edit";
    this.name = "design";
    this.savedImageBytes = undefined;
    this.emit();
  }

  // ---------------- navigation ----------------
  canGoTo(step: Step): boolean {
    if (step === "edit") return true;
    return !!this.image && !!alphaBounds(this.image);
  }

  async goTo(step: Step) {
    if (!this.canGoTo(step)) {
      this.showToast(this.image ? "Everything was deleted. Undo or choose another photo." : "Choose a photo first.");
      return;
    }
    this.cropRect = null;
    this.step = step;
    if (step !== "edit") await this.ensureThreads();
    if (step === "size" || step === "export") this.computeThin();
    this.emit();
  }

  // ---------------- edit: image ----------------
  private setImage(img: ImageData, resetHistory = true) {
    this.image = img;
    this.imageCanvas = imageDataToCanvas(img);
    this.selection = null;
    this.limit = null;
    this.cropRect = null;
    if (resetHistory) this.history.clear();
    this.fitToken++;
  }

  private imageChanged() {
    this.imageVersion++;
    this.imageCanvas = this.image ? imageDataToCanvas(this.image) : null;
    this.ts = { ...this.ts, ops: [] };
    this.selectedGroups = [];
    this.emit();
  }

  async loadFile(file: Blob & { name?: string }) {
    await this.withBusy("Opening photo", async () => {
      try {
        const img = await decodeFile(file);
        this.newImage(img, file.name);
      } catch (e) {
        this.showToast((e as Error).message);
      }
    });
  }

  async loadUrl(url: string) {
    const img = await decodeUrl(url);
    this.newImage(img, url.startsWith("data:") ? "design" : url.split("/").pop()?.split("?")[0]);
  }

  private newImage(img: ImageData, fileName?: string) {
    this.setImage(img);
    this.imageVersion++;
    this.ts = { ...this.ts, n: null, ops: [], autoMerge: 0 };
    this.selectedGroups = [];
    this.result = null;
    this.size = { ...this.size, center: [0, 0], rotation: 0, mirror: false };
    if (fileName) this.name = fileName.replace(/\.[a-z0-9]+$/i, "").slice(0, 40) || "design";
    this.step = "edit";
    this.tool = "move";
    this.emit();
  }

  setTool(t: Tool) {
    if (t === "color" && this.selection) {
      // An existing selection (e.g. a lasso) becomes the area that limits color select.
      this.limit = this.selection;
      this.selection = null;
    }
    if (t !== "color") this.limit = null;
    if (t !== "crop") this.cropRect = null;
    this.tool = t;
    this.emit();
  }

  /** `mode` overrides the panel's selection mode for this one selection (modifier keys, agents). */
  applyShape(shape: Shape, mode?: SelectMode | null) {
    if (!this.image) return;
    const m = rasterizeShape(shape, this.image.width, this.image.height);
    this.selection = combine(this.selection, m, mode ?? this.selectMode);
    this.emit();
  }

  setHeldMode(mode: SelectMode | null) {
    if (mode === this.heldMode) return;
    this.heldMode = mode;
    this.emit();
  }

  selectColorAt(x: number, y: number, opts?: { tolerance?: number; contiguous?: boolean; mode?: SelectMode | null }) {
    if (!this.image) return 0;
    if (opts?.tolerance != null) this.tolerance = opts.tolerance;
    if (opts?.contiguous != null) this.contiguous = opts.contiguous;
    const m = colorSelect(this.image, { x, y, tolerance: this.tolerance, contiguous: this.contiguous, limit: this.limit });
    this.selection = combine(this.selection, m, opts?.mode ?? this.selectMode);
    this.emit();
    return countSelected(this.selection);
  }

  clearSelection() {
    this.selection = null;
    this.emit();
  }

  invertSelection() {
    if (!this.image) return;
    this.selection = invert(this.selection, this.image.width * this.image.height);
    this.emit();
  }

  clearLimit() {
    this.limit = null;
    this.emit();
  }

  /** Set alpha to 0 where `where(p)` is true, with an undo entry. */
  private alphaEdit(label: string, box: Box, where: (p: number) => boolean) {
    const img = this.image!;
    const before = readAlpha(img, box);
    let changed = false;
    for (let y = box.y; y < box.y + box.h; y++)
      for (let x = box.x; x < box.x + box.w; x++) {
        const p = y * img.width + x;
        if (where(p) && img.data[p * 4 + 3] !== 0) {
          img.data[p * 4 + 3] = 0;
          changed = true;
        }
      }
    if (!changed) return false;
    this.history.pushAlpha(label, box, before, readAlpha(img, box));
    this.selection = null;
    this.imageChanged();
    return true;
  }

  deleteSelection() {
    if (!this.image || !this.selection) {
      this.showToast("Select something first.");
      return false;
    }
    const sel = this.selection;
    const b = maskBounds(sel, this.image.width, this.image.height);
    if (!b) return false;
    return this.alphaEdit("Delete", b, (p) => !!sel[p]);
  }

  keepSelection() {
    if (!this.image || !this.selection) {
      this.showToast("Select something first.");
      return false;
    }
    const sel = this.selection;
    return this.alphaEdit("Keep only selection", { x: 0, y: 0, w: this.image.width, h: this.image.height }, (p) => !sel[p]);
  }

  removeBackground() {
    if (!this.image) return false;
    const { width: W, height: H, data } = this.image;
    // Most common opaque corner color.
    const corners: [number, number][] = [[0, 0], [W - 1, 0], [0, H - 1], [W - 1, H - 1]];
    const opaque = corners.filter(([x, y]) => data[(y * W + x) * 4 + 3] >= 128);
    if (!opaque.length) {
      this.showToast("The background already looks clear.");
      return false;
    }
    const key = ([x, y]: [number, number]) => {
      const i = (y * W + x) * 4;
      return `${data[i] >> 4},${data[i + 1] >> 4},${data[i + 2] >> 4}`;
    };
    const tally = new Map<string, [number, number][]>();
    opaque.forEach((c) => tally.set(key(c), [...(tally.get(key(c)) || []), c]));
    const [cx, cy] = [...tally.values()].sort((a, b) => b.length - a.length)[0][0];
    const m = colorSelect(this.image, { x: cx, y: cy, tolerance: Math.max(this.tolerance, 10), contiguous: false, limit: null });
    this.selection = m;
    const ok = this.deleteSelection();
    if (ok) this.showToast("Background removed. Undo if it took too much.");
    return ok;
  }

  async crop(rect: Box) {
    if (!this.image) return false;
    const x = Math.max(0, Math.round(rect.x));
    const y = Math.max(0, Math.round(rect.y));
    const w = Math.min(this.image.width - x, Math.round(rect.w));
    const h = Math.min(this.image.height - y, Math.round(rect.h));
    if (w < 4 || h < 4) {
      this.showToast("That crop is too small.");
      return false;
    }
    await this.withBusy("Cropping", async () => {
      const before = cloneImageData(this.image!);
      const after = cropImageData(this.image!, x, y, w, h);
      await this.history.pushFull("Crop", before, after);
      this.setImage(after, false);
      this.imageChanged();
    });
    return true;
  }

  async undo() {
    if (!this.image || !this.history.canUndo) return;
    const img = await this.history.undo(this.image);
    if (img) this.afterHistory(img);
  }

  async redo() {
    if (!this.image || !this.history.canRedo) return;
    const img = await this.history.redo(this.image);
    if (img) this.afterHistory(img);
  }

  private afterHistory(img: ImageData) {
    const sizeChanged = !this.image || img.width !== this.image.width || img.height !== this.image.height;
    this.image = img;
    this.selection = null;
    this.limit = null;
    if (sizeChanged) this.fitToken++;
    this.imageChanged();
  }

  // ---------------- threads ----------------
  async ensureThreads() {
    if (!this.image) return;
    if (!this.threadsList.length) {
      try {
        this.threadsList = await loadThreads();
      } catch {
        this.showToast("Couldn't load the Brother thread list.");
        return;
      }
    }
    const key = `${this.imageVersion}:${this.ts.n ?? "auto"}`;
    if (this.q && this.qKey === key) {
      this.recomputeGroups();
      return;
    }
    await this.withBusy("Picking thread colors", () => {
      if (this.mapImgVersion !== this.imageVersion || !this.mapImg) {
        this.mapImg = prepareMapImage(this.image!);
        this.mapImgVersion = this.imageVersion;
      }
      if (!this.mapImg) return;
      const raw = quantize(this.mapImg, this.ts.n);
      // speck threshold at the current long side, for trimming stray dots at the edges
      const long = Math.max(this.size.width_mm, this.size.height_mm) || 80;
      const mmPerPx = long / Math.max(raw.w, raw.h);
      this.q = trimToContent(raw, this.ts.despeckle ? Math.floor(MIN_AREA_MM2 / (mmPerPx * mmPerPx)) : 0);
      this.qKey = key;
      this.initSizeFor(this.q);
      this.recomputeGroups();
    });
  }

  /** Keep the chosen size when the aspect still matches; otherwise refit (long side kept, max 90 mm). */
  private initSizeFor(q: Quantized) {
    const aspect = q.w / q.h;
    const cur = this.size.width_mm / this.size.height_mm;
    if (Math.abs(cur - aspect) / aspect < 0.02) return;
    const L = Math.min(90, Math.max(this.size.width_mm, this.size.height_mm)) || 80;
    this.size = {
      ...this.size,
      width_mm: Math.round((aspect >= 1 ? L : L * aspect) * 10) / 10,
      height_mm: Math.round((aspect >= 1 ? L / aspect : L) * 10) / 10,
    };
  }

  recomputeGroups() {
    const q = this.q;
    if (!q) return;
    this.groups = buildGroups(q, this.threadsList, this.ts.ops, this.ts.autoMerge);
    this.selectedGroups = this.selectedGroups.filter((k) => this.groups.some((g) => g.key === k));
    this.refreshMap();
  }

  /** Speck cleanup depends on the final size, so this re-runs when the size changes. */
  refreshMap() {
    const q = this.q;
    if (!q) return;
    const gm = groupMap(q, this.groups);
    const mmPerPx = this.size.width_mm / q.w;
    const minPx = this.ts.despeckle ? Math.floor(MIN_AREA_MM2 / (mmPerPx * (this.size.height_mm / q.h))) : 0;
    const ds = despeckle(gm, q.w, q.h, minPx);
    this.map = ds.map;
    this.removed = ds.removed;
    this.speckCenters = ds.centers;
    this.areasPx = groupAreas(ds.map, this.groups.length);
    this.outline = outlinePoints(ds.map, q.w, q.h);
    this.flatCanvas = imageDataToCanvas(renderFlat(ds.map, q.w, q.h, this.groups));
    this.derivedVersion++;
  }

  private thinTimer: ReturnType<typeof setTimeout> | null = null;
  computeThin(debounce = 0) {
    if (this.thinTimer) clearTimeout(this.thinTimer);
    const run = () => {
      if (!this.map || !this.q) return;
      this.thinMm2 = thinDetailArea(this.map, this.q.w, this.q.h, Math.sqrt((this.size.width_mm / this.q.w) * (this.size.height_mm / this.q.h)));
      this.emit();
    };
    if (debounce) this.thinTimer = setTimeout(run, debounce);
    else run();
  }

  async setColors(n: number | null) {
    this.ts = { ...this.ts, n: n == null ? null : Math.max(1, Math.min(12, Math.round(n))), ops: [], autoMerge: 0 };
    this.selectedGroups = [];
    await this.ensureThreads();
    this.emit();
  }

  private pushOp(op: PaletteOp) {
    this.ts = { ...this.ts, ops: [...this.ts.ops, op] };
    this.recomputeGroups();
    this.emit();
  }

  toggleGroupSelected(key: string) {
    this.selectedGroups = this.selectedGroups.includes(key) ? this.selectedGroups.filter((k) => k !== key) : [...this.selectedGroups, key];
    this.emit();
  }

  mergeSelected() {
    const gs = this.groups.filter((g) => this.selectedGroups.includes(g.key));
    if (gs.length < 2) {
      this.showToast("Tap two or more colors to merge.");
      return false;
    }
    this.selectedGroups = [];
    this.pushOp({ type: "merge", clusters: gs.flatMap((g) => g.clusters) });
    return true;
  }

  /** Merge by thread hex or catalog number (agent API). */
  mergeColors(ids: string[]) {
    const want = ids.map((s) => String(s).trim().toLowerCase());
    const gs = this.groups.filter((g) =>
      want.some((w) => w === g.hex || "#" + w === g.hex || w === g.catalog || w === g.sourceHex || "#" + w === g.sourceHex),
    );
    if (gs.length < 2) return false;
    this.pushOp({ type: "merge", clusters: gs.flatMap((g) => g.clusters) });
    return true;
  }

  setGroupThread(key: string, catalog: string) {
    const g = this.groups.find((x) => x.key === key);
    if (g) this.pushOp({ type: "thread", clusters: g.clusters, catalog });
  }

  setGroupSkip(key: string, skip: boolean) {
    const g = this.groups.find((x) => x.key === key);
    if (!g) return;
    if (skip && this.groups.filter((x) => !x.skip).length <= 1) {
      this.showToast("At least one color has to be stitched.");
      return;
    }
    this.pushOp({ type: "skip", clusters: g.clusters, skip });
  }

  undoPaletteEdit() {
    if (!this.ts.ops.length) return;
    this.ts = { ...this.ts, ops: this.ts.ops.slice(0, -1) };
    this.recomputeGroups();
    this.emit();
  }

  setThreadSetting<K extends keyof ThreadSettings>(k: K, v: ThreadSettings[K]) {
    this.ts = { ...this.ts, [k]: v };
    if (k === "autoMerge") this.recomputeGroups();
    if (k === "despeckle") this.refreshMap();
    this.emit();
  }

  get stitchedGroups(): Group[] {
    return this.groups.filter((g, i) => !g.skip && (this.areasPx[i] || 0) > 0);
  }

  get mm2PerPx(): number {
    if (!this.q) return 0;
    return (this.size.width_mm / this.q.w) * (this.size.height_mm / this.q.h);
  }

  get estimates() {
    const colors = this.stitchedGroups.length;
    const area = this.areasPx.reduce((s, a) => s + a, 0) * this.mm2PerPx;
    const stitches = estimateStitches(area, colors);
    return { colors, area_mm2: Math.round(area), stitches, minutes: estimateMinutes(stitches, colors) };
  }

  // ---------------- size ----------------
  setSize(p: Partial<SizeState>, opts: { fromHeight?: boolean } = {}) {
    const next = { ...this.size, ...p };
    const aspect = this.q ? this.q.w / this.q.h : this.size.width_mm / this.size.height_mm;
    if (next.lockAspect && (p.width_mm != null || p.height_mm != null)) {
      if (opts.fromHeight || (p.height_mm != null && p.width_mm == null)) next.width_mm = next.height_mm * aspect;
      else next.height_mm = next.width_mm / aspect;
    }
    next.width_mm = Math.max(5, Math.min(300, next.width_mm));
    next.height_mm = Math.max(5, Math.min(300, next.height_mm));
    next.rotation = ((((next.rotation + 180) % 360) + 360) % 360) - 180;
    const scaleChanged = next.width_mm !== this.size.width_mm || next.height_mm !== this.size.height_mm;
    this.size = next;
    if (scaleChanged) this.scheduleRefresh();
    this.emit();
  }

  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** Speck cleanup + thin-detail check are re-run shortly after size changes settle. */
  private scheduleRefresh() {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.flushRefresh(), 300);
  }

  flushRefresh() {
    if (!this.refreshTimer) return;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.refreshMap();
    this.computeThin();
  }

  /** Extents (mm, hoop coordinates) of the stitched outline after size/rotation/mirror. */
  get designExtents(): [number, number, number, number] {
    const s = this.size;
    const th = (s.rotation * Math.PI) / 180;
    const c = Math.cos(th), sn = Math.sin(th);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const pts = this.outline.length ? this.outline : [[-0.5, -0.5], [0.5, 0.5], [0.5, -0.5], [-0.5, 0.5]];
    for (const [u, v] of pts) {
      const px = u * s.width_mm * (s.mirror ? -1 : 1);
      const py = v * s.height_mm;
      const X = px * c - py * sn + s.center[0];
      const Y = px * sn + py * c + s.center[1];
      if (X < x0) x0 = X;
      if (X > x1) x1 = X;
      if (Y < y0) y0 = Y;
      if (Y > y1) y1 = Y;
    }
    return [x0, y0, x1, y1];
  }

  get sizeWarnings(): SizeWarning[] {
    const out: SizeWarning[] = [];
    if (!this.q) return out;
    const [x0, y0, x1, y1] = this.designExtents;
    const half = HOOP_MM / 2;
    if (x1 - x0 > HOOP_MM + 0.01 || y1 - y0 > HOOP_MM + 0.01) {
      out.push({ code: "OUT_OF_HOOP", level: "error", message: `Too big for the 4 x 4 in hoop: the design is ${(x1 - x0).toFixed(1)} x ${(y1 - y0).toFixed(1)} mm, and the most is 100 x 100 mm.` });
    } else if (x0 < -half - 0.01 || y0 < -half - 0.01 || x1 > half + 0.01 || y1 > half + 0.01) {
      out.push({ code: "OUT_OF_HOOP", level: "error", message: "Part of the design is outside the stitching area. Move it, or tap Center." });
    }
    if (this.thinMm2 > 2) {
      out.push({ code: "TOO_SMALL_DETAIL", level: "warn", message: `Some parts are thinner than 1 mm at this size (about ${Math.round(this.thinMm2)} mm²). They may not stitch well. Make the design bigger or simplify it.` });
    }
    const est = this.estimates;
    if (est.stitches > STITCH_WARN) {
      out.push({ code: "TOO_DENSE", level: "warn", message: `About ${est.stitches.toLocaleString()} stitches: that's a long sew (~${est.minutes} min). A smaller size or a "don't stitch" background color would help.` });
    }
    if (est.colors > 6) {
      out.push({ code: "TOO_MANY_COLORS", level: "warn", message: `${est.colors} colors means ${est.colors - 1} thread changes. Merging look-alike colors saves time.` });
    }
    return out;
  }

  // ---------------- export ----------------
  get inputKey(): string {
    return JSON.stringify([this.imageVersion, this.ts.n, this.ts.ops, this.ts.autoMerge, this.ts.despeckle, this.size.width_mm, this.size.height_mm, this.size.center, this.size.rotation, this.size.mirror, this.preset]);
  }

  get resultIsStale(): boolean {
    return !!this.result && this.resultKey !== this.inputKey;
  }

  setPreset(p: Preset) {
    this.preset = p;
    this.emit();
  }

  setName(n: string) {
    this.name = n.slice(0, 40);
    this.emit();
  }

  async convert(): Promise<EngineResult | null> {
    if (this.converting) return null;
    await this.ensureThreads();
    if (!this.q || !this.map) {
      this.showToast("Nothing to stitch yet.");
      return null;
    }
    this.flushRefresh();
    this.converting = true;
    this.convertError = null;
    this.emit();
    try {
      const key = this.inputKey;
      // On "too large", resend up to twice at ~65% of the previous size before giving up.
      let maxSide = 1600;
      for (let i = 0; ; i++) {
        const built = await buildPaletteRequest(this.map, this.q.w, this.q.h, this.groups, this.size, this.preset, maxSide);
        if (!built) throw new Error("Nothing to stitch: every color is set to don't stitch.");
        this.lastRequest = built.req;
        // In mock mode, expose the exact request for tests and agents to inspect.
        if (isMock()) (window as unknown as { __embLastRequest: unknown }).__embLastRequest = built.req;
        try {
          const res = await digitizeImage(built.req);
          this.result = res;
          this.resultKey = key;
          return res;
        } catch (e) {
          maxSide = Math.floor(built.pxLong * 0.65);
          if (e instanceof ApiError && e.status === 413 && i < 2 && maxSide >= 300) continue;
          throw e;
        }
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        // Login missing or expired (e.g. the password was changed): back to the start screen.
        // The design is kept, and the conversion resumes after unlocking.
        this.auth = "locked";
        this.converting = false;
        this.emit();
        return new Promise((resolve) => this.pendingConvert.push(resolve));
      }
      this.convertError = (e as Error).message || "Something went wrong. Please try again.";
      return null;
    } finally {
      this.converting = false;
      this.emit();
    }
  }
  lastRequest: unknown = null;

  async submitPassword(password: string): Promise<string | null> {
    try {
      await login(password);
    } catch (e) {
      return (e as Error).message || "That password didn't work.";
    }
    this.auth = "open";
    this.emit();
    const waiting = this.pendingConvert.splice(0);
    if (waiting.length) {
      const res = await this.convert();
      waiting.forEach((r) => r(res));
    }
    return null;
  }

  get pesFileName(): string {
    const r = this.result;
    const w = Math.round(r?.report.width_mm ?? this.size.width_mm);
    const h = Math.round(r?.report.height_mm ?? this.size.height_mm);
    const n = r?.stitch_plan.colors.length ?? this.stitchedGroups.length;
    const uniq = new Set(r?.stitch_plan.colors.map((c) => c.catalog)).size || n;
    return `${slug(this.name)}_${w}x${h}mm_${uniq}colors.pes`;
  }

  pesFile(): File | null {
    if (!this.result?.pes_base64) return null;
    const bytes = base64ToBytes(this.result.pes_base64);
    return new File([bytes], this.pesFileName, { type: "application/octet-stream" });
  }

  /** iPhone: share sheet (Artspira / Save to Files). Otherwise: a normal download. */
  async downloadPES(opts: { preferShare?: boolean } = {}): Promise<string | null> {
    const file = this.pesFile();
    if (!file) {
      this.showToast("Convert the design first.");
      return null;
    }
    const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
    const phone =
      /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
      (typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches);
    if ((opts.preferShare ?? phone) && nav.share && nav.canShare?.({ files: [file] })) {
      try {
        await nav.share({ files: [file], title: file.name });
        return file.name;
      } catch (e) {
        if ((e as Error).name === "AbortError") return null;
        // fall through to download
      }
    }
    downloadFile(file);
    return file.name;
  }

  downloadPreview() {
    const r = this.result;
    if (r?.preview_png_base64) {
      downloadFile(new File([base64ToBytes(r.preview_png_base64)], this.pesFileName.replace(/\.pes$/, ".png"), { type: "image/png" }));
    }
  }

  // ---------------- agent state ----------------
  getState() {
    const est = this.q ? this.estimates : null;
    return {
      step: this.step,
      name: this.name,
      mock: isMock(),
      busy: this.busy,
      image: this.image ? { width: this.image.width, height: this.image.height } : null,
      tool: this.tool,
      selection_pixels: countSelected(this.selection),
      color_select: { tolerance: this.tolerance, contiguous: this.contiguous, limited: !!this.limit },
      can_undo: this.history.canUndo,
      can_redo: this.history.canRedo,
      view: { ...this.view },
      colors: this.ts.n ?? "auto",
      palette: this.groups.map((g, i) => ({
        hex: g.hex,
        catalog: g.catalog,
        name: g.name,
        skip: g.skip,
        area_mm2: Math.round((this.areasPx[i] || 0) * this.mm2PerPx * 10) / 10,
      })),
      estimates: est,
      specks_removed: this.speckCenters.length,
      size: { ...this.size },
      design_extents_mm: this.q ? this.designExtents.map((v) => Math.round(v * 10) / 10) : null,
      warnings: this.sizeWarnings,
      preset: this.preset,
      auth: this.auth,
      need_password: this.needPassword,
      converting: this.converting,
      convert_error: this.convertError,
      result: this.result
        ? {
            stale: this.resultIsStale,
            report: this.result.report,
            colors: this.result.stitch_plan.colors.map((c) => ({ catalog: c.catalog, name: c.name, hex: c.hex, stitches: c.stitches.length })),
            has_pes: !!this.result.pes_base64,
            file_name: this.pesFileName,
          }
        : null,
    };
  }
}

export function downloadFile(file: File) {
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

let singleton: Studio | null = null;
export function getStudio(): Studio {
  if (!singleton) singleton = new Studio();
  return singleton;
}
