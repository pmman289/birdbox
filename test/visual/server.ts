import { guardTestProcesses } from "../helpers/process-guard.js";

guardTestProcesses();
const { startBrowserDemo } = await import("../helpers/demo-fixture.js");
const controller = await startBrowserDemo(Number(process.env.BIRDBOX_VISUAL_PORT ?? 31746), process.env.BIRDBOX_E2E_PUBLIC_DIR);
const close = () => { void controller.close(); };
process.once("SIGTERM", close);
process.once("SIGINT", close);
