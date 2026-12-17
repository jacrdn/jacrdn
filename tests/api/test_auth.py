import time

import pytest

from _embroidery_api import auth, throttle
from conftest import PASSWORD, PASSWORD_HASH, SECRET, call, cookie_from, image_request

DIGITIZE = "/api/embroidery/digitize/image"


# ---------------------------------------------------------------- hashing


def test_scrypt_hash_roundtrip():
    h = auth.hash_password("pw-12345", n=2**10)
    assert h.startswith("scrypt:1024:8:1:")
    assert "$" not in h
    assert auth.verify_password("pw-12345", h)
    assert not auth.verify_password("pw-12346", h)


def test_default_scrypt_params_verify():
    h = auth.hash_password("default-params")
    assert auth.verify_password("default-params", h)


def test_pbkdf2_hash_roundtrip():
    h = auth.hash_password_pbkdf2("pw-12345", iterations=1000)
    assert h.startswith("pbkdf2_sha256:1000:")
    assert auth.verify_password("pw-12345", h)
    assert not auth.verify_password("nope", h)


@pytest.mark.parametrize("bad", ["", "plain", "scrypt:x:8:1:a:b", "md5:abc", "scrypt:1024:8:1:!!:!!", "pbkdf2_sha256:0:a:b"])
def test_malformed_hash_never_verifies(bad):
    assert auth.verify_password("anything", bad) is False


def test_salts_differ():
    assert auth.hash_password("same", n=2**10) != auth.hash_password("same", n=2**10)


# ---------------------------------------------------------------- login


def test_login_good_password_sets_cookie():
    res = call("POST", "/api/embroidery/login", {"password": PASSWORD})
    assert res.status == 204
    assert res.body == b""
    sc = res.header("Set-Cookie")
    assert sc.startswith("emb_session=")
    for attr in ("HttpOnly", "Secure", "SameSite=Lax", "Max-Age=31536000", "Path=/"):
        assert attr in sc
    assert res.header("Cache-Control") == "no-store"


def test_login_bad_password(api_env):
    res = call("POST", "/api/embroidery/login", {"password": "wrong"})
    assert res.status == 401
    assert res.json()["error"] == "auth_required"
    assert res.header("Set-Cookie") is None
    assert api_env == [throttle.FAIL_DELAY_SECONDS]  # the ~1 s delay ran


@pytest.mark.parametrize("body", [{}, {"password": ""}, {"password": 123}])
def test_login_missing_password_is_400(body):
    assert call("POST", "/api/embroidery/login", body).status == 400


def test_login_overlong_password_rejected(api_env):
    res = call("POST", "/api/embroidery/login", {"password": "x" * 5000})
    assert res.status == 401


def test_login_throttled_after_many_failures():
    for _ in range(throttle.MAX_FAILURES):
        assert call("POST", "/api/embroidery/login", {"password": "wrong"}).status == 401
    res = call("POST", "/api/embroidery/login", {"password": PASSWORD})
    assert res.status == 429
    assert res.json()["error"] == "too_many_attempts"
    assert int(res.header("Retry-After")) > 0


def test_throttle_is_per_ip():
    for _ in range(throttle.MAX_FAILURES):
        call("POST", "/api/embroidery/login", {"password": "wrong"}, headers={"X-Real-IP": "1.1.1.1"})
    assert call("POST", "/api/embroidery/login", {"password": PASSWORD}, headers={"X-Real-IP": "2.2.2.2"}).status == 204


def test_throttle_window_expires():
    t0 = 1_000_000.0
    for _ in range(throttle.MAX_FAILURES):
        throttle.record_failure("9.9.9.9", now=t0)
    with pytest.raises(Exception):
        throttle.check_allowed("9.9.9.9", now=t0 + 1)
    throttle.check_allowed("9.9.9.9", now=t0 + throttle.WINDOW_SECONDS + 1)


def test_not_configured_fails_closed(monkeypatch):
    monkeypatch.delenv("EMBROIDERY_PASSWORD_HASH")
    assert call("POST", "/api/embroidery/login", {"password": PASSWORD}).status == 503
    assert call("POST", DIGITIZE, image_request()).status == 503


