"""Minimal WSGI request/response helpers, JSON, body limit and CORS."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qs

from .errors import ApiError

# CONTRACT.md: request body limit 4 MB. This sits under Vercel's own 4.5 MB cap
# (413 FUNCTION_PAYLOAD_TOO_LARGE, not JSON), so a client that goes over gets our
# JSON 413 unless it's also over 4.5 MB. See docs/embroidery/HOSTING.md.
MAX_BODY_BYTES = int(os.environ.get("EMBROIDERY_MAX_BODY_BYTES", 4 * 1024 * 1024))

# CONTRACT.md: responses stay under 4 MB (Vercel's non-streamed limit is 4.5 MB).
# The engine is responsible for this; the API only logs a warning when it's exceeded.
MAX_RESPONSE_BYTES = 4 * 1024 * 1024

_REASONS = {
    200: "OK",
    204: "No Content",
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    405: "Method Not Allowed",
    413: "Payload Too Large",
    422: "Unprocessable Entity",
    429: "Too Many Requests",
    500: "Internal Server Error",
    503: "Service Unavailable",
}


@dataclass
class Request:
    method: str
    path: str
    query: dict[str, str]
    headers: dict[str, str]  # lower-case names
    environ: dict[str, Any]
    _body: bytes | None = None

    @classmethod
    def from_environ(cls, environ: dict[str, Any]) -> "Request":
        headers: dict[str, str] = {}
        for key, value in environ.items():
            if key.startswith("HTTP_"):
                headers[key[5:].replace("_", "-").lower()] = value
        if environ.get("CONTENT_TYPE"):
            headers["content-type"] = environ["CONTENT_TYPE"]
        if environ.get("CONTENT_LENGTH"):
            headers["content-length"] = environ["CONTENT_LENGTH"]
        qs = parse_qs(environ.get("QUERY_STRING", ""), keep_blank_values=True)
        return cls(
            method=environ.get("REQUEST_METHOD", "GET").upper(),
            path=environ.get("PATH_INFO", "") or "/",
            query={k: v[0] for k, v in qs.items()},
            headers=headers,
            environ=environ,
        )

    @property
    def client_ip(self) -> str:
        ip = self.headers.get("x-real-ip", "").strip()
        if not ip:
            ip = self.headers.get("x-forwarded-for", "").split(",")[0].strip()
        return ip or str(self.environ.get("REMOTE_ADDR") or "unknown")

    @property
    def own_origin(self) -> str:
        host = self.headers.get("x-forwarded-host") or self.headers.get("host", "")
        proto = self.headers.get("x-forwarded-proto") or self.environ.get("wsgi.url_scheme", "http")
        return f"{proto.split(',')[0].strip()}://{host.split(',')[0].strip()}"

    def body(self) -> bytes:
        """Read the body, enforcing MAX_BODY_BYTES before reading when possible."""
        if self._body is not None:
            return self._body
        length_header = self.headers.get("content-length", "")
        stream = self.environ.get("wsgi.input")
        if length_header:
            try:
                length = int(length_header)
            except ValueError:
                raise ApiError(400, "bad_request", detail="Invalid Content-Length.")
            if length > MAX_BODY_BYTES:
                raise too_large()
            data = stream.read(length) if (stream and length > 0) else b""
        else:
            data = stream.read(MAX_BODY_BYTES + 1) if stream else b""
            if len(data) > MAX_BODY_BYTES:
                raise too_large()
        self._body = data
        return data

    def json(self) -> dict[str, Any]:
        raw = self.body()
        if not raw.strip():
            raise ApiError(400, "bad_request", detail="Request body must be a JSON object.")
        try:
            data = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, "bad_request", detail="Request body is not valid JSON.")
        if not isinstance(data, dict):
            raise ApiError(400, "bad_request", detail="Request body must be a JSON object.")
        return data


def too_large() -> ApiError:
    return ApiError(
        413,
        "too_large",
        detail=f"Request body is over {MAX_BODY_BYTES // (1024 * 1024)} MB.",
    )


@dataclass
class Response:
    status: int
    body: bytes = b""
    headers: list[tuple[str, str]] = field(default_factory=list)

    @property
    def status_line(self) -> str:
        return f"{self.status} {_REASONS.get(self.status, 'Unknown')}"


def json_response(status: int, payload: Any, *, cache: str = "no-store") -> Response:
    try:
        body = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (TypeError, ValueError):
        raise ApiError(500, "internal_error", detail="Result could not be encoded as JSON.")
    return Response(
        status=status,
        body=body,
        headers=[
            ("Content-Type", "application/json; charset=utf-8"),
            ("Cache-Control", cache),
        ],
    )


def empty_response(status: int = 204) -> Response:
    return Response(status=status, headers=[("Cache-Control", "no-store")])


# ---------------------------------------------------------------- CORS


def allowed_origins() -> set[str]:
    raw = os.environ.get("EMBROIDERY_ALLOWED_ORIGINS", "")
    return {o.strip().rstrip("/") for o in raw.split(",") if o.strip() and o.strip() != "*"}


def cors_check(req: Request) -> list[tuple[str, str]]:
    """Same-origin by default. Cross-origin only for EMBROIDERY_ALLOWED_ORIGINS
    (used for local dev). Requests with no Origin header (curl, agents) pass.

    Returns headers to add to the response; raises 403 for a foreign origin.
    """
    origin = req.headers.get("origin", "").rstrip("/")
    if not origin or origin == req.own_origin:
        return []
    if origin in allowed_origins():
        return [
            ("Access-Control-Allow-Origin", origin),
            ("Access-Control-Allow-Credentials", "true"),
            ("Vary", "Origin"),
        ]
    raise ApiError(403, "forbidden_origin")


PREFLIGHT_HEADERS = [
    ("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
    ("Access-Control-Allow-Headers", "Content-Type, Authorization"),
    ("Access-Control-Max-Age", "600"),
]
