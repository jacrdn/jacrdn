"""Thin outlines as one continuous running / bean line per connected network.

Commercial designs sew thin outlines (fur edges, clip-art outlines) as a single running
stitch or a bean (triple) stitch, routed so the whole outline sews without jumps:
where the line branches (a fur jag, a T junction) the needle runs out along the branch
and retraces back. Benchmark (ALGORITHM.md): we used to turn these into ~1-1.5 mm satin
borders, cut into separate pieces at every junction.

Pipeline for one thin polygon (mm):
  rasterize -> thinning -> skeleton graph (raster.py) -> prune thinning spurs ->
  route: pair the odd-degree nodes by shortest retrace (min-weight matching), leaving two
  ends open, then walk an Euler path -> one polyline per connected network.
Bean stitch is built here, not by Ink/Stitch's bean_stitch_repeats: new segments go
forward-back-forward, retraced segments are sewn once, so a retraced fur jag gets
2 passes instead of 6.
"""
from __future__ import annotations

import math

import numpy as np

from .centerline import (_clean_polyline, _degrees, _edge_len, _exit_distance, _local_radius,
                         _merge_degree_two, _px_to_mm)
from .geometry import polygons_of
from .raster import rasterize, skeleton_graph, thin

BEAN_STEP_MM = 2.0     # stitch length of the bean passes
SPUR_K, SPUR_C = 1.0, 0.25  # keep side branches longer than k * local radius + c (fur jags);
                            # thinning artifacts are about one radius long. Satins use 1.6 r + 0.3.
MATCH_EXACT_MAX = 80   # odd nodes; above this, greedy pairing


def _graph_for_polygon(poly):
    """Skeleton edges [(a, b, coords)] with coords snapped to node centers."""
    from .geometry import max_inscribed_radius
    r_max = max_inscribed_radius(poly)
    # finer than for satins: fur jags taper to a point and vanish at 8 px/mm
    scale = float(np.clip(6.0 / max(r_max, 0.05), 12.0, 25.0))
    mask, origin = rasterize(poly, scale)
    skel = thin(mask)
    nodes, branches = skeleton_graph(skel)
    if not branches:
        return [], {}
    node_mm = {k: np.array([origin[0] + (v[1] + 0.5) / scale, origin[1] + (v[0] + 0.5) / scale])
               for k, v in nodes.items()}
    boundary = poly.boundary
    node_r = {k: float(_local_radius(boundary, v[None, :])[0]) for k, v in node_mm.items()}
    edges = []
    for a, b, path in branches:
        c = _px_to_mm(path, origin, scale)
        if len(c) >= 2:
            edges.append([a, b, c])
    edges = _prune_spurs(edges, node_r)
    deg = _degrees(edges)
    out = []
    for a, b, c in edges:
        c = _clean_polyline(c)
        if len(c) < 2:
            continue
        c = c.copy()
        if a != b:
            c[0], c[-1] = node_mm[a], node_mm[b]
            # free ends: run on to the tip (jags taper below one pixel)
            if deg.get(a, 0) == 1:
                c = np.vstack([_tip(c[::-1], poly)[::-1]])
            if deg.get(b, 0) == 1:
                c = _tip(c, poly)
        out.append((a, b, c))
    return out, node_mm


def _tip(c, poly, look=0.6, limit=3.0):
    """Extend the end of polyline c along its end direction to the edge of poly."""
    end = c[-1]
    acc, j = 0.0, len(c) - 1
    while j > 0 and acc < look:
        acc += float(np.hypot(*(c[j] - c[j - 1])))
        j -= 1
    v = end - c[j]
    n = float(np.hypot(*v))
    if n < 1e-6:
        return c
    v = v / n
    d = _exit_distance(end, v, poly, limit)
    if d <= 0.05:
        return c
    return np.vstack([c, (end + v * max(d - 0.1, 0.0))[None, :]])


def _prune_spurs(edges, node_r):
    """Like centerline._prune, but gentler: an outline's short side branches are often
    real (fur jags), not thinning artifacts."""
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
            if _edge_len(c) < SPUR_K * node_r.get(junction, 0) + SPUR_C:
                edges.remove(e)
                changed = True
                break
        if not changed:
            changed = _merge_degree_two(edges)
    return edges


