"""Password hashing, signed session tokens, and the auth check.

Standard library only. Nothing here logs passwords, hashes or tokens.

Env vars:
  EMBROIDERY_PASSWORD_HASH   output of scripts/embroidery-hash-password.py
  EMBROIDERY_SESSION_SECRET  random string, at least 32 characters (HMAC key)

Passwords are normalized before hashing and checking (normalize_password):
whitespace collapsed and trimmed, case ignored.

Hash formats (colon-separated, so `$` never needs escaping in .env files):
  scrypt:<n>:<r>:<p>:<salt_b64url>:<hash_b64url>
  pbkdf2_sha256:<iterations>:<salt_b64url>:<hash_b64url>

Session token (cookie `emb_session`):
  b64url(json{"iat","exp","pwv"}) + "." + b64url(HMAC-SHA256(secret, first part))
  pwv = first 8 hex chars of sha256(EMBROIDERY_PASSWORD_HASH), so setting a new
  password hash invalidates every existing session.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from dataclasses import dataclass

from .errors import ApiError
from . import throttle

COOKIE_NAME = "emb_session"
SESSION_SECONDS = 365 * 24 * 60 * 60  # 1 year
MAX_PASSWORD_LEN = 1024
MAX_TOKEN_LEN = 1024
MIN_SECRET_LEN = 32
CLOCK_SKEW_SECONDS = 300

# scrypt defaults for new hashes: about 32 MiB and ~50-100 ms per check.
SCRYPT_N = 2**15
SCRYPT_R = 8
SCRYPT_P = 1
PBKDF2_ITERATIONS = 600_000


# ---------------------------------------------------------------- base64url


def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64d(text: str) -> bytes:
    pad = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + pad)


# ---------------------------------------------------------------- passwords


def normalize_password(pw: str) -> str:
    """Forgiving for phone typing: collapse runs of whitespace to one space, trim
    the ends, and ignore case. "Jane  Doe ", "jane doe" and "JANE DOE" all match.
    Applied before hashing and before every check (login form and Bearer)."""
    return " ".join(pw.split()).casefold()


def _scrypt(password: bytes, salt: bytes, n: int, r: int, p: int) -> bytes:
    maxmem = 128 * r * n * 2 + 1024 * 1024  # headroom over the 128*r*n working set
    return hashlib.scrypt(password, salt=salt, n=n, r=r, p=p, maxmem=maxmem, dklen=32)


def hash_password(
    password: str, *, n: int = SCRYPT_N, r: int = SCRYPT_R, p: int = SCRYPT_P
) -> str:
    salt = secrets.token_bytes(16)
    digest = _scrypt(normalize_password(password).encode("utf-8"), salt, n, r, p)
    return f"scrypt:{n}:{r}:{p}:{_b64e(salt)}:{_b64e(digest)}"


def hash_password_pbkdf2(password: str, *, iterations: int = PBKDF2_ITERATIONS) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", normalize_password(password).encode("utf-8"), salt, iterations)
    return f"pbkdf2_sha256:{iterations}:{_b64e(salt)}:{_b64e(digest)}"


def verify_password(password: str, encoded: str) -> bool:
    """Constant-time check of `password` against an encoded hash. Never raises."""
    try:
        parts = encoded.strip().split(":")
        pw = normalize_password(password).encode("utf-8")
        if parts[0] == "scrypt" and len(parts) == 6:
            n, r, p = int(parts[1]), int(parts[2]), int(parts[3])
            if not (2 <= n <= 2**20 and 1 <= r <= 32 and 1 <= p <= 16):
                return False
            salt, expected = _b64d(parts[4]), _b64d(parts[5])
            actual = _scrypt(pw, salt, n, r, p)
        elif parts[0] == "pbkdf2_sha256" and len(parts) == 4:
            iterations = int(parts[1])
            if not (1 <= iterations <= 10_000_000):
                return False
            salt, expected = _b64d(parts[2]), _b64d(parts[3])
            actual = hashlib.pbkdf2_hmac("sha256", pw, salt, iterations, dklen=len(expected))
        else:
            return False
        return hmac.compare_digest(actual, expected)
    except Exception:  # malformed hash or odd input: treat as a failed check
        return False


def is_valid_hash_format(encoded: str) -> bool:
    parts = encoded.strip().split(":")
    return (parts[0] == "scrypt" and len(parts) == 6) or (
        parts[0] == "pbkdf2_sha256" and len(parts) == 4
    )


# ---------------------------------------------------------------- config


@dataclass(frozen=True)
class AuthConfig:
    password_hash: str
    secret: bytes

    @property
    def pwv(self) -> str:
        return hashlib.sha256(self.password_hash.encode("utf-8")).hexdigest()[:8]


def load_config() -> AuthConfig:
    """Read auth env vars on every request (cheap). Fails closed with 503."""
    pw_hash = os.environ.get("EMBROIDERY_PASSWORD_HASH", "").strip()
    secret = os.environ.get("EMBROIDERY_SESSION_SECRET", "").strip()
    if not pw_hash or not is_valid_hash_format(pw_hash) or len(secret) < MIN_SECRET_LEN:
        raise ApiError(503, "not_configured", detail="The server's login settings are missing.")
    return AuthConfig(password_hash=pw_hash, secret=secret.encode("utf-8"))


# ---------------------------------------------------------------- tokens


def _sign(secret: bytes, msg: str) -> str:
    return _b64e(hmac.new(secret, msg.encode("ascii"), hashlib.sha256).digest())


def make_token(cfg: AuthConfig, now: float | None = None) -> str:
    now_i = int(time.time() if now is None else now)
    payload = {"iat": now_i, "exp": now_i + SESSION_SECONDS, "pwv": cfg.pwv}
    body = _b64e(json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8"))
    return f"{body}.{_sign(cfg.secret, body)}"


def verify_token(cfg: AuthConfig, token: str, now: float | None = None) -> bool:
    """True if `token` is signed with the current secret, unexpired, and matches
    the current password hash. Never raises."""
    try:
        if not token or len(token) > MAX_TOKEN_LEN or token.count(".") != 1:
            return False
        body, sig = token.split(".")
        if not hmac.compare_digest(sig.encode("ascii"), _sign(cfg.secret, body).encode("ascii")):
            return False
        payload = json.loads(_b64d(body))
        if not isinstance(payload, dict):
            return False
        iat, exp, pwv = payload.get("iat"), payload.get("exp"), payload.get("pwv")
        if not (isinstance(iat, int) and isinstance(exp, int) and isinstance(pwv, str)):
            return False
        t = time.time() if now is None else now
        if exp <= t or iat > t + CLOCK_SKEW_SECONDS:
            return False
        return hmac.compare_digest(pwv.encode("ascii"), cfg.pwv.encode("ascii"))
    except Exception:
        return False


# ---------------------------------------------------------------- cookies


def parse_cookies(header: str | None) -> dict[str, str]:
    out: dict[str, str] = {}
    if not header:
        return out
    for part in header.split(";"):
        name, sep, value = part.strip().partition("=")
        if sep and name and name not in out:
            out[name] = value.strip().strip('"')
    return out


def _secure_flag() -> bool:
    # The dev server sets EMBROIDERY_INSECURE_COOKIE=1 so Safari keeps the cookie on
    # http://localhost. It is ignored on Vercel, where the VERCEL env var is set.
    if os.environ.get("VERCEL"):
        return True
    return os.environ.get("EMBROIDERY_INSECURE_COOKIE") != "1"


def session_cookie(token: str) -> str:
    attrs = [f"{COOKIE_NAME}={token}", "HttpOnly"]
    if _secure_flag():
        attrs.append("Secure")
    attrs += ["SameSite=Lax", f"Max-Age={SESSION_SECONDS}", "Path=/"]
    return "; ".join(attrs)


# ---------------------------------------------------------------- checks


def check_password_or_fail(cfg: AuthConfig, password: str, client_ip: str) -> None:
    """Verify a typed password (login form or Bearer header), with throttling."""
    throttle.check_allowed(client_ip)
    ok = len(password) <= MAX_PASSWORD_LEN and verify_password(password, cfg.password_hash)
    if not ok:
        throttle.record_failure(client_ip)
        throttle.failure_delay()
        raise ApiError(401, "auth_required", detail="Wrong password.")


def require_auth(headers: dict[str, str], client_ip: str) -> None:
    """Accept `Authorization: Bearer <password>` or a valid emb_session cookie."""
    cfg = load_config()
    authz = headers.get("authorization", "")
    if authz:
        scheme, _, cred = authz.partition(" ")
        if scheme.lower() == "bearer" and cred.strip():
            check_password_or_fail(cfg, cred.strip(), client_ip)
            return
    token = parse_cookies(headers.get("cookie")).get(COOKIE_NAME)
    if token and verify_token(cfg, token):
        return
    raise ApiError(401, "auth_required")
