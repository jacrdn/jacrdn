# Embroidery Studio — Spec (draft v0.1, 2026-12-16)

A web app at **jacrdn.com/embroidery** that turns photos, clip art, text and agent-made
geometry into clean **PES** files for a Brother **SE700** and the **Artspira** app.
It is its own product: it shares only hosting with jacrdn.com, not the site's design.

Status: **awaiting Jack's approval. No code yet.**

---

## 1. Users and constraints

| | |
|---|---|
| Main user | Jack's mother, mostly on an **iPhone (Safari)**, sometimes a **MacBook** |
| Machine | Brother **SE700**: one needle, **4×4" hoop (100×100 mm max area)**, Wi-Fi + USB |
| Transfer | Download PES on the phone → **Artspira → import** → send to the machine over Wi-Fi |
| Typical designs | Names and text, animals, clip art |
| Agents | Her Claude or Codex agent, driving the UI in a browser **or** calling the HTTP API |
| Budget | Free/open-source libraries only; hosting should cost ~$0 (see §8) |

Each color change on a single-needle machine means rethreading by hand, so **fewer colors is
always better.** Defaults should push toward 3–6 colors.

---

## 2. Where it lives (site isolation)

- New route `/embroidery`, built into the existing Next.js site in this repo.
- **No changes** to the homepage, Nav, blog, or any existing page or style.
- The tool keeps its own styling inside a wrapper. It resets the site's peach/red colors,
  fonts and cursor, using a neutral tool interface (light gray workspace, system font,
  real colors shown accurately).
- Not linked from the main site. Pages include `noindex` so search engines skip them.
- The repo's CLAUDE.md design rules (two colors, site fonts, GSAP) are for the portfolio.
  Jack has made `/embroidery` an explicit exception, and a short note saying so will be
  added to CLAUDE.md in phase 1 so later sessions don't apply portfolio rules here.

```
src/app/embroidery/            ← pages (UI, client-side)
src/embroidery/                ← editor modules (TypeScript, Canvas 2D)
api/embroidery/                ← Python serverless functions (Vercel)
engine/                        ← Python digitizing engine package (shared by API + tests)
public/embroidery/agents.txt   ← agent instructions, served at /embroidery/agents.txt
public/embroidery/openapi.json ← machine-readable API description
docs/embroidery/               ← this spec, algorithm notes, stitch-out log
```

---

## 3. User flow (4 steps, phone-first)

