"""Test helpers for the Embroidery Studio API (stdlib + pytest only).

Run:  python3 -m pytest tests/api -q
"""

from __future__ import annotations

import io
import json
import os
import sys
from typing import Any

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
API_DIR = os.path.join(ROOT, "api", "embroidery")
if API_DIR not in sys.path:
    sys.path.insert(0, API_DIR)

from _embroidery_api import auth, engine_adapter, fake_engine, throttle  # noqa: E402
from _embroidery_api.app import app  # noqa: E402

PASSWORD = "correct horse battery"
SECRET = "s" * 48
# Cheap scrypt parameters keep the suite fast; verify_password reads them from the hash.
PASSWORD_HASH = auth.hash_password(PASSWORD, n=2**10, r=8, p=1)

PNG_1x1 = __import__("base64").b64encode(fake_engine._png_1x1()).decode()


class Result:
    def __init__(self, status: str, headers: list[tuple[str, str]], body: bytes):
        self.status_line = status
        self.status = int(status.split()[0])
        self.headers = headers
        self.body = body

    def header(self, name: str) -> str | None:
        for k, v in self.headers:
            if k.lower() == name.lower():
                return v
        return None

    def header_all(self, name: str) -> list[str]:
        return [v for k, v in self.headers if k.lower() == name.lower()]

    def json(self) -> Any:
        return json.loads(self.body)


def call(
    method: str,
    path: str,
    body: Any = None,
    *,
    headers: dict[str, str] | None = None,
    raw: bytes | None = None,
    query: str = "",
    content_length: str | None = None,
) -> Result:
    if raw is None:
        raw = b"" if body is None else json.dumps(body).encode()
    environ: dict[str, Any] = {
        "REQUEST_METHOD": method,
        "PATH_INFO": path,
        "QUERY_STRING": query,
        "CONTENT_TYPE": "application/json" if raw else "",
        "CONTENT_LENGTH": content_length if content_length is not None else (str(len(raw)) if raw else ""),
        "wsgi.input": io.BytesIO(raw),
        "wsgi.url_scheme": "https",
        "REMOTE_ADDR": "10.0.0.1",
        "HTTP_HOST": "jacrdn.com",
    }
    for k, v in (headers or {}).items():
        environ["HTTP_" + k.upper().replace("-", "_")] = v
    captured: dict[str, Any] = {}

    def start_response(status: str, hdrs: list[tuple[str, str]]) -> None:
        captured["status"], captured["headers"] = status, hdrs

    out = b"".join(app(environ, start_response))
    return Result(captured["status"], captured["headers"], out)


def cookie_from(res: Result) -> str:
    set_cookie = res.header("Set-Cookie")
    assert set_cookie, "no Set-Cookie header"
    return set_cookie.split(";")[0]  # "emb_session=<token>"


@pytest.fixture(autouse=True)
def api_env(monkeypatch):
    monkeypatch.setenv("EMBROIDERY_PASSWORD_HASH", PASSWORD_HASH)
    monkeypatch.setenv("EMBROIDERY_SESSION_SECRET", SECRET)
    for var in ("EMBROIDERY_ALLOWED_ORIGINS", "EMBROIDERY_INSECURE_COOKIE", "VERCEL", "EMBROIDERY_FAKE_ENGINE"):
        monkeypatch.delenv(var, raising=False)
    delays: list[float] = []
    monkeypatch.setattr(throttle, "failure_delay", lambda: delays.append(throttle.FAIL_DELAY_SECONDS))
    throttle.reset()
    engine_adapter.set_engine(fake_engine)
    yield delays
    engine_adapter.set_engine(None)
    throttle.reset()


@pytest.fixture
def login_cookie() -> str:
    res = call("POST", "/api/embroidery/login", {"password": PASSWORD})
    assert res.status == 204
    return cookie_from(res)


def image_request(**overrides: Any) -> dict[str, Any]:
    req = {
        "image_png_base64": PNG_1x1,
        "palette": [{"hex": "#1d4fa3", "catalog": "405"}],
        "width_mm": 80,
        "height_mm": 62.5,
        "center_mm": [0, 0],
        "rotation_deg": 0,
        "mirror": False,
        "options": {"preset": "standard"},
    }
    req.update(overrides)
    return req
