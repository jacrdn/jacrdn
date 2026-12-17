"use client";
import { useEffect, useRef, useState } from "react";
import { canvasToBlob } from "../imageio";
import { HOOP_MM } from "../store";
import { Icon } from "./icons";
import styles from "./studio.module.css";
import { useStudio } from "./useStudio";

const MM_PER_IN = 25.4;
const VB = { x: -64, y: -64, w: 124, h: 124 }; // mm; room for rulers on top/left

/** Object URL of the flat design image, rebuilt when the design changes. */
export function useFlatUrl(): string | null {
  const s = useStudio();
  const [url, setUrl] = useState<string | null>(null);
  const { derivedVersion } = s;
  useEffect(() => {
    let alive = true;
    let made: string | null = null;
    const c = s.flatCanvas;
    if (!c) return;
    void canvasToBlob(c).then((b) => {
      if (!alive) return;
      made = URL.createObjectURL(b);
      setUrl(made);
    });
    return () => {
      alive = false;
      if (made) setTimeout(() => URL.revokeObjectURL(made!), 1000);
    };
  }, [s, derivedVersion]);
  return url;
}

type Drag =
  | { kind: "move"; px: number; py: number; c0: [number, number] }
  | { kind: "resize"; w0: number; h0: number }
  | { kind: "rotate" };

