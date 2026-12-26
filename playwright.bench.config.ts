import { defineConfig } from "@playwright/test";
import visual from "./playwright.visual.config.js";

export default defineConfig({
  ...visual,
  testMatch: "**/startup.bench.ts",
  projects: [{ name: "desktop", use: { viewport: { width: 1440, height: 900 } } }],
  outputDir: "output/playwright/bench",
});
