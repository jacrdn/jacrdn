"""Density presets -> Ink/Stitch parameters and pipeline thresholds.

standard : woven cotton / quilting cotton with tear-away or cut-away stabilizer
light    : knits and stretchy fabric (a bit less dense, more pull compensation)
dense    : towels / terry (denser, heavier underlay so stitches sit on top of the pile)

options.density ("low" | "normal" | "high") scales spacing on top of the preset.
options.trim_mm (1-50) overrides the jump length above which the thread is trimmed.
"""
from __future__ import annotations

from dataclasses import dataclass, replace


@dataclass(frozen=True)
class Preset:
    name: str
    fill_spacing_mm: float          # tatami row spacing
    fill_stitch_mm: float           # tatami max stitch length
    fill_pull_comp_mm: float        # expand fills (Ink/Stitch expand_mm)
    fill_underlay_spacing_mm: float
    fill_underlay_inset_mm: float
    satin_spacing_mm: float         # zigzag spacing (one side to the other)
    satin_pull_comp_mm: float       # added to each side of the column
    satin_zigzag_underlay: bool
    satin_split_mm: float           # satins wider than this get split stitches
    running_len_mm: float
    overlap_mm: float               # lower layers extend this far under upper ones
    min_satin_mm: float = 1.0       # narrower than this -> running/triple
    max_satin_mm: float = 8.0       # wider than this -> fill
    min_stitch_mm: float = 0.55     # shorter stitches are merged. Tatami row ends made most short stitches: 0.3 left 2-7% under 0.5 mm, 0.45 left ~3x the commercial rate (~0.5%); 0.55 matches it
    collapse_mm: float = 3.0        # same-color moves shorter than this become travel stitches
    trim_mm: float = 6.0            # same-color moves longer than this get a trim
    travel_under: bool = True       # sew same-color moves as running stitch when later stitching hides them


PRESETS = {
    # Fill rows: 0.22 mm (Brother PE-Design's default 4.5 lines/mm). 14 commercial 4x4 designs
    # measured 0.20-0.21 mm between rows and ~4 mm fill stitches (see ALGORITHM.md, "Benchmark").
    "standard": Preset("standard", fill_spacing_mm=0.22, fill_stitch_mm=4.0, fill_pull_comp_mm=0.2,
                       fill_underlay_spacing_mm=2.0, fill_underlay_inset_mm=0.5,
                       satin_spacing_mm=0.40, satin_pull_comp_mm=0.2, satin_zigzag_underlay=True,
                       satin_split_mm=6.5, running_len_mm=2.5, overlap_mm=0.4),
    "light": Preset("light", fill_spacing_mm=0.25, fill_stitch_mm=4.0, fill_pull_comp_mm=0.3,
                    fill_underlay_spacing_mm=2.2, fill_underlay_inset_mm=0.5,
                    satin_spacing_mm=0.45, satin_pull_comp_mm=0.3, satin_zigzag_underlay=True,
                    satin_split_mm=6.5, running_len_mm=2.5, overlap_mm=0.5),
    "dense": Preset("dense", fill_spacing_mm=0.20, fill_stitch_mm=3.5, fill_pull_comp_mm=0.25,
                    fill_underlay_spacing_mm=1.5, fill_underlay_inset_mm=0.4,
                    satin_spacing_mm=0.35, satin_pull_comp_mm=0.25, satin_zigzag_underlay=True,
                    satin_split_mm=6.0, running_len_mm=2.0, overlap_mm=0.5),
}

_DENSITY_FACTOR = {"low": 1.15, "light": 1.15, "normal": 1.0, "high": 0.9, "dense": 0.9}


def get_preset(options: dict | None) -> Preset:
    options = options or {}
    p = PRESETS.get(str(options.get("preset", "standard")).lower(), PRESETS["standard"])
    k = _DENSITY_FACTOR.get(str(options.get("density", "normal")).lower(), 1.0)
    if k != 1.0:
        p = replace(p, fill_spacing_mm=round(p.fill_spacing_mm * k, 3), satin_spacing_mm=round(p.satin_spacing_mm * k, 3))
    trim = options.get("trim_mm")
    if isinstance(trim, (int, float)) and 1.0 <= trim <= 50.0:
        p = replace(p, trim_mm=float(trim), collapse_mm=min(p.collapse_mm, float(trim)))
    return p
