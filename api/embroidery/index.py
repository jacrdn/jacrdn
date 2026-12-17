"""Vercel Python function for the Embroidery Studio API.

Served at /api/embroidery. vercel.json rewrites /api/embroidery/<route> here,
so this one function handles every endpoint in docs/embroidery/CONTRACT.md.

Vercel finds the entrypoint by looking for a top-level `app` in this file and
treats a callable with two parameters (environ, start_response) as WSGI.
`app` is a plain `def` here, not an import, so that static detection finds it.
"""

import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from _embroidery_api.app import app as _wsgi_app  # noqa: E402


def app(environ, start_response):
    return _wsgi_app(environ, start_response)
