// Preload in node:test workers only. The runner still needs to create workers.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardTestProcesses } from "./process-guard.ts";

if (process.env.NODE_TEST_CONTEXT || process.argv[1]?.endsWith(".test.js")) {
  guardTestProcesses();
  const root = mkdtempSync(join(tmpdir(), "birdbox-isolated-"));
  process.env.BIRDBOX_RUNTIME_DIR = join(root, "runtime");
  process.env.BIRDBOX_PID_PATH = join(root, "bird.pid");
  process.env.BIRDBOX_SOCKET_PATH = join(root, "bird.ctl");
  process.env.BIRDBOX_NODES_FILE = join(root, "nodes.json");
  process.env.BIRDBOX_DATA_DIR = join(root, "data");
  delete process.env.BIRDBOX_DEFINE_NATIVE_DIR;
  delete process.env.BIRDBOX_SYSTEM_NATIVE_DIR;
  process.once("exit", () => rmSync(root, { recursive: true, force: true }));
}
