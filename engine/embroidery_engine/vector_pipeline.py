"""digitize_vector: shapes JSON (CONTRACT) or raw SVG -> Design.

Painter's model: later shapes sit on top of earlier ones. A fill under a later fill is
cut out (keeping `overlap_mm` underneath, so no gap opens). Satin, running stitch and
text are sewn on top without cutting what is below them. Sewing order keeps every
shape after the shapes it overlaps, and otherwise groups threads to save color changes.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import shapely
from shapely.geometry import LineString, Point, Polygon, box

from .centerline import offset_rails
from .design import FILL, NODES, RUNNING, SATIN, TRIPLE, Design, StitchObject
from .errors import DigitizeError, EngineInputError
from .geometry import clean, polygons_of
from .presets import get_preset
from .regions import fill_object, objects_for_area
from .sequencing import order
from .threads import Thread, resolve

STITCH_TYPES = ("auto", "fill", "satin", "running", "triple")
DEFAULT_SATIN_WIDTH = 3.0


@dataclass
class Prepared:
    """One input shape, normalized: closed areas and/or open lines in mm."""
    thread: Thread
    stitch: str
    area: object = None          # Polygon/MultiPolygon (closed shapes)
    lines: list | None = None    # list of (N,2) arrays (open paths)
    width: float | None = None   # satin / stroke width
    angle: float | None = None
    text: dict | None = None     # text shape
    label: str = ""


# --------------------------------------------------------------------------- helpers
def _num(sh, key, default=None, required=False):
    v = sh.get(key, default)
    if v is None:
        if required:
            raise EngineInputError(f"shape {sh.get('type')!r} needs '{key}'")
        return None
    try:
        v = float(v)
    except (TypeError, ValueError):
        raise EngineInputError(f"shape field '{key}' must be a number")
    if not math.isfinite(v):
        raise EngineInputError(f"shape field '{key}' must be finite")
    return v


def _points(sh, key="points", min_n=2):
    pts = sh.get(key)
    if not isinstance(pts, list) or len(pts) < min_n:
        raise EngineInputError(f"shape {sh.get('type')!r} needs at least {min_n} points")
    try:
        arr = np.array([[float(p[0]), float(p[1])] for p in pts], dtype=np.float64)
    except (TypeError, ValueError, IndexError):
        raise EngineInputError("points must be [[x, y], ...] numbers")
    if not np.isfinite(arr).all():
        raise EngineInputError("points must be finite")
    return arr


def _cubic(p0, p1, p2, p3, tol=0.05):
    est = (np.hypot(*(p1 - p0)) + np.hypot(*(p2 - p1)) + np.hypot(*(p3 - p2)))
    n = int(min(max(2, math.ceil(est / 0.4)), 200))
    t = np.linspace(0, 1, n + 1)[1:, None]
    return ((1 - t) ** 3) * p0 + 3 * ((1 - t) ** 2) * t * p1 + 3 * (1 - t) * t * t * p2 + t ** 3 * p3


def path_to_polylines(d: str, transform=None):
    """SVG path data -> [(coords (N,2), closed)], flattened (Beziers and arcs sampled)."""
    import inkex
    try:
        path = inkex.Path(d)
    except Exception as e:
        raise EngineInputError(f"bad path data: {e}") from e
    if transform is not None:
        path = path.transform(transform)
    out = []
    closes = []
    # track which subpaths end with Z
    for seg in path:
        letter = seg.letter.upper()
        if letter == "M":
            closes.append(False)
        elif letter == "Z" and closes:
            closes[-1] = True
    for i, sub in enumerate(path.to_superpath()):
        if not sub:
            continue
        pts = [np.array(sub[0][1], dtype=np.float64)]
        for a, b in zip(sub[:-1], sub[1:]):
            p0, c1, c2, p3 = (np.array(v, dtype=np.float64) for v in (a[1], a[2], b[0], b[1]))
            if np.allclose(c1, p0) and np.allclose(c2, p3):
                pts.append(p3)
            else:
                pts.extend(_cubic(p0, c1, c2, p3))
        c = np.array(pts)
        closed = (i < len(closes) and closes[i]) or (len(c) > 2 and np.hypot(*(c[0] - c[-1])) < 1e-3)
        if closed and np.hypot(*(c[0] - c[-1])) < 1e-6:
            c = c[:-1]
        if len(c) >= 2:
            out.append((c, bool(closed)))
    return out


def rings_to_area(rings):
    """Even-odd combination of closed rings -> Polygon/MultiPolygon."""
    area = Polygon()
    for c in rings:
        if len(c) < 3:
            continue
        p = shapely.make_valid(Polygon(c))
        area = area.symmetric_difference(p) if not area.is_empty else p
    return clean(area, min_area=0.01)


# --------------------------------------------------------------------------- shapes JSON
def _prepare_shape(sh: dict, idx: int) -> Prepared:
    if not isinstance(sh, dict):
        raise EngineInputError("each shape must be an object")
    typ = str(sh.get("type", "")).lower()
    stitch = str(sh.get("stitch", "auto")).lower()
    if stitch not in STITCH_TYPES:
        raise EngineInputError(f"unknown stitch type {stitch!r}")
    thread = resolve(sh.get("thread"), sh.get("hex") or sh.get("color"))
    width = _num(sh, "width")
    angle = _num(sh, "angle")
    label = f"{typ} {idx}"
    if typ == "circle":
        r = _num(sh, "r", required=True)
        if r <= 0:
            raise EngineInputError("circle r must be > 0")
        area = Point(_num(sh, "cx", 0), _num(sh, "cy", 0)).buffer(r, quad_segs=32)
        return Prepared(thread, stitch, area=area, width=width, angle=angle, label=label)
    if typ == "ellipse":
        rx, ry = _num(sh, "rx", required=True), _num(sh, "ry", required=True)
        area = shapely.affinity.scale(Point(_num(sh, "cx", 0), _num(sh, "cy", 0)).buffer(1, quad_segs=32), rx, ry)
        return Prepared(thread, stitch, area=area, width=width, angle=angle, label=label)
    if typ in ("rect", "rectangle"):
        x, y = _num(sh, "x", required=True), _num(sh, "y", required=True)
        w, h = _num(sh, "width" if "w" not in sh else "w", required=True), _num(sh, "height" if "h" not in sh else "h", required=True)
        return Prepared(thread, stitch, area=box(x, y, x + w, y + h), width=_num(sh, "stroke_width"), angle=angle,
                        label=label)
    if typ == "polygon":
        pts = _points(sh, min_n=3)
        return Prepared(thread, stitch, area=rings_to_area([pts]), width=width, angle=angle, label=label)
    if typ in ("line", "polyline"):
        pts = _points(sh)
        return Prepared(thread, stitch if stitch != "fill" else "running", lines=[pts], width=width, label=label)
    if typ == "path":
        d = sh.get("d")
        if not isinstance(d, str) or not d.strip():
            raise EngineInputError("path shape needs 'd'")
        polys = path_to_polylines(d)
        rings = [c for c, closed in polys if closed and len(c) >= 3]
        lines = [c for c, closed in polys if not closed]
        area = rings_to_area(rings) if rings else None
        return Prepared(thread, stitch, area=area, lines=lines or None, width=width, angle=angle, label=label)
    if typ == "text":
        return Prepared(thread, stitch, text=sh, label=label)
    raise EngineInputError(f"unknown shape type {typ!r}")


# --------------------------------------------------------------------------- raw SVG
def _svg_to_prepared(svg_text: str, req: dict) -> list[Prepared]:
    import inkex
    from inkex import ShapeElement
    if not isinstance(svg_text, str) or "<svg" not in svg_text:
        raise EngineInputError("svg must be an SVG document string")
    if len(svg_text) > 4_000_000:
        raise EngineInputError("svg is too large")
    try:
        doc = inkex.load_svg(svg_text.encode("utf-8"))
    except Exception as e:
        raise EngineInputError(f"could not parse SVG: {e}") from e
    svg = doc.getroot()
    mm_per_uu = _mm_per_user_unit(svg)
    tags = (inkex.PathElement, inkex.Rectangle, inkex.Circle, inkex.Ellipse, inkex.Polygon, inkex.Polyline,
            inkex.Line)
    out = []
    idx = 0
    for el in svg.iter():
        if not isinstance(el, tags) or not isinstance(el, ShapeElement):
            continue
        if any(a.tag_name in ("defs", "clipPath", "mask", "marker", "symbol", "pattern") for a in el.ancestors()):
            continue
        style = el.specified_style()
        if str(style.get("display", "")).strip() == "none" or str(style.get("visibility", "")).strip() == "hidden":
            continue
        try:
            tr = el.composed_transform()
            d = str(el.path.transform(tr))
        except Exception:
            continue
        polys = path_to_polylines(d)
        polys = [(c * mm_per_uu, closed) for c, closed in polys]
        catalog = el.get("data-thread")
        fill = style.get("fill")
        stroke = style.get("stroke")
        fill_hex = _color_hex(fill, style.get("fill-opacity"))
        stroke_hex = _color_hex(stroke, style.get("stroke-opacity"))
        if fill_hex is None and stroke_hex is None and el.get("style") is None and el.get("fill") is None:
            fill_hex = "#000000"  # SVG default fill is black
        rings = [c for c, closed in polys if len(c) >= 3]
        if fill_hex is not None and rings:
            area = rings_to_area(rings)
            if not area.is_empty:
                out.append(Prepared(resolve(catalog, fill_hex), "auto", area=area, label=f"svg fill {idx}"))
        if stroke_hex is not None:
            try:
                sw = float(style.get("stroke-width", 1)) * _scale_of(tr) * mm_per_uu
            except (TypeError, ValueError):
                sw = 0.3
            lines = [np.vstack([c, c[:1]]) if closed else c for c, closed in polys]
            if sw > 8.0:
                geom = shapely.union_all([LineString(c).buffer(sw / 2) for c in lines if len(c) >= 2])
                out.append(Prepared(resolve(catalog, stroke_hex), "auto", area=clean(geom), label=f"svg stroke {idx}"))
            else:
                kind = "satin" if sw >= 1.0 else ("triple" if sw >= 0.6 else "running")
                out.append(Prepared(resolve(catalog, stroke_hex), kind, lines=lines, width=sw if kind == "satin" else None,
                                    label=f"svg stroke {idx}"))
        idx += 1
    if not out:
        raise DigitizeError("the SVG has no visible shapes with a fill or stroke")
    return _fit(out, req)


def _mm_per_user_unit(svg) -> float:
    """From the root width/height and viewBox; user units are CSS px when unspecified."""
    from inkex.units import convert_unit
    px_mm = 25.4 / 96
    vb = svg.get("viewBox")
    width = svg.get("width")
    try:
        vbw = float(vb.replace(",", " ").split()[2]) if vb else None
    except (ValueError, IndexError):
        vbw = None
    if width and not str(width).strip().endswith("%"):
        try:
            w_mm = float(convert_unit(width, "mm"))
        except Exception:
            w_mm = None
        if w_mm and vbw:
            return w_mm / vbw
        if w_mm:
            return px_mm
    return px_mm


def _scale_of(tr) -> float:
    try:
        a, b, c, d = tr.a, tr.b, tr.c, tr.d
        return math.sqrt(abs(a * d - b * c)) or 1.0
    except Exception:
        return 1.0


def _color_hex(value, opacity=None):
    import inkex
    if value is None:
        return None
    s = str(value).strip().lower()
    if s in ("none", "transparent", "") or s.startswith("url("):
        return None
    try:
        if opacity is not None and float(opacity) == 0:
            return None
    except (TypeError, ValueError):
        pass
    try:
        c = inkex.Color(s).to_rgb()
        return "#%02x%02x%02x" % (int(c.red), int(c.green), int(c.blue))
    except Exception:
        return None


def _fit(items: list[Prepared], req: dict) -> list[Prepared]:
    """Center raw-SVG artwork on center_mm, scaled to width_mm/height_mm if given."""
    geoms = []
    for it in items:
        if it.area is not None:
            geoms.append(it.area)
        for c in it.lines or []:
            geoms.append(LineString(c) if len(c) >= 2 else Point(c[0]))
    x0, y0, x1, y1 = shapely.GeometryCollection(geoms).bounds
    w, h = max(x1 - x0, 1e-9), max(y1 - y0, 1e-9)
    s = 1.0
    tw, th = req.get("width_mm"), req.get("height_mm")
    if tw is not None and th is not None:
        s = min(float(tw) / w, float(th) / h)
    elif tw is not None:
        s = float(tw) / w
    elif th is not None:
        s = float(th) / h
    cx, cy = (req.get("center_mm") or [0, 0])[:2]
    ox, oy = (x0 + x1) / 2, (y0 + y1) / 2
    for it in items:
        if it.area is not None:
            it.area = shapely.affinity.affine_transform(it.area, [s, 0, 0, s, cx - ox * s, cy - oy * s])
        if it.lines:
            it.lines = [np.column_stack([(c[:, 0] - ox) * s + cx, (c[:, 1] - oy) * s + cy]) for c in it.lines]
        if it.width:
            it.width *= s
    return items


# --------------------------------------------------------------------------- objects
def _text_object(it: Prepared, design: Design):
    from . import lettering
    sh = it.text
    text = sh.get("text")
    if not isinstance(text, str) or not text.strip():
        raise EngineInputError("text shape needs non-empty 'text'")
    family = lettering.get_family(sh.get("font", "default"))
    height = _num(sh, "height", 10.0)
    if height <= 0:
        raise EngineInputError("text height must be > 0")
    x, y = _num(sh, "x", 0.0), _num(sh, "y", 0.0)
    rendered = lettering.render(text, family, height, it.thread.hex, align=sh.get("align", "center"),
                                letter_spacing_mm=_num(sh, "letter_spacing", 0.0),
                                line_spacing_mm=_num(sh, "line_spacing", 0.0))
    bx0, by0, bx1, by1 = rendered.bbox_mm
    dx, dy = x - (bx0 + bx1) / 2, y - (by0 + by1) / 2
    if height < family.min_mm:
        design.warn("TEXT_TOO_SMALL",
                    f"'{text}' is {height:g} mm tall; {family.name} needs at least {family.min_mm:.0f} mm to stay "
                    f"readable when stitched.", (x, y))
    elif height > family.max_mm * 1.15:
        design.warn("TEXT_TOO_LARGE",
                    f"'{text}' is {height:g} mm tall; {family.name} is digitized for up to {family.max_mm:.0f} mm. "
                    f"Satin columns this wide can be loose.", (x, y))
    group = rendered.group
    from ._inkstitch import PIXELS_PER_MM

    def build(parent):
        group.set("transform", f"translate({dx * PIXELS_PER_MM:.4f},{dy * PIXELS_PER_MM:.4f}) scale({rendered.scale:.6f})")
        parent.append(group)

    foot = box(bx0 + dx, by0 + dy, bx1 + dx, by1 + dy)
    obj = StitchObject(NODES, it.thread, build_nodes=build, label=it.label, anchor=(bx0 + dx, (by0 + by1) / 2 + dy))
    design.info.setdefault("fonts_used", []).append({"text": text, "font": family.id, "variant": rendered.variant.folder,
                                                     "height_mm": height})
    return [obj], foot


def _line_objects(it: Prepared, design: Design, lines, stitch, width):
    objs = []
    preset = design.preset
    if stitch == "auto":
        if width is None:
            stitch = "running"
        elif width < preset.min_satin_mm:
            stitch = "triple" if width >= 0.6 else "running"
        elif width > 10.0:
            geom = clean(shapely.union_all([LineString(c).buffer(width / 2) for c in lines]))
            return [fill_object(p, it.thread, it.label) for p in polygons_of(geom)], geom
        else:
            stitch = "satin"
    foot_parts = []
    if stitch == "satin":
        w = width or DEFAULT_SATIN_WIDTH
        for c in lines:
            rails = offset_rails(c, w)
            if rails is None:
                continue
            objs.append(StitchObject(SATIN, it.thread, rails=rails, label=it.label, anchor=tuple(map(float, c[0]))))
            foot_parts.append(LineString(c).buffer(w / 2))
    else:
        kind = TRIPLE if stitch == "triple" else RUNNING
        good = [c for c in lines if len(c) >= 2]
        if good:
            objs.append(StitchObject(kind, it.thread, geom=good, label=it.label, anchor=tuple(map(float, good[0][0]))))
            foot_parts.extend(LineString(c).buffer(0.3) for c in good)
    return objs, (shapely.union_all(foot_parts) if foot_parts else None)


def _objects_for(it: Prepared, design: Design):
    """-> list of (objects, footprint, is_fill_area)."""
    out = []
    if it.text is not None:
        objs, foot = _text_object(it, design)
        out.append((objs, foot, False))
        return out
    if it.area is not None and not it.area.is_empty:
        st = it.stitch
        if st == "satin" and it.width:
            rings = []
            for p in polygons_of(it.area):
                rings.append(np.asarray(p.exterior.coords))
                rings.extend(np.asarray(h.coords) for h in p.interiors)
            objs, foot = _line_objects(it, design, rings, "satin", it.width)
            out.append((objs, foot, False))
        elif st in ("running", "triple"):
            rings = []
            for p in polygons_of(it.area):
                rings.append(np.asarray(p.exterior.coords))
                rings.extend(np.asarray(h.coords) for h in p.interiors)
            objs, foot = _line_objects(it, design, rings, st, None)
            out.append((objs, foot, False))
        else:
            for p in polygons_of(it.area):
                mode = st if st in ("fill", "satin") else "auto"
                objs, _ = objects_for_area(p, it.thread, design, label=it.label, mode=mode, angle=it.angle)
                if it.angle is not None:
                    for o in objs:
                        if o.kind == FILL:
                            o.angle = it.angle
                out.append((objs, p, True))
    if it.lines:
        objs, foot = _line_objects(it, design, it.lines, it.stitch, it.width)
        out.append((objs, foot, False))
    return out


def build_design(req: dict) -> Design:
    options = req.get("options") or {}
    design = Design([], get_preset(options))
    if req.get("svg") is not None:
        items = _svg_to_prepared(req.get("svg"), req)
    else:
        shapes = req.get("shapes")
        if not isinstance(shapes, list) or not shapes:
            raise EngineInputError("request needs 'shapes' (a non-empty list) or 'svg'")
        if len(shapes) > 2000:
            raise EngineInputError("too many shapes (max 2000)")
        items = [_prepare_shape(sh, i) for i, sh in enumerate(shapes)]

    # objects per input shape, in painter's order
    groups = []  # (shape index, objects, footprint, is_fill_area)
    for k, it in enumerate(items):
        for objs, foot, is_area in _objects_for(it, design):
            if objs:
                groups.append((k, objs, foot, is_area))
    if not groups:
        raise DigitizeError("no stitchable shapes")

    # cut fills that are covered by later fills (keep an overlap underneath)
    ov = design.preset.overlap_mm
    for gi, (k, objs, foot, is_area) in enumerate(groups):
        later = [g[2] for g in groups[gi + 1:] if g[3] and g[2] is not None and g[0] != k]
        if not later:
            continue
        cover = shapely.union_all(later).buffer(-ov)
        if cover.is_empty:
            continue
        for o in objs:
            if o.kind == FILL and o.geom.intersects(cover):
                o.geom = clean(o.geom.difference(cover), min_area=0.3)
        objs[:] = [o for o in objs if not (o.kind == FILL and o.geom.is_empty)]

    objects, owner, feet = [], [], []
    for gi, (k, objs, foot, _) in enumerate(groups):
        for o in objs:
            objects.append(o)
            owner.append(gi)
            feet.append(foot)
    if not objects:
        raise DigitizeError("everything is hidden under later shapes")

    before = set()
    for a in range(len(objects)):
        for b in range(a + 1, len(objects)):
            ga, gb = owner[a], owner[b]
            if ga == gb:
                if objects[a].kind == FILL and objects[b].kind != FILL:
                    before.add((a, b))
                continue
            fa, fb = feet[a], feet[b]
            if fa is None or fb is None or fa.intersects(fb):
                before.add((a, b))
    seq = order(objects, before)
    design.objects = [objects[i] for i in seq]
    return design


__all__ = ["build_design", "path_to_polylines"]
