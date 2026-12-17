# Embroidery Studio: hosting the API on Vercel

Research date: 2026-12-16. The sources are Vercel's docs (pages last updated Jun–Aug 2026),
the source of Vercel's Python builder (`vercel/vercel`, `main` branch), the linked project's
settings, and a local `vercel build` (CLI 69.4.0). Links are at the end.

**The Vercel project:** "jacrdn" in team "jacrdn's projects", on the **Hobby** plan. Domains
jacrdn.com and 9xbetter.com. Framework preset Next.js, root directory `.`, Node 24.x,
production branch `main`, GitHub repo `jacrdn/jacrdn`. It was created on 2026-03-16, after
2025-04-23, so Fluid compute is on by default. No environment variables were set as of
2026-12-16. (Source: `vercel project inspect`, `vercel env ls`.)

## Recommendation

**Put the Python API in the same Vercel project as the site, as a file-based function
in the root `api/` directory.** The site keeps the Next.js preset and `output: "export"`.
`next.config.mjs` and the project settings stay as they are. One small `vercel.json` adds a
rewrite and a bundle exclude list. The rewrite only matches `/api/embroidery/*`, so the
static site's routing is unchanged.

- **One function, `api/embroidery/index.py`, serves every endpoint** (a WSGI `app`). A
  `vercel.json` rewrite sends `/api/embroidery/<route>` to it as `?route=<route>`. With
  one function there's a single bundle, one set of cold starts, and one warm instance for
  all routes. Eight separate functions would each carry the full engine dependency set,
  because Vercel doesn't tree-shake Python.
