import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

const parsers = new Set(["bird", "/usr/sbin/bird", "/usr/local/sbin/bird"]);

/** The isolated suites use only syntax checkers. In particular an adapter that
 * loses async context must never fall through to an SSH command or a shell. */
export function permittedCheck(method: string, program: unknown, args: unknown, options: unknown): boolean {
  if (!["execFile", "execFileSync", "spawn", "spawnSync"].includes(method)) return false;
  if (typeof program !== "string" || !Array.isArray(args)) return false;
  if (options && typeof options === "object" && "shell" in options && options.shell) return false;
  if (program === "sh" || program === "/bin/sh") return args.length === 1 && args[0] === "-n";
  if (!parsers.has(program)) return false;
  return args.length === 1 && args[0] === "--version"
    || args.length === 3 && args[0] === "-p" && args[1] === "-c" && typeof args[2] === "string";
}

export function guardTestProcesses() {
  let blocked = 0;
  const originals = new Map<string, Function>();
  function checked(method: string, fn: Function) {
    return function (this: unknown, ...args: unknown[]) {
      if (!permittedCheck(method, args[0], args[1], args[2])) {
        blocked++;
        throw new Error("Isolated test blocked a child process in " + method);
      }
      return Reflect.apply(fn, this, args);
    };
  }
  for (const method of ["exec", "execSync", "fork", "spawn", "spawnSync", "execFile", "execFileSync"] as const) {
    const original = childProcess[method];
    originals.set(method, original);
    const guarded = checked(method, original);
    const promised = Reflect.get(original, promisify.custom);
    if (typeof promised === "function") {
      Object.defineProperty(guarded, promisify.custom, { value: checked(method, promised) });
    }
    Reflect.set(childProcess, method, guarded);
  }
  syncBuiltinESMExports();
  const verify = () => {
    if (blocked > 0) {
      process.stderr.write("Unexpected child process attempts in isolated fixture: " + blocked + "\n");
      process.exitCode = 1;
    }
  };
  process.once("exit", verify);
  // A browser worker may own multiple short-lived controllers. Release
  // only after that fixture is closed and fail even on swallowed attempts.
  return function finishProcessGuard() {
    for (const [method, original] of originals) Reflect.set(childProcess, method, original);
    syncBuiltinESMExports();
    process.off("exit", verify);
    if (blocked) throw new Error("Unexpected child process attempts in isolated fixture: " + blocked);
  };
}
