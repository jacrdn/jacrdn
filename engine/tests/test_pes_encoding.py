"""What actually reaches the machine: trims and jumps in the written PES (PEC section).

Benchmark background (ALGORITHM.md): pystitch wrote every jump as a trim-jump and
ignored TRIM, so back-to-back jumps became two cuts and the report undercounted
trims. Commercial files use one trim-jump per cut and a plain jump at color starts.
"""
import base64
import io
import re

import pyembroidery as pe
import pytest

import refimages
from embroidery_engine import digitize_image
from embroidery_engine.plan import JUMP, STITCH, TRIM, ColorRun, StitchPlan, normalize_moves
from embroidery_engine.threads import nearest
from embroidery_engine.travel import hide_travel


def _commands(pes_b64: str) -> str:
    pat = pe.read_pes(io.BytesIO(base64.b64decode(pes_b64)))
    names = {pe.STITCH: "S", pe.JUMP: "J", pe.TRIM: "T", pe.COLOR_CHANGE: "C", pe.END: "E"}
    return "".join(names.get(c & pe.COMMAND_MASK, "?") for _, _, c in pat.stitches)


@pytest.fixture(scope="module")
def cat():
    req, _ = refimages.ALL["cat"]()
    return digitize_image(req)


def test_one_cut_per_move_and_report_matches_file(cat):
    seq = _commands(cat["pes_base64"])
    assert "TJTJ" not in seq and "TT" not in seq
    assert seq.count("T") == cat["report"]["trims"]


def test_color_starts_are_plain_jumps(cat):
    seq = _commands(cat["pes_base64"])
    assert seq.count("C") == cat["report"]["colors"] - 1
    assert "CT" not in seq  # the color change already ends the thread


def _plan(points_and_cmds, hexcol="#000000"):
    from embroidery_engine.colors import hex_to_rgb
    run = ColorRun(nearest(hex_to_rgb(hexcol)))
    for x, y, c in points_and_cmds:
        run.xs.append(x)
        run.ys.append(y)
        run.cmds.append(c)
    return run


def _fill_rows(x0, x1, y0, y1, spacing=0.22):
    pts, y, flip = [], y0, False
    while y <= y1:
        a, b = (x1, x0) if flip else (x0, x1)
        n = max(1, int(abs(b - a) / 3.5))
        for k in range(n + 1):
            pts.append((a + (b - a) * k / n, y, STITCH))
        y += spacing
        flip = not flip
    return pts


def test_normalize_collapses_back_to_back_jumps():
    run = _plan([(0, 0, JUMP), (0, 0, STITCH), (1, 0, STITCH), (1, 0, TRIM), (5, 0, JUMP), (9, 0, JUMP),
                 (9, 0, STITCH), (10, 0, STITCH)])
    out = normalize_moves(StitchPlan([run])).runs[0]
    assert out.cmds.count(TRIM) == 1 and out.cmds.count(JUMP) == 2  # color start + one move
    j = [i for i, c in enumerate(out.cmds) if c == JUMP][1]
    assert (out.xs[j], out.ys[j]) == (9, 0)


def test_travel_hidden_under_later_fill_replaces_trim():
    # gray piece A, gray piece B, then a big black fill that covers the gap between them
    gray = _plan([(0, 0, JUMP)] + _fill_rows(0, 4, 0, 4) + [(4, 4, TRIM), (12, 0, JUMP)] + _fill_rows(12, 16, 0, 4),
                 "#999999")
    black = _plan([(0, 0, JUMP)] + _fill_rows(-2, 18, -2, 6), "#000000")
    plan, n = hide_travel(StitchPlan([gray, black]))
    assert n == 1
    assert TRIM not in plan.runs[0].cmds and plan.runs[0].cmds.count(JUMP) == 1


def test_travel_not_hidden_on_bare_fabric_keeps_trim():
    gray = _plan([(0, 0, JUMP)] + _fill_rows(0, 4, 0, 4) + [(4, 4, TRIM), (12, 0, JUMP)] + _fill_rows(12, 16, 0, 4),
                 "#999999")
    plan, n = hide_travel(StitchPlan([gray]))
    assert n == 0
    assert TRIM in plan.runs[0].cmds


def test_dark_travel_not_hidden_under_much_lighter_fill():
    black = _plan([(0, 0, JUMP)] + _fill_rows(0, 4, 0, 4) + [(4, 4, TRIM), (12, 0, JUMP)] + _fill_rows(12, 16, 0, 4),
                  "#000000")
    white = _plan([(0, 0, JUMP)] + _fill_rows(-2, 18, -2, 6), "#ffffff")
    _, n = hide_travel(StitchPlan([black, white]))
    assert n == 0


def test_no_stitch_over_7mm_in_wide_satins(cat):
    seq_ok = cat["report"]["stitch_length_mm"]["long_count"] == 0
    assert seq_ok, cat["report"]["stitch_length_mm"]
    assert not re.search("LONG_STITCHES", str(cat["report"]["warnings"]))


def _line(pts, step=2.0):
    out = []
    for (xa, ya), (xb, yb) in zip(pts, pts[1:]):
        n = max(1, round(((xb - xa) ** 2 + (yb - ya) ** 2) ** 0.5 / step))
        out += [(xa + (xb - xa) * k / n, ya + (yb - ya) * k / n, STITCH) for k in range(1, n + 1)]
    return out


def test_travel_retraces_same_color_line_instead_of_trimming():
    # outline piece 1 runs (0,0)->(10,0)->(10,10); piece 2 starts back at (0,0) and runs down.
    # Nothing covers the fabric, but going back along piece 1 is invisible (same thread on itself).
    pts = [(0, 0, JUMP), (0, 0, STITCH)] + _line([(0, 0), (10, 0), (10, 10)])
    pts += [(10, 10, TRIM), (0, 0, JUMP), (0, 0, STITCH)] + _line([(0, 0), (0, -10)])
    plan, n = hide_travel(StitchPlan([_plan(pts)]))
    assert n == 1
    run = plan.runs[0]
    assert TRIM not in run.cmds
    # every travel needle point lies on piece 1, and no travel stitch is tiny
    pts = list(zip(run.xs, run.ys))
    e = next(i for i, p in enumerate(pts) if p == (10, 10))  # end of piece 1
    f = next(i for i in range(e, len(pts)) if abs(pts[i][0]) < 1e-6 and abs(pts[i][1]) < 1e-6)
    travel = pts[e:f + 1]
    for x, y in travel:
        assert (abs(y) < 0.05 and -0.05 <= x <= 10.05) or (abs(x - 10) < 0.05 and -0.05 <= y <= 10.05)
    gaps = [((x1 - x0) ** 2 + (y1 - y0) ** 2) ** 0.5 for (x0, y0), (x1, y1) in zip(travel, travel[1:])]
    assert min(gaps) >= 0.5


def test_travel_does_not_cut_across_bare_fabric_to_shorten_a_retrace():
    # an L-shaped piece; the straight shortcut back to its start crosses bare fabric
    pts = [(0, 0, JUMP), (0, 0, STITCH)] + _line([(0, 0), (10, 0), (10, 10)])
    pts += [(10, 10, TRIM), (0, 0.4, JUMP), (0, 0.4, STITCH)] + _line([(0, 0.4), (0, 10)])
    plan, _ = hide_travel(StitchPlan([_plan(pts)]))
    run = plan.runs[0]
    for x, y in zip(run.xs, run.ys):  # nothing strays into the open middle of the L
        assert not (1 < x < 9 and 1 < y < 9)
