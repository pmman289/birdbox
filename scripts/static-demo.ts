/** Isolated static routing and resource management acceptance demo. */
import { promises as fs } from "node:fs";
import { runDemo } from "./demo-controller.js";
import { demoInventory } from "./demo-inventory.js";

const file = new URL("./fixtures/ospf-demo.json", import.meta.url);
const fixture: unknown = JSON.parse(await fs.readFile(file, "utf8"));
const snapshot = process.env.BIRDBOX_DEMO_INVENTORY;
const inventory = demoInventory(fixture, snapshot ? JSON.parse(await fs.readFile(snapshot, "utf8")) : undefined);
await runDemo("Birdbox 验收 Demo", inventory, process.env);
