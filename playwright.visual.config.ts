import { defineConfig } from "@playwright/test";

const port = Number(process.env.BIRDBOX_VISUAL_PORT ?? 31746);
const baseURL = `http://127.0.0.1:${port}`;
const browserName = process.env.BIRDBOX_VISUAL_BROWSER ?? "chromium";
if (browserName !== "chromium" && browserName !== "firefox" && browserName !== "webkit") {
  throw new Error("BIRDBOX_VISUAL_BROWSER 仅支持 chromium、firefox 和 webkit");
}
const screen = (name: string, width: number, height: number, dark = false) => ({
  name,
  use: {
    viewport: { width, height },
    colorScheme: dark ? "dark" as const : "light" as const,
    // Firefox supports touch events and the same viewport sizes, but not isMobile.
    isMobile: browserName !== "firefox" && (width <= 768 || height < 500),
    hasTouch: width <= 768 || height < 500,
  },
});

export default defineConfig({
  testDir: "./test/visual",
  outputDir: browserName === "chromium" ? "output/playwright/screens" : `output/playwright/screens-${browserName}`,
  workers: 1,
  reporter: "line",
  timeout: 60_000,
  use: {
    browserName, baseURL, actionTimeout: 10_000, screenshot: "only-on-failure", deviceScaleFactor: 1, reducedMotion: "reduce",
    serviceWorkers: "block", locale: "zh-CN", timezoneId: "Asia/Shanghai",
  },
  projects: [
    screen("manual", 1440, 980), screen("desktop-dark", 1366, 900, true),
    screen("landscape", 1024, 768), screen("phone-landscape", 844, 390), screen("tablet", 768, 1024),
    screen("phone", 390, 844), screen("phone-dark", 360, 800, true), screen("narrow", 320, 690),
  ],
  webServer: {
    command: "tsx test/visual/server.ts",
    url: baseURL + "/api/health",
    timeout: 60_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 15_000 },
    reuseExistingServer: false,
  },
});
