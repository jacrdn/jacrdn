from conftest import PASSWORD, call, image_request

AUTH = {"Authorization": f"Bearer {PASSWORD}"}


def test_no_origin_header_allowed():
    res = call("GET", "/api/embroidery/health")
    assert res.status == 200
    assert res.header("Access-Control-Allow-Origin") is None


def test_same_origin_allowed_without_cors_headers():
    res = call("GET", "/api/embroidery/health", headers={"Origin": "https://jacrdn.com"})
    assert res.status == 200
    assert res.header("Access-Control-Allow-Origin") is None


def test_same_origin_via_forwarded_host():
    res = call("GET", "/api/embroidery/health", headers={
        "Origin": "https://www.jacrdn.com", "X-Forwarded-Host": "www.jacrdn.com", "X-Forwarded-Proto": "https"})
    assert res.status == 200


def test_foreign_origin_forbidden():
    res = call("POST", "/api/embroidery/digitize/image", image_request(),
               headers={**AUTH, "Origin": "https://evil.example"})
    assert res.status == 403
    assert res.json() == {"error": "forbidden_origin"}
    assert res.header("Access-Control-Allow-Origin") is None


def test_foreign_origin_cannot_login():
    res = call("POST", "/api/embroidery/login", {"password": PASSWORD}, headers={"Origin": "https://evil.example"})
    assert res.status == 403
    assert res.header("Set-Cookie") is None


def test_http_scheme_is_a_different_origin():
    res = call("GET", "/api/embroidery/health", headers={"Origin": "http://jacrdn.com"})
    assert res.status == 403


def test_wildcard_is_never_honored(monkeypatch):
    monkeypatch.setenv("EMBROIDERY_ALLOWED_ORIGINS", "*")
    res = call("GET", "/api/embroidery/health", headers={"Origin": "https://evil.example"})
    assert res.status == 403


def test_allowed_dev_origin_gets_credentialed_cors(monkeypatch):
    monkeypatch.setenv("EMBROIDERY_ALLOWED_ORIGINS", "http://localhost:3000, http://127.0.0.1:3000")
    res = call("POST", "/api/embroidery/login", {"password": PASSWORD}, headers={"Origin": "http://localhost:3000"})
    assert res.status == 204
    assert res.header("Access-Control-Allow-Origin") == "http://localhost:3000"
    assert res.header("Access-Control-Allow-Credentials") == "true"
    assert "Origin" in res.header("Vary")


def test_cors_headers_on_errors_too(monkeypatch):
    monkeypatch.setenv("EMBROIDERY_ALLOWED_ORIGINS", "http://localhost:3000")
    res = call("POST", "/api/embroidery/digitize/image", image_request(), headers={"Origin": "http://localhost:3000"})
    assert res.status == 401
    assert res.header("Access-Control-Allow-Origin") == "http://localhost:3000"


def test_preflight_allowed(monkeypatch):
    monkeypatch.setenv("EMBROIDERY_ALLOWED_ORIGINS", "http://localhost:3000")
    res = call("OPTIONS", "/api/embroidery/digitize/image", headers={
        "Origin": "http://localhost:3000", "Access-Control-Request-Method": "POST"})
    assert res.status == 204
    assert "POST" in res.header("Access-Control-Allow-Methods")
    assert "Authorization" in res.header("Access-Control-Allow-Headers")


def test_preflight_foreign_origin_forbidden():
    res = call("OPTIONS", "/api/embroidery/digitize/image", headers={"Origin": "https://evil.example"})
    assert res.status == 403
    assert res.header("Access-Control-Allow-Origin") is None
