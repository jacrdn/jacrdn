"""Quality report (CONTRACT `report`)."""
from __future__ import annotations

import math

import numpy as np

from .geometry import HOOP_HALF
from .output import plan_bounds, stitch_lengths
from .plan import JUMP, STITCH, TRIM, StitchPlan

SPM = 650                 # SE700 practical speed, stitches per minute
COLOR_CHANGE_S = 30       # rethreading by hand
TRIM_S = 4                # automatic trim + restart
SHORT_MM = 0.3
LONG_MM = 7.0
MAX_COLORS = 6
MAX_TRIMS = 40
DENSITY_CELL_MM = 4.0
THREAD_MM = 0.4           # visual width of a 40 wt thread
LAYER_LIMIT = 8.0         # peak layers in a 4x4 mm cell. 14 commercial 4x4 designs peak at 2.6-7.4
                          # satin over fill ~ 2.5; Ink/Stitch's own script font peaks at ~4.6.
STACK_LAYERS = 3.2        # a cell above this is "stacked" (a 0.22 mm fill + underlay is ~2.4)
STACK_FRACTION = 0.3      # warn when this share is stacked (commercial designs: 0-22%)...
STACK_AREA_MM2 = 150      # ...and it is at least this big
MAX_STITCHES_100 = 60000  # hard sanity limit for a 100x100 mm hoop


def build_report(plan: StitchPlan, design_warnings: list[dict], extra: dict | None = None) -> dict:
    stitch_count = sum(sum(1 for c in r.cmds if c == STITCH) for r in plan.runs)
    trims = sum(sum(1 for c in r.cmds if c == TRIM) for r in plan.runs)
    jumps = sum(sum(1 for i, c in enumerate(r.cmds) if c == JUMP and i > 0) for r in plan.runs)
    colors = len(plan.runs)
    x0, y0, x1, y1 = plan_bounds(plan)
    warnings = list(design_warnings)
    errors = []

    tol = 0.05
    if x0 < -HOOP_HALF - tol or y0 < -HOOP_HALF - tol or x1 > HOOP_HALF + tol or y1 > HOOP_HALF + tol:
        errors.append({"code": "OUT_OF_HOOP",
                       "message": f"The design reaches {max(abs(x0), abs(x1), abs(y0), abs(y1)):.1f} mm from the hoop "
                                  f"center; the SE700 can only stitch within 50 mm (a 100 x 100 mm area). "
                                  f"Make it smaller or move it toward the center.",
                       "where_mm": [round((x0 + x1) / 2, 1), round((y0 + y1) / 2, 1)]})

    lengths = stitch_lengths(plan)
    n_short = int((lengths < SHORT_MM - 1e-6).sum()) if len(lengths) else 0
    n_long = int((lengths > LONG_MM + 1e-6).sum()) if len(lengths) else 0
    if n_short > max(20, 0.01 * stitch_count):
        warnings.append({"code": "SHORT_STITCHES",
                         "message": f"{n_short} stitches are shorter than {SHORT_MM} mm; they can bunch up or break thread."})
    if n_long:
        warnings.append({"code": "LONG_STITCHES",
                         "message": f"{n_long} stitches are longer than {LONG_MM:.0f} mm; long stitches can snag. "
                                    f"Consider making wide satin areas narrower."})
    if colors > MAX_COLORS:
        warnings.append({"code": "TOO_MANY_COLORS",
                         "message": f"{colors} thread colors means {colors - 1} rethreading stops. "
                                    f"Try merging similar colors (3 to 6 is typical)."})
    if trims > MAX_TRIMS:
        warnings.append({"code": "TOO_MANY_TRIMS",
                         "message": f"{trims} thread trims. Small separate pieces each need a trim; "
                                    f"removing tiny details or merging colors will make it sew faster."})

    density = _coverage(plan)
    if density["max"] > LAYER_LIMIT:
        warnings.append({"code": "TOO_DENSE",
                         "message": f"Some spots are covered by about {density['max']:.1f} layers of thread (over "
                                    f"{LAYER_LIMIT:.0f}); the fabric may pucker or the needle may break. Usually caused "
                                    f"by areas stacked on top of each other or very small, busy details.",
                         "where_mm": density["where"]})
    elif density["stacked_mm2"] > max(STACK_AREA_MM2, STACK_FRACTION * density["covered_mm2"]):
        warnings.append({"code": "TOO_DENSE",
                         "message": f"About {density['stacked_mm2']:.0f} mm\u00b2 of the design has two or more full "
                                    f"layers of stitching on top of each other; it will be stiff and may pucker."})
    area = (x1 - x0) * (y1 - y0)
    if stitch_count > MAX_STITCHES_100 * max(area, 1) / 10000 and stitch_count > 15000:
        warnings.append({"code": "TOO_DENSE",
                         "message": f"{stitch_count} stitches is a lot for a {x1 - x0:.0f} x {y1 - y0:.0f} mm design."})

    minutes = stitch_count / SPM + (colors - 1) * COLOR_CHANGE_S / 60 + trims * TRIM_S / 60
    report = {
        "stitch_count": stitch_count,
        "color_changes": max(colors - 1, 0),
        "colors": colors,
        "trims": trims,
        "jumps": jumps,
        "width_mm": round(x1 - x0, 1),
        "height_mm": round(y1 - y0, 1),
        "bounds_mm": [round(v, 2) for v in (x0, y0, x1, y1)],
        "est_minutes": int(math.ceil(minutes)) if stitch_count else 0,
        "stitch_length_mm": {
            "min": round(float(lengths.min()), 2) if len(lengths) else 0,
            "max": round(float(lengths.max()), 2) if len(lengths) else 0,
            "short_count": n_short, "long_count": n_long,
        },
        "max_layers": round(density["max"], 2),
        "stacked_mm2": round(density["stacked_mm2"], 1),
        "covered_mm2": round(density["covered_mm2"], 1),
        "avg_stitches_per_mm2": round(stitch_count / max(density["covered_mm2"], 1e-6), 2),
        "color_order": [{"catalog": r.thread.catalog, "name": r.thread.name, "hex": r.thread.hex,
                         "stitches": sum(1 for c in r.cmds if c == STITCH)} for r in plan.runs],
        "warnings": _dedupe(warnings),
        "errors": errors,
    }
    if extra:
        report.update(extra)
    return report