export function HoopView({ interactive = true }: { interactive?: boolean }) {
  const s = useStudio();
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<Drag | null>(null);
  const [snapped, setSnapped] = useState<{ x: boolean; y: boolean }>({ x: false, y: false });
  const url = useFlatUrl();
  const z = s.size;
  const inch = z.unit === "in";

  const toMm = (e: { clientX: number; clientY: number }): [number, number] => {
    const svg = svgRef.current!;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const m = svg.getScreenCTM();
    if (!m) return [0, 0];
    const p = pt.matrixTransform(m.inverse());
    return [p.x, p.y];
  };

  const local = (x: number, y: number): [number, number] => {
    const th = (-z.rotation * Math.PI) / 180;
    const dx = x - z.center[0], dy = y - z.center[1];
    return [dx * Math.cos(th) - dy * Math.sin(th), dx * Math.sin(th) + dy * Math.cos(th)];
  };

  const down = (kind: Drag["kind"]) => (e: React.PointerEvent) => {
    if (!interactive) return;
    e.stopPropagation();
    (e.target as Element).setPointerCapture(e.pointerId);
    const [x, y] = toMm(e);
    if (kind === "move") drag.current = { kind, px: x, py: y, c0: [...z.center] as [number, number] };
    else if (kind === "resize") drag.current = { kind, w0: z.width_mm, h0: z.height_mm };
    else drag.current = { kind };
  };

  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const [x, y] = toMm(e);
    if (d.kind === "move") {
      let cx = d.c0[0] + x - d.px;
      let cy = d.c0[1] + y - d.py;
      const sx = z.snap && Math.abs(cx) < 2.5;
      const sy = z.snap && Math.abs(cy) < 2.5;
      if (sx) cx = 0;
      if (sy) cy = 0;
      setSnapped({ x: sx, y: sy });
      s.setSize({ center: [Math.round(cx * 10) / 10, Math.round(cy * 10) / 10] });
    } else if (d.kind === "resize") {
      const [lx, ly] = local(x, y);
      const hw = d.w0 / 2, hh = d.h0 / 2;
      if (z.lockAspect) {
        const f = (Math.abs(lx) * hw + Math.abs(ly) * hh) / (hw * hw + hh * hh);
        s.setSize({ width_mm: Math.round(d.w0 * f * 10) / 10 });
      } else {
        s.setSize({ width_mm: Math.round(Math.abs(lx) * 20) / 10, height_mm: Math.round(Math.abs(ly) * 20) / 10 });
      }
    } else {
      let a = (Math.atan2(y - z.center[1], x - z.center[0]) * 180) / Math.PI + 90;
      if (z.snap) {
        const r = Math.round(a / 15) * 15;
        if (Math.abs(a - r) < 4) a = r;
      }
      s.setSize({ rotation: Math.round(a) });
    }
  };

  const up = () => {
    drag.current = null;
    setSnapped({ x: false, y: false });
  };

  const w = z.width_mm, h = z.height_mm;
  const [x0, y0, x1, y1] = s.designExtents;
  const outside = x0 < -50.01 || y0 < -50.01 || x1 > 50.01 || y1 > 50.01;
  const step = inch ? MM_PER_IN / 4 : 5;
  const major = inch ? MM_PER_IN : 10;
  const ticks: number[] = [];
  for (let v = 0; v <= 50.001; v += step) {
    ticks.push(v);
    if (v) ticks.push(-v);
  }
  const isMajor = (v: number) => Math.abs(v / major - Math.round(v / major)) < 1e-6;
  const handle = 2.2;
  const hit = 6;
  const corners: [number, number][] = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]];

  return (
    <svg
      ref={svgRef}
      className={styles.hoopSvg}
      viewBox={`${VB.x} ${VB.y} ${VB.w} ${VB.h}`}
      preserveAspectRatio="xMidYMid meet"
      data-agent="hoop-view"
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      role="img"
      aria-label={`Hoop view: design ${w} by ${h} mm`}
    >
      {/* hoop frame */}
      <rect x={-57} y={-57} width={114} height={114} rx={10} fill="none" stroke="#c4c4bf" strokeWidth={4} />
      <rect x={-50} y={-50} width={HOOP_MM} height={HOOP_MM} fill="#f6f4ee" stroke="#9a9a95" strokeWidth={0.35} />
      {/* grid */}
      {z.grid &&
        ticks.map((v) => (
          <g key={`g${v}`} stroke={isMajor(v) ? "#d6d3ca" : "#e7e4dc"} strokeWidth={isMajor(v) ? 0.25 : 0.15}>
            <line x1={v} y1={-50} x2={v} y2={50} />
            <line x1={-50} y1={v} x2={50} y2={v} />
          </g>
        ))}
      {/* center crosshair, like the hoop's center marks */}
      <g stroke={snapped.x || snapped.y ? "#2457d6" : "#8d8d88"} strokeWidth={0.3} strokeDasharray="1.5 1.2">
        <line x1={0} y1={-50} x2={0} y2={50} stroke={snapped.x ? "#2457d6" : undefined} />
        <line x1={-50} y1={0} x2={50} y2={0} stroke={snapped.y ? "#2457d6" : undefined} />
      </g>
      {/* rulers */}
      <g fontSize={2.6} fill="#66666b" stroke="#8d8d88" strokeWidth={0.2}>
        <rect x={-50} y={-63} width={100} height={4.5} fill="#fff" stroke="#d9d9d5" />
        <rect x={-63} y={-50} width={4.5} height={100} fill="#fff" stroke="#d9d9d5" />
        {ticks.map((v) => (
          <g key={`r${v}`}>
            <line x1={v} y1={-58.5} x2={v} y2={isMajor(v) ? -61 : -59.8} />
            <line x1={-58.5} y1={v} x2={isMajor(v) ? -61 : -59.8} y2={v} />
            {isMajor(v) && v !== 0 && (
              <>
                <text x={v + 0.5} y={-60.3} stroke="none">
                  {Math.round(Math.abs(inch ? v / MM_PER_IN : v))}
                </text>
                <text x={-62.6} y={v - 0.5} stroke="none">
                  {Math.round(Math.abs(inch ? v / MM_PER_IN : v))}
                </text>
              </>
            )}
          </g>
        ))}
        <text x={-62.8} y={-59.6} stroke="none" fontSize={2.2}>
          {inch ? "in" : "mm"}
        </text>
      </g>

      {/* design */}
      <g transform={`translate(${z.center[0]} ${z.center[1]}) rotate(${z.rotation})`}>
        <g transform={z.mirror ? "scale(-1 1)" : undefined}>
          {url && <image href={url} x={-w / 2} y={-h / 2} width={w} height={h} preserveAspectRatio="none" />}
        </g>
        <rect
          x={-w / 2}
          y={-h / 2}
          width={w}
          height={h}
          fill="transparent"
          stroke={outside ? "#b3261e" : "#2457d6"}
          strokeWidth={0.4}
          strokeDasharray="1.6 1.1"
          style={{ cursor: interactive ? "move" : "default" }}
          data-agent="design-body"
          onPointerDown={down("move")}
        />
        {interactive && (
          <>
            <line x1={0} y1={-h / 2} x2={0} y2={-h / 2 - 8} stroke="#2457d6" strokeWidth={0.35} />
            <g data-agent="rotate-handle" onPointerDown={down("rotate")} style={{ cursor: "grab" }}>
              <circle cx={0} cy={-h / 2 - 8} r={hit} fill="transparent" />
              <circle cx={0} cy={-h / 2 - 8} r={handle} fill="#fff" stroke="#2457d6" strokeWidth={0.5} />
            </g>
            {corners.map(([cx, cy], i) => (
              <g key={i} data-agent={`resize-handle-${i}`} onPointerDown={down("resize")} style={{ cursor: i % 2 ? "nesw-resize" : "nwse-resize" }}>
                <circle cx={cx} cy={cy} r={hit} fill="transparent" />
                <rect x={cx - handle} y={cy - handle} width={handle * 2} height={handle * 2} rx={0.6} fill="#fff" stroke="#2457d6" strokeWidth={0.5} />
              </g>
            ))}
          </>
        )}
      </g>
      {outside && <rect x={x0} y={y0} width={x1 - x0} height={y1 - y0} fill="none" stroke="#b3261e" strokeWidth={0.4} />}
    </svg>
  );
}

