"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { EngineResult } from "../api";
import { threadLabel } from "../threads";
import type { Preset } from "../store";
import { Icon } from "./icons";
import { HoopView } from "./SizeStep";
import styles from "./studio.module.css";
import { sizeCanvas, useStudio } from "./useStudio";

const PLAY_SECONDS = 14;

function StitchPlayer({ result }: { result: EngineResult }) {
  const wrap = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLCanvasElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const colors = result.stitch_plan.colors;
  const total = useMemo(() => colors.reduce((s, c) => s + c.stitches.length, 0), [colors]);
  const [pos, setPos] = useState(total);
  const [playing, setPlaying] = useState(false);
  const jumpSets = useMemo(() => colors.map((c) => new Set(c.jumps_after)), [colors]);

  useEffect(() => setPos(total), [total]);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setBox({ w: r.width, h: r.height - 64 });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const tick = (t: number) => {
      const dt = (t - last) / 1000;
      last = t;
      setPos((p) => {
        const n = Math.min(total, p + (total / PLAY_SECONDS) * dt);
        if (n >= total) setPlaying(false);
        return n;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, total]);

  useEffect(() => {
    const c = ref.current;
    if (!c || !box.w || box.h <= 0) return;
    const dpr = sizeCanvas(c, box.w, box.h);
    const ctx = c.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#ececea";
    ctx.fillRect(0, 0, box.w, box.h);
    const sc = Math.min(box.w, box.h) / 112;
    const ox = box.w / 2, oy = box.h / 2;
    // hoop + fabric
    ctx.fillStyle = "#f6f4ee";
    ctx.fillRect(ox - 50 * sc, oy - 50 * sc, 100 * sc, 100 * sc);
    ctx.strokeStyle = "#c4c4bf";
    ctx.lineWidth = 3;
    ctx.strokeRect(ox - 53 * sc, oy - 53 * sc, 106 * sc, 106 * sc);
    ctx.strokeStyle = "#d0cdc4";
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(ox, oy - 50 * sc);
    ctx.lineTo(ox, oy + 50 * sc);
    ctx.moveTo(ox - 50 * sc, oy);
    ctx.lineTo(ox + 50 * sc, oy);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(0.8, 0.32 * sc);
    let left = Math.floor(pos);
    let needle: [number, number] | null = null;
    for (let ci = 0; ci < colors.length && left > 0; ci++) {
      const col = colors[ci];
      const n = Math.min(left, col.stitches.length);
      left -= n;
      ctx.strokeStyle = col.hex;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const [x, y] = col.stitches[i];
        const X = ox + x * sc, Y = oy + y * sc;
        if (i === 0 || jumpSets[ci].has(i - 1)) ctx.moveTo(X, Y);
        else ctx.lineTo(X, Y);
        needle = [X, Y];
      }
      ctx.stroke();
    }
    if (needle && pos < total) {
      ctx.fillStyle = "#b3261e";
      ctx.beginPath();
      ctx.arc(needle[0], needle[1], 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }, [pos, box, colors, jumpSets, total]);

  let acc = 0;
  let current = colors[colors.length - 1];
  for (const c of colors) {
    acc += c.stitches.length;
    if (pos <= acc) {
      current = c;
      break;
    }
  }

  return (
    <div ref={wrap} className={styles.stage}>
      <canvas ref={ref} className={styles.canvas} style={{ height: "calc(100% - 64px)" }} data-agent="stitch-player" aria-label="Stitch playback" />
      <div className={styles.playerBar}>
        <button
          type="button"
          className={styles.floatBtn}
          aria-label={playing ? "Pause" : "Play stitching"}
          data-agent="player-play"
          onClick={() => {
            if (!playing && pos >= total) setPos(0);
            setPlaying(!playing);
          }}
        >
          {playing ? <Icon.pause /> : <Icon.play />}
        </button>
        <input
          type="range"
          min={0}
          max={total}
          value={Math.floor(pos)}
          aria-label="Stitch position"
          data-agent="player-scrub"
          onChange={(e) => {
            setPlaying(false);
            setPos(Number(e.target.value));
          }}
        />
        <span className={styles.playerLabel}>
          {current && <span className={styles.chip} style={{ background: current.hex, width: 12, height: 12, display: "inline-block", marginRight: 4, verticalAlign: "middle" }} />}
          {Math.floor(pos).toLocaleString()}
        </span>
      </div>
    </div>
  );
}

export function ExportView() {
  const s = useStudio();
  if (s.result && !s.resultIsStale) return <StitchPlayer result={s.result} />;
  return (
    <div className={styles.stage}>
      <HoopView interactive={false} />
    </div>
  );
}

const PRESETS: { id: Preset; label: string }[] = [
  { id: "standard", label: "Woven" },
  { id: "light", label: "Stretchy knit" },
  { id: "dense", label: "Towel" },
];

export function ArtspiraHelp({ onClose }: { onClose: () => void }) {
  return (
    <div className={styles.backdrop} onClick={onClose}>
      <div className={styles.sheet} role="dialog" aria-modal="true" aria-label="Open in Artspira" onClick={(e) => e.stopPropagation()}>
        <div className={styles.sheetHead}>
          <h2>Open in Artspira</h2>
          <button type="button" className={styles.floatBtn} aria-label="Close" data-agent="help-close" onClick={onClose}>
            <Icon.close />
          </button>
        </div>
        <div className={styles.sheetScroll}>
          <ol>
            <li>Tap <strong>Download PES</strong>. On iPhone a share sheet opens.</li>
            <li>Pick <strong>Artspira</strong> if it is listed. If not, pick <strong>Save to Files</strong> and save it somewhere easy to find, like Downloads.</li>
            <li>In Artspira, open <strong>My Designs</strong> (or the import option) and choose the saved .pes file.</li>
            <li>Turn on the SE700, make sure it is on the same Wi-Fi, then send the design to the machine from Artspira.</li>
            <li>Thread the colors in the order shown in the list. The machine stops at each color change.</li>
          </ol>
          <p className={styles.note} style={{ marginTop: 12 }}>
            On a Mac, the file goes to Downloads. AirDrop it to the iPhone, or copy it to a USB stick for the machine.
          </p>
        </div>
      </div>
    </div>
  );
}

export function PasswordSheet() {
  const s = useStudio();
  const [pw, setPw] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!s.needPassword) return null;
  return (
    <div className={styles.backdrop}>
      <form
        className={styles.sheet}
        role="dialog"
        aria-modal="true"
        aria-label="Password"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!pw) return;
          setBusy(true);
          setErr(null);
          const msg = await s.submitPassword(pw);
          setBusy(false);
          if (msg) setErr(msg);
          else setPw("");
        }}
      >
        <h2>Password</h2>
        <p className={styles.note}>Type the Embroidery Studio password once. This device will remember it.</p>
        {/* hidden username so iOS Keychain saves the password under a stable name */}
        <input type="text" name="username" autoComplete="username" value="embroidery" readOnly tabIndex={-1} aria-hidden="true" className={styles.hiddenInput} />
        <input
          className={styles.search}
          type="password"
          name="password"
          autoComplete="current-password"
          placeholder="Password"
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          data-agent="password-input"
          autoFocus
          required
        />
        {err && <p className={styles.err}>{err}</p>}
        <div className={styles.footer}>
          <button type="button" className={styles.btn} data-agent="password-cancel" onClick={() => s.cancelPassword()}>
            Cancel
          </button>
          <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`} disabled={busy || !pw} data-agent="password-submit">
            {busy ? "Checking" : "Unlock"}
          </button>
        </div>
      </form>
    </div>
  );
}

export function ExportPanel() {
  const s = useStudio();
  const [help, setHelp] = useState(false);
  const r = s.result;
  const fresh = r && !s.resultIsStale;
  const sizeErrors = s.sizeWarnings.filter((w) => w.level === "error");
  return (
    <>
      <label className={styles.field}>
        Design name
        <input type="text" value={s.name} data-agent="design-name" onChange={(e) => s.setName(e.target.value)} autoComplete="off" />
      </label>
      <div className={styles.section}>
        <span className={styles.sectionTitle}>Fabric</span>
        <div className={styles.seg} role="group" aria-label="Fabric">
          {PRESETS.map((p) => (
            <button key={p.id} type="button" className={`${styles.segBtn} ${s.preset === p.id ? styles.segOn : ""}`} aria-pressed={s.preset === p.id} data-agent={`preset-${p.id}`} onClick={() => s.setPreset(p.id)}>
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {sizeErrors.map((w) => (
        <p key={w.code} className={styles.err}>
          {w.message}
        </p>
      ))}

      {!fresh && (
        <button
          type="button"
          className={`${styles.btn} ${styles.btnPrimary} ${styles.btnBig} ${styles.btnWide}`}
          disabled={s.converting || sizeErrors.length > 0}
          data-agent="convert"
          onClick={() => void s.convert()}
        >
          {s.converting ? (
            <>
              <span className={styles.spinner} /> Making stitches
            </>
          ) : r ? (
            "Convert again (design changed)"
          ) : (
            "Convert to stitches"
          )}
        </button>
      )}
      {s.convertError && (
        <p className={styles.err} data-agent="convert-error">
          {s.convertError}
        </p>
      )}

      {fresh && r && (
        <>
          <button type="button" className={`${styles.btn} ${styles.btnPrimary} ${styles.btnBig} ${styles.btnWide}`} disabled={!r.pes_base64} data-agent="download-pes" onClick={() => void s.downloadPES()}>
            Download PES
          </button>
          <p className={styles.note} data-agent="pes-filename">
            {s.pesFileName}
          </p>
          <div className={styles.row}>
            <button type="button" className={styles.btn} data-agent="artspira-help" onClick={() => setHelp(true)}>
              How to open in Artspira
            </button>
            {r.preview_png_base64 && (
              <button type="button" className={styles.btn} data-agent="download-preview" onClick={() => s.downloadPreview()}>
                Save preview picture
              </button>
            )}
          </div>

          <div className={styles.stats} data-agent="stats">
            <div className={styles.counter}>
              <strong>{r.report.stitch_count.toLocaleString()}</strong>
              <span>stitches</span>
            </div>
            <div className={styles.counter}>
              <strong>~{r.report.est_minutes}</strong>
              <span>minutes</span>
            </div>
            <div className={styles.counter}>
              <strong>{r.report.trims}</strong>
              <span>trims</span>
            </div>
            <div className={styles.counter}>
              <strong>{r.stitch_plan.colors.length}</strong>
              <span>colors</span>
            </div>
            <div className={styles.counter} style={{ gridColumn: "span 2" }}>
              <strong>
                {Math.round(r.report.width_mm * 10) / 10} x {Math.round(r.report.height_mm * 10) / 10} mm
              </strong>
              <span>
                {(r.report.width_mm / 25.4).toFixed(2)} x {(r.report.height_mm / 25.4).toFixed(2)} in
              </span>
            </div>
          </div>

          {(r.report.warnings.length > 0 || r.report.errors.length > 0) && (
            <ul className={styles.warnList} data-agent="result-warnings">
              {r.report.errors.map((e, i) => (
                <li key={`e${i}`} className={styles.err}>
                  {typeof e === "string" ? e : e.message}
                </li>
              ))}
              {r.report.warnings.map((w, i) => (
                <li key={`w${i}`} className={styles.warn} data-code={w.code}>
                  {w.message}
                </li>
              ))}
            </ul>
          )}

          <div className={styles.section}>
            <span className={styles.sectionTitle}>Thread order</span>
            <ol className={styles.orderList} data-agent="color-order">
              {r.stitch_plan.colors.map((c, i) => (
                <li key={i} className={styles.orderItem} data-catalog={c.catalog}>
                  <span className={styles.orderNum}>{i + 1}</span>
                  <span className={styles.chip} style={{ background: c.hex }} />
                  <span>{threadLabel(c)}</span>
                  <span className={styles.orderMeta}>{c.stitches.length.toLocaleString()}</span>
                </li>
              ))}
            </ol>
          </div>
        </>
      )}

      <div className={styles.footer}>
        <button type="button" className={styles.btn} data-agent="prev-step" onClick={() => void s.goTo("size")}>
          Back
        </button>
      </div>
      {help && <ArtspiraHelp onClose={() => setHelp(false)} />}
    </>
  );
}
