"""Raster helpers built on numpy + shapely only (no OpenCV / scipy, to keep the
deployment small): label-map polygonization, polygon rasterization, thinning, and
skeleton-graph extraction."""
from __future__ import annotations

from collections import defaultdict

import numpy as np
import shapely
from PIL import Image, ImageDraw
from shapely.geometry import MultiLineString, Polygon


# --------------------------------------------------------------------------- polygonize
def polygonize_labels(labels: np.ndarray) -> list[tuple[int, Polygon]]:
    """Split an integer label map into 4-connected uniform faces.

    Returns [(label, polygon)] in pixel coordinates (x right, y down, pixel (c, r)
    covers [c, c+1] x [r, r+1]). Every pixel belongs to exactly one face, so the faces
    form an exact partition (including the background label, if any).
    """
    h, w = labels.shape
    pad = np.pad(labels, 1, mode="constant", constant_values=np.iinfo(np.int32).min)
    segs = []
    # vertical edges: between column c-1 and c, for rows r
    dv = pad[1:-1, :-1] != pad[1:-1, 1:]          # shape (h, w+1)
    r, c = np.nonzero(dv)
    if len(r):
        segs.append(np.stack([c, r, c, r + 1], axis=1))
    dh = pad[:-1, 1:-1] != pad[1:, 1:-1]          # shape (h+1, w)
    r, c = np.nonzero(dh)
    if len(r):
        segs.append(np.stack([c, r, c + 1, r], axis=1))
    if not segs:
        return []
    segs = np.concatenate(segs).astype(np.float64)
    lines = shapely.linestrings(segs.reshape(-1, 2, 2))
    merged = shapely.line_merge(shapely.union_all(lines))
    faces = shapely.get_parts(shapely.polygonize(shapely.get_parts(merged)))
    out = []
    for face in faces:
        if face.is_empty or face.area < 0.5:
            continue
        p = face.representative_point()
        col = min(max(int(np.floor(p.x)), 0), w - 1)
        row = min(max(int(np.floor(p.y)), 0), h - 1)
        out.append((int(labels[row, col]), face))
    return out


# --------------------------------------------------------------------------- rasterize
def rasterize(geom, scale: float, origin=(0.0, 0.0), pad: int = 2):
    """Rasterize a (Multi)Polygon given in mm at `scale` px/mm.

    Returns (mask uint8 array, (x0, y0) mm coordinates of pixel (0,0)'s corner).
    """
    minx, miny, maxx, maxy = geom.bounds
    x0 = minx - pad / scale
    y0 = miny - pad / scale
    w = int(np.ceil((maxx - x0) * scale)) + pad + 1
    h = int(np.ceil((maxy - y0) * scale)) + pad + 1
    img = Image.new("L", (w, h), 0)
    draw = ImageDraw.Draw(img)

    def tr(coords):
        return [((x - x0) * scale - 0.5, (y - y0) * scale - 0.5) for x, y in coords]

    for poly in getattr(geom, "geoms", [geom]):
        if poly.is_empty or poly.geom_type != "Polygon":
            continue
        draw.polygon(tr(poly.exterior.coords), fill=1)
        for hole in poly.interiors:
            draw.polygon(tr(hole.coords), fill=0)
    return np.array(img, dtype=np.uint8), (x0, y0)


