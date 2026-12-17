"""Synthetic reference images (palette PNGs, like the UI sends) for regression tests.

Each function returns (request_dict, description). Images are generated, not stored,
so the test set is reproducible and license-clean.
"""
from __future__ import annotations

import base64
import io
import math

import numpy as np
from PIL import Image, ImageDraw, ImageFont

ORANGE = "#feba35"   # 208 Orange
BROWN = "#2a1301"    # 058 Dark Brown
PINK = "#f993bc"     # 085 Pink
GREEN = "#00673e"    # 507 Emerald Green
BLACK = "#000000"    # 900 Black
RED = "#ed171f"      # 800 Red
BLUE = "#0a55a3"     # 405 Blue
YELLOW = "#ffd911"   # 206 Harvest Gold


def _rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def _b64(img: Image.Image) -> str:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode()


def _req(img, palette, width_mm, **kw):
    r = {"image_png_base64": _b64(img), "palette": [{"hex": h, "catalog": c} for h, c in palette],
         "width_mm": width_mm, "height_mm": width_mm * img.height / img.width, "center_mm": [0, 0],
         "rotation_deg": 0, "mirror": False, "options": {"preset": "standard", "min_area_mm2": 1.5}}
    r.update(kw)
    return r


def cat_image(px=640):
    """Clip-art cat: 4 flat colors, transparent background (~80 x 80 mm)."""
    img = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    s = px / 640
    o, b, p, g = (_rgb(c) + (255,) for c in (ORANGE, BROWN, PINK, GREEN))
    # tail: thick curve (satin territory, ~5 mm wide at 80 mm)
    pts = [(470 + 120 * math.sin(t / 10), 560 - t * 9) for t in range(0, 36)]
    d.line([(x * s, y * s) for x, y in pts], fill=o, width=int(40 * s), joint="curve")
    d.ellipse([150 * s, 300 * s, 500 * s, 600 * s], fill=o)                    # body
    d.ellipse([170 * s, 90 * s, 430 * s, 330 * s], fill=o)                     # head
    d.polygon([(180 * s, 170 * s), (200 * s, 40 * s), (280 * s, 110 * s)], fill=o)   # ears
    d.polygon([(420 * s, 170 * s), (400 * s, 40 * s), (320 * s, 110 * s)], fill=o)
    d.polygon([(205 * s, 140 * s), (212 * s, 75 * s), (255 * s, 115 * s)], fill=p)   # inner ears
    d.polygon([(395 * s, 140 * s), (388 * s, 75 * s), (345 * s, 115 * s)], fill=p)
    d.ellipse([235 * s, 175 * s, 275 * s, 225 * s], fill=g)                    # eyes
    d.ellipse([325 * s, 175 * s, 365 * s, 225 * s], fill=g)
    d.polygon([(285 * s, 245 * s), (315 * s, 245 * s), (300 * s, 265 * s)], fill=p)  # nose
    # brown stripes on the body + legs outline
    for x in (230, 300, 370):
        d.line([(x * s, 330 * s), ((x + 20) * s, 420 * s)], fill=b, width=int(22 * s))
    d.line([(300 * s, 265 * s), (300 * s, 290 * s)], fill=b, width=max(1, int(6 * s)))  # thin mouth
    return _req(img, [(ORANGE, "208"), (BROWN, "058"), (PINK, "085"), (GREEN, "507")], 80), "cat clip art, 4 colors"


