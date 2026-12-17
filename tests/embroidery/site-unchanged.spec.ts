// The rest of the site must look exactly as it did before /embroidery was added.
// Baselines in ./baseline were captured from a build of the repo BEFORE any embroidery
// code existed (same browsers, viewports and settle times as below).
import { expect, test } from "@playwright/test";

test("homepage renders unchanged", async ({ browser }, info) => {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-explicit-any
  const { defaultBrowserType, browserName, ...use } = info.project.use as any;
  const ctx = await browser.newContext({ ...use, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.goto("/", { waitUntil: "networkidle" });
  await page.waitForTimeout(12000); // let the entrance/typewriter animations finish
  const img = await page.screenshot({ mask: [page.locator("canvas")] });
  expect(img).toMatchSnapshot(`home-${info.project.name}.png`);
  await ctx.close();
});

test("other routes render unchanged", async ({ browser }, info) => {
  test.skip(info.project.name !== "macbook", "route baselines were captured in Chromium");
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  for (const [name, url] of [["blog", "/blog"], ["post", "/blog/hello-world"], ["privacy", "/publishmint/privacy"], ["404", "/nope"]]) {
    await page.goto(url, { waitUntil: "networkidle" });
    await page.waitForTimeout(8000);
    const img = await page.screenshot({ fullPage: true, mask: [page.locator("canvas")] });
    expect(img, name).toMatchSnapshot(`route-${name}.png`);
  }
  await ctx.close();
});
