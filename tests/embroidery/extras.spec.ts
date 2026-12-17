// Up-front password screen, autosave restore, agent hooks, noindex, palette request format.
import { expect, test } from "@playwright/test";
import fs from "node:fs";
import { FIXTURE, open, shot, state, upload } from "./helpers";

type Emb = Record<string, (...a: unknown[]) => Promise<unknown>> & { getState(): unknown };

test("password is asked once, up front, and never again at export", async ({ page }, info) => {
  await open(page, "mock=1&mockauth=1");
  const gate = page.locator('[data-agent="password-gate"][data-state="locked"]');
  const pw = page.locator('[data-agent="password-input"]');
  await expect(gate).toBeVisible();
  await expect(pw).toHaveAttribute("autocomplete", "current-password");
  const user = page.locator('input[name="username"]');
  await expect(user).toHaveValue("embroidery");
  await expect(user).toHaveAttribute("autocomplete", "username");
  await shot(page, info, "12-password-gate");
  await pw.fill("wrong");
  await page.click('[data-agent="password-submit"]');
  await expect(page.getByText("That password didn't work.")).toBeVisible();
  await pw.fill("stitch-test");
  await page.click('[data-agent="password-submit"]');
  await expect(gate).toBeHidden();
  expect((await state(page)).auth).toBe("open");

  // the whole flow now runs with no further password prompt
  await upload(page);
  await page.evaluate(() => (window as unknown as { embroidery: Emb }).embroidery.setColors(3));
  await page.click('[data-agent="step-export"]');
  await page.click('[data-agent="convert"]');
  await expect(page.locator('[data-agent="download-pes"]')).toBeVisible();
  await expect(pw).toHaveCount(0);
});

test("no password screen once this device is logged in", async ({ page }) => {
  await open(page); // mock without mockauth = already logged in
  await expect(page.locator('[data-agent="password-gate"]')).toHaveCount(0);
  expect((await state(page)).auth).toBe("open");
});

test("autosave restores the project after reload", async ({ page }) => {
  await open(page);
  await upload(page);
  await page.click('[data-agent="remove-background"]');
  await page.click('[data-agent="next-step"]');
  await expect.poll(async () => (await state(page)).palette.length).toBeGreaterThan(0);
  await page.evaluate(() => (window as unknown as { embroidery: Emb }).embroidery.setColors(3));
  await page.click('[data-agent="step-size"]');
  await page.locator('[data-agent="size-width"]').fill("62");
  await page.locator('[data-agent="size-width"]').press("Enter");
  await page.waitForTimeout(1500); // autosave debounce + IndexedDB write
  await page.reload();
  await expect(page.locator('[data-agent="embroidery-studio"]')).toHaveAttribute("data-ready", "1");
  const st = await state(page);
  expect(st.step).toBe("size");
  expect(st.colors).toBe(3);
  expect(st.size.width_mm).toBe(62);
  expect(st.image.width).toBe(640);
  expect(st.palette.length).toBe(3);
});

test("window.embroidery drives the whole flow", async ({ page }) => {
  await open(page);
  const dataUrl = `data:image/png;base64,${fs.readFileSync(FIXTURE).toString("base64")}`;
  const out = await page.evaluate(async (url) => {
    const e = (window as unknown as { embroidery: Emb }).embroidery;
    await e.loadImage(url);
    const sel = (await e.selectColor({ x: 5, y: 5, tolerance: 12, contiguous: true })) as { selected_pixels: number };
    await e.deleteSelection();
    const pal = (await e.setColors(4)) as { hex: string }[];
    const merged = (await e.mergeColors([pal[2].hex, pal[3].hex])) as { ok: boolean; palette: unknown[] };
    const size = (await e.setSize({ width_mm: 80 })) as { size: { width_mm: number } };
    const res = (await e.convert()) as { colors: unknown[]; file_name: string };
    return { sel: sel.selected_pixels, palLen: pal.length, merged: merged.ok, mergedLen: merged.palette.length, width: size.size.width_mm, colors: res.colors.length, file: res.file_name };
  }, dataUrl);
  expect(out.sel).toBeGreaterThan(100000);
  expect(out.palLen).toBe(4);
  expect(out.merged).toBe(true);
  expect(out.mergedLen).toBe(3);
  expect(out.width).toBe(80);
  expect(out.colors).toBe(3);
  expect(out.file).toMatch(/_80x\d+mm_3colors\.pes$/);
  if (test.info().project.name === "macbook") {
    const [dl] = await Promise.all([
      page.waitForEvent("download"),
      page.evaluate(() => (window as unknown as { embroidery: Emb }).embroidery.downloadPES()),
    ]);
    expect(dl.suggestedFilename()).toBe(out.file);
  }
  // every visible button and input carries a data-agent name
  const unnamed = await page.evaluate(() =>
    [...document.querySelectorAll('[data-agent="embroidery-studio"] button, [data-agent="embroidery-studio"] input:not([name="username"])')]
      .filter((el) => !el.closest("[data-agent]") || !el.hasAttribute("data-agent"))
      .map((el) => el.outerHTML.slice(0, 80)),
  );
  expect(unnamed).toEqual([]);
});