- **Keep the bundle under 200 MB.** Vercel ships at most 225 MB inside a normal
  function. With the engine's pinned deps (no opencv, scipy or scikit-image) the bundle
  measures **138 MB**, so no beta flag is needed. The first, unpinned deps came to
  ~463 MB. If a future build goes over, the fallback is
  `VERCEL_SUPPORT_LARGE_FUNCTIONS=1` (large functions, beta, up to 5 GB). See
  [Verified with a local build](#verified-with-a-local-vercel-build).
- **A local `vercel build` already passes:** the static export and the Python function
  build together, and the rewrite lands after the filesystem routes. What's left is a
  real Preview deploy and the smoke test in
  [Verify on the first preview deploy](#verify-on-the-first-preview-deploy), to check
  runtime behavior (cold start, engine import, cookies).
- **If the smoke test fails,** use [Fallback A](#fallbacks) (one small file per route, no
  rewrite). If that also fails, use Fallback B (a separate Vercel project, proxied from
  jacrdn.com).

## Findings

### 1. Does root `api/*.py` work next to a Next.js app with `output: "export"`?

Yes, with conditions.

- Vercel still supports file-based Python functions in `/api`. "Each `.py` file inside
  `/api` becomes a separate Vercel Function … served at its file path," *unless a Python
  framework preset is detected*. A Python preset (FastAPI/Flask/Django) takes over all
  requests. [api-directory]
  This project's preset is **Next.js**, so that rule doesn't apply. **Don't add flask,
  fastapi or django to `requirements.txt`**, so nothing ever detects one.
- The docs now call `/api` support the path for "existing projects". For a Python backend
  next to another framework, they point new work to **Services**. jacrdn.com is an existing
  project. [python] [api-directory]
- Builder source (`packages/fs-detectors/src/detect-builders.ts`): `api/**/*.py` is built
  with `@vercel/python` unless the framework lists it in `ignoreRuntimes`. In
  `packages/frameworks/src/frameworks.ts`, only remix, react-router, redwoodjs, fastapi,
  flask, django, storybook and the `python` preset set `ignoreRuntimes`. **Next.js
  doesn't**, so Python `/api` functions are built alongside a Next.js app.
- The same file skips any path containing `/_` (`if (fileName.includes('/_')) return null`).
  It also only makes a `.py` file a function if it defines a top-level `app`,
  `application` or `handler`. That's why shared code lives in
  `api/embroidery/_embroidery_api/` and tests live outside `api/`.
- **Static export:** nothing in the docs says `output: "export"` disables `/api` functions,
  and a local `vercel build` confirms it. The static export lands in `.vercel/output/static`
  and the function in `.vercel/output/functions/api/embroidery/index.func` (python3.12,
  maxDuration 300).
- Next.js rewrites (`next.config` `rewrites()`) don't work with static export, so the
  rewrite goes in `vercel.json`. Vercel's rewrite docs show the same pattern (a
  `vercel.json` rewrite to an `/api/...` function) and note that named params become query
  params. [rewrites]

### 2. Is `vercel.json` needed? `functions`, `builds` or Services?

- **`functions`: yes, for bundle size.** `@vercel/python` bundles *every file in the
  repo*, minus a fixed exclude list: `.git`, `**/node_modules`, `**/.next`, `**/public`,
  `**/.venv`, `**/venv`, `**/__pycache__`, lockfiles. ("By default, Python Vercel
  Functions include all files from your project that are reachable at build time. There
  is no automatic tree-shaking for Python." [python]; `packFunctionBundle()`
  `predefinedExcludes` in `packages/python/src/index.ts`.) The static export's `out/`,
  `src/`, `docs/` and the tests would otherwise ride along. `excludeFiles` in `functions`
  drops them. [api-directory] [vercel-json]
- **`rewrites`: yes**, for the single-function routing above.
- **`builds`: no.** It's legacy and can't be combined with `functions`. [vercel-json]
- **Services: no, not now.** Services is **Beta**. It requires each service to have its
  own `root` folder. In services mode, `framework`, `outputDirectory`, `buildCommand` and
  `functions` must move into each service. That would restructure the existing site's
  build. (`experimentalServices` is rejected for projects created after 2026-07-06.)
  [services] [services-config] [services-experimental]
- **Memory can't be set in `vercel.json`** with Fluid compute. On Hobby it's always 2 GB /
  1 vCPU. [memory]

### 3. Runtime facts

| Item | Value | Source |
|---|---|---|
| Python versions | 3.12 (default), 3.13, 3.14, 3.15. Pinned to **3.12** by the root `.python-version`; the default "will change in the future" (build log). | [python-version] |
| Dependencies | `requirements.txt`, `pyproject.toml` (+`uv.lock`) or `Pipfile.lock`. The builder looks from the entrypoint's directory up to the repo root, so the **root `requirements.txt`** applies. | [python]; `discoverPackage({entrypointDir, rootDir})` in `install.ts` |
| Handler styles | `app` (ASGI/WSGI), `application` (WSGI), or `handler` (a `BaseHTTPRequestHandler` subclass). A plain `def app(environ, start_response)` is detected as WSGI (two positional params). | [api-directory]; `detect_app_type()` in `vercel_runtime/resolver.py` |
| Working directory | Repo root ("not the directory containing the file") | [python] |
| Bundle size | Docs: **500 MB uncompressed for Python** (250 MB for others). In the builder: up to **225 MB** is bundled normally. Above that, packages are installed into `/tmp` on each cold start (450 MB budget), unless **large functions** (beta, up to 5 GB) are on. Turn those on with `VERCEL_SUPPORT_LARGE_FUNCTIONS=1`; existing projects must opt in. They need Fluid compute. **Target: under 200 MB, no flag.** | [limits]; `dependency-externalizer.ts` |
| `includeFiles` / `excludeFiles` | Supported for Python functions in `vercel.json` (not for Next.js routes). `includeFiles` is added *after* the default excludes, so it can bring back a file from `public/`. | [vercel-json]; `initialFiles` in `index.ts` |
| Max duration | Fluid compute, Hobby: **300 s default and maximum**. Pro: 300 s default, up to 800 s. | [duration] |
| Memory / CPU | Hobby: **2 GB / 1 vCPU, fixed**. Pro: 2 GB default, 4 GB / 2 vCPU optional. | [memory] |
| Fluid compute | Default for projects since 2025-04-23. One instance can serve several requests at once (Python included). | [fluid] |
| **Request body** | **4.5 MB** by default. 20 MiB is a beta that needs Fluid **and** the 4 GB "Performance" memory, which is Pro only. Over the limit, Vercel returns `413 FUNCTION_PAYLOAD_TOO_LARGE` before our code runs. | [limits] |
| **Response body** | **4.5 MB** unless streamed. Over the limit, Vercel returns `500 FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE`. | [limits] |
| Hobby allowance | 4 active-CPU hours, 360 GB-hours of provisioned memory, 1M invocations a month. Over the limit, usage pauses (30 days), no charge. | [hobby] |
| WAF rate limit on Hobby | 1 rate-limit rule per project (of 3 custom rules). Keys: IP or JA4. Fixed window from 10 s to 10 min. 1M allowed requests included. | [rate-limit] |

Cost check: at about 10 s of CPU per conversion, 4 CPU-hours is about 1,400 conversions a
month. That's far above family use.

### 4. Does static export break any of this?

Not according to the docs or the builder source. Two things to know:

1. There's no `next dev` rewrite to the Python API in development (static export). The UI
   reads `NEXT_PUBLIC_EMBROIDERY_API_BASE` instead (see [Local development](#local-development)).
2. Next.js's own `rewrites()`/`headers()` don't apply with export. Anything the API needs
   from routing has to be in `vercel.json`.

## Verified with a local `vercel build`

I ran `vercel build --yes` (CLI 69.4.0) in a scratch copy of the repo: the committed site,
plus `api/`, `engine/`, `vercel.json`, `requirements.txt` and `.python-version`. It was a
copy so the build wouldn't touch the working tree other agents were using.

**Current build (2026-12-17, pinned engine deps from `engine/requirements.txt`):**

- Status ok, with **no large functions** and no `VERCEL_SUPPORT_LARGE_FUNCTIONS`. The log
  says "Using Python 3.12 from .python-version" and "Installing required dependencies from
  requirements.txt"; there is no "exceeds the standard size limit" line.
- **Bundle: 138.4 MB** of Linux x86_64 wheels plus bytecode, against the 225 MB limit:

  | Package | Size |
  |---|---|
  | numpy (+ `.libs`) | 59.7 MB |
  | networkx | 15.4 MB |
  | pillow (`PIL` + `.libs`) | 20.7 MB |
  | lxml | 11.7 MB |
  | engine/ (incl. vendored Ink/Stitch + inkex) | 11.2 MB |
  | shapely (+ `.libs`) | 8.7 MB |
  | trimesh | 3.9 MB |
  | vercel_runtime | 3.6 MB |
  | everything else | < 2 MB each |

- Function config: `python3.12`, `x86_64`, `maxDuration: 300`. The static export is
  unchanged.

**First build (2026-12-16, placeholder deps with opencv/scipy/scikit-image):**

- **Without large functions, the build fails:** `LAMBDA_SIZE_EXCEEDED: Total bundle size
  (255.02 MB) exceeds the maximum function size (225 MB) even after optimizing dependencies`.
  The bundle was "404.15 MB" before that optimization.
- **With `VERCEL_SUPPORT_LARGE_FUNCTIONS=1`, the build succeeds:** "Function
  `api/embroidery/index.py` exceeds the standard size limit; enabling large functions
  (beta)."
- **The Next.js static export is unchanged:** same 7 static pages, output in
  `.vercel/output/static`.
- **The function** is `api/embroidery/index.func` with `runtime: python3.12`,
  `architecture: x86_64` and `maxDuration: 300`. It contains `api/embroidery/**` and
  `engine/**`. There's nothing from `out/`, `src/`, `tests/`, `docs/`, `public/` or
  `node_modules`.
- **Bundle size: ~463 MB** of Linux wheels. The largest items:

  | Package | Size |
  |---|---|
  | opencv-python-headless (`cv2` + `.libs`) | 171 MB |
  | scipy (pulled in by scikit-image) | 132 MB |
  | numpy | 60 MB |
  | scikit-image | 30 MB |
  | pillow | 21 MB |
  | networkx | 15 MB |
  | engine/ (incl. vendored Ink/Stitch) | 9 MB |

  The decision was to drop opencv, scipy and scikit-image from the engine. The current
  build above measures 138 MB.
- **Routing** (`.vercel/output/config.json`): the rewrite sits *after*
  `{"handle":"filesystem"}`, as
  `^/api/embroidery(?:/(…))$ → /api/embroidery?route=$1` with `check: true`. Static files
  and pages win first, and the site's catch-all 404 comes later. The first attempt used
  `?route=:route+`, which compiled to `?route=$1%20` (a `+` in a query string means a
  space), so the destination now uses `:route`.
- **Gotchas for anyone running `vercel build` in the real repo:**
  - It needs uv 0.9.25 or newer on PATH. This machine has 0.7.6, so I used a newer uv
    from a scratch venv.
  - It **writes `pyproject.toml`, `uv.lock`, `.python-version` and `.vercel/output`**
    into the project directory. Delete them afterwards, or run it in a copy.
  - The builder warns that the default Python version "will change in the future". The
    root `.python-version` (`3.12`) pins it. It's in the repo now, so `vercel build` no
    longer needs to write one.

## What's in the repo

```
vercel.json                               functions (maxDuration, excludeFiles) + one rewrite
requirements.txt                          engine runtime deps, pinned (copy of engine/requirements.txt)
api/embroidery/index.py                   the only function: `def app(environ, start_response)`
api/embroidery/_embroidery_api/           shared code (underscore dir: not a function)
  app.py            routing, light validation, handlers
  auth.py           scrypt/PBKDF2 hashes, HMAC session tokens, cookie, auth check
  throttle.py       ~1 s failure delay + per-instance per-IP failure counter
  http.py           request/response, JSON, 4 MB body cap, same-origin CORS
  engine_adapter.py lazy engine import, error mapping, one engine call at a time
  fake_engine.py    stand-in engine for tests and `--fake-engine` dev mode
scripts/embroidery-hash-password.py       prints EMBROIDERY_PASSWORD_HASH
scripts/embroidery-dev-server.py          local server on :3001, same app
tests/api/                                pytest suite (fake engine; real engine when importable)
public/embroidery/agents.txt              instructions for AI agents (served at /embroidery/agents.txt)
public/embroidery/openapi.json            OpenAPI 3.1 description of the API
public/llms.txt                           one-file pointer to agents.txt
```

`vercel.json`:

```json
{
  "functions": {
    "api/embroidery/index.py": {
      "maxDuration": 300,
      "excludeFiles": "{out/**,src/**,docs/**,tests/**,scripts/**,engine/tests/**,engine/scripts/**,.github/**}"
    }
  },
  "rewrites": [
    { "source": "/api/embroidery/:route+", "destination": "/api/embroidery?route=:route" }
  ]
}
```

The router reads the route from the path (`/api/embroidery/digitize/image`) or from
`?route=`, so it works whichever path the platform passes after the rewrite.

**Licenses:** `engine/vendor/**` stays in the bundle in full, including its LICENSE,
NOTICE and font README/LICENSE files (GPL-3 / OFL attribution). That's why `*.md` isn't
excluded.

**Timing:** per the engine, the first call in a process spends about 1 s on imports and
warm-up, and typical images take 1–4 s. A pathological 1600 px, 8-color noise image took
88 s, well inside `maxDuration: 300` (the Hobby maximum).

**For the engine:** `public/**` is excluded from Python bundles by default. Data the
engine reads at runtime (thread table, fonts) must live under `engine/`, or be added with
`includeFiles`. The engine imports from `<root>/engine` or `<root>/engine/src`, which the
adapter puts on `sys.path`.

## API behavior

- **Auth:** every endpoint except `health`, `threads`, `fonts` and `login` needs a valid
  `emb_session` cookie or `Authorization: Bearer <password>`.
- **Login:** `POST /login {password}` returns 204 with
  `Set-Cookie: emb_session=<token>; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000; Path=/`.
- **Token:** `b64url({iat, exp, pwv}).b64url(HMAC-SHA256)`, valid for 1 year. `pwv` is the
  first 8 hex chars of sha256(password hash), so a new password logs every device out.
  So does a new session secret.
- **Forgiving password match:** before hashing and before every check (login form and
  Bearer), the password goes through `normalize_password(pw) = " ".join(pw.split()).casefold()`.
  Runs of whitespace become one space, the ends are trimmed, and case is ignored, so
  "Jane Doe", "jane  doe " and "JANE DOE" all match. The hash script applies its
  8-character minimum after normalization. Hashes made before this change don't match
  any more, so re-run the hash script.
- **Constant-time compares** for the password hash, the signature and `pwv`.
- **Missing or invalid env vars:** the API fails closed with `503 {"error":"not_configured"}`.
- **Failed password** (login or Bearer): a ~1 s delay. After 10 failures from one IP
  within 15 minutes, that IP gets `429 {"error":"too_many_attempts"}` with `Retry-After`.
  The counter is in memory, per instance, and resets on a cold start. **The WAF rule below
  is the real protection.**
- **CORS:** same-origin only. Requests with no `Origin` (curl, agents) are fine. A foreign
  `Origin` gets `403 {"error":"forbidden_origin"}`, which also blocks cross-site form or
  fetch CSRF. `EMBROIDERY_ALLOWED_ORIGINS` can list exact extra origins for local dev; `*`
  is ignored.
- **Caching:** `Cache-Control: no-store` on everything except `threads`/`fonts`
  (`public, max-age=300`). `X-Content-Type-Options: nosniff` on all responses.
- **Body limit:** 4 MB per CONTRACT (`MAX_BODY_BYTES` in `http.py`, override with
  `EMBROIDERY_MAX_BODY_BYTES`). It's checked from `Content-Length` before reading. Over
  the limit returns `413 {"error":"too_large","detail":"Request body is over 4 MB."}`.
  Bodies over Vercel's own 4.5 MB cap never reach the function; those get the platform's
  non-JSON `413 FUNCTION_PAYLOAD_TOO_LARGE`.
- **Response size:** CONTRACT keeps responses under 4 MB. The engine omits `dst_base64`
  unless `options.include_dst` is set, and keeps the preview PNG at most 1024 px. The API
  logs a warning when a response goes over 4 MB, but doesn't block it. Vercel's hard
  limit is 4.5 MB (`500 FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE`).
- **Logs:** method, route name, status and duration only. No headers, bodies, passwords,
  tokens or image data. Engine crashes log the exception type, a message cut to 300
  characters, and stack frames.

Status codes: `400 bad_request` (+`detail`), `401 auth_required`, `403 forbidden_origin`,
`404 not_found`, `405 method_not_allowed`, `413 too_large`, `422 cannot_digitize`
(+`report`), `429 too_many_attempts`, `500 engine_error` / `internal_error`,
`501 not_implemented` (the engine function doesn't exist yet), `503 not_configured` /
`engine_unavailable`.

## Setup steps for Jack

1. **Choose the password, and hash it locally:**
   ```
   python3 scripts/embroidery-hash-password.py
   ```
   Type it twice at the hidden prompt. It prints one line starting with `scrypt:`.
2. **Make a session secret:**
   ```
   python3 -c "import secrets; print(secrets.token_urlsafe(48))"
   ```
3. **Vercel → project → Settings → Environment Variables.** Add both, for Production and
   Preview, as **Sensitive**:

   | Name | Value |
   |---|---|
   | `EMBROIDERY_PASSWORD_HASH` | the `scrypt:…` line from step 1 |
   | `EMBROIDERY_SESSION_SECRET` | the string from step 2 (at least 32 characters) |

   **Fallback only:** if a build fails with `LAMBDA_SIZE_EXCEEDED`, add
   `VERCEL_SUPPORT_LARGE_FUNCTIONS` = `1`. It's not secret. It turns on large functions
   (beta, up to 5 GB), and the next deploy picks it up. Better still, trim the engine deps.

   Don't set `EMBROIDERY_INSECURE_COOKIE`, `EMBROIDERY_FAKE_ENGINE` or
   `EMBROIDERY_ALLOWED_ORIGINS` on Vercel. The first two are ignored there anyway.
4. **Check Settings → Functions:** Fluid compute should be on. This project was created on
   2026-03-16, so it should be on by default. The large-functions fallback needs it.
5. **Add the WAF rate-limit rule.** Hobby allows one rule:
   Firewall → Configure → + New Rule →
   - Name: `embroidery login`
   - If **Request Path** *Equals* `/api/embroidery/login`. Better: **Request Path** *Starts
     with* `/api/embroidery/`, which also covers Bearer guessing and engine abuse.
   - Then **Rate Limit**, Fixed Window, **60 s**, **20 requests**, key **IP**, action
     **Too Many Requests (429)**.
   - Save, then Review Changes → Publish.

   Use *Log* first if you want to watch traffic before blocking. [rate-limit]
6. **Changing the password:** run step 1 again and replace `EMBROIDERY_PASSWORD_HASH`.
   Env var changes take effect on the next deployment, so redeploy. Every device has to
   log in again.

## Verify on the first preview deploy

Push a branch (not `main`) and wait for the Preview deployment:

1. Build log: a Python function for `api/embroidery/index.py`, with no "enabling large
   functions" line and no `LAMBDA_SIZE_EXCEEDED`. The Next.js static export builds as
   before.
2. `curl https://<preview>/api/embroidery/health` returns `{"ok":true,"version":…}`.
3. `curl https://<preview>/api/embroidery/threads` returns the thread list. This proves
   the rewrite and the engine import.
4. The homepage and other existing pages still load (the static site is unchanged).
5. `curl -i -X POST https://<preview>/api/embroidery/login -H 'Content-Type: application/json' -d '{"password":"<pw>"}'`
   returns 204 and a `Set-Cookie`.
6. A `digitize/image` call with Bearer auth returns a PES within the time budget.

Preview deployments may sit behind Vercel Deployment Protection. Use the browser while
logged in to Vercel, or a protection-bypass token, for the curl checks.

If step 1 shows no Python function, or step 2 returns the site's 404 page, go to Fallback A.

## Fallbacks

- **A. One file per route, no rewrite.** Add `api/embroidery/health.py`,
  `login.py`, `threads.py`, `fonts.py`, `text.py`, `preview.py`, `digitize/image.py`,
  `digitize/vector.py`. Each is a copy of `index.py` with its `sys.path` line pointing at
  `api/embroidery/`. The router already reads the route from the path. Remove `rewrites` from `vercel.json` and use the pattern
  `api/embroidery/**/*.py` in `functions`. The cost: each function bundles all deps, which
  makes builds slower and cold starts separate per route.
- **B. A separate Vercel project for the API.** For example, root directory `embroidery-api/`
  in the same repo, or its own repo, with no framework preset. jacrdn.com then proxies
  to it with a `vercel.json` external rewrite:
  `{"source": "/api/embroidery/:path*", "destination": "https://<api-project>.vercel.app/api/embroidery/:path*"}`.
  The browser still sees one origin, so the cookie and same-origin CORS stay as they are.
  Proxied requests time out at **120 s** [limits]. Set `EMBROIDERY_ALLOWED_ORIGINS` there
  only if the UI ever calls it directly.
- **C. Services (beta).** One deploy and rollback for site and API, but the Next.js app
  has to move under its own `root`. Revisit when it's out of beta.
- **D. AWS Lambda container** (SPEC §8), if the engine outgrows 500 MB and large
  functions don't help.

## Local development

Static export means there's no Next.js dev proxy, so the UI calls the API through a base URL:

```
# .env.local (git-ignored; .env* is in .gitignore)
NEXT_PUBLIC_EMBROIDERY_API_BASE=http://localhost:3001/api/embroidery
```

In production, leave it unset; the UI falls back to the relative `/api/embroidery`. The
UI should `fetch(\`${base}/login\`, { method: "POST", credentials: "include", … })`.
`credentials: "include"` is needed in dev, where the call is cross-origin
(`:3000` to `:3001`), and is harmless same-origin.

Run the API:

```
python3 scripts/embroidery-dev-server.py --fake-engine   # no deps; placeholder results
python3 scripts/embroidery-dev-server.py                 # real engine; needs requirements.txt installed
```

The dev server serves the same WSGI app at the same paths on `http://127.0.0.1:3001`. It
sets these dev-only defaults:
- `EMBROIDERY_ALLOWED_ORIGINS=http://localhost:3000,http://127.0.0.1:3000`
- `EMBROIDERY_INSECURE_COOKIE=1`, so Safari keeps the cookie on plain http
- a random session secret
- a password hash for `$EMBROIDERY_DEV_PASSWORD`, or `embroidery-dev` if that's unset

Then `npm run dev` as usual. Cookies ignore ports, so the `emb_session` set by `:3001` is
sent back to `:3001` from a page on `:3000`.

(`vercel dev --local` should also work, but the Vercel CLI isn't set up on this machine.)

Tests:

```
python3 -m pip install pytest      # dev only; never add pytest to requirements.txt
python3 -m pytest tests/api -q
```

## Contract notes

The changes I proposed on 2026-12-16 are now in CONTRACT.md: the 4 MB request and
response limits, the full error-code table, `detail` on 400/422, `commit` on `health`,
data-URL input, and the dev base URL. The API and the tests match it.

## Sources

- [python] https://vercel.com/docs/functions/runtimes/python
- [api-directory] https://vercel.com/docs/functions/runtimes/python/api-directory
- [python-version] https://vercel.com/docs/functions/runtimes/python/python-version
- [limits] https://vercel.com/docs/functions/limitations
- [duration] https://vercel.com/docs/functions/configuring-functions/duration
- [memory] https://vercel.com/docs/functions/configuring-functions/memory
- [fluid] https://vercel.com/docs/fluid-compute
- [vercel-json] https://vercel.com/docs/project-configuration/vercel-json (the `functions` section)
- [rewrites] https://vercel.com/docs/routing/rewrites
- [services] https://vercel.com/docs/services
- [services-config] https://vercel.com/docs/services/config-reference
- [services-experimental] https://vercel.com/docs/services/experimental
- [hobby] https://vercel.com/docs/plans/hobby
- [rate-limit] https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting
- General limits: https://vercel.com/docs/limits
- Builder source: https://github.com/vercel/vercel/tree/main/packages/python/src (`index.ts`,
  `install.ts`), https://github.com/vercel/vercel/blob/main/packages/fs-detectors/src/detect-builders.ts,
  https://github.com/vercel/vercel/blob/main/packages/frameworks/src/frameworks.ts,
  https://github.com/vercel/vercel/tree/main/python/vercel-runtime/src/vercel_runtime (`vc_init.py`, `resolver.py`)
