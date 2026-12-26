import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { prepareDemo } from "../../scripts/demo-controller.js";
import { demoInventory } from "../../scripts/demo-inventory.js";
import { startController } from "../../src/controller.js";
import { testIdentity } from "./test-identity.js";

/** The controller, authentication, inventory, assets and routing are real.
 * Only the routers, remote services and SSH key generator are substituted. */
export async function startBrowserDemo(port: number, publicDirectory?: string) {
  const fixture = JSON.parse(await readFile(new URL("../../scripts/fixtures/ospf-demo.json", import.meta.url), "utf8"));
  const { options, clean } = await prepareDemo(demoInventory(fixture), {});
  try {
    const controller = await startController({
      ...options,
      settings: {
        ...options.settings,
        port,
        ...(publicDirectory && { publicDirectory: resolve(publicDirectory) }),
      },
      adapters: { ...options.adapters, runSshKeygen: testIdentity(options.settings.controllerSshDirectory) },
    });
    return {
      address: controller.address,
      async close() {
        try { await controller.close(); }
        finally { await clean(); }
      },
    };
  } catch (error) {
    await clean();
    throw error;
  }
}
