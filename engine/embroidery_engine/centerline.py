"""Centerlines of narrow shapes, and satin columns built along them.

Pipeline for one narrow polygon (all mm):
  rasterize -> Zhang-Suen thinning -> skeleton graph -> prune short spurs ->
  pair branches straight through junctions into "strokes" -> extend free ends to
  the tip, trim ends that stop at a junction so they tuck ~overlap under the
  crossing stroke -> smooth + resample -> rungs cast along the normal and clipped
  by the polygon give the two satin rails (equal node counts, so Ink/Stitch pairs
  the nodes as rungs).
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import shapely
from shapely.geometry import LineString, Point

from .geometry import polygons_of, resample, smooth_open, tangents
from .raster import rasterize, skeleton_graph, thin


@dataclass
class Stroke:
    coords: np.ndarray            # centerline, mm
    closed: bool
    max_hw: float | None = None   # cap on the half-width of the column (corner pieces)


def _px_to_mm(path, origin, scale):
    x0, y0 = origin
    return np.array([(x0 + (c + 0.5) / scale, y0 + (r + 0.5) / scale) for r, c in path], dtype=np.float64)


def _local_radius(boundary, pts: np.ndarray) -> np.ndarray:
    if len(pts) == 0:
        return np.zeros(0)
    return shapely.distance(boundary, shapely.points(pts))


def centerline_strokes(poly, overlap_mm: float = 0.4, scale: float | None = None,
                       split_corners: bool = True) -> list[Stroke]:
    """Split a narrow (Multi)Polygon into centerline strokes."""
    strokes: list[Stroke] = []
    for p in polygons_of(poly):
        strokes.extend(_strokes_for_polygon(p, overlap_mm, scale, split_corners))
    return strokes


def _strokes_for_polygon(poly, overlap_mm, scale, split_corners=True):
    from .geometry import max_inscribed_radius
    r_max = max_inscribed_radius(poly)
    if scale is None:
        # at least ~8 px across the widest part, at most 25 px/mm
        scale = float(np.clip(4.0 / max(r_max, 0.05), 8.0, 25.0))
    mask, origin = rasterize(poly, scale)
    skel = thin(mask)
    nodes, branches = skeleton_graph(skel)
    if not branches:
        # tiny blob: a single short stroke along the long axis
        return _fallback_stroke(poly)

    boundary = poly.boundary
    edges = []
    for a, b, path in branches:
        c = _px_to_mm(path, origin, scale)
        if len(c) >= 2:
            edges.append([a, b, c])
    node_mm = {k: np.array([origin[0] + (v[1] + 0.5) / scale, origin[1] + (v[0] + 0.5) / scale]) for k, v in nodes.items()}
    node_r = {k: float(_local_radius(boundary, v[None, :])[0]) for k, v in node_mm.items()}

    edges = _prune(edges, node_r)
    if not edges:
        return _fallback_stroke(poly)
    chains = _pair_through_junctions(edges, node_mm)

    deg = _degrees(edges)
    out = []
    for chain_coords, start_node, end_node, closed in chains:
        c = _clean_polyline(chain_coords)
        if len(c) < 2:
            continue
        if not closed:
            c = _fix_end(c, start_node, deg, node_mm, node_r, boundary, overlap_mm, at_start=True)
            c = _fix_end(c, end_node, deg, node_mm, node_r, boundary, overlap_mm, at_start=False)
        pieces = _split_corners(c, closed, poly, boundary, overlap_mm) if split_corners else [Stroke(c, closed)]
        for st in pieces:
            if len(st.coords) >= 2 and LineString(st.coords).length > 0.3:
                out.append(st)
    return out


def _turn_angles(c: np.ndarray, window_pts: int) -> np.ndarray:
    n = len(c)
    ang = np.zeros(n)
    for i in range(window_pts, n - window_pts):
        v1 = c[i] - c[i - window_pts]
        v2 = c[i + window_pts] - c[i]
        n1, n2 = np.hypot(*v1), np.hypot(*v2)
        if n1 == 0 or n2 == 0:
            continue
        ang[i] = math.degrees(math.acos(float(np.clip(np.dot(v1, v2) / (n1 * n2), -1, 1))))
    return ang


def _exit_distance(p, t, poly, limit):
    """Distance from p along direction t to where the ray leaves poly."""
    seg = LineString([p, p + t * limit]).intersection(poly)
    best = 0.0
    for g in getattr(seg, "geoms", [seg]):
        if g.geom_type == "LineString" and g.distance(Point(p)) < 0.05:
            best = max(best, float(np.hypot(*(np.asarray(g.coords)[-1] - p))), float(np.hypot(*(np.asarray(g.coords)[0] - p))))
    return best


def _split_corners(c, closed, poly, boundary, overlap_mm=0.4, min_turn=55.0):
    """Split a stroke at sharp corners (a satin can't turn more than ~60 degrees without
    piling stitches on the inside of the turn). Butt joint: the incoming piece runs on
    to the outside of the corner (square end, or a taper at a sharp apex), the outgoing
    piece starts tucked `overlap_mm` underneath it."""
    step = 0.25
    r = resample(c, step)
    if len(r) < 8:
        return [Stroke(c, closed)]
    rad = _local_radius(boundary, r)
    w = max(3, int(round(max(1.2, float(np.median(rad)) * 1.2) / step)))
    if closed:
        ext = np.vstack([r[-w - 1:-1], r, r[1:w + 1]])
        ang = _turn_angles(ext, w)[w:-w]
    else:
        ang = _turn_angles(r, w)
    corners = []
    taken = np.zeros(len(r), dtype=bool)
    for i in np.argsort(-ang):
        if ang[i] < min_turn:
            break
        if taken[max(0, i - 2 * w):i + 2 * w + 1].any():
            continue
        if not closed and (i < 2 * w or i > len(r) - 2 * w - 1):
            continue
        corners.append(int(i))
        taken[i] = True
    if not corners:
        return [Stroke(c, closed)]
    corners.sort()
    if closed:
        k = corners[0]
        r = np.vstack([r[k:-1], r[:k + 1]])
        rad = np.concatenate([rad[k:-1], rad[:k + 1]])
        corners = [ci - k for ci in corners]
        cut_list = corners + [len(r) - 1]
        n = len(r) - 1
    else:
        cut_list = [0] + corners + [len(r) - 1]
        n = len(r)

    def at(i):
        return r[i % n] if closed else r[min(max(i, 0), len(r) - 1)]

    h = max(1, w // 2)
    info = {}
    for ci in corners:
        # directions measured away from the (rounded) corner itself
        t1 = at(ci - h) - at(ci - 2 * w)
        t2 = at(ci + 2 * w) - at(ci + h)
        t1 = t1 / max(float(np.hypot(*t1)), 1e-9)
        t2 = t2 / max(float(np.hypot(*t2)), 1e-9)
        interior = math.acos(float(np.clip(np.dot(-t1, t2), -1, 1)))
        info[ci] = (t1, t2, interior)
    if closed:
        info[len(r) - 1] = info[0]

    pieces = []
    for a, b in zip(cut_list[:-1], cut_list[1:]):
        seg = r[a:b + 1]
        if len(seg) < 2:
            continue
        hw = float(np.median(rad[a:b + 1])) if b > a else float(rad[a])
        start_off = 0
        if a in info:
            # tuck the start under the previous piece (and skip the rounded corner)
            _, _, interior = info[a]
            tuck = hw / max(math.tan(interior / 2), 0.3) - overlap_mm
            d = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(seg, axis=0).T))])
            ok = np.nonzero(d >= max(tuck, 0.0))[0]
            start_off = max(h, int(ok[0]) if len(ok) else len(seg))
        end_cut = len(seg)
        if b in info:
            end_cut = len(seg) - h
        if end_cut - start_off < 2:
            continue
        seg = seg[start_off:end_cut]
        if b in info:
            # run straight on to the outside of the corner
            t1, _, _ = info[b]
            reach = _exit_distance(seg[-1], t1, poly, 8 * hw + 2)
            if reach > 0.2:
                steps = np.arange(step, reach - 0.1, step)
                if len(steps):
                    seg = np.vstack([seg] + [seg[-1] + t1 * s_ for s_ in steps])
        if len(seg) >= 2:
            pieces.append(Stroke(seg, False, max_hw=hw * 1.1 + 0.1))
    return pieces or [Stroke(c, closed)]


def _fallback_stroke(poly):
    from .geometry import principal_angle
    a = math.radians(principal_angle(poly))
    c = poly.centroid
    L = math.sqrt(poly.area) * 2 + 2
    ln = LineString([(c.x - L * math.cos(a), c.y - L * math.sin(a)), (c.x + L * math.cos(a), c.y + L * math.sin(a))])
    seg = ln.intersection(poly)
    segs = [g for g in getattr(seg, "geoms", [seg]) if g.geom_type == "LineString" and g.length > 0.2]
    return [Stroke(np.asarray(s.coords), False) for s in segs]


def _clean_polyline(c):
    c = np.asarray(c, dtype=np.float64)
    if len(c) < 2:
        return c
    keep = np.concatenate([[True], np.hypot(*np.diff(c, axis=0).T) > 1e-6])
    return c[keep]


def _degrees(edges):
    deg = {}
    for a, b, _ in edges:
        deg[a] = deg.get(a, 0) + 1
        deg[b] = deg.get(b, 0) + 1
    return deg


def _edge_len(c):
    return float(np.hypot(*np.diff(c, axis=0).T).sum()) if len(c) > 1 else 0.0


def _prune(edges, node_r):
    """Remove spurs: branches with a free end that are short compared with the local
    radius at their junction (thinning artifacts at corners)."""
    changed = True
    while changed:
        changed = False
        deg = _degrees(edges)
        for e in list(edges):
            a, b, c = e
            if a == b:
                continue
            free_a, free_b = deg[a] == 1, deg[b] == 1
            if free_a == free_b:
                continue
            junction = b if free_a else a
            if deg[junction] < 3:
                continue
            if _edge_len(c) < 1.6 * node_r.get(junction, 0) + 0.3:
                edges.remove(e)
                changed = True
                break
        if not changed:
            changed = _merge_degree_two(edges)
    return edges


def _merge_degree_two(edges):
    deg = _degrees(edges)
    for node, d in deg.items():
        if d != 2:
            continue
        inc = [e for e in edges if e[0] == node or e[1] == node]
        if len(inc) != 2 or inc[0] is inc[1]:
            continue
        e1, e2 = inc
        c1 = e1[2] if e1[1] == node else e1[2][::-1]
        o1 = e1[0] if e1[1] == node else e1[1]
        c2 = e2[2] if e2[0] == node else e2[2][::-1]
        o2 = e2[1] if e2[0] == node else e2[0]
        edges.remove(e1)
        edges.remove(e2)
        edges.append([o1, o2, np.vstack([c1, c2[1:]])])
        return True
    return False


def _direction_from(node_pt, c, at_start, dist=1.5):
    """Unit vector pointing from the node into the edge, measured ~dist mm along it."""
    pts = c if at_start else c[::-1]
    acc = 0.0
    target = pts[-1]
    for p, q in zip(pts[:-1], pts[1:]):
        acc += float(np.hypot(*(q - p)))
        if acc >= dist:
            target = q
            break
    v = target - node_pt
    n = float(np.hypot(*v))
    return v / n if n > 0 else np.array([1.0, 0.0])


def _pair_through_junctions(edges, node_mm):
    """Join edges into chains, continuing straight through junctions."""
    # incident edge ends per node: (edge index, at_start)
    inc = {}
    for i, (a, b, c) in enumerate(edges):
        inc.setdefault(a, []).append((i, True))
        inc.setdefault(b, []).append((i, False))
    link = {}  # (edge, at_start) -> (edge, at_start)
    for node, ends in inc.items():
        if len(ends) < 2:
            continue
        if len(ends) == 2 and ends[0][0] == ends[1][0]:
            continue  # closed loop handled below
        dirs = {e: _direction_from(node_mm[node], edges[e[0]][2], e[1]) for e in ends}
        free = set(ends)
        pairs = []
        for e1 in ends:
            for e2 in ends:
                if e1 < e2:
                    pairs.append((float(np.dot(dirs[e1], dirs[e2])), e1, e2))
        pairs.sort()
        for dot, e1, e2 in pairs:
            # dot = cos(angle between outgoing directions); -1 = perfectly straight through
            if dot > -0.5:  # turning more than 60 degrees: don't join
                break
            if e1 in free and e2 in free and e1[0] != e2[0]:
                link[e1] = e2
                link[e2] = e1
                free.discard(e1)
                free.discard(e2)

    # (edge, at_start) ends: walk chains from every unlinked end, then leftover cycles
    used = set()
    chains = []

    def walk(i, enter_at_start):
        coords = []
        first = edges[i][0] if enter_at_start else edges[i][1]
        last = first
        e, s = i, enter_at_start
        while e not in used:
            used.add(e)
            a, b, c = edges[e]
            seg = c if s else c[::-1]
            coords.append(seg if not coords else seg[1:])
            last = b if s else a
            exit_end = (e, not s)
            if exit_end not in link:
                break
            e, s = link[exit_end]
        return np.vstack(coords), first, last

    for i in range(len(edges)):
        for at_start in (True, False):
            if i in used or (i, at_start) in link:
                continue
            c, first, last = walk(i, at_start)
            closed = edges[i][0] == edges[i][1] and first == last and len(c) > 3
            chains.append((c, first, last, closed))
    for i in range(len(edges)):
        if i not in used:
            c, first, last = walk(i, True)
            chains.append((c, first, last, True))
    return chains


def _fix_end(c, node, deg, node_mm, node_r, boundary, overlap_mm, at_start):
    """Extend a free end to the shape's tip, or trim an end that stops at a junction."""
    if deg.get(node, 1) <= 1:
        # free end: extend along the end tangent until we leave the shape
        pts = c if not at_start else c[::-1]
        tail = pts[-min(len(pts), 6):]
        v = tail[-1] - tail[0]
        n = float(np.hypot(*v))
        if n == 0:
            return c
        v = v / n
        r = float(_local_radius(boundary, pts[-1][None, :])[0])
        ext = pts[-1] + v * max(r - 0.15, 0.0)
        pts = np.vstack([pts, ext[None, :]])
        return pts if not at_start else pts[::-1]
    # ends at a junction it doesn't continue through: tuck under the crossing stroke
    r = node_r.get(node, 0.0)
    stop = max(r - overlap_mm, 0.0)
    center = node_mm[node]
    pts = c if not at_start else c[::-1]
    d = np.hypot(*(pts - center).T)
    # drop the tail that lies within `stop` of the node (only the end run: the line may
    # pass near the same node earlier, e.g. a loop that returns to its junction)
    cut = len(pts)
    while cut > 2 and d[cut - 1] < stop:
        cut -= 1
    pts = pts[:cut]
    return pts if not at_start else pts[::-1]


