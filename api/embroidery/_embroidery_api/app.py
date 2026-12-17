"""The WSGI app: routing, light validation, and handlers for every endpoint in
docs/embroidery/CONTRACT.md.

Routing: Vercel serves this whole module as one function at /api/embroidery
(api/embroidery/index.py). vercel.json rewrites /api/embroidery/<route> to
/api/embroidery?route=<route>. The router accepts either form, so it works
whether the platform passes the original or the rewritten path, and in the
local dev server, which passes the original path.
"""

from __future__ import annotations

import base64
import binascii
import logging
import os
import re
import time
from typing import Any, Callable, Iterable

from . import API_VERSION, auth, engine_adapter
from .errors import ApiError, bad_request
from .http import (
    PREFLIGHT_HEADERS,
    MAX_RESPONSE_BYTES,
    Request,
    Response,
    cors_check,
    empty_response,
    json_response,
)

log = logging.getLogger("embroidery.api")
if not log.handlers:
    _h = logging.StreamHandler()
    _h.setFormatter(logging.Formatter("%(levelname)s %(name)s: %(message)s"))
    log.addHandler(_h)
    log.setLevel(logging.INFO)
    log.propagate = False

PREFIX = "/api/embroidery"
PUBLIC_CACHE = "public, max-age=300"
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
MAX_TEXT_LEN = 200


# ---------------------------------------------------------------- validation


def _num(body: dict[str, Any], key: str, *, required: bool = True, positive: bool = True) -> None:
    if key not in body:
        if required:
            raise bad_request(f"'{key}' is required.")
        return
    v = body[key]
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v != v:
        raise bad_request(f"'{key}' must be a number.")
    if positive and v <= 0:
        raise bad_request(f"'{key}' must be greater than 0.")


def _options(body: dict[str, Any]) -> None:
    if "options" in body and not isinstance(body["options"], dict):
        raise bad_request("'options' must be an object.")


def validate_image(body: dict[str, Any]) -> None:
    img = body.get("image_png_base64")
    if not isinstance(img, str) or not img:
        raise bad_request("'image_png_base64' is required (a base64 PNG string).")
    if img.startswith("data:"):
        # Accept a data URL for convenience; the engine gets plain base64.
        img = img.split(",", 1)[1] if "," in img else ""
        body["image_png_base64"] = img
    try:
        head = base64.b64decode(img[:64] + "=" * (-len(img[:64]) % 4), validate=True)
    except (binascii.Error, ValueError):
        raise bad_request("'image_png_base64' is not valid base64.")
    if not head.startswith(PNG_MAGIC):
        raise bad_request("'image_png_base64' must be a PNG image.")
    palette = body.get("palette")
    if not isinstance(palette, list) or not palette:
        raise bad_request("'palette' must be a non-empty list.")
    for entry in palette:
        if not isinstance(entry, dict) or not isinstance(entry.get("hex"), str) or not HEX_RE.match(entry["hex"]):
            raise bad_request("Each palette entry needs 'hex' like \"#1d4fa3\".")
    _num(body, "width_mm")
    _num(body, "height_mm")
    if "center_mm" in body:
        c = body["center_mm"]
        if not (isinstance(c, list) and len(c) == 2 and all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in c)):
            raise bad_request("'center_mm' must be [x, y] in mm.")
    _num(body, "rotation_deg", required=False, positive=False)
    if "mirror" in body and not isinstance(body["mirror"], bool):
        raise bad_request("'mirror' must be true or false.")
    _options(body)


def validate_vector(body: dict[str, Any]) -> None:
    shapes, svg = body.get("shapes"), body.get("svg")
    if shapes is not None and svg is not None:
        raise bad_request("Send either 'shapes' or 'svg', not both.")
    if svg is not None:
        if not isinstance(svg, str) or not svg.strip():
            raise bad_request("'svg' must be a non-empty string.")
    elif isinstance(shapes, list) and shapes:
        for s in shapes:
            if not isinstance(s, dict) or not isinstance(s.get("type"), str):
                raise bad_request("Each shape must be an object with a 'type'.")
    else:
        raise bad_request("'shapes' (a non-empty list) or 'svg' is required.")
    _options(body)


def validate_text(body: dict[str, Any]) -> None:
    text = body.get("text")
    if not isinstance(text, str) or not text.strip():
        raise bad_request("'text' is required.")
    if len(text) > MAX_TEXT_LEN:
        raise bad_request(f"'text' is longer than {MAX_TEXT_LEN} characters.")
    _num(body, "height")
    for key in ("font", "thread"):
        if key in body and not isinstance(body[key], str):
            raise bad_request(f"'{key}' must be a string.")
    _options(body)


KINDS: dict[str, tuple[Callable[[dict[str, Any]], None], str]] = {
    "image": (validate_image, "digitize_image"),
    "vector": (validate_vector, "digitize_vector"),
    "text": (validate_text, "render_text"),
}


# ---------------------------------------------------------------- handlers


