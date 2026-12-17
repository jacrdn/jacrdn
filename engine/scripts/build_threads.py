"""Regenerate the Brother thread palette JSON from Ink/Stitch's GIMP palette.

Writes the same file to:
  engine/embroidery_engine/data/brother-threads.json   (read by the engine at runtime)
  public/embroidery/brother-threads.json               (served to the UI)

Each thread gets the nearest Brother PEC palette index (CIEDE2000), which is what the
PEC block of a PES file stores and what older machines display.

Run from the repo root:  python engine/scripts/build_threads.py
"""
from __future__ import annotations

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.dirname(HERE)
REPO = os.path.dirname(ENGINE)
sys.path.insert(0, ENGINE)

from embroidery_engine.colors import nearest_index, rgb_to_hex  # noqa: E402

GPL = os.path.join(ENGINE, "vendor", "inkstitch", "palettes", "InkStitch Brother Embroidery.gpl")
OUTPUTS = [
    os.path.join(ENGINE, "embroidery_engine", "data", "brother-threads.json"),
    os.path.join(REPO, "public", "embroidery", "brother-threads.json"),
]


def read_gpl(path):
    threads = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n")
            if not line.strip() or line.startswith(("GIMP", "Name:", "Columns:", "#")):
                continue
            parts = line.split()
            r, g, b = (int(v) for v in parts[:3])
            catalog = parts[-1]
            name = " ".join(parts[3:-1])
            threads.append({"catalog": catalog, "name": name, "rgb": (r, g, b)})
    return threads


def pec_palette():
    from pystitch.EmbThreadPec import get_thread_set
    out = []
    for i, t in enumerate(get_thread_set()):
        # skip index 0 (unused) and 64 ("Applique", a placement marker, not a thread)
        if t is None or i == 64:
            continue
        out.append((i, t.description, (t.get_red(), t.get_green(), t.get_blue())))
    return out


def main():
    threads = read_gpl(GPL)
    pec = pec_palette()
    pec_rgb = [p[2] for p in pec]
    seen = set()
    result = []
    for t in threads:
        if t["catalog"] in seen:
            continue
        seen.add(t["catalog"])
        idx = pec[nearest_index(t["rgb"], pec_rgb)]
        result.append({
            "catalog": t["catalog"],
            "name": t["name"],
            "hex": rgb_to_hex(t["rgb"]),
            "brand": "Brother",
            "pec_index": idx[0],
            "pec_name": idx[1],
        })
    doc = {
        "source": "Ink/Stitch palette 'InkStitch Brother Embroidery.gpl' (Brother Embroidery thread, "
                  "real catalog numbers); pec_index = nearest Brother PEC palette color by CIEDE2000",
        "threads": result,
    }
    for path in OUTPUTS:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(doc, f, indent=1)
            f.write("\n")
        print(f"wrote {len(result)} threads -> {path}")


if __name__ == "__main__":
    main()