# --------------------------------------------------------------------------- satin rails
def satin_rails(stroke: Stroke, poly, step_mm: float = 0.5, max_half_width: float | None = None,
                min_width: float = 0.4):
    """Cast rungs along the stroke's normals and clip them by poly -> (rail_a, rail_b)."""
    c = resample(stroke.coords, 0.25)
    if len(c) < 2:
        return None
    c = smooth_open(c, 2.0)
    c = resample(c, step_mm)
    if len(c) < 2:
        return None
    t = tangents(c)
    n = np.stack([-t[:, 1], t[:, 0]], axis=1)
    boundary = poly.boundary
    r = _local_radius(boundary, c)
    shape = poly.buffer(0.02)
    a_pts, b_pts = [], []
    for i, (p, nv) in enumerate(zip(c, n)):
        reach = max(2.5 * r[i], 0.5) + 0.5
        seg = LineString([p - nv * reach, p + nv * reach])
        hit = seg.intersection(shape)
        piece = None
        for g in getattr(hit, "geoms", [hit]):
            if g.geom_type == "LineString" and not g.is_empty and g.distance(Point(p)) < 1e-6 + 0.05:
                piece = g
                break
        if piece is None:
            ha = hb = max(r[i], 0.1)
        else:
            q = np.asarray(piece.coords)
            proj = (q - p) @ nv
            ha, hb = float(proj.max()), float(-proj.min())
        limit = min(max_half_width or 1e9, stroke.max_hw or 1e9)
        cap = min(1.35 * r[i] + 0.25, limit)
        ha, hb = min(max(ha, 0.0), cap), min(max(hb, 0.0), cap)
        a_pts.append(p + nv * ha)
        b_pts.append(p - nv * hb)
    a, b = _trim_fans(np.array(a_pts), np.array(b_pts))
    a = smooth_open(a, 1.0)
    b = smooth_open(b, 1.0)
    widths = np.hypot(*(a - b).T)
    if float(np.median(widths)) < min_width:
        return None
    return a, b


def _trim_fans(a, b, ratio=0.3):
    """Drop end rungs where one rail stalls while the other keeps going (a fan of
    stitches converging on one point, e.g. a column ending on a slanted edge)."""
    def stalled(i, j):
        da = float(np.hypot(*(a[j] - a[i])))
        db = float(np.hypot(*(b[j] - b[i])))
        hi, lo = max(da, db), min(da, db)
        return hi > 0.15 and lo < ratio * hi
    lo, hi = 0, len(a) - 1
    while hi - lo > 3 and stalled(lo, lo + 1):
        lo += 1
    while hi - lo > 3 and stalled(hi - 1, hi):
        hi -= 1
    return a[lo:hi + 1], b[lo:hi + 1]


def offset_rails(coords, width: float, step_mm: float = 0.5):
    """Rails for a constant-width satin along an open path (vector input)."""
    c = resample(coords, min(step_mm, 0.25))
    c = resample(c, step_mm)
    if len(c) < 2:
        return None
    t = tangents(c)
    n = np.stack([-t[:, 1], t[:, 0]], axis=1)
    h = width / 2.0
    return c + n * h, c - n * h
