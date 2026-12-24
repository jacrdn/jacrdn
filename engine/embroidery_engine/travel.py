"""Travel under: replace same-color jumps/trims with running stitches nobody can see.

Professional digitizers rarely trim inside a color. They run the thread to the next
piece along a path that later stitching covers, or retrace a line of the same color (how
outlines are routed). Measured on 14 commercial 4x4 designs, they cut far less than we
did (docs/embroidery/ALGORITHM.md, "Benchmark").

1. Search (0.4 mm grid + needle points). Walk the plan backwards, tracking how much
   thread is sewn *after* the current point. For each same-color jump A -> B, Dijkstra
   runs over grid cells that are
     - covered later by dense stitching whose thread is at most MAX_DARKER (L*) lighter
       than the travel thread (cost 1),
     - inside this color's own area of the artwork (cost 3), or
     - densely covered by this color already (cost 4),
   (cells at the edge of a dense area cost EDGE_COST x), plus the needle points of this
   color's stitches, joined along their stitches (cost 2: retracing) and to needle points
   closer than HOP (the threads already touch).
2. Check (exact thread model). Every stitch is a 0.4 mm ribbon. The travel's ribbon
   (shrunk by EDGE_TOL) must lie inside the ribbons of stitches sewn after it (lightness
   rule as above), earlier stitches of its own color, or its color's artwork area, except
   near A and B (END_SLACK) and at most MAX_EXPOSED_MM2 in total. The grid alone can't
   guarantee that: travel ran ~0.15 mm beside outlines, visible on the fill next to them.
If the path is also at most 3x the straight distance + 10 mm (and at most 80 mm), the jump
becomes a running stitch along it. Otherwise it stays a jump (and a trim).
"""
from __future__ import annotations

import heapq
import math

import numpy as np
import shapely
from shapely.geometry import LineString, Point
from shapely.strtree import STRtree

from .colors import rgb_to_lab
from .plan import JUMP, STITCH, ColorRun, StitchPlan

CELL = 0.4            # mm
THREAD_W = 0.4        # mm
COVER_LAYERS = 1.2    # a cell counts as densely covered at this many layers of thread
MAX_DARKER = 30.0     # travel may be at most this much darker (L*) than what covers it
MAX_TRAVEL = 60.0     # mm, straight-line distance
MAX_PATH = 80.0       # mm
TRAVEL_STEP = 2.0     # mm, running stitch length for the travel
MIN_TRAVEL_STITCH = 1.0  # mm: path corners closer than this are dropped (no short stitches)
MIN_RETRACE_STITCH = 0.6  # mm: same, along retraced stitches
COST_HIDDEN, COST_LINE, COST_SAME = 1.0, 2.0, 4.0
EDGE_COST = 2.0       # multiplier for dense cells at the edge of their area
COST_REGION = 3.0     # inside this color's own area in the artwork
MARGIN = 12.0         # mm around the A-B box to search in
HOP = 0.4             # mm: needle points this close already touch (thread width): retrace may hop
END_LINK = 0.6        # mm: A and B join needle points this close
END_SLACK = 0.2       # mm: travel may leave/enter its pieces' edges this close to A and B
EDGE_TOL = 0.05       # mm: the travel ribbon may poke out this far
MAX_EXPOSED_MM2 = 0.02  # mm2 visible per travel allowed: edge slivers (~0.05 mm of one thread)


def _samples(x0, y0, x1, y1, step=0.1):
    L = math.hypot(x1 - x0, y1 - y0)
    n = max(1, int(L / step))
    t = (np.arange(n) + 0.5) / n
    return x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, L / n


def _shrink(ok: np.ndarray) -> np.ndarray:
    """Cell and its 4 neighbours: paths keep ~0.4 mm inside the area."""
    out = ok.copy()
    out[1:, :] &= ok[:-1, :]
    out[:-1, :] &= ok[1:, :]
    out[:, 1:] &= ok[:, :-1]
    out[:, :-1] &= ok[:, 1:]
    return out


