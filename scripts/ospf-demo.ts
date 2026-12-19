/** Isolated OSPF acceptance demo with a real HTTP controller and simulated Agents. */
import { promises as fs } from "node:fs";
import { validateInventory } from "../src/bird.js";
import { runDemo } from "./demo-controller.js";

const file = new URL("./fixtures/ospf-demo.json", import.meta.url);
const inventory = validateInventory(JSON.parse(await fs.readFile(file, "utf8")));
await runDemo("OSPF Demo", inventory, {
  BIRDBOX_DEMO_PORT: process.env.BIRDBOX_DEMO_PORT,
  BIRDBOX_DEMO_PASSWORD: process.env.BIRDBOX_DEMO_PASSWORD,
});
