import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { testIdentity } from "./test-identity.ts";
import { startController } from "../../src/controller.js";
import { controllerSettings } from "../../src/controller-settings.js";
import { MemoryDatabase } from "../../src/database.js";

const project = fileURLToPath(new URL("../../", import.meta.url));

/** Own a private SSH identity, database and ephemeral loopback port. */
export async function startTestController(t, { database = new MemoryDatabase(), inventory, port = 0, dataDirectory, adapters } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-controller-"));
  let controller;
  t.after(async () => {
    try { await controller?.close(); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  const settings = controllerSettings(project, {
    NODE_ENV: "test", BIRDBOX_HOST: "127.0.0.1", BIRDBOX_SECURE_COOKIE: "false",
    BIRDBOX_DATA_DIR: dataDirectory ?? path.join(root, "data"), BIRDBOX_NODES_FILE: path.join(root, "nodes.json"),
  });
  if (inventory) {
    await fs.mkdir(settings.dataDirectory, { recursive: true });
    await fs.writeFile(path.join(settings.dataDirectory, "inventory.json"), JSON.stringify(inventory));
  }
  controller = await startController({ settings: { ...settings, port }, appVersion: "test", database, adapters: {
    runSshKeygen: testIdentity(settings.controllerSshDirectory),
    runNodeProcess: async () => { throw new Error("No node adapter configured for this test"); },
    resolveIrr: async () => { throw new Error("No registry configured for this test"); },
    ...adapters,
  } });
  return { ...controller, database, settings, port: Number(new URL(controller.address).port) };
}
