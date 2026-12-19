import { execFile, type ExecFileException, type ExecFileOptionsWithStringEncoding } from "node:child_process";

export interface NodeProcessError extends ExecFileException {
  stdout?: string;
  stderr?: string;
}

/** The OS boundary shared by the local and SSH transports. The web test
 * server replaces this adapter before boot, so no node command can escape. */
export const nodeProcess = {
  run(
    executable: "bash" | "ssh",
    args: string[],
    options: ExecFileOptionsWithStringEncoding,
    input?: string,
  ): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = execFile(executable, args, options, (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }));
          return;
        }
        resolve({ stdout, stderr });
      });
      // A command without a payload still needs EOF. A child may exit before
      // reading the input, in which case execFile reports its exit status.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
  },
};