def hide_travel(plan: StitchPlan, regions=None) -> tuple[StitchPlan, int]:
    """Returns (new plan, number of jumps turned into hidden travel).

    regions: optional [(hex, Polygon)] areas of each thread color in the artwork. Travel
    inside its own color's area shows that color where the artwork has it (e.g. across
    the small gap where two outline satins meet), so it counts as acceptable.
    """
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

    # all stitch segments in sewing order, for the exact (thread-model) check
    seg_coords, seg_order, seg_hex, seg_light = [], [], [], []
    order_of: dict[tuple[int, int], int] = {}
    lights = {}
    n_order = 0
    total: dict[str, np.ndarray] = {}
    for ri, run in enumerate(plan.runs):
        hexcol = run.thread.hex
        lights.setdefault(hexcol, float(rgb_to_lab(run.thread.rgb)[0]))
        g = total.setdefault(hexcol, np.zeros((H, W)))
        for i in range(len(run.cmds)):
            order_of[(ri, i)] = n_order
            n_order += 1
            if i and run.cmds[i] == STITCH and run.cmds[i - 1] == STITCH:
                seg_coords.append([(run.xs[i - 1], run.ys[i - 1]), (run.xs[i], run.ys[i])])
                seg_order.append(order_of[(ri, i)])
                seg_hex.append(hexcol)
                seg_light.append(lights[hexcol])
                iy, ix, w = cells(run.xs[i - 1], run.ys[i - 1], run.xs[i], run.ys[i])
                np.add.at(g, (iy, ix), w)
    if not seg_coords:
        return plan, 0
    seg_geoms = shapely.linestrings(seg_coords)
    seg_tree = STRtree(seg_geoms)
    seg_order = np.asarray(seg_order)
    seg_hex = np.asarray(seg_hex)
    seg_light = np.asarray(seg_light)

    def exposed_area(poly, at_order, hexcol, light, ax, ay, bx, by) -> float:
        line = LineString(poly)
        ribbon = line.buffer(THREAD_W / 2 - EDGE_TOL)
        idx = seg_tree.query(ribbon.buffer(THREAD_W / 2))
        if len(idx):
            later = (seg_order[idx] > at_order) & (seg_light[idx] - light <= MAX_DARKER)
            own_before = (seg_order[idx] <= at_order) & (seg_hex[idx] == hexcol)
            keep = idx[later | own_before]
            cover = shapely.union_all(shapely.buffer(seg_geoms[keep], THREAD_W / 2)) if len(keep) else Point()
        else:
            cover = Point()
        ends = Point(ax, ay).buffer(END_SLACK).union(Point(bx, by).buffer(END_SLACK))
        rest = ribbon.difference(cover).difference(ends)
        if hexcol in region_geom and not rest.is_empty:
            rest = rest.difference(region_geom[hexcol])
        return rest.area

    # own-color artwork regions: exact shapes for the check, cell masks for the search
    region_geom: dict = {}
    region_mask: dict = {}
    if regions:
        by_hex: dict = {}
        for hx, poly in regions:
            if poly is not None and not poly.is_empty:
                by_hex.setdefault(hx, []).append(poly)
        gy, gx = np.mgrid[0:H, 0:W]
        cx = gx0 + (gx + 0.5) * CELL
        cy = gy0 + (gy + 0.5) * CELL
        for hx, polys in by_hex.items():
            g = shapely.union_all(polys)
            region_geom[hx] = g
            inner = g.buffer(-THREAD_W / 2)
            region_mask[hx] = shapely.contains_xy(inner, cx, cy) if not inner.is_empty else np.zeros((H, W), bool)

    after = np.zeros((H, W))
    after_c = {h: np.zeros((H, W)) for h in total}
    top_l = np.full((H, W), np.nan)   # L* of the latest-sewn thread that densely covers the cell

    decisions: dict[tuple[int, int], list[tuple[float, float]]] = {}
    for ri in range(len(plan.runs) - 1, -1, -1):
        run = plan.runs[ri]
        hexcol = run.thread.hex
        light = lights[hexcol]
        mine_after = after_c[hexcol]
        own_idx = np.where(seg_hex == hexcol)[0]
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
            y0 = max(0, int((min(ay, by) - MARGIN - gy0) / CELL))
            y1 = min(H, int((max(ay, by) + MARGIN - gy0) / CELL) + 1)
            x0 = max(0, int((min(ax, bx) - MARGIN - gx0) / CELL))
            x1 = min(W, int((max(ax, bx) + MARGIN - gx0) / CELL) + 1)
            tl = top_l[y0:y1, x0:x1]
            # The exact check below decides; the grid only has to find candidates. Dense
            # cells at an area's edge cost more (EDGE_COST) so routes prefer interiors, but
            # stay usable: crossing a narrow later satin has no interior cells at all.
            hidden = (after[y0:y1, x0:x1] >= COVER_LAYERS) & ~np.isnan(tl) & (tl - light <= MAX_DARKER)
            mine_total = total[hexcol][y0:y1, x0:x1]
            same = (mine_total - mine_after[y0:y1, x0:x1]) >= COVER_LAYERS
            cost = np.full(hidden.shape, np.inf)
            if hexcol in region_mask:
                cost[region_mask[hexcol][y0:y1, x0:x1]] = COST_REGION
            cost[same] = np.minimum(cost[same], COST_SAME * EDGE_COST)
            cost[_shrink(same)] = COST_SAME
            cost[hidden] = COST_HIDDEN * EDGE_COST
            cost[_shrink(hidden)] = COST_HIDDEN
            wx0, wy0 = x0 * CELL + gx0, y0 * CELL + gy0
            box = shapely.box(wx0, wy0, wx0 + (x1 - x0) * CELL, wy0 + (y1 - y0) * CELL)
            near = seg_tree.query(box)
            own = near[seg_hex[near] == hexcol]
            route = _route(cost, wx0, wy0, seg_coords, own, (ax, ay), (bx, by))
            if route is None:
                continue
            length = sum(math.dist(p[:2], q[:2]) for p, q in zip(route, route[1:]))
            if length > min(3 * straight + 10.0, MAX_PATH):
                continue
            at = order_of[(ri, j)]
            for cand in _candidates(route):
                if exposed_area(cand, at, hexcol, light, ax, ay, bx, by) <= MAX_EXPOSED_MM2:
                    decisions[(ri, j)] = cand
                    break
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
                    last = q is pts[-1]
                    for s in range(1, m if last else m + 1):  # B itself is the piece's next stitch
                        nr.xs.append(p[0] + (q[0] - p[0]) * s / m)
                        nr.ys.append(p[1] + (q[1] - p[1]) * s / m)
                        nr.cmds.append(STITCH)
                i = k
                continue
            i += 1
        out.append(nr)
    return StitchPlan(out), len(decisions)


