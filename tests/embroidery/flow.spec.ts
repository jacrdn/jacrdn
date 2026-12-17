// The main flow at iPhone 14 (WebKit) and MacBook (Chromium), against the mock API:
// upload, color-select delete, 4 colors, merge two, size to 80 mm, convert, download.
import { expect, test } from "@playwright/test";
import { open, shot, state, tapImage, upload } from "./helpers";

test("full flow: upload to PES download", async ({ page }, info) => {
  const phone = info.project.name === "iphone";
  if (phone) {
    // Record what the Web Share API is asked to share (Playwright's WebKit has no share sheet).
    await page.addInitScript(() => {
      const w = window as unknown as { __shared: string[] };
      w.__shared = [];
      Object.defineProperty(navigator, "canShare", { value: (d: { files?: File[] }) => !!d.files?.length, configurable: true });
      Object.defineProperty(navigator, "share", {
        value: async (d: { files: File[] }) => {
          w.__shared.push(`${d.files[0].name}|${d.files[0].size}`);
        },
        configurable: true,
      });
    });
  }
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await open(page);
  await shot(page, info, "00-start");

  // 1. Edit: upload, color-select the background (touching only), delete it
  await upload(page);
  await shot(page, info, "01-edit-uploaded");
  await page.click('[data-agent="tool-color"]');
  await expect(page.locator('[data-agent="tool-color"]')).toHaveAttribute("aria-pressed", "true");
  await page.click('[data-agent="color-scope-touching"]');
  await tapImage(page, 8, 8);
  await expect.poll(async () => (await state(page)).selection_pixels).toBeGreaterThan(100000);
  await shot(page, info, "02-edit-color-selected");
  await page.click('[data-agent="action-delete"]');
  await expect.poll(async () => (await state(page)).can_undo).toBe(true);
  expect((await state(page)).selection_pixels).toBe(0);
  await shot(page, info, "03-edit-background-deleted");

  // 2. Threads: auto palette, then 4 colors, then merge two
  await page.click('[data-agent="next-step"]');
  await expect(page.locator('[data-agent="panel-threads"]')).toBeVisible();
  await expect.poll(async () => (await state(page)).palette.length).toBeGreaterThan(2);
  await shot(page, info, "04-threads-auto");
  for (let i = 0; i < 12; i++) {
    const n = Number(await page.locator('[data-agent="colors-count"]').textContent());
    if (n === 4) break;
    await page.click(n > 4 ? '[data-agent="colors-minus"]' : '[data-agent="colors-plus"]');
    await page.waitForTimeout(150);
  }
  await expect(page.locator('[data-agent="colors-count"]')).toHaveText("4");
  await expect.poll(async () => (await state(page)).palette.length).toBe(4);
  await expect(page.locator('[data-agent="count-colors"]')).toHaveText("4");
  await shot(page, info, "05-threads-4-colors");
  await page.click('[data-agent="swatch-0"]');
  await page.click('[data-agent="swatch-1"]');
  await page.click('[data-agent="merge-selected"]');
  await expect.poll(async () => (await state(page)).palette.length).toBe(3);
  await expect(page.locator('[data-agent="count-colors"]')).toHaveText("3");
  await shot(page, info, "06-threads-merged");

  // 3. Size: type 80 mm wide (aspect locked)
  await page.click('[data-agent="next-step"]');
  await expect(page.locator('[data-agent="hoop-view"]')).toBeVisible();
  const width = page.locator('[data-agent="size-width"]');
  await width.fill("80");
  await width.press("Enter");
  await expect.poll(async () => (await state(page)).size.width_mm).toBe(80);
  const st = await state(page);
  expect(st.warnings.filter((w: { level: string }) => w.level === "error")).toHaveLength(0);
  await shot(page, info, "07-size-80mm");

  // 4. Export: convert, check the result, download
  await page.click('[data-agent="next-step"]');
  await shot(page, info, "08-export-before-convert");
  await page.click('[data-agent="convert"]');
  await expect(page.locator('[data-agent="download-pes"]')).toBeVisible();
  const res = (await state(page)).result;
  expect(res.colors).toHaveLength(3);
  expect(Math.round(res.report.width_mm)).toBe(80);
  await expect(page.locator('[data-agent="color-order"] li')).toHaveCount(3);
  await expect(page.locator('[data-agent="color-order"]')).toContainText("Brother #");
  await shot(page, info, "09-export-result");
  const fileRe = /^clipart_80x\d+mm_3colors\.pes$/;
  expect(res.file_name).toMatch(fileRe);

  if (phone) {
    await page.click('[data-agent="download-pes"]');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __shared: string[] }).__shared.length)).toBe(1);
    const shared = await page.evaluate(() => (window as unknown as { __shared: string[] }).__shared[0]);
    expect(shared.split("|")[0]).toMatch(fileRe);
    expect(Number(shared.split("|")[1])).toBeGreaterThan(0);
  } else {
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click('[data-agent="download-pes"]')]);
    expect(dl.suggestedFilename()).toMatch(fileRe);
  }

  // playback: scrub to the middle, then play
  await page.locator('[data-agent="player-scrub"]').fill("400");
  await page.click('[data-agent="player-play"]');
  await page.waitForTimeout(700);
  await shot(page, info, "10-export-playback");
  await page.click('[data-agent="artspira-help"]');
  await expect(page.getByRole("dialog", { name: "Open in Artspira" })).toBeVisible();
  await shot(page, info, "11-export-artspira-help");
  await page.click('[data-agent="help-close"]');

  expect(errors).toEqual([]);
});
