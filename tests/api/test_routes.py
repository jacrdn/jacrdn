import json

import pytest

from _embroidery_api import engine_adapter, fake_engine, http
from conftest import PASSWORD, PNG_1x1, call, image_request

AUTH = {"Authorization": f"Bearer {PASSWORD}"}


# ---------------------------------------------------------------- routing


def test_health_is_public():
    res = call("GET", "/api/embroidery/health")
    assert res.status == 200
    body = res.json()
    assert body["ok"] is True and isinstance(body["version"], str)
    assert res.header("Cache-Control") == "no-store"


def test_health_reports_commit(monkeypatch):
    monkeypatch.setenv("VERCEL_GIT_COMMIT_SHA", "abcdef1234567")
    assert call("GET", "/api/embroidery/health").json()["commit"] == "abcdef1"


def test_threads_and_fonts_are_public_and_cacheable():
    t = call("GET", "/api/embroidery/threads")
    assert t.status == 200 and t.json() == fake_engine.THREADS
    assert t.header("Cache-Control").startswith("public")
    f = call("GET", "/api/embroidery/fonts")
    assert f.status == 200 and f.json() == fake_engine.FONTS


def test_rewritten_path_with_route_query():
    # vercel.json rewrites /api/embroidery/<route> -> /api/embroidery?route=<route>
    assert call("GET", "/api/embroidery", query="route=health").status == 200
    res = call("POST", "/api/embroidery", image_request(), query="route=digitize/image", headers=AUTH)
    assert res.status == 200


def test_trailing_slash_ok():
    assert call("GET", "/api/embroidery/health/").status == 200


def test_unknown_route_404():
    res = call("GET", "/api/embroidery/nope")
    assert res.status == 404 and res.json() == {"error": "not_found"}
    assert call("GET", "/api/embroidery").status == 404


def test_wrong_method_405():
    res = call("GET", "/api/embroidery/digitize/image")
    assert res.status == 405
    assert res.json()["error"] == "method_not_allowed"
    assert "POST" in res.header("Allow")
    assert call("POST", "/api/embroidery/health").status == 405


def test_every_contract_route_exists():
    from _embroidery_api.app import ROUTES

    assert set(ROUTES) == {
        "health", "login", "session", "threads", "fonts",
        "digitize/image", "digitize/vector", "text", "preview",
    }


def test_security_headers_present():
    res = call("GET", "/api/embroidery/health")
    assert res.header("X-Content-Type-Options") == "nosniff"
    assert res.header("Content-Type").startswith("application/json")


# ---------------------------------------------------------------- digitize endpoints


def test_digitize_image_returns_engine_result():
    res = call("POST", "/api/embroidery/digitize/image", image_request(), headers=AUTH)
    assert res.status == 200
    body = res.json()
    assert body["ok"] is True and "pes_base64" in body and "stitch_plan" in body


def test_digitize_image_accepts_data_url():
    req = image_request(image_png_base64="data:image/png;base64," + PNG_1x1)
    assert call("POST", "/api/embroidery/digitize/image", req, headers=AUTH).status == 200


def test_digitize_vector_and_text():
    shapes = {"shapes": [{"type": "circle", "cx": 0, "cy": 0, "r": 30, "thread": "800"}]}
    assert call("POST", "/api/embroidery/digitize/vector", shapes, headers=AUTH).status == 200
    assert call("POST", "/api/embroidery/digitize/vector", {"svg": "<svg/>"}, headers=AUTH).status == 200
    text = {"text": "Anna", "font": "default", "height": 12, "thread": "900"}
    assert call("POST", "/api/embroidery/text", text, headers=AUTH).status == 200


def test_engine_receives_preview_flag(monkeypatch):
    seen = {}

    class Spy:
        def digitize_image(self, req):
            seen.update(req)
            return fake_engine.digitize_image(req)

    engine_adapter.set_engine(Spy())
    call("POST", "/api/embroidery/digitize/image", image_request(), headers=AUTH)
    assert seen["preview"] is False


def test_preview_dispatches_by_kind_and_strips_files():
    for kind, req in (
        ("image", image_request()),
        ("vector", {"shapes": [{"type": "polygon", "points": [[0, 0], [1, 0], [0, 1]], "thread": "900"}]}),
        ("text", {"text": "Hi", "height": 10}),
    ):
        res = call("POST", "/api/embroidery/preview", {"kind": kind, **req}, headers=AUTH)
        assert res.status == 200, (kind, res.body)
        body = res.json()
        assert "pes_base64" not in body and "dst_base64" not in body
        assert "preview_png_base64" in body


def test_preview_strips_files_even_if_engine_returns_them():
    class Leaky:
        def digitize_image(self, req):
            out = fake_engine.digitize_image({**req, "preview": False})
            return out

    engine_adapter.set_engine(Leaky())
    res = call("POST", "/api/embroidery/preview", {"kind": "image", **image_request()}, headers=AUTH)
    assert "pes_base64" not in res.json()


