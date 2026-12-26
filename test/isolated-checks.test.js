import test from "node:test";
import assert from "node:assert/strict";
import { permittedCheck } from "./helpers/process-guard.ts";

test("isolated workers permit static checks only and deny shell and daemon execution", () => {
  for (const method of ["spawn", "execFile", "spawnSync", "execFileSync"]) {
    assert.equal(permittedCheck(method, "bird", ["-p", "-c", "/tmp/fixture"], {}), true);
    assert.equal(permittedCheck(method, "/bin/sh", ["-n"]), true);
    for (const [program, argv, options] of [
      ["bird", ["-f", "-c", "/tmp/fixture"]], ["bird", ["-p", "-c", "/tmp/fixture", "-f"]],
      ["/usr/sbin/bird", ["--version"], { shell: true }], ["ssh", ["example"]], ["bash", ["-c", "exit"]],
      ["sh", ["-n", "anything"]], ["sh", ["-c", "exit"]], ["birdc", ["configure"]], [process.execPath, ["src/server.ts"]],
    ]) assert.equal(permittedCheck(method, program, argv, options), false);
  }
  assert.equal(permittedCheck("exec", "sh", ["-n"]), false);
  assert.equal(permittedCheck("fork", "bird", ["--version"]), false);
});
