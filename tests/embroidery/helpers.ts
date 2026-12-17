import { expect, type Page, type TestInfo } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FIXTURE = path.join(__dirname, "fixtures", "clipart.png");

/** Step screenshots go to EMB_SHOTS_DIR (default: the OS temp dir). */
export const SHOTS_DIR = process.env.EMB_SHOTS_DIR || path.join(os.tmpdir(), "embroidery-ui-shots");

export async function shot(page: Page, info: TestInfo, name: string) {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${info.project.name}-${name}.png`) });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EmbState = any;

export function state(page: Page): Promise<EmbState> {
  return page.evaluate(() => (window as unknown as { embroidery: { getState(): unknown } }).embroidery.getState());
}

export async function open(page: Page, query = "mock=1") {
  await page.goto(`/embroidery?${query}`);
  await expect(page.locator('[data-agent="embroidery-studio"]')).toHaveAttribute("data-ready", "1");
}

export async function upload(page: Page) {
  await page.setInputFiles('[data-agent="upload-input"]', FIXTURE);
  await expect.poll(async () => (await state(page)).image?.width).toBe(640);
}

/** Click (tap) a point given in image pixel coordinates on the editor canvas. */
export async function tapImage(page: Page, x: number, y: number) {
  const st = await state(page);
  const box = (await page.locator('[data-agent="editor-canvas"]').boundingBox())!;
  const sx = box.x + st.view.tx + x * st.view.scale;
  const sy = box.y + st.view.ty + y * st.view.scale;
  await page.mouse.click(sx, sy);
}

export async function dragImage(page: Page, pts: [number, number][]) {
  const st = await state(page);
  const box = (await page.locator('[data-agent="editor-canvas"]').boundingBox())!;
  const toS = ([x, y]: [number, number]) => [box.x + st.view.tx + x * st.view.scale, box.y + st.view.ty + y * st.view.scale] as const;
  const [x0, y0] = toS(pts[0]);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (const p of pts.slice(1)) {
    const [x, y] = toS(p);
    await page.mouse.move(x, y, { steps: 6 });
  }
  await page.mouse.up();
}
