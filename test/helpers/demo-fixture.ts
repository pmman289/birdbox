import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { prepareDemo } from "../../scripts/demo-controller.js";
import { demoInventory } from "../../scripts/demo-inventory.js";
import { startController } from "../../src/controller.js";
import { validateInventory } from "../../src/bird-inventory.js";
import { isolatedNodeProcess } from "../e2e/node-process.js";
import { testIdentity } from "./test-identity.js";

/** The controller, authentication, inventory, assets and routing are real.
 * Only the routers, remote services and SSH key generator are substituted. */
export async function startBrowserDemo(port: number, publicDirectory?: string, manualRouter = false) {
  const fixture = JSON.parse(await readFile(new URL("../../scripts/fixtures/ospf-demo.json", import.meta.url), "utf8"));
  const inventory = manualRouter ? validateInventory({ nodes: [
    { id: "manual_router", name: "Manual Router", transport: "local", routerId: "192.0.2.12" },
  ] }) : demoInventory(fixture);
  const { options, clean } = await prepareDemo(inventory, {});
  if (manualRouter) {
    // Only the BIRD syntax check runs. The file transaction and all router
    // operations are simulated, with no host command or socket access.
    const parse = isolatedNodeProcess(options.settings.dataDirectory);
    options.adapters.runNodeProcess = async (file, args, settings, input) => {
      const command = args.at(-1) ?? "";
      if (command.includes("---BIRDBOX---") || command.includes("bird -p -c") && input) {
        return parse(file, args, settings, input);
      }
      if (command.includes(".candidate") && command.includes("configure")) return { stdout: "", stderr: "" };
      throw new Error("未识别的测试节点请求");
    };
  }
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
