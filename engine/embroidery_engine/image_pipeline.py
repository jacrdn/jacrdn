"""digitize_image: palette PNG -> Design.

1. labels:   every opaque pixel -> its palette entry (entries with the same thread share
             a label); transparent pixels are "don't stitch".
2. resample: to a working grid of ~10 px/mm at the final size (smooth per-label
             interpolation, so upscaled clip art doesn't keep its pixel staircase).
3. faces:    the label map is split into uniform polygons (exact partition).
4. despeckle: faces smaller than min_area_mm2 merge into the neighbor they share the
             longest border with (a speck on the background is dropped; a pinhole in a
             colored area is filled).
5. smooth + simplify each area's outline.
6. place:    mirror / rotate / move to center_mm.
7. stitch types by width, angles, stacking order, color grouping, overlaps.
"""
from __future__ import annotations

import base64
import io

import numpy as np
import shapely
from PIL import Image
from shapely.strtree import STRtree

from .colors import hex_to_rgb
from .design import FILL, Design
from .errors import DigitizeError, EngineInputError
from .geometry import clean, place, polygons_of, smooth_polygon
from .presets import get_preset
from .raster import polygonize_labels
from .regions import objects_for_area, vary_fill_angles
from .sequencing import expand_under_later, order
from .threads import resolve

WORK_PX_PER_MM = 10.0
MAX_WORK_PX = 1400
MAX_AREAS = 250          # above this many separate areas, speck cleanup gets more aggressive
BG = -1
LINE_WIDTH_MM = 1.2      # despeckle: neighbors thinner than this on average are outlines (see _despeckle)


def decode_png(b64: str) -> np.ndarray:
    if not isinstance(b64, str) or not b64:
        raise EngineInputError("image_png_base64 is required")
    if b64.startswith("data:"):
        b64 = b64.split(",", 1)[-1]
    try:
        raw = base64.b64decode(b64, validate=False)
        img = Image.open(io.BytesIO(raw))
        img.load()
    except Exception as e:
        raise EngineInputError(f"could not read the image: {e}") from e
    if img.width * img.height > 4000 * 4000:
        raise EngineInputError("image is too large (max 16 megapixels)")
    return np.array(img.convert("RGBA"))


def _labels(rgba: np.ndarray, palette_rgb: np.ndarray, label_of_entry: list[int]) -> np.ndarray:
    h, w, _ = rgba.shape
    alpha = rgba[:, :, 3] >= 128
    packed = (rgba[:, :, 0].astype(np.int32) << 16) | (rgba[:, :, 1].astype(np.int32) << 8) | rgba[:, :, 2]
    uniq, inv = np.unique(packed[alpha], return_inverse=True)
    urgb = np.stack([(uniq >> 16) & 255, (uniq >> 8) & 255, uniq & 255], axis=1).astype(np.float64)
    # nearest palette entry (exact for a proper palette image; tolerant of stray anti-aliasing)
    d = ((urgb[:, None, :] - palette_rgb[None, :, :]) ** 2).sum(axis=2)
    entry = np.argmin(d, axis=1)
    lab_of_unique = np.asarray(label_of_entry)[entry]
    labels = np.full((h, w), BG, dtype=np.int32)
    labels[alpha] = lab_of_unique[inv]
    return labels


def _resample_labels(labels: np.ndarray, n_labels: int, W: int, H: int) -> np.ndarray:
    h, w = labels.shape
    if (w, h) == (W, H):
        return labels
    upscale = W >= w
    method = Image.BILINEAR if upscale else Image.BOX
    best = np.full((H, W), -np.inf, dtype=np.float32)
    out = np.full((H, W), BG, dtype=np.int32)
    for lab in [BG] + list(range(n_labels)):
        m = (labels == lab).astype(np.float32)
        if not m.any():
            continue
        r = np.asarray(Image.fromarray(m, mode="F").resize((W, H), method), dtype=np.float32)
        better = r > best
        best[better] = r[better]
        out[better] = lab
    return out


