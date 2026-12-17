import base64
import io
import os
import sys
import warnings

import pytest

ENGINE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ENGINE)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

warnings.filterwarnings("ignore", category=ResourceWarning)


def read_pes(res):
    import pyembroidery
    data = base64.b64decode(res["pes_base64"])
    return data, pyembroidery.read_pes(io.BytesIO(data))


def check_result(res, *, expect_pes=True):
    """Invariants every successful engine result must satisfy."""
    import numpy as np
    import pyembroidery
    assert res["ok"] is True, res["report"]["errors"]
    rep = res["report"]
    for key in ("stitch_count", "color_changes", "trims", "jumps", "width_mm", "height_mm", "est_minutes",
                "warnings", "errors"):
        assert key in rep
    assert rep["stitch_count"] > 0
    assert base64.b64decode(res["preview_png_base64"])[:8] == b"\x89PNG\r\n\x1a\n"
    sp = res["stitch_plan"]
    x0, y0, x1, y1 = sp["bounds_mm"]
    assert -50 <= x0 <= x1 <= 50 and -50 <= y0 <= y1 <= 50, sp["bounds_mm"]
    assert len(sp["colors"]) == rep["color_changes"] + 1
    lengths = []
    for c in sp["colors"]:
        pts = np.asarray(c["stitches"], dtype=float)
        assert len(pts) > 1
        skip = set(c["jumps_after"]) | set(c.get("trims_after", []))
        for i in range(len(pts) - 1):
            if i not in skip:
                lengths.append(float(np.hypot(*(pts[i + 1] - pts[i]))))
    lengths = np.asarray(lengths)
    assert lengths.max() <= 7.0 + 0.05, lengths.max()
    assert (lengths < 0.25).mean() < 0.01
    if expect_pes:
        data, pat = read_pes(res)
        assert data[:8] in (b"#PES0060", b"#PES0001")
        stitches = [s for s in pat.stitches if (s[2] & pyembroidery.COMMAND_MASK) == pyembroidery.STITCH]
        assert abs(len(stitches) - rep["stitch_count"]) <= 2 + 0.01 * rep["stitch_count"]
        xs = [s[0] for s in pat.stitches]
        ys = [s[1] for s in pat.stitches]
        assert (max(xs) - min(xs)) / 10 <= 100.0 and (max(ys) - min(ys)) / 10 <= 100.0
        assert len(pat.threadlist) == len(sp["colors"])
    else:
        assert "pes_base64" not in res and "dst_base64" not in res
    return rep


@pytest.fixture(scope="session")
def engine():
    import embroidery_engine
    return embroidery_engine