def test_short_secret_is_not_configured(monkeypatch):
    monkeypatch.setenv("EMBROIDERY_SESSION_SECRET", "short")
    assert call("POST", "/api/embroidery/login", {"password": PASSWORD}).status == 503


def test_insecure_cookie_only_off_vercel(monkeypatch):
    monkeypatch.setenv("EMBROIDERY_INSECURE_COOKIE", "1")
    res = call("POST", "/api/embroidery/login", {"password": PASSWORD})
    assert "Secure" not in res.header("Set-Cookie")
    monkeypatch.setenv("VERCEL", "1")
    res = call("POST", "/api/embroidery/login", {"password": PASSWORD})
    assert "Secure" in res.header("Set-Cookie")


# ---------------------------------------------------------------- protected endpoints


def test_protected_without_credentials_is_401():
    res = call("POST", DIGITIZE, image_request())
    assert res.status == 401
    assert res.json() == {"error": "auth_required"}


def test_cookie_grants_access(login_cookie):
    res = call("POST", DIGITIZE, image_request(), headers={"Cookie": f"other=1; {login_cookie}"})
    assert res.status == 200
    assert res.header("Cache-Control") == "no-store"


def test_bearer_password_grants_access():
    res = call("POST", DIGITIZE, image_request(), headers={"Authorization": f"Bearer {PASSWORD}"})
    assert res.status == 200


def test_bearer_wrong_password_is_401_with_delay(api_env):
    res = call("POST", DIGITIZE, image_request(), headers={"Authorization": "Bearer nope"})
    assert res.status == 401
    assert api_env == [throttle.FAIL_DELAY_SECONDS]


def test_non_bearer_authorization_falls_back_to_cookie(login_cookie):
    res = call("POST", DIGITIZE, image_request(), headers={"Authorization": "Basic abc", "Cookie": login_cookie})
    assert res.status == 200


def _token(cookie: str) -> str:
    return cookie.split("=", 1)[1]


def test_tampered_cookie_rejected(login_cookie):
    token = _token(login_cookie)
    body, sig = token.split(".")
    flipped = sig[:-2] + ("AA" if sig[-2:] != "AA" else "BB")
    for bad in (f"{body}.{flipped}", f"{body}x.{sig}", token + ".x", "garbage", ""):
        res = call("POST", DIGITIZE, image_request(), headers={"Cookie": f"emb_session={bad}"})
        assert res.status == 401, bad


def test_forged_payload_with_wrong_secret_rejected():
    other = auth.AuthConfig(password_hash=PASSWORD_HASH, secret=b"x" * 48)
    forged = auth.make_token(other)
    res = call("POST", DIGITIZE, image_request(), headers={"Cookie": f"emb_session={forged}"})
    assert res.status == 401


def test_expired_cookie_rejected():
    cfg = auth.AuthConfig(password_hash=PASSWORD_HASH, secret=SECRET.encode())
    old = auth.make_token(cfg, now=time.time() - auth.SESSION_SECONDS - 10)
    assert not auth.verify_token(cfg, old)
    res = call("POST", DIGITIZE, image_request(), headers={"Cookie": f"emb_session={old}"})
    assert res.status == 401


def test_token_valid_for_one_year():
    cfg = auth.AuthConfig(password_hash=PASSWORD_HASH, secret=SECRET.encode())
    now = time.time()
    tok = auth.make_token(cfg, now=now)
    assert auth.verify_token(cfg, tok, now=now + auth.SESSION_SECONDS - 60)
    assert not auth.verify_token(cfg, tok, now=now + auth.SESSION_SECONDS + 1)


def test_future_issued_token_rejected():
    cfg = auth.AuthConfig(password_hash=PASSWORD_HASH, secret=SECRET.encode())
    tok = auth.make_token(cfg, now=time.time() + 3600)
    assert not auth.verify_token(cfg, tok)


