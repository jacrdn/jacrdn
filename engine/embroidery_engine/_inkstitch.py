"""In-process bridge to the vendored Ink/Stitch library (GPL-3).

Ink/Stitch is written as an Inkscape extension with a wxPython GUI. We only use its
non-GUI core (elements -> stitch groups -> stitch plan, and lettering), so:

* ``wx`` is replaced by an inert stub module (some core modules import it at module
  level, e.g. ``lib.sew_stack``, but never call it on the code paths we use);
* Ink/Stitch's user-config dir is redirected to a temp dir and its disk cache is
  disabled, so nothing is read from or written to the real home directory;
* the vendored tree lives in ``engine/vendor/inkstitch`` and is imported as the
  package ``inkstitch.lib``.

Import this module before anything else from Ink/Stitch.
"""
from __future__ import annotations

import importlib.abc
import importlib.machinery
import os
import sys
import tempfile
import types

VENDOR_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "vendor")
INKSTITCH_DIR = os.path.join(VENDOR_DIR, "inkstitch")


# --------------------------------------------------------------------------- wx stub
class _StubMeta(type):
    def __getattr__(cls, name):
        if name.startswith("__"):
            raise AttributeError(name)
        return _stub_class(f"{cls.__name__}.{name}")

    def __or__(cls, other):
        return 0

    __ror__ = __or__


class _Stub(metaclass=_StubMeta):
    """Accepts any construction, call or attribute access and does nothing."""

    def __init__(self, *args, **kwargs):
        pass

    def __call__(self, *args, **kwargs):
        return _Stub()

    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        return _Stub()

    def __or__(self, other):
        return 0

    __ror__ = __or__

    def __bool__(self):
        return False


_STUB_CLASSES: dict[str, type] = {}


def _stub_class(name: str) -> type:
    if name not in _STUB_CLASSES:
        _STUB_CLASSES[name] = _StubMeta(name, (_Stub,), {})
    return _STUB_CLASSES[name]


class _StubModule(types.ModuleType):
    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        return _stub_class(f"{self.__name__}.{name}")


class _WxStubFinder(importlib.abc.MetaPathFinder, importlib.abc.Loader):
    def find_spec(self, fullname, path, target=None):
        if fullname == "wx" or fullname.startswith("wx."):
            return importlib.machinery.ModuleSpec(fullname, self, is_package=True)
        return None

    def create_module(self, spec):
        module = _StubModule(spec.name)
        module.__path__ = []
        module.__spec__ = spec
        return module

    def exec_module(self, module):
        pass


def _install():
    if not any(isinstance(f, _WxStubFinder) for f in sys.meta_path):
        sys.meta_path.insert(0, _WxStubFinder())
    os.environ.setdefault("INKSTITCH_USER_DIR", os.path.join(tempfile.gettempdir(), "embroidery_engine_inkstitch"))
    if VENDOR_DIR not in sys.path:
        sys.path.insert(0, VENDOR_DIR)


_install()

# Imports below rely on _install() having run.
from inkstitch.lib.utils.settings import global_settings  # noqa: E402

# Disable the on-disk stitch-plan cache (and never persist settings).
global_settings._settings["cache_size"] = 0

import inkex  # noqa: E402,F401
from inkstitch.lib.elements import nodes_to_elements, iterate_nodes  # noqa: E402,F401
from inkstitch.lib.stitch_plan import stitch_groups_to_stitch_plan  # noqa: E402,F401
from inkstitch.lib.svg import PIXELS_PER_MM  # noqa: E402,F401
from inkstitch.lib.update import INKSTITCH_SVG_VERSION  # noqa: E402,F401
from inkstitch.lib.lettering.font import Font  # noqa: E402,F401
