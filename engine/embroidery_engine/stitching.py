"""Design -> Ink/Stitch-parameterized SVG -> Ink/Stitch stitch plan -> our StitchPlan.

The SVG uses px user units (Ink/Stitch's convention, 96 dpi). Our objects are in mm
with the hoop center at the origin; a layer transform puts the hoop center in the
middle of a 100 x 100 mm page.
"""
from __future__ import annotations

import math
import numpy as np

from . import _inkstitch as ink
from .design import FILL, NODES, RUNNING, SATIN, TRIPLE, Design, StitchObject
from .errors import DigitizeError
from .geometry import HOOP_HALF, polygons_of
from .plan import JUMP, STITCH, TRIM, ColorRun, StitchPlan, normalize_moves

PX = ink.PIXELS_PER_MM
INKSTITCH_NS = "http://inkstitch.org/namespace"


# --------------------------------------------------------------------------- SVG
def _fmt(v: float) -> str:
    return f"{v * PX:.3f}"


def _path_d(coords, closed=False) -> str:
    pts = np.asarray(coords)
    s = "M " + " L ".join(f"{_fmt(x)},{_fmt(y)}" for x, y in pts)
    return s + (" Z" if closed else "")


def _poly_d(geom) -> str:
    parts = []
    for p in polygons_of(geom):
        parts.append(_path_d(np.asarray(p.exterior.coords)[:-1], True))
        for hole in p.interiors:
            parts.append(_path_d(np.asarray(hole.coords)[:-1], True))
    return " ".join(parts)


def _set_params(node, params: dict):
    for k, v in params.items():
        if v is None:
            continue
        if isinstance(v, bool):
            v = "true" if v else "false"
        node.set(f"{{{INKSTITCH_NS}}}{k}", str(v))


def _fill_params(obj: StitchObject, preset) -> dict:
    angle = obj.angle or 0.0
    p = {
        "angle": round(-angle, 2),                       # Ink/Stitch measures counter-clockwise
        "row_spacing_mm": preset.fill_spacing_mm,
        "max_stitch_length_mm": preset.fill_stitch_mm,
        "running_stitch_length_mm": 2.5,
        "expand_mm": preset.fill_pull_comp_mm,
        "fill_underlay": True,
        "fill_underlay_angle": round(-(angle + 90.0), 2),
        "fill_underlay_row_spacing_mm": preset.fill_underlay_spacing_mm,
        "fill_underlay_inset_mm": preset.fill_underlay_inset_mm,
        "fill_underlay_max_stitch_length_mm": preset.fill_stitch_mm,
        "staggers": 4,
        "underpath": True,
    }
    if preset.name == "dense":
        # towels: a second, crossing underlay layer flattens the pile
        p["fill_underlay_angle"] = f"{round(-(angle + 90.0), 2)} {round(-(angle + 45.0), 2)}"
    p.update(obj.params)
    return p


def _satin_params(obj: StitchObject, preset) -> dict:
    a, b = obj.rails
    w = float(np.median(np.hypot(*(np.asarray(a) - np.asarray(b)).T)))
    p = {
        "satin_column": True,
        "zigzag_spacing_mm": preset.satin_spacing_mm,
        "pull_compensation_mm": preset.satin_pull_comp_mm,
        "center_walk_underlay": w < 2.0,
        "contour_underlay": w >= 2.0,
        "zigzag_underlay": preset.satin_zigzag_underlay and w >= 3.0,
        "contour_underlay_inset_mm": 0.4 if w >= 3 else 0.25,
    }
    # Always cap: Ink/Stitch only splits stitches longer than this, and pull compensation
    # plus slanted rungs pushed some "6.5 mm" satins to 7-9 mm stitches (benchmark, ALGORITHM.md).
    p["max_stitch_length_mm"] = preset.satin_split_mm
    p["zigzag_underlay_max_stitch_length_mm"] = preset.satin_split_mm  # wide underlay zigzags were 7-8 mm
    p.update(obj.params)
    return p


def _running_params(obj: StitchObject, preset) -> dict:
    p = {"running_stitch_length_mm": preset.running_len_mm}
    if obj.kind == TRIPLE:
        p["bean_stitch_repeats"] = "1"
        p["running_stitch_length_mm"] = min(preset.running_len_mm, 2.0)
    p.update(obj.params)
    return p


