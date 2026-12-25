// Polygon tool, Photoshop-style rounded corners: double-click (mouse) or double-tap (touch) on a
// placed corner toggles it between sharp and rounded. Double-clicking never closes the shape.
import { expect, test, type Page } from "@playwright/test";
import { open, shot, state, upload } from "./helpers";

const SQ = [[300, 100], [500, 100], [500, 300], [300, 300]] as const; // 200 x 200 = 40,000 px
// One rounded corner: radius 12% of 200 = 24 px, removes 24² (1 - π/4) ≈ 124 px.

const sel = async (page: Page): Promise<number> => (await state(page)).selection_pixels ?? 0;

async function screenPoint(page: Page, x: number, y: number) {
  const st = await state(page);
  const box = (await page.locator('[data-agent="editor-canvas"]').boundingBox())!;
  return { x: box.x + st.view.tx + x * st.view.scale, y: box.y + st.view.ty + y * st.view.scale };
}

const isTouch = () => !!test.info().project.use.hasTouch;

async function press(page: Page, x: number, y: number) {
  const p = await screenPoint(page, x, y);
  if (isTouch()) await page.touchscreen.tap(p.x, p.y);
  else await page.mouse.click(p.x, p.y);
  await page.waitForTimeout(450); // let any ghost click arrive; keeps taps from pairing up
}

async function double(page: Page, x: number, y: number) {
  const p = await screenPoint(page, x, y);
  if (isTouch()) {
    await page.touchscreen.tap(p.x, p.y);
    await page.waitForTimeout(120);
    await page.touchscreen.tap(p.x + 1, p.y + 2);
  } else await page.mouse.dblclick(p.x, p.y);
  await page.waitForTimeout(450);
}

async function fresh(page: Page) {
  await page.click('[data-agent="tool-rect"]'); // switching tools discards an open polygon
  const clear = page.locator('[data-agent="selection-clear"]');
  if (await clear.isEnabled()) await clear.click();
  await page.click('[data-agent="tool-polygon"]');
}

async function square(page: Page, toggles: Record<number, number> = {}) {
  await fresh(page);
  for (const [x, y] of SQ) await press(page, x, y);
  for (const [i, n] of Object.entries(toggles)) for (let k = 0; k < n; k++) await double(page, ...SQ[+i]);
  expect(await sel(page), "double-click closed the shape").toBe(0);
  await press(page, SQ[0][0], SQ[0][1]);
  return sel(page);
}

test("double-click / double-tap rounds a polygon corner and toggles back", async ({ page }, info) => {
  await open(page);
  await upload(page);

  const sharp = await square(page);
  expect(sharp).toBeGreaterThan(38_500);
  expect(sharp).toBeLessThan(41_500);

  // round corner 2 while drawing (and look at it)
  await fresh(page);
  for (const [x, y] of SQ) await press(page, x, y);
  await double(page, ...SQ[2]);
  await expect(page.locator('[data-agent="polygon-close"]')).toBeVisible();
  expect(await sel(page)).toBe(0);
  await shot(page, info, "40-polygon-rounded-corner-open");
  await press(page, SQ[0][0], SQ[0][1]);
  const one = await sel(page);
  expect(one).toBeLessThan(sharp - 40);
  expect(one).toBeGreaterThan(sharp - 400);

  // the last corner can be rounded too, and the hint explains it
  await fresh(page);
  for (const [x, y] of SQ) await press(page, x, y);
  await expect(page.getByText(isTouch() ? "Double-tap a line to curve it, or a corner to round it." : "Double-click a line to curve it, or a corner to round it.", { exact: false })).toBeVisible();
  await double(page, ...SQ[3]);
  await page.click('[data-agent="polygon-close"]');
  await expect.poll(() => sel(page)).toBeLessThan(sharp - 40);
  expect(await sel(page)).toBeGreaterThan(sharp - 400);

  // toggling twice gives the sharp square back
  expect(await square(page, { 2: 2 })).toBe(sharp);

  // two rounded corners remove about twice as much
  const two = await square(page, { 1: 1, 3: 1 });
  expect(two).toBeLessThan(one - 40);
  expect(two).toBeGreaterThan(sharp - 800);

  // a double-click on empty canvas adds one corner, not two and not a rounded one
  await fresh(page);
  for (const [x, y] of SQ.slice(0, 3)) await press(page, x, y);
  await double(page, ...SQ[3]);
  expect(await sel(page)).toBe(0);
  await press(page, SQ[0][0], SQ[0][1]);
  expect(await sel(page)).toBe(sharp);

  // agent API: same geometry through selectShape({rounded})
  const api = await page.evaluate(async (pts) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const e = (window as any).embroidery;
    const p = pts.map(([x, y]) => [x, y]);
    const flat = (await e.selectShape({ shape: "polygon", points: p, mode: "new" })).selected_pixels;
    const round = (await e.selectShape({ shape: "polygon", points: p, rounded: [0, 1, 2, 3], mode: "new" })).selected_pixels;
    return { flat, round };
  }, SQ.map((p) => [...p]));
  expect(api.flat).toBe(40_000);
  // four 24 px fillets: 4 x 124 ≈ 494 px
  expect(api.round).toBeLessThan(40_000 - 400);
  expect(api.round).toBeGreaterThan(40_000 - 600);
});