def h_health(req: Request) -> Response:
    sha = os.environ.get("VERCEL_GIT_COMMIT_SHA", "")[:7]
    payload: dict[str, Any] = {"ok": True, "version": API_VERSION}
    if sha:
        payload["commit"] = sha
    return json_response(200, payload)


def h_login(req: Request) -> Response:
    cfg = auth.load_config()
    body = req.json()
    password = body.get("password")
    if not isinstance(password, str) or not password:
        raise bad_request("'password' is required.")
    auth.check_password_or_fail(cfg, password, req.client_ip)
    resp = empty_response(204)
    resp.headers.append(("Set-Cookie", auth.session_cookie(auth.make_token(cfg))))
    return resp


def h_threads(req: Request) -> Response:
    return json_response(200, engine_adapter.call("list_threads"), cache=PUBLIC_CACHE)


def h_fonts(req: Request) -> Response:
    return json_response(200, engine_adapter.call("list_fonts"), cache=PUBLIC_CACHE)


def h_session(req: Request) -> Response:
    """204 if this browser's cookie (or Bearer) is valid; auth is enforced by ROUTES."""
    return empty_response(204)


def _run(kind: str, body: dict[str, Any], *, preview: bool) -> Response:
    validate, fn_name = KINDS[kind]
    validate(body)
    body["preview"] = preview
    result = engine_adapter.digitize(fn_name, body)
    if preview:
        result = {k: v for k, v in result.items() if k not in ("pes_base64", "dst_base64")}
    return json_response(200, result)


def h_digitize_image(req: Request) -> Response:
    return _run("image", req.json(), preview=False)


def h_digitize_vector(req: Request) -> Response:
    return _run("vector", req.json(), preview=False)


def h_text(req: Request) -> Response:
    return _run("text", req.json(), preview=False)


def h_preview(req: Request) -> Response:
    body = req.json()
    kind = body.pop("kind", None)
    if kind not in KINDS:
        raise bad_request("'kind' must be \"image\", \"vector\" or \"text\".")
    return _run(kind, body, preview=True)


# route -> {method: (handler, needs_auth)}
ROUTES: dict[str, dict[str, tuple[Callable[[Request], Response], bool]]] = {
    "health": {"GET": (h_health, False)},
    "login": {"POST": (h_login, False)},
    "session": {"GET": (h_session, True)},
    "threads": {"GET": (h_threads, False)},
    "fonts": {"GET": (h_fonts, False)},
    "digitize/image": {"POST": (h_digitize_image, True)},
    "digitize/vector": {"POST": (h_digitize_vector, True)},
    "text": {"POST": (h_text, True)},
    "preview": {"POST": (h_preview, True)},
}


def resolve_route(req: Request) -> str:
    path = req.path.rstrip("/")
    sub = ""
    if path.startswith(PREFIX + "/"):
        sub = path[len(PREFIX) + 1 :]
    if sub in ("", "index", "index.py"):
        sub = req.query.get("route", "")
    return sub.strip("/")


# ---------------------------------------------------------------- dispatch


def handle(req: Request) -> Response:
    route = ""
    extra_headers: list[tuple[str, str]] = []
    try:
        extra_headers = cors_check(req)
        route = resolve_route(req)
        methods = ROUTES.get(route)
        if req.method == "OPTIONS":
            resp = empty_response(204)
            if extra_headers:
                resp.headers += PREFLIGHT_HEADERS
            resp.headers += extra_headers
            return resp
        if methods is None:
            raise ApiError(404, "not_found")
        if req.method not in methods:
            raise ApiError(
                405, "method_not_allowed",
                headers=[("Allow", ", ".join(sorted(methods) + ["OPTIONS"]))],
            )
        handler, needs_auth = methods[req.method]
        if needs_auth:
            auth.require_auth(req.headers, req.client_ip)
        resp = handler(req)
    except ApiError as err:
        resp = json_response(err.status, err.payload())
        resp.headers += err.headers
    except Exception as exc:  # last resort; never include request data
        log.error("unhandled error on %r: %s", route, type(exc).__name__)
        resp = json_response(500, {"error": "internal_error"})
    resp.headers += extra_headers
    resp.headers.append(("X-Content-Type-Options", "nosniff"))
    return resp


def app(environ: dict[str, Any], start_response: Callable[..., Any]) -> Iterable[bytes]:
    started = time.monotonic()
    req = Request.from_environ(environ)
    resp = handle(req)
    if len(resp.body) > MAX_RESPONSE_BYTES:
        log.warning("response is %d bytes, over the 4 MB contract limit", len(resp.body))
    if resp.status != 204:
        resp.headers.append(("Content-Length", str(len(resp.body))))
    start_response(resp.status_line, resp.headers)
    # Route, status and timing only: no headers, bodies, passwords or tokens.
    log.info(
        "%s %s -> %d in %d ms",
        req.method, resolve_route_safe(req), resp.status, (time.monotonic() - started) * 1000,
    )
    return [resp.body]


def resolve_route_safe(req: Request) -> str:
    route = resolve_route(req)
    return route if route in ROUTES else "(unknown)"
