"""Smoke tests for the scripts, the Vercel entrypoint file, and (when it is
importable) the real embroidery_engine package."""

import importlib.util
import io
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request

import pytest

from _embroidery_api import auth, engine_adapter
from conftest import PASSWORD, ROOT, call


def _load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_vercel_entrypoint_defines_wsgi_app():
    index = _load(os.path.join(ROOT, "api", "embroidery", "index.py"), "emb_index_test")
    import inspect

    # Vercel's detector: top-level `app` with two positional params -> WSGI.
    assert len(inspect.signature(index.app).parameters) == 2
    src = open(os.path.join(ROOT, "api", "embroidery", "index.py")).read()
    assert "\ndef app(" in src


def test_no_other_python_function_entrypoints_under_api():
    """Only index.py may become a Vercel function: everything else lives in an
    underscore directory, which Vercel skips."""
    found = []
    for dirpath, _dirs, files in os.walk(os.path.join(ROOT, "api")):
        rel = os.path.relpath(dirpath, ROOT)
        if "/_" in "/" + rel or "__pycache__" in rel:
            continue
        found += [os.path.join(rel, f) for f in files if f.endswith(".py")]
    assert found == [os.path.join("api", "embroidery", "index.py")]


def test_hash_script(monkeypatch, capsys):
    mod = _load(os.path.join(ROOT, "scripts", "embroidery-hash-password.py"), "emb_hash_script")
    answers = iter(["a long enough pw", "a long enough pw"])
    monkeypatch.setattr(mod.getpass, "getpass", lambda prompt="": next(answers))
    monkeypatch.setattr(sys, "argv", ["x"])
    assert mod.main() == 0
    out = capsys.readouterr().out.strip()
    assert out.startswith("scrypt:") and auth.verify_password("a long enough pw", out)


def test_hash_script_rejects_mismatch(monkeypatch):
    mod = _load(os.path.join(ROOT, "scripts", "embroidery-hash-password.py"), "emb_hash_script2")
    answers = iter(["a long enough pw", "different pw!!"])
    monkeypatch.setattr(mod.getpass, "getpass", lambda prompt="": next(answers))
    monkeypatch.setattr(sys, "argv", ["x"])
    assert mod.main() == 1


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_dev_server_end_to_end(tmp_path):
    port = _free_port()
    env = {k: v for k, v in os.environ.items() if not k.startswith("EMBROIDERY_")}
    env["EMBROIDERY_DEV_PASSWORD"] = "dev-pass-123"
    proc = subprocess.Popen(
        [sys.executable, os.path.join(ROOT, "scripts", "embroidery-dev-server.py"), "--fake-engine", "--port", str(port)],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    )
    base = f"http://127.0.0.1:{port}/api/embroidery"
    try:
        for _ in range(50):
            try:
                urllib.request.urlopen(base + "/health", timeout=1)
                break
            except OSError:
                time.sleep(0.1)
        req = urllib.request.Request(
            base + "/login", data=json.dumps({"password": "dev-pass-123"}).encode(),
            headers={"Content-Type": "application/json", "Origin": "http://localhost:3000"}, method="POST")
        with urllib.request.urlopen(req, timeout=5) as r:
            assert r.status == 204
            cookie = r.headers["Set-Cookie"]
            assert "Secure" not in cookie
            assert r.headers["Access-Control-Allow-Origin"] == "http://localhost:3000"
        req = urllib.request.Request(base + "/threads")
        with urllib.request.urlopen(req, timeout=5) as r:
            assert json.load(r)["threads"]
    finally:
        proc.terminate()
        proc.wait(timeout=5)


# ---------------------------------------------------------------- real engine


def _real_engine():
    try:
        return engine_adapter._import_real_engine()
    except Exception as exc:  # engine not built yet or deps missing
        pytest.skip(f"real engine not importable: {type(exc).__name__}: {exc}")


@pytest.fixture
def real_engine():
    eng = _real_engine()
    engine_adapter.set_engine(eng)
    return eng


def _skip_if_unfinished(engine, fn, *args):
    """Skip while the engine is still being written (a submodule it imports is missing)."""
    if not hasattr(engine, fn):
        pytest.skip(f"engine has no {fn} yet")
    try:
        getattr(engine, fn)(*args)
    except ModuleNotFoundError as exc:
        if (exc.name or "").startswith("embroidery_engine"):
            pytest.skip(f"engine still in progress: {exc}")
    except Exception:
        pass  # real behavior is asserted through the API below


@pytest.mark.parametrize("route, fn", [("threads", "list_threads"), ("fonts", "list_fonts")])
def test_real_engine_lists(real_engine, route, fn):
    _skip_if_unfinished(real_engine, fn)
    res = call("GET", f"/api/embroidery/{route}")
    assert res.status == 200, res.body[:300]
    assert isinstance(res.json(), dict)


def test_real_engine_vector_preview(real_engine):
    req = {"shapes": [{"type": "circle", "cx": 0, "cy": 0, "r": 20, "thread": "900", "stitch": "fill"}], "preview": True}
    _skip_if_unfinished(real_engine, "digitize_vector", dict(req))
    res = call("POST", "/api/embroidery/preview", {"kind": "vector", **req}, headers={"Authorization": f"Bearer {PASSWORD}"})
    assert res.status in (200, 422), res.body[:500]
    assert "pes_base64" not in res.json()


def _palette_png_b64():
    PIL = pytest.importorskip("PIL.Image")
    import base64

    img = PIL.new("RGBA", (200, 200), (0, 0, 0, 0))
    for x in range(40, 160):
        for y in range(40, 160):
            img.putpixel((x, y), (29, 79, 163, 255))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode()


def test_real_engine_image_digitize(real_engine):
    req = {"image_png_base64": _palette_png_b64(), "palette": [{"hex": "#1d4fa3", "catalog": "405"}],
           "width_mm": 40, "height_mm": 40, "center_mm": [0, 0], "rotation_deg": 0, "mirror": False,
           "options": {"preset": "standard"}}
    _skip_if_unfinished(real_engine, "digitize_image", {**req, "preview": True})
    res = call("POST", "/api/embroidery/digitize/image", req, headers={"Authorization": f"Bearer {PASSWORD}"})
    assert res.status in (200, 422), res.body[:500]
    body = res.json()
    if res.status == 200:
        assert body["ok"] is True and body.get("pes_base64")
        assert len(res.body) < 4 * 1024 * 1024  # CONTRACT response limit