def name_image(text="Anna", px=900):
    """A name rendered as an image (black, ~80 mm wide)."""
    font = ImageFont.load_default(size=int(px * 0.32))
    tmp = Image.new("L", (10, 10))
    bbox = ImageDraw.Draw(tmp).textbbox((0, 0), text, font=font)
    w, h = bbox[2] - bbox[0] + 20, bbox[3] - bbox[1] + 20
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.text((10 - bbox[0], 10 - bbox[1]), text, font=font, fill=_rgb(BLACK) + (255,), stroke_width=int(px * 0.008),
           stroke_fill=_rgb(BLACK) + (255,))
    # binarize anti-aliasing, like the UI's palette reduction does
    a = np.array(img)
    a[:, :, 3] = np.where(a[:, :, 3] >= 128, 255, 0)
    a[:, :, :3] = _rgb(BLACK)
    img = Image.fromarray(a, "RGBA")
    return _req(img, [(BLACK, "900")], 80), f"name '{text}' as an image, 1 color"


def logo_image(px=700):
    """Logo with thin outlines: ring outline, thin rules, star fill, framed square."""
    img = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    s = px / 700
    r, bl, y = (_rgb(c) + (255,) for c in (RED, BLUE, YELLOW))
    d.ellipse([40 * s, 40 * s, 660 * s, 660 * s], outline=bl, width=int(14 * s))      # ~1.4 mm ring at 70 mm
    cx, cy = 350 * s, 330 * s
    star = []
    for i in range(10):
        rr = (200 if i % 2 == 0 else 85) * s
        a = -math.pi / 2 + i * math.pi / 5
        star.append((cx + rr * math.cos(a), cy + rr * math.sin(a)))
    d.polygon(star, fill=y)
    d.rectangle([250 * s, 470 * s, 450 * s, 590 * s], outline=r, width=int(35 * s))   # ~3.5 mm satin frame
    d.line([(120 * s, 610 * s), (580 * s, 610 * s)], fill=bl, width=max(1, int(7 * s)))   # ~0.7 mm rule
    d.line([(120 * s, 90 * s), (580 * s, 90 * s)], fill=bl, width=max(1, int(7 * s)))
    return _req(img, [(BLUE, "405"), (YELLOW, "206"), (RED, "800")], 70), "logo with thin outlines, 3 colors"


def noisy_image(px=640, seed=7):
    """The cat after a lossy (JPEG-like) photo + palette reduction: speckles and ragged edges."""
    req, _ = cat_image(px)
    raw = base64.b64decode(req["image_png_base64"])
    a = np.array(Image.open(io.BytesIO(raw)).convert("RGBA"))
    rng = np.random.default_rng(seed)
    cols = [_rgb(c) for c in (ORANGE, BROWN, PINK, GREEN)]
    h, w = a.shape[:2]
    # 1) isolated specks of random palette colors (1-3 px), also on the background
    for _ in range(1500):
        y, x = rng.integers(0, h), rng.integers(0, w)
        k = rng.integers(1, 4)
        a[y:y + k, x:x + k, :3] = cols[rng.integers(0, 4)]
        a[y:y + k, x:x + k, 3] = 255
    # 2) ragged edges: flip ~20% of the pixels on color borders to a neighbor's color
    lab = (a[:, :, 0].astype(int) << 16) | (a[:, :, 1].astype(int) << 8) | a[:, :, 2]
    lab = np.where(a[:, :, 3] > 0, lab, -1)
    edge = np.zeros_like(lab, dtype=bool)
    edge[1:, :] |= lab[1:, :] != lab[:-1, :]
    edge[:, 1:] |= lab[:, 1:] != lab[:, :-1]
    ys, xs = np.nonzero(edge & (rng.random(lab.shape) < 0.2))
    a[ys, xs] = a[np.clip(ys - 1, 0, h - 1), np.clip(xs - 1, 0, w - 1)]
    # 3) small transparent pinholes inside the body
    for _ in range(80):
        y, x = rng.integers(320, 580), rng.integers(170, 480)
        a[y:y + 2, x:x + 2, 3] = 0
    img = Image.fromarray(a, "RGBA")
    req["image_png_base64"] = _b64(img)
    return req, "noisy cat (speckles, ragged edges, pinholes)"


ALL = {"cat": cat_image, "name": name_image, "logo": logo_image, "noisy": noisy_image}