test("palette image follows the contract", async ({ page }) => {
  await open(page);
  await upload(page);
  await page.click('[data-agent="remove-background"]');
  await page.evaluate(() => (window as unknown as { embroidery: Emb }).embroidery.setColors(4));
  await page.evaluate(() => (window as unknown as { embroidery: Emb }).embroidery.setSize({ width_mm: 70, rotation: 30, mirror: true }));
  await page.evaluate(() => (window as unknown as { embroidery: Emb }).embroidery.convert());
  const check = await page.evaluate(async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const req = (window as any).__embLastRequest as { image_png_base64: string; palette: { hex: string }[]; width_mm: number; height_mm: number; rotation_deg: number; mirror: boolean };
    const img = new Image();
    img.src = `data:image/png;base64,${req.image_png_base64}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    const pal = new Set(req.palette.map((p) => p.hex.toLowerCase()));
    let bad = 0, opaque = 0, partial = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] === 0) continue;
      if (d[i + 3] !== 255) { partial++; continue; }
      opaque++;
      const hex = "#" + [d[i], d[i + 1], d[i + 2]].map((v) => v.toString(16).padStart(2, "0")).join("");
      if (!pal.has(hex)) bad++;
    }
    return { w: c.width, h: c.height, bad, opaque, partial, rot: req.rotation_deg, mirror: req.mirror, wmm: req.width_mm };
  });
  expect(check.opaque).toBeGreaterThan(1000);
  expect(check.bad).toBe(0);
  expect(check.partial).toBe(0);
  expect(Math.max(check.w, check.h)).toBeLessThanOrEqual(1600);
  expect(check.rot).toBe(0);
  expect(check.mirror).toBe(false);
});

test("page is noindex and isolated from the site styles", async ({ page }) => {
  await open(page);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  const styles = await page.evaluate(() => {
    const root = document.querySelector('[data-agent="embroidery-studio"]')!;
    const btn = root.querySelector("button")!;
    const cs = getComputedStyle(root);
    return { bg: cs.backgroundColor, color: cs.color, font: getComputedStyle(btn).fontFamily, cursor: cs.cursor };
  });
  expect(styles.bg).toBe("rgb(236, 236, 234)");
  expect(styles.color).toBe("rgb(28, 28, 30)");
  expect(styles.font).not.toMatch(/NewEdge|Ballet|Glasset/);
  expect(styles.cursor).toBe("auto");
});

test("swap a thread, skip a color, show removed specks", async ({ page }, info) => {
  await open(page);
  await upload(page);
  await page.click('[data-agent="remove-background"]');
  await page.click('[data-agent="next-step"]');
  await expect.poll(async () => (await state(page)).palette.length).toBeGreaterThan(2);
  await page.click('[data-agent="swatch-change-0"]');
  await page.locator('[data-agent="thread-picker-search"]').fill("black");
  await shot(page, info, "13-thread-picker");
  await page.click('[data-agent="thread-option-900"]');
  await expect.poll(async () => (await state(page)).palette.some((p: { catalog: string }) => p.catalog === "900")).toBe(true);
  const before = (await state(page)).estimates.colors;
  await page.click('[data-agent="swatch-skip-1"]');
  await expect.poll(async () => (await state(page)).estimates.colors).toBe(before - 1);
  await page.click('[data-agent="show-removed-toggle"]');
  expect((await state(page)).specks_removed).toBeGreaterThan(10);
  await shot(page, info, "14-threads-skip-and-specks");
  await page.click('[data-agent="palette-undo"]');
  await expect.poll(async () => (await state(page)).estimates.colors).toBe(before);
});
