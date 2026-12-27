import { test } from "node:test";
import assert from "node:assert/strict";
import { configFragments } from "../apps/web/src/dashboard/config-fragments.ts";

test("BIRD preview preserves whitespace, comments and literal markup byte-for-byte", () => {
  const config = [
    "protocol bgp transit_v6 {",
    "\tlocal 2001:db8:2::1 port 179 as 4200000100;",
    "  neighbor 192.0.2.2 as 65080; # local",
    '  description "<b>local</b> \\"# abc\\""; /* filter',
    "    import all; */",
    "  ipv6 { export none; };",
    "}",
  ].join("\r\n");
  const fragments = configFragments(config);
  assert.equal(fragments.map(item => item.text).join(""), config);
  const words = tone => fragments.filter(part => part.tone === tone).map(part => part.text);
  assert.deepEqual(words("address"), ["2001:db8:2::1", "192.0.2.2"]);
  assert.deepEqual(words("literal"), ['"<b>local</b> \\"# abc\\""']);
  assert.deepEqual(words("comment"), ["# local", "/* filter\r\n    import all; */"]);
  assert.ok(!words("keyword").includes("import"));
});

test("BIRD preview falls back to a single text node for large and dense configurations", () => {
  for (const text of ["local as ".repeat(2_000), "#".repeat(70_000)]) {
    assert.deepEqual(configFragments(text), [{ text }]);
  }
});
