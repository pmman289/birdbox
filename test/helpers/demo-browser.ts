import { test as base } from "@playwright/test";
import { guardTestProcesses } from "./process-guard.js";

export { expect } from "@playwright/test";

export const test = base.extend({
  baseURL: async ({ browser }, use, info) => {
    if (!info.config.metadata.isolatedDemo) {
      const target = info.project.use.baseURL;
      if (!target) throw new Error("请设置 BIRDBOX_STATIC_URL 或使用 npm run test:demo 在隔离环境验收");
      return use(target);
    }
    if (!browser.isConnected()) throw new Error("隔离测试浏览器未就绪");
    const finish = guardTestProcesses();
    try {
      const { startBrowserDemo } = await import("./demo-fixture.js");
      const controller = await startBrowserDemo(0, process.env.BIRDBOX_E2E_PUBLIC_DIR);
      try { await use(controller.address); }
      finally { await controller.close(); }
    } finally { finish(); }
  },
});
