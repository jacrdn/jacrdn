"""A stand-in for `embroidery_engine` with the same function names and result
shapes as CONTRACT.md. Used by the API tests and by
`scripts/embroidery-dev-server.py --fake-engine` so UI work isn't blocked on
the real engine. It never runs on Vercel (engine_adapter refuses there).

The PES bytes are a placeholder, not a stitchable file.
"""

from __future__ import annotations

import base64
import struct
import zlib
from typing import Any


class InvalidRequest(ValueError):
    pass


def _png_1x1(rgb: tuple[int, int, int] = (200, 200, 200)) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(kind + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    raw = b"\x00" + bytes(rgb)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


THREADS = {
    "threads": [
        {"catalog": "900", "name": "Black", "hex": "#000000", "brand": "Brother", "pec_index": 20},
        {"catalog": "001", "name": "White", "hex": "#ffffff", "brand": "Brother", "pec_index": 9},
        {"catalog": "800", "name": "Red", "hex": "#d10a11", "brand": "Brother", "pec_index": 5},
        {"catalog": "405", "name": "Blue", "hex": "#0a55a3", "brand": "Brother", "pec_index": 2},
    ]
}

FONTS = {"fonts": [{"id": "default", "name": "Default Sans", "min_height_mm": 5}]}


def list_threads() -> dict[str, Any]:
    return THREADS


def list_fonts() -> dict[str, Any]:
    return FONTS


def _result(req: dict[str, Any], width: float, height: float) -> dict[str, Any]:
    hw, hh = width / 2, height / 2
    stitches = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh], [-hw, -hh]]
    out: dict[str, Any] = {
        "ok": True,
        "preview_png_base64": base64.b64encode(_png_1x1()).decode("ascii"),
        "stitch_plan": {
            "bounds_mm": [-hw, -hh, hw, hh],
            "colors": [
                {"catalog": "900", "name": "Black", "hex": "#000000",
                 "stitches": stitches, "jumps_after": []}
            ],
        },
        "report": {
            "stitch_count": len(stitches), "color_changes": 0, "trims": 0, "jumps": 0,
            "width_mm": width, "height_mm": height, "est_minutes": 1,
            "warnings": [], "errors": [],
        },
    }
    if not req.get("preview"):
        out["pes_base64"] = base64.b64encode(b"#PES0060FAKE").decode("ascii")
        out["dst_base64"] = base64.b64encode(b"LA:FAKE").decode("ascii")
    return out


def _out_of_hoop(width: float, height: float) -> dict[str, Any] | None:
    if width > 100 or height > 100:
        return {
            "ok": False,
            "report": {
                "warnings": [],
                "errors": [{"code": "OUT_OF_HOOP", "message": "Design is larger than 100 x 100 mm."}],
            },
        }
    return None


def digitize_image(req: dict[str, Any]) -> dict[str, Any]:
    w, h = float(req["width_mm"]), float(req["height_mm"])
    return _out_of_hoop(w, h) or _result(req, w, h)


def digitize_vector(req: dict[str, Any]) -> dict[str, Any]:
    shapes = req.get("shapes") or []
    for s in shapes:
        if s.get("type") not in {"circle", "polygon", "path", "line", "text"}:
            raise InvalidRequest(f"Unknown shape type: {s.get('type')!r}")
    size = float(req.get("size_mm", 60))
    return _out_of_hoop(size, size) or _result(req, size, size)


def render_text(req: dict[str, Any]) -> dict[str, Any]:
    height = float(req["height"])
    width = height * 0.6 * max(len(req["text"]), 1)
    return _out_of_hoop(width, height) or _result(req, width, height)