def _route(cost, wx0, wy0, seg_coords, own, A, B):
    """Cheapest path from A to B over a hybrid graph:
    - grid cells of the window with finite cost (hidden or own fill), 8-connected;
    - needle points of this color's stitches, joined along their stitches (cost COST_LINE)
      and to needle points within HOP (their threads already touch);
    - each needle point linked to the grid cell it sits in.
    Returns a list of (x, y, kind) with kind "g" (grid) or "n" (needle point), or None."""
    H, W = cost.shape
    ng = H * W
    key, pts = {}, []

    def node(p):
        k = (round(p[0], 3), round(p[1], 3))
        if k not in key:
            key[k] = len(pts)
            pts.append(k)
        return key[k]

    adj: dict[int, list] = {}

    def link(u, v, w):
        adj.setdefault(u, []).append((v, w))
        adj.setdefault(v, []).append((u, w))

    for si in own:
        (p, q) = seg_coords[si]
        u, v = node(p), node(q)
        if u != v:
            link(u + ng, v + ng, math.dist(p, q) * COST_LINE)
    ia, ib = node(A), node(B)
    P = np.asarray(pts, dtype=float).reshape(-1, 2)
    # hops between needle points whose threads touch, and A/B onto nearby needle points
    if len(P) > 1:
        bucket: dict = {}
        for k, (x, y) in enumerate(P):
            bucket.setdefault((int(x // HOP), int(y // HOP)), []).append(k)
        for k, (x, y) in enumerate(P):
            cx, cy = int(x // HOP), int(y // HOP)
            reach = END_LINK if k in (ia, ib) else HOP
            r = int(math.ceil(reach / HOP))
            for dx in range(-r, r + 1):
                for dy in range(-r, r + 1):
                    for m in bucket.get((cx + dx, cy + dy), ()):
                        if m > k:
                            d = math.dist(P[k], P[m])
                            lim = END_LINK if (k in (ia, ib) or m in (ia, ib)) else HOP
                            if d <= lim:
                                link(k + ng, m + ng, d * COST_LINE)
    # the endpoints sit on the edge of their pieces: let their cells in
    cost = cost.copy()
    for x, y in (A, B):
        iy, ix = int((y - wy0) / CELL), int((x - wx0) / CELL)
        if 0 <= iy < H and 0 <= ix < W:
            cost[iy, ix] = min(cost[iy, ix], COST_SAME)
    # needle points <-> their grid cell
    cell_nodes: dict[int, list[int]] = {}
    for k, (x, y) in enumerate(P):
        iy, ix = int((y - wy0) / CELL), int((x - wx0) / CELL)
        if not (0 <= iy < H and 0 <= ix < W):
            continue
        c = cost[iy, ix]
        if np.isfinite(c):
            cid = iy * W + ix
            cell_nodes.setdefault(cid, []).append(k + ng)
            w = math.dist((x, y), (wx0 + (ix + 0.5) * CELL, wy0 + (iy + 0.5) * CELL)) * c
            adj.setdefault(k + ng, []).append((cid, w))
    steps = ((1, 0, 1.0), (-1, 0, 1.0), (0, 1, 1.0), (0, -1, 1.0),
             (1, 1, 1.4142), (1, -1, 1.4142), (-1, 1, 1.4142), (-1, -1, 1.4142))
    src, dst = ia + ng, ib + ng
    dist = {src: 0.0}
    prev = {}
    pq = [(0.0, src)]
    while pq:
        d, u = heapq.heappop(pq)
        if u == dst:
            break
        if d > dist.get(u, math.inf):
            continue
        if u < ng:
            y, x = divmod(u, W)
            cu = cost[y, x]
            for dy, dx, m in steps:
                ny, nx = y + dy, x + dx
                if 0 <= ny < H and 0 <= nx < W and np.isfinite(cost[ny, nx]):
                    v = ny * W + nx
                    nd = d + m * CELL * (cu + cost[ny, nx]) / 2
                    if nd < dist.get(v, math.inf):
                        dist[v], prev[v] = nd, u
                        heapq.heappush(pq, (nd, v))
            for v in cell_nodes.get(u, ()):
                w = math.dist(P[v - ng], (wx0 + (x + 0.5) * CELL, wy0 + (y + 0.5) * CELL)) * cu
                nd = d + w
                if nd < dist.get(v, math.inf):
                    dist[v], prev[v] = nd, u
                    heapq.heappush(pq, (nd, v))
        else:
            for v, w in adj.get(u, ()):
                nd = d + w
                if nd < dist.get(v, math.inf):
                    dist[v], prev[v] = nd, u
                    heapq.heappush(pq, (nd, v))
    if dst not in dist:
        return None
    seq = [dst]
    while seq[-1] != src:
        seq.append(prev[seq[-1]])
    seq.reverse()
    out = []
    for u in seq:
        if u < ng:
            y, x = divmod(u, W)
            out.append((wx0 + (x + 0.5) * CELL, wy0 + (y + 0.5) * CELL, "g"))
        else:
            px, py = P[u - ng]
            out.append((float(px), float(py), "n"))
    return out


def _candidates(route):
    """Stitch polylines for a route, most simplified first. Grid stretches are simplified
    and thinned to >= 1 mm stitches; needle-point stretches keep their exact points
    (retracing), dropping only points closer than 0.5 mm that lie on the chord."""
    def proc(chunk, kind, grid_tol, grid_min, keep_exact):
        if len(chunk) <= 2:
            return chunk if not proc.started else chunk[1:]
        if kind == "g":
            res = _thin(_simplify(chunk, grid_tol), grid_min)
        elif keep_exact:
            res = _thin(chunk, MIN_RETRACE_STITCH)
        else:
            res = _thin(_simplify(chunk, 0.03), MIN_RETRACE_STITCH)
        return res if not proc.started else res[1:]

    out = []
    for args in ((0.15, MIN_TRAVEL_STITCH, False), (0.05, 0.6, False), (0.0, 0.0, True)):
        proc.started = False
        pts = []
        chunk, kind = [], None
        for x, y, k in route:
            if kind is not None and k != kind:
                pts.extend(proc(chunk, kind, *args))
                proc.started = True
                chunk = [chunk[-1]]
            chunk.append((x, y))
            kind = k
        pts.extend(proc(chunk, kind, *args))
        dedup = [pts[0]]
        for p in pts[1:]:
            if math.dist(p, dedup[-1]) > 1e-6:
                dedup.append(p)
        dedup[0] = route[0][:2]
        if math.dist(dedup[-1], route[-1][:2]) > 1e-6:
            dedup.append(route[-1][:2])
        out.append(dedup)
    return out


def _thin(pts, min_len=MIN_TRAVEL_STITCH):
    """Drop corners closer than min_len to the last kept one; keep both ends."""
    if len(pts) <= 2:
        return pts
    out = [pts[0]]
    for p in pts[1:-1]:
        if math.dist(p, out[-1]) >= min_len:
            out.append(p)
    if len(out) > 1 and math.dist(out[-1], pts[-1]) < min_len:
        out.pop()
    out.append(pts[-1])
    return out


def _simplify(pts, tol=0.15):
    try:
        ls = LineString(pts).simplify(tol, preserve_topology=False)
        out = list(ls.coords)
        out[0], out[-1] = pts[0], pts[-1]
        return out
    except Exception:  # noqa: BLE001
        return pts
