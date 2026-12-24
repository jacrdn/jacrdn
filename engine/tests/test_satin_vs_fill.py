"""Satin vs fill for areas wider than 3 mm (regions.objects_for_area, auto mode).

Benchmark (ALGORITHM.md): commercial designs fill almost everything and keep satin for
narrow borders and even strokes. We used to satin any elongated area up to 8 mm wide
(bear ears, tails), which fanned and cost ~25% extra stitches.
"""
import math

from shapely.geometry import LineString, Point, box

from embroidery_engine.design import FILL, RUNNING, SATIN, TRIPLE, Design
from embroidery_engine.presets import get_preset
from embroidery_engine.regions import objects_for_area
from embroidery_engine.threads import by_catalog

THREAD = by_catalog("900")


def kinds(poly):
    design = Design(objects=[], preset=get_preset({}))
    objs, _ = objects_for_area(poly, THREAD, design)
    return [o.kind for o in objs]


def test_ear_shaped_blob_is_fill():
    # ~7.7 mm wide, ~16 mm long rounded lobe (bear ear / pink inner ear)
    ear = Point(0, 0).buffer(3.85).union(Point(0, 8).buffer(3.85)).convex_hull
    k = kinds(ear)
    assert k and set(k) == {FILL}


def test_wide_curved_tail_is_fill():
    # 7.8 mm wide, long and curved: commercial designs fill it; satin fanned
    arc = LineString([(20 * math.cos(t / 20), 20 * math.sin(t / 20)) for t in range(0, 40)])
    tail = arc.buffer(3.9)
    k = kinds(tail)
    assert FILL in k and SATIN not in k


def test_even_letter_stroke_stays_satin():
    # a 6 mm wide, 35 mm long even stroke (block-letter stem): satin, as digitizers do
    assert set(kinds(box(0, 0, 6, 35))) == {SATIN}


def test_narrow_band_stays_satin():
    assert set(kinds(box(0, 0, 2.5, 30))) == {SATIN}


def test_stroke_network_with_small_knot_stays_satin():
    # snowflake: 1.6 mm arms around a 5 mm knot. Mostly strokes, so it stays one satin network
    arms = [LineString([(0, 0), (18 * math.cos(a), 18 * math.sin(a))]).buffer(0.8) for a in
            [i * math.pi / 3 for i in range(6)]]
    flake = Point(0, 0).buffer(2.5)
    for a in arms:
        flake = flake.union(a)
    k = kinds(flake)
    assert k and set(k) == {SATIN}


def test_wide_body_with_thin_limb_fills_body_and_satins_limb():
    body = Point(0, 0).buffer(12)
    limb = box(11, -1, 30, 1)  # 2 mm wide stem sticking out
    k = kinds(body.union(limb))
    assert FILL in k and SATIN in k


def test_body_with_hairline_whisker_uses_line_not_fill():
    body = Point(0, 0).buffer(10)
    whisker = box(9.5, -0.35, 25, 0.35)  # 0.7 mm: too thin for satin, too thin to fill
    k = kinds(body.union(whisker))
    assert FILL in k and (RUNNING in k or TRIPLE in k)