def test_preview_bad_kind():
    res = call("POST", "/api/embroidery/preview", {"kind": "photo"}, headers=AUTH)
    assert res.status == 400


# ---------------------------------------------------------------- validation


@pytest.mark.parametrize(
    "req, fragment",
    [
        (image_request(image_png_base64=""), "image_png_base64"),
        (image_request(image_png_base64="not base64!!"), "base64"),
        (image_request(image_png_base64="aGVsbG8gd29ybGQ="), "PNG"),
        (image_request(palette=[]), "palette"),
        (image_request(palette=[{"hex": "blue"}]), "hex"),
        (image_request(width_mm="80"), "width_mm"),
        (image_request(width_mm=True), "width_mm"),
        (image_request(height_mm=0), "height_mm"),
        (image_request(center_mm=[0]), "center_mm"),
        (image_request(mirror="no"), "mirror"),
        (image_request(options=[]), "options"),
    ],
)
def test_image_validation(req, fragment):
    res = call("POST", "/api/embroidery/digitize/image", req, headers=AUTH)
    assert res.status == 400
    body = res.json()
    assert body["error"] == "bad_request" and fragment in body["detail"]


def test_missing_width_is_400():
    req = image_request()
    del req["width_mm"]
    assert call("POST", "/api/embroidery/digitize/image", req, headers=AUTH).status == 400


@pytest.mark.parametrize(
    "req",
    [{}, {"shapes": []}, {"shapes": [1]}, {"shapes": [{"cx": 1}]}, {"svg": ""},
     {"svg": "<svg/>", "shapes": [{"type": "circle"}]}],
)
def test_vector_validation(req):
    assert call("POST", "/api/embroidery/digitize/vector", req, headers=AUTH).status == 400


@pytest.mark.parametrize("req", [{}, {"text": "", "height": 5}, {"text": "A"}, {"text": "A", "height": -1},
                                 {"text": "A" * 201, "height": 5}, {"text": "A", "height": 5, "font": 3}])
def test_text_validation(req):
    assert call("POST", "/api/embroidery/text", req, headers=AUTH).status == 400


@pytest.mark.parametrize("raw", [b"not json", b"[1,2]", b"", b"\xff\xfe"])
def test_invalid_json_is_400(raw):
    res = call("POST", "/api/embroidery/digitize/image", raw=raw, headers=AUTH,
               content_length=str(len(raw)) if raw else "")
    assert res.status == 400


def test_auth_checked_before_body_is_parsed():
    res = call("POST", "/api/embroidery/digitize/image", raw=b"not json")
    assert res.status == 401


# ---------------------------------------------------------------- size limit


def test_body_over_limit_rejected_from_content_length():
    res = call("POST", "/api/embroidery/digitize/image", raw=b"{}", headers=AUTH,
               content_length=str(http.MAX_BODY_BYTES + 1))
    assert res.status == 413
    assert res.json()["error"] == "too_large"


def test_body_over_limit_without_content_length(monkeypatch):
    monkeypatch.setattr(http, "MAX_BODY_BYTES", 100)
    big = json.dumps({"x": "y" * 200}).encode()
    res = call("POST", "/api/embroidery/digitize/image", raw=big, headers=AUTH, content_length="")
    assert res.status == 413


def test_body_at_limit_ok(monkeypatch):
    body = json.dumps(image_request()).encode()
    monkeypatch.setattr(http, "MAX_BODY_BYTES", len(body))
    assert call("POST", "/api/embroidery/digitize/image", raw=body, headers=AUTH).status == 200


def test_default_limit_is_4_mb():
    assert http.MAX_BODY_BYTES == 4 * 1024 * 1024
    assert http.MAX_BODY_BYTES < 4_500_000  # stays under Vercel's own cap


def test_body_just_over_4_mb_rejected_with_json_413():
    res = call("POST", "/api/embroidery/digitize/image", raw=b"{}", headers=AUTH,
               content_length=str(4 * 1024 * 1024 + 1))
    assert res.status == 413
    assert res.json() == {"error": "too_large", "detail": "Request body is over 4 MB."}


def test_body_of_3_mb_accepted():
    # A ~3 MB request (the largest palette PNG the UI should send, base64-encoded).
    padding = "A" * (3 * 1024 * 1024)
    req = image_request(options={"preset": "standard", "pad": padding})
    raw = json.dumps(req).encode()
    assert 3 * 1024 * 1024 < len(raw) < http.MAX_BODY_BYTES
    assert call("POST", "/api/embroidery/digitize/image", raw=raw, headers=AUTH).status == 200


def test_oversized_response_logs_warning(caplog, monkeypatch):
    import logging

    class Engine:
        def digitize_image(self, req):
            return {"ok": True, "preview_png_base64": "A" * 100}

    engine_adapter.set_engine(Engine())
    monkeypatch.setattr("_embroidery_api.app.MAX_RESPONSE_BYTES", 50)
    logger = logging.getLogger("embroidery.api")
    logger.addHandler(caplog.handler)
    try:
        res = call("POST", "/api/embroidery/digitize/image", image_request(), headers=AUTH)
    finally:
        logger.removeHandler(caplog.handler)
    assert res.status == 200
    assert "over the 4 MB contract limit" in caplog.text


