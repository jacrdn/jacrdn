"""Thin outlines sew as one continuous running / bean line; bold outlines stay satin.

Benchmark background (ALGORITHM.md): commercial designs sew thin outlines (fur edges,
clip-art outlines) as running or bean stitch routed without jumps. We used to turn a
0.4-0.7 mm outline that thickens at jags/junctions into ~1-1.5 mm satin, in pieces.
"""
import math

import numpy as np
import pytest
from PIL import Image, ImageDraw

from embroidery_engine import digitize_image
from embroidery_engine.design import FILL, RUNNING, SATIN, TRIPLE
from embroidery_engine.lines import network_paths
from embroidery_engine.presets import get_preset
from embroidery_engine.regions import is_outline, objects_for_area
from refimages import _req

PX_PER_MM = 10


def _jagged_ring(d, cx, cy, r, jag, n, width_px, color):
    pts = []
    for k in range(n * 2 + 1):
        a = 2 * math.pi * k / (n * 2)
        rr = r + (jag if k % 2 else 0)
        pts.append((cx + rr * math.cos(a), cy + rr * math.sin(a)))
    d.line(pts, fill=color, width=width_px, joint="curve")


def _image():
    """Left: 0.5 mm jagged 'fur' outline with a T junction. Right: 2.5 mm bold ring."""
    w, h = 90 * PX_PER_MM, 45 * PX_PER_MM
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    s = PX_PER_MM
    _jagged_ring(d, 22 * s, 22 * s, 15 * s, 1.5 * s, 18, int(0.5 * s), "#000000")
    d.line([(7 * s, 22 * s), (37 * s, 22 * s)], fill="#000000", width=int(0.5 * s))  # T / X junctions
    d.ellipse([52 * s, 5 * s, 86 * s, 39 * s], outline="#1d4fa3", width=int(2.5 * s))
    return img


@pytest.fixture(scope="module")
def result():
    img = _image()
    req = _req(img, [("#000000", "900"), ("#1d4fa3", "405")], 90)
    return digitize_image(req, keep_plan=True)


def test_thin_outline_is_one_continuous_line_bold_is_satin(result):
    rep = result["report"]
    assert rep["ok"] if "ok" in rep else result["ok"]
    colors = {c["catalog"]: c for c in result["stitch_plan"]["colors"]}
    black, blue = colors["900"], colors["405"]
    # the whole black network (ring + crossbar) sews without a single trim
    assert black["trims_after"] == []
    # the bold ring is satin: many direction reversals ~2.5 mm long
    pts = np.asarray(blue["stitches"])
    seg = np.diff(pts, axis=0)
    L = np.hypot(*seg.T)
    assert np.median(L[L > 0.6]) > 1.8
    # the thin outline is a line: no stitch wider than a bean/running stitch across it
    bp = np.asarray(black["stitches"])
    bl = np.hypot(*np.diff(bp, axis=0).T)
    assert bl.max() < 3.0


def test_classifier_mean_width_rule():
    import shapely
    preset = get_preset({})
    from embroidery_engine.design import Design
    from embroidery_engine.threads import by_catalog
    t = by_catalog("900")
    # thin line with one fat junction blob: max width ~1.6 mm, mean ~0.6 mm -> outline
    line = shapely.LineString([(0, 0), (30, 0)]).buffer(0.3, cap_style="flat")
    blob = shapely.Point(15, 0).buffer(0.8)
    poly = line.union(blob)
    assert is_outline(poly, 1.6)
    objs, _ = objects_for_area(poly, t, Design([], preset))
    assert [o.kind for o in objs] == [RUNNING]
    # bold 2.4 mm stroke stays satin
    bold = shapely.LineString([(0, 0), (30, 0)]).buffer(1.2, cap_style="flat")
    assert not is_outline(bold, 2.4)
    objs, _ = objects_for_area(bold, t, Design([], preset))
    assert {o.kind for o in objs} == {SATIN}
    # compact blob (an eye) stays a fill
    eye = shapely.Point(0, 0).buffer(1.5)
    assert not is_outline(eye, 3.0)
    objs, _ = objects_for_area(eye, t, Design([], preset))
    assert {o.kind for o in objs} <= {FILL, SATIN}


def test_network_route_covers_branches_with_bean_on_new_segments_only():
    import shapely
    # a "+" shape: 4 arms from one junction -> one walk, two arms retraced
    plus = shapely.union_all([shapely.LineString([(-10, 0), (10, 0)]).buffer(0.35, cap_style="flat"),
                              shapely.LineString([(0, -10), (0, 10)]).buffer(0.35, cap_style="flat")])
    single = network_paths(plus, bean=False)
    assert len(single) == 1
    run_len = float(np.hypot(*np.diff(single[0], axis=0).T).sum())
    assert 38 <= run_len <= 62           # 40 mm of arms + ~20 mm retrace
    bean = network_paths(plus, bean=True)
    assert len(bean) == 1
    bean_len = float(np.hypot(*np.diff(bean[0], axis=0).T).sum())
    # new segments x3, retraced ones x1: ~120 + ~20, not (40 + 20) x 3 = 180
    assert 110 <= bean_len <= 150
