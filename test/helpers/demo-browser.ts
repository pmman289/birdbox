import { testIdentity } from "./test-identity.js";
import { readFile } from "node:fs/promises";
import { test as base } from "@playwright/test";
import { prepareDemo } from "../../scripts/demo-controller.js";
import { demoInventory } from "../../scripts/demo-inventory.js";
import { startController } from "../../src/controller.js";

export { expect } from "@playwright/test";

export const test = base.extend({
  baseURL: async ({}, use, info) => {
    if (!info.config.metadata.isolatedDemo) {
      const target = info.project.use.baseURL;
      if (!target) throw new Error("请设置 BIRDBOX_STATIC_URL 或使用 npm run test:demo 在隔离环境验收");
      return use(target);
    }
    const fixture: unknown = JSON.parse(await readFile(new URL("../../scripts/fixtures/ospf-demo.json", import.meta.url), "utf8"));
    const { options, clean } = await prepareDemo(demoInventory(fixture), {});
    try {
      const controller = await startController({
        ...options,
        settings: { ...options.settings, port: 0 },
        adapters: { ...options.adapters, runSshKeygen: testIdentity(options.settings.controllerSshDirectory) },
      });
      try {
        await use(controller.address);
      } finally {
        await controller.close();
      }
    } finally {
      await clean();
    }
  },
});