A step bar at the top with four steps: **1 Edit, 2 Threads, 3 Size, 4 Export** (no arrow
characters in the labels, following the repo's copy convention). She can go back to any
step without losing work. Everything is saved automatically in the browser on her device
(IndexedDB), so closing Safari doesn't lose a design.

### Step 1 — Edit (all in the browser; the photo isn't uploaded yet)
- **Upload** from Photos or Files (JPG, PNG, HEIC, SVG). **Paste** works on the MacBook.
- **Zoom / pan:** pinch and drag on iPhone; trackpad and scroll on Mac. Fit-to-screen button.
- **Crop:** free, or locked to square (matches the 4×4 hoop).
- **Selections** (like Photopea):
  - Rectangle, ellipse, freehand **lasso**, polygon lasso
  - Add / subtract / invert selection
  - Actions: **Delete** (becomes transparent, so it isn't stitched), **Keep only selection**
- **Color select (confirmed reading):**
  1. Optionally draw a lasso to limit the area. With no lasso, the whole image is used.
  2. Tap a color inside it.
  3. Every pixel close to that color (adjustable **tolerance** slider; **touching-only**
     or **everywhere** toggle) gets selected.
  4. Delete it, or keep only it.

  Typical uses: remove a background, remove speckles, drop a color without touching it elsewhere.
- **Background remover** shortcut: color select on the corner color, everywhere, then delete.
- **Undo / redo** (at least 30 steps).

### Step 2 — Threads
- The image is reduced to **N colors** (default chosen automatically, 3–8, adjustable).
  Each color is matched to the **nearest Brother thread** (shown with name and number,
  e.g. "Brother #900 Red") using a color-difference formula that matches human vision.
- **Preview** shows simulated stitches, not pixels, so she sees roughly what will come out.
- **Palette panel:**
  - Tap two or more swatches, then **Merge** (one thread for all of them).
  - **Auto-merge** slider: "merge colors that look alike."
  - Swap a swatch to a different Brother thread, or mark it **don't stitch** (e.g. fabric color).
  - Live counters: **colors / estimated stitches / estimated time**.
- Specks too small to stitch (under ~1–2 mm² at final size) are cleaned up automatically,
  with a toggle to show what was removed.

### Step 3 — Size
- **Hoop view:** 4×4" (100×100 mm) outline, the area the machine can actually stitch,
  millimeter/inch **grid**, **rulers**, **center crosshair** (matches the hoop's center marks),
  and snap-to-center.
- Resize with drag handles or by typing exact width/height (mm or in); lock aspect ratio.
- Rotate in 90° steps and freely; mirror.
- **Warnings** that update as she resizes: too big for the hoop; detail too small to stitch
  at this size; text too small (under ~5 mm tall); stitch count too high.

### Step 4 — Export
- **Convert** sends the design to the engine (§5) and shows:
  - the final stitch preview, which can play back the stitching in sewing order
  - a **color order list** (thread names in sewing order, so she can line up spools)
  - stats: stitches, colors, trims, size in mm, estimated sewing time
  - any quality warnings
- **Download PES** (named `design-name_100x80mm_5colors.pes`), then a short "Open in
  Artspira" guide for the iPhone (Files → Share → Artspira).
- Optional: also download DST, and a PNG preview to text or keep.

---

## 4. Login (simple shared password)

- The **pages and agents.txt are public** and cost nothing to serve. Only the **conversion
  API** (the part that costs server time) needs the password.
- **Asked once, up front** (changed 2026-12-17 at Jack's request): the first time the page opens on a
  device, a password screen comes before anything else. Correct password → the server sets a secure
  cookie that lasts **1 year**, and there is no prompt at Export. The server still checks that cookie
  silently on every conversion; if it's ever missing (password changed), she's sent back to the start screen. She types it once per device. The form is set up so the
  iPhone's saved passwords (Keychain) can autofill it.
- One password, set by Jack as a Vercel environment variable (stored hashed). Changing
  it logs everyone out.
- Agents send the same password in the request header (`Authorization: Bearer …`).
  agents.txt tells the agent to **ask her for it** and never write it into files.
- Protection against guessing: slow comparison, plus a per-IP attempt limit. A wrong password
  costs us almost nothing because it never reaches the engine.

---

## 5. Digitizing engine (Python, v1; improved over time)

**Input:**
- the cleaned image with transparency and the confirmed color palette (thread
  numbers) from the UI, **or** vector input (SVG / JSON shapes) from agents
- the target size in mm
- options (density preset, etc.)

**Output:** PES (+ optional DST), a stitch-plan JSON for the preview, and a quality report.

Pipeline (v1):
1. **Regions:** split the palette image into areas, one per thread color. Merge or remove
   specks below the minimum stitchable area for the chosen size.
2. **Trace:** turn each area into outlines with vtracer, smooth them, and simplify the points.
   Vector input skips this step.
3. **Stitch type by width:** measure each area's width along its centerline.
   - < ~1 mm: running or triple stitch, or drop it (with a warning)
   - ~1–8 mm: **satin** along the centerline
   - > ~8 mm: **fill (tatami)**
4. **Angles:** fills follow the area's long axis, or the main edge direction in the original
   image (e.g. fur). Neighboring areas get different angles. Satin runs across the centerline.
5. **Physics:**
   - underlay: edge run plus zigzag (satin) or a cross-grain fill layer (fills)
   - pull compensation: widen ~0.2–0.4 mm against the pull direction
   - overlap: lower layers extend under upper layers so no gaps open up
6. **Sequencing:**
   - back to front, ordered by which areas sit inside or on top of others
   - colors grouped so each thread is used once, where layering allows
   - shortest travel within a color
   - short moves become hidden travel stitches; long moves become trims
7. **Quality checks:** fails or warns on:
   - outside the hoop
   - too many stitches for the area
   - stitches < 0.3 mm or > 7 mm
   - too many trims or color changes
   - details or text too small for this size
8. **Write files** with pyembroidery: PES (version 6, which Artspira and the SE700 accept)
   with the Brother thread table.

**Text** (names are a top use, phase 3): typed text, not text traced from an image. It's
stitched as satin from fonts that people have digitized for embroidery, so small lettering
stays readable.

**Libraries** (all open source):
- **pyembroidery** (MIT): reading and writing PES and other stitch files
- **shapely** (BSD): shape geometry
- **numpy**, **scikit-image** (BSD), **OpenCV headless** (Apache-2): image processing
- **vtracer** (MIT): tracing images into outlines
- **networkx** (BSD): path planning

**Ink/Stitch** (GPL-3) is an option that phase 0 will test. If its stitch code runs on a
server without the Inkscape app, we use its fills and satin routing. Using it means the
engine folder must be licensed GPL-3. That's fine for a personal tool; Jack confirms.

---

## 6. HTTP API (used by the UI and by agents)

Base: `https://jacrdn.com/api/embroidery`. JSON in/out, files as base64 or multipart.
Nothing is stored on the server: each request is processed and discarded.

| Endpoint | Purpose |
|---|---|
| `POST /login` | password → cookie (UI) |
| `GET /threads` | Brother thread palette (number, name, RGB) |
| `POST /digitize/image` | palette image + size + options → PES, stitch plan, quality report |
| `POST /digitize/vector` | SVG or JSON shapes (with thread numbers) + size → same outputs |
| `POST /preview` | same input, but returns only stats and a preview, no PES (fast iteration) |
| `POST /text` (phase 3) | text + font + size + thread → same outputs |
| `GET /health` | status check |

The **JSON shapes format** lets agents describe designs directly: circles, polygons,
paths, lines and text, each with a thread number, an optional stitch type and an optional
angle. All units are mm, measured from the hoop center.

---

## 7. agents.txt (served at /embroidery/agents.txt)

Plain text, written for Claude and Codex agents. Contents:
1. What the tool is for: Brother SE700, 4×4" hoop, PES → Artspira.
2. **Two ways to work:**
   - **API** (preferred): endpoints, auth header, example `curl` calls, the JSON shapes
     format with worked examples (snowflake, monogram, paw print)
   - **Browser:** the steps, with stable `data-agent` labels on every control so agents
     can click reliably. The page also exposes `window.embroidery` with the same actions
     for browser agents.
3. **Design rules for embroidery** (what agents get wrong):
   - stay inside 100×100 mm
   - nothing narrower than 1 mm; text at least 5 mm tall
   - prefer 2–6 colors, since each one means rethreading by hand
   - no gradients
   - closed shapes for fills, strokes become satin or running stitch
   - stitch-count guidance by size
4. **Workflow etiquette:**
   - ask her for the password; never store it in files
   - call `/preview` and iterate before the final export
   - show her the preview PNG before handing over the PES
   - save the PES where she can AirDrop or open it in Artspira
5. Troubleshooting: common errors and what to change.

A short pointer is also added at `jacrdn.com/llms.txt` → agents.txt. It's a one-line file
that doesn't affect the site.

---

## 8. Hosting and cost

- Same Vercel project as jacrdn.com. The UI is static, so it's free.
- The engine runs as **one Vercel Python function** (`api/embroidery/index.py`). Limits:
  **225 MB function bundle** (the effective limit measured with `vercel build`; the "500 MB"
  in Vercel's docs needs the beta large-functions flag, which we're avoiding), 2 GB memory,
  300 s maximum per request on Hobby, and 4.5 MB request/response bodies. Engine dependencies
  are kept under 200 MB (no opencv, scipy or scikit-image). Expected request time: 2–15 s.
- **Expected cost: $0.** Family-level use is far below the free allowance. If the account
  is on the Hobby plan, Vercel **pauses** rather than charging when a limit is hit. Jack's
  plan gets checked in phase 0.
- The password keeps strangers from using up the allowance.
- Fallback if Vercel can't run the engine (package too large, Python and Next.js not
  coexisting): one container on AWS Lambda. Still ~$0 at this volume.

---

## 9. Phases

| Phase | What ships | Done when |
|---|---|---|
| **0 Spike** | Vercel Python + Next.js in one project; engine libraries fit; Ink/Stitch-without-Inkscape test; a test PES | **Mom imports a generated test PES in Artspira and it stitches on the SE700** |
| **1 Core loop** | Engine v1 + API + password + basic UI (upload → threads → size → PES) | A real clip-art image goes end-to-end on her iPhone and stitches cleanly |
| **2 Editor** | Crop, selections, lasso color select, undo, merge palette, stitch preview, hoop guides | The full §3 flow works on iPhone and Mac |
| **3 Agents + text** | `/digitize/vector`, `/text`, agents.txt, openapi.json, `window.embroidery` | A Claude agent, given only the agents.txt URL, makes a geometric design → PES |
| **4 Tuning** | Algorithm improved from stitch-out photos; presets (cotton / knit / towel) | Ongoing; results logged in `docs/embroidery/stitch-log.md` |

**Testing:**
- engine unit tests (geometry, stitch-length limits, files that read back correctly)
- a set of reference images (name, animal, clip art) with stitch-count and trim
  thresholds that must not get worse
- Playwright UI tests at iPhone and MacBook screen sizes
- real stitch-outs by Mom, photographed and logged

---

## 10. Out of scope (for now)

Multiple hoop sizes and splitting designs across hoops; other machine brands; user accounts;
storing designs on the server; editing existing PES files (possible later); sending files to
the machine directly (Artspira does that).

## 11. Open items for Jack

1. Confirm the SE700 model with Mom (the hoop size drives everything).
2. Okay to license the engine folder GPL-3 if we use Ink/Stitch code?
3. Vercel plan (Hobby or Pro): I'll check in phase 0 with your OK.
4. A text/name tool is included in phase 3, since names are a top use. Keep it?
