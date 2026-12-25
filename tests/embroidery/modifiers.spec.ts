// Selection modifier keys: Shift adds, Option/Alt subtracts, on every selection tool,
// without changing the New / Add / Subtract buttons. Touch behavior is unchanged.
import { expect, test, type Page } from "@playwright/test";
import { dragImage, open, shot, state, tapImage, upload } from "./helpers";

const sel = async (page: Page): Promise<number> => (await state(page)).selection_pixels ?? 0;
const pressed = (page: Page, m: string) => page.locator(`[data-agent="select-mode-${m}"]`).getAttribute("aria-pressed");

test.describe("desktop modifiers", () => {
  test.skip(({ isMobile }) => isMobile, "keyboard modifiers are a desktop feature");

  test("color tool: Shift-click adds, Option-click removes", async ({ page }, info) => {
    await open(page);
    await upload(page);
    await page.click('[data-agent="tool-color"]');
    await expect(page.locator('[data-agent="select-mode-tip"]')).toBeVisible();
    expect(await pressed(page, "new")).toBe("true");

    await tapImage(page, 100, 190); // red ring
    const red = await sel(page);
    expect(red).toBeGreaterThan(20000);

    // Shift held: badge and held Add button, panel mode stays New
    await page.keyboard.down("Shift");
    await expect(page.locator('[data-agent="select-mode-badge"]')).toHaveText("+ Add");
    await expect(page.locator('[data-agent="select-mode-add"]')).toHaveAttribute("data-held", "true");
    await tapImage(page, 180, 190); // yellow centre
    await shot(page, info, "30-shift-click-adds");
    await page.keyboard.up("Shift");
    await expect(page.locator('[data-agent="select-mode-badge"]')).toHaveCount(0);
    const both = await sel(page);
    expect(both).toBeGreaterThan(red + 3000);
    expect(await pressed(page, "new")).toBe("true");

    // Option-click removes the yellow again
    await page.keyboard.down("Alt");
    await expect(page.locator('[data-agent="select-mode-badge"]')).toHaveText("\u2212 Subtract");
    await tapImage(page, 180, 190);
    await page.keyboard.up("Alt");
    expect(await sel(page)).toBe(red);

    // Shift + Option together: the panel's mode (New) wins
    await page.keyboard.down("Shift");
    await page.keyboard.down("Alt");
    await expect(page.locator('[data-agent="select-mode-badge"]')).toHaveCount(0);
    await tapImage(page, 180, 190);
    await page.keyboard.up("Alt");
    await page.keyboard.up("Shift");
    const yellow = await sel(page);
    expect(yellow).toBeLessThan(red);
    expect(yellow).toBeGreaterThan(3000);

    // A plain click still replaces the selection
    await tapImage(page, 100, 190);
    expect(await sel(page)).toBe(red);
  });

  test("rect / ellipse / lasso: Shift-drag adds, Option-drag subtracts", async ({ page }) => {
    await open(page);
    await upload(page);
    await page.click('[data-agent="tool-rect"]');
    await dragImage(page, [[340, 90], [580, 250]]);
    const box = await sel(page);
    expect(box).toBeGreaterThan(30000);

    await page.keyboard.down("Shift");
    await dragImage(page, [[20, 20], [120, 120]]);
    await page.keyboard.up("Shift");
    const added = await sel(page);
    expect(added).toBeGreaterThan(box + 9000);

    await page.keyboard.down("Alt");
    await dragImage(page, [[20, 20], [120, 120]]);
    await page.keyboard.up("Alt");
    expect(await sel(page)).toBe(box);

    // Option-click without dragging doesn't clear the selection
    await page.keyboard.down("Alt");
    await tapImage(page, 600, 400);
    await page.keyboard.up("Alt");
    expect(await sel(page)).toBe(box);

    await page.click('[data-agent="tool-ellipse"]');
    await page.keyboard.down("Alt");
    await dragImage(page, [[400, 120], [520, 220]]);
    await page.keyboard.up("Alt");
    const minusOval = await sel(page);
    expect(minusOval).toBeLessThan(box);
    expect(minusOval).toBeGreaterThan(0);

    await page.click('[data-agent="tool-lasso"]');
    await page.keyboard.down("Shift");
    await dragImage(page, [[60, 190], [180, 60], [310, 190], [180, 320], [60, 190]]);
    await page.keyboard.up("Shift");
    expect(await sel(page)).toBeGreaterThan(minusOval + 30000);
    expect(await pressed(page, "new")).toBe("true");
  });

  test("polygon keeps the modifier held at its first corner", async ({ page }, info) => {
    await open(page);
    await upload(page);
    await page.click('[data-agent="tool-rect"]');
    await dragImage(page, [[340, 90], [580, 250]]);
    const box = await sel(page);

    await page.click('[data-agent="tool-polygon"]');
    await page.keyboard.down("Shift");
    await tapImage(page, 340, 280);
    await page.keyboard.up("Shift");
    // still shown as Add while the shape is open
    await expect(page.locator('[data-agent="select-mode-badge"]')).toHaveText("+ Add");
    for (const [x, y] of [[620, 280], [620, 320], [340, 320]] as [number, number][]) await tapImage(page, x, y);
    await shot(page, info, "31-polygon-shift-open");
    await tapImage(page, 340, 280);
    await expect.poll(() => sel(page)).toBeGreaterThan(box + 9000);
    await expect(page.locator('[data-agent="select-mode-badge"]')).toHaveCount(0);

    // Next polygon without a modifier replaces again (New). Pause first: a 2nd tap on the first
    // point right after closing is treated as the rest of a double-tap.
    await page.waitForTimeout(450);
    for (const [x, y] of [[340, 280], [620, 280], [620, 320], [340, 320], [340, 280]] as [number, number][]) await tapImage(page, x, y);
    // the first-point tap closes after the double-tap window
    await expect.poll(() => sel(page)).toBeLessThan(box);
    const strip = await sel(page);
    expect(strip).toBeGreaterThan(9000);
  });

  test("agent API takes a mode", async ({ page }) => {
    await open(page);
    await upload(page);
    type Api = {
      selectColor(o: object): Promise<{ selected_pixels: number }>;
      selectShape(o: object): Promise<{ selected_pixels: number }>;
    };
    const r = await page.evaluate(async () => {
      const e = (window as unknown as { embroidery: Api }).embroidery;
      const red = (await e.selectColor({ x: 100, y: 190 })).selected_pixels;
      const both = (await e.selectColor({ x: 180, y: 190, mode: "add" })).selected_pixels;
      const back = (await e.selectColor({ x: 180, y: 190, mode: "subtract" })).selected_pixels;
      const rect = (await e.selectShape({ shape: "rect", x: 0, y: 0, width: 100, height: 100, mode: "add" })).selected_pixels;
      const poly = (await e.selectShape({ shape: "polygon", points: [[0, 0], [100, 0], [100, 100], [0, 100]], mode: "subtract" })).selected_pixels;
      const fresh = (await e.selectShape({ shape: "ellipse", x: 0, y: 0, width: 50, height: 50 })).selected_pixels;
      return { red, both, back, rect, poly, fresh };
    });
    expect(r.both).toBeGreaterThan(r.red);
    expect(r.back).toBe(r.red);
    expect(r.rect).toBe(r.red + 10000);
    expect(r.poly).toBe(r.red);
    expect(r.fresh).toBeLessThan(2500);
    expect(await pressed(page, "new")).toBe("true");
  });
});

test("touch: no keyboard tip, plain taps keep the panel mode", async ({ page, isMobile }) => {
  test.skip(!isMobile, "phone only");
  await open(page);
  await upload(page);
  await page.click('[data-agent="tool-color"]');
  await expect(page.locator('[data-agent="select-mode-tip"]')).toBeHidden();
  await tapImage(page, 100, 190);
  const red = await sel(page);
  await tapImage(page, 180, 190);
  const yellow = await sel(page);
  expect(yellow).toBeLessThan(red);
  await page.click('[data-agent="select-mode-add"]');
  await tapImage(page, 100, 190);
  expect(await sel(page)).toBeGreaterThan(red);
  await expect(page.locator('[data-agent="select-mode-badge"]')).toHaveCount(0);
});
