"""Reference images with regression thresholds.

Thresholds are set from the first good run (see README "Updating thresholds") with
headroom; a change that makes any number worse than its limit should be looked at.
"""
import pytest

import refimages
from conftest import check_result
from embroidery_engine import digitize_image

# name: (min stitches, max stitches, max trims, colors, max layers peak)
# Peak layers: 6.0 (was 5.0, the old QA limit). QA now warns at 8.0, calibrated on 14
# commercial designs that peak at 2.6-7.4 (ALGORITHM.md, "Benchmark"). The cats' tails
# are now filled with the body instead of a satin limb, and the noisy cat peaks at ~5.1.
LIMITS = {
    "cat": (3300, 5400, 12, 4, 6.0),
    "name": (1500, 2300, 3, 1, 6.0),
    "logo": (2300, 3900, 6, 3, 6.0),
    "noisy": (3300, 5400, 13, 4, 6.0),
}


@pytest.fixture(scope="module")
def results():
    out = {}
    for name in LIMITS:
        req, _ = refimages.ALL[name]()
        out[name] = digitize_image(req)
    return out


@pytest.mark.parametrize("name", list(LIMITS))
def test_reference_image(results, name):
    res = results[name]
    rep = check_result(res)
    lo, hi, max_trims, colors, max_layers = LIMITS[name]
    assert lo <= rep["stitch_count"] <= hi, rep["stitch_count"]
    assert rep["trims"] <= max_trims, rep["trims"]
    assert rep["colors"] == colors
    assert rep["color_changes"] == colors - 1   # each thread used once
    assert rep["max_layers"] <= max_layers
    assert rep["est_minutes"] <= 15


def test_noisy_image_is_cleaned(results):
    rep = results["noisy"]["report"]
    assert rep["removed_specks"] > 500
    clean = results["cat"]["report"]
    # the despeckled noisy cat should sew about like the clean one
    assert abs(rep["stitch_count"] - clean["stitch_count"]) < 0.15 * clean["stitch_count"]
    assert rep["trims"] <= clean["trims"] + 4


def test_thin_rules_become_lines_not_dropped(results):
    sp = results["logo"]["stitch_plan"]
    blue = next(c for c in sp["colors"] if c["catalog"] == "405")
    ys = [p[1] for p in blue["stitches"]]
    # the 0.7 mm rules at the top and bottom of the logo are stitched
    assert min(ys) < -25 and max(ys) > 25


def test_preview_mode_skips_files():
    req, _ = refimages.ALL["logo"](px=300)
    req["preview"] = True
    res = digitize_image(req)
    check_result(res, expect_pes=False)


def test_rotation_mirror_center():
    req, _ = refimages.ALL["name"](px=500)
    req.update(width_mm=60, height_mm=60 * 0.33, rotation_deg=90, center_mm=[10, 0], mirror=True)
    req["image_png_base64"], req["height_mm"] = req["image_png_base64"], None
    res = digitize_image(req)
    rep = check_result(res)
    assert rep["height_mm"] > rep["width_mm"]           # rotated a wide name to vertical
    x0, y0, x1, y1 = res["stitch_plan"]["bounds_mm"]
    assert abs((x0 + x1) / 2 - 10) < 2


def test_out_of_hoop_is_an_error():
    req, _ = refimages.ALL["logo"](px=300)
    req.update(width_mm=130, height_mm=130)
    res = digitize_image(req)
    assert res["ok"] is False
    assert any(e["code"] == "OUT_OF_HOOP" for e in res["report"]["errors"])
    assert "pes_base64" not in res


def test_tiny_details_warn():
    req, _ = refimages.ALL["logo"](px=300)
    req.update(width_mm=20, height_mm=20)
    rep = digitize_image(req)["report"]
    codes = {w["code"] for w in rep["warnings"]}
    assert "TOO_SMALL_DETAIL" in codes or rep.get("thin_lines", 0) > 0


@pytest.mark.parametrize("preset", ["light", "dense"])
def test_presets_change_density(results, preset):
    req, _ = refimages.ALL["cat"]()
    req["options"]["preset"] = preset
    rep = check_result(digitize_image(req))
    std = results["cat"]["report"]["stitch_count"]
    if preset == "light":
        assert rep["stitch_count"] < std
    else:
        assert rep["stitch_count"] > std


def test_bad_input():
    from embroidery_engine import EngineInputError
    with pytest.raises(EngineInputError):
        digitize_image({"palette": [{"hex": "#000000"}], "width_mm": 50})
    with pytest.raises(EngineInputError):
        digitize_image({"image_png_base64": "not-an-image", "palette": [{"hex": "#000000"}], "width_mm": 50})
    req, _ = refimages.ALL["logo"](px=200)
    req["palette"] = []
    with pytest.raises(EngineInputError):
        digitize_image(req)
