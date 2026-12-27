import { defineConfig } from "@playwright/test";
import live from "./playwright.static.config.js";

// Never inherit the live site's baseURL or the test requiring an external
// Agent, a saved login cookie and a router. The fixture owns each listener.
export default defineConfig({
  ...live,
  outputDir: "artifacts/demo-browser",
  testIgnore: [],
  testMatch: ["**/*-live.spec.ts", "**/static-demo.spec.ts", "**/manual-source-demo.spec.ts", "**/bird-demo.spec.ts"],
  use: { actionTimeout: 15_000, screenshot: "only-on-failure", trace: "retain-on-failure" },
  quiet: true,
  metadata: { isolatedDemo: true },
});
