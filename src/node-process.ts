import { execFile, type ChildProcess, type ExecFileException, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { redactDiagnostic } from "./secret-redaction.js";

export interface NodeProcessError extends ExecFileException {
  stdout?: string;
  stderr?: string;
}

type Executable = "bash" | "ssh";
const TERMINATION_GRACE_MS = 2_000;

function failure(executable: Executable, cause: ExecFileException, stdout: string, stderr: string): NodeProcessError {
  // The native message and cmd fields contain the entire remote command.
  // Keep the exit status and useful diagnostics without copying argv.
  const code = cause.code ?? (cause.killed ? "ETIMEDOUT" : 1);
  const message = code === "ENOENT" ? `未安装 ${executable}`
    : code === "ETIMEDOUT" ? "节点命令执行超时"
    : code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "节点命令输出超过限制"
    : `节点命令执行失败（${code}）`;
  return Object.assign(new Error(message), {
    code, signal: cause.signal, killed: cause.killed, stdout, stderr: stderr ? redactDiagnostic(stderr) : message,
  });
}

/** The web test server injects its own adapter. This boundary also supports a
 * fake child for exercising signal/exit races without running a shell. */
export function runNodeProcess(
  executable: Executable, args: string[], options: ExecFileOptionsWithStringEncoding, input?: string, launch = execFile,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const { signal } = options;
    signal?.throwIfAborted();
    let child: ChildProcess;
    let settled = false;
    let deadline: NodeJS.Timeout | undefined;

    const success = Symbol("success");
    function finish(error: unknown, stdout = "", stderr = "") {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", onAbort);
      if (error !== success) reject(error);
      else resolve({ stdout, stderr });
    }

    // execFile sends SIGTERM on timeout or cancellation. Give rollback traps
    // a bounded grace period even if a grandchild still holds the output pipe.
    function hardStop() {
      if (settled) return;
      try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(signal?.aborted ? signal.reason : failure(executable, Object.assign(new Error(), { code: "ETIMEDOUT" }), "", ""));
    }

    function onAbort() {
      clearTimeout(deadline);
      deadline = setTimeout(hardStop, TERMINATION_GRACE_MS);
    }

    function complete(error: ExecFileException | null, stdout: string, stderr: string) {
      if (settled) return;
      if (signal?.aborted) {
        // The native AbortError callback can precede close. Keep the caller's
        // node lock until the child is gone or the hard deadline is reached.
        if (child?.exitCode === null && child.signalCode === null) {
          child.once("close", () => finish(signal.reason));
        } else {
          finish(signal.reason);
        }
      } else if (error) {
        finish(failure(executable, error, stdout, stderr));
      } else {
        finish(success, stdout, stderr);
      }
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    if (options.timeout && options.timeout > 0) {
      deadline = setTimeout(hardStop, options.timeout + TERMINATION_GRACE_MS);
    }
    try {
      child = launch(executable, args, options, complete);
      // A command without a payload still needs EOF. EPIPE can arrive before
      // execFile reports the real exit status on a rejected transfer.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    } catch (error) {
      finish(failure(executable, error as ExecFileException, "", ""));
    }
  });
}

export const nodeProcess = {
  run(executable: Executable, args: string[], options: ExecFileOptionsWithStringEncoding, input?: string) {
    return runNodeProcess(executable, args, options, input);
  },
};
