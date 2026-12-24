"""Travel under: replace same-color jumps/trims with running stitches that stay hidden.

Professional digitizers rarely trim inside a color. They run the thread to the next
piece along a path that a later fill, satin or outline will cover. Measured on 14
commercial 4x4 designs, they used about a tenth of our trims (docs/embroidery/ALGORITHM.md).

How: walk the plan backwards on a 0.4 mm grid, tracking how much thread is sewn
*after* the current point (`after`) and, per color, how much of that color is sewn
*before* it. For each same-color jump A -> B we search the cheapest grid path where
every cell is either
  - covered later by dense stitching (cost 1), as long as that covering thread isn't
    much lighter than the travel thread (dark travel would shadow through), or
  - already densely covered by this same color (cost 4: a same-color running stitch on
    top of its own fill barely shows, but we prefer hidden cells).
If the path is at most 2x the straight distance + 6 mm, the jump becomes a running
stitch along it. Otherwise it stays a jump (and a trim).
"""
from __future__ import annotations

import heapq
import math

import numpy as np

from .colors import rgb_to_lab
from .plan import JUMP, STITCH, ColorRun, StitchPlan

CELL = 0.4            # mm
THREAD_W = 0.4        # mm
COVER_LAYERS = 1.2    # a cell counts as covered at this many layers of thread
MAX_DARKER = 30.0     # travel may be at most this much darker (L*) than what covers it
MAX_TRAVEL = 60.0     # mm, straight-line distance
TRAVEL_STEP = 2.0     # mm, running stitch length for the travel
COST_HIDDEN, COST_SAME = 1.0, 4.0
MARGIN = 6.0          # mm around A-B box to search in


def _samples(x0, y0, x1, y1, step=0.1):
    L = math.hypot(x1 - x0, y1 - y0)
    n = max(1, int(L / step))
    t = (np.arange(n) + 0.5) / n
    return x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, L / n


def _covered(dep: np.ndarray) -> np.ndarray:
    """Cell and its 4 neighbours reach COVER_LAYERS: the path stays ~0.4 mm inside."""
    ok = dep >= COVER_LAYERS
    out = ok.copy()
    out[1:, :] &= ok[:-1, :]
    out[:-1, :] &= ok[1:, :]
    out[:, 1:] &= ok[:, :-1]
    out[:, :-1] &= ok[:, 1:]
    return out


def _search(cost: np.ndarray, a: tuple[int, int], b: tuple[int, int]):
    """Dijkstra on an 8-connected grid. cost: inf = blocked. Returns list of (iy, ix) or None."""
    H, W = cost.shape
    dist = np.full(cost.shape, np.inf)
    prev = -np.ones(cost.shape, dtype=np.int64)
    dist[a] = 0.0
    pq = [(0.0, a[0] * W + a[1])]
    steps = ((1, 0, 1.0), (-1, 0, 1.0), (0, 1, 1.0), (0, -1, 1.0),
             (1, 1, 1.4142), (1, -1, 1.4142), (-1, 1, 1.4142), (-1, -1, 1.4142))
    target = b[0] * W + b[1]
    while pq:
        d, k = heapq.heappop(pq)
        if k == target:
            break
        y, x = divmod(k, W)
        if d > dist[y, x]:
            continue
        for dy, dx, m in steps:
            ny, nx = y + dy, x + dx
            if 0 <= ny < H and 0 <= nx < W:
                c = cost[ny, nx]
                if c == np.inf:
                    continue
                nd = d + m * c
                if nd < dist[ny, nx]:
                    dist[ny, nx] = nd
                    prev[ny, nx] = k
                    heapq.heappush(pq, (nd, ny * W + nx))
    if dist[b] == np.inf:
        return None
    path, k = [], target
    while k != -1:
        path.append(divmod(int(k), W))
        if k == a[0] * W + a[1]:
            break
        k = prev[path[-1]]
    return path[::-1]


