#!/usr/bin/env python3
"""Run the Embroidery Studio API locally on http://localhost:3001.

It serves the same WSGI app Vercel runs (api/embroidery/index.py), at the
same paths (/api/embroidery/<route>), with the standard library only.

    python3 scripts/embroidery-dev-server.py               # real engine (needs its deps)
    python3 scripts/embroidery-dev-server.py --fake-engine # placeholder results, no deps

Then run the site with `npm run dev` and
NEXT_PUBLIC_EMBROIDERY_API_BASE=http://localhost:3001/api/embroidery
(for example in .env.local). See docs/embroidery/HOSTING.md, "Local development".

Dev defaults (only when the env var isn't already set):
  EMBROIDERY_ALLOWED_ORIGINS  http://localhost:3000,http://127.0.0.1:3000
  EMBROIDERY_INSECURE_COOKIE  1   (drops `Secure` so Safari keeps the cookie on http)
  EMBROIDERY_SESSION_SECRET   random per run (so sessions reset on restart)
  EMBROIDERY_PASSWORD_HASH    hash of $EMBROIDERY_DEV_PASSWORD, or of "embroidery-dev"
"""

import argparse
import importlib.util
import os
import secrets
import sys
from socketserver import ThreadingMixIn
from wsgiref.simple_server import WSGIRequestHandler, WSGIServer, make_server

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INDEX = os.path.join(ROOT, "api", "embroidery", "index.py")
DEFAULT_DEV_PASSWORD = "embroidery-dev"


class ThreadingWSGIServer(ThreadingMixIn, WSGIServer):
    daemon_threads = True


class QuietHandler(WSGIRequestHandler):
    def log_request(self, code="-", size="-"):
        # The app logs route/status/timing itself; skip wsgiref's duplicate line
        # (which would include the query string).
        pass


def load_app():
    spec = importlib.util.spec_from_file_location("embroidery_api_index", INDEX)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.app


def configure_env(fake_engine: bool) -> None:
    os.environ.pop("VERCEL", None)  # never pretend to be on Vercel locally
    os.environ.setdefault("EMBROIDERY_ALLOWED_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000")
    os.environ.setdefault("EMBROIDERY_INSECURE_COOKIE", "1")
    os.environ.setdefault("EMBROIDERY_SESSION_SECRET", secrets.token_urlsafe(48))
    if fake_engine:
        os.environ["EMBROIDERY_FAKE_ENGINE"] = "1"
    if not os.environ.get("EMBROIDERY_PASSWORD_HASH"):
        sys.path.insert(0, os.path.dirname(INDEX))
        from _embroidery_api import auth

        dev_pw = os.environ.get("EMBROIDERY_DEV_PASSWORD")
        os.environ["EMBROIDERY_PASSWORD_HASH"] = auth.hash_password(dev_pw or DEFAULT_DEV_PASSWORD)
        if dev_pw:
            print("Dev password: the value of EMBROIDERY_DEV_PASSWORD")
        else:
            print(f'Dev password: "{DEFAULT_DEV_PASSWORD}" (set EMBROIDERY_DEV_PASSWORD to change it)')


def main() -> int:
    parser = argparse.ArgumentParser(description="Embroidery Studio API dev server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=3001)
    parser.add_argument("--fake-engine", action="store_true", help="use placeholder results instead of the real engine")
    args = parser.parse_args()

    configure_env(args.fake_engine)
    app = load_app()
    with make_server(args.host, args.port, app, server_class=ThreadingWSGIServer, handler_class=QuietHandler) as httpd:
        engine = "fake engine" if args.fake_engine else "real engine"
        print(f"Embroidery API ({engine}) on http://{args.host}:{args.port}/api/embroidery/health")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
