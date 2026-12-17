# Embroidery engine: algorithm notes

These notes cover how `engine/embroidery_engine` turns input into stitches, why it works
that way, the parameters, what is known to be weak, and how to tune it. For the
interface, read CONTRACT.md. For how to run it, see `engine/README.md`.

## Division of labor

Our code makes every digitizing decision. Ink/Stitch (vendored, commit `c9a1a05`) only
generates stitches for objects whose stitch type and parameters are already decided:
1. We write an SVG with `inkstitch:` attributes for each object.
2. Ink/Stitch parses it with `nodes_to_elements`, then `element.embroider()` builds
   stitch groups, and `stitch_groups_to_stitch_plan` turns them into a stitch plan.
3. We convert that plan into our own plan, with our trim and jump rules.
4. pystitch writes the PES (v6, with the Brother thread table) and, if asked, DST.

Ink/Stitch runs in-process. A meta-path finder stubs out `wx`, its disk cache is turned
off, and its user dir is redirected to a temp dir.

Why use Ink/Stitch for the stitches at all: tatami fill routing (connected rows with
underpath travel), satin underlays, split satins, and lettering fonts with hand-digitized
glyphs are years of work, and they are what make a design sew cleanly.

## Coordinates and units

Everything is in mm, with the origin at the hoop center and y pointing down. Before
Ink/Stitch sees the SVG, it is drawn on a 100 mm page with a layer translated by
(50 mm, 50 mm). We translate back on the way out. One mm is 96/25.4 px.

## Image pipeline (`image_pipeline.py`)

The input is a palette PNG: each opaque pixel is one palette color.

1. **Labels.** Each pixel gets the nearest palette RGB. Alpha < 128 is background. This
   tolerates antialiasing and JPEG-like noise.
2. **Resample** to a work grid of 10 px/mm, capped at 1400 px on the longest side. Each
   label is resampled separately (bilinear when upscaling, box filter when downscaling),
   and each pixel takes the argmax. Edges come out smooth, with no new colors.
3. **Polygonize.** Pixel-edge segments between different labels are linemerged and
   polygonized with shapely, and each face takes the label at its representative point.
   The result is an exact partition: no gaps, no overlaps, and shared borders are
   identical. This replaces OpenCV contour tracing (one shared border instead of two
   separately traced ones) and keeps scipy, scikit-image and OpenCV out of the bundle.
4. **Despeckle** in vector space. Faces below `min_area_mm2` (default 1.5) merge into the
   neighbor with the longest shared border. This uses union-find, so thousands of specks
   cost one union per surviving area. Isolated specks are dropped, pinholes are filled,
   and background specks inside a color are absorbed. If more than 250 areas survive (a
   photo, or noise), the threshold doubles, up to 5 times, and we warn.
5. **Smooth.** Each ring is densified, smoothed with a circular Gaussian
   (sigma = max(0.12 mm, 0.45 x source pixel size)) and simplified (0.04 mm). Pixel
   staircases disappear and corners stay reasonably sharp.
6. **Place.** Scale to `width_mm` / `height_mm`, then mirror, rotate and move to
   `center_mm`.
