import { defineConfig, devices } from "@playwright/test";

// Acceptance tests for dist/openqr-static.zip (pnpm test:static). The ZIP is
// unpacked into isolated fixtures and served by plain `python3 -m http.server`,
// the same command the install notes give. See global-setup.ts.
export default defineConfig({
  testDir: ".",
  globalSetup: "./global-setup.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  timeout: 60_000,
  use: { ...devices["Desktop Chrome"], acceptDownloads: true, trace: "retain-on-failure" },
});