# --------------------------------------------------------------------------- thinning
def thin(mask: np.ndarray) -> np.ndarray:
    """Zhang-Suen thinning (vectorized). mask: 0/1 array. Returns a 1-px skeleton."""
    img = np.pad((mask > 0).astype(np.uint8), 1)
    while True:
        changed = False
        for step in (0, 1):
            p2 = img[:-2, 1:-1]
            p3 = img[:-2, 2:]
            p4 = img[1:-1, 2:]
            p5 = img[2:, 2:]
            p6 = img[2:, 1:-1]
            p7 = img[2:, :-2]
            p8 = img[1:-1, :-2]
            p9 = img[:-2, :-2]
            c = img[1:-1, 1:-1]
            nb = [p2, p3, p4, p5, p6, p7, p8, p9]
            B = sum(n.astype(np.int16) for n in nb)
            seq = nb + [p2]
            A = sum(((seq[i] == 0) & (seq[i + 1] == 1)).astype(np.int16) for i in range(8))
            if step == 0:
                m = (p2 * p4 * p6 == 0) & (p4 * p6 * p8 == 0)
            else:
                m = (p2 * p4 * p8 == 0) & (p2 * p6 * p8 == 0)
            rm = (c == 1) & (B >= 2) & (B <= 6) & (A == 1) & m
            if rm.any():
                img[1:-1, 1:-1][rm] = 0
                changed = True
        if not changed:
            break
    return img[1:-1, 1:-1]


_NB8 = [(-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)]


def _adjacency(pts: set) -> dict:
    """8-adjacency, minus diagonal links that are bridged by a shared 4-neighbour
    (removes the little triangles in staircase skeletons that look like junctions)."""
    adj = {}
    for p in pts:
        r, c = p
        out = []
        for dr, dc in _NB8:
            q = (r + dr, c + dc)
            if q not in pts:
                continue
            if dr != 0 and dc != 0 and ((r + dr, c) in pts or (r, c + dc) in pts):
                continue
            out.append(q)
        adj[p] = out
    return adj


def skeleton_graph(skel: np.ndarray):
    """Trace a 1-px skeleton into branches.

    Returns (nodes, branches): nodes is {node_id: (row, col)} for endpoints and
    junctions; branches is a list of (node_a, node_b, [(row, col), ...]) running from
    node_a to node_b. A closed loop with no junction is returned as one branch whose
    two ends are the same synthetic node.
    """
    pts = set(
        (int(r), int(c)) for r, c in zip(*np.nonzero(skel)))
    if not pts:
        return {}, []
    adj = _adjacency(pts)
    is_node = {p for p, n in adj.items() if len(n) != 2}
    node_of = {}
    nodes = {}
    nid = 0
    for p in is_node:
        if p in node_of:
            continue
        stack = [p]
        cluster = []
        node_of[p] = nid
        while stack:
            q = stack.pop()
            cluster.append(q)
            for n in adj[q]:
                if n in is_node and n not in node_of and len(adj[n]) > 2 and len(adj[q]) > 2:
                    node_of[n] = nid
                    stack.append(n)
        nodes[nid] = (sum(q[0] for q in cluster) / len(cluster), sum(q[1] for q in cluster) / len(cluster))
        nid += 1

    used = set()
    branches = []
    for p in is_node:
        for n in adj[p]:
            if (p, n) in used:
                continue
            if n in is_node and node_of[n] == node_of[p]:
                continue
            path = [p, n]
            used.add((p, n))
            used.add((n, p))
            prev, cur = p, n
            while cur not in is_node:
                nxt = [q for q in adj[cur] if q != prev]
                if not nxt:
                    break
                q = nxt[0]
                used.add((cur, q))
                used.add((q, cur))
                prev, cur = cur, q
                path.append(cur)
            if cur in node_of:
                branches.append((node_of[p], node_of[cur], path))

    seen = set()
    for b in branches:
        seen.update(b[2])
    remaining = pts - seen - is_node
    while remaining:
        start = remaining.pop()
        path = [start]
        prev, cur = None, start
        while True:
            nxt = [q for q in adj[cur] if q != prev and q in remaining]
            if not nxt:
                break
            prev, cur = cur, nxt[0]
            remaining.discard(cur)
            path.append(cur)
        if len(path) >= 4:
            nodes[nid] = (float(start[0]), float(start[1]))
            path.append(start)
            branches.append((nid, nid, path))
            nid += 1
    return nodes, branches


def segments_to_lines(segs):
    return MultiLineString([list(s) for s in segs])


def degree_counts(branches):
    d = defaultdict(int)
    for a, b, _ in branches:
        d[a] += 1
        d[b] += 1
    return d
