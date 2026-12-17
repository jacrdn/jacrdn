"""Sewing order: respect stacking (lower layers first), group colors so each thread is
used as few times as possible, and keep travel short within a color."""
from __future__ import annotations

import math

import shapely
from shapely.strtree import STRtree

from .design import FILL, StitchObject
from .geometry import clean


def order(objs: list[StitchObject], before: set[tuple[int, int]]) -> list[int]:
    """Greedy topological order that keeps the current thread as long as possible.

    before: set of (i, j) meaning object i must be sewn before object j.
    """
    n = len(objs)
    preds = {i: set() for i in range(n)}
    succs = {i: set() for i in range(n)}
    for i, j in before:
        if i != j:
            preds[j].add(i)
            succs[i].add(j)
    done: list[int] = []
    remaining = set(range(n))
    ready = {i for i in remaining if not preds[i]}
    cur_thread = None
    pos = (0.0, 0.0)
    while remaining:
        if not ready:  # cycle (shouldn't happen): fall back to the lowest index
            ready = {min(remaining)}
        same = [i for i in ready if objs[i].thread == cur_thread]
        if not same:
            # next thread: prefer one we can finish in one go (all its remaining objects are
            # ready), then the lowest layer (background first), then the most work available
            score = {}
            for i in remaining:
                t = objs[i].thread
                s = score.setdefault(t, {"ready": 0, "left": 0, "depth": 10 ** 9, "first": i})
                s["left"] += 1
                if i in ready:
                    s["ready"] += 1
                    s["depth"] = min(s["depth"], objs[i].depth)
                    s["first"] = min(s["first"], i)
            cands = [t for t, s in score.items() if s["ready"]]
            cur_thread = min(cands, key=lambda t: (score[t]["ready"] < score[t]["left"], score[t]["depth"],
                                                   -score[t]["ready"], score[t]["first"]))
            same = [i for i in ready if objs[i].thread == cur_thread]
        nxt = min(same, key=lambda i: (math.dist(pos, objs[i].anchor), i))
        done.append(nxt)
        remaining.discard(nxt)
        ready.discard(nxt)
        pos = objs[nxt].anchor
        for j in succs[nxt]:
            preds[j].discard(nxt)
            if not preds[j] and j in remaining:
                ready.add(j)
    return done


def expand_under_later(objs: list[StitchObject], footprints: list, overlap_mm: float, limit=None):
    """Let each fill extend `overlap_mm` underneath objects sewn after it that touch it,
    so no fabric shows through at the seams. `footprints[k]` is the area covered by
    object k (used both to detect touching and to bound the expansion). `limit`, if
    given, is an area the expansion may never leave (e.g. the opaque part of the image).
    """
    if not objs:
        return
    geoms = [f if f is not None else shapely.Point() for f in footprints]
    tree = STRtree(geoms)
    for k, obj in enumerate(objs):
        if obj.kind != FILL or obj.geom.is_empty:
            continue
        grown = obj.geom.buffer(overlap_mm, join_style="round")
        idx = tree.query(grown)
        later = [geoms[j] for j in idx if j > k and not geoms[j].is_empty and geoms[j].intersects(grown)]
        if not later:
            continue
        extra = grown.intersection(shapely.union_all(later))
        if limit is not None:
            extra = extra.intersection(limit)
        obj.geom = clean(obj.geom.union(extra), min_area=0.01)
