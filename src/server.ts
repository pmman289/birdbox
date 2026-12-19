import { promises as fs } from "node:fs";
import path from "node:path";

import { resolveApplicationRoot } from "./application-root.js";
import { startController } from "./controller.js";
import { controllerSettings } from "./controller-settings.js";
import { createDatabaseFromEnvironment } from "./database.js";
import { errorContext, logger } from "./logger.js";

const rootDirectory = resolveApplicationRoot(import.meta.url);
const packageDocument = JSON.parse(await fs.readFile(path.join(rootDirectory, "package.json"), "utf8")) as { version?: unknown };
const appVersion = typeof packageDocument.version === "string" ? packageDocument.version : "dev";
const settings = controllerSettings(rootDirectory, process.env);
const controller = await startController({ settings, appVersion, database: createDatabaseFromEnvironment() });

process.on("unhandledRejection", (reason) => {
  logger.error("未处理的 Promise 拒绝", errorContext(reason));
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info("Birdbox 服务开始关闭", { signal });
  const forcedExit = setTimeout(() => process.exit(1), settings.shutdownTimeoutMs);
  forcedExit.unref();
  try {
    await controller.close();
    clearTimeout(forcedExit);
    process.exit(0);
  } catch (error) {
    logger.error("Birdbox 服务关闭失败", errorContext(error));
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
