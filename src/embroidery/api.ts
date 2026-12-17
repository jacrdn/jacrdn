// The only network module for Embroidery Studio.
// Mock mode (NEXT_PUBLIC_EMBROIDERY_MOCK=1 or ?mock=1) returns a fake engine result
// in the CONTRACT shape, synthesized from the palette image, so the UI works without
// the API. Add &mockauth=1 to also simulate the password step (any password works
// except "wrong").

export interface PaletteEntry {
  hex: string;
  catalog: string;
}

export interface DigitizeImageRequest {
  image_png_base64: string;
  palette: PaletteEntry[];
  width_mm: number;
  height_mm: number;
  center_mm: [number, number];
  rotation_deg: number;
  mirror: boolean;
  options: { preset: "standard" | "light" | "dense"; min_area_mm2?: number; density?: string };
}

export interface PlanColor {
  catalog: string;
  name: string;
  hex: string;
  stitches: [number, number][];
  jumps_after: number[];
}

export interface Warning {
  code: string;
  message: string;
  where_mm?: [number, number];
}

export interface EngineResult {
  ok: boolean;
  pes_base64?: string;
  dst_base64?: string;
  preview_png_base64?: string;
  stitch_plan: { bounds_mm: [number, number, number, number]; colors: PlanColor[] };
  report: {
    stitch_count: number;
    color_changes: number;
    trims: number;
    jumps: number;
    width_mm: number;
    height_mm: number;
    est_minutes: number;
    warnings: Warning[];
    errors: (Warning | string)[];
  };
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    /** plain-English message for the person using the tool (never shows codes) */
    message: string,
    public detail?: unknown,
    public retryAfterSec?: number,
  ) {
    super(message);
  }
}

/** Request body limit from the CONTRACT (Vercel caps at 4.5 MB). */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** API base including /api/embroidery, e.g. http://localhost:3001/api/embroidery in dev. */
export function apiBase(): string {
  return (process.env.NEXT_PUBLIC_EMBROIDERY_API_BASE || "/api/embroidery").replace(/\/+$/, "");
}

function params(): URLSearchParams {
  return typeof window === "undefined" ? new URLSearchParams() : new URLSearchParams(window.location.search);
}

export function isMock(): boolean {
  return process.env.NEXT_PUBLIC_EMBROIDERY_MOCK === "1" || params().get("mock") === "1";
}

const MOCK_AUTH_KEY = "embroidery-mock-auth";
function mockNeedsAuth(): boolean {
  return params().get("mockauth") === "1" && sessionStorage.getItem(MOCK_AUTH_KEY) !== "1";
}

function waitText(sec: number | undefined): string {
  if (!sec || sec <= 60) return "about a minute";
  const min = Math.ceil(sec / 60);
  return `about ${min} minutes`;
}

interface ErrorBody {
  error?: string;
  detail?: unknown;
  report?: EngineResult["report"];
}

function detailText(d: unknown): string {
  if (!d) return "";
  if (typeof d === "string") return d;
  if (Array.isArray(d)) return d.map(detailText).filter(Boolean).join(" ");
  const o = d as { message?: string; msg?: string };
  return o.message || o.msg || "";
}

/** Turn any error response (JSON or not) into a friendly ApiError. */
async function readError(res: Response): Promise<ApiError> {
  let body: ErrorBody = {};
  let isJson = false;
  try {
    const text = await res.text();
    body = JSON.parse(text);
    isJson = !!body && typeof body === "object";
  } catch {
    /* Vercel can answer with plain text or HTML (e.g. FUNCTION_PAYLOAD_TOO_LARGE) */
  }
  const status = res.status;
  const code = (isJson && body.error) || (status === 413 ? "too_large" : `http_${status}`);
  const retry = Number(res.headers.get("Retry-After")) || undefined;
  const detail = isJson ? detailText(body.detail) : "";
  let msg: string;
  switch (code) {
    case "auth_required":
      msg = "Please type the password.";
      break;
    case "too_many_attempts":
      msg = `Too many tries. Please wait ${waitText(retry)} and try again.`;
      break;
    case "too_large":
      msg = "The design is too big to send. Try fewer colors, or remove the background and other parts you don't need.";
      break;
    case "cannot_digitize": {
      const r = body.report;
      const parts = [...(r?.errors || []).map(detailText), ...(r?.warnings || []).map((w) => w.message), detail].filter(Boolean);
      msg = "This design couldn't be turned into stitches." + (parts.length ? " " + parts.join(" ") : " Try fewer colors or a bigger size.");
      break;
    }
    case "bad_request":
      msg = "Something about the design couldn't be read." + (detail ? ` ${detail}` : " Try going back a step and converting again.");
      break;
    case "forbidden_origin":
      msg = "This page isn't allowed to use the stitching service from this address.";
      break;
    case "not_configured":
      msg = "The stitching service isn't set up yet. Please ask Jack.";
      break;
    case "engine_unavailable":
    case "not_implemented":
      msg = "The stitching service isn't ready yet. Please try again later.";
      break;
    default:
      msg = status >= 500 ? "Something went wrong on the server. Please try again in a moment." : "Something went wrong. Please try again.";
  }
  return new ApiError(status, code, msg, isJson ? (body.report ?? body.detail) : undefined, retry);
}

