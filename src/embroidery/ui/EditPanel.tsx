"use client";
import { useRef } from "react";
import type { Tool } from "../store";
import { Icon } from "./icons";
import styles from "./studio.module.css";
import { useStudio } from "./useStudio";

const TOOLS: { id: Tool; label: string; icon: () => JSX.Element }[] = [
  { id: "move", label: "Move", icon: Icon.move },
  { id: "color", label: "Color", icon: Icon.color },
  { id: "lasso", label: "Lasso", icon: Icon.lasso },
  { id: "polygon", label: "Polygon", icon: Icon.polygon },
  { id: "rect", label: "Box", icon: Icon.rect },
  { id: "ellipse", label: "Oval", icon: Icon.ellipse },
  { id: "crop", label: "Crop", icon: Icon.crop },
];

export function UploadButton({ big = false, label = "Choose a photo" }: { big?: boolean; label?: string }) {
  const s = useStudio();
  const ref = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={ref}
        className={styles.hiddenInput}
        type="file"
        accept="image/*,.heic,.heif,.svg"
        data-agent="upload-input"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void s.loadFile(f);
          e.target.value = "";
        }}
      />
      <button
        type="button"
        className={`${styles.btn} ${big ? `${styles.btnPrimary} ${styles.btnBig}` : ""}`}
        data-agent="upload-button"
        onClick={() => ref.current?.click()}
      >
        {label}
      </button>
    </>
  );
}

/** "Option" on a Mac keyboard, "Alt" elsewhere. */
function altKeyName() {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "Option" : "Alt";
}

export default function EditPanel() {
  const s = useStudio();
  if (!s.image) {
    return (
      <div className={styles.section}>
        <UploadButton big />
        <p className={styles.note} data-agent="paste-hint">
          Photos, clip art or drawings work best. On a computer you can also paste (Cmd+V) or drop an image here.
        </p>
      </div>
    );
  }
  const hasSel = !!s.selection;
  const selTool = s.tool === "rect" || s.tool === "ellipse" || s.tool === "lasso" || s.tool === "polygon" || s.tool === "color";
  return (
    <>
      <div className={styles.toolRow} role="toolbar" aria-label="Tools">
        {TOOLS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`${styles.tool} ${s.tool === t.id ? styles.toolActive : ""}`}
            aria-pressed={s.tool === t.id}
            data-agent={`tool-${t.id}`}
            onClick={() => s.setTool(t.id)}
          >
            <t.icon />
            {t.label}
          </button>
        ))}
      </div>

      {s.tool === "color" && (
        <div className={styles.section}>
          <div className={styles.slider}>
            <label htmlFor="emb-tol">Tolerance</label>
            <input
              id="emb-tol"
              type="range"
              min={1}
              max={50}
              value={s.tolerance}
              data-agent="color-tolerance"
              onChange={(e) => {
                s.tolerance = Number(e.target.value);
                s.emit();
              }}
            />
            <output>{s.tolerance}</output>
          </div>
          <div className={styles.row}>
            <div className={styles.seg} role="group" aria-label="Which pixels">
              <button type="button" className={`${styles.segBtn} ${s.contiguous ? styles.segOn : ""}`} aria-pressed={s.contiguous} data-agent="color-scope-touching" onClick={() => { s.contiguous = true; s.emit(); }}>
                Touching only
              </button>
              <button type="button" className={`${styles.segBtn} ${!s.contiguous ? styles.segOn : ""}`} aria-pressed={!s.contiguous} data-agent="color-scope-everywhere" onClick={() => { s.contiguous = false; s.emit(); }}>
                Everywhere
              </button>
            </div>
          </div>
          <p className={styles.note}>
            {s.limit ? "Only the area you drew (orange) is searched. " : "Tip: draw a lasso first to limit where colors are picked. "}
            {s.limit && (
              <button type="button" className={styles.btn} style={{ minHeight: 36 }} data-agent="color-limit-clear" onClick={() => s.clearLimit()}>
                Use whole image
              </button>
            )}
          </p>
        </div>
      )}

      {selTool && (
        <div className={styles.row}>
          <div className={styles.seg} role="group" aria-label="Selection mode">
            {(["new", "add", "subtract"] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={`${styles.segBtn} ${s.heldMode ? (s.heldMode === m ? styles.segHeld : "") : s.selectMode === m ? styles.segOn : ""}`}
                aria-pressed={s.selectMode === m}
                data-held={s.heldMode === m ? "true" : undefined}
                data-agent={`select-mode-${m}`}
                onClick={() => {
                  s.selectMode = m;
                  s.emit();
                }}
              >
                {m === "new" ? "New" : m === "add" ? "Add" : "Subtract"}
              </button>
            ))}
          </div>
          <p className={`${styles.note} ${styles.desktopOnly}`} style={{ flexBasis: "100%" }} data-agent="select-mode-tip">
            Hold Shift to add to the selection, {altKeyName()} to remove from it.
          </p>
        </div>
      )}

      {s.tool === "crop" && (
        <div className={styles.row}>
          <div className={styles.seg} role="group" aria-label="Crop shape">
            <button type="button" className={`${styles.segBtn} ${!s.cropSquare ? styles.segOn : ""}`} data-agent="crop-free" onClick={() => { s.cropSquare = false; s.emit(); }}>
              Free
            </button>
            <button
              type="button"
              className={`${styles.segBtn} ${s.cropSquare ? styles.segOn : ""}`}
              data-agent="crop-square"
              onClick={() => {
                s.cropSquare = true;
                if (s.cropRect) {
                  const side = Math.min(s.cropRect.w, s.cropRect.h);
                  s.cropRect = { ...s.cropRect, w: side, h: side };
                }
                s.emit();
              }}
            >
              Square
            </button>
          </div>
          <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} disabled={!s.cropRect} data-agent="crop-apply" onClick={() => s.cropRect && void s.crop(s.cropRect)}>
            Apply crop
          </button>
          {s.cropRect && (
            <button type="button" className={styles.btn} data-agent="crop-cancel" onClick={() => { s.cropRect = null; s.emit(); }}>
              Cancel
            </button>
          )}
        </div>
      )}

      <div className={styles.section}>
        <div className={styles.row}>
          <button type="button" className={`${styles.btn} ${styles.btnDanger}`} disabled={!hasSel} data-agent="action-delete" onClick={() => s.deleteSelection()}>
            <Icon.trash /> Delete
          </button>
          <button type="button" className={styles.btn} disabled={!hasSel} data-agent="action-keep" onClick={() => s.keepSelection()}>
            <Icon.keep /> Keep only
          </button>
          <button type="button" className={styles.btn} data-agent="selection-invert" onClick={() => s.invertSelection()}>
            <Icon.invert /> Invert
          </button>
          <button type="button" className={styles.btn} disabled={!hasSel} data-agent="selection-clear" onClick={() => s.clearSelection()}>
            Deselect
          </button>
        </div>
        <div className={styles.row}>
          <button type="button" className={styles.btn} data-agent="remove-background" onClick={() => s.removeBackground()}>
            <Icon.wand /> Remove background
          </button>
          <UploadButton label="Replace photo" />
          <button
            type="button"
            className={styles.btn}
            data-agent="start-over"
            onClick={() => {
              if (window.confirm("Start over? This clears the current design from this device.")) void s.startOver();
            }}
          >
            Start over
          </button>
        </div>
      </div>

      <div className={styles.footer}>
        <button type="button" className={`${styles.btn} ${styles.btnPrimary} ${styles.btnBig}`} data-agent="next-step" onClick={() => void s.goTo("threads")}>
          Continue to Threads
        </button>
      </div>
    </>
  );
}
