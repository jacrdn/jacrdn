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
   inscribed circle; the mean width is 2 x area / perimeter (a long strip of width w gives
   ~w, jagged edges lower it, so one fat junction or jag doesn't make a line "wide").

   | Width | Shape | Result |
   |---|---|---|
   | < 0.35 mm | | dropped, with a `TOO_SMALL_DETAIL` warning |
   | 0.35-1 mm | | outline: running line along the skeleton (bean if ≥ 0.6 mm), with one aggregated `TOO_SMALL_DETAIL` warning |
   | 1-2.5 mm | mean width < 1.1 mm, length ≥ 8 x mean width | outline (bean): fur edges, clip-art outlines that thicken at jags/junctions |
   | ≤ 8 mm | mean width < 1.1 mm, thick blobs ≤ 35% of the area | line with blobs (a spiral ending in a dot, antennae): parts ≥ 2.5 mm wide are classified on their own (usually a small fill), the rest is an outline that starts at the blob and runs 0.5 mm under it |
   | 1-3 mm | elongation (area / width²) ≥ 1.8, or width < 2.5 mm | satin along the centerline |
   | 1-3 mm | otherwise (compact dots) | fill |
   | 3-8 mm | a stroke network: parts wider than 3 mm are < 35% of the area, or mean width (2 x area / perimeter) < 2 mm (snowflake, vine, swirl) | satin along the centerline |
   | 3-6.5 mm | an even column: elongation ≥ 4 and mean / max width ≥ 0.6 (letter strokes, bands, stripes) | satin |
   | > 3 mm | everything else (ears, tails, leaves, hearts, bodies) | fill, with satin "limbs" (≤ 3 mm wide; thinner than 1 mm: an outline) |

   Before the 2026-12-24 benchmark, any elongated area up to 8 mm wide was satin, and
   limbs could be 8 mm wide. Commercial designs fill those (bear ears, monkey tails, inner
   ears), and our satins fanned on them.

   Limbs: an opening by 1.5 mm (so parts up to 3 mm wide) finds thin protrusions (stems,
   thin tails, whiskers). A protrusion is kept out of the fill only if it is elongated, at
   least 3 mm², and at least 30% of its outline is the area's own outer edge. The last
   rule stops narrow bands between holes (the cat's belly stripes) from turning into
   satins. Limbs at least `min_satin_mm` wide become satin; thinner ones become a running
   or triple line (they used to stay in the fill, which can't sew a 0.7 mm sliver).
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

### Outlines as one continuous line (`lines.py`)

Commercial designs sew thin outlines as a single running stitch (fur) or a bean stitch
(clip-art outlines), routed so a whole connected outline sews without a jump.
1. Rasterize at clip(6 / r_max, 12, 25) px/mm (finer than satins: jags taper to a point),
   thin, build the skeleton graph. Prune side branches only if shorter than
   r + 0.25 mm (satins use 1.6 r + 0.3): short branches here are usually real fur jags.
   Free ends are extended along their direction to the shape's edge.
2. Route each connected network: pair the odd-degree nodes by shortest retrace
   (networkx min-weight matching, greedy above 80 nodes), leaving the two farthest apart
   (or the one nearest a `start_near` point) as the open ends, then walk an Euler path.
3. Needle points keep the line's corners (simplify 0.15 mm), with straight runs split into
   equal stitches of at most 2 mm. Bean is built here, not with Ink/Stitch's
   `bean_stitch_repeats`: new segments go forward-back-forward, retraced segments are sewn
   once (a retraced fur jag gets 2 passes, not 6). Emitted as one RUNNING object with
   `bean_stitch_repeats: 0`; Ink/Stitch keeps the points as given.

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
  - duplicate points under 0.05 mm are dropped
  - **travel under / retrace** (`travel.py`): every other same-color move is checked for
    an invisible route. Walking the plan backwards on a 0.4 mm grid, we track how much
    thread is sewn after each point.
    - Search: Dijkstra over a hybrid graph. Grid cells cost 1 where later stitching covers
      densely (its thread at most 30 L* lighter than the travel), 3 inside this color's own
      area of the artwork, and 4 where this color already covered; cells at the edge of a
      dense area cost 2x. The needle points of this color's stitches are nodes too, joined
      along their stitches (cost 2: retracing, the way outlines are routed) and to needle
      points within 0.4 mm (their threads already touch).
    - Check (exact): every stitch is a 0.4 mm ribbon. The travel's ribbon must lie inside
      the ribbons of stitches sewn after it (lightness rule), earlier stitches of its own
      color, or its color's area in the artwork. Allowed: 0.2 mm at each end, and at most
      0.02 mm² in total. Grid-only checks let ~0.15 mm slivers of dark thread show beside
      outlines, so they were replaced by this one.
    - A path at most 3x the straight distance + 10 mm (max 80 mm) becomes a running
      stitch: 2 mm on open stretches (corners under 1 mm dropped), along retraced stitches
      with corners at least 0.6 mm apart.
  - every remaining move becomes exactly one TRIM + JUMP (`plan.normalize_moves`); the
    first move of a color is a plain jump.
- PES encoding: pystitch's PEC encoder writes every jump as a trim-jump (`0x20`) and
  ignores TRIM, so back-to-back jumps became two cuts and plain jumps were cut anyway.
  `output._pec_encode` replaces it: a jump is a trim-jump only after a TRIM, otherwise a
  plain jump (`0x10`), as in commercial files. Since every in-color move is normalized to
  TRIM + JUMP, the report's `trims` equals the cuts in the file (tested).
- QA (`qa.py`):
  - counts stitches, colors, color changes, trims and jumps
  - stitch lengths are flagged below 0.3 mm (`SHORT_STITCHES`) and above 7 mm
    (`LONG_STITCHES`). Satins always cap top and zigzag-underlay stitches at
    `satin_split_mm`, so wide satins no longer produce 7-9 mm stitches
  - time = stitches / 650 spm + 30 s per color change + 4 s per trim
  - `OUT_OF_HOOP` is an error (beyond ±50 mm, tolerance 0.05): `ok: false` and no files
  - `TOO_MANY_COLORS` above 6, `TOO_MANY_TRIMS` above 40
- Density (`TOO_DENSE`): stitches per mm² is a poor measure, because short satin
  stitches inflate it. Instead we sum thread length x 0.4 mm (a 40 wt thread) per 4 x 4 mm
  cell, which gives "layers of thread". A 0.22 mm tatami with underlay is about 2.4
  layers. Calibrated on the 14 commercial designs (see Benchmark), which peak at 2.6-7.4
  and have 0-22% of their area above 3.2 layers: we warn when the peak goes over 8.0, or
  when more than max(150 mm², 30% of the stitched area) is above 3.2 layers. (The old
  limits, 5.0 and 50% above 2.6, flagged 10 of the 14 commercial designs.)

## Presets

| | standard (woven) | light (knit) | dense (towel) |
|---|---|---|---|
| Fill row spacing / max stitch | 0.22 / 4.0 mm | 0.25 / 4.0 | 0.20 / 3.5 |
| Fill pull comp (expand) | 0.2 | 0.3 | 0.25 |
| Fill underlay spacing / inset | 2.0 / 0.5 | 2.2 / 0.5 | 1.5 / 0.4, two angles |
| Satin spacing / pull comp | 0.40 / 0.2 | 0.45 / 0.3 | 0.35 / 0.25 |
| Satin underlay | center walk (< 2 mm wide), contour (≥ 2 mm), + zigzag (≥ 3 mm) | same | same |
| Split satin (and underlay) stitches above | 6.5 mm | 6.5 | 6 |
| Running length | 2.5 mm | 2.5 | 2.0 |
| Overlap between areas | 0.4 mm | 0.5 | 0.5 |
| Minimum stitch (shorter are merged) | 0.55 mm | 0.55 | 0.55 |
| Travel under later stitching | on | on | on |

`options.density` low/high multiplies the spacings by 1.15 or 0.9.

## Reference results (standard preset, from the test suite)

| Image | Stitches | Colors | Trims | Time | Peak layers |
|---|---|---|---|---|---|
| Clip-art cat, 4 colors, 58 x 70 mm | ~5.1k | 4 | 6 | 10 min | 4.7 |
| Name "Anna" as an image, 76 x 25 mm | ~1.8k | 1 | 1 | 3 min | 4.35 |
| Logo with thin outlines, 3 colors, 62 x 62 mm | ~3.2k | 3 | 0 | 6 min | 3.5 |
| Noisy cat (1500 specks, ragged edges, pinholes) | ~5.1k | 4 | 6 | 10 min | 4.7 |

## Benchmark against commercial designs (2026-12-24)

We haven't stitched on the machine yet, so we compared against designs that are known to
sew well: 14 free designs from Bunnycup Embroidery (a long-running commercial digitizer),
using the 4x4 version where there was one. For each one:
1. measure the professional PES
2. redraw it as flat clip art (each sewn segment drawn 0.45 mm wide in its thread color)
3. run that image through our engine at the same width with the same colors
4. measure our PES the same way

Same artwork, size and colors, so only the digitizing differs. The scripts aren't in the
repo (the designs are licensed for personal use); the method is easy to repeat. Median
ratio ours / professional:

| Measure | Before | After | Notes |
|---|---|---|---|
| Fill row spacing | 1.90 (0.40 vs 0.20 mm) | **1.00** | the biggest gap: our fills were half as dense |
| Fill stitch length | 0.87 | 0.98 | ~4 mm |
| Thread per mm² covered | 0.91 | 1.00 | |
| Layers p50 / p90 / 4 mm peak | 0.98 / 1.00 / 1.03 | 1.07 / 1.03 / 1.04 | |
| Trims (cuts in the file) | **10.4** (678 vs 67 total) | 3.25 (252 total), then **2.33** (188) | encoder fix + travel under, then retrace routing |
| Stitches under 0.5 mm | 5.9 | 2.4 | min stitch 0.3 -> 0.45 mm |
| Stitches over 7 mm | 33 | **0** | satin + underlay split |
| Satin share of stitches | 25 | 24 | still open, see below |
| Stitch count / est. time | 1.17 / 1.35 | 1.25 / 1.24 | |

**All fixes combined (2026-12-24, second round):** satin vs fill, thin outlines, trims
(travel along same-color stitching), minimum stitch 0.55 mm, and despeckle no longer
filling the pockets inside V-shaped fur spikes (they merged into the outline, which turned
each spike into a solid wedge that traced as a stub). Totals over the 14 designs:

| | Professional | Before (morning) | Now |
|---|---|---|---|
| Stitches | 83.2k | 109.8k | 83.9k |
| Est. time (min) | 172 | 220 | 171 |
| Trims | 67 | 252 | 129 |

Median ratios now: trims 1.75, jumps 1.37, stitches under 0.5 mm 1.4, over 7 mm 0, satin
share 3.4 (narrow satins the pros also use, plus JungleFlora), fill spacing 1.09, thread
per mm² 0.86 (slightly lighter than the pros: they bean their outlines and fill at 0.20 mm).

Satin peak-to-peak spacing already matched (0.41 vs 0.40-0.50 mm); it is unchanged.

Still open, in order of value:
1. **Too much satin** (partly fixed 2026-12-24). The professionals fill almost everything
   and use satin only for narrow borders and even strokes. Areas over 3 mm wide now fill
   unless they are an even column up to 6.5 mm (letters, bands) or a stroke network (see
   the classification table). Satin stitches at least 1.5 mm long, summed over the 14
   designs: professional 6.6k, before 20.6k, now 12.1k. Stitches 109.8k -> 106.1k
   (professional 83.2k), trims 252 -> 218, median time ratio 1.24 -> 1.16. What's left of
   the satin excess is narrow (< 1.5 mm) satin, 31.9k stitches vs 0.8k: outlines, item 2.
   JungleFlora (12.9k vs 5.8k) is mostly a benchmark artifact: its white highlight strokes
   sit on top of the red fill in the real design, but in the flattened image they cut the
   petals into a lace of thin strips, which we satin as a stroke network.
   Side effect: more fill means more tatami row turns, and some are 0.3-0.5 mm. Short
   stitches went from 1,746 to 1,877 over the set (median ratio 2.36 -> 2.8); the fix
   belongs in fill row-end handling, not classification.
2. ~~**Thin outlines.**~~ Fixed (outline branch + `lines.py`): thin outlines that thicken
   at jags/junctions, and lines ending in dots, now sew as one routed running/bean line.
   Benchmark, median ours/pro: stitches 1.25 -> 0.97, est. time 1.24 -> 0.98, trims 3.25 ->
   2.0, jumps 2.16 -> 1.5, satin share 23.8 -> 12.0; bear 13.9k -> 11.3k stitches (pro
   11.3k), 38 -> 16 trims. Uniform lines 1.1-2.5 mm wide stay narrow satin (the
   professionals use satin from ~1.5 mm). Short stitches: 2.36 -> 2.84 median ratio, but
   only because SwirlyButterflies' pro value is tiny (0.3%; ours 1.3%).
3. **Remaining trims** (2.3x, was 3.25x). Retracing same-color stitching and the
   exact ribbon check cut them by 29% (CuddleBear 38 -> 19, JungleFlora 52 -> 39, Bunnies
   37 -> 26, hohoho 28 -> 26, Monkey 35 -> 30). Visible travel stays a hairline (<= 0.3 mm² bare
   fabric, <= 0.2 mm² other color per design, vs <= 0.08 / 0.04 before). What is left:
   long jumps between separate motifs (stars, flowers 30-50 mm apart), which digitizers
   avoid by sequencing, and moves where the only connection would show. Next: order pieces
   by geometric distance and choose entry/exit points (sequencing.py uses one anchor point
   per object), and route outline networks as one path.
4. ~~**Short stitches.**~~ Fixed: after the satin and outline changes, 6.3k of 6.7k raw
   stitches under 0.5 mm came from tatami row ends (rows clipped at the shape edge), not
   satin. Raising the global minimum stitch from 0.45 to 0.55 mm took the median ratio
   from 3.0x to 1.05x the professionals; 0.65 mm gained nothing more. Lettering fonts are
   unaffected (same stitch counts).
5. One extra color block: a thread is sometimes split in two by a layering constraint.

## Known weaknesses

1. **Satin quality at junctions and corners** comes from a raster skeleton. T and Y
   junctions get a butt joint and sharp corners are split. This is better than fans,
   but it is not how a human digitizes: there are no mitered corners, no short-short
   satins on curves, and an occasional leftover fan where three strokes meet (the cat's
   tail joining the body).
2. **The stitch-type thresholds are heuristics.** Elongation 1.8, the 3 / 6.5 mm satin
   limits, the column and network tests and the limb rules were tuned on synthetic images
   and the 14-design benchmark. Real clip art with gradients or
   outlines drawn as separate colors will hit cases where a fill would read better than
   a satin, or the reverse. The density metric is calibrated against Ink/Stitch's fonts,
   not against fabric tests.
3. **Not yet verified on the machine.** We haven't checked how the SE700 or Artspira
   handle trims (we now write commercial-style flags: trim-jump only for cuts), whether push/pull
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
