"use client";
import { useEffect, useRef, useState } from "react";
import { isMock } from "../api";
import { CLOSING_EDGE, countSelected, outwardSign, polygonOutline, type Pt, type SelectMode } from "../selection";
import { STEPS, getStudio, type SizeState, type Step } from "../store";
import EditorCanvas from "./EditorCanvas";
import EditPanel from "./EditPanel";
import { ExportPanel, ExportView } from "./ExportStep";
import PasswordGate from "./PasswordGate";
import { Icon } from "./icons";
import { HoopView, SizePanel } from "./SizeStep";
import styles from "./studio.module.css";
import { ThreadsPanel, ThreadsView } from "./ThreadsStep";
import { useStudio } from "./useStudio";

/** Browser-agent API (see docs/embroidery/CONTRACT.md). */
function installAgentApi() {
  const s = getStudio();
  const ensureStep = async (step: Step) => {
    if (s.step !== step) await s.goTo(step);
  };
  const api = {
    version: 1,
    async loadImage(urlOrDataUrl: string) {
      await s.loadUrl(urlOrDataUrl);
      return s.getState();
    },
    async crop(rect: { x: number; y: number; width?: number; height?: number; w?: number; h?: number }) {
      await ensureStep("edit");
      return s.crop({ x: rect.x, y: rect.y, w: rect.width ?? rect.w ?? 0, h: rect.height ?? rect.h ?? 0 });
    },
    /** mode: "new" | "add" | "subtract" (default: the panel's mode), like Shift / Option-click. */
    async selectColor(o: { x: number; y: number; tolerance?: number; contiguous?: boolean; mode?: SelectMode }) {
      await ensureStep("edit");
      if (s.tool !== "color") s.setTool("color");
      return { selected_pixels: s.selectColorAt(o.x, o.y, { tolerance: o.tolerance, contiguous: o.contiguous, mode: o.mode }) };
    },
    /**
     * Select a rect / ellipse ({x, y, width, height}) or a polygon ({points: [[x, y], ...]}), in image pixels.
     * Polygon `rounded`: indices of corners to round, like double-clicking them in the polygon tool.
     * Polygon `curved`: [{edge, bend}] curves the stretch from corner `edge` to the next one (the
     * last wraps to the first); `bend` is the bow at its middle as a signed share of its length,
     * positive = outward. Double-clicking a stretch in the polygon tool uses 0.15.
     */
    async selectShape(o: {
      shape: "rect" | "ellipse" | "polygon";
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      points?: Pt[];
      rounded?: number[];
      curved?: { edge: number; bend: number }[];
      mode?: SelectMode;
    }) {
      await ensureStep("edit");
      if (o.shape === "polygon") {
        if (!o.points || o.points.length < 3) throw new Error("polygon needs at least 3 points");
        const n = o.points.length, out = outwardSign(o.points);
        const bends = new Map<number, number>();
        for (const c of o.curved ?? []) {
          const i = ((Math.trunc(c.edge) % n) + n) % n;
          if (Number.isFinite(c.bend) && c.bend) bends.set(i === n - 1 ? CLOSING_EDGE : i, c.bend * out);
        }
        const pts = polygonOutline(o.points, o.rounded ?? [], bends, 0.5);
        s.applyShape({ kind: "poly", points: pts }, o.mode);
      } else {
        s.applyShape({ kind: o.shape, x: o.x ?? 0, y: o.y ?? 0, w: o.width ?? 0, h: o.height ?? 0 }, o.mode);
      }
      return { selected_pixels: s.selection ? countSelected(s.selection) : 0 };
    },
    async deleteSelection() {
      await ensureStep("edit");
      return s.deleteSelection();
    },
    async keepSelection() {
      await ensureStep("edit");
      return s.keepSelection();
    },
    async removeBackground() {
      await ensureStep("edit");
      return s.removeBackground();
    },
    undo: () => s.undo(),
    redo: () => s.redo(),
    goTo: (step: Step) => s.goTo(step),
    async setColors(n: number | null) {
      await ensureStep("threads");
      await s.setColors(n);
      return s.getState().palette;
    },
    async mergeColors(ids: string[]) {
      await ensureStep("threads");
      const ok = s.mergeColors(ids);
      return { ok, palette: s.getState().palette };
    },
    async setThread(fromHexOrCatalog: string, catalog: string) {
      await ensureStep("threads");
      const k = fromHexOrCatalog.toLowerCase();
      const g = s.groups.find((x) => x.hex === k || x.catalog === fromHexOrCatalog || "#" + k === x.hex);
      if (g) s.setGroupThread(g.key, catalog);
      return !!g;
    },
    async skipColor(hexOrCatalog: string, skip = true) {
      await ensureStep("threads");
      const k = hexOrCatalog.toLowerCase();
      const g = s.groups.find((x) => x.hex === k || x.catalog === hexOrCatalog || "#" + k === x.hex);
      if (g) s.setGroupSkip(g.key, skip);
      return !!g;
    },
    async setSize(p: Partial<SizeState> & { width_mm?: number; height_mm?: number }) {
      await ensureStep("size");
      s.setSize(p, { fromHeight: p.height_mm != null && p.width_mm == null });
      s.flushRefresh();
      return { size: s.size, warnings: s.sizeWarnings };
    },
    async convert() {
      await ensureStep("export");
      const r = await s.convert();
      const st = s.getState();
      return r ? st.result : { error: st.need_password ? "auth_required" : st.convert_error };
    },
    async downloadPES() {
      return s.downloadPES({ preferShare: false });
    },
    getState: () => s.getState(),
  };
  (window as unknown as { embroidery: typeof api }).embroidery = api;
}