function fmt(mm: number, unit: "mm" | "in"): string {
  return unit === "in" ? (mm / MM_PER_IN).toFixed(2) : (Math.round(mm * 10) / 10).toString();
}

function NumField({ label, mm, unit, agent, onCommit }: { label: string; mm: number; unit: "mm" | "in"; agent: string; onCommit: (mm: number) => void }) {
  const [text, setText] = useState(fmt(mm, unit));
  const [focus, setFocus] = useState(false);
  useEffect(() => {
    if (!focus) setText(fmt(mm, unit));
  }, [mm, unit, focus]);
  const commit = () => {
    const v = parseFloat(text.replace(",", "."));
    if (Number.isFinite(v) && v > 0) onCommit(unit === "in" ? v * MM_PER_IN : v);
    else setText(fmt(mm, unit));
  };
  return (
    <label className={styles.field}>
      {label} ({unit})
      <input
        type="text"
        inputMode="decimal"
        enterKeyHint="done"
        value={text}
        data-agent={agent}
        onFocus={(e) => {
          setFocus(true);
          e.target.select();
        }}
        onBlur={() => {
          setFocus(false);
          commit();
        }}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            commit();
            (e.target as HTMLInputElement).blur();
          }
        }}
      />
    </label>
  );
}

export function SizePanel() {
  const s = useStudio();
  const z = s.size;
  const warnings = s.sizeWarnings;
  const fitHoop = () => {
    // largest size whose rotated outline fits within 98 x 98 mm, centered
    const [x0, y0, x1, y1] = s.designExtents;
    const f = Math.min(98 / (x1 - x0), 98 / (y1 - y0));
    s.setSize({ width_mm: Math.round(z.width_mm * f * 10) / 10, height_mm: Math.round(z.height_mm * f * 10) / 10, center: [0, 0] });
  };
  return (
    <>
      <div className={styles.toolRow} role="toolbar" aria-label="Position">
        <button type="button" className={styles.tool} data-agent="center" onClick={() => s.setSize({ center: [0, 0] })}>
          <Icon.center /> Center
        </button>
        <button type="button" className={styles.tool} data-agent="fit-hoop" onClick={fitHoop}>
          <Icon.fit /> Fill hoop
        </button>
        <button type="button" className={styles.tool} aria-label="Rotate left 90 degrees" data-agent="rotate-left" onClick={() => s.setSize({ rotation: Math.round(z.rotation / 90) * 90 - 90 })}>
          <Icon.rotateLeft /> Left 90°
        </button>
        <button type="button" className={styles.tool} aria-label="Rotate right 90 degrees" data-agent="rotate-right" onClick={() => s.setSize({ rotation: Math.round(z.rotation / 90) * 90 + 90 })}>
          <Icon.rotateRight /> Right 90°
        </button>
        <button type="button" className={`${styles.tool} ${z.mirror ? styles.toolActive : ""}`} aria-pressed={z.mirror} data-agent="mirror" onClick={() => s.setSize({ mirror: !z.mirror })}>
          <Icon.mirror /> Mirror
        </button>
      </div>
      <div className={styles.fieldRow}>
        <NumField label="Width" mm={z.width_mm} unit={z.unit} agent="size-width" onCommit={(v) => s.setSize({ width_mm: v })} />
        <NumField label="Height" mm={z.height_mm} unit={z.unit} agent="size-height" onCommit={(v) => s.setSize({ height_mm: v }, { fromHeight: true })} />
        <div className={styles.seg} role="group" aria-label="Units">
          <button type="button" className={`${styles.segBtn} ${z.unit === "mm" ? styles.segOn : ""}`} data-agent="size-unit-mm" onClick={() => s.setSize({ unit: "mm" })}>
            mm
          </button>
          <button type="button" className={`${styles.segBtn} ${z.unit === "in" ? styles.segOn : ""}`} data-agent="size-unit-in" onClick={() => s.setSize({ unit: "in" })}>
            in
          </button>
        </div>
      </div>
      <label className={styles.toggle}>
        <input type="checkbox" checked={z.lockAspect} data-agent="size-lock" onChange={(e) => s.setSize({ lockAspect: e.target.checked })} />
        Keep proportions
      </label>

      {warnings.length > 0 ? (
        <ul className={styles.warnList} data-agent="size-warnings">
          {warnings.map((w) => (
            <li key={w.code} className={w.level === "error" ? styles.err : styles.warn} data-code={w.code}>
              {w.message}
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.okMsg} data-agent="size-warnings">
          Fits the 4 x 4 in hoop.
        </p>
      )}

      <div className={styles.slider}>
        <label htmlFor="emb-rot">Rotate</label>
        <input id="emb-rot" type="range" min={-180} max={180} value={z.rotation} data-agent="rotation" onChange={(e) => s.setSize({ rotation: Number(e.target.value) })} />
        <output>{z.rotation}°</output>
      </div>
      <div className={styles.row}>
        <label className={styles.toggle}>
          <input type="checkbox" checked={z.grid} data-agent="grid-toggle" onChange={(e) => s.setSize({ grid: e.target.checked })} />
          Grid
        </label>
        <label className={styles.toggle}>
          <input type="checkbox" checked={z.snap} data-agent="snap-toggle" onChange={(e) => s.setSize({ snap: e.target.checked })} />
          Snap to center
        </label>
      </div>
      <p className={styles.note}>Drag the design to move it. Drag a corner to resize, or the round handle to rotate.</p>

      <div className={styles.footer}>
        <button type="button" className={styles.btn} data-agent="prev-step" onClick={() => void s.goTo("threads")}>
          Back
        </button>
        <button type="button" className={`${styles.btn} ${styles.btnPrimary} ${styles.btnBig}`} data-agent="next-step" onClick={() => void s.goTo("export")}>
          Continue to Export
        </button>
      </div>
    </>
  );
}