async function send(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  try {
    return await fetch(`${apiBase()}${path}`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new ApiError(0, "network", "Couldn't reach the stitching service. Check the internet connection and try again.");
  }
}

/**
 * Called once when the page opens, so the password is asked up front.
 * "ok" = logged in; "needed" = show the password screen;
 * "unknown" = couldn't tell (offline / service down): let her in, the server still guards conversions.
 */
export async function checkSession(): Promise<"ok" | "needed" | "unknown"> {
  if (isMock()) return mockNeedsAuth() ? "needed" : "ok";
  try {
    const res = await fetch(`${apiBase()}/session`, { method: "GET", credentials: "include", cache: "no-store" });
    if (res.status === 204 || res.ok) return "ok";
    if (res.status === 401) return "needed";
    return "unknown";
  } catch {
    return "unknown";
  }
}

export async function login(password: string): Promise<void> {
  if (isMock()) {
    await new Promise((r) => setTimeout(r, 300));
    if (password === "wrong") throw new ApiError(401, "auth_required", "That password didn't work.");
    sessionStorage.setItem(MOCK_AUTH_KEY, "1");
    return;
  }
  const res = await send("/login", { password });
  if (res.ok) return;
  if (res.status === 401 || res.status === 403) {
    const err = await readError(res);
    if (err.code === "forbidden_origin") throw err;
    throw new ApiError(401, "auth_required", "That password didn't work.");
  }
  throw await readError(res);
}

export async function digitizeImage(req: DigitizeImageRequest, signal?: AbortSignal): Promise<EngineResult> {
  if (isMock()) {
    if (mockNeedsAuth()) throw new ApiError(401, "auth_required", "Please type the password.");
    if (params().get("mock413") === "1" && pngSize(req.image_png_base64).long > 900)
      throw new ApiError(413, "too_large", "The design is too big to send. Try fewer colors, or remove the background and other parts you don't need.");
    return mockDigitize(req);
  }
  const body = JSON.stringify(req);
  if (body.length > MAX_BODY_BYTES) {
    throw new ApiError(413, "too_large", "The design is too big to send. Try fewer colors, or remove the background and other parts you don't need.");
  }
  const res = await send("/digitize/image", body, signal);
  if (!res.ok) throw await readError(res);
  try {
    return (await res.json()) as EngineResult;
  } catch {
    throw new ApiError(res.status, "bad_response", "The stitching service sent back something unexpected. Please try again.");
  }
}

// ---------------- mock engine ----------------

/** Width/height from a base64 PNG's IHDR (used by the mock's fake 413). */
function pngSize(b64: string): { w: number; h: number; long: number } {
  const bin = atob(b64.slice(0, 44));
  const u32 = (o: number) => ((bin.charCodeAt(o) << 24) | (bin.charCodeAt(o + 1) << 16) | (bin.charCodeAt(o + 2) << 8) | bin.charCodeAt(o + 3)) >>> 0;
  const w = u32(16), h = u32(20);
  return { w, h, long: Math.max(w, h) };
}

async function decodePng(b64: string): Promise<ImageData> {
  const blob = await (await fetch(`data:image/png;base64,${b64}`)).blob();
  const bmp = await createImageBitmap(blob);
  const c = document.createElement("canvas");
  c.width = bmp.width;
  c.height = bmp.height;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  return ctx.getImageData(0, 0, c.width, c.height);
}

/** Fake fill stitches: boustrophedon rows per color, 0.45 mm apart, stitches up to 3 mm. */
async function mockDigitize(req: DigitizeImageRequest): Promise<EngineResult> {
  await new Promise((r) => setTimeout(r, 600));
  const img = await decodePng(req.image_png_base64);
  const { width: W, height: H, data } = img;
  const mmx = req.width_mm / W;
  const mmy = req.height_mm / H;
  const [cx, cy] = req.center_mm;
  const toMm = (x: number, y: number): [number, number] => [
    Math.round(((x - W / 2) * mmx + cx) * 100) / 100,
    Math.round(((y - H / 2) * mmy + cy) * 100) / 100,
  ];
  const rowStep = Math.max(1, Math.round(0.45 / mmy));
  const maxLen = 3 / mmx;
  const colors: PlanColor[] = [];
  let trims = 0;
  let jumps = 0;
  const warnings: Warning[] = [];
  for (const pal of req.palette) {
    const n = parseInt(pal.hex.slice(1), 16);
    const pr = (n >> 16) & 255, pg = (n >> 8) & 255, pb = n & 255;
    const stitches: [number, number][] = [];
    const jumpsAfter: number[] = [];
    let row = 0;
    for (let y = Math.floor(rowStep / 2); y < H; y += rowStep, row++) {
      const runs: [number, number][] = [];
      let start = -1;
      for (let x = 0; x <= W; x++) {
        const i = (y * W + x) * 4;
        const hit = x < W && data[i + 3] >= 128 && data[i] === pr && data[i + 1] === pg && data[i + 2] === pb;
        if (hit && start < 0) start = x;
        if (!hit && start >= 0) {
          runs.push([start, x - 1]);
          start = -1;
        }
      }
      if (row % 2) runs.reverse();
      for (const [a, b] of runs) {
        const [x0, x1] = row % 2 ? [b, a] : [a, b];
        if (stitches.length) {
          const last = stitches[stitches.length - 1];
          const first = toMm(x0, y);
          if (Math.hypot(first[0] - last[0], first[1] - last[1]) > 2) {
            jumpsAfter.push(stitches.length - 1);
            jumps++;
            trims++;
          }
        }
        const len = Math.abs(x1 - x0);
        const steps = Math.max(1, Math.ceil(len / maxLen));
        for (let s = 0; s <= steps; s++) stitches.push(toMm(x0 + ((x1 - x0) * s) / steps, y));
      }
    }
    if (stitches.length) {
      colors.push({ catalog: pal.catalog, name: mockName(pal.catalog), hex: pal.hex, stitches, jumps_after: jumpsAfter });
    }
  }
  const stitchCount = colors.reduce((s, c) => s + c.stitches.length, 0);
  const hw = req.width_mm / 2, hh = req.height_mm / 2;
  if (Math.abs(cx) + hw > 50 || Math.abs(cy) + hh > 50) warnings.push({ code: "OUT_OF_HOOP", message: "The design goes past the 100 x 100 mm hoop." });
  const pes = new TextEncoder().encode("#PES0060 MOCK FILE: not a real embroidery file\n");
  let b64 = "";
  pes.forEach((b) => (b64 += String.fromCharCode(b)));
  return {
    ok: true,
    pes_base64: btoa(b64),
    stitch_plan: { bounds_mm: [cx - hw, cy - hh, cx + hw, cy + hh], colors },
    report: {
      stitch_count: stitchCount,
      color_changes: Math.max(0, colors.length - 1),
      trims,
      jumps,
      width_mm: req.width_mm,
      height_mm: req.height_mm,
      est_minutes: Math.max(1, Math.round(stitchCount / 400 + colors.length - 1)),
      warnings: [{ code: "MOCK", message: "Mock mode: this is a pretend result, not a real PES file." }, ...warnings],
      errors: [],
    },
  };
}

let mockNames: Record<string, string> | null = null;
function mockName(catalog: string): string {
  return mockNames?.[catalog] || `Thread ${catalog}`;
}

/** Lets the mock use real thread names (set by the UI once threads load). */
export function setMockThreadNames(names: Record<string, string>) {
  mockNames = names;
}
