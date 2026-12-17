"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { TRANSPARENT } from "../quantize";
import { drawDesign } from "../stitchPreview";
import { rankThreads, threadLabel } from "../threads";
import { hexToLab } from "../color";
import { Icon } from "./icons";
import styles from "./studio.module.css";
import { sizeCanvas, useStudio } from "./useStudio";

const FABRIC = "#f4f2ec";

/** Simulated-stitch preview of the reduced design. Tap a region to select its color. */
export function ThreadsView() {
  const s = useStudio();
  const wrap = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLCanvasElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const layout = useRef({ dx: 0, dy: 0, dw: 0, dh: 0 });

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setBox({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const q = s.q;
  const { derivedVersion } = s;
  const mode = s.ts.previewMode;
  const showRemoved = s.ts.showRemoved;
  useEffect(() => {
    const c = ref.current;
    if (!c || !q || !s.map || !box.w) return;
    const dpr = sizeCanvas(c, box.w, box.h);
    const ctx = c.getContext("2d")!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#ececea";
    ctx.fillRect(0, 0, c.width, c.height);
    const pad = 18 * dpr;
    const sc = Math.min((c.width - pad * 2) / q.w, (c.height - pad * 2) / q.h);
    const dw = q.w * sc, dh = q.h * sc;
    const dx = (c.width - dw) / 2, dy = (c.height - dh) / 2;
    layout.current = { dx: dx / dpr, dy: dy / dpr, dw: dw / dpr, dh: dh / dpr };
    // fabric swatch behind the design
    ctx.fillStyle = FABRIC;
    ctx.shadowColor = "rgba(0,0,0,0.12)";
    ctx.shadowBlur = 8 * dpr;
    ctx.fillRect(dx - 10 * dpr, dy - 10 * dpr, dw + 20 * dpr, dh + 20 * dpr);
    ctx.shadowColor = "transparent";
    const pxPerMm = dw / s.size.width_mm;
    drawDesign(ctx, s.map, q.w, q.h, s.groups, dx, dy, dw, dh, { mode, pxPerMm });
    if (showRemoved && s.speckCenters.length) {
      ctx.strokeStyle = "#e0007a";
      ctx.lineWidth = 2 * dpr;
      for (const [x, y] of s.speckCenters) {
        ctx.beginPath();
        ctx.arc(dx + (x / q.w) * dw, dy + (y / q.h) * dh, 6 * dpr, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }, [q, s, derivedVersion, mode, showRemoved, box]);

  const onTap = (e: React.MouseEvent) => {
    if (!q || !s.map) return;
    const r = ref.current!.getBoundingClientRect();
    const L = layout.current;
    const x = Math.floor(((e.clientX - r.left - L.dx) / L.dw) * q.w);
    const y = Math.floor(((e.clientY - r.top - L.dy) / L.dh) * q.h);
    if (x < 0 || y < 0 || x >= q.w || y >= q.h) return;
    const g = s.map[y * q.w + x];
    if (g !== TRANSPARENT && s.groups[g]) s.toggleGroupSelected(s.groups[g].key);
  };

  return (
    <div ref={wrap} className={styles.stage}>
      <canvas ref={ref} className={styles.canvas} data-agent="threads-preview" onClick={onTap} aria-label="Stitch preview" />
    </div>
  );
}

export function ThreadPicker({ groupKey, onClose }: { groupKey: string; onClose: () => void }) {
  const s = useStudio();
  const g = s.groups.find((x) => x.key === groupKey);
  const [query, setQuery] = useState("");
  const ranked = useMemo(() => (g ? rankThreads(hexToLab(g.sourceHex), s.threadsList) : []), [g, s.threadsList]);
  if (!g) return null;
  const ql = query.trim().toLowerCase();
  const list = ql ? ranked.filter((r) => r.thread.name.toLowerCase().includes(ql) || r.thread.catalog.includes(ql)) : ranked;
  return (
    <div className={styles.backdrop} onClick={onClose}>
      <div className={styles.sheet} role="dialog" aria-modal="true" aria-label="Choose a thread" onClick={(e) => e.stopPropagation()}>
        <div className={styles.sheetHead}>
          <h2>Choose a Brother thread</h2>
          <button type="button" className={styles.floatBtn} data-agent="thread-picker-close" aria-label="Close" onClick={onClose}>
            <Icon.close />
          </button>
        </div>
        <input
          className={styles.search}
          type="search"
          placeholder="Search by name or number"
          value={query}
          data-agent="thread-picker-search"
          onChange={(e) => setQuery(e.target.value)}
          autoComplete="off"
        />
        <p className={styles.note}>Sorted by closest match to the color in your picture.</p>
        <div className={styles.sheetScroll}>
          {list.map(({ thread: t, de }) => (
            <button
              key={t.catalog}
              type="button"
              className={styles.threadOption}
              data-agent={`thread-option-${t.catalog}`}
              onClick={() => {
                s.setGroupThread(g.key, t.catalog);
                onClose();
              }}
            >
              <span className={styles.chip} style={{ background: t.hex }} />
              <span className={t.catalog === g.catalog ? styles.threadCurrent : undefined}>
                #{t.catalog} {t.name}
                {t.catalog === g.catalog ? " (current)" : ""}
              </span>
              <span className={styles.threadDe}>{de < 3 ? "very close" : de < 8 ? "close" : ""}</span>
            </button>
          ))}
          {!list.length && <p className={styles.note}>No threads match.</p>}
        </div>
      </div>
    </div>
  );
}

export function ThreadsPanel() {
  const s = useStudio();
  const [picker, setPicker] = useState<string | null>(null);
  const est = s.estimates;
  const totalPx = s.areasPx.reduce((a, b) => a + b, 0) || 1;
  const n = s.ts.n;
  const shown = n ?? s.q?.autoN ?? 0;
  return (
    <>
      <div className={`${styles.counters} ${styles.stickyTop}`} data-agent="thread-counters">
        <div className={styles.counter}>
          <strong data-agent="count-colors">{est.colors}</strong>
          <span>colors</span>
        </div>
        <div className={styles.counter}>
          <strong data-agent="count-stitches">~{est.stitches >= 1000 ? `${(est.stitches / 1000).toFixed(1)}k` : est.stitches}</strong>
          <span>stitches</span>
        </div>
        <div className={styles.counter}>
          <strong data-agent="count-minutes">~{est.minutes}</strong>
          <span>minutes</span>
        </div>
      </div>

      <div className={styles.section}>
        <div className={styles.row} style={{ justifyContent: "space-between" }}>
          <span className={styles.sectionTitle}>Number of colors</span>
          <div className={styles.stepper}>
            <button type="button" className={`${styles.segBtn} ${n == null ? styles.segOn : ""}`} style={{ border: "1px solid var(--e-line)" }} aria-pressed={n == null} data-agent="colors-auto" onClick={() => void s.setColors(null)}>
              Auto
            </button>
            <button type="button" className={styles.floatBtn} aria-label="Fewer colors" data-agent="colors-minus" disabled={shown <= 1} onClick={() => void s.setColors(shown - 1)}>
              <Icon.minus />
            </button>
            <span className={styles.stepperValue} data-agent="colors-count">
              {shown}
            </span>
            <button type="button" className={styles.floatBtn} aria-label="More colors" data-agent="colors-plus" disabled={shown >= 12} onClick={() => void s.setColors(shown + 1)}>
              <Icon.plus />
            </button>
          </div>
        </div>
        <p className={styles.note}>Each color means rethreading by hand. Fewer is easier.</p>
      </div>

      <div className={styles.section}>
        <div className={styles.row} style={{ justifyContent: "space-between" }}>
          <span className={styles.sectionTitle}>Threads (tap to select)</span>
          {s.ts.ops.length > 0 && (
            <button type="button" className={styles.smallBtn} data-agent="palette-undo" onClick={() => s.undoPaletteEdit()}>
              <Icon.undo />
            </button>
          )}
        </div>
        <ul className={styles.swatchList} data-agent="palette">
          {s.groups.map((g, i) => {
            const sel = s.selectedGroups.includes(g.key);
            const pct = ((s.areasPx[i] || 0) / totalPx) * 100;
            return (
              <li key={g.key} className={`${styles.swatchRow} ${sel ? styles.swatchRowSelected : ""}`}>
                <button
                  type="button"
                  className={styles.swatchMain}
                  aria-pressed={sel}
                  data-agent={`swatch-${i}`}
                  data-hex={g.hex}
                  data-catalog={g.catalog}
                  onClick={() => s.toggleGroupSelected(g.key)}
                >
                  <span className={`${styles.chip} ${g.skip ? styles.chipSkip : ""}`} style={{ background: g.hex, color: "#fff" }}>
                    {sel && <Icon.check />}
                    <span className={styles.chipSrc} style={{ background: g.sourceHex }} title="Color in your picture" />
                  </span>
                  <span className={styles.swatchText}>
                    <span className={styles.swatchName}>{threadLabel(g)}</span>
                    <span className={styles.swatchMeta}>{g.skip ? "Not stitched (fabric shows)" : `${pct < 1 ? "<1" : Math.round(pct)}% of design`}</span>
                  </span>
                </button>
                <button type="button" className={styles.smallBtn} data-agent={`swatch-change-${i}`} onClick={() => setPicker(g.key)}>
                  Change
                </button>
                <button
                  type="button"
                  className={`${styles.smallBtn} ${g.skip ? styles.smallBtnOn : ""}`}
                  aria-pressed={g.skip}
                  data-agent={`swatch-skip-${i}`}
                  onClick={() => s.setGroupSkip(g.key, !g.skip)}
                >
                  {g.skip ? "Skipped" : "Skip"}
                </button>
              </li>
            );
          })}
        </ul>
        {s.selectedGroups.length > 0 && (
          <div className={styles.row}>
            <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} disabled={s.selectedGroups.length < 2} data-agent="merge-selected" onClick={() => s.mergeSelected()}>
              Merge {s.selectedGroups.length} colors
            </button>
            <button type="button" className={styles.btn} data-agent="clear-selected" onClick={() => { s.selectedGroups = []; s.emit(); }}>
              Clear
            </button>
          </div>
        )}
      </div>

      <div className={styles.section}>
        <div className={styles.slider}>
          <label htmlFor="emb-merge">Merge look-alikes</label>
          <input
            id="emb-merge"
            type="range"
            min={0}
            max={30}
            value={s.ts.autoMerge}
            data-agent="auto-merge"
            onChange={(e) => s.setThreadSetting("autoMerge", Number(e.target.value))}
          />
          <output>{s.ts.autoMerge === 0 ? "Off" : s.ts.autoMerge}</output>
        </div>
        <label className={styles.toggle}>
          <input type="checkbox" checked={s.ts.despeckle} data-agent="despeckle-toggle" onChange={(e) => s.setThreadSetting("despeckle", e.target.checked)} />
          Clean up specks too small to stitch
        </label>
        {s.ts.despeckle && (
          <label className={styles.toggle}>
            <input type="checkbox" checked={s.ts.showRemoved} data-agent="show-removed-toggle" onChange={(e) => s.setThreadSetting("showRemoved", e.target.checked)} />
            Show what was cleaned up ({s.speckCenters.length})
          </label>
        )}
        <div className={styles.seg} role="group" aria-label="Preview">
          <button type="button" className={`${styles.segBtn} ${s.ts.previewMode === "stitches" ? styles.segOn : ""}`} data-agent="preview-mode-stitches" onClick={() => s.setThreadSetting("previewMode", "stitches")}>
            Stitch preview
          </button>
          <button type="button" className={`${styles.segBtn} ${s.ts.previewMode === "flat" ? styles.segOn : ""}`} data-agent="preview-mode-flat" onClick={() => s.setThreadSetting("previewMode", "flat")}>
            Flat colors
          </button>
        </div>
      </div>

      <div className={styles.footer}>
        <button type="button" className={styles.btn} data-agent="prev-step" onClick={() => void s.goTo("edit")}>
          Back
        </button>
        <button type="button" className={`${styles.btn} ${styles.btnPrimary} ${styles.btnBig}`} data-agent="next-step" onClick={() => void s.goTo("size")}>
          Continue to Size
        </button>
      </div>
      {picker && <ThreadPicker groupKey={picker} onClose={() => setPicker(null)} />}
    </>
  );
}
