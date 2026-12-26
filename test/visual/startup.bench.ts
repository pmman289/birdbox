import { expect, test, type Browser } from "@playwright/test";
import { guardTestProcesses } from "../helpers/process-guard.js";

interface Sample {
  readyMs: number;
  jsCount: number;
  jsBytes: number;
  encodedJsBytes: number;
  encodedStaticBytes: number;
}

async function coldLogin(browser: Browser, origin: string): Promise<Sample> {
  const context = await browser.newContext({ serviceWorkers: "block", locale: "zh-CN", reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    page.on("response", response => {
      if (!response.ok()) errors.push(String(response.status()) + " " + new URL(response.url()).pathname);
    });
    await page.addInitScript(() => {
      const ready = new MutationObserver(() => {
        const field = document.querySelector<HTMLInputElement>("#authPassword");
        if (!field || field.disabled || !field.getClientRects().length) return;
        performance.mark("login-ready");
        ready.disconnect();
      });
      ready.observe(document, { attributes: true, childList: true, subtree: true });
    });
    await page.goto(origin);
    await expect(page.locator("#authPassword")).toBeVisible();
    const sample = await page.evaluate(() => {
      const entries = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      const assets = entries.filter(item => !new URL(item.name).pathname.startsWith("/api/"));
      const js = assets.filter(item => /\.m?js$/.test(new URL(item.name).pathname));
      const total = (items: PerformanceResourceTiming[], key: "encodedBodySize" | "decodedBodySize") =>
        items.reduce((sum, item) => sum + item[key], 0);
      return {
        readyMs: performance.getEntriesByName("login-ready")[0]?.startTime ?? 0,
        jsCount: js.length,
        jsBytes: total(js, "decodedBodySize"),
        encodedJsBytes: total(js, "encodedBodySize"),
        encodedStaticBytes: total(assets, "encodedBodySize"),
      };
    });
    expect(errors).toEqual([]);
    expect(sample.readyMs).toBeGreaterThan(0);
    expect(sample.jsBytes).toBeGreaterThan(0);
    return sample;
  } finally { await context.close(); }
}

function distribution(samples: Sample[]) {
  const times = samples.map(s => s.readyMs).sort((a, b) => a - b);
  const median = (list: number[]) => list.sort((x, y) => x - y)[Math.floor(list.length / 2)];
  return {
    count: times.length, medianMs: median(times), p90Ms: times[Math.ceil(times.length * .9) - 1],
    jsCount: median(samples.map(s => s.jsCount)),
    jsBytes: median(samples.map(s => s.jsBytes)),
    encodedJsBytes: median(samples.map(s => s.encodedJsBytes)),
    encodedStaticBytes: median(samples.map(s => s.encodedStaticBytes)),
  };
}

test("compare the cold sign-in screen using isolated browsers and the same HTTP stack", async ({ browser, baseURL }, info) => {
  test.setTimeout(180_000);
  if (!baseURL) throw new Error("未启动隔离的浏览器验收服务");
  const baseline = process.env.BIRDBOX_BASELINE_PUBLIC_DIR;
  const finish = guardTestProcesses();
  try {
    const { startBrowserDemo } = await import("../helpers/demo-fixture.js");
    const original = baseline ? await startBrowserDemo(0, baseline) : null;
    try {
      const targets = [
        { name: "current", origin: baseURL, samples: [] as Sample[] },
        ...(original ? [{ name: "baseline", origin: original.address, samples: [] as Sample[] }] : []),
      ];
      // Warm both HTTP caches. Every timed sample still gets a fresh browser
      // context. Alternate order to reduce drift from the shared host.
      for (const target of targets) await coldLogin(browser, target.origin);
      for (let round = 0; round < 15; round++) {
        for (const target of targets.reverse()) target.samples.push(await coldLogin(browser, target.origin));
      }
      const results = Object.fromEntries(targets.map(t => [t.name, { ...distribution(t.samples), samples: t.samples }]));
      console.log(JSON.stringify(Object.fromEntries(targets.map(t => [t.name, distribution(t.samples)]))));
      await info.attach("sign-in", { body: JSON.stringify(results, null, 2), contentType: "application/json" });
    } finally { await original?.close(); }
  } finally { finish(); }
});
