"""Embroidery Studio digitizing engine (GPL-3.0-or-later; uses Ink/Stitch).

    from embroidery_engine import digitize_image, digitize_vector, render_text, list_threads, list_fonts

All functions take and return JSON-serializable dicts (see docs/embroidery/CONTRACT.md).
Bad input raises EngineInputError (a ValueError); valid input that yields nothing
stitchable raises DigitizeError (carries .report).
"""
__version__ = "0.1.0"

import os as _os
import sys as _sys

# vendored pure-Python deps (inkex, Ink/Stitch); cheap: nothing is imported here
_VENDOR = _os.path.join(_os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "vendor")
if _VENDOR not in _sys.path:
    _sys.path.insert(0, _VENDOR)

from .api import digitize_image, digitize_vector, list_fonts, list_threads, render_text  # noqa: E402
from .errors import DigitizeError, EngineInputError  # noqa: E402

__all__ = ["digitize_image", "digitize_vector", "render_text", "list_threads", "list_fonts",
           "EngineInputError", "DigitizeError", "__version__"]