7. **Classify each area** (`regions.py`). The width is 2 x the radius of the maximum
   inscribed circle.

   | Width | Elongation (area / width²) | Result |
   |---|---|---|
   | < 0.35 mm | | dropped, with a `TOO_SMALL_DETAIL` warning |
   | 0.35-1 mm | | running stitch along the centerline (triple if ≥ 0.6 mm), with one aggregated `TOO_SMALL_DETAIL` warning |
   | 1-8 mm | ≥ 1.8, or width < 2.5 mm | satin along the centerline |
   | 1-8 mm | otherwise (compact blobs such as eyes or a triangle) | fill (a satin on a blob converges into a fan) |
   | > 8 mm | | fill, with satin "limbs" |

   For areas wider than 8 mm, an opening by 4 mm finds thin protrusions (tails, legs,
   ears). A protrusion becomes satin only if it is elongated, at least 3 mm², and at least
   30% of its outline is the area's own outer edge. The last rule stops narrow bands
   between holes (the cat's belly stripes) from turning into satins.
8. **Layering.** Depth is containment: an area that sits in a hole of another (eyes in
   a face) is one level deeper. Because the faces partition the plane, fills never stack.
   Where two areas touch, the earlier-sewn fill is grown by `overlap_mm` (0.4 standard,
   0.5 light and dense) under the later one (`expand_under_later`). This closes the gaps
   that push and pull open. Fills are never stacked on fills: the lower fill keeps its
   hole, enlarged only by the overlap.
9. **Order** (`sequencing.order`). The hard constraints are:
   - an area's fill comes before its own satin limbs
   - a satin or line detail that lies inside a deeper area that touches a fill comes after
     that fill

   Within those constraints we pick threads greedily:
   - prefer a thread whose remaining objects are all ready, so it finishes in one block
   - then the lowest depth (background first)
   - then the most ready work

   Inside a color, the nearest object comes next. Result: one block per color in every
   reference image.
10. **Fill angle.** Fills use the principal axis of the area; rows run along the long
    side. Roughly round areas (aspect < 1.2) get 45°. Touching fills of different threads
    whose angles are within 25° get +45°, so neighbors don't sew rows in the same
    direction (this reads better and is less prone to puckering).

### Satin from a raster skeleton (`raster.py`, `centerline.py`)

1. Rasterize the area at clip(4 / r_max, 8, 25) px/mm and run Zhang-Suen thinning in
   numpy. Build a skeleton graph with reduced 8-adjacency: a diagonal link that a
   4-neighbor already bridges is dropped. Otherwise every staircase becomes a fake
   junction.
2. Prune spurs shorter than the local radius. Merge degree-2 nodes. At each junction,
   pair branches that continue straight through it (direction dot product < -0.5), then
   walk chains from unpaired ends. Pure loops (rings, the "o" of a letter) stay closed.
3. Ends:
   - a free end is extended by r - 0.15 mm, so the satin reaches the tip
   - a junction end is trimmed to r - overlap from the junction, so the crossing stroke
     covers it without a pile-up
   - only the tail run near the node is trimmed. That fixed a loop returning to its own
     junction (the "a" in "Anna") losing most of its length.
4. Corners sharper than 55° are split into two strokes with a butt joint. The incoming
   stroke runs straight to the outer edge. The outgoing stroke is tucked back by
   hw / tan(interior / 2) - overlap. Without this, satin rungs fan around a sharp corner
   and stack 6-10 layers (the apex of an "A", picture-frame corners).
5. Rails: cast rungs along the normal every 0.5 mm and clip them by the polygon. Width is
   capped at min(1.35 r + 0.25, max satin), and rungs that fan at the ends are trimmed.
   Equal-length rails, no explicit rungs: Ink/Stitch pairs points by index.

## Vector pipeline (`vector_pipeline.py`)

- Shapes: circle, ellipse, rect, polygon, line/polyline, path (SVG `d` flattened through
  inkex; closed subpaths are even-odd areas, open ones are lines), and text.
- `stitch: auto` means closed areas go through the same classifier as images (fill,
  satin or limbs). Lines are running if under 0.6 mm wide, triple if under 1 mm, and
  satin up to 8 mm (default width 3). Lines wider than 8 mm become a buffered fill.
- Painter's order: later shapes are on top. A later fill cuts its footprint, shrunk by
  `overlap_mm`, out of earlier fills, so fills never stack. A later object that overlaps
  an earlier one must sew after it. Otherwise the color-grouping heuristic above applies.
- Raw SVG is parsed by inkex:
  - user units are derived from the root width or viewBox (px when unspecified)
  - each element's composed transform is applied
  - fill becomes an area and stroke becomes a line, with stitch type chosen by stroke width
  - colors map to the nearest thread by CIEDE2000; `data-thread="405"` forces a thread
  - the drawing is centered on `center_mm`, and scaled to `width_mm` / `height_mm` if given

## Lettering (`lettering.py`)

There are four families of SIL OFL fonts from the Ink/Stitch font collection. Their
glyphs are hand-digitized satins.

| id | Variants (cap height, scale range) | Recommended min |
|---|---|---|
| block (default) | small_font 5.08 mm (x0.7-3.0), medium_font 15.24 mm (x0.75-1.5) | 5 mm |
| script | pacificlo_tiny (x0.25-0.55), pacificlo 17 mm (x0.8-1.4) | 6 mm |
| bold | barstitch_bold 23 mm (x0.5-1.3) | 11.5 mm |
| college | tt_masters 18.5 mm (x0.5-1.5) | 9.3 mm |

- `height` is the capital height in mm. A font.json "size" is roughly the cap height.
- The variant closest to the requested height on a log scale is picked and scaled.
  Scaling a satin font changes the column width while the zigzag spacing stays fixed, so
  each font has its own range.
- Below the family's recommended minimum the result carries `TEXT_TOO_SMALL`; above
  1.15 x max it carries `TEXT_TOO_LARGE`.
- Text is centered on (x, y). `\n` starts a new line.

## Stitch plan, trims and QA

- Converting the stitch plan:
  - same-color moves up to 3 mm (`collapse_mm`) are sewn as travel stitches
  - moves of 6 mm or more (`trim_mm`, overridable) get a TRIM
  - moves in between are jumps
  - duplicate points under 0.05 mm are dropped
- QA (`qa.py`):
  - counts stitches, colors, color changes, trims and jumps
  - stitch lengths are flagged below 0.3 mm (`SHORT_STITCHES`) and above 7 mm
    (`LONG_STITCHES`)
  - time = stitches / 650 spm + 30 s per color change + 4 s per trim
  - `OUT_OF_HOOP` is an error (beyond ±50 mm, tolerance 0.05): `ok: false` and no files
  - `TOO_MANY_COLORS` above 6, `TOO_MANY_TRIMS` above 40
- Density (`TOO_DENSE`): stitches per mm² is a poor measure, because short satin
  stitches inflate it. Instead we sum thread length x 0.4 mm (a 40 wt thread) per 4 x 4 mm
  cell, which gives "layers of thread". A tatami fill with underlay is about 1.3 layers,
  and Ink/Stitch's own fonts peak at 2.0-4.6 in 4 mm cells. We warn when the peak goes
  over 5.0, or when more than max(150 mm², 50% of the stitched area) is above 2.6 layers
  (stacked fills).

## Presets

| | standard (woven) | light (knit) | dense (towel) |
|---|---|---|---|
| Fill row spacing / max stitch | 0.40 / 3.5 mm | 0.45 / 3.5 | 0.35 / 3.0 |
| Fill pull comp (expand) | 0.2 | 0.3 | 0.25 |
| Fill underlay spacing / inset | 2.0 / 0.5 | 2.2 / 0.5 | 1.5 / 0.4, two angles |
| Satin spacing / pull comp | 0.40 / 0.2 | 0.45 / 0.3 | 0.35 / 0.25 |
| Satin underlay | center walk (< 2 mm wide), contour (≥ 2 mm), + zigzag (≥ 3 mm) | same | same |
| Split satin above | 7 mm | 7 | 6 |
| Running length | 2.5 mm | 2.5 | 2.0 |
| Overlap between areas | 0.4 mm | 0.5 | 0.5 |

`options.density` low/high multiplies the spacings by 1.15 or 0.9.

## Reference results (standard preset, from the test suite)

| Image | Stitches | Colors | Trims | Time | Peak layers |
|---|---|---|---|---|---|
| Clip-art cat, 4 colors, 58 x 70 mm | ~4.3k | 4 | 8 | 10 min | 4.4 |
| Name "Anna" as an image, 76 x 25 mm | ~1.9k | 1 | 1 | 3 min | 4.35 |
| Logo with thin outlines, 3 colors, 62 x 62 mm | ~3.0k | 3 | 0 | 6 min | 3.5 |
| Noisy cat (1500 specks, ragged edges, pinholes) | ~4.3k | 4 | 8 | 10 min | 4.5 |

## Known weaknesses

1. **Satin quality at junctions and corners** comes from a raster skeleton. T and Y
   junctions get a butt joint and sharp corners are split. This is better than fans,
   but it is not how a human digitizes: there are no mitered corners, no short-short
   satins on curves, and an occasional leftover fan where three strokes meet (the cat's
   tail joining the body).
2. **The stitch-type thresholds are heuristics.** Elongation 1.8, the limb rules and the
   8 mm satin limit were tuned on synthetic images. Real clip art with gradients or
   outlines drawn as separate colors will hit cases where a fill would read better than
   a satin, or the reverse. The density metric is calibrated against Ink/Stitch's fonts,
   not against fabric tests.
3. **Not yet verified on the machine.** We haven't checked how the SE700 or Artspira
   handle trims (the PES encoder adds its own trim/jump flags), whether push/pull
   compensation of 0.2-0.3 mm is enough on knits, or the underlay choices for towels.
   The phase-0 sampler exists for exactly this.

Also:
- Gradients and photos are not a target. They get posterized by the UI's palette step,
  speck cleanup gets aggressive, and a 1600 px 8-color noise image takes about 90 s.
- Fill routing inside a color is Ink/Stitch's. Between objects we only take the nearest
  next object, so trims could be cut further by choosing start and end points.
- Text has no kerning control beyond `letter_spacing`, and no arc or circle text.

## Tuning ideas

- After the phase-0 stitch-out, adjust per preset: pull comp, then underlay, then row
  spacing.
- Run the satin/fill decision on a medial-axis width profile (std / mean) instead of a
  single elongation number, so tapering shapes stay satin.
- Choose entry and exit points: set the fill start and end points nearest the previous
  and next objects (Ink/Stitch supports start/end commands) to cut jumps and trims.
- Real corner handling: generate mitered satin joints from the polygon's corners
  instead of the skeleton.
- An outline pass: an optional running or satin border around every color area (the
  classic "clip art patch" look) as a preset option.
- Performance on large inputs: run Ink/Stitch's satin validation once per object instead
  of twice, and polygonize at a lower resolution when there are more than a few hundred
  areas.