def build_svg(design: Design):
    """Return an inkex SvgDocumentElement with one node per stitch object, in order."""
    import inkex
    page = 100 * PX
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" '
        'xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" '
        'xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" '
        f'xmlns:inkstitch="{INKSTITCH_NS}" width="100mm" height="100mm" viewBox="0 0 {page:.4f} {page:.4f}">'
        f'<metadata><inkstitch:inkstitch_svg_version>{ink.INKSTITCH_SVG_VERSION}</inkstitch:inkstitch_svg_version>'
        f'<inkstitch:min_stitch_len_mm>{design.preset.min_stitch_mm}</inkstitch:min_stitch_len_mm>'
        f'<inkstitch:collapse_len_mm>{design.preset.collapse_mm}</inkstitch:collapse_len_mm></metadata>'
        f'<g inkscape:groupmode="layer" inkscape:label="design" id="design" '
        f'transform="translate({HOOP_HALF * PX:.4f},{HOOP_HALF * PX:.4f})"/></svg>'
    )
    doc = inkex.load_svg(svg.encode("utf-8"))
    root = doc.getroot()
    layer = root.getElementById("design")
    preset = design.preset
    for i, obj in enumerate(design.objects):
        oid = f"o{i}"
        if obj.kind == NODES:
            g = inkex.Group()
            g.set("id", oid)
            layer.append(g)
            obj.build_nodes(g)
            continue
        node = inkex.PathElement()
        node.set("id", oid)
        if obj.label:
            node.set("{http://www.inkscape.org/namespaces/inkscape}label", obj.label)
        if obj.kind == FILL:
            node.set("d", _poly_d(obj.geom))
            node.set("style", f"fill:{obj.thread.hex};stroke:none;fill-rule:evenodd")
            _set_params(node, _fill_params(obj, preset))
        elif obj.kind == SATIN:
            a, b = obj.rails
            node.set("d", _path_d(a) + " " + _path_d(b))
            node.set("style", f"fill:none;stroke:{obj.thread.hex};stroke-width:{0.1 * PX:.3f}")
            _set_params(node, _satin_params(obj, preset))
        elif obj.kind in (RUNNING, TRIPLE):
            node.set("d", " ".join(_path_d(c) for c in obj.geom))
            node.set("style", f"fill:none;stroke:{obj.thread.hex};stroke-width:{0.1 * PX:.3f}")
            _set_params(node, _running_params(obj, preset))
        else:
            raise ValueError(f"unknown stitch object kind {obj.kind}")
        layer.append(node)
    return doc


# --------------------------------------------------------------------------- stitch plan
def run_inkstitch(design: Design) -> StitchPlan:
    doc = build_svg(design)
    root = doc.getroot()
    elements = ink.nodes_to_elements(ink.iterate_nodes(root))
    groups = []
    for i, el in enumerate(elements):
        nxt = elements[i + 1] if i + 1 < len(elements) else None
        try:
            groups.extend(el.embroider(groups[-1] if groups else None, nxt))
        except Exception as e:  # one bad object should not sink the design
            design.warn("TOO_SMALL_DETAIL", f"One shape could not be stitched and was skipped ({type(e).__name__}).",
                        _anchor_of(el))
    groups = [g for g in groups if g.stitches]
    if not groups:
        raise DigitizeError("nothing stitchable in this design")
    plan = ink.stitch_groups_to_stitch_plan(groups, collapse_len=design.preset.collapse_mm,
                                            min_stitch_len=design.preset.min_stitch_mm)
    ours = _convert(plan, design)
    if design.preset.travel_under:
        from .travel import hide_travel
        ours, _ = hide_travel(ours, regions=design.info.get("_regions"))
    return normalize_moves(ours)


def _anchor_of(el):
    try:
        bb = el.node.bounding_box()
        return ((bb.left + bb.right) / 2 / PX - HOOP_HALF, (bb.top + bb.bottom) / 2 / PX - HOOP_HALF)
    except Exception:
        return None


def _convert(plan, design: Design) -> StitchPlan:
    by_hex = {}
    for obj in design.objects:
        by_hex.setdefault(obj.thread.hex.lower(), obj.thread)
    preset = design.preset
    runs: list[ColorRun] = []
    for cb in plan.color_blocks:
        hexcol = "#%02x%02x%02x" % tuple(int(v) for v in cb.color.rgb)
        thread = by_hex.get(hexcol)
        if thread is None:
            from .threads import nearest
            thread = nearest(cb.color.rgb)
        run = ColorRun(thread)
        pending_trim = False
        for st in cb.stitches:
            if st.color_change or st.stop:
                continue
            if st.trim:
                pending_trim = True
                continue
            x = st.x / PX - HOOP_HALF
            y = st.y / PX - HOOP_HALF
            if not run.xs:
                run.xs.append(x)
                run.ys.append(y)
                run.cmds.append(JUMP)
                pending_trim = False
                continue
            d = math.hypot(x - run.xs[-1], y - run.ys[-1])
            if pending_trim or st.jump:
                if d < 1e-6 and not pending_trim:
                    continue
                if not pending_trim and d <= preset.collapse_mm:
                    run.xs.append(x)
                    run.ys.append(y)
                    run.cmds.append(STITCH)      # short hop: travel stitch
                    continue
                if pending_trim or d >= preset.trim_mm:
                    run.xs.append(run.xs[-1])
                    run.ys.append(run.ys[-1])
                    run.cmds.append(TRIM)
                run.xs.append(x)
                run.ys.append(y)
                run.cmds.append(JUMP)
                pending_trim = False
                continue
            if d < 0.05:
                continue  # duplicate needle point
            run.xs.append(x)
            run.ys.append(y)
            run.cmds.append(STITCH)
        if len(run.xs) > 1:
            if runs and runs[-1].thread == thread:
                prev = runs[-1]
                prev.xs.append(prev.xs[-1])
                prev.ys.append(prev.ys[-1])
                prev.cmds.append(TRIM)
                prev.xs.extend(run.xs)
                prev.ys.extend(run.ys)
                prev.cmds.extend(run.cmds)
            else:
                runs.append(run)
    return StitchPlan(runs)
