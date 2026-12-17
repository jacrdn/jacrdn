"""Brother thread palette (data/brother-threads.json) and thread matching."""
from __future__ import annotations

import copy
import json
import os
from dataclasses import dataclass
from functools import lru_cache

import numpy as np

from .colors import ciede2000, hex_to_rgb, rgb_to_lab
from .errors import EngineInputError

DATA_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "brother-threads.json")


@dataclass(frozen=True)
class Thread:
    catalog: str
    name: str
    hex: str
    pec_index: int
    brand: str = "Brother"

    @property
    def rgb(self) -> tuple[int, int, int]:
        return hex_to_rgb(self.hex)

    def to_json(self) -> dict:
        return {"catalog": self.catalog, "name": self.name, "hex": self.hex, "brand": self.brand,
                "pec_index": self.pec_index}


@lru_cache(maxsize=1)
def _palette_doc() -> dict:
    with open(DATA_FILE, encoding="utf-8") as f:
        return json.load(f)


@lru_cache(maxsize=1)
def all_threads() -> tuple[Thread, ...]:
    return tuple(Thread(t["catalog"], t["name"], t["hex"].lower(), int(t["pec_index"]), t.get("brand", "Brother"))
                 for t in _palette_doc()["threads"])


@lru_cache(maxsize=1)
def _lab_table() -> np.ndarray:
    return rgb_to_lab(np.array([t.rgb for t in all_threads()], dtype=np.float64))


def list_threads() -> dict:
    return copy.deepcopy(_palette_doc())


def _normalize_catalog(value) -> str:
    return str(value).strip().lstrip("#").lower()


def by_catalog(catalog) -> Thread | None:
    key = _normalize_catalog(catalog)
    for t in all_threads():
        if t.catalog.lower() == key:
            return t
    # tolerate missing leading zeros ("1" -> "001", "58" -> "058")
    if key.isdigit():
        for t in all_threads():
            if t.catalog.isdigit() and int(t.catalog) == int(key):
                return t
    return None


def nearest(rgb) -> Thread:
    lab = rgb_to_lab(np.asarray(rgb, dtype=np.float64)[None, :])
    return all_threads()[int(np.argmin(ciede2000(lab, _lab_table())))]


def resolve(catalog=None, hex_color=None) -> Thread:
    """Thread for a catalog number, else the nearest thread to a hex color (CIEDE2000)."""
    if catalog not in (None, ""):
        t = by_catalog(catalog)
        if t is not None:
            return t
        if hex_color in (None, ""):
            raise EngineInputError(f"unknown Brother thread catalog number: {catalog!r}")
    if hex_color in (None, ""):
        raise EngineInputError("a thread needs a catalog number or a hex color")
    try:
        rgb = hex_to_rgb(hex_color)
    except ValueError as e:
        raise EngineInputError(str(e)) from e
    return nearest(rgb)