function StepBar() {
  const s = useStudio();
  return (
    <nav className={styles.steps} aria-label="Steps">
      {STEPS.map((st, i) => (
        <button
          key={st.id}
          type="button"
          className={`${styles.step} ${s.step === st.id ? styles.stepActive : ""}`}
          aria-current={s.step === st.id ? "step" : undefined}
          disabled={!s.canGoTo(st.id)}
          data-agent={`step-${st.id}`}
          onClick={() => void s.goTo(st.id)}
        >
          <span className={styles.stepNum}>{i + 1}</span>
          {st.label}
        </button>
      ))}
    </nav>
  );
}

export default function StudioApp() {
  const s = useStudio();
  const [mock, setMock] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const step = s.step;
  // Each step's controls start at the top.
  useEffect(() => {
    if (panelRef.current) panelRef.current.scrollTop = 0;
  }, [step]);

  useEffect(() => {
    setMock(isMock());
    installAgentApi();
    void s.init();
    // Match the browser chrome / overscroll color to the tool while it is open.
    const prev = document.body.style.background;
    document.body.style.background = "#ececea";
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && /^(INPUT|TEXTAREA)$/.test(t.tagName)) return;
      const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith("image/"));
      if (f) {
        e.preventDefault();
        void s.loadFile(f);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => {
      document.body.style.background = prev;
      window.removeEventListener("paste", onPaste);
    };
  }, [s]);

  let stage: JSX.Element;
  let panel: JSX.Element;
  if (s.step === "edit") {
    stage = s.image ? (
      <EditorCanvas />
    ) : (
      <div className={styles.stage}>
        <div className={styles.stageEmpty}>
          <h2>Make an embroidery file</h2>
          <p>Start with a photo or clip art. You&apos;ll pick thread colors, set the size, and get a PES file for Artspira.</p>
        </div>
      </div>
    );
    panel = <EditPanel />;
  } else if (s.step === "threads") {
    stage = <ThreadsView />;
    panel = <ThreadsPanel />;
  } else if (s.step === "size") {
    stage = (
      <div className={styles.stage}>
        <HoopView />
      </div>
    );
    panel = <SizePanel />;
  } else {
    stage = <ExportView />;
    panel = <ExportPanel />;
  }

  return (
    <div className={styles.root} data-agent="embroidery-studio" data-step={s.step} data-ready={s.ready ? "1" : "0"}>
      <header className={styles.head}>
        <div className={styles.titleRow}>
          <h1 className={styles.title}>Embroidery Studio</h1>
          {mock && <span className={styles.mockBadge}>Mock</span>}
          {s.step === "edit" && s.image && (
            <>
              <button type="button" className={styles.floatBtn} style={{ width: 40, height: 40 }} aria-label="Undo" data-agent="undo" disabled={!s.history.canUndo} onClick={() => void s.undo()}>
                <Icon.undo />
              </button>
              <button type="button" className={styles.floatBtn} style={{ width: 40, height: 40 }} aria-label="Redo" data-agent="redo" disabled={!s.history.canRedo} onClick={() => void s.redo()}>
                <Icon.redo />
              </button>
            </>
          )}
        </div>
        <StepBar />
      </header>
      <div className={styles.stageWrap}>
        {stage}
        {s.busy && (
          <div className={styles.busy} role="status">
            <span className={styles.spinner} /> {s.busy}
          </div>
        )}
        {s.toast && (
          <div className={styles.toast} role="status" data-agent="toast">
            {s.toast}
          </div>
        )}
      </div>
      <aside ref={panelRef} className={styles.panel} aria-label="Controls" data-agent={`panel-${s.step}`}>
        {panel}
      </aside>
      {s.auth !== "open" && <PasswordGate />}
    </div>
  );
}
