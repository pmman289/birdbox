import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Inventory } from "../packages/contracts/src/inventory.js";
import { AuthStore } from "../src/auth.js";
import { startController, type ControllerAdapters } from "../src/controller.js";
import { controllerSettings, parsePublicUrl } from "../src/controller-settings.js";
import { MemoryDatabase } from "../src/database.js";
import { fail } from "../src/errors.js";
import { DemoAgentBroker } from "./demo-agent.js";

const project = path.resolve(import.meta.dirname, "..");

export function demoSettings(directory: string, env: NodeJS.ProcessEnv) {
  const host = env.BIRDBOX_DEMO_HOST ?? "127.0.0.1";
  const port = env.BIRDBOX_DEMO_PORT ?? "31000";
  const publicUrl = env.BIRDBOX_DEMO_PUBLIC_URL ?? `http://127.0.0.1:${port}`;
  const { url, loopback } = parsePublicUrl(publicUrl);
  const settings = controllerSettings(project, {
    NODE_ENV: "test",
    BIRDBOX_HOST: host,
    BIRDBOX_PORT: port,
    BIRDBOX_PUBLIC_URL: publicUrl,
    BIRDBOX_DATA_DIR: directory,
    BIRDBOX_NODES_FILE: path.join(directory, "nodes.json"),
    BIRDBOX_SECURE_COOKIE: String(url.protocol === "https:"),
  });
  if ((!loopback || !["127.0.0.1", "::1", "localhost"].includes(settings.host)) && !env.BIRDBOX_DEMO_PASSWORD) {
    throw new Error("演示服务对外开放时必须显式设置 BIRDBOX_DEMO_PASSWORD");
  }
  const password = env.BIRDBOX_DEMO_PASSWORD ?? "demo-admin-password";
  return { settings, password };
}

export function demoAdapters(inventory: Inventory): ControllerAdapters {
  return {
    simulated: true,
    createAgentBroker: (options, store) => new DemoAgentBroker(options, store, inventory),
    async runNodeProcess() {
      throw new Error("演示环境不执行本机或 SSH 命令");
    },
    async resolveIrr() {
      fail(422, "演示环境不连接外部 IRR 服务，请使用库存快照", "DEMO_IRR_DISABLED");
    },
  };
}

/** Initialize the test account before opening a port. A demo never inherits
 * production database, setup token, key paths or trusted proxy settings. */
export async function prepareDemo(inventory: Inventory, env: NodeJS.ProcessEnv) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-demo-"));
  const clean = () => fs.rm(directory, { recursive: true, force: true });
  try {
    const { settings, password } = demoSettings(directory, env);
    const database = new MemoryDatabase();
    const auth = new AuthStore({ database, dataDir: directory });
    await auth.logout(await auth.setup(password, password));
    await database.createState("inventory", inventory);
    const { version } = JSON.parse(await fs.readFile(path.join(project, "package.json"), "utf8"));
    const hint = env.BIRDBOX_DEMO_PASSWORD ? "使用 BIRDBOX_DEMO_PASSWORD 设置值" : password;
    return { options: { settings, database, appVersion: version, adapters: demoAdapters(inventory) }, hint, clean };
  } catch (error) {
    await clean();
    throw error;
  }
}

export async function runDemo(name: string, inventory: Inventory, env: NodeJS.ProcessEnv) {
  const { options, hint, clean } = await prepareDemo(inventory, env);
  const server = await startController(options).catch(async (error) => {
    await clean();
    throw error;
  });
  const stop = () => {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    void server
      .close()
      .finally(clean)
      .catch(() => {
        process.exitCode = 1;
        console.error("关闭演示服务失败，请检查临时目录");
      });
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  console.log(
    `\n${name} · ${options.settings.publicUrl}\n账号 admin / 密码 ${hint}\n使用内存库存和模拟 Agent，重启后修改丢失。\n`,
  );
}
