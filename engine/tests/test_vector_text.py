import base64
import math

import pytest

from conftest import check_result
from embroidery_engine import DigitizeError, EngineInputError, digitize_vector, render_text


def test_contract_example_shapes():
    req = {"shapes": [
        {"type": "circle", "cx": 0, "cy": 0, "r": 30, "thread": "800", "stitch": "fill", "angle": 45},
        {"type": "polygon", "points": [[-10, -10], [10, -10], [0, 12]], "thread": "900"},
        {"type": "path", "d": "M -40 40 C -20 20 20 60 40 40", "thread": "001", "stitch": "satin", "width": 3},
        {"type": "line", "points": [[-40, 45], [40, 45]], "thread": "900", "stitch": "running"},
        {"type": "text", "text": "Anna", "font": "default", "height": 12, "x": 0, "y": -25, "thread": "900"},
    ], "options": {"preset": "standard"}}
    res = digitize_vector(req)
    rep = check_result(res)
    cats = [c["catalog"] for c in res["stitch_plan"]["colors"]]
    assert sorted(set(cats)) == ["001", "800", "900"]
    # the satin curve dips to y=45.6 and crosses the later black line, so white must come
    # before black; the black triangle and text don't touch the white, so they wait too
    # and all black work is one color block
    assert cats == ["800", "001", "900"]


def test_stacked_fill_is_cut():
    # a small fill on top of a big fill: the big one gets a hole, so it is not stacked
    req = {"shapes": [
        {"type": "circle", "cx": 0, "cy": 0, "r": 30, "thread": "405", "stitch": "fill"},
        {"type": "circle", "cx": 0, "cy": 0, "r": 15, "thread": "205", "stitch": "fill"},
    ]}
    rep = check_result(digitize_vector(req))
    assert rep["stacked_mm2"] < 200
    assert not any(w["code"] == "TOO_DENSE" for w in rep["warnings"])
    # order: bottom first
    res = digitize_vector(req)
    assert [c["catalog"] for c in res["stitch_plan"]["colors"]] == ["405", "205"]


def test_auto_stitch_types_by_width():
    from embroidery_engine.vector_pipeline import build_design
    d = build_design({"shapes": [
        {"type": "rect", "x": -30, "y": -30, "w": 40, "h": 20, "thread": "900"},      # wide -> fill
        {"type": "rect", "x": -30, "y": 0, "w": 40, "h": 4, "thread": "800"},         # 4 mm -> satin
        {"type": "path", "d": "M -30 20 L 30 20", "thread": "405", "width": 0.5},     # thin -> running
        {"type": "path", "d": "M -30 30 L 30 30", "thread": "405", "width": 2},       # stroke -> satin
    ]})
    kinds = {(o.thread.catalog, o.kind) for o in d.objects}
    assert ("900", "fill") in kinds
    assert ("800", "satin") in kinds
    assert ("405", "running") in kinds and ("405", "satin") in kinds


def test_raw_svg():
    svg = """<svg xmlns="http://www.w3.org/2000/svg" width="60mm" height="40mm" viewBox="0 0 60 40">
      <rect x="2" y="2" width="56" height="36" fill="#ffd911" stroke="#0a55a3" stroke-width="2"/>
      <circle cx="30" cy="20" r="8" fill="#ed171f"/>
      <path d="M 8 34 L 52 34" fill="none" stroke="#000" stroke-width="0.3"/>
    </svg>"""
    res = digitize_vector({"svg": svg})
    rep = check_result(res)
    assert 57 <= rep["width_mm"] <= 61.5
    cats = {c["catalog"] for c in res["stitch_plan"]["colors"]}
    assert {"206", "405", "800", "900"} <= cats
    scaled = check_result(digitize_vector({"svg": svg, "width_mm": 30}))
    assert 28 <= scaled["width_mm"] <= 32


def test_vector_out_of_hoop():
    res = digitize_vector({"shapes": [{"type": "circle", "cx": 30, "cy": 0, "r": 30, "thread": "900"}]})
    assert res["ok"] is False and res["report"]["errors"][0]["code"] == "OUT_OF_HOOP"


def test_vector_bad_input():
    for bad in ({}, {"shapes": []}, {"shapes": [{"type": "blob"}]},
                {"shapes": [{"type": "circle", "r": 5}]},                       # no thread
                {"shapes": [{"type": "circle", "r": -1, "thread": "900"}]},
                {"shapes": [{"type": "circle", "r": 5, "thread": "900", "stitch": "zigzag"}]},
                {"svg": "not svg"}):
        with pytest.raises(EngineInputError):
            digitize_vector(bad)
    with pytest.raises(DigitizeError):
        digitize_vector({"svg": '<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>'})


@pytest.mark.parametrize("font,height", [("block", 10), ("bold", 15), ("script", 15), ("college", 14),
                                         ("script", 7)])
def test_render_text_fonts(font, height):
    res = render_text({"text": "Mom", "font": font, "height": height, "thread": "900"})
    rep = check_result(res)
    assert abs(rep["height_mm"] - height) < 0.45 * height        # roughly the cap height (+ descenders)
    assert not any(w["code"] == "TEXT_TOO_SMALL" for w in rep["warnings"])


def test_small_text_uses_small_variant_and_warns():
    res = render_text({"text": "Ann", "font": "script", "height": 6, "thread": "900", "preview": True})
    assert res["report"]["fonts_used"][0]["variant"] == "pacificlo_tiny"
    res = render_text({"text": "Ann", "font": "block", "height": 4, "thread": "900", "preview": True})
    assert any(w["code"] == "TEXT_TOO_SMALL" for w in res["report"]["warnings"])


def test_text_position_and_multiline():
    res = render_text({"text": "Anna\nBea", "font": "block", "height": 10, "x": 5, "y": -10, "thread": "800"})
    rep = check_result(res)
    x0, y0, x1, y1 = res["stitch_plan"]["bounds_mm"]
    assert abs((x0 + x1) / 2 - 5) < 1.5 and abs((y0 + y1) / 2 + 10) < 1.5
    assert rep["height_mm"] > 20                       # two lines


def test_text_errors():
    with pytest.raises(EngineInputError):
        render_text({"text": "", "thread": "900"})
    with pytest.raises(EngineInputError):
        render_text({"text": "Hi", "font": "comic-sans", "thread": "900"})


def test_pes_v1_and_dst_options():
    req = {"shapes": [{"type": "circle", "cx": 0, "cy": 0, "r": 10, "thread": "900"}],
           "options": {"pes_version": 1, "include_dst": True}}
    res = digitize_vector(req)
    check_result(res)
    assert base64.b64decode(res["pes_base64"])[:8] == b"#PES0001"
    assert "dst_base64" in res and len(base64.b64decode(res["dst_base64"])) > 512
    res = digitize_vector({"shapes": req["shapes"]})
    assert "dst_base64" not in res
