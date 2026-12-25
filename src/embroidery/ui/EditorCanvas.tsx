"use client";
// Canvas 2D editor: zoom/pan (pinch, drag, wheel, trackpad), selections, color select, crop.
import { useCallback, useEffect, useRef, useState } from "react";
import { filletCorners, modeFromKeys, renderMaskOverlay, roundCorners, type Mask, type Pt, type SelectMode } from "../selection";
import type { Box } from "../history";
import { Icon } from "./icons";
import styles from "./studio.module.css";
import { checkerTile, sizeCanvas, useStudio } from "./useStudio";

type Gesture =
  | { kind: "pan"; sx: number; sy: number; tx0: number; ty0: number }
  | { kind: "pinch"; d0: number; s0: number; ix: number; iy: number }
  | { kind: "box"; x0: number; y0: number; x1: number; y1: number; mode: SelectMode | null }
  | { kind: "lasso"; pts: Pt[]; mode: SelectMode | null }
  | { kind: "tap"; sx: number; sy: number; tx0: number; ty0: number; panning: boolean; mode: SelectMode | null }
  | { kind: "polyTap"; sx: number; sy: number }
  | { kind: "cropNew"; x0: number; y0: number }
  | { kind: "cropMove"; sx: number; sy: number; r0: Box };

const MAX_SCALE = 40;
const DOUBLE_MS = 400; // two taps on the same polygon corner within this time toggle its rounding

