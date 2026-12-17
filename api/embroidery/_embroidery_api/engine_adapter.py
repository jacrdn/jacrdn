"""Thin adapter between the HTTP layer and the `embroidery_engine` package.

- Imports the engine lazily (health/login never pay for numpy & co.).
- Lets tests and the dev server swap in a fake engine.
- Maps engine outcomes to CONTRACT status codes:
    result {"ok": false, ...}          -> 422 cannot_digitize (+ report)
    engine DigitizeError(report=...)   -> 422 cannot_digitize (+ report)
    ValueError / EngineInputError      -> 400 bad_request
    any other exception                -> 500 engine_error
- Runs one engine call at a time per instance, which keeps peak memory
  inside the 2 GB Hobby limit. The CPU work is GIL-bound anyway.
"""

from __future__ import annotations

import logging
import os
import sys
import threading
import traceback
from pathlib import Path
from typing import Any

from .errors import ApiError

log = logging.getLogger("embroidery.api")

REPO_ROOT = Path(__file__).resolve().parents[3]

_engine: Any = None
_engine_lock = threading.Lock()
_call_lock = threading.Lock()


def set_engine(engine: Any) -> None:
    """Use `engine` (any object with the CONTRACT functions) instead of the real one."""
    global _engine
    _engine = engine


def _import_real_engine() -> Any:
    for candidate in (REPO_ROOT / "engine" / "src", REPO_ROOT / "engine"):
        if (candidate / "embroidery_engine").is_dir() and str(candidate) not in sys.path:
            sys.path.append(str(candidate))
    import embroidery_engine  # noqa: PLC0415  (lazy on purpose)

    try:  # makes embroidery_engine.errors available for error mapping
        import embroidery_engine.errors  # noqa: F401, PLC0415
    except ImportError:
        pass
    return embroidery_engine


def get_engine() -> Any:
    global _engine
    if _engine is None:
        with _engine_lock:
            if _engine is None:
                if os.environ.get("EMBROIDERY_FAKE_ENGINE") == "1" and not os.environ.get("VERCEL"):
                    from . import fake_engine

                    _engine = fake_engine
                else:
                    try:
                        _engine = _import_real_engine()
                    except Exception as exc:
                        log.error("engine import failed: %s", type(exc).__name__)
                        raise ApiError(503, "engine_unavailable")
    return _engine


def _engine_exc(engine: Any, names: tuple[str, ...]) -> tuple[type[BaseException], ...]:
    """Exception classes the engine exports, at top level or in `.errors`."""
    found: list[type[BaseException]] = []
    for holder in (engine, getattr(engine, "errors", None)):
        for name in names:
            exc = getattr(holder, name, None) if holder is not None else None
            if isinstance(exc, type) and issubclass(exc, BaseException) and exc not in found:
                found.append(exc)
    return tuple(found)


def _input_error_types(engine: Any) -> tuple[type[BaseException], ...]:
    return (ValueError,) + _engine_exc(engine, ("EngineInputError", "InvalidRequest", "BadRequest"))


def _digitize_error_types(engine: Any) -> tuple[type[BaseException], ...]:
    return _engine_exc(engine, ("DigitizeError",))


def _short(exc: BaseException) -> str:
    text = str(exc) or type(exc).__name__
    return text[:300]


def call(fn_name: str, *args: Any) -> Any:
    engine = get_engine()
    fn = getattr(engine, fn_name, None)
    if fn is None:
        log.error("engine has no %s()", fn_name)
        raise ApiError(501, "not_implemented", detail=f"{fn_name} is not available yet.")
    input_errors = _input_error_types(engine)
    digitize_errors = _digitize_error_types(engine)
    try:
        with _call_lock:
            return fn(*args)
    except ApiError:
        raise
    except digitize_errors as exc:
        # Valid input, but nothing stitchable came out: 422 with the engine's report.
        report = getattr(exc, "report", None) or {}
        raise ApiError(422, "cannot_digitize", detail=_short(exc), extra={"report": report})
    except input_errors as exc:
        raise ApiError(400, "bad_request", detail=_short(exc))
    except MemoryError:
        log.error("engine %s: MemoryError", fn_name)
        raise ApiError(500, "engine_error", detail="The design is too big to process.")
    except Exception as exc:
        # Stack frames plus a truncated message, never the request (it holds image data).
        tb = "".join(traceback.format_tb(exc.__traceback__)[-8:])
        log.error("engine %s failed: %s: %s\n%s", fn_name, type(exc).__name__, _short(exc), tb)
        raise ApiError(500, "engine_error")


def digitize(fn_name: str, req: dict[str, Any]) -> dict[str, Any]:
    result = call(fn_name, req)
    if not isinstance(result, dict):
        log.error("engine %s returned %s, not a dict", fn_name, type(result).__name__)
        raise ApiError(500, "engine_error")
    if result.get("ok") is False:
        raise ApiError(422, "cannot_digitize", extra={"report": result.get("report")})
    return result
