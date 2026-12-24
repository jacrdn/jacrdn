import math

import numpy as np
import pytest
from shapely.geometry import Polygon, box

from embroidery_engine import colors, threads
from embroidery_engine.errors import EngineInputError
from embroidery_engine.geometry import angle_diff, place, principal_angle, resample, smooth_polygon
from embroidery_engine.presets import get_preset
from embroidery_engine.raster import polygonize_labels, skeleton_graph, thin


@pytest.mark.parametrize("lab1,lab2,expected", [
    ((50, 2.6772, -79.7751), (50, 0, -82.7485), 2.0425),   # Sharma et al. test data
    ((50, 0, 0), (50, -1, 2), 2.3669),
    ((50, 2.5, 0), (73, 25, -18), 27.1492),
    ((50, 2.5, 0), (50, 3.1736, 0.5854), 1.0),
])
def test_ciede2000_reference(lab1, lab2, expected):
    assert colors.ciede2000(np.array(lab1), np.array(lab2)) == pytest.approx(expected, abs=1e-4)


def test_hex_roundtrip():
    assert colors.hex_to_rgb("#0a55A3") == (10, 85, 163)
    assert colors.hex_to_rgb("fff") == (255, 255, 255)
    assert colors.rgb_to_hex((10, 85, 163)) == "#0a55a3"
    with pytest.raises(ValueError):
        colors.hex_to_rgb("#12")


def test_thread_lookup():
    assert threads.by_catalog("900").name == "Black"
    assert threads.by_catalog("1").catalog == "001"       # leading zeros optional
    assert threads.resolve(None, "#ee1820").catalog == "800"  # nearest by CIEDE2000
    assert threads.resolve("405", "#000000").catalog == "405"  # catalog wins over hex
    with pytest.raises(EngineInputError):
        threads.resolve("99999", None)


def test_place_rotation_mirror_translate():
    sq = box(0, 0, 10, 2)
    g = place(sq, 1, 1, 90, False, (5, 5))
    x0, y0, x1, y1 = g.bounds
    assert (x1 - x0, y1 - y0) == pytest.approx((2, 10))
    m = place(box(1, 0, 3, 1), 1, 1, 0, True, (0, 0))
    assert m.bounds[0] == pytest.approx(-3)


def test_principal_angle_and_angle_diff():
    bar = place(box(-20, -2, 20, 2), 1, 1, 30, False, (0, 0))
    assert angle_diff(principal_angle(bar), 30) < 1
    assert angle_diff(10, 175) == pytest.approx(15)


def test_resample_spacing():
    c = resample([(0, 0), (10, 0)], 0.5)
    assert len(c) == 21
    assert np.allclose(np.diff(c[:, 0]), 0.5)


def test_polygonize_is_an_exact_partition():
    rng = np.random.default_rng(0)
    lab = rng.integers(-1, 3, size=(40, 50)).astype(np.int32)
    faces = polygonize_labels(lab)
    assert sum(p.area for _, p in faces) == pytest.approx(40 * 50)
    for label, poly in faces:
        p = poly.representative_point()
        assert lab[int(p.y), int(p.x)] == label


def test_smoothing_keeps_shape():
    stair = Polygon([(0, 0), (10, 0), (10, 1), (9, 1), (9, 2), (8, 2), (8, 3), (0, 3)])
    s = smooth_polygon(stair, sigma_mm=0.3, simplify_mm=0.02)
    assert s.is_valid
    assert abs(s.area - stair.area) / stair.area < 0.05


def test_thinning_cross_graph():
    m = np.zeros((60, 120), np.uint8)
    m[25:35, 10:110] = 1
    m[5:55, 55:65] = 1
    nodes, branches = skeleton_graph(thin(m))
    degrees = {}
    for a, b, _ in branches:
        degrees[a] = degrees.get(a, 0) + 1
        degrees[b] = degrees.get(b, 0) + 1
    assert max(degrees.values()) == 4          # one junction
    assert sum(1 for d in degrees.values() if d == 1) == 4   # four free ends


def test_presets():
    std = get_preset({})
    assert std.name == "standard" and std.fill_spacing_mm == pytest.approx(0.22)
    assert get_preset({"preset": "dense"}).fill_spacing_mm < std.fill_spacing_mm
    assert get_preset({"preset": "light"}).fill_spacing_mm > std.fill_spacing_mm
    assert get_preset({"preset": "nonsense"}).name == "standard"
    assert get_preset({"density": "high"}).fill_spacing_mm < std.fill_spacing_mm