export default function EditorCanvas() {
  const s = useStudio();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const ptrs = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<Gesture | null>(null);
  const poly = useRef<Pt[]>([]);
  // Modifier held when the polygon's first corner was placed (Shift = add, Option = subtract).
  // It applies when the shape closes, even if the key was released in between.
  const polyMode = useRef<SelectMode | null>(null);
  const hover = useRef<Pt | null>(null);
  // Polygon closing: how near (screen px) a tap must be to the first point. Fingers are
  // less precise than a mouse, so touch gets a bigger target.
  const closeRadius = useRef(14);
  const lastCanvasUp = useRef(0); // time of the last pointerup on the canvas (ghost-click guard)
  // Last polygon tap: when, where (screen px), which corner it hit, and whether it placed that corner.
  // Two taps on the same existing corner within DOUBLE_MS toggle it between sharp and rounded.
  const lastPolyTap = useRef<{ t: number; x: number; y: number; idx: number; added: boolean } | null>(null);
  // Corners (indices into poly) that are rounded.
  const polyRound = useRef<Set<number>>(new Set());
  // Phones say "tap", computers say "click".
  const [touchUI, setTouchUI] = useState(false);
  const spaceDown = useRef(false);
  const raf = useRef(0);
  const overlay = useRef<{ mask: Mask | null; k: number; canvas: HTMLCanvasElement | null }>({ mask: null, k: 0, canvas: null });
  const limitOverlay = useRef<{ mask: Mask | null; k: number; canvas: HTMLCanvasElement | null }>({ mask: null, k: 0, canvas: null });
  const overlayTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [polyCount, setPolyCount] = useState(0);
  const [drag, setDrag] = useState(false);

  const view = s.view;

  const draw = useCallback(() => {
    raf.current = 0;
    const c = canvasRef.current;
    if (!c) return;
    const ctx = c.getContext("2d")!;
    const { width: cw, height: ch } = view;
    const dpr = sizeCanvas(c, cw, ch);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#ececea";
    ctx.fillRect(0, 0, cw, ch);
    const img = s.imageCanvas;
    if (!img) return;
    const { scale, tx, ty } = view;
    const iw = img.width * scale, ih = img.height * scale;
    ctx.save();
    ctx.fillStyle = ctx.createPattern(checkerTile(), "repeat")!;
    ctx.translate(tx, ty);
    ctx.fillRect(0, 0, iw, ih);
    ctx.restore();
    ctx.save();
    ctx.translate(tx, ty);
    ctx.scale(scale, scale);
    ctx.imageSmoothingEnabled = scale < 2;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    if (limitOverlay.current.canvas && s.limit) ctx.drawImage(limitOverlay.current.canvas, 0, 0);
    if (overlay.current.canvas && s.selection) ctx.drawImage(overlay.current.canvas, 0, 0);
    ctx.restore();
    ctx.strokeStyle = "rgba(0,0,0,0.25)";
    ctx.lineWidth = 1;
    ctx.strokeRect(tx - 0.5, ty - 0.5, iw + 1, ih + 1);

    const toS = (x: number, y: number): Pt => [x * scale + tx, y * scale + ty];
    const dashed = (path: () => void, close = true) => {
      ctx.save();
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(255,255,255,0.95)";
      ctx.beginPath();
      path();
      if (close) ctx.closePath();
      ctx.stroke();
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = "#1c1c1e";
      ctx.stroke();
      ctx.restore();
    };
    const g = gesture.current;
    if (g?.kind === "box") {
      const [ax, ay] = toS(Math.min(g.x0, g.x1), Math.min(g.y0, g.y1));
      const w = Math.abs(g.x1 - g.x0) * scale, h = Math.abs(g.y1 - g.y0) * scale;
      if (s.tool === "ellipse") dashed(() => ctx.ellipse(ax + w / 2, ay + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2));
      else dashed(() => ctx.rect(ax, ay, w, h));
    }
    // Faint line showing how the shape will reconnect to its start point.
    const closingLine = (a: Pt, b: Pt) => {
      ctx.save();
      ctx.setLineDash([3, 5]);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "rgba(36,87,214,0.75)";
      ctx.beginPath();
      ctx.moveTo(...a);
      ctx.lineTo(...b);
      ctx.stroke();
      ctx.restore();
    };
    if (g?.kind === "lasso" && g.pts.length > 1) {
      const pts = g.pts.map((p) => toS(...p));
      dashed(() => pts.forEach((p, i) => (i ? ctx.lineTo(...p) : ctx.moveTo(...p))), false);
      closingLine(pts[pts.length - 1], pts[0]);
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], 6, 0, Math.PI * 2);
      ctx.fillStyle = "#2457d6";
      ctx.fill();
    }
    if (s.tool === "polygon" && poly.current.length) {
      const corners = poly.current;
      const pts = corners.map((p) => toS(...p));
      const hv = hover.current ? toS(...hover.current) : null;
      const nearFirst =
        pts.length >= 3 && !!hv && Math.hypot(hv[0] - pts[0][0], hv[1] - pts[0][1]) < closeRadius.current;
      // Preview the outline the shape would get if it closed now (the mouse position counts as
      // the next corner), with rounded corners drawn as their arcs.
      const ring = hv && !nearFirst ? [...corners, hover.current!] : corners;
      const rounded = [...polyRound.current].filter((i) => i < corners.length && (i > 0 || corners.length >= 3));
      const arcs = filletCorners(ring, rounded, 1.5 / scale).map((arc) => arc.map((p) => toS(...p)));
      const outline = arcs.flat();
      dashed(() => {
        outline.forEach((p, i) => (i ? ctx.lineTo(...p) : ctx.moveTo(...p)));
        if (nearFirst) ctx.lineTo(...outline[0]);
      }, false);
      if (pts.length >= 3 && !nearFirst) closingLine(outline[outline.length - 1], outline[0]);
      pts.forEach((p, i) => {
        const round = polyRound.current.has(i);
        ctx.beginPath();
        const r = i === 0 ? (nearFirst ? 11 : 8) : round ? 6 : 4;
        ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
        if (i === 0) {
          // first point: filled blue (green when the next tap closes); white centre when rounded
          ctx.fillStyle = round ? "#fff" : nearFirst ? "#34c759" : "#2457d6";
          ctx.strokeStyle = round ? (nearFirst ? "#34c759" : "#2457d6") : "#fff";
          ctx.lineWidth = round ? 3 : 2.5;
        } else {
          // sharp corner: small white dot; rounded corner: bigger hollow blue ring
          ctx.fillStyle = round ? "rgba(255,255,255,0.35)" : "#fff";
          ctx.strokeStyle = round ? "#2457d6" : "#1c1c1e";
          ctx.lineWidth = round ? 2.5 : 1.5;
        }
        ctx.fill();
        ctx.stroke();
      });
      if (pts.length >= 3) {
        // touch target ring around the first point
        ctx.beginPath();
        ctx.arc(pts[0][0], pts[0][1], closeRadius.current, 0, Math.PI * 2);
        ctx.strokeStyle = nearFirst ? "rgba(52,199,89,0.9)" : "rgba(36,87,214,0.45)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([2, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    if (s.tool === "crop" && s.cropRect) {
      const r = s.cropRect;
      const [ax, ay] = toS(r.x, r.y);
      const w = r.w * scale, h = r.h * scale;
      ctx.save();
      ctx.fillStyle = "rgba(20,20,22,0.5)";
      ctx.beginPath();
      ctx.rect(0, 0, cw, ch);
      ctx.rect(ax, ay, w, h);
      ctx.fill("evenodd");
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 2;
      ctx.strokeRect(ax, ay, w, h);
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(255,255,255,0.6)";
      for (let i = 1; i < 3; i++) {
        ctx.beginPath();
        ctx.moveTo(ax + (w * i) / 3, ay);
        ctx.lineTo(ax + (w * i) / 3, ay + h);
        ctx.moveTo(ax, ay + (h * i) / 3);
        ctx.lineTo(ax + w, ay + (h * i) / 3);
        ctx.stroke();
      }
      ctx.restore();
    }
  }, [s, view]);

  const invalidate = useCallback(() => {
    if (!raf.current) raf.current = requestAnimationFrame(draw);
  }, [draw]);

  const rebuildOverlays = useCallback(
    (now = false) => {
      const run = () => {
        if (!s.image) return;
        const k = Math.max(1, Math.min(12, Math.round(1.6 / view.scale)));
        const { width: W, height: H } = s.image;
        if (s.selection && (overlay.current.mask !== s.selection || overlay.current.k !== k)) {
          overlay.current = { mask: s.selection, k, canvas: renderMaskOverlay(s.selection, W, H, [36, 87, 214, 70], k) };
        }
        if (s.limit && (limitOverlay.current.mask !== s.limit || limitOverlay.current.k !== k)) {
          limitOverlay.current = { mask: s.limit, k, canvas: renderMaskOverlay(s.limit, W, H, [255, 170, 0, 34], k) };
        }
        invalidate();
      };
      if (overlayTimer.current) clearTimeout(overlayTimer.current);
      if (now) run();
      else overlayTimer.current = setTimeout(run, 140);
    },
    [s, view, invalidate],
  );

  const fit = useCallback(() => {
    const img = s.image;
    if (!img || !view.width) return;
    const pad = 16;
    // Keep the picture clear of the zoom / close-shape button column on the right
    // (44px buttons at right: 10px), so corners near the edge stay visible and tappable.
    const padRight = 64;
    const sc = Math.min((view.width - pad - padRight) / img.width, (view.height - pad * 2) / img.height);
    view.scale = sc;
    view.tx = pad + (view.width - pad - padRight - img.width * sc) / 2;
    view.ty = (view.height - img.height * sc) / 2;
    rebuildOverlays();
    invalidate();
  }, [s, view, invalidate, rebuildOverlays]);

  const zoomAt = useCallback(
    (factor: number, sx: number, sy: number) => {
      const img = s.image;
      if (!img) return;
      const minS = Math.min(0.5, Math.min(view.width / img.width, view.height / img.height) * 0.25);
      const ns = Math.max(minS, Math.min(MAX_SCALE, view.scale * factor));
      const ix = (sx - view.tx) / view.scale, iy = (sy - view.ty) / view.scale;
      view.scale = ns;
      view.tx = sx - ix * ns;
      view.ty = sy - iy * ns;
      rebuildOverlays();
      invalidate();
    },
    [s, view, invalidate, rebuildOverlays],
  );

  // size tracking
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      const first = !view.width;
      view.width = r.width;
      view.height = r.height;
      if (first) fit();
      invalidate();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [view, fit, invalidate]);

  // refit on new image / crop
  const fitToken = s.fitToken;
  useEffect(() => {
    fit();
  }, [fitToken, fit]);

  // redraw on any store change
  useEffect(() => {
    if (s.tool !== "polygon" && poly.current.length) {
      poly.current = [];
      polyRound.current = new Set();
      setPolyCount(0);
    }
    rebuildOverlays(true);
    invalidate();
  });

  const toImg = (sx: number, sy: number): Pt => [(sx - view.tx) / view.scale, (sy - view.ty) / view.scale];
  const local = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const clampImg = ([x, y]: Pt): Pt => {
    const img = s.image!;
    return [Math.max(0, Math.min(img.width, x)), Math.max(0, Math.min(img.height, y))];
  };

  const closePolygon = useCallback(() => {
    if (poly.current.length >= 3)
      s.applyShape({ kind: "poly", points: roundCorners(poly.current, polyRound.current, 0.5) }, polyMode.current);
    poly.current = [];
    polyRound.current = new Set();
    polyMode.current = null;
    hover.current = null;
    lastPolyTap.current = null;
    setPolyCount(0);
    invalidate();
  }, [s, invalidate]);

  // The "Close shape" button appears under the finger right after the 3rd corner.
  // Ignore clicks that arrive just after a canvas tap (the browser's delayed "ghost" click).
  const onCloseButton = useCallback(() => {
    if (performance.now() - lastCanvasUp.current < 450) return;
    closePolygon();
  }, [closePolygon]);

  useEffect(() => {
    if (window.matchMedia?.("(hover: none), (pointer: coarse)").matches) setTouchUI(true);
  }, []);

  // Cancel the compatibility mouse events / click that touch taps generate on the canvas.
  // Everything on the canvas is handled with pointer events, so nothing is lost.
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const onTouchEnd = (e: TouchEvent) => {
      if (e.cancelable) e.preventDefault();
    };
    c.addEventListener("touchend", onTouchEnd, { passive: false });
    return () => c.removeEventListener("touchend", onTouchEnd);
  }, []);

  const startPinch = () => {
    const [a, b] = [...ptrs.current.values()];
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    const [ix, iy] = toImg(mx, my);
    gesture.current = { kind: "pinch", d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, s0: view.scale, ix, iy };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (!s.image) return;
    const p = local(e);
    try {
      canvasRef.current!.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic pointers (tests, agents) can't be captured */
    }
    ptrs.current.set(e.pointerId, p);
    closeRadius.current = e.pointerType === "mouse" ? 14 : 16;
    if (e.pointerType === "touch" && !touchUI) setTouchUI(true);
    if (ptrs.current.size === 2) {
      startPinch();
      invalidate();
      return;
    }
    if (ptrs.current.size > 2) return;
    const [ix, iy] = toImg(p.x, p.y);
    const tool = s.tool;
    // Shift adds to the selection, Option/Alt subtracts, for this one selection only.
    const mode = modeFromKeys(e.shiftKey, e.altKey);
    if (e.pointerType === "mouse") s.setHeldMode(mode);
    if (e.button === 1 || spaceDown.current || tool === "move") {
      gesture.current = { kind: "pan", sx: p.x, sy: p.y, tx0: view.tx, ty0: view.ty };
    } else if (tool === "rect" || tool === "ellipse") {
      gesture.current = { kind: "box", x0: ix, y0: iy, x1: ix, y1: iy, mode };
    } else if (tool === "lasso") {
      gesture.current = { kind: "lasso", pts: [clampImg([ix, iy])], mode };
    } else if (tool === "polygon") {
      if (!poly.current.length) polyMode.current = mode;
      gesture.current = { kind: "polyTap", sx: p.x, sy: p.y };
    } else if (tool === "color") {
      gesture.current = { kind: "tap", sx: p.x, sy: p.y, tx0: view.tx, ty0: view.ty, panning: false, mode };
    } else if (tool === "crop") {
      const r = s.cropRect;
      if (r && ix >= r.x && ix <= r.x + r.w && iy >= r.y && iy <= r.y + r.h) gesture.current = { kind: "cropMove", sx: ix, sy: iy, r0: { ...r } };
      else gesture.current = { kind: "cropNew", x0: ix, y0: iy };
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const p = local(e);
    // Keep the modifier feedback right even if the key went down while the page lacked focus.
    if (e.pointerType === "mouse") s.setHeldMode(modeFromKeys(e.shiftKey, e.altKey));
    if (!ptrs.current.has(e.pointerId)) {
      if (s.tool === "polygon" && poly.current.length && e.pointerType === "mouse") {
        hover.current = toImg(p.x, p.y);
        invalidate();
      }
      return;
    }
    ptrs.current.set(e.pointerId, p);
    const g = gesture.current;
    if (!g) return;
    if (g.kind === "pinch" && ptrs.current.size >= 2) {
      const [a, b] = [...ptrs.current.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const ns = Math.max(0.02, Math.min(MAX_SCALE, (g.s0 * d) / g.d0));
      view.scale = ns;
      view.tx = mx - g.ix * ns;
      view.ty = my - g.iy * ns;
      rebuildOverlays();
    } else if (g.kind === "pan") {
      view.tx = g.tx0 + p.x - g.sx;
      view.ty = g.ty0 + p.y - g.sy;
    } else if (g.kind === "tap") {
      if (g.panning || Math.hypot(p.x - g.sx, p.y - g.sy) > 8) {
        g.panning = true;
        view.tx = g.tx0 + p.x - g.sx;
        view.ty = g.ty0 + p.y - g.sy;
      }
    } else if (g.kind === "box") {
      const [x, y] = clampImg(toImg(p.x, p.y));
      g.x1 = x;
      g.y1 = y;
    } else if (g.kind === "lasso") {
      const last = g.pts[g.pts.length - 1];
      const [x, y] = clampImg(toImg(p.x, p.y));
      if (Math.hypot((x - last[0]) * view.scale, (y - last[1]) * view.scale) > 2.5) g.pts.push([x, y]);
    } else if (g.kind === "cropNew") {
      const img = s.image!;
      let [x, y] = clampImg(toImg(p.x, p.y));
      if (s.cropSquare) {
        const side = Math.max(Math.abs(x - g.x0), Math.abs(y - g.y0));
        const sx = x >= g.x0 ? 1 : -1, sy = y >= g.y0 ? 1 : -1;
        const maxX = sx > 0 ? img.width - g.x0 : g.x0;
        const maxY = sy > 0 ? img.height - g.y0 : g.y0;
        const sd = Math.min(side, maxX, maxY);
        x = g.x0 + sx * sd;
        y = g.y0 + sy * sd;
      }
      s.cropRect = { x: Math.min(x, g.x0), y: Math.min(y, g.y0), w: Math.abs(x - g.x0), h: Math.abs(y - g.y0) };
    } else if (g.kind === "cropMove") {
      const img = s.image!;
      const [x, y] = toImg(p.x, p.y);
      s.cropRect = {
        ...g.r0,
        x: Math.max(0, Math.min(img.width - g.r0.w, g.r0.x + x - g.sx)),
        y: Math.max(0, Math.min(img.height - g.r0.h, g.r0.y + y - g.sy)),
      };
    }
    invalidate();
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const had = ptrs.current.delete(e.pointerId);
    if (!had) return;
    lastCanvasUp.current = performance.now();
    const g = gesture.current;
    if (g?.kind === "pinch") {
      // lift one finger: continue as a pan with the remaining one (or end)
      if (ptrs.current.size === 1) {
        const [q] = [...ptrs.current.values()];
        gesture.current = { kind: "pan", sx: q.x, sy: q.y, tx0: view.tx, ty0: view.ty };
      } else gesture.current = null;
      s.emit();
      return;
    }
    gesture.current = null;
    if (!g || e.type === "pointercancel") {
      invalidate();
      return;
    }
    const p = local(e);
    if (g.kind === "box") {
      const w = Math.abs(g.x1 - g.x0), h = Math.abs(g.y1 - g.y0);
      if (w * view.scale < 4 && h * view.scale < 4) {
        if ((g.mode ?? s.selectMode) === "new") s.clearSelection();
      } else {
        s.applyShape({ kind: s.tool === "ellipse" ? "ellipse" : "rect", x: Math.min(g.x0, g.x1), y: Math.min(g.y0, g.y1), w, h }, g.mode);
      }
    } else if (g.kind === "lasso") {
      if (g.pts.length >= 3) s.applyShape({ kind: "poly", points: g.pts }, g.mode);
      else if ((g.mode ?? s.selectMode) === "new") s.clearSelection();
    } else if (g.kind === "polyTap") {
      if (Math.hypot(p.x - g.sx, p.y - g.sy) < 10) {
        const pt = clampImg(toImg(p.x, p.y));
        const corners = poly.current;
        const now = performance.now();
        const prev = lastPolyTap.current;
        const quick = !!prev && now - prev.t < DOUBLE_MS && Math.hypot(p.x - prev.x, p.y - prev.y) < 24;
        // nearest corner already placed, within the tap radius (screen px)
        let hit = -1, best = closeRadius.current;
        corners.forEach(([cx, cy], i) => {
          const d = Math.hypot((pt[0] - cx) * view.scale, (pt[1] - cy) * view.scale);
          if (d < best) (best = d), (hit = i);
        });
        // The first point closes the shape once it has 3 corners. Taps on any other placed corner
        // never add a duplicate point: a double-tap / double-click toggles that corner's rounding.
        const nearFirst = corners.length >= 3 && Math.hypot((pt[0] - corners[0][0]) * view.scale, (pt[1] - corners[0][1]) * view.scale) < closeRadius.current;
        if (nearFirst) {
          closePolygon();
          lastPolyTap.current = { t: now, x: p.x, y: p.y, idx: -1, added: false }; // swallow a 2nd tap
        } else if (prev?.idx === -1 && quick) {
          lastPolyTap.current = null; // second half of a double-click that just closed the shape
        } else if (hit >= 0) {
          if (quick && prev!.idx === hit && !prev!.added) {
            const r = new Set(polyRound.current);
            if (r.has(hit)) r.delete(hit);
            else r.add(hit);
            polyRound.current = r;
            lastPolyTap.current = null;
          } else {
            // a fresh tap on a corner (or the 2nd half of a double-click that placed it)
            lastPolyTap.current = quick && prev!.idx === hit ? null : { t: now, x: p.x, y: p.y, idx: hit, added: false };
          }
        } else {
          if (!corners.length) polyRound.current = new Set();
          poly.current = [...corners, pt];
          lastPolyTap.current = { t: now, x: p.x, y: p.y, idx: corners.length, added: true };
          setPolyCount(poly.current.length);
        }
      }
    } else if (g.kind === "tap" && !g.panning) {
      const [x, y] = toImg(p.x, p.y);
      const img = s.image!;
      if (x >= 0 && y >= 0 && x < img.width && y < img.height) s.selectColorAt(x, y, { mode: g.mode });
    } else if (g.kind === "cropNew" || g.kind === "cropMove") {
      const r = s.cropRect;
      if (r && (r.w * view.scale < 6 || r.h * view.scale < 6)) s.cropRect = null;
      s.emit();
    } else if (g.kind === "pan") {
      s.emit();
    }
    invalidate();
  };

  // wheel / trackpad (needs a non-passive listener) + Safari gesture events
  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const sx = e.clientX - r.left, sy = e.clientY - r.top;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      if (e.ctrlKey || e.metaKey) {
        zoomAt(Math.exp(-e.deltaY * unit * 0.01), sx, sy);
      } else {
        view.tx -= e.deltaX * unit;
        view.ty -= e.deltaY * unit;
        invalidate();
      }
    };
    let gScale = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      gScale = 1;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      if (ptrs.current.size > 0) return; // touch pinch is handled by pointer events
      const ge = e as Event & { scale: number; clientX: number; clientY: number };
      const r = c.getBoundingClientRect();
      zoomAt(ge.scale / gScale, ge.clientX - r.left, ge.clientY - r.top);
      gScale = ge.scale;
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    c.addEventListener("gesturestart", onGestureStart);
    c.addEventListener("gesturechange", onGestureChange);
    return () => {
      c.removeEventListener("wheel", onWheel);
      c.removeEventListener("gesturestart", onGestureStart);
      c.removeEventListener("gesturechange", onGestureChange);
    };
  }, [view, zoomAt, invalidate]);

  // keyboard shortcuts (desktop)
  useEffect(() => {
    const isField = (t: EventTarget | null) => t instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName);
    const down = (e: KeyboardEvent) => {
      if (e.key === "Shift" || e.key === "Alt") s.setHeldMode(modeFromKeys(e.shiftKey, e.altKey));
      if (isField(e.target)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.code === "Space") {
        spaceDown.current = true;
        e.preventDefault();
      } else if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault();
        void (e.shiftKey ? s.redo() : s.undo());
      } else if (mod && e.key.toLowerCase() === "y") {
        e.preventDefault();
        void s.redo();
      } else if ((e.key === "Delete" || e.key === "Backspace") && s.selection) {
        e.preventDefault();
        s.deleteSelection();
      } else if (e.key === "Escape") {
        if (poly.current.length) {
          poly.current = [];
          polyRound.current = new Set();
          lastPolyTap.current = null;
          polyMode.current = null;
          setPolyCount(0);
          invalidate();
        } else if (s.cropRect) {
          s.cropRect = null;
          s.emit();
        } else s.clearSelection();
      } else if (e.key === "Enter") {
        if (poly.current.length >= 3) closePolygon();
        else if (s.tool === "crop" && s.cropRect) void s.crop(s.cropRect);
      } else if (mod && e.key.toLowerCase() === "a") {
        e.preventDefault();
        s.selection = null;
        s.invertSelection(); // nothing inverted = everything
      } else if (!mod && (e.key === "+" || e.key === "=")) zoomAt(1.25, view.width / 2, view.height / 2);
      else if (!mod && e.key === "-") zoomAt(0.8, view.width / 2, view.height / 2);
      else if (!mod && e.key === "0") fit();
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space") spaceDown.current = false;
      if (e.key === "Shift" || e.key === "Alt") s.setHeldMode(modeFromKeys(e.shiftKey, e.altKey));
    };
    // Keys released while the window is in the background never send keyup.
    const blur = () => s.setHeldMode(null);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, [s, view, zoomAt, fit, invalidate, closePolygon]);

  // drag and drop (desktop)
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDrag(false);
    const f = e.dataTransfer.files?.[0];
    if (f) void s.loadFile(f);
  };

  const hint =
    s.tool === "color"
      ? s.limit
        ? "Tap a color inside the orange area"
        : "Tap a color to select it"
      : s.tool === "polygon"
        ? polyCount >= 3
          ? touchUI
            ? "Double-tap a corner to round it. Tap the first point or \u2713 to finish."
            : "Double-click a corner to round it. Click the first point or \u2713 to finish."
          : touchUI
            ? "Tap to add corner points"
            : "Click to add corner points"
        : s.tool === "lasso"
          ? "Draw around the area"
          : s.tool === "crop"
            ? s.cropRect
              ? "Drag inside to move, or draw again"
              : "Drag to draw the crop"
            : s.tool === "rect" || s.tool === "ellipse"
              ? "Drag to select"
              : null;

  const cursorClass = s.tool === "move" ? styles.canvasMove : styles.canvasDraw;

  // "+ Add" / "− Subtract" badge while a modifier is held (or a polygon started with one is open).
  const selTool = s.tool === "color" || s.tool === "rect" || s.tool === "ellipse" || s.tool === "lasso" || s.tool === "polygon";
  const badgeMode = selTool ? (s.tool === "polygon" && polyCount > 0 && polyMode.current) || s.heldMode : null;
  const badge = badgeMode === "add" ? "+ Add" : badgeMode === "subtract" ? "\u2212 Subtract" : null;

  return (
    <div
      ref={wrapRef}
      className={`${styles.stage} ${drag ? styles.dropActive : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={onDrop}
    >
      <canvas
        ref={canvasRef}
        className={`${styles.canvas} ${cursorClass}`}
        data-agent="editor-canvas"
        aria-label="Image editor"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onContextMenu={(e) => e.preventDefault()}
      />
      {s.image && hint && <div className={styles.stageHint}>{hint}</div>}
      {s.image && badge && (
        <div className={`${styles.modeBadge} ${badgeMode === "subtract" ? styles.modeBadgeSub : ""}`} data-agent="select-mode-badge" aria-live="polite">
          {badge}
        </div>
      )}
      {s.image && (
        <div className={styles.zoomBar}>
          <button type="button" className={styles.floatBtn} data-agent="zoom-in" aria-label="Zoom in" onClick={() => zoomAt(1.4, view.width / 2, view.height / 2)}>
            <Icon.plus />
          </button>
          <button type="button" className={styles.floatBtn} data-agent="zoom-out" aria-label="Zoom out" onClick={() => zoomAt(1 / 1.4, view.width / 2, view.height / 2)}>
            <Icon.minus />
          </button>
          <button type="button" className={styles.floatBtn} data-agent="zoom-fit" aria-label="Fit to screen" onClick={fit}>
            <Icon.fit />
          </button>
          {s.tool === "polygon" && polyCount >= 3 && (
            <button type="button" className={styles.floatBtn} data-agent="polygon-close" aria-label="Close shape" onClick={onCloseButton}>
              <Icon.check />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
