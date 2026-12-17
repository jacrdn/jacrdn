// Against the real local API (not mock). Skipped unless EMB_LIVE_URL is set, e.g.:
//   python3.12 scripts/embroidery-dev-server.py --fake-engine        (API on :3001)
//   NEXT_PUBLIC_EMBROIDERY_API_BASE=http://localhost:3001/api/embroidery npx next dev -p 3000
//   EMB_LIVE_URL=http://localhost:3000 EMB_LIVE_PASSWORD=embroidery-dev npx playwright test live-api
import { expect, test } from "@playwright/test";
import { FIXTURE, shot, state } from "./helpers";

const LIVE = process.env.EMB_LIVE_URL;
const PASSWORD = process.env.EMB_LIVE_PASSWORD || "embroidery-dev";

test.skip(!LIVE, "set EMB_LIVE_URL to run against a local API");

test("password up front, then convert through the real API", async ({ page }, info) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${LIVE}/embroidery`);
  await expect(page.locator('[data-agent="embroidery-studio"]')).toHaveAttribute("data-ready", "1", { timeout: 60_000 });

  // the password is asked first, when the page opens
  const pw = page.locator('[data-agent="password-input"]');
  await expect(pw).toBeVisible({ timeout: 15_000 });
  await pw.fill("definitely-wrong");
  await page.click('[data-agent="password-submit"]');
  await expect(page.getByText("That password didn't work.")).toBeVisible({ timeout: 15_000 });
  await pw.fill(PASSWORD);
  await page.click('[data-agent="password-submit"]');
  await expect(page.locator('[data-agent="password-gate"]')).toHaveCount(0);
  await page.setInputFiles('[data-agent="upload-input"]', FIXTURE);
  await expect.poll(async () => (await state(page)).image?.width).toBe(640);
  await page.click('[data-agent="remove-background"]');
  await page.evaluate(() => (window as unknown as { embroidery: { setColors(n: number): Promise<unknown> } }).embroidery.setColors(4));
  await page.click('[data-agent="step-export"]');
  await page.click('[data-agent="convert"]');
  // no second password prompt at export
  await expect(page.locator('[data-agent="password-gate"]')).toHaveCount(0);

  // either a result or a friendly error (the engine may be partial); never a raw code
  await expect(page.locator('[data-agent="download-pes"], [data-agent="convert-error"]').first()).toBeVisible({ timeout: 120_000 });
  await shot(page, info, "30-live-api-result");
  const st = await state(page);
  if (st.convert_error) {
    expect(st.convert_error).not.toMatch(/[a-z]+_[a-z]+|http_\d+/);
    console.log("live convert error:", st.convert_error);
  } else {
    expect(st.result.colors.length).toBeGreaterThan(0);
    expect(st.result.has_pes).toBe(true);
    console.log("live result:", JSON.stringify(st.result.report));
  }
  expect(errors).toEqual([]);
});
