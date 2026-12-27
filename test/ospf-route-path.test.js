import assert from "node:assert/strict";
import test from "node:test";
import { traceRoutePath } from "../apps/web/src/ospf/route-path.ts";

const local = { id: "a", name: "A", routerId: "192.0.2.1" };
const other = { id: "b", name: "B", routerId: "192.0.2.2", igpAddress: "2001:db8::2" };
const backup = { id: "c", name: "C", routerId: "192.0.2.3", igpAddress: "2001:db8::3" };
const ab = { id: "ab", from: "a", to: "b", localInterface: "lan", remoteInterface: "wan" };
const ac = { ...ab, id: "ac", to: "c" };
const via = (address, device = "lan") => ({ address, interface: device });
const response = (id, ...nextHops) => ({
  node: { id }, reachable: true, error: null,
  routes: [{ prefix: "2001:db8:ff::/64", summary: "unicast", details: "", nextHops }],
});

function query(read, options = {}) {
  return traceRoutePath({
    nodes: [local, other, backup], links: [ab, ac], startNodeId: "a",
    target: "2001:db8:ff::1", signal: new AbortController().signal, read, ...options,
  });
}

test("path selection resolves scoped or expanded IPv6 neighbors and different local interface names", async () => {
  const { steps, error } = await query(async id => id === "a"
    ? response(id, via("2001:0DB8:0:0:0:0:0:2%lan"))
    : response(id, via(null, "lo")));
  assert.equal(error, "");
  assert.deepEqual(steps.map(step => step.linkId), ["ab", null]);
  const options = { remoteOptions: { neighbors: [{ address: "fe80::1" }] } };
  const reverse = await query(async id => id === "b" ? response(id, via("fe80::1%wan", "wan")) : response(id), {
    startNodeId: "b", links: [{ ...ab, ...options }, { ...ab, id: "cb", from: "c" }],
  });
  assert.deepEqual(reverse.steps.map(step => step.nodeId), ["b", "a"]);
});

test("ambiguous shared interfaces, ECMP and loops never follow arbitrary links", async () => {
  for (const hops of [[via("fe80::2%lan")], [via(other.igpAddress), via(backup.igpAddress)]]) {
    const path = await query(async id => response(id, ...hops));
    assert.match(path.error, /多个下一跳|无法唯一对应/);
    assert.deepEqual(path.steps.map(step => step.linkId), [null]);
  }
  const loop = await query(async id => response(id, id === "a" ? via(other.igpAddress) : via(local.routerId, "wan")));
  assert.match(loop.error, /环路/);
  assert.deepEqual(loop.steps.map(step => step.nodeId), ["a", "b"]);
});

test("a failing hop preserves confirmed steps and reports the failing router", async () => {
  for (const fail of [
    () => { throw new Error("节点离线"); },
    () => ({ ...response("b"), reachable: false, error: "节点离线" }),
    () => ({ ...response("b"), routes: [], error: "节点离线" }),
  ]) {
    const path = await query(async id => id === "a" ? response(id, via(other.igpAddress)) : fail());
    assert.equal(path.error, "B · 节点离线");
    assert.deepEqual(path.steps.map(step => step.nextNodeId), ["b"]);
  }
});

