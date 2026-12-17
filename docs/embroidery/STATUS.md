# Status: resume notes (2026-12-17, ~00:20 ET)

All three subagents (engine, api, ui) stopped mid-task when they hit the usage limit
(it resets 3:50am ET). Everything is uncommitted on branch `embroidery`. Nothing deployed.

## Done
- SPEC (approved) and CONTRACT (with error table and 4 MB limits) in this folder; HOSTING.md by the api agent.
- Vercel: the CLI is logged in and the repo linked (`.vercel/`, gitignored). Hobby plan, project `jacrdn`.
  Env vars EMBROIDERY_PASSWORD_HASH and EMBROIDERY_SESSION_SECRET are set (Production + Preview, Sensitive).
  The password is the owner's choice (it's known to Jack; never write it to files).
- Jack granted blanket permission to deploy previews AND production for this project.
- `.python-version` = 3.12. `vercel.json`: one function, `api/embroidery/index.py`, plus a rewrite.
- Engine: `engine/embroidery_engine/`, a slimmed requirements list (no opencv, scipy or skimage) and vendored Ink/Stitch (10 MB)
  with 6 fonts. Phase-0 files are in `phase0/` (sampler_v6.pes, verified: PES0060, 80 mm, 3 threads, 3,591 stitches).
- API: 118 tests passing (fake engine), auth, dev server `scripts/embroidery-dev-server.py`.
- UI: the full 4-step flow; 31 Playwright tests pass in mock mode; static build OK.

## In flight when stopped (resume these)
1. **api**: password normalization (`" ".join(pw.split()).casefold()` in hash + verify + Bearer),
   then agents.txt (partial file exists in public/embroidery/), openapi.json, public/llms.txt.
   After normalization lands, RE-HASH the password and `vercel env add ... --force` for both envs.
2. **engine**: final report not received. Verify the tests pass, measure the Linux bundle size (< 200 MB target),
   and copy engine/requirements.txt pins into the root requirements.txt.
3. **ui**: fix the clipped 90°/Mirror buttons on the iPhone Size step; the live test against the real engine;
   a worst-case request size check.
4. **me**:
   - scratch `vercel build` to confirm the bundle size
   - commit on `embroidery`
   - `vercel deploy` (preview) + smoke test (HOSTING.md)
   - WAF rate-limit rule on /api/embroidery/login (Hobby: 1 rate-limit rule)
   - merge to main and push = production
   - send Jack the link and the phase-0 sampler for Mom
