# Embroidery Studio: interface contract (engine, API, UI)

Shared agreement so the engine, the API and the UI can be built in parallel. Read
`SPEC.md` first. If you change this file, keep all three sides consistent.

## Units and coordinates
- Millimeters everywhere. The origin of design coordinates is the **hoop center**; +x is right, +y is down.
- Hoop: SE700, 100 × 100 mm maximum stitch area. The design must fit within ±50 mm.

## Thread palette
- `public/embroidery/brother-threads.json`, served at `/embroidery/brother-threads.json`:
  `{ "threads": [ { "catalog": "900", "name": "Black", "hex": "#000000", "brand": "Brother", "pec_index": 20 } ] }`
- Source: Ink/Stitch's "Brother Embroidery" palette (real catalog numbers), each entry
  mapped to its nearest Brother PEC index. The engine agent owns regenerating this file.
- Matching rule (both UI and engine): the nearest thread by **CIEDE2000** in Lab.

## Palette image (UI → engine)
The UI sends a **palette image**: a PNG where every opaque pixel is exactly one of the
palette colors. Transparent pixels mean "don't stitch".
```json
{
  "image_png_base64": "...",
  "palette": [ { "hex": "#1d4fa3", "catalog": "405" } ],
  "width_mm": 80, "height_mm": 62.5,
  "center_mm": [0, 0],
  "rotation_deg": 0, "mirror": false,
  "options": { "preset": "standard", "min_area_mm2": 1.5, "density": "normal" }
}
```
Preset values: `standard` | `light` (knit/stretch) | `dense` (towel). Unknown options are ignored.

## Vector input (agent or text → engine): "shapes JSON"
```json
{
  "shapes": [
    { "type": "circle", "cx": 0, "cy": 0, "r": 30, "thread": "800", "stitch": "fill", "angle": 45 },
    { "type": "polygon", "points": [[-10,-10],[10,-10],[0,12]], "thread": "900" },
    { "type": "path", "d": "M -40 40 C ...", "thread": "001", "stitch": "satin", "width": 3 },
    { "type": "line", "points": [[-40,45],[40,45]], "thread": "900", "stitch": "running" },
    { "type": "text", "text": "Anna", "font": "default", "height": 12, "x": 0, "y": -25, "thread": "900" }
  ],
  "options": { "preset": "standard" }
}
```
- Additional shapes: `rect` (`x`,`y` = top-left; `width`/`height` or `w`/`h`; optional `stroke_width` border)
  and `ellipse`. For `text`, `x`,`y` is the **center** of its bounding box and `height` is the cap height in mm.
- Raw SVG is centered on `center_mm` and scaled to `width_mm`/`height_mm` when given.
- Extra options: `pes_version` (6 default, or 1), `include_dst`, `trim_mm`. Extra warning: `TEXT_TOO_LARGE`.
  The result can carry extra report fields (color_order, removed_specks, fonts_used, elapsed_s, …); clients ignore unknown fields.
- `stitch`: `fill` | `satin` | `running` | `triple` | `auto` (default `auto`: decided by width).
- Closed shapes default to fill. Open paths default to running stitch; with `width` given, satin.
- Raw SVG is also accepted (`svg` string field instead of `shapes`): fills become fills,
  strokes become running or satin by stroke width, and colors are matched to threads.

## Engine result (engine → API → UI)
```json
{
  "ok": true,
  "pes_base64": "...", "dst_base64": "...",
  "preview_png_base64": "...",
  "stitch_plan": {
    "bounds_mm": [-40, -31, 40, 31],
    "colors": [ { "catalog": "405", "name": "Blue", "hex": "#0a55a3",
                  "stitches": [[x,y], ...], "jumps_after": [index...] } ]
  },
  "report": {
    "stitch_count": 8123, "color_changes": 3, "trims": 7, "jumps": 12,
    "width_mm": 80, "height_mm": 62.5, "est_minutes": 11,
    "warnings": [ { "code": "TOO_SMALL_DETAIL", "message": "...", "where_mm": [x,y] } ],
    "errors": []
  }
}
```
- `stitch_plan` holds the needle points in sewing order, grouped by color, for the UI's
  stitch preview and playback. Coordinates are in mm, relative to the hoop center.
- Error and warning codes: `OUT_OF_HOOP` (error), `TOO_DENSE`, `TOO_SMALL_DETAIL`, `TEXT_TOO_SMALL`,
  `TOO_MANY_COLORS`, `TOO_MANY_TRIMS`, `SHORT_STITCHES`, `LONG_STITCHES`.
- Preview mode (`/preview`) returns the same object without `pes_base64` / `dst_base64`.

## Python engine API (`engine/` package, import name `embroidery_engine`)
```python
digitize_image(req: dict) -> dict          # palette-image request → result
digitize_vector(req: dict) -> dict         # shapes JSON or svg → result
render_text(req: dict) -> dict             # {text, font, height, thread, ...} → result
list_threads() -> dict                     # contents of brother-threads.json
list_fonts() -> dict                       # available lettering fonts + min heights
```
All functions take and return plain JSON-serializable dicts (the same shapes as above),
and set `preview=True` in the request to skip writing PES/DST.

