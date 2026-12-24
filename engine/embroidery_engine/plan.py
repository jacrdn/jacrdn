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


def normalize_moves(plan: StitchPlan) -> StitchPlan:
    """Each move between stitches becomes exactly one JUMP to where the next stitch
    starts, preceded by one TRIM if this color already sewed something.

    This is what reaches the machine anyway: the PES writer turns every jump after
    sewing into a trim-jump. Normalizing here keeps the report, preview and file in step
    (and stops back-to-back jumps from becoming two cuts).
    """
    out = []
    for run in plan.runs:
        nr = ColorRun(run.thread)
        pending = None
        sewn = False
        for x, y, c in zip(run.xs, run.ys, run.cmds):
            if c == JUMP:
                pending = (x, y)
                continue
            if c == TRIM:
                continue
            if pending is not None:
                last = (nr.xs[-1], nr.ys[-1]) if nr.xs else None
                if pending != last:
                    if sewn:
                        nr.xs.append(last[0])
                        nr.ys.append(last[1])
                        nr.cmds.append(TRIM)
                    nr.xs.append(pending[0])
                    nr.ys.append(pending[1])
                    nr.cmds.append(JUMP)
                pending = None
            if not nr.xs:  # a color must start with a JUMP to its first point
                nr.xs.append(x)
                nr.ys.append(y)
                nr.cmds.append(JUMP)
            nr.xs.append(x)
            nr.ys.append(y)
            nr.cmds.append(STITCH)
            sewn = True
        if nr.xs:
            out.append(nr)
    return StitchPlan(out)
