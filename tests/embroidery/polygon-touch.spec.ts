// Regression: polygon lasso must not close early on touch, and must reconnect to its start.
// Bug (2026-12-17): after the 3rd corner the "Close shape" button appeared under the finger and
// the tap's delayed ghost click hit it, closing a triangle before the shape could be finished.
import { expect, test, type Page } from "@playwright/test";
import { open, state, upload } from "./helpers";

const RECT = [[340, 280], [620, 280], [620, 320], [340, 320]] as const; // 280 x 40 px = 11,200

async function screenPoint(page: Page, x: number, y: number) {
  const st = await state(page);
  const box = (await page.locator('[data-agent="editor-canvas"]').boundingBox())!;
  return { x: box.x + st.view.tx + x * st.view.scale, y: box.y + st.view.ty + y * st.view.scale };
}

async function press(page: Page, touch: boolean, x: number, y: number, dx = 0, dy = 0) {
  const p = await screenPoint(page, x, y);
  if (touch) await page.touchscreen.tap(p.x + dx, p.y + dy);
  else await page.mouse.click(p.x + dx, p.y + dy);
  await page.waitForTimeout(450); // let any ghost click arrive
}

async function freshPolygon(page: Page) {
  await page.click('[data-agent="tool-rect"]'); // switching tools discards an open polygon
  const clear = page.locator('[data-agent="selection-clear"]');
  if (await clear.isEnabled()) await clear.click();
  await page.click('[data-agent="tool-polygon"]');
}

test("polygon stays open until it reconnects to its first point", async ({ page }) => {
  const touch = !!test.info().project.use.hasTouch;
  await open(page);
  await upload(page);

  // 1) four corners, then tap slightly off the first point: closes into the full rectangle
  await freshPolygon(page);
  for (let i = 0; i < RECT.length; i++) {
    await press(page, touch, RECT[i][0], RECT[i][1]);
    if (i === 2) expect((await state(page)).selection_pixels, "closed early after 3 corners").toBe(0);
  }
  expect((await state(page)).selection_pixels).toBe(0);
  await expect(page.locator('[data-agent="polygon-close"]')).toBeVisible();
  await press(page, touch, RECT[0][0], RECT[0][1], 7, 5);
  const full = (await state(page)).selection_pixels;
  expect(full).toBeGreaterThan(10_000);
  expect(full).toBeLessThan(12_400);

  // 2) a tap well away from the first point adds a corner instead of closing
  await freshPolygon(page);
  for (const [x, y] of RECT) await press(page, touch, x, y);
  await press(page, touch, RECT[0][0], RECT[0][1], 22, 18);
  expect((await state(page)).selection_pixels).toBe(0);

  // 3) double-tap on the last corner rounds it; the shape stays open until the first point is tapped
  await freshPolygon(page);
  for (const [x, y] of RECT) await press(page, touch, x, y);
  const last = await screenPoint(page, RECT[3][0], RECT[3][1]);
  if (touch) {
    await page.touchscreen.tap(last.x, last.y);
    await page.waitForTimeout(120);
    await page.touchscreen.tap(last.x + 2, last.y + 1);
  } else await page.mouse.dblclick(last.x, last.y);
  await page.waitForTimeout(450);
  expect((await state(page)).selection_pixels, "double-tap closed the shape").toBe(0);
  await press(page, touch, RECT[0][0], RECT[0][1], 7, 5);
  const rounded = (await state(page)).selection_pixels;
  expect(rounded).toBeLessThan(full);
  expect(rounded).toBeGreaterThan(full - 200);

  // 4) the Close shape button still works when tapped on purpose
  await freshPolygon(page);
  for (const [x, y] of RECT) await press(page, touch, x, y);
  await page.click('[data-agent="polygon-close"]');
  await expect.poll(async () => (await state(page)).selection_pixels).toBeGreaterThan(10_000);
});
