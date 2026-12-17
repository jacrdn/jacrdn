"""Public engine functions (CONTRACT.md "Python engine API")."""
from __future__ import annotations

import base64
import time

from . import __version__
from .design import Design
from .errors import DigitizeError, EngineInputError


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def finish(design: Design, req: dict, t0: float) -> dict:
    """Design -> Ink/Stitch -> QA -> files. Shared by all entry points."""
    from .output import dst_bytes, pes_bytes, preview_png, stitch_plan_json
    from .qa import build_report
    from .stitching import run_inkstitch
    thin = design.info.pop("_thin", None)
    if thin:
        design.info["thin_lines"] = len(thin)
        design.warn("TOO_SMALL_DETAIL",
                    f"{len(thin)} detail{'s are' if len(thin) > 1 else ' is'} thinner than "
                    f"{design.preset.min_satin_mm:g} mm and will be sewn as a thin line. Make the design bigger "
                    f"to keep {'them' if len(thin) > 1 else 'it'} solid.", thin[0])
    plan = run_inkstitch(design)
    if not plan.runs:
        raise DigitizeError("nothing stitchable in this design")
    extra = {k: v for k, v in design.info.items() if not k.startswith("_")}
    report = build_report(plan, design.warnings, extra)
    result = {
        "ok": not report["errors"],
        "engine_version": __version__,
        "preview_png_base64": _b64(preview_png(plan)),
        "stitch_plan": stitch_plan_json(plan),
        "report": report,
    }
    options = req.get("options") or {}
    if not req.get("preview") and result["ok"]:
        fmt = options.get("pes_version", req.get("pes_version", 6))
        result["pes_base64"] = _b64(pes_bytes(plan, version=1 if str(fmt) == "1" else 6))
        if options.get("include_dst"):
            result["dst_base64"] = _b64(dst_bytes(plan))
    report["elapsed_s"] = round(time.perf_counter() - t0, 2)
    result["_plan"] = plan  # stripped by _public(); handy for tests / tools
    return result


def _public(result: dict) -> dict:
    result.pop("_plan", None)
    return result


def _guard(req):
    if not isinstance(req, dict):
        raise EngineInputError("request must be a JSON object")


def digitize_image(req: dict, *, keep_plan: bool = False) -> dict:
    """Palette-image request -> engine result."""
    from .image_pipeline import build_design
    _guard(req)
    t0 = time.perf_counter()
    res = finish(build_design(req), req, t0)
    return res if keep_plan else _public(res)


def digitize_vector(req: dict, *, keep_plan: bool = False) -> dict:
    """Shapes JSON or raw SVG request -> engine result."""
    from .vector_pipeline import build_design
    _guard(req)
    t0 = time.perf_counter()
    res = finish(build_design(req), req, t0)
    return res if keep_plan else _public(res)


def render_text(req: dict, *, keep_plan: bool = False) -> dict:
    """{text, font, height, thread, x?, y?, options?, preview?} -> engine result."""
    from .vector_pipeline import build_design
    _guard(req)
    shape = {"type": "text"}
    for k in ("text", "font", "height", "thread", "x", "y", "hex", "align", "letter_spacing", "line_spacing"):
        if k in req:
            shape[k] = req[k]
    vreq = {"shapes": [shape], "options": req.get("options") or {}, "preview": req.get("preview", False),
            "pes_version": req.get("pes_version", 6)}
    t0 = time.perf_counter()
    res = finish(build_design(vreq), vreq, t0)
    return res if keep_plan else _public(res)


def list_threads() -> dict:
    from .threads import list_threads as _lt
    return _lt()


def list_fonts() -> dict:
    from .lettering import list_fonts as _lf
    return _lf()
