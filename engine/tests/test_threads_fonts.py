import json
import os

from embroidery_engine import list_fonts, list_threads

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def test_thread_palette_contract_format():
    doc = list_threads()
    ts = doc["threads"]
    assert len(ts) >= 60
    cats = [t["catalog"] for t in ts]
    assert len(cats) == len(set(cats))
    for t in ts:
        assert set(("catalog", "name", "hex", "brand", "pec_index")) <= set(t)
        assert t["hex"].startswith("#") and len(t["hex"]) == 7
        assert 1 <= t["pec_index"] <= 63
        assert t["brand"] == "Brother"
    black = next(t for t in ts if t["catalog"] == "900")
    assert black["hex"] == "#000000" and black["pec_index"] == 20


def test_public_palette_matches_engine_copy():
    with open(os.path.join(REPO, "public", "embroidery", "brother-threads.json")) as f:
        public = json.load(f)
    assert public == list_threads()


def test_list_fonts():
    doc = list_fonts()
    ids = [f["id"] for f in doc["fonts"]]
    assert doc["default"] in ids
    assert {"block", "script", "bold", "college"} <= set(ids)
    for f in doc["fonts"]:
        assert f["recommended_min_height_mm"] >= 5.0
        assert f["min_height_mm"] < f["max_height_mm"]