def hide_travel(plan: StitchPlan) -> tuple[StitchPlan, int]:
    """Returns (new plan, number of jumps turned into hidden travel)."""
    xs = [x for r in plan.runs for x in r.xs]
    ys = [y for r in plan.runs for y in r.ys]
    if not xs:
        return plan, 0
    gx0, gy0 = min(xs) - 2, min(ys) - 2
    W = int((max(xs) - gx0 + 2) / CELL) + 3
    H = int((max(ys) - gy0 + 2) / CELL) + 3
    per_sample = THREAD_W / (CELL * CELL)

    def cells(ax, ay, bx, by):
        px, py, dl = _samples(ax, ay, bx, by)
        return ((py - gy0) / CELL).astype(int), ((px - gx0) / CELL).astype(int), dl * per_sample

    def cell_of(x, y):
        return int((y - gy0) / CELL), int((x - gx0) / CELL)

    # total thread per color (by hex), so "same color sewn before" = total - after
    total: dict[str, np.ndarray] = {}
    for run in plan.runs:
        g = total.setdefault(run.thread.hex, np.zeros((H, W)))
        for i in range(1, len(run.cmds)):
            if run.cmds[i] == STITCH and run.cmds[i - 1] == STITCH:
                iy, ix, w = cells(run.xs[i - 1], run.ys[i - 1], run.xs[i], run.ys[i])
                np.add.at(g, (iy, ix), w)
    after = np.zeros((H, W))
    after_c = {h: np.zeros((H, W)) for h in total}
    top_l = np.full((H, W), np.nan)   # L* of the latest-sewn thread that covers the cell

    decisions: dict[tuple[int, int], list[tuple[float, float]]] = {}
    for ri in range(len(plan.runs) - 1, -1, -1):
        run = plan.runs[ri]
        light = float(rgb_to_lab(run.thread.rgb)[0])
        mine_after = after_c[run.thread.hex]
        cm = run.cmds
        for i in range(len(cm) - 1, 0, -1):
            if cm[i] != STITCH:
                continue
            if cm[i - 1] == STITCH:
                iy, ix, w = cells(run.xs[i - 1], run.ys[i - 1], run.xs[i], run.ys[i])
                np.add.at(after, (iy, ix), w)
                np.add.at(mine_after, (iy, ix), w)
                newly = (after[iy, ix] >= COVER_LAYERS) & np.isnan(top_l[iy, ix])
                top_l[iy[newly], ix[newly]] = light
                continue
            j = i - 1
            while j >= 0 and cm[j] != STITCH:
                j -= 1
            if j < 0:
                continue  # start of the color: nothing to connect
            b = i - 1
            while b > j and cm[b] != JUMP:
                b -= 1
            if cm[b] != JUMP:
                continue
            ax, ay, bx, by = run.xs[j], run.ys[j], run.xs[b], run.ys[b]
            straight = math.hypot(bx - ax, by - ay)
            if straight > MAX_TRAVEL:
                continue
            # search window
            y0 = max(0, int((min(ay, by) - MARGIN - gy0) / CELL))
            y1 = min(H, int((max(ay, by) + MARGIN - gy0) / CELL) + 1)
            x0 = max(0, int((min(ax, bx) - MARGIN - gx0) / CELL))
            x1 = min(W, int((max(ax, bx) + MARGIN - gx0) / CELL) + 1)
            win_after = after[y0:y1, x0:x1]
            hidden = _covered(win_after)
            tl = top_l[y0:y1, x0:x1]
            hidden &= ~np.isnan(tl) & (tl - light <= MAX_DARKER)
            same = _covered(total[run.thread.hex][y0:y1, x0:x1] - mine_after[y0:y1, x0:x1])
            cost = np.full(hidden.shape, np.inf)
            cost[same] = COST_SAME
            cost[hidden] = COST_HIDDEN
            ca = cell_of(ax, ay)
            cb = cell_of(bx, by)
            ca = (ca[0] - y0, ca[1] - x0)
            cb = (cb[0] - y0, cb[1] - x0)
            # the endpoints sit on the edge of their pieces: let them in
            cost[ca] = min(cost[ca], COST_SAME)
            cost[cb] = min(cost[cb], COST_SAME)
            path = _search(cost, ca, cb)
            if path is None:
                continue
            pts = [((px + x0 + 0.5) * CELL + gx0, (py + y0 + 0.5) * CELL + gy0) for py, px in path]
            pts[0], pts[-1] = (ax, ay), (bx, by)
            length = sum(math.dist(p, q) for p, q in zip(pts, pts[1:]))
            if length > 2 * straight + 6.0:
                continue
            decisions[(ri, j)] = _simplify(pts)
    if not decisions:
        return plan, 0
    out = []
    for ri, run in enumerate(plan.runs):
        nr = ColorRun(run.thread)
        i, n = 0, len(run.cmds)
        while i < n:
            nr.xs.append(run.xs[i])
            nr.ys.append(run.ys[i])
            nr.cmds.append(run.cmds[i])
            pts = decisions.get((ri, i)) if run.cmds[i] == STITCH else None
            if pts:
                k = i + 1
                while k < n and run.cmds[k] != STITCH:
                    k += 1
                for p, q in zip(pts, pts[1:]):
                    m = max(1, math.ceil(math.dist(p, q) / TRAVEL_STEP))
                    for s in range(1, m + 1):
                        nr.xs.append(p[0] + (q[0] - p[0]) * s / m)
                        nr.ys.append(p[1] + (q[1] - p[1]) * s / m)
                        nr.cmds.append(STITCH)
                i = k
                continue
            i += 1
        out.append(nr)
    return StitchPlan(out), len(decisions)


def _simplify(pts, tol=0.25):
    try:
        from shapely.geometry import LineString
        ls = LineString(pts).simplify(tol, preserve_topology=False)
        out = list(ls.coords)
        out[0], out[-1] = pts[0], pts[-1]
        return out
    except Exception:  # noqa: BLE001
        return pts
