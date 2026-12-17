"""Best-effort login throttling with no external store.

Two parts:
1. Every failed password check sleeps FAIL_DELAY_SECONDS (about 1 s), so one
   connection can try at most about one password per second.
2. A small in-memory counter per client IP, per function instance: after
   MAX_FAILURES failures inside WINDOW_SECONDS, that IP gets 429 until the
   window passes.

Part 2 is per instance and resets on cold start, so it only slows down naive
guessing. The real protection is a Vercel WAF rate-limit rule on
/api/embroidery/login (see docs/embroidery/HOSTING.md).
"""

from __future__ import annotations

import threading
import time

from .errors import ApiError

FAIL_DELAY_SECONDS = 1.0
MAX_FAILURES = 10
WINDOW_SECONDS = 15 * 60
MAX_TRACKED_IPS = 5000

_lock = threading.Lock()
_failures: dict[str, list[float]] = {}


def _prune(ip: str, now: float) -> list[float]:
    times = [t for t in _failures.get(ip, []) if now - t < WINDOW_SECONDS]
    if times:
        _failures[ip] = times
    else:
        _failures.pop(ip, None)
    return times


def check_allowed(ip: str, now: float | None = None) -> None:
    t = time.time() if now is None else now
    with _lock:
        times = _prune(ip, t)
        if len(times) >= MAX_FAILURES:
            retry = int(WINDOW_SECONDS - (t - times[0])) + 1
            raise ApiError(
                429,
                "too_many_attempts",
                detail="Too many wrong passwords. Try again later.",
                headers=[("Retry-After", str(max(retry, 1)))],
            )


def record_failure(ip: str, now: float | None = None) -> None:
    t = time.time() if now is None else now
    with _lock:
        if len(_failures) >= MAX_TRACKED_IPS and ip not in _failures:
            # Drop the oldest entry so memory stays bounded.
            oldest = min(_failures, key=lambda k: _failures[k][-1])
            _failures.pop(oldest, None)
        _failures.setdefault(ip, []).append(t)


def failure_delay() -> None:
    if FAIL_DELAY_SECONDS > 0:
        time.sleep(FAIL_DELAY_SECONDS)


def reset() -> None:
    with _lock:
        _failures.clear()
