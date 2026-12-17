"""StitchPlan -> PES (v6 or v1) / DST bytes, preview PNG, and the CONTRACT stitch_plan JSON."""
from __future__ import annotations

import io

import numpy as np
import pystitch
from PIL import Image, ImageDraw

from .colors import hex_to_rgb
from .plan import JUMP, STITCH, TRIM, StitchPlan


def to_pattern(plan: StitchPlan) -> "pystitch.EmbPattern":
    pattern = pystitch.EmbPattern()
    last = (0.0, 0.0)
    for i, run in enumerate(plan.runs):
        t = run.thread
        th = pystitch.EmbThread()
        th.set_color(*t.rgb)
        th.description = t.name
        th.catalog_number = t.catalog
        th.brand = "Brother"
        th.chart = "Brother Embroidery"
        pattern.add_thread(th)
        if i > 0:
            pattern.add_stitch_absolute(pystitch.COLOR_CHANGE, last[0] * 10, last[1] * 10)
        for x, y, c in zip(run.xs, run.ys, run.cmds):
            if c == STITCH:
                pattern.add_stitch_absolute(pystitch.STITCH, x * 10, y * 10)
            elif c == JUMP:
                pattern.add_stitch_absolute(pystitch.JUMP, x * 10, y * 10)
            elif c == TRIM:
                pattern.add_stitch_absolute(pystitch.TRIM, x * 10, y * 10)
            last = (x, y)
    pattern.add_stitch_absolute(pystitch.END, last[0] * 10, last[1] * 10)
    return pattern


_WRITE_SETTINGS = {"full_jump": True, "trims": True}


def pes_bytes(plan: StitchPlan, version: int = 6) -> bytes:
    buf = io.BytesIO()
    settings = dict(_WRITE_SETTINGS, version=version)
    pystitch.write_pes(to_pattern(plan), buf, settings)
    return buf.getvalue()


def dst_bytes(plan: StitchPlan) -> bytes:
    buf = io.BytesIO()
    pystitch.write_dst(to_pattern(plan), buf, dict(_WRITE_SETTINGS))
    return buf.getvalue()


def plan_bounds(plan: StitchPlan):
    xs = [x for r in plan.runs for x, c in zip(r.xs, r.cmds) if c != TRIM]
    ys = [y for r in plan.runs for y, c in zip(r.ys, r.cmds) if c != TRIM]
    if not xs:
        return (0.0, 0.0, 0.0, 0.0)
    return (min(xs), min(ys), max(xs), max(ys))


def stitch_plan_json(plan: StitchPlan) -> dict:
    """CONTRACT stitch_plan: needle points per color in sewing order.

    `jumps_after` lists indices i such that the move from point i to i+1 is a jump
    (no thread laid). `trims_after` (extra) lists indices after which the thread is cut.
    """
    colors = []
    for run in plan.runs:
        pts, jumps, trims = [], [], []
        for x, y, c in zip(run.xs, run.ys, run.cmds):
            if c == TRIM:
                if pts:
                    trims.append(len(pts) - 1)
                continue
            if c == JUMP and pts:
                jumps.append(len(pts) - 1)
            pts.append([round(x, 2), round(y, 2)])
        t = run.thread
        colors.append({"catalog": t.catalog, "name": t.name, "hex": t.hex, "stitches": pts,
                       "jumps_after": jumps, "trims_after": sorted(set(trims))})
    b = plan_bounds(plan)
    return {"bounds_mm": [round(v, 2) for v in b], "colors": colors}


def preview_png(plan: StitchPlan, px_per_mm: float = 8.0, margin_mm: float = 3.0,
                background=(236, 232, 224, 255), max_px: int = 1000, show_jumps: bool = False) -> bytes:
    """Render a simple thread simulation (each stitch drawn as a shaded line)."""
    x0, y0, x1, y1 = plan_bounds(plan)
    w_mm = (x1 - x0) + 2 * margin_mm
    h_mm = (y1 - y0) + 2 * margin_mm
    px_per_mm = min(px_per_mm, max_px / max(w_mm, h_mm, 1e-6))
    ss = 3  # supersampling
    k = px_per_mm * ss
    W = max(1, int(round(w_mm * k)))
    H = max(1, int(round(h_mm * k)))
    img = Image.new("RGBA", (W, H), background)
    draw = ImageDraw.Draw(img)
    thread_w = max(1, int(round(0.38 * k)))
    core_w = max(1, int(round(0.2 * k)))

    def P(x, y):
        return ((x - x0 + margin_mm) * k, (y - y0 + margin_mm) * k)

    jump_segs = []
    last = None
    for run in plan.runs:
        rgb = hex_to_rgb(run.thread.hex)
        dark = tuple(int(c * 0.72) for c in rgb)
        light = tuple(int(c + (255 - c) * 0.35) for c in rgb)
        prev = None
        segs = []
        for x, y, c in zip(run.xs, run.ys, run.cmds):
            if c == TRIM:
                prev = None
                continue
            if c == JUMP:
                if last is not None:
                    jump_segs.append((P(*last), P(x, y)))
                prev = (x, y)
                last = prev
                continue
            if prev is not None:
                segs.append((P(*prev), P(x, y)))
            prev = (x, y)
            last = prev
        for a, b in segs:
            draw.line([a, b], fill=dark + (255,), width=thread_w)
        for a, b in segs:
            draw.line([a, b], fill=rgb + (255,), width=max(1, thread_w - 2 * ss // 2))
        for a, b in segs:
            draw.line([a, b], fill=light + (255,), width=core_w)
    if show_jumps:
        for a, b in jump_segs:
            draw.line([a, b], fill=(90, 90, 90, 255), width=max(1, ss))
    img = img.resize((max(1, W // ss), max(1, H // ss)), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def stitch_lengths(plan: StitchPlan) -> np.ndarray:
    out = []
    for run in plan.runs:
        xs, ys, cs = np.asarray(run.xs), np.asarray(run.ys), np.asarray(run.cmds)
        for i in range(1, len(xs)):
            if cs[i] == STITCH and cs[i - 1] != TRIM:
                out.append(np.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]))
    return np.asarray(out)
