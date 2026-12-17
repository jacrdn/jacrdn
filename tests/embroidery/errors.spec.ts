// Error handling per the CONTRACT error table, with the API faked by route interception
// (no mock mode). Messages must be plain English with no codes.
import { expect, test, type Page, type Route } from "@playwright/test";
import { open, state, upload } from "./helpers";

const DIGITIZE = "**/api/embroidery/digitize/image";
const LOGIN = "**/api/embroidery/login";

async function ready(page: Page) {
  await open(page, "");
  await upload(page);
  await page.click('[data-agent="remove-background"]');
  await page.evaluate(() => (window as unknown as { embroidery: { setColors(n: number): Promise<unknown> } }).embroidery.setColors(4));
  await page.click('[data-agent="step-export"]');
}

async function convertAndReadError(page: Page): Promise<string> {
  await page.click('[data-agent="convert"]');
  const err = page.locator('[data-agent="convert-error"]');
  await expect(err).toBeVisible();
  const text = (await err.textContent()) || "";
  expect(text).not.toMatch(/[a-z]+_[a-z]+|http_\d+|FUNCTION_/);
  return text;
}

test("non-JSON 413 from Vercel: shrinks and retries, then explains", async ({ page }) => {
  const sizes: number[] = [];
  await page.route(DIGITIZE, (route: Route) => {
    const body = route.request().postDataJSON() as { image_png_base64: string };
    const bin = Buffer.from(body.image_png_base64, "base64");
    sizes.push(Math.max(bin.readUInt32BE(16), bin.readUInt32BE(20)));
    return route.fulfill({ status: 413, contentType: "text/plain", body: "Request Entity Too Large\n\nFUNCTION_PAYLOAD_TOO_LARGE" });
  });
  await ready(page);
  const msg = await convertAndReadError(page);
  expect(msg).toContain("too big to send");
  expect(msg).toContain("fewer colors");
  // retries at ~65% of the previous size, never below 300 px, at most 3 attempts
  expect(sizes.length).toBeGreaterThanOrEqual(2);
  expect(sizes.length).toBeLessThanOrEqual(3);
  for (let i = 1; i < sizes.length; i++) {
    expect(sizes[i]).toBeLessThanOrEqual(Math.floor(sizes[i - 1] * 0.65));
    expect(sizes[i]).toBeGreaterThanOrEqual(300);
  }
});

test("413 then success on the smaller retry", async ({ page }) => {
  let calls = 0;
  await page.route(DIGITIZE, async (route: Route) => {
    calls++;
    if (calls === 1) return route.fulfill({ status: 413, contentType: "application/json", body: JSON.stringify({ error: "too_large" }) });
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        pes_base64: Buffer.from("#PES0060").toString("base64"),
        stitch_plan: { bounds_mm: [-10, -10, 10, 10], colors: [{ catalog: "900", name: "Black", hex: "#000000", stitches: [[-10, -10], [10, 10]], jumps_after: [] }] },
        report: { stitch_count: 2, color_changes: 0, trims: 0, jumps: 0, width_mm: 20, height_mm: 20, est_minutes: 1, warnings: [], errors: [] },
      }),
    });
  });
  await ready(page);
  await page.click('[data-agent="convert"]');
  await expect(page.locator('[data-agent="download-pes"]')).toBeVisible();
  expect(calls).toBe(2);
});

test("500 HTML, 422 report, 503 not configured", async ({ page }) => {
  let mode = "500";
  await page.route(DIGITIZE, (route: Route) => {
    if (mode === "500") return route.fulfill({ status: 500, contentType: "text/html", body: "<html><body>FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE</body></html>" });
    if (mode === "422")
      return route.fulfill({
        status: 422,
        contentType: "application/json",
        body: JSON.stringify({
          error: "cannot_digitize",
          detail: "Shapes are too thin at this size.",
          report: { warnings: [{ code: "TOO_SMALL_DETAIL", message: "Some lines are thinner than 1 mm." }], errors: [{ code: "OUT_OF_HOOP", message: "Part of the design is outside the hoop." }] },
        }),
      });
    return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "not_configured" }) });
  });
  await ready(page);
  expect(await convertAndReadError(page)).toContain("went wrong on the server");
  mode = "422";
  const m422 = await convertAndReadError(page);
  expect(m422).toContain("couldn't be turned into stitches");
  expect(m422).toContain("thinner than 1 mm");
  expect(m422).toContain("outside the hoop");
  expect(m422).toContain("too thin at this size");
  mode = "503";
  expect(await convertAndReadError(page)).toContain("isn't set up yet");
  expect((await state(page)).result).toBeNull();
});

test("429 on login shows a wait time from Retry-After", async ({ page }) => {
  await page.route(DIGITIZE, (route: Route) => route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "auth_required" }) }));
  await page.route(LOGIN, (route: Route) =>
    route.fulfill({ status: 429, contentType: "application/json", headers: { "Retry-After": "600" }, body: JSON.stringify({ error: "too_many_attempts" }) }),
  );
  await ready(page);
  await page.click('[data-agent="convert"]');
  await page.locator('[data-agent="password-input"]').fill("guess");
  await page.click('[data-agent="password-submit"]');
  await expect(page.getByText("Too many tries. Please wait about 10 minutes and try again.")).toBeVisible();
});