def test_login_body_limit():
    res = call("POST", "/api/embroidery/login", raw=b"{}", content_length=str(http.MAX_BODY_BYTES + 1))
    assert res.status == 413


def test_bad_content_length():
    res = call("POST", "/api/embroidery/login", raw=b"{}", content_length="abc")
    assert res.status == 400


# ---------------------------------------------------------------- engine error mapping


def test_engine_ok_false_maps_to_422():
    req = image_request(width_mm=150)  # fake engine reports OUT_OF_HOOP
    res = call("POST", "/api/embroidery/digitize/image", req, headers=AUTH)
    assert res.status == 422
    body = res.json()
    assert body["error"] == "cannot_digitize"
    assert body["report"]["errors"][0]["code"] == "OUT_OF_HOOP"


def test_engine_value_error_maps_to_400():
    shapes = {"shapes": [{"type": "hexagon"}]}  # fake raises InvalidRequest(ValueError)
    res = call("POST", "/api/embroidery/digitize/vector", shapes, headers=AUTH)
    assert res.status == 400
    assert "hexagon" in res.json()["detail"]


def test_engine_custom_input_error_maps_to_400():
    class Engine:
        class InvalidRequest(Exception):
            pass

        def digitize_image(self, req):
            raise Engine.InvalidRequest("palette color not in image")

    engine_adapter.set_engine(Engine())
    res = call("POST", "/api/embroidery/digitize/image", image_request(), headers=AUTH)
    assert res.status == 400 and res.json()["detail"] == "palette color not in image"


def test_engine_digitize_error_maps_to_422_with_report():
    class DigitizeError(RuntimeError):
        def __init__(self, message, report=None):
            super().__init__(message)
            self.report = report or {}

    class Errors:
        pass

    Errors.DigitizeError = DigitizeError

    class Engine:
        errors = Errors  # like embroidery_engine.errors

        def digitize_image(self, req):
            report = {"errors": [{"code": "TOO_SMALL_DETAIL", "message": "nothing left"}], "warnings": []}
            raise DigitizeError("Nothing stitchable", report=report)

    engine_adapter.set_engine(Engine())
    res = call("POST", "/api/embroidery/digitize/image", image_request(), headers=AUTH)
    assert res.status == 422
    body = res.json()
    assert body["error"] == "cannot_digitize"
    assert body["report"]["errors"][0]["code"] == "TOO_SMALL_DETAIL"


def test_engine_crash_maps_to_500_without_details(caplog):
    class Engine:
        def digitize_image(self, req):
            raise RuntimeError("boom")

    engine_adapter.set_engine(Engine())
    res = call("POST", "/api/embroidery/digitize/image", image_request(), headers=AUTH)
    assert res.status == 500
    assert res.json() == {"error": "engine_error"}


def test_engine_bad_return_type_is_500():
    class Engine:
        def digitize_image(self, req):
            return None

    engine_adapter.set_engine(Engine())
    assert call("POST", "/api/embroidery/digitize/image", image_request(), headers=AUTH).status == 500


def test_engine_nan_result_is_500():
    class Engine:
        def digitize_image(self, req):
            return {"ok": True, "report": {"x": float("nan")}}

    engine_adapter.set_engine(Engine())
    res = call("POST", "/api/embroidery/digitize/image", image_request(), headers=AUTH)
    assert res.status == 500 and res.json()["error"] == "internal_error"


def test_engine_missing_function_is_501():
    engine_adapter.set_engine(object())
    res = call("POST", "/api/embroidery/text", {"text": "A", "height": 8}, headers=AUTH)
    assert res.status == 501


def test_engine_import_failure_is_503(monkeypatch):
    engine_adapter.set_engine(None)

    def boom():
        raise ImportError("no numpy")

    monkeypatch.setattr(engine_adapter, "_import_real_engine", boom)
    assert call("GET", "/api/embroidery/threads").status == 503
    # Health must not depend on the engine.
    assert call("GET", "/api/embroidery/health").status == 200


def test_fake_engine_refused_on_vercel(monkeypatch):
    engine_adapter.set_engine(None)
    monkeypatch.setenv("EMBROIDERY_FAKE_ENGINE", "1")
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setattr(engine_adapter, "_import_real_engine", lambda: "REAL")
    assert engine_adapter.get_engine() == "REAL"


def test_password_never_logged(caplog):
    import logging

    caplog.set_level(logging.DEBUG, logger="embroidery.api")
    logger = logging.getLogger("embroidery.api")
    logger.addHandler(caplog.handler)
    try:
        call("POST", "/api/embroidery/login", {"password": "secret-guess-123"})
        call("POST", "/api/embroidery/digitize/image", image_request(), headers=AUTH)
    finally:
        logger.removeHandler(caplog.handler)
    text = caplog.text
    assert "secret-guess-123" not in text and PASSWORD not in text and PNG_1x1 not in text
    assert "login -> 401" in text