test("Enter finishes the polygon on desktop", async ({ page, isMobile }) => {
  test.skip(isMobile, "keyboard is a desktop feature");
  await open(page);
  await upload(page);
  await fresh(page);
  for (const [x, y] of SQ) await press(page, x, y);
  await double(page, ...SQ[1]);
  expect(await sel(page)).toBe(0);
  await page.keyboard.press("Enter");
  const n = await sel(page);
  expect(n).toBeGreaterThan(38_000);
  expect(n).toBeLessThan(41_500);
});

const corners = async (page: Page) =>
  Number(await page.locator('[data-agent="editor-canvas"]').getAttribute("data-polygon-corners"));

async function quickPress(page: Page, x: number, y: number) {
  const p = await screenPoint(page, x, y);
  if (isTouch()) await page.touchscreen.tap(p.x, p.y);
  else await page.mouse.click(p.x, p.y);
}

test("the first corner can be rounded, and a single tap there still closes", async ({ page }) => {
  await open(page);
  await upload(page);
  const sharp = await square(page);

  // (b) one tap on the first point closes the shape once the double-tap window has passed
  await fresh(page);
  for (const [x, y] of SQ) await press(page, x, y);
  await quickPress(page, SQ[0][0], SQ[0][1]);
  expect(await sel(page), "closed before the double-tap window ended").toBe(0);
  await expect.poll(() => sel(page)).toBe(sharp);

  // (a) a double-tap on the first point of a 4-corner shape rounds it and keeps drawing
  await fresh(page);
  for (const [x, y] of SQ) await press(page, x, y);
  await double(page, ...SQ[0]);
  expect(await sel(page), "double-tap on the first point closed the shape").toBe(0);
  expect(await corners(page)).toBe(4);
  await press(page, SQ[0][0], SQ[0][1]);
  const one = await sel(page);
  expect(one).toBeLessThan(sharp - 40);
  expect(one).toBeGreaterThan(sharp - 400);
});

test("corners can be placed close together; double-tap on a middle corner adds none", async ({ page }) => {
  await open(page);
  await upload(page);
  await fresh(page);
  for (const [x, y] of SQ.slice(0, 3)) await press(page, x, y);
  // (c) ~8 screen px from the last corner (inside the 14/16 px tap radius) still adds a corner
  const st = await state(page);
  const d = 8 / st.view.scale;
  await press(page, SQ[2][0] - d, SQ[2][1]);
  expect(await corners(page)).toBe(4);
  // (d) a double-click / double-tap on a middle corner rounds it without adding points
  await double(page, ...SQ[1]);
  expect(await corners(page)).toBe(4);
  expect(await sel(page)).toBe(0);
});

test("Enter or the close button right after a first-point tap closes exactly once", async ({ page, isMobile }) => {
  await open(page);
  await upload(page);
  const sharp = await square(page);

  await fresh(page);
  for (const [x, y] of SQ) await press(page, x, y);
  await quickPress(page, SQ[0][0], SQ[0][1]);
  if (isMobile) {
    // the close button ignores ghost clicks for 450 ms after a canvas tap; the deferred close still fires
    await page.locator('[data-agent="polygon-close"]').click({ force: true, noWaitAfter: true }).catch(() => {});
  } else await page.keyboard.press("Enter");
  await expect.poll(() => sel(page)).toBe(sharp);
  expect(await corners(page)).toBe(0);
  await page.waitForTimeout(600); // a stray deferred close must not fire on the next shape
  await press(page, 100, 100);
  expect(await corners(page)).toBe(1);
  expect(await sel(page)).toBe(sharp);
});
