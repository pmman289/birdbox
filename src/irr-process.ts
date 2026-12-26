import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { codedError } from "./errors.js";
import { redactDiagnostic } from "./secret-redaction.js";

export const IRR_OUTPUT_LIMIT = 16 * 1024 * 1024;
const DIAGNOSTIC_LIMIT = 4096;
type Process = ChildProcessByStdio<null, Readable, Readable>;
type Start = (args: readonly string[]) => Process;

const start: Start = args => spawn("bgpq4", args, {
  stdio: ["ignore", "pipe", "pipe"],
  env: { PATH: process.env.PATH, LC_ALL: "C" },
});

function startError(error: NodeJS.ErrnoException) {
  const missing = error.code === "ENOENT";
  return codedError(503, missing ? "IRR_TOOL_MISSING" : "IRR_TOOL_FAILED",
    missing ? "控制器未安装 bgpq4" : "控制器无法启动 bgpq4");
}

/** Own the deadline, stream limits and termination together. ChildProcess
 * may emit error followed by close, even if the caller has already left. */
export function runBgpq4(args: readonly string[], timeoutMs: number, signal?: AbortSignal, launch: Start = start): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new RangeError("bgpq4 超时必须是正整数毫秒数");
    }
    let child: Process;
    try { child = launch(args); }
    catch (error) { throw startError(error as NodeJS.ErrnoException); }
    const chunks: Buffer[] = [];
    let stderr = Buffer.alloc(0);
    let bytes = 0;
    let settled = false;
    const timer = setTimeout(() => stop(codedError(504, "IRR_TIMEOUT", "bgpq4 展开超时")), timeoutMs);

    function settle() {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      return true;
    }

    function stop(reason: unknown) {
      if (!settle()) return;
      chunks.length = 0;
      reject(reason);
      // Do not let a late kill error replace the original reason.
      try { child.kill("SIGKILL"); } catch { /* Already gone. */ }
    }

    function abort() { stop(signal?.reason); }
    function streamError() { stop(codedError(502, "IRR_READ_FAILED", "无法读取 bgpq4 输出")); }
    function collect(chunk: Buffer, diagnostic: boolean) {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > IRR_OUTPUT_LIMIT) {
        stop(codedError(413, "IRR_OUTPUT_LIMIT", "bgpq4 输出超过 16 MiB 安全上限"));
      } else if (!diagnostic) {
        chunks.push(chunk);
      } else if (stderr.length < DIAGNOSTIC_LIMIT) {
        stderr = Buffer.concat([stderr, chunk.subarray(0, DIAGNOSTIC_LIMIT - stderr.length)]);
      }
    }

    child.stdout.on("data", (chunk: Buffer) => collect(chunk, false)).on("error", streamError);
    child.stderr.on("data", (chunk: Buffer) => collect(chunk, true)).on("error", streamError);
    child.on("error", error => { if (settle()) reject(startError(error)); });
    child.once("close", (code, exitSignal) => {
      if (!settle()) return;
      if (code !== 0) {
        const detail = redactDiagnostic(stderr.toString("utf8").trim());
        const fallback = exitSignal ? "bgpq4 进程意外终止" : "bgpq4 退出码 " + code;
        reject(codedError(502, "IRR_LOOKUP_FAILED", detail || fallback));
      } else {
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}
