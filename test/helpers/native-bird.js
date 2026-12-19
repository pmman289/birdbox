import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";

// Package managers and source builds install BIRD under different prefixes.
export const bird = process.env.BIRDBOX_TEST_BIRD ?? "bird";
export const birdc = process.env.BIRDBOX_TEST_BIRDC ?? "birdc";
const execFileAsync = promisify(execFile);

export function parseBirdConfig(file) {
  return execFileAsync(bird, ["-p", "-c", file]);
}

export function nativeBirdSkipReason({ requireV2 = false } = {}) {
  const result = spawnSync(bird, ["--version"], { encoding: "utf8", timeout: 5000 });
  if (result.error?.code === "ENOENT" && !process.env.BIRDBOX_TEST_BIRD) return "BIRD binary unavailable";
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || "BIRD version check failed");
  if (requireV2 && !/^BIRD version 2\./.test(result.stdout + result.stderr)) return "BIRD 2 is unavailable";
  return false;
}
