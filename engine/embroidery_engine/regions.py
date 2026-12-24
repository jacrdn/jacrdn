"""Turn one colored area into stitch objects, choosing the stitch type by width.

  width < min_satin (~1 mm)        -> running / triple stitch along the centerline
                                       (or dropped, with TOO_SMALL_DETAIL)
  min_satin .. 3 mm, elongated     -> satin along the centerline (borders, stems, stripes)
  3 .. 6.5 mm, an even column      -> satin (letter strokes, bands: mean / max width >= 0.6,
                                       elongation >= 4)
  everything else                  -> tatami fill; narrow limbs (<= 3 mm wide) sticking out
                                       of the area (stems, thin tails) become satin

Commercial designs fill almost everything and keep satin for narrow borders: in 14
benchmark designs satin was 0-8% of the stitches of fill designs, with median satin
widths of 1.4-4.9 mm (ALGORITHM.md, "Benchmark"). Satin on 5-8 mm blobs (ears, tails)
fanned and cost ~25% extra stitches.
"""
from __future__ import annotations

import numpy as np
import shapely

from .centerline import centerline_strokes, satin_rails
from .design import FILL, RUNNING, SATIN, TRIPLE, Design, StitchObject
from .geometry import clean, max_inscribed_radius, polygons_of, principal_angle
from .threads import Thread

MIN_LINE_WIDTH = 0.35     # narrower than this is dropped (thread is ~0.4 mm)
SATIN_AUTO_MM = 3.0       # auto mode: elongated areas up to this wide are satin; also the limb width
SATIN_COLUMN_MM = 6.5     # ...and even columns (letter strokes, bands) up to this wide
COLUMN_UNIFORMITY = 0.6   # mean width (2 x area / perimeter) / max width, for a "column"
COLUMN_ELONGATION = 4.0   # area / width^2, for a "column"
NETWORK_THICK_SHARE = 0.35  # an area is a network of strokes with small knots (snowflake, vine,
NETWORK_MEAN_MM = 2.0       # swirl) when parts wider than SATIN_AUTO_MM are under this share of it,
                            # or its mean width (2 x area / perimeter) is under NETWORK_MEAN_MM: all satin


def _anchor(geom):
    p = geom.representative_point() if hasattr(geom, "representative_point") else geom.centroid
    return (float(p.x), float(p.y))


def fill_angle(poly) -> float:
    """Rows along the long axis; round-ish shapes get a diagonal."""
    rect = poly.minimum_rotated_rectangle
    if rect.geom_type == "Polygon":
        c = np.asarray(rect.exterior.coords)
        a = float(np.hypot(*(c[1] - c[0])))
        b = float(np.hypot(*(c[2] - c[1])))
        if max(a, b) / max(min(a, b), 1e-9) < 1.2:
            return 45.0
    return principal_angle(poly)


def fill_object(geom, thread, label="", angle=None, depth=0, params=None) -> StitchObject:
    return StitchObject(FILL, thread, geom=geom, angle=fill_angle(geom) if angle is None else angle,
                        label=label, anchor=_anchor(geom), depth=depth, params=params or {})


def satin_objects(poly, thread: Thread, design: Design, label="", depth=0, max_half_width=None):
    """Satin columns along the centerline of a narrow shape. Returns [] on failure."""
    preset = design.preset
    out = []
    for stroke in centerline_strokes(poly, overlap_mm=preset.overlap_mm):
        rails = satin_rails(stroke, poly, max_half_width=max_half_width)
        if rails is None:
            continue
        a, b = rails
        if len(a) < 2:
            continue
        out.append(StitchObject(SATIN, thread, rails=(a, b), label=label,
                                anchor=(float(a[0][0]), float(a[0][1])), depth=depth))
    return out


def line_objects(poly, thread, design: Design, label="", depth=0, width=None):
    width = 2 * max_inscribed_radius(poly) if width is None else width
    strokes = centerline_strokes(poly, overlap_mm=0.0, split_corners=False)
    lines = [s.coords for s in strokes if len(s.coords) >= 2]
    if not lines:
        return []
    kind = TRIPLE if width >= 0.6 else RUNNING
    return [StitchObject(kind, thread, geom=lines, label=label, anchor=(float(lines[0][0][0]), float(lines[0][0][1])),
                         depth=depth)]


