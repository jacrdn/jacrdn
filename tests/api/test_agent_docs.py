"""Checks for the agent-facing docs: public/embroidery/agents.txt,
public/embroidery/openapi.json and public/llms.txt.

- Every JSON request body in agents.txt (the `<<'JSON'` heredocs) parses and
  validates against the request schema in openapi.json for the endpoint its
  curl command calls. The engine has no exported validator, so openapi.json is
  the reference. A small JSON Schema subset validator (below) keeps this
  stdlib-only.
- Thread numbers exist in brother-threads.json and designs fit the hoop.
- When the real engine is importable, every example also goes through the API
  /preview with the real engine and must digitize without errors.
- data-agent names and window.embroidery methods in agents.txt exist in the UI source.
"""

from __future__ import annotations

import json
import math
import os
import re

import pytest

from _embroidery_api import engine_adapter
from _embroidery_api.app import ROUTES
from conftest import PASSWORD, ROOT, call

AGENTS = os.path.join(ROOT, "public", "embroidery", "agents.txt")
OPENAPI = os.path.join(ROOT, "public", "embroidery", "openapi.json")
THREADS = os.path.join(ROOT, "public", "embroidery", "brother-threads.json")
LLMS = os.path.join(ROOT, "public", "llms.txt")

AGENTS_TEXT = open(AGENTS, encoding="utf-8").read()
SPEC = json.load(open(OPENAPI, encoding="utf-8"))
CATALOGS = {t["catalog"] for t in json.load(open(THREADS, encoding="utf-8"))["threads"]}


# ---------------------------------------------------------------- mini JSON Schema validator


def _resolve(schema):
    while "$ref" in schema:
        name = schema["$ref"].rsplit("/", 1)[1]
        schema = SPEC["components"]["schemas"][name]
    return schema


_TYPES = {
    "object": dict, "array": list, "string": str, "boolean": bool,
    "number": (int, float), "integer": int, "null": type(None),
}


def errors(value, schema, path="$"):
    """Return a list of error strings (empty when valid). Supports the subset
    of JSON Schema used in openapi.json."""
    schema = _resolve(schema)
    out = []
    t = schema.get("type")
    if t:
        types = t if isinstance(t, list) else [t]
        ok = any(isinstance(value, _TYPES[x]) and not (x in ("number", "integer") and isinstance(value, bool))
                 for x in types)
        if not ok:
            return [f"{path}: expected {t}, got {type(value).__name__}"]
    if "const" in schema and value != schema["const"]:
        out.append(f"{path}: expected {schema['const']!r}")
    if "enum" in schema and value not in schema["enum"]:
        out.append(f"{path}: {value!r} not in {schema['enum']}")
    if isinstance(value, str):
        if "pattern" in schema and not re.search(schema["pattern"], value):
            out.append(f"{path}: {value!r} doesn't match {schema['pattern']}")
        if len(value) < schema.get("minLength", 0):
            out.append(f"{path}: too short")
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            out.append(f"{path}: too long")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "exclusiveMinimum" in schema and not value > schema["exclusiveMinimum"]:
            out.append(f"{path}: must be > {schema['exclusiveMinimum']}")
        if "minimum" in schema and value < schema["minimum"]:
            out.append(f"{path}: must be >= {schema['minimum']}")
    if isinstance(value, list):
        if len(value) < schema.get("minItems", 0):
            out.append(f"{path}: needs at least {schema['minItems']} items")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            out.append(f"{path}: at most {schema['maxItems']} items")
        if "items" in schema:
            for i, v in enumerate(value):
                out += errors(v, schema["items"], f"{path}[{i}]")
    if isinstance(value, dict):
        for k in schema.get("required", []):
            if k not in value:
                out.append(f"{path}: missing {k!r}")
        props = schema.get("properties", {})
        for k, v in value.items():
            if k in props:
                out += errors(v, props[k], f"{path}.{k}")
            elif schema.get("additionalProperties") is False:
                out.append(f"{path}: unexpected property {k!r}")
    for sub in schema.get("allOf", []):
        out += errors(value, sub, path)
    if "anyOf" in schema and not any(not errors(value, s, path) for s in schema["anyOf"]):
        out.append(f"{path}: matches none of anyOf")
    if "oneOf" in schema:
        n = sum(1 for s in schema["oneOf"] if not errors(value, s, path))
        if n != 1:
            out.append(f"{path}: matches {n} of oneOf (needs exactly 1)")
    return out


def request_schema(endpoint: str):
    return SPEC["paths"][endpoint]["post"]["requestBody"]["content"]["application/json"]["schema"]


# ---------------------------------------------------------------- extract examples


