// Polygon tool, curved stretches: double-click (mouse) or double-tap (touch) a line between two
// corners to bow it outward, drag the dot at its middle to set the bend, double-click it again to
// make it straight. No modifier keys. Corners win over lines when both are under the tap.
import { expect, test, type Page } from "@playwright/test";
import { open, shot, state, upload } from "./helpers";

const SQ = [[300, 100], [500, 100], [500, 300], [300, 300]] as const; // 200 x 200 = 40,000 px
// A curved 200 px stretch bows 15% = 30 px; a parabola adds 2/3 x 200 x 30 = 4,000 px.
const BULGE = 4000;

const sel = async (page: Page): Promise<number> => (await state(page)).selection_pixels ?? 0;
const corners = async (page: Page) =>
  Number(await page.locator('[data-agent="editor-canvas"]').getAttribute("data-polygon-corners"));
const isTouch = () => !!test.info().project.use.hasTouch;

async function screenPoint(page: Page, x: number, y: number) {
  const st = await state(page);
  const box = (await page.locator('[data-agent="editor-canvas"]').boundingBox())!;
  return { x: box.x + st.view.tx + x * st.view.scale, y: box.y + st.view.ty + y * st.view.scale };
}

async function press(page: Page, x: number, y: number) {
  const p = await screenPoint(page, x, y);
  if (isTouch()) await page.touchscreen.tap(p.x, p.y);
  else await page.mouse.click(p.x, p.y);
  await page.waitForTimeout(450); // past the double-tap window and any ghost click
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

// Drag in image coordinates. Touch uses touch pointer events (what a finger sends).
async function drag(page: Page, from: [number, number], to: [number, number]) {
  const a = await screenPoint(page, ...from), b = await screenPoint(page, ...to);
  if (!isTouch()) {
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move(b.x, b.y, { steps: 8 });
    await page.mouse.up();
  } else {
    await page.evaluate(
      ({ a, b }) => {
        const c = document.querySelector('[data-agent="editor-canvas"]')!;
        const fire = (type: string, x: number, y: number) =>
          c.dispatchEvent(
            new PointerEvent(type, { pointerId: 7, pointerType: "touch", isPrimary: true, clientX: x, clientY: y, bubbles: true, buttons: type === "pointerup" ? 0 : 1 }),
          );
        fire("pointerdown", a.x, a.y);
        for (let k = 1; k <= 8; k++) fire("pointermove", a.x + ((b.x - a.x) * k) / 8, a.y + ((b.y - a.y) * k) / 8);
        fire("pointerup", b.x, b.y);
      },
      { a, b },
    );
  }
  await page.waitForTimeout(450);
}

async function fresh(page: Page) {
  await page.click('[data-agent="tool-rect"]'); // switching tools discards an open polygon
  const clear = page.locator('[data-agent="selection-clear"]');
  if (await clear.isEnabled()) await clear.click();
  await page.click('[data-agent="tool-polygon"]');
}

async function drawSquare(page: Page) {
  await fresh(page);
  for (const [x, y] of SQ) await press(page, x, y);
}

async function finish(page: Page) {
  await press(page, SQ[0][0], SQ[0][1]); // closes after the double-tap window (press waits past it)
  await expect.poll(() => sel(page)).toBeGreaterThan(0);
  return sel(page);
}

test("double-click a line to curve it, drag its dot to bend, double-click to straighten", async ({ page }, info) => {
  await open(page);
  await upload(page);
  await drawSquare(page);
  const sharp = await finish(page);
  expect(sharp).toBeGreaterThan(39_000);
  expect(sharp).toBeLessThan(41_000);

  // curve the top line: stays open, no corner added, bulges out by ~2/3 x edge x sag
  await drawSquare(page);
  await double(page, 400, 100);
  expect(await sel(page), "double-click on a line closed the shape").toBe(0);
  expect(await corners(page)).toBe(4);
  await shot(page, info, "41-polygon-curved-line-open");
  const curved = await finish(page);
  expect(curved).toBeGreaterThan(sharp + BULGE - 500);
  expect(curved).toBeLessThan(sharp + BULGE + 500);

  // double-click it again: straight
  await drawSquare(page);
  await double(page, 400, 100);
  await double(page, 400, 70); // on the curve (and its dot)
  expect(await corners(page)).toBe(4);
  expect(await finish(page)).toBe(sharp);

  // double-click elsewhere on the curve (away from the dot) also straightens
  await drawSquare(page);
  await double(page, 400, 100);
  await double(page, 350, 100 - 4 * 30 * 0.25 * 0.75); // on the parabola, a quarter of the way along
  expect(await corners(page)).toBe(4);
  expect(await finish(page)).toBe(sharp);

  // drag the dot inward: below the sharp square, by about the same bulge
  await drawSquare(page);
  await double(page, 400, 100);
  await drag(page, [400, 70], [400, 130]);
  expect(await corners(page), "dragging the dot added a corner").toBe(4);
  expect(await sel(page), "dragging the dot closed the shape").toBe(0);
  const inward = await finish(page);
  expect(inward).toBeLessThan(sharp - BULGE + 500);
  expect(inward).toBeGreaterThan(sharp - BULGE - 500);

  // drag the dot back onto the line: straight again
  await drawSquare(page);
  await double(page, 400, 100);
  await drag(page, [400, 70], [400, 100.2]);
  expect(await corners(page)).toBe(4);
  expect(await finish(page)).toBe(sharp);
});

test("the closing line can be curved; corners win over lines", async ({ page }) => {
  await open(page);
  await upload(page);
  await drawSquare(page);
  const sharp = await finish(page);

  // closing line (last corner back to the first) is the left side
  await drawSquare(page);
  await double(page, 300, 200);
  expect(await corners(page)).toBe(4);
  expect(await sel(page)).toBe(0);
  const closingCurved = await finish(page);
  expect(closingCurved).toBeGreaterThan(sharp + BULGE - 500);
  expect(closingCurved).toBeLessThan(sharp + BULGE + 500);

  // a double-click on a line right next to a corner rounds the corner, it doesn't curve the line
  await drawSquare(page);
  const st = await state(page);
  await double(page, SQ[1][0] - 6 / st.view.scale, SQ[1][1]); // 6 screen px from corner 1 along the top line
  expect(await corners(page)).toBe(4);
  const rounded = await finish(page);
  expect(rounded).toBeLessThan(sharp - 40); // a fillet takes ~124 px off
  expect(rounded).toBeGreaterThan(sharp - 400);
});

test("agent API: selectShape takes curved stretches", async ({ page }) => {
  await open(page);
  await upload(page);
  const r = await page.evaluate(async (pts) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const e = (window as any).embroidery;
    const n = async (o: object) => (await e.selectShape({ shape: "polygon", points: pts, mode: "new", ...o })).selected_pixels;
    const rev = [...pts].reverse(); // drawn the other way round: "outward" must still mean outward
    return {
      flat: await n({}),
      out: await n({ curved: [{ edge: 0, bend: 0.15 }] }),
      inward: await n({ curved: [{ edge: 3, bend: -0.15 }] }),
      revOut: (await e.selectShape({ shape: "polygon", points: rev, mode: "new", curved: [{ edge: 1, bend: 0.15 }] })).selected_pixels,
      both: await n({ curved: [{ edge: 0, bend: 0.15 }], rounded: [2] }),
    };
  }, SQ.map((p) => [...p]));
  expect(r.flat).toBe(40_000);
  expect(Math.abs(r.out - (40_000 + BULGE))).toBeLessThan(300);
  expect(Math.abs(r.inward - (40_000 - BULGE))).toBeLessThan(300);
  expect(Math.abs(r.revOut - (40_000 + BULGE))).toBeLessThan(300);
  expect(r.both).toBeLessThan(r.out - 40);
});