def objects_for_area(poly, thread: Thread, design: Design, label="", depth=0, mode="auto", angle=None):
    """Stitch objects for one connected area (Polygon). Returns (objects, footprint)."""
    preset = design.preset
    r = max_inscribed_radius(poly)
    width = 2 * r
    where = _anchor(poly)

    if mode == "fill":
        return [fill_object(poly, thread, label, angle, depth)], poly
    if mode in ("running", "triple"):
        objs = line_objects(poly, thread, design, label, depth)
        for o in objs:
            o.kind = TRIPLE if mode == "triple" else RUNNING
        return objs, poly

    if width < MIN_LINE_WIDTH:
        design.warn("TOO_SMALL_DETAIL",
                    f"A {thread.name} detail only {width:.1f} mm wide is too thin to stitch and was left out.", where)
        return [], None
    if width < preset.min_satin_mm and mode == "auto":
        objs = line_objects(poly, thread, design, label, depth, width)
        if objs:
            design.info.setdefault("_thin", []).append(where)
        return objs, poly

    elongation = poly.area / max(width * width, 1e-9)
    if mode == "auto" and width > SATIN_AUTO_MM:
        return _fill_with_limbs(poly, thread, design, label, depth, angle, width, elongation)
    if mode == "satin" or (width <= preset.max_satin_mm and (elongation >= 1.8 or width < 2.5)):
        objs = satin_objects(poly, thread, design, label, depth)
        if objs:
            return objs, poly
        if width < 2.0:
            objs = line_objects(poly, thread, design, label, depth, width)
            return objs, poly
        return [fill_object(poly, thread, label, angle, depth)], poly
    # compact shape (dot, triangle, eye): a small fill sews flatter than a satin
    return [fill_object(poly, thread, label, angle, depth)], poly


def is_column(poly, width: float, elongation: float) -> bool:
    """Long and of even width (a stripe, a border band): satin reads well there."""
    if width > SATIN_COLUMN_MM or elongation < COLUMN_ELONGATION:
        return False
    mean_width = 2 * poly.area / max(poly.length, 1e-9)
    return mean_width / max(width, 1e-9) >= COLUMN_UNIFORMITY


def _fill_with_limbs(poly, thread, design, label, depth, angle, width, elongation):
    """Areas wider than SATIN_AUTO_MM: fill, except an even column up to SATIN_COLUMN_MM.
    Thin limbs (<= SATIN_AUTO_MM) sticking out of the area become satin."""
    preset = design.preset
    if is_column(poly, width, elongation):
        objs = satin_objects(poly, thread, design, label, depth)
        if objs:
            return objs, poly
    rad = SATIN_AUTO_MM / 2
    thick = poly.buffer(-rad, join_style="round").buffer(rad, join_style="round")
    mean_width = 2 * poly.area / max(poly.length, 1e-9)
    if width <= preset.max_satin_mm and (thick.area < NETWORK_THICK_SHARE * poly.area or mean_width < NETWORK_MEAN_MM):
        objs = satin_objects(poly, thread, design, label, depth)
        if objs:
            return objs, poly
    thin = clean(poly.difference(thick.buffer(0.15)), min_area=0.05)
    limbs = []
    outer = shapely.LineString(poly.exterior.coords)
    for part in polygons_of(thin):
        if part.area < 3.0:
            continue
        pr = max_inscribed_radius(part)
        if pr * 2 < MIN_LINE_WIDTH:
            continue
        if part.area / (2 * pr) ** 2 < 2.0:  # not elongated: a corner sliver, keep it in the fill
            continue
        # a limb sticks out of the body, so a good part of its outline is the area's
        # outer edge. Narrow bands between holes (e.g. between stripes) stay in the fill.
        on_outer = outer.intersection(part.boundary.buffer(0.15)).length
        if on_outer < 0.3 * part.boundary.length:
            continue
        limbs.append((part, 2 * pr))
    fill_geom = poly
    objs = []
    satins = []
    for part, pw in limbs:
        reach = clean(part.buffer(preset.overlap_mm + 0.3).intersection(poly))
        if pw < preset.min_satin_mm:
            # a thin line attached to the area (vine, whisker): sewn like any thin line
            s = line_objects(part, thread, design, label, depth, pw)
        else:
            s = satin_objects(reach, thread, design, label, depth)
        if s:
            satins.extend(s)
            fill_geom = fill_geom.difference(part)
    fill_geom = clean(fill_geom, min_area=0.5)
    for p in polygons_of(fill_geom):
        objs.append(fill_object(p, thread, label, angle, depth))
    objs.extend(satins)
    return objs, poly


def vary_fill_angles(objs, min_diff=25.0, touch_mm=0.6):
    """Neighboring fills with nearly the same angle get rotated so the seam shows."""
    from .geometry import angle_diff
    fills = [o for o in objs if o.kind == FILL]
    for i, a in enumerate(fills):
        for b in fills[:i]:
            if b.thread == a.thread:
                continue
            if a.geom.distance(b.geom) > touch_mm:
                continue
            if angle_diff(a.angle, b.angle) < min_diff:
                a.angle = (a.angle + 45.0) % 180.0
    return objs