def test_password_rotation_invalidates_sessions(login_cookie, monkeypatch):
    new_hash = auth.hash_password("a brand new password", n=2**10)
    monkeypatch.setenv("EMBROIDERY_PASSWORD_HASH", new_hash)
    res = call("POST", DIGITIZE, image_request(), headers={"Cookie": login_cookie})
    assert res.status == 401
    # The old password no longer logs in; the new one does.
    assert call("POST", "/api/embroidery/login", {"password": PASSWORD}).status == 401
    res = call("POST", "/api/embroidery/login", {"password": "a brand new password"})
    assert res.status == 204
    assert call("POST", DIGITIZE, image_request(), headers={"Cookie": cookie_from(res)}).status == 200


def test_secret_rotation_invalidates_sessions(login_cookie, monkeypatch):
    monkeypatch.setenv("EMBROIDERY_SESSION_SECRET", "t" * 48)
    assert call("POST", DIGITIZE, image_request(), headers={"Cookie": login_cookie}).status == 401


def test_parse_cookies():
    assert auth.parse_cookies('a=1; emb_session="tok"; b') == {"a": "1", "emb_session": "tok"}
    assert auth.parse_cookies(None) == {}


# ---------------------------------------------------------------- normalization


def test_normalize_password():
    assert auth.normalize_password("  Jane \t Q.  Example ") == "jane q. example"
    assert auth.normalize_password("JANE EXAMPLE") == "jane example"
    assert auth.normalize_password("Straße") == "strasse"  # casefold, not just lower


@pytest.mark.parametrize("hasher", [
    lambda pw: auth.hash_password(pw, n=2**10),
    lambda pw: auth.hash_password_pbkdf2(pw, iterations=1000),
])
@pytest.mark.parametrize("typed", ["jane example", "Jane  Example ", "JANE EXAMPLE", " jane\texample", "Jane Example"])
def test_forgiving_match(hasher, typed):
    h = hasher("Jane Example")
    assert auth.verify_password(typed, h)


@pytest.mark.parametrize("typed", ["janeexample", "jane exampl", "jane example x", ""])
def test_normalization_does_not_over_match(typed):
    assert not auth.verify_password(typed, auth.hash_password("Jane Example", n=2**10))


def test_login_and_bearer_are_forgiving(monkeypatch):
    monkeypatch.setenv("EMBROIDERY_PASSWORD_HASH", auth.hash_password("Jane Example", n=2**10))
    assert call("POST", "/api/embroidery/login", {"password": "  JANE   example "}).status == 204
    res = call("POST", DIGITIZE, image_request(), headers={"Authorization": "Bearer jane  EXAMPLE"})
    assert res.status == 200


def test_hash_script_min_length_after_normalization(monkeypatch):
    import importlib.util
    import os
    import sys

    from conftest import ROOT

    spec = importlib.util.spec_from_file_location("emb_hash_norm", os.path.join(ROOT, "scripts", "embroidery-hash-password.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    monkeypatch.setattr(sys, "argv", ["x"])
    # 10 characters typed, but only 3 after normalization -> rejected.
    answers = iter(["  a  b   c ", "  a  b   c "])
    monkeypatch.setattr(mod.getpass, "getpass", lambda prompt="": next(answers))
    assert mod.main() == 1
    # Second entry differs only in case/spacing -> accepted.
    answers2 = iter(["Jane Example", "jane   EXAMPLE"])
    monkeypatch.setattr(mod.getpass, "getpass", lambda prompt="": next(answers2))
    assert mod.main() == 0


# ---- GET /session: lets the UI ask for the password once, on first visit ----

def test_session_without_cookie_is_401_and_not_slowed(api_env):
    res = call("GET", "/api/embroidery/session")
    assert res.status == 401
    assert res.json()["error"] == "auth_required"
    assert api_env == []  # no cookie at all is not a wrong guess: no delay


def test_session_with_cookie_is_204(login_cookie):
    res = call("GET", "/api/embroidery/session", headers={"Cookie": login_cookie})
    assert res.status == 204
    assert res.body == b""


def test_session_with_tampered_cookie_is_401(login_cookie):
    res = call("GET", "/api/embroidery/session", headers={"Cookie": login_cookie[:-3] + "xyz"})
    assert res.status == 401


def test_session_accepts_bearer():
    res = call("GET", "/api/embroidery/session", headers={"Authorization": "Bearer " + PASSWORD})
    assert res.status == 204