def json_examples():
    """[(endpoint, line_no, body_dict)] for every `<<'JSON'` heredoc in agents.txt."""
    lines = AGENTS_TEXT.splitlines()
    found = []
    i = 0
    while i < len(lines):
        if lines[i].rstrip().endswith("<<'JSON' > preview.json") or "<<'JSON'" in lines[i]:
            endpoint = None
            for back in range(i, max(i - 5, -1), -1):
                m = re.search(r'"\$API(/[a-z/]+)"', lines[back])
                if m:
                    endpoint = m.group(1)
                    break
            j = i + 1
            body = []
            while lines[j].strip() != "JSON":
                body.append(lines[j])
                j += 1
            found.append((endpoint, i + 1, "\n".join(body)))
            i = j
        i += 1
    return found


EXAMPLES = json_examples()
EXAMPLE_IDS = [f"line{ln}:{ep}" for ep, ln, _ in EXAMPLES]


def test_found_all_examples():
    endpoints = [ep for ep, _, _ in EXAMPLES]
    assert endpoints.count("/preview") >= 4  # quick preview + snowflake, monogram, paw
    assert "/digitize/vector" in endpoints and "/text" in endpoints
    assert all(ep for ep in endpoints), "every heredoc must follow a curl to $API/..."


@pytest.mark.parametrize("endpoint, line, raw", EXAMPLES, ids=EXAMPLE_IDS)
def test_example_is_valid_json_and_matches_schema(endpoint, line, raw):
    body = json.loads(raw)
    assert endpoint in SPEC["paths"], endpoint
    problems = errors(body, request_schema(endpoint))
    assert not problems, f"agents.txt line {line}: {problems}"


def _shapes(body):
    return body.get("shapes") or ([dict(body, type="text")] if "text" in body else [])


def _extent(shape):
    """Rough max |coordinate| of a shape, in mm."""
    t = shape["type"]
    if t == "circle":
        return max(abs(shape.get("cx", 0)), abs(shape.get("cy", 0))) + shape["r"] + shape.get("width", 0) / 2
    if t in ("line", "polyline", "polygon"):
        return max(max(abs(x), abs(y)) for x, y in shape["points"]) + shape.get("width", 0) / 2
    if t == "path":
        return max(abs(float(n)) for n in re.findall(r"-?\d+(?:\.\d+)?", shape["d"]))
    if t == "text":
        return max(abs(shape.get("x", 0)), abs(shape.get("y", 0))) + shape["height"]
    return 0


@pytest.mark.parametrize("endpoint, line, raw", EXAMPLES, ids=EXAMPLE_IDS)
def test_example_threads_exist_and_fit_hoop(endpoint, line, raw):
    body = json.loads(raw)
    for sh in _shapes(body):
        if "thread" in sh:
            assert sh["thread"] in CATALOGS, f"line {line}: unknown thread {sh['thread']}"
        assert _extent(sh) <= 50, f"line {line}: {sh['type']} reaches beyond 50 mm from center"


def test_image_example_palette_threads_exist():
    m = re.search(r'"palette": (\[.*?\]),\n', AGENTS_TEXT)
    palette = json.loads(m.group(1))
    assert palette and all(p["catalog"] in CATALOGS for p in palette)


def test_snowflake_arms_are_rotations():
    body = next(json.loads(raw) for ep, _, raw in EXAMPLES if '"019"' in raw)
    arms = [s for s in body["shapes"] if s["type"] == "line"]
    assert len(arms) == 6
    for k, arm in enumerate(arms):
        a = math.radians(60 * k)
        for (x, y), r in zip(arm["points"], (6, 42)):
            assert abs(x - r * math.cos(a)) < 0.06 and abs(y - r * math.sin(a)) < 0.06


# ---------------------------------------------------------------- schema sanity (validator actually rejects)


@pytest.mark.parametrize("bad", [
    {"shapes": [{"type": "circle", "r": 10}]},                                  # no thread/hex
    {"shapes": [{"type": "hexagon", "thread": "900"}]},                         # unknown type
    {"shapes": [{"type": "circle", "r": -1, "thread": "900"}]},                 # bad radius
    {"shapes": [{"type": "circle", "r": 5, "thread": "900", "stich": "fill"}]}, # typo'd key
    {"shapes": [{"type": "polygon", "points": [[0, 0], [1, 1]], "thread": "900"}]},
    {"shapes": [{"type": "line", "points": [[0, 0, 0], [1, 1]], "thread": "900"}]},
    {"shapes": [{"type": "circle", "r": 5, "thread": "900", "stitch": "zigzag"}]},
    {"shapes": []},
    {"svg": "<svg/>", "shapes": [{"type": "circle", "r": 5, "thread": "900"}]},
    {},
])
def test_schema_rejects_bad_vector_requests(bad):
    assert errors(bad, request_schema("/digitize/vector"))


def test_schema_preview_needs_kind():
    ok = {"kind": "vector", "shapes": [{"type": "circle", "r": 5, "thread": "900"}]}
    assert not errors(ok, request_schema("/preview"))
    assert errors({k: v for k, v in ok.items() if k != "kind"}, request_schema("/preview"))
    assert errors(dict(ok, kind="photo"), request_schema("/preview"))