def _despeckle(faces, min_area_px: float, line_width_px: float = 0.0):
    """Merge faces below min_area into the neighbor sharing the longest border.

    Neighbors that are thin lines (mean width 2 x area / perimeter < line_width_px) are
    only used when nothing else touches the speck. Otherwise the small pocket inside a
    V-shaped fur spike merged into the outline (it shares two long sides with it), the
    spike became a solid wedge and the traced outline lost its point.

    Union-find over the original faces (no geometry is modified until the end), so
    thousands of specks cost one union per surviving area."""
    labels = [f[0] for f in faces]
    geoms = [f[1] for f in faces]
    n = len(faces)
    parent = list(range(n))
    area = [g.area for g in geoms]
    is_line = [line_width_px > 0 and 2 * g.area / max(g.length, 1e-9) < line_width_px and g.area >= min_area_px
               for g in geoms]
    removed_specks = 0

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    small = sorted((i for i in range(n) if area[i] < min_area_px), key=lambda i: area[i])
    if small:
        tree = STRtree(geoms)
    for i in small:
        if find(i) != i or area[i] >= min_area_px:
            continue
        g = geoms[i]
        gb = g.boundary
        shared = {}
        line_roots = set()
        for j in tree.query(g, predicate="touches"):
            j = int(j)
            if j == i:
                continue
            root = find(j)
            if root == i:
                continue
            length = gb.intersection(geoms[j].boundary).length
            if length > 0:
                shared[root] = shared.get(root, 0.0) + length
                if is_line[j] and labels[j] != labels[i]:
                    line_roots.add(root)
        if labels[i] != BG:
            removed_specks += 1
        if not shared:
            parent[i] = i
            labels[i] = BG  # isolated speck: drop it
            continue
        pool = {k: v for k, v in shared.items() if k not in line_roots} or shared
        best = max(pool, key=pool.get)
        parent[i] = best
        area[best] += area[i]
    members = {}
    for i in range(n):
        root = find(i)
        if labels[root] != BG:
            members.setdefault(root, []).append(geoms[i])
    out = {}
    for root, gs in members.items():
        out.setdefault(labels[root], []).append(gs[0] if len(gs) == 1 else shapely.union_all(gs))
    return out, removed_specks


def build_design(req: dict) -> Design:
    options = req.get("options") or {}
    preset = get_preset(options)
    design = Design([], preset)

    rgba = decode_png(req.get("image_png_base64"))
    h_px, w_px = rgba.shape[:2]
    palette = req.get("palette")
    if not isinstance(palette, list) or not palette:
        raise EngineInputError("palette must be a non-empty list of {hex, catalog}")
    entries = []
    for p in palette:
        if not isinstance(p, dict) or "hex" not in p:
            raise EngineInputError("each palette entry needs a hex color")
        entries.append((hex_to_rgb(p["hex"]), resolve(p.get("catalog"), p["hex"])))
    threads = []
    label_of_entry = []
    for _, t in entries:
        if t not in threads:
            threads.append(t)
        label_of_entry.append(threads.index(t))

    w_mm = req.get("width_mm")
    h_mm = req.get("height_mm")
    if w_mm is None and h_mm is None:
        raise EngineInputError("width_mm or height_mm is required")
    if w_mm is None:
        w_mm = float(h_mm) * w_px / h_px
    if h_mm is None:
        h_mm = float(w_mm) * h_px / w_px
    w_mm, h_mm = float(w_mm), float(h_mm)
    if not (1 <= w_mm <= 400 and 1 <= h_mm <= 400):
        raise EngineInputError("width_mm / height_mm out of range")
    center = req.get("center_mm") or [0, 0]
    rotation = float(req.get("rotation_deg") or 0)
    mirror = bool(req.get("mirror", False))
    min_area = float(options.get("min_area_mm2", 1.5))

    labels = _labels(rgba, np.array([e[0] for e in entries], dtype=np.float64), label_of_entry)
    if (labels != BG).sum() == 0:
        raise DigitizeError("the image has no opaque pixels to stitch")

    k = min(WORK_PX_PER_MM, MAX_WORK_PX / max(w_mm, h_mm))
    W, H = max(8, int(round(w_mm * k))), max(8, int(round(h_mm * k)))
    work = _resample_labels(labels, len(threads), W, H)
    sx, sy = w_mm / W, h_mm / H
    faces = polygonize_labels(work)
    eff_area = min_area
    for _ in range(5):
        groups, removed = _despeckle(faces, eff_area / (sx * sy), LINE_WIDTH_MM / sx)
        if sum(len(v) for v in groups.values()) <= MAX_AREAS:
            break
        eff_area *= 2
    if eff_area > min_area:
        design.warn("TOO_SMALL_DETAIL",
                    f"This image has a lot of tiny detail, so pieces smaller than {eff_area:g} mm\u00b2 were merged into "
                    f"their neighbors. Simplify the image or use fewer colors for a cleaner result.")
    design.info["removed_specks"] = removed
    if removed:
        design.info["removed_specks_note"] = f"{removed} specks smaller than {min_area:g} mm² were cleaned up"

    src_px_mm = max(w_mm / w_px, h_mm / h_px)
    sigma = max(0.12, 0.45 * src_px_mm)
    areas = []  # (thread, polygon in mm, placed)
    for lab, polys in groups.items():
        merged = shapely.union_all(polys)
        for p in polygons_of(merged):
            # px -> mm, centered on the image center
            pm = shapely.affinity.affine_transform(p, [sx, 0, 0, sy, -w_mm / 2, -h_mm / 2])
            pm = smooth_polygon(pm, sigma_mm=sigma, simplify_mm=0.04)
            for q in polygons_of(pm):
                if q.area < min_area * 0.5:
                    continue
                q = place(q, 1.0, 1.0, rotation, mirror, center)
                areas.append((threads[lab], clean(q)))
    if not areas:
        raise DigitizeError("everything in the image is smaller than the minimum stitchable size")

    _stack_and_build(design, areas)
    return design