def _route(edges, node_mm, start_near=None):
    """Cover every edge, retracing as little as possible. Returns a list of walks; each
    walk is a list of (coords, is_new)."""
    import networkx as nx

    G = nx.MultiGraph()
    for i, (a, b, c) in enumerate(edges):
        G.add_edge(a, b, key=i, eid=i, w=_edge_len(c))
    walks = []
    for comp in nx.connected_components(G):
        H = G.subgraph(comp).copy()
        odd = [n for n in H.nodes if H.degree(n) % 2]
        if len(odd) > 2:
            # shortest retrace distances between odd nodes
            simple = nx.Graph()
            for u, v, d in H.edges(data=True):
                if not simple.has_edge(u, v) or simple[u][v]["w"] > d["w"]:
                    simple.add_edge(u, v, w=d["w"], eid=d["eid"])
            dist, paths = {}, {}
            for u in odd:
                dd, pp = nx.single_source_dijkstra(simple, u, weight="w")
                dist[u], paths[u] = dd, pp
            # leave open the two odd nodes farthest apart (the walk starts and ends there)
            s, t = max(((u, v) for i, u in enumerate(odd) for v in odd[i + 1:]),
                       key=lambda p: dist[p[0]].get(p[1], 0.0))
            if start_near is not None and _d(node_mm[t], start_near) < _d(node_mm[s], start_near):
                s, t = t, s
            rest = [n for n in odd if n not in (s, t)]
            pairs = _match(rest, dist)
            for u, v in pairs:
                p = paths[u][v]
                for x, y in zip(p, p[1:]):
                    eid = simple[x][y]["eid"]
                    H.add_edge(x, y, eid=eid, w=simple[x][y]["w"], dup=True)
            start = s
        else:
            cands = odd if odd else list(H.nodes)
            start = cands[0] if start_near is None else min(cands, key=lambda n: _d(node_mm[n], start_near))
        seen = set()
        walk = []
        for u, v, k in nx.eulerian_path(H, source=start, keys=True):
            eid = H[u][v][k]["eid"]
            a, b, c = edges[eid]
            coords = c if (a == u and b == v) or a == b else c[::-1]
            walk.append((coords, eid not in seen))
            seen.add(eid)
        if walk:
            walks.append(walk)
    return walks


def _d(p, q):
    return float(np.hypot(p[0] - q[0], p[1] - q[1]))


def _match(nodes, dist):
    """Pair nodes minimizing total retrace distance."""
    import networkx as nx
    if not nodes:
        return []
    if len(nodes) <= MATCH_EXACT_MAX:
        K = nx.Graph()
        for i, u in enumerate(nodes):
            for v in nodes[i + 1:]:
                d = dist[u].get(v)
                if d is not None:
                    K.add_edge(u, v, weight=d)
        return list(nx.min_weight_matching(K, weight="weight"))
    left = set(nodes)
    pairs = []
    while len(left) > 1:
        u = left.pop()
        v = min(left, key=lambda x: dist[u].get(x, math.inf))
        left.discard(v)
        pairs.append((u, v))
    return pairs


def _stitch_points(coords, step=BEAN_STEP_MM, tol=0.15):
    """Needle points along a polyline: keep its corners (fur jags), split straight runs
    into equal stitches of at most `step`. Includes the first point."""
    from shapely.geometry import LineString
    c = np.asarray(coords, float)
    if len(c) > 2:
        s = np.asarray(LineString(c).simplify(tol, preserve_topology=False).coords)
        if len(s) >= 2:
            s[0], s[-1] = c[0], c[-1]
            c = s
    out = [c[0]]
    for p, q in zip(c[:-1], c[1:]):
        n = max(1, math.ceil(float(np.hypot(*(q - p))) / step))
        for k in range(1, n + 1):
            out.append(p + (q - p) * k / n)
    return np.asarray(out)


def _bean(coords, step=BEAN_STEP_MM):
    """Forward-back-forward over each stitch of a polyline (first point not included)."""
    c = _stitch_points(coords, step)
    out = []
    for p, q in zip(c[:-1], c[1:]):
        out.extend([q, p, q])
    return out


def network_paths(poly, bean: bool, start_near=None) -> list[np.ndarray]:
    """One continuous polyline per connected line network of `poly`. `start_near`: begin
    the walk at the open end nearest this point (e.g. where the previous object ends)."""
    paths = []
    for part in polygons_of(poly):
        edges, node_mm = _graph_for_polygon(part)
        if not edges:
            continue
        for walk in _route(edges, node_mm, start_near):
            pts = [walk[0][0][0]]
            for coords, is_new in walk:
                if bean and is_new:
                    pts.extend(_bean(coords))
                else:
                    pts.extend(_stitch_points(coords)[1:])
            arr = np.asarray(pts, float)
            if len(arr) >= 2 and _edge_len(arr) > 0.3:
                paths.append(arr)
    return paths
