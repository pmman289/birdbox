import { promises as fs } from "node:fs";
import path from "node:path";

/** Generate synthetic per-controller identity material in a private fixture.
 * No network, credential library or OS key manager is involved. */
export function testIdentity(directory: string) {
  const publicKey = "ssh-ed25519 " + Buffer.from(directory).toString("base64");
  return async (args: readonly string[]): Promise<string> => {
    const file = args[args.indexOf("-f") + 1];
    if (!file || !file.startsWith(path.resolve(directory) + path.sep) || path.resolve(file) !== file) {
      throw new Error("Identity request outside the fixture");
    }
    switch (args[0]) {
      case "-q": await fs.writeFile(file, publicKey, { mode: 0o600, flag: "wx" }); return "";
      case "-y": return fs.readFile(file, "utf8");
      case "-F": return args[1] + " " + publicKey;
      default: throw new Error("Unexpected identity operation");
    }
  };
}