def _stack_and_build(design: Design, areas):
    """Depth by containment, stitch objects per area, sewing order, overlaps."""
    n = len(areas)
    shells = [shapely.Polygon(p.exterior) if p.geom_type == "Polygon" else p for _, p in areas]
    for s in shells:
        shapely.prepare(s)
    depth = [0] * n
    tree = STRtree([p for _, p in areas])
    for i in range(n):
        for j in tree.query(areas[i][1]):
            j = int(j)
            if j != i and shells[j].area > areas[i][1].area and shells[j].contains(areas[i][1].representative_point()):
                depth[i] += 1

    objects, footprints, owner = [], [], []
    for i, (thread, poly) in enumerate(areas):
        objs, foot = objects_for_area(poly, thread, design, label=f"{thread.name} {i}", depth=depth[i])
        for o in objs:
            objects.append(o)
            footprints.append(poly)
            owner.append(i)
    if not objects:
        raise DigitizeError("no stitchable areas were found")

    # constraints: an area sewn on top of (inside) a touching area comes after it;
    # within one area, its fill comes before its satin limbs.
    before = set()
    touch = {}
    for i in range(n):
        for j in tree.query(areas[i][1].buffer(0.3)):
            j = int(j)
            if j != i:
                touch.setdefault(i, set()).add(j)
    # Fills form an exact partition (no stacking), so their order is free: whichever is
    # sewn first extends under the other. Containment depth is only a preference
    # (background first, see sequencing.order). Hard rules: an area's fill comes before
    # its own satin limbs, and satin/line details sitting inside a filled area (mouth,
    # stripes) come after that area's fill.
    by_owner = {}
    for k, i in enumerate(owner):
        by_owner.setdefault(i, []).append(k)
    for a, oa in enumerate(objects):
        if oa.kind != FILL:
            continue
        ia = owner[a]
        for ib in [ia] + sorted(touch.get(ia, ())):
            if ib != ia and depth[ib] <= depth[ia]:
                continue
            for b in by_owner.get(ib, ()):
                if objects[b].kind != FILL:
                    before.add((a, b))
    seq = order(objects, before)
    objects = [objects[k] for k in seq]
    footprints = [footprints[k] for k in seq]
    vary_fill_angles(objects)
    expand_under_later(objects, footprints, design.preset.overlap_mm)
    design.objects = objects
    design.info["_regions"] = [(thread.hex, poly) for thread, poly in areas]  # for travel.py

