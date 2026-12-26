import { promises as fs, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardTestProcesses } from "../helpers/process-guard.js";
import { testIdentity } from "../helpers/test-identity.js";
import { isolatedNodeProcess } from "./node-process.js";

guardTestProcesses();
const root = await fs.mkdtemp(path.join(os.tmpdir(), "birdbox-e2e-"));
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
const dataDir = path.join(root, "data");
const nodesFile = path.join(root, "nodes.json");

await fs.mkdir(dataDir, { recursive: true });
await fs.writeFile(
  nodesFile,
  JSON.stringify([
    {
      id: "local",
      name: "E2E Router",
      transport: "local",
      routerId: "192.0.2.1",
      listenPort: 179,
    },
    {
      id: "edge",
      name: "E2E Edge",
      transport: "ssh",
      sshHost: "192.0.2.22",
      sshPort: 22,
      sshUser: "birdbox",
      routerId: "192.0.2.22",
      listenPort: 179,
    },
  ]),
);
await fs.writeFile(
  path.join(dataDir, "session.json"),
  JSON.stringify({
    name: "e2e_peer",
    local: {
      nodeId: "local",
      address: "192.0.2.1",
      asn: 64512,
      advertisePrefix: "198.51.100.0/24",
    },
    remote: {
      name: "Documentation Peer With An Intentionally Long Remote Name",
      address: "192.0.2.2",
      asn: 64513,
      port: 179,
    },
    multihop: false,
  }),
);

process.env.NODE_ENV = "test";
process.env.BIRDBOX_DATABASE_URL = "memory:";
process.env.BIRDBOX_DATA_DIR = dataDir;
process.env.BIRDBOX_NODES_FILE = nodesFile;
process.env.BIRDBOX_PORT ??= "31000";
process.env.BIRDBOX_HOST = "127.0.0.1";
process.env.BIRDBOX_PUBLIC_URL = `http://127.0.0.1:${process.env.BIRDBOX_PORT}`;
process.env.BIRDBOX_RUNTIME_DIR = path.join(root, "runtime");
process.env.BIRDBOX_SOCKET_PATH = path.join(root, "bird.ctl");
process.env.BIRDBOX_PID_PATH = path.join(root, "bird.pid");
process.env.BIRDBOX_SSH_KEY_PATH = path.join(dataDir, "ssh/id_ed25519");
process.env.BIRDBOX_KNOWN_HOSTS_PATH = path.join(dataDir, "ssh/known_hosts");
process.env.BIRDBOX_SECURE_COOKIE = "false";
process.env.BIRDBOX_SETUP_TOKEN = "";
process.env.BIRDBOX_TRUST_PROXY = "false";

// Load runtime settings after pinning all fixture paths. A long browser run
// may own the normal bundle while another run verifies a separate build.
const { startController } = await import("../../src/controller.js");
const { controllerSettings } = await import("../../src/controller-settings.js");
const { MemoryDatabase } = await import("../../src/database.js");
const project = path.resolve(import.meta.dirname, "../..");
const settings = controllerSettings(project, process.env);
if (process.env.BIRDBOX_E2E_PUBLIC_DIR) settings.publicDirectory = path.resolve(process.env.BIRDBOX_E2E_PUBLIC_DIR);
const { version } = JSON.parse(await fs.readFile(path.join(project, "package.json"), "utf8"));
const server = await startController({
  settings, database: new MemoryDatabase(), appVersion: version,
  adapters: {
    runSshKeygen: testIdentity(settings.controllerSshDirectory),
    runNodeProcess: isolatedNodeProcess(root),
    resolveIrr: async () => { throw new Error("测试节点不执行外部 IRR 查询"); },
  },
});
process.once("SIGTERM", () => void server.close());
process.once("SIGINT", () => void server.close());
