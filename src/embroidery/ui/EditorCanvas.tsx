"use client";
// Canvas 2D editor: zoom/pan (pinch, drag, wheel, trackpad), selections, color select, crop.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CLOSING_EDGE,
  distToPath,
  EDGE_BEND_DEFAULT,
  modeFromKeys,
  outwardSign,
  polygonOutline,
  polygonParts,
  renderMaskOverlay,
  type Mask,
  type Pt,
  type SelectMode,
} from "../selection";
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
  | { kind: "bend"; key: number; sx: number; sy: number; moved: boolean } // dragging a curved stretch's handle
  | { kind: "cropNew"; x0: number; y0: number }
  | { kind: "cropMove"; sx: number; sy: number; r0: Box };

const MAX_SCALE = 40;
const DOUBLE_MS = 400; // two taps on the same polygon corner within this time toggle its rounding
const STRAIGHT_PX = 2; // a bend dragged to within this (screen px) of straight becomes straight
const SAME_POINT_PX = 2; // a polygon tap this close (screen px) to the last corner adds nothing (zero-length edge)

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
  // Last polygon tap: when, where (screen px), the placed corner it landed near (-1: none) and the
  // index of the corner it added (-1: none). Every tap adds a corner (so fine detail can be placed
  // close together), except on the first point of a 3+ corner shape, which closes it. Two taps on
  // the same placed corner within DOUBLE_MS undo the corner the first tap added and toggle that
  // corner between sharp and rounded.
  // `edge`: the stretch it landed on (key, see selection.ts Bends), or null. A double-tap on a stretch
  // curves it, or makes a curved one straight again.
  const lastPolyTap = useRef<{ t: number; x: number; y: number; near: number; edge: number | null; added: number } | null>(null);
  // Curved stretches of the open polygon: edge key -> bend (see selection.ts).
  const polyBend = useRef<Map<number, number>>(new Map());
  // How near (screen px) a tap must be to a stretch to curve it.
  const edgeRadius = useRef(12);
  // A tap on the first point closes the shape after DOUBLE_MS, so a double-tap there can round it.
  const closeTimer = useRef<number | null>(null);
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
    const closingLine = (...path: Pt[]) => {
      ctx.save();
      ctx.setLineDash([3, 5]);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "rgba(36,87,214,0.75)";
      ctx.beginPath();
      path.forEach((p, i) => (i ? ctx.lineTo(...p) : ctx.moveTo(...p)));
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
      // the next corner, unless the closing stretch is curved), with rounded corners drawn as
      // their arcs and curved stretches as their curves.
      const curvedClose = polyBend.current.has(CLOSING_EDGE);
      const ring = hv && !nearFirst && !curvedClose ? [...corners, hover.current!] : corners;
      const { arcs, edges } = polygonParts(ring, polyRound.current, polyBend.current, 1.5 / scale, ring.length >= 3);
      const open: Pt[] = [];
      arcs.forEach((arc, i) => {
        open.push(...arc);
        if (i < ring.length - 1) open.push(...edges[i].path.slice(1, -1));
      });
      const openS = open.map((p) => toS(...p));
      const closing = ring.length >= 3 ? edges[ring.length - 1].path.map((p) => toS(...p)) : [];
      dashed(() => {
        openS.forEach((p, i) => (i ? ctx.lineTo(...p) : ctx.moveTo(...p)));
        if (nearFirst) closing.slice(1).forEach((p) => ctx.lineTo(...p));
      }, false);
      if (closing.length && !nearFirst) closingLine(...closing);
      if (hv && !nearFirst && curvedClose) closingLine(pts[pts.length - 1], hv); // rubber band to the mouse
      // bend handles: small blue diamonds at the middle of curved stretches
      for (const e of edges) {
        if (!e.sag) continue;
        const [mx, my] = toS(...e.mid);
        ctx.beginPath();
        ctx.moveTo(mx, my - 6);
        ctx.lineTo(mx + 6, my);
        ctx.lineTo(mx, my + 6);
        ctx.lineTo(mx - 6, my);
        ctx.closePath();
        ctx.fillStyle = "#2457d6";
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 2;
        ctx.fill();
        ctx.stroke();
      }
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

  const cancelPendingClose = () => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  useEffect(() => () => cancelPendingClose(), []);

  // redraw on any store change
  useEffect(() => {
    if (s.tool !== "polygon" && poly.current.length) {
      cancelPendingClose();
      poly.current = [];
      polyRound.current = new Set();
      polyBend.current = new Map();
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

  // Stretches of the polygon drawn so far (with the closing one once there are 3 corners).
  const polyEdges = (step = 1) =>
    polygonParts(poly.current, polyRound.current, polyBend.current, step, poly.current.length >= 3).edges;
  const toggleBend = (key: number) => {
    const m = new Map(polyBend.current);
    if (m.has(key)) m.delete(key);
    else m.set(key, EDGE_BEND_DEFAULT * outwardSign(poly.current));
    polyBend.current = m;
  };
  // The curved stretch whose bend handle is under (sx, sy) screen px, unless a corner is nearer.
  const handleAt = (sx: number, sy: number): number | null => {
    const [ix, iy] = toImg(sx, sy);
    const r = closeRadius.current;
    if (poly.current.some(([cx, cy]) => Math.hypot((ix - cx) * view.scale, (iy - cy) * view.scale) < r)) return null;
    let key: number | null = null, best = r;
    for (const e of polyEdges()) {
      if (!e.sag) continue;
      const d = Math.hypot((ix - e.mid[0]) * view.scale, (iy - e.mid[1]) * view.scale);
      if (d < best) (best = d), (key = e.key);
    }
    return key;
  };

  const closePolygon = useCallback(() => {
    cancelPendingClose();
    if (poly.current.length >= 3)
      s.applyShape({ kind: "poly", points: polygonOutline(poly.current, polyRound.current, polyBend.current, 0.5) }, polyMode.current);
    poly.current = [];
    polyRound.current = new Set();
    polyBend.current = new Map();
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
    edgeRadius.current = e.pointerType === "mouse" ? 12 : 18;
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
      // A tap anywhere but the first point while a close is pending: close now, then this tap
      // starts the next shape (with the modifier held now).
      const c0 = poly.current[0];
      if (closeTimer.current !== null && c0 && Math.hypot((ix - c0[0]) * view.scale, (iy - c0[1]) * view.scale) >= closeRadius.current)
        closePolygon();
      if (!poly.current.length) polyMode.current = mode;
      const hk = handleAt(p.x, p.y);
      if (hk !== null) {
        gesture.current = { kind: "bend", key: hk, sx: p.x, sy: p.y, moved: false };
        hover.current = null;
      } else gesture.current = { kind: "polyTap", sx: p.x, sy: p.y };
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
        // over a bend handle a click doesn't place a corner, so don't preview one
        hover.current = handleAt(p.x, p.y) === null ? toImg(p.x, p.y) : null;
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
    } else if (g.kind === "bend") {
      if (!g.moved && Math.hypot(p.x - g.sx, p.y - g.sy) > 4) g.moved = true;
      const e = g.moved ? polyEdges().find((ed) => ed.key === g.key) : undefined;
      if (e && e.len > 1e-9) {
        // the handle follows the finger: sag = distance from the stretch's chord along its normal
        const [x, y] = toImg(p.x, p.y);
        const S = e.path[0], E = e.path[e.path.length - 1];
        const sag = (x - (S[0] + E[0]) / 2) * e.n[0] + (y - (S[1] + E[1]) / 2) * e.n[1];
        polyBend.current = new Map(polyBend.current).set(g.key, sag / e.len);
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
    } else if (g.kind === "bend") {
      const now = performance.now();
      if (g.moved) {
        const e = polyEdges().find((ed) => ed.key === g.key);
        if (e && Math.abs(e.sag) * view.scale < STRAIGHT_PX) {
          const m = new Map(polyBend.current);
          m.delete(g.key);
          polyBend.current = m;
        }
        lastPolyTap.current = null;
      } else {
        // a tap on the handle: a double-tap there makes the stretch straight again
        const prev = lastPolyTap.current;
        const quick = !!prev && now - prev.t < DOUBLE_MS && Math.hypot(p.x - prev.x, p.y - prev.y) < closeRadius.current;
        if (quick && prev!.edge === g.key) {
          toggleBend(g.key);
          lastPolyTap.current = null;
        } else lastPolyTap.current = { t: now, x: p.x, y: p.y, near: -1, edge: g.key, added: -1 };
      }
    } else if (g.kind === "polyTap") {
      if (Math.hypot(p.x - g.sx, p.y - g.sy) < 10) {
        const pt = clampImg(toImg(p.x, p.y));
        const corners = poly.current;
        const now = performance.now();
        const prev = lastPolyTap.current;
        const quick = !!prev && now - prev.t < DOUBLE_MS && Math.hypot(p.x - prev.x, p.y - prev.y) < closeRadius.current;
        // nearest corner already placed, within the tap radius (screen px)
        let near = -1, best = closeRadius.current;
        corners.forEach(([cx, cy], i) => {
          const d = Math.hypot((pt[0] - cx) * view.scale, (pt[1] - cy) * view.scale);
          if (d < best) (best = d), (near = i);
        });
        // nearest stretch within the edge radius (only when no corner is under the tap)
        let edge: number | null = null;
        if (near < 0) {
          let bestE = edgeRadius.current;
          for (const e of polyEdges(1 / view.scale)) {
            const d = distToPath(pt, e.path) * view.scale;
            if (d < bestE) (bestE = d), (edge = e.key);
          }
        }
        const nearFirst = corners.length >= 3 && Math.hypot((pt[0] - corners[0][0]) * view.scale, (pt[1] - corners[0][1]) * view.scale) < closeRadius.current;
        const toggle = (i: number) => {
          const r = new Set(polyRound.current);
          if (r.has(i)) r.delete(i);
          else r.add(i);
          polyRound.current = r;
        };
        if (closeTimer.current !== null && quick && prev!.near === 0) {
          // double-tap on the first point: keep drawing, round / un-round it
          cancelPendingClose();
          toggle(0);
          lastPolyTap.current = null;
        } else if (quick && (prev!.near >= 0 || prev!.edge !== null) && (prev!.added < 0 || prev!.added === corners.length - 1)) {
          // second half of a double-click / double-tap on a placed corner or a stretch: drop the
          // corner the first tap added (if any), then round the corner / curve the stretch
          if (prev!.added >= 0) {
            const kept = corners.length - 1;
            poly.current = corners.slice(0, -1);
            polyRound.current = new Set([...polyRound.current].filter((i) => i < kept));
            polyBend.current = new Map([...polyBend.current].filter(([k]) => k === CLOSING_EDGE || k < kept - 1));
            setPolyCount(kept);
          }
          if (prev!.near >= 0) toggle(prev!.near);
          else toggleBend(prev!.edge!);
          lastPolyTap.current = null;
        } else if (quick && prev!.added >= 0 && prev!.added === corners.length - 1) {
          // second half of a double-click on empty canvas: the first tap placed the one corner
          lastPolyTap.current = null;
        } else if (nearFirst) {
          cancelPendingClose();
          closeTimer.current = window.setTimeout(() => {
            closeTimer.current = null;
            closePolygon();
          }, DOUBLE_MS);
          lastPolyTap.current = { t: now, x: p.x, y: p.y, near: 0, edge: null, added: -1 };
        } else {
          const last = corners[corners.length - 1];
          if (last && Math.hypot((pt[0] - last[0]) * view.scale, (pt[1] - last[1]) * view.scale) < SAME_POINT_PX) {
            lastPolyTap.current = { t: now, x: p.x, y: p.y, near, edge, added: -1 };
          } else {
            if (!corners.length) {
              polyRound.current = new Set();
              polyBend.current = new Map();
            }
            poly.current = [...corners, pt];
            lastPolyTap.current = { t: now, x: p.x, y: p.y, near, edge, added: corners.length };
            setPolyCount(poly.current.length);
          }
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
          cancelPendingClose();
          poly.current = [];
          polyRound.current = new Set();
          polyBend.current = new Map();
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
            ? "Double-tap a line to curve it, or a corner to round it. Drag the dot to bend. Tap the first point or \u2713 to finish."
            : "Double-click a line to curve it, or a corner to round it. Drag the dot to bend. Click the first point or \u2713 to finish."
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
        data-polygon-corners={polyCount}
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
