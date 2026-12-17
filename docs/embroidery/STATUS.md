# Status (2026-12-17)

**Live:** https://www.jacrdn.com/embroidery (production commit 185c83a, merged from branch `embroidery`).

- API at /api/embroidery (one Vercel Python function, 138 MB bundle, no large-functions flag).
  The password is set by Jack, stored hashed in Vercel env (Production + Preview); the check ignores case and spacing.
- Firewall: rule `Embroidery login rate limit`: 10 requests per 60 s per IP on /api/embroidery/login, returns 429 (the Hobby plan's single rate-limit rule).
- Agent docs: /embroidery/agents.txt, /embroidery/openapi.json, /llms.txt.
- Verified on production: pages 200 (home, blog, privacy unchanged), health, login (wrong password 401, right one 204 + 1-year cookie),
  auth enforced, the vector and text conversions, and the Playwright live flow at iPhone + MacBook (3,129 stitches, about 3 s).
- Tests: engine 44, API 174, UI 31 (mock) + 2 (live).

## Next
1. **Phase-0 stitch-out by Mom:** `phase0/sampler_v6.pes` (fall back to v1). Log the results in `stitch-log.md`.
2. Tune the engine from real stitch-outs (satin corner/junction quality, density, pull compensation). See ALGORITHM.md.
3. Nice-to-haves from the agent reports: crop edge handles, background worker for heavy image ops, DST download in the UI.
