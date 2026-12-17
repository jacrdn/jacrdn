"""Lettering with Ink/Stitch's embroidery fonts (vendored in engine/vendor/inkstitch/fonts).

Font "families" are our names for the UI and agents. A family can hold a small
variant for small heights (Ink/Stitch "tiny" fonts are digitized differently, not
just scaled down), and we pick the variant whose recommended range fits.

`height` is the capital-letter height in mm (Ink/Stitch's font "size" x scale).
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from functools import lru_cache

from .errors import EngineInputError

TEXT_MIN_MM = 5.0   # SPEC: text under ~5 mm tall is not readable when stitched


@dataclass(frozen=True)
class FontVariant:
    folder: str          # folder under vendor/inkstitch/fonts/src
    size_mm: float       # capital height at scale 1.0 (font.json "size")
    min_scale: float
    max_scale: float

    @property
    def min_mm(self):
        return self.size_mm * self.min_scale

    @property
    def max_mm(self):
        return self.size_mm * self.max_scale


@dataclass(frozen=True)
class Family:
    id: str
    name: str
    style: str
    description: str
    variants: tuple[FontVariant, ...]
    license: str

    @property
    def min_mm(self):
        return max(TEXT_MIN_MM, min(v.min_mm for v in self.variants))

    @property
    def max_mm(self):
        return max(v.max_mm for v in self.variants)


FAMILIES = (
    Family("block", "Block", "sans",
           "Clean sans-serif capitals and lowercase; the safest choice for names and small text.",
           (FontVariant("medium_font", 15.24, 0.75, 1.5), FontVariant("small_font", 5.08, 0.7, 3.0)),
           "SIL OFL 1.1 (Ink/Stitch Medium / Small Font, Lex Neva)"),
    Family("bold", "Bold", "sans-bold",
           "Heavy sans-serif (Barlow based); strong, readable names from about 12 mm.",
           (FontVariant("barstitch_bold", 23.0, 0.5, 1.3),),
           "SIL OFL 1.1 (Barstitch Bold, from Barlow)"),
    Family("script", "Script", "script",
           "Connected brush script (Pacifico based); friendly names and words.",
           (FontVariant("pacificlo", 17.0, 0.8, 1.4), FontVariant("pacificlo_tiny", 17.0, 0.25, 0.55)),
           "SIL OFL 1.1 (Pacificlo, from Pacifico)"),
    Family("college", "College", "display",
           "Sporty display capitals (TT Masters based), good for team names and monograms.",
           (FontVariant("tt_masters", 18.5, 0.5, 1.5),),
           "SIL OFL 1.1 (TT Masters demo font adaptation)"),
)
ALIASES = {"default": "block", "sans": "block", "serif": "block", "cursive": "script", "varsity": "college"}


def fonts_dir() -> str:
    from ._inkstitch import INKSTITCH_DIR
    return os.path.join(INKSTITCH_DIR, "fonts", "src")


def get_family(name) -> Family:
    key = str(name or "default").strip().lower()
    key = ALIASES.get(key, key)
    for f in FAMILIES:
        if f.id == key:
            return f
    raise EngineInputError(f"unknown font {name!r}; available: {', '.join(f.id for f in FAMILIES)}")


def pick_variant(family: Family, height_mm: float) -> FontVariant:
    """The variant whose recommended range contains the height, else the nearest one
    (distance measured as a scale ratio)."""
    import math
    best, best_d = None, None
    for v in family.variants:
        if v.min_mm <= height_mm <= v.max_mm:
            d = 0.0
        elif height_mm < v.min_mm:
            d = math.log(v.min_mm / height_mm)
        else:
            d = math.log(height_mm / v.max_mm)
        if best is None or d < best_d:
            best, best_d = v, d
    return best


@lru_cache(maxsize=8)
def _font(folder: str):
    from ._inkstitch import Font
    return Font(os.path.join(fonts_dir(), folder))


def list_fonts() -> dict:
    return {
        "default": "block",
        "fonts": [{
            "id": f.id, "name": f.name, "style": f.style, "description": f.description,
            "min_height_mm": round(f.min_mm, 1), "max_height_mm": round(f.max_mm, 1),
            "recommended_min_height_mm": round(max(f.min_mm, TEXT_MIN_MM), 1),
            "height_means": "capital letter height in mm",
            "license": f.license,
        } for f in FAMILIES],
    }


@dataclass
class RenderedText:
    group: object            # inkex Group (glyphs in font units, `scale` applied), inside a scratch doc
    bbox_mm: tuple           # (x0, y0, x1, y1) of the stitched glyphs, in mm, relative to the group origin
    variant: FontVariant
    scale: float


def render(text: str, family: Family, height_mm: float, color_hex: str, align: str = "center",
           letter_spacing_mm: float = 0.0, line_spacing_mm: float = 0.0) -> RenderedText:
    """Render text with Ink/Stitch lettering (auto-satin, letter order, etc.)."""
    import inkex
    from ._inkstitch import INKSTITCH_SVG_VERSION, PIXELS_PER_MM
    if not str(text).strip():
        raise EngineInputError("text is empty")
    if len(text) > 200:
        raise EngineInputError("text is too long (max 200 characters)")
    variant = pick_variant(family, height_mm)
    font = _font(variant.folder)
    scale = height_mm / variant.size_mm
    doc = inkex.load_svg(
        ('<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" '
         'xmlns:inkstitch="http://inkstitch.org/namespace" width="100mm" height="100mm" viewBox="0 0 377.95 377.95">'
         f'<metadata><inkstitch:inkstitch_svg_version>{INKSTITCH_SVG_VERSION}</inkstitch:inkstitch_svg_version>'
         '</metadata><g id="scratch"/></svg>').encode())
    holder = doc.getroot().getElementById("scratch")
    group = inkex.Group()
    holder.append(group)
    align_code = {"left": 0, "center": 1, "right": 2}.get(str(align).lower(), 1)
    font.render_text(str(text), group, trim_option=0, text_align=align_code,
                     letter_spacing=letter_spacing_mm / scale if scale else 0,
                     line_height=line_spacing_mm / scale if scale else 0)
    for el in group.iter():
        style = el.get("style")
        if not style:
            continue
        decls = []
        for decl in style.split(";"):
            if ":" not in decl:
                continue
            k, v = decl.split(":", 1)
            k = k.strip()
            if k in ("stroke", "fill") and v.strip().lower() not in ("none", ""):
                v = color_hex
            decls.append(f"{k}:{v}")
        el.set("style", ";".join(decls))
    group.set("transform", f"scale({scale:.6f})")
    bb = group.bounding_box()
    if bb is None:
        raise EngineInputError("none of these characters exist in this font")
    bbox = (bb.left / PIXELS_PER_MM, bb.top / PIXELS_PER_MM, bb.right / PIXELS_PER_MM, bb.bottom / PIXELS_PER_MM)
    return RenderedText(group, bbox, variant, scale)