def _coverage(plan: StitchPlan) -> dict:
    """Thread coverage per 2x2 mm cell, in layers: (thread length x thread width) / cell area."""
    seg_x, seg_y, seg_w = [], [], []
    for r in plan.runs:
        xs, ys, cs = np.asarray(r.xs), np.asarray(r.ys), np.asarray(r.cmds)
        if len(xs) < 2:
            continue
        ok = (cs[1:] == STITCH) & (cs[:-1] != TRIM)
        x0, y0, x1, y1 = xs[:-1][ok], ys[:-1][ok], xs[1:][ok], ys[1:][ok]
        L = np.hypot(x1 - x0, y1 - y0)
        n = np.maximum(1, np.ceil(L / 0.5)).astype(int)
        rep = np.repeat(np.arange(len(L)), n)
        t = (np.arange(n.sum()) - np.repeat(np.cumsum(n) - n, n) + 0.5) / np.repeat(n, n)
        seg_x.append(x0[rep] + (x1[rep] - x0[rep]) * t)
        seg_y.append(y0[rep] + (y1[rep] - y0[rep]) * t)
        seg_w.append((L / n)[rep])
    if not seg_x:
        return {"max": 0.0, "where": [0, 0], "covered_mm2": 0.0, "stacked_mm2": 0.0}
    px, py, pw = np.concatenate(seg_x), np.concatenate(seg_y), np.concatenate(seg_w)
    c = DENSITY_CELL_MM
    best = (0.0, [0.0, 0.0])
    covered = stacked = 0.0
    for off in (0.0, c / 2):  # two grid offsets so a hotspot on a cell border isn't split
        ix = np.floor((px + off) / c).astype(np.int64)
        iy = np.floor((py + off) / c).astype(np.int64)
        keys = (ix + 100000) * 200003 + (iy + 100000)
        uniq, inv = np.unique(keys, return_inverse=True)
        sums = np.bincount(inv, weights=pw)
        layers = sums * THREAD_MM / (c * c)
        if off == 0.0:
            covered = float((layers >= 0.3).sum() * c * c)
            stacked = float((layers > STACK_LAYERS).sum() * c * c)
        j = int(np.argmax(layers))
        if layers[j] > best[0]:
            gx = int(uniq[j] // 200003) - 100000
            gy = int(uniq[j] % 200003) - 100000
            best = (float(layers[j]), [round(gx * c - off + c / 2, 1), round(gy * c - off + c / 2, 1)])
    return {"max": best[0], "where": best[1], "covered_mm2": covered, "stacked_mm2": stacked}


def _dedupe(warnings):
    seen = set()
    out = []
    for w in warnings:
        key = (w["code"], w["message"])
        if key in seen:
            continue
        seen.add(key)
        out.append(w)
    return out
