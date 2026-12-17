"""API error type. Every error response is JSON: {"error": <code>, ...}."""

from __future__ import annotations

from typing import Any


class ApiError(Exception):
    """Raised anywhere in request handling; turned into a JSON response."""

    def __init__(
        self,
        status: int,
        code: str,
        *,
        detail: Any = None,
        extra: dict[str, Any] | None = None,
        headers: list[tuple[str, str]] | None = None,
    ) -> None:
        super().__init__(code)
        self.status = status
        self.code = code
        self.detail = detail
        self.extra = extra or {}
        self.headers = headers or []

    def payload(self) -> dict[str, Any]:
        body: dict[str, Any] = {"error": self.code}
        if self.detail is not None:
            body["detail"] = self.detail
        body.update(self.extra)
        return body


def bad_request(detail: str) -> ApiError:
    return ApiError(400, "bad_request", detail=detail)
