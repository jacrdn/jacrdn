// Playwright tests for /embroidery (mock API) and the "rest of the site is unchanged" check.
// Run after a static build:  npm run build && npx playwright test
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/embroidery",
  // keep test artifacts out of the repo (node_modules is git-ignored)
  outputDir: "node_modules/.cache/playwright-embroidery",
  snapshotPathTemplate: "tests/embroidery/baseline/{arg}{ext}",
  updateSnapshots: "none",
  timeout: 90_000,
  fullyParallel: false,
  workers: 2,
  reporter: [["list"]],
  webServer: {
    command: "node tests/embroidery/static-server.mjs out 4321",
    port: 4321,
    reuseExistingServer: true,
  },
  use: {
    baseURL: "http://localhost:4321",
    acceptDownloads: true,
  },
  projects: [
    { name: "iphone", use: { ...devices["iPhone 14"] } },
    {
      name: "macbook",
      use: { browserName: "chromium", viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
    },
  ],
});