def test_openapi_paths_match_api_routes():
    assert {p.lstrip("/") for p in SPEC["paths"]} == set(ROUTES)
    for route, methods in ROUTES.items():
        assert set(m.lower() for m in methods) == set(SPEC["paths"]["/" + route]), route


def test_openapi_basics():
    assert SPEC["openapi"].startswith("3.1")
    assert SPEC["servers"][0]["url"] == "https://jacrdn.com/api/embroidery"
    codes = set(SPEC["components"]["schemas"]["Error"]["properties"]["error"]["enum"])
    for code in ("bad_request", "auth_required", "cannot_digitize", "too_many_attempts", "too_large"):
        assert code in codes
    for ref in re.findall(r'"\$ref": "#/components/schemas/(\w+)"', json.dumps(SPEC)):
        assert ref in SPEC["components"]["schemas"], ref


def test_llms_txt_points_to_agents_txt():
    text = open(LLMS, encoding="utf-8").read()
    assert "https://jacrdn.com/embroidery/agents.txt" in text
    assert len(text) < 2000


# ---------------------------------------------------------------- UI names in agents.txt exist


def _ui_source():
    files = []
    for base in ("src/embroidery", "src/app/embroidery"):
        for dirpath, _d, names in os.walk(os.path.join(ROOT, base)):
            files += [os.path.join(dirpath, n) for n in names if n.endswith((".ts", ".tsx"))]
    if not files:
        pytest.skip("UI source not present")
    return "\n".join(open(f, encoding="utf-8").read() for f in files)


def test_data_agent_names_exist_in_ui():
    src = _ui_source()
    literal = set(re.findall(r'data-agent="([^"]+)"', src))
    # Template names like data-agent={`swatch-${i}`} become regexes: ^swatch-[^ ]+$
    patterns = [re.compile("^" + re.sub(r"\$\{[^}]*\}", "[^ ]+", t) + "$")
                for t in re.findall(r"data-agent=\{`([^`]+)`\}", src)]
    section = AGENTS_TEXT[AGENTS_TEXT.index("  Whole page:"):AGENTS_TEXT.index("10. SUMMARY CHECKLIST")]
    names = set()
    for line in section.splitlines():
        line = re.sub(r"^\s*[A-Za-z ]+:\s+", " ", line) if re.match(r"^\s*[A-Z][a-z ]+:\s{2,}", line) else line
        line = re.sub(r"\([^)]*\)", "", line)
        for tok in re.split(r"[,\s]+", line):
            if re.fullmatch(r"[a-z][a-z0-9-]*(?:<[a-z]+>)?", tok) and "-" in tok or tok in literal:
                names.add(tok)
    assert len(names) > 60
    missing = []
    for n in names:
        if n in literal:
            continue
        probe = n.replace("<i>", "0").replace("<catalog>", "900").replace("<step>", "edit")
        if probe in literal or any(p.match(probe) for p in patterns):
            continue
        missing.append(n)
    assert not missing, f"agents.txt names not found in the UI: {sorted(missing)}"


def test_window_embroidery_methods_exist_in_ui():
    src = _ui_source()
    section = AGENTS_TEXT[AGENTS_TEXT.index("Option 1: JavaScript"):AGENTS_TEXT.index("Option 2: clicking")]
    methods = set(re.findall(r"^\s{2}([a-zA-Z]+)\(", section, re.M)) | {"undo", "redo"}
    assert {"loadImage", "convert", "downloadPES", "getState", "setSize"} <= methods
    for m in methods:
        assert re.search(rf"\b{m}(?:\s*\(|\s*:)", src), f"window.embroidery.{m} not found in UI source"
    assert "(window as unknown as { embroidery: typeof api }).embroidery = api" in src


# ---------------------------------------------------------------- real engine accepts every example


@pytest.fixture
def real_engine():
    try:
        eng = engine_adapter._import_real_engine()
        eng.digitize_vector  # noqa: B018
    except Exception as exc:
        pytest.skip(f"real engine not available: {type(exc).__name__}: {exc}")
    engine_adapter.set_engine(eng)
    return eng


@pytest.mark.parametrize("endpoint, line, raw", EXAMPLES, ids=EXAMPLE_IDS)
def test_example_digitizes_with_real_engine(real_engine, endpoint, line, raw):
    body = json.loads(raw)
    if endpoint != "/preview":
        kind = {"/digitize/vector": "vector", "/text": "text"}[endpoint]
        body = {"kind": kind, **body}
    res = call("POST", "/api/embroidery/preview", body, headers={"Authorization": f"Bearer {PASSWORD}"})
    assert res.status == 200, f"agents.txt line {line}: {res.body[:400]!r}"
    out = res.json()
    rep = out["report"]
    assert out["ok"] is True and not rep["errors"], rep
    assert rep["width_mm"] <= 100 and rep["height_mm"] <= 100
    assert not [w for w in rep["warnings"] if w["code"] in ("TOO_SMALL_DETAIL", "TEXT_TOO_SMALL", "OUT_OF_HOOP")], rep["warnings"]