test("an aborted path cannot continue to another router even if the reader ignores cancellation", async () => {
  const controller = new AbortController();
  const calls = [];
  await assert.rejects(query(async (id, target, signal) => {
    calls.push(id);
    assert.equal(target, "2001:db8:ff::1");
    assert.equal(signal, controller.signal);
    controller.abort();
    return response(id, via(other.igpAddress));
  }, { signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(calls, ["a"]);
});

test("a path ending on hop 16 is complete, a longer path never requests hop 17", async () => {
  const nodes = Array.from({ length: 17 }, (_, i) => ({ id: String(i), name: `router-${i}` }));
  const links = nodes.slice(1).map(({ id }, i) => ({ ...ab, id, from: String(i), to: id }));
  for (const end of [15, 16]) {
    const calls = [];
    const path = await query(async id => {
      calls.push(id);
      return response(id, Number(id) === end ? via(null, "lo") : via("192.0.2.55"));
    }, { nodes, links, startNodeId: "0" });
    assert.equal(calls.length, 16);
    assert.equal(path.steps.length, 16);
    if (end === 15) assert.equal(path.error, "");
    else assert.match(path.error, /超过 16 跳/);
  }
});

test("an empty successful lookup is distinct from a transport failure, and special actions end the path", async () => {
  const { routeOutcome, routeSource, routeAddress, diagnosisTarget } = await import("../apps/web/src/shared/route-evidence.ts");
  const empty = await query(async id => ({ ...response(id), reachable: false, status: "no_match", routes: [], table: "master6" }));
  assert.match(empty.notice, /master6 没有匹配路由/);
  assert.equal(empty.error, "");
  const failed = await query(async () => { throw Error("offline"); });
  assert.equal(failed.retryable, true);
  const malformed = await query(async id => ({ ...response(id), status: "unparsed", error: "未能解析", routes: [] }));
  assert.match(malformed.error, /未能解析/);
  assert.ok(!malformed.retryable);
  assert.deepEqual(malformed.steps, []);
  for (const [kind, text] of [["blackhole", /命中丢弃路由/], ["prohibit", /禁止访问/], ["unreachable", /不可达路由/]]) {
    const lookup = await query(async id => ({
      ...response(id), routes: [{ ...response(id).routes[0], summary: kind + " [east_origin 12:00] * (200)" }],
    }));
    assert.equal(lookup.steps.length, 1);
    assert.match(routeOutcome(lookup.steps[0].route), text);
    assert.equal(routeSource(lookup.steps[0].route), "east_origin");
  }
  assert.equal(routeAddress("192.0.2.256"), null);
  assert.equal(routeAddress("2001:db8:::1"), null);
  assert.equal(routeAddress("fe80::1%eth1").family, "ipv6");
  assert.equal(diagnosisTarget("192.0.2.0/33"), null);
  assert.equal(diagnosisTarget("2001:0db8::/32").prefix, "2001:db8::/32");
});

test("prefix diagnosis compares network bits and BIRD length ranges in the entered family", async () => {
  const { diagnosisTarget, prefixMembership } = await import("../packages/contracts/src/prefix-lookup.ts");
  assert.deepEqual(diagnosisTarget("192.0.2.77/24"), { family: "ipv4", address: "192.0.2.0", prefix: "192.0.2.0/24" });
  assert.equal(diagnosisTarget("2001:0db8:abcd:ffff::1/53").prefix, "2001:db8:abcd:f800::/53");
  assert.equal(diagnosisTarget("fe80::1%eth0/64"), null);
  for (const [prefix, rule, status] of [
    ["192.0.2.0/24", "192.0.2.0/24", "match"], ["192.0.2.0/25", "192.0.2.0/24", "miss"],
    ["192.0.2.128/25", "192.0.2.0/24{25,28}", "match"], ["192.0.2.240/29", "192.0.2.0/24{25,28}", "miss"],
    ["192.0.2.0/24", "192.0.2.0/24{25,28}", "miss"], ["0.0.0.0/0", "192.0.2.0/24-", "match"],
    ["192.0.3.0/24", "192.0.2.0/24+", "miss"], ["2001:db8::/32", "2001:0db8::/32", "match"],
    ["2001:db8:10::/48", "2001:db8::/32+", "match"], ["2001:db8:10::/48", "2001:db8::/32-", "miss"],
    ["2001:db8::1/128", "::/0+", "match"], ["192.0.2.0/24", "invalid", "unknown"],
  ]) assert.equal(prefixMembership(prefix, [rule]).status, status, prefix + " " + rule);
});