## HTTP API (Vercel Python functions under `/api/embroidery/`)
| Method & path | Body | Returns |
|---|---|---|
| `POST /api/embroidery/login` | `{password}` | 204 + `Set-Cookie: emb_session=…; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000; Path=/` |
| `GET /api/embroidery/session` | none | 204 if logged in (cookie or Bearer), else 401. The UI calls it on page open to show the password screen up front |
| `GET /api/embroidery/threads` | none | thread palette |
| `GET /api/embroidery/fonts` | none | fonts list |
| `POST /api/embroidery/digitize/image` | palette-image request | engine result |
| `POST /api/embroidery/digitize/vector` | shapes or svg request | engine result |
| `POST /api/embroidery/text` | text request | engine result |
| `POST /api/embroidery/preview` | `{kind: "image"|"vector"|"text", ...request}` | engine result without files |
| `GET /api/embroidery/health` | none | `{ok:true, version}` (no auth) |

Auth: `digitize/image`, `digitize/vector`, `text` and `preview` need either a valid
`emb_session` cookie or `Authorization: Bearer <password>`. `health`, `threads`, `fonts` and
`login` are public. `threads` and `fonts` send `Cache-Control: public, max-age=300`;
everything else is `no-store`. A wrong password costs about 1 s.

Errors are always JSON `{"error": code, ...}`:
| Status | Code | When |
|---|---|---|
| 400 | `bad_request` | Invalid input; always includes a readable `detail`. The engine's `EngineInputError` maps here |
| 401 | `auth_required` | Missing or invalid credentials |
| 403 | `forbidden_origin` | Browser Origin is neither same-origin nor in the dev allow-list |
| 404 / 405 | `not_found` / `method_not_allowed` | 405 includes an `Allow` header |
| 413 | `too_large` | Our own size check |
| 422 | `cannot_digitize` | Engine returned `ok:false` or raised `DigitizeError`. Includes `report`, plus `detail` when available |
| 429 | `too_many_attempts` | 10 wrong passwords from one IP within 15 min. Includes `Retry-After` |
| 500 | `engine_error` / `internal_error` | Engine crash / anything else |
| 501 | `not_implemented` | Engine function doesn't exist yet |
| 503 | `not_configured` / `engine_unavailable` | Auth env vars missing (fails closed) / engine import failed |

**UI note:** Vercel itself can answer with a **non-JSON** 413 (`FUNCTION_PAYLOAD_TOO_LARGE`)
or 500 (`FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE`) before or after our code. The UI must handle
error responses that aren't JSON.

Input conveniences:
- `image_png_base64` also accepts a `data:image/png;base64,` URL.
- `preview` removes `kind`, forces `preview=true`, and always strips the file fields.
- `health` returns `{ok, version, commit}`.
- The engine rounds stitch coordinates to 0.01 mm to keep responses small.

The API base URL in the UI is `NEXT_PUBLIC_EMBROIDERY_API_BASE`, default `/api/embroidery`.
In dev it's `http://localhost:3001/api/embroidery`. Always fetch with `credentials: "include"`.

Request body limit: **4 MB** (Vercel caps request and response bodies at 4.5 MB). Responses must also
stay under 4 MB: the engine omits `dst_base64` unless `options.include_dst` is true, and keeps
`preview_png_base64` at most 1024 px. The UI downsizes the palette image to at most 1600 px on its
longest side before sending.

## Browser agent hooks (UI)
- Every interactive control has a `data-agent="<stable-name>"` attribute.
- Selection modifiers (desktop): Shift while clicking or dragging with any selection tool (color,
  rect, ellipse, lasso, polygon) adds to the selection, Option/Alt subtracts; both or neither use the
  panel's New / Add / Subtract mode. Polygon takes the modifier held at its first corner. The
  agent calls take the same choice as `mode: "new" | "add" | "subtract"`.
- Polygon tool: one click/tap per corner. Double-click (double-tap) on a placed corner toggles it
  between sharp and rounded (a circular fillet tangent to both edges, radius 12% of the shorter
  edge, at most 45% of either edge). Double-click on a stretch between corners (within 12 px
  mouse / 18 px touch, a corner hit wins) curves it outward into a parabola bowing 15% of its
  length; a handle at its middle drags the bend to either side (under 2 px snaps straight);
  double-click again straightens it. No modifier keys are involved. Double-click never closes the
  shape; a click on the first corner closes it after the 400 ms double-click window (a second
  click there rounds corner 0 instead), the `polygon-close` button and Enter close at once.
  Escape cancels. `selectShape` takes `rounded: [cornerIndex, ...]` and
  `curved: [{edge, bend}]` (edge i = corner i to i + 1, wrapping; bend = signed share of the edge
  length, positive = outward) for polygons.
- `window.embroidery` exposes: `loadImage(urlOrDataUrl)`, `crop(rect)`,
  `selectColor({x,y,tolerance,contiguous,mode})`, `selectShape({shape,x,y,width,height,points,rounded,curved,mode})`,
  `deleteSelection()`, `setColors(n)`,
  `mergeColors([hex...])`, `setSize({width_mm})`, `convert()`, `downloadPES()`, `getState()`.
