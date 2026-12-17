"""Stitch plan in mm (hoop center origin), grouped by thread in sewing order."""
from __future__ import annotations

from dataclasses import dataclass, field

from .threads import Thread

STITCH, JUMP, TRIM = 0, 1, 2


@dataclass
class ColorRun:
    thread: Thread
    xs: list = field(default_factory=list)
    ys: list = field(default_factory=list)
    cmds: list = field(default_factory=list)   # STITCH | JUMP | TRIM per entry (TRIM has no movement)


@dataclass
class StitchPlan:
    runs: list[ColorRun]
