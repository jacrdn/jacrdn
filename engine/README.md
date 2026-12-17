# embroidery_engine

The digitizing engine for Embroidery Studio. It turns palette images, shapes JSON, SVG and
text into PES files for a Brother SE700 (4x4" hoop, 100 x 100 mm, single needle). The
interface is `docs/embroidery/CONTRACT.md`, and the design notes are in
`docs/embroidery/ALGORITHM.md`.

Our code decides what to stitch: regions, stitch types, angles, order and overlaps.
[Ink/Stitch](https://inkstitch.org) generates the actual stitches. It is vendored in
`vendor/inkstitch` and called in-process, with no Inkscape, no CLI and no GUI. License:
GPL-3.0-or-later (see `LICENSE` and `vendor/*/NOTICE`).

## Layout

```
engine/
  embroidery_engine/      the package (import name embroidery_engine)
    api.py                digitize_image / digitize_vector / render_text / list_threads / list_fonts
    image_pipeline.py     palette PNG -> regions -> stitch objects
    vector_pipeline.py    shapes JSON / raw SVG -> stitch objects
    lettering.py          Ink/Stitch fonts, size variants, min heights
    raster.py             polygonize labels, rasterize, Zhang-Suen thinning, skeleton graph (numpy)
    centerline.py         skeleton -> satin strokes and rails (junctions, corners, caps)
    regions.py            per-area stitch type, fill angle, satin/line objects
    sequencing.py         color grouping + ordering under layering constraints
    stitching.py          objects -> Ink/Stitch SVG -> stitch plan -> our plan (trims/jumps)
    output.py             PES (v6/v1) / DST via pystitch, preview PNG, stitch_plan JSON
    qa.py                 report: counts, time, density, stitch lengths, hoop check
    presets.py, threads.py, colors.py (CIEDE2000), geometry.py, design.py, plan.py, errors.py
    _inkstitch.py         wx stub + in-process Ink/Stitch import
    data/brother-threads.json
  vendor/
    inkstitch/            Ink/Stitch lib/ (commit c9a1a05), Brother palette, 6 OFL fonts
    inkex/                inkex 1.4.1 (Inkscape's extension library, pure Python)
  scripts/
    build_threads.py      regenerates the thread table (both copies)
    make_phase0.py        writes docs/embroidery/phase0/ (sampler PES + previews + README)
  tests/                  pytest suite (refimages.py draws the reference images)
  requirements.txt        runtime pins (Linux x86_64 wheels, Python 3.12)
  requirements-dev.txt    + pytest, pyembroidery (used only to re-read our PES files in tests)
```

## Setup

Python 3.12. From the repo root:

```sh
python3.12 -m venv .venv-engine
.venv-engine/bin/pip install -r engine/requirements-dev.txt
```

Don't `pip install inkex`. Its wheel depends on PyGObject (GTK), which won't build on
Vercel, so it is vendored instead. When `embroidery_engine` is imported, the package adds
`engine/vendor` to `sys.path`. It needs no network access at runtime.

## Use

```python
import sys; sys.path.insert(0, "engine")
import embroidery_engine as ee

res = ee.render_text({"text": "Mom", "font": "script", "height": 15, "thread": "900"})
res["ok"], res["report"]["stitch_count"], res["report"]["est_minutes"]
open("mom.pes", "wb").write(__import__("base64").b64decode(res["pes_base64"]))

ee.digitize_vector({"shapes": [{"type": "circle", "cx": 0, "cy": 0, "r": 30, "thread": "800"}]})
ee.digitize_image({"image_png_base64": "...", "palette": [{"hex": "#0a55a3"}], "width_mm": 80})
ee.list_threads(); ee.list_fonts()
```

Errors:
- `EngineInputError` (a `ValueError`) means bad input, which is HTTP 400.
- `DigitizeError` (a `RuntimeError` with `.report`) means the input was valid but nothing
  was stitchable, which is HTTP 422.
- A result with `ok: false` means `OUT_OF_HOOP` and has no PES.

Additions to the contract (all optional):

| Field | Meaning |
|---|---|
| `options.pes_version` (or top-level `pes_version`) | `6` (default) or `1` |
| `options.include_dst` | also return `dst_base64` |
| `options.trim_mm` | jump length above which the thread is trimmed (default 6) |
| `options.min_area_mm2` | speck size (default 1.5) |
| `preview: true` | no PES/DST |
| shapes `ellipse` (`cx, cy, rx, ry`), `rect` (`x, y, width/w, height/h`, top-left corner) | |
| closed shape + `stitch: "satin"` + `width` (`stroke_width` for rect) | satin outline instead of a fill; `running` / `triple` stitch the outline |
| `angle` on a closed shape | fill row direction in degrees |
| `text`: `align`, `letter_spacing`, `line_spacing`, `\n` for lines | `x, y` is the text's center; `height` is cap height in mm |
| raw `svg` + `width_mm` / `height_mm` / `center_mm` | fit and place the drawing; otherwise its real size, centered |

Result extras: `engine_version`, and in `report`: `colors`, `color_order`, `bounds_mm`,
`stitch_length_mm` (min, max, short_count, long_count), `max_layers`, `stacked_mm2`,
`covered_mm2`, `avg_stitches_per_mm2`, `removed_specks`, `thin_lines`, `fonts_used`,
`elapsed_s`. `stitch_plan.colors[]` also has `trims_after`, and the extra warning code
`TEXT_TOO_LARGE`.

## Test

```sh
cd engine
../.venv-engine/bin/python -m pytest -q          # ~45 tests, ~30-40 s
```

The suite covers:
- units: CIEDE2000 against Sharma's reference pairs, hex, thread lookup, placement,
  polygonize partition, smoothing, the skeleton graph and presets
- the thread table and font list
- four reference images (`tests/refimages.py`: a 4-color clip-art cat, the name "Anna", a
  3-color logo with thin rules, and the cat with specks, ragged edges and pinholes)
- vector shapes, raw SVG, text, PES v6/v1 and DST, preview mode, OUT_OF_HOOP and bad input

Every result is checked for:
- the PES re-reads with pyembroidery, with the same stitch count and threads
- everything is inside the hoop
- no stitch is longer than 7 mm, and fewer than 1% are shorter than 0.25 mm

Regression limits (stitch count, trims, colors, peak density) are in `LIMITS` at the top of
`tests/test_reference_images.py`. If an intended change moves a number past its limit, look
at the preview first. To dump previews, run `digitize_image(refimages.ALL["cat"]()[0])` and
decode `preview_png_base64`. Then update the limit with about 25% headroom.

## Phase-0 files

```sh
python -W ignore engine/scripts/make_phase0.py   # -> docs/embroidery/phase0/
```

## Thread table

```sh
python engine/scripts/build_threads.py
```

This reads `vendor/inkstitch/palettes/InkStitch Brother Embroidery.gpl` and writes
`embroidery_engine/data/brother-threads.json` and `public/embroidery/brother-threads.json`,
which are identical. Each entry has the nearest Brother PEC index by CIEDE2000.

## Deployment notes

- Runtime deps are numpy, Pillow, shapely, networkx, lxml, pystitch, plus what Ink/Stitch
  imports on our paths (platformdirs, colormath2, trimesh, diskcache, cssselect,
  tinycss2). There's no OpenCV, scipy or scikit-image: the image operations are numpy +
  shapely.
- Linux x86_64 install size: about 105 MB of site-packages, plus 10 MB for `vendor/`.
- Exclude `engine/tests/` and `engine/scripts/` from the function bundle. Keep
  `engine/vendor/**`, including its LICENSE, NOTICE and font LICENSE files.
- Ink/Stitch writes nothing to the home directory. The engine sets `INKSTITCH_USER_DIR`
  to a temp dir and turns off its disk cache.
- Cold start: importing the package takes about 0.1 s. The first digitize also imports
  Ink/Stitch and takes about 1 s more.
- Typical requests (clip art up to 1600 px, 3-6 colors) take 1-5 s. Very noisy photos
  with many colors can take a minute or more, so set the function's maxDuration to 60 s or
  more.
