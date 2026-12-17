"""Geometry helpers. All coordinates are millimeters, origin at the hoop center,
+x right, +y down (same as SVG and the CONTRACT)."""
from __future__ import annotations

import math

import numpy as np
import shapely
from shapely import affinity
from shapely.geometry import LineString, MultiPolygon, Polygon
from shapely.geometry.base import BaseGeometry

HOOP_MM = 100.0
HOOP_HALF = HOOP_MM / 2


# --------------------------------------------------------------------------- polygons
def polygons_of(geom) -> list[Polygon]:
    if geom is None or geom.is_empty:
        return []
    if geom.geom_type == "Polygon":
        return [geom]
    if geom.geom_type in ("MultiPolygon", "GeometryCollection"):
        out = []
        for g in geom.geoms:
            out.extend(polygons_of(g))
        return out
    return []


def clean(geom, min_area: float = 0.0):
    """Make valid, keep polygonal parts with area >= min_area, as Polygon/MultiPolygon."""
    if geom is None or geom.is_empty:
        return Polygon()
    if not geom.is_valid:
        geom = shapely.make_valid(geom)
    parts = [p for p in polygons_of(geom) if p.area >= max(min_area, 1e-9)]
    if not parts:
        return Polygon()
    return parts[0] if len(parts) == 1 else MultiPolygon(parts)


def _smooth_closed(coords: np.ndarray, sigma: float) -> np.ndarray:
    n = len(coords)
    if n < 5 or sigma <= 0:
        return coords
    radius = int(min(max(1, round(3 * sigma)), (n - 1) // 2))
    k = np.exp(-0.5 * (np.arange(-radius, radius + 1) / sigma) ** 2)
    k /= k.sum()
    ext = np.concatenate([coords[-radius:], coords, coords[:radius]])
    x = np.convolve(ext[:, 0], k, mode="valid")
    y = np.convolve(ext[:, 1], k, mode="valid")
    return np.stack([x, y], axis=1)


def _densify_ring(coords: np.ndarray, step: float) -> np.ndarray:
    """Insert points so consecutive points are at most `step` apart (ring is closed)."""
    out = []
    pts = np.vstack([coords, coords[:1]])
    for a, b in zip(pts[:-1], pts[1:]):
        d = float(np.hypot(*(b - a)))
        n = max(1, int(math.ceil(d / step)))
        for i in range(n):
            out.append(a + (b - a) * (i / n))
    return np.array(out)


def smooth_polygon(poly: Polygon, sigma_mm: float, simplify_mm: float, step_mm: float | None = None) -> Polygon:
    """Gaussian-smooth each ring (removes pixel staircase), then simplify."""
    step = step_mm or max(sigma_mm / 2, 0.05)

    def ring(coords):
        c = np.asarray(coords)[:-1]
        if len(c) < 3:
            return None
        c = _densify_ring(c, step)
        c = _smooth_closed(c, sigma_mm / step)
        return c

    ext = ring(poly.exterior.coords)
    if ext is None:
        return Polygon()
    holes = [h for h in (ring(i.coords) for i in poly.interiors) if h is not None and len(h) >= 3]
    p = Polygon(ext, holes)
    if not p.is_valid:
        p = shapely.make_valid(p)
        parts = polygons_of(p)
        if not parts:
            return Polygon()
        p = max(parts, key=lambda q: q.area)
    return p.simplify(simplify_mm, preserve_topology=True)


def principal_angle(geom: BaseGeometry) -> float:
    """Direction (degrees, 0..180, y-down) of the long axis of the minimum rotated rectangle."""
    rect = geom.minimum_rotated_rectangle
    if rect.geom_type != "Polygon":
        return 0.0
    c = np.asarray(rect.exterior.coords)
    e1 = c[1] - c[0]
    e2 = c[2] - c[1]
    e = e1 if np.hypot(*e1) >= np.hypot(*e2) else e2
    return math.degrees(math.atan2(e[1], e[0])) % 180.0


def angle_diff(a: float, b: float) -> float:
    """Smallest difference between two undirected angles (degrees)."""
    d = abs(a - b) % 180.0
    return min(d, 180.0 - d)


def max_inscribed_radius(poly) -> float:
    if poly.is_empty:
        return 0.0
    best = 0.0
    for p in polygons_of(poly):
        try:
            line = shapely.maximum_inscribed_circle(p, tolerance=0.02)
            best = max(best, float(line.length))
        except Exception:  # pragma: no cover - very degenerate input
            best = max(best, 2 * p.area / max(p.length, 1e-9))
    return best


# --------------------------------------------------------------------------- polylines
def resample(coords, step: float) -> np.ndarray:
    """Evenly resample a polyline at ~step spacing (keeps both ends)."""
    c = np.asarray(coords, dtype=np.float64)
    if len(c) < 2:
        return c
    seg = np.hypot(*np.diff(c, axis=0).T)
    s = np.concatenate([[0], np.cumsum(seg)])
    total = s[-1]
    if total <= 1e-9:
        return c[:1]
    n = max(2, int(round(total / step)) + 1)
    t = np.linspace(0, total, n)
    return np.stack([np.interp(t, s, c[:, 0]), np.interp(t, s, c[:, 1])], axis=1)


def smooth_open(c: np.ndarray, sigma_pts: float) -> np.ndarray:
    """Gaussian smoothing of an open polyline; endpoints stay fixed."""
    n = len(c)
    if n < 5 or sigma_pts <= 0:
        return c
    radius = int(min(max(1, round(3 * sigma_pts)), n // 2))
    k = np.exp(-0.5 * (np.arange(-radius, radius + 1) / sigma_pts) ** 2)
    k /= k.sum()
    pad_start = 2 * c[0] - c[radius:0:-1]
    pad_end = 2 * c[-1] - c[-2:-radius - 2:-1]
    ext = np.concatenate([pad_start, c, pad_end])
    x = np.convolve(ext[:, 0], k, mode="valid")
    y = np.convolve(ext[:, 1], k, mode="valid")
    out = np.stack([x, y], axis=1)
    out[0], out[-1] = c[0], c[-1]
    return out


def tangents(c: np.ndarray) -> np.ndarray:
    d = np.gradient(c, axis=0)
    n = np.hypot(d[:, 0], d[:, 1])
    n[n == 0] = 1
    return d / n[:, None]


def polyline_length(coords) -> float:
    c = np.asarray(coords)
    if len(c) < 2:
        return 0.0
    return float(np.hypot(*np.diff(c, axis=0).T).sum())


# --------------------------------------------------------------------------- transforms
def place(geom, scale_x: float, scale_y: float, rotation_deg: float, mirror: bool, center) -> BaseGeometry:
    """Scale about the origin, mirror (horizontal flip), rotate (clockwise on screen for
    positive degrees, since +y is down), then translate to `center`."""
    g = affinity.scale(geom, xfact=scale_x * (-1 if mirror else 1), yfact=scale_y, origin=(0, 0))
    if rotation_deg:
        g = affinity.rotate(g, rotation_deg, origin=(0, 0))
    return affinity.translate(g, center[0], center[1])


def line(coords) -> LineString:
    return LineString(coords)
