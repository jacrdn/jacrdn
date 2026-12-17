"""Internal design model: stitch objects in sewing order, each with one thread.

Our pipeline decides *what* to stitch (geometry, stitch type, angle, order,
underlay/compensation parameters). The objects are then written as an
Ink/Stitch-parameterized SVG (svgdoc.py) and Ink/Stitch generates the stitches.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable

import numpy as np

from .presets import Preset
from .threads import Thread

FILL, SATIN, RUNNING, TRIPLE, NODES = "fill", "satin", "running", "triple", "nodes"


@dataclass
class StitchObject:
    kind: str                              # fill | satin | running | triple | nodes
    thread: Thread
    geom: Any = None                       # fill: Polygon/MultiPolygon; running/triple: list of (N,2) arrays
    rails: tuple | None = None             # satin: (rail_a, rail_b), equal-length (N,2) arrays
    angle: float | None = None             # fill row direction, degrees, y-down screen convention
    params: dict = field(default_factory=dict)   # extra inkstitch:* params (override preset)
    build_nodes: Callable | None = None    # NODES: fn(parent_group) appends inkex nodes (lettering)
    label: str = ""
    anchor: tuple[float, float] = (0.0, 0.0)  # representative point (mm) for ordering / warnings
    depth: int = 0                         # stacking depth (0 = bottom)

    def bounds(self):
        if self.kind == FILL:
            return self.geom.bounds
        if self.kind == SATIN:
            pts = np.vstack(self.rails)
        elif self.kind in (RUNNING, TRIPLE):
            pts = np.vstack(self.geom)
        else:
            x, y = self.anchor
            return (x, y, x, y)
        return (float(pts[:, 0].min()), float(pts[:, 1].min()), float(pts[:, 0].max()), float(pts[:, 1].max()))


@dataclass
class Design:
    objects: list[StitchObject]
    preset: Preset
    warnings: list[dict] = field(default_factory=list)
    info: dict = field(default_factory=dict)

    def warn(self, code: str, message: str, where=None):
        w = {"code": code, "message": message}
        if where is not None:
            w["where_mm"] = [round(float(where[0]), 1), round(float(where[1]), 1)]
        self.warnings.append(w)
