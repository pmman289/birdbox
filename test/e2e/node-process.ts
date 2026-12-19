import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { nodeProcess } from "../../src/node-process.js";

const parse = promisify(execFile);

/** Both fixture routers are virtual. Exercise the controller and BIRD parser
 * without opening SSH connections, writing active configs or starting daemons. */
export function isolatedNodeProcess(root: string): typeof nodeProcess.run {
  return async (_executable, args, options, input) => {
    options.signal?.throwIfAborted();
    const command = args.at(-1) ?? "";
    if (command.includes("---BIRDBOX---")) {
      return {
        stdout: "BIRD version 2.17.5\n---BIRDBOX---\n---BIRDBOX-STATUS---\nversion=0\nprotocols=0\n",
        stderr: "",
      };
    }
    if (command.includes("bird -p -c") && input) {
      const directory = await fs.mkdtemp(path.join(root, "preflight-"));
      try {
        const candidate = path.join(directory, "candidate.conf");
        await fs.writeFile(candidate, input, { mode: 0o600 });
        return await parse("bird", ["-p", "-c", candidate], options);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
    throw new Error("测试节点未运行 BIRD 守护进程");
  };
}
