// Edit-step tools: selections, add/subtract/invert, keep only, undo/redo, crop, pinch zoom.
import { expect, test } from "@playwright/test";
import { dragImage, open, shot, state, tapImage, upload } from "./helpers";

test("selection tools, undo/redo and crop", async ({ page }, info) => {
  await open(page);
  await upload(page);

  // Box select (new), then subtract an oval from it
  await page.click('[data-agent="tool-rect"]');
  await dragImage(page, [[340, 90], [580, 250]]);
  const boxSel = (await state(page)).selection_pixels;
  expect(boxSel).toBeGreaterThan(30000);
  await page.click('[data-agent="tool-ellipse"]');
  await page.click('[data-agent="select-mode-subtract"]');
  await dragImage(page, [[400, 120], [520, 220]]);
  const sub = (await state(page)).selection_pixels;
  expect(sub).toBeLessThan(boxSel);
  expect(sub).toBeGreaterThan(0);
  await shot(page, info, "20-edit-box-minus-oval");

  // Keep only (selection), undo, redo
  await page.click('[data-agent="action-keep"]');
  await expect.poll(async () => (await state(page)).can_undo).toBe(true);
  await page.click('[data-agent="undo"]');
  await expect.poll(async () => (await state(page)).can_redo).toBe(true);
  await page.click('[data-agent="redo"]');
  await expect.poll(async () => (await state(page)).can_redo).toBe(false);
  await page.click('[data-agent="undo"]');

  // Freehand lasso (new) around the red circle, then invert
  await page.click('[data-agent="select-mode-new"]');
  await page.click('[data-agent="tool-lasso"]');
  await dragImage(page, [[60, 190], [180, 60], [310, 190], [180, 320], [60, 190]]);
  const lasso = (await state(page)).selection_pixels;
  expect(lasso).toBeGreaterThan(30000);
  await page.click('[data-agent="selection-invert"]');
  expect((await state(page)).selection_pixels).toBe(640 * 440 - lasso);
  await page.click('[data-agent="selection-clear"]');

  // Polygon lasso: tap 4 corners, close on the first point
  await page.click('[data-agent="tool-polygon"]');
  for (const [x, y] of [[340, 280], [620, 280], [620, 320], [340, 320]] as [number, number][]) await tapImage(page, x, y);
  await expect(page.locator('[data-agent="polygon-close"]')).toBeVisible();
  await tapImage(page, 340, 280);
  await expect.poll(async () => (await state(page)).selection_pixels).toBeGreaterThan(9000);
  await shot(page, info, "21-edit-polygon");

  // Color select limited to that polygon: picks only the black bar inside it
  await page.click('[data-agent="tool-color"]');
  expect((await state(page)).color_select.limited).toBe(true);
  await page.click('[data-agent="color-scope-everywhere"]');
  await tapImage(page, 450, 300);
  const bar = (await state(page)).selection_pixels;
  expect(bar).toBeGreaterThan(2000);
  expect(bar).toBeLessThan(4000);
  await shot(page, info, "22-edit-color-in-lasso");
  await page.click('[data-agent="action-delete"]');

  // Square crop, then undo restores the size
  await page.click('[data-agent="tool-crop"]');
  await page.click('[data-agent="crop-square"]');
  await dragImage(page, [[50, 50], [400, 300]]);
  await expect(page.locator('[data-agent="crop-apply"]')).toBeEnabled();
  await shot(page, info, "23-edit-crop");
  await page.click('[data-agent="crop-apply"]');
  await expect.poll(async () => (await state(page)).image.width).not.toBe(640);
  const cropped = (await state(page)).image;
  expect(cropped.width).toBe(cropped.height);
  expect(cropped.width).toBeGreaterThan(300);
  await page.click('[data-agent="undo"]');
  await expect.poll(async () => (await state(page)).image.width).toBe(640);
});

test("undo history holds at least 30 steps", async ({ page }) => {
  await open(page);
  await upload(page);
  // 35 small deletions through the agent API, then 30 undos
  const n = await page.evaluate(async () => {
    const e = (window as unknown as { embroidery: Record<string, (...a: unknown[]) => Promise<unknown>> }).embroidery;
    let ok = 0;
    for (let i = 0; i < 35; i++) {
      await e.crop({ x: 0, y: 0, width: 640 - i, height: 440 - i });
      ok++;
    }
    return ok;
  });
  expect(n).toBe(35);
  expect((await state(page)).image.width).toBe(606);
  for (let i = 0; i < 30; i++) await page.click('[data-agent="undo"]', { timeout: 5000 });
  await expect.poll(async () => (await state(page)).image.width).toBe(636);
  expect((await state(page)).can_undo).toBe(true);
});

test("pinch and wheel zoom", async ({ page }) => {
  await open(page);
  await upload(page);
  const s0 = (await state(page)).view.scale;
  // two synthetic touch pointers moving apart
  await page.evaluate(() => {
    const c = document.querySelector('[data-agent="editor-canvas"]') as HTMLCanvasElement;
    const r = c.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const ev = (type: string, id: number, x: number, y: number) =>
      c.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: "touch", clientX: x, clientY: y, bubbles: true, isPrimary: id === 1 }));
    ev("pointerdown", 1, cx - 20, cy);
    ev("pointerdown", 2, cx + 20, cy);
    for (let i = 1; i <= 10; i++) {
      ev("pointermove", 1, cx - 20 - i * 6, cy);
      ev("pointermove", 2, cx + 20 + i * 6, cy);
    }
    ev("pointerup", 1, cx - 80, cy);
    ev("pointerup", 2, cx + 80, cy);
  });
  const s1 = (await state(page)).view.scale;
  expect(s1 / s0).toBeGreaterThan(3);
  await page.click('[data-agent="zoom-fit"]');
  expect((await state(page)).view.scale).toBeCloseTo(s0, 5);
  if (test.info().project.name === "macbook") {
    const box = (await page.locator('[data-agent="editor-canvas"]').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -200);
    await page.keyboard.up("Control");
    await expect.poll(async () => (await state(page)).view.scale).toBeGreaterThan(s0 * 1.5);
  }
});
