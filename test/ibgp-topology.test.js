import test from "node:test";
import assert from "node:assert/strict";

import { defaultLayoutFor, projectIbgpPosition, savedIbgpPosition } from "../apps/web/src/ibgp/use-ibgp-canvas.ts";
import { canvasMembers, configuredDomain, configuredSessions, isolatedMembers, setMemberAddress } from "../apps/web/src/ibgp/domain-draft.ts";

test("compact iBGP projection is reversible and keeps the first four nodes legible on a phone", () => {
  for (const compact of [true, false]) {
    for (let i = 0; i < 40; i++) {
      const position = { ...defaultLayoutFor(i), locked: i % 2 === 1 };
      const view = projectIbgpPosition(position, compact);
      assert.deepEqual(savedIbgpPosition(view, compact), position);
      if (compact && i < 4) {
        assert.ok(view.x + 144 <= 240);
        assert.ok(view.y + 68 <= 420);
        if (i > 0) assert.ok(view.y - projectIbgpPosition(defaultLayoutFor(i - 1), true).y > 68);
      }
    }
  }
});

test("available iBGP nodes are separate from saved members and endpoints", () => {
  const nodes = [
    { id: "a", igpAddress: "10.0.0.1" },
    { id: "b", routerId: "192.0.2.9" },
    { id: "c", igpAddress: "10.0.0.3" },
    { id: "spare", routerId: "192.0.2.5" },
  ];
  const saved = { members: [{ nodeId: "c", address: "10.0.0.99" }] };
  const members = canvasMembers(nodes, saved.members);
  assert.deepEqual(members.map(m => m.address), ["10.0.0.99", "10.0.0.1", "", ""]);
  const draft = {
    members,
    layout: { c: { x: 10, y: 15 }, spare: { x: 30, y: 50 } },
    adjacencies: [],
  };
  assert.deepEqual(configuredDomain(draft).members, []);
  assert.deepEqual(configuredDomain(draft, saved).members, saved.members);
  draft.adjacencies.push({ leftNodeId: "b", rightNodeId: "a", enabled: false });
  setMemberAddress(members[2], {}, "10.0.0.2");
  const submitted = configuredDomain(draft, saved);
  assert.deepEqual(submitted.members.map(m => m.address), ["10.0.0.99", "10.0.0.1", "10.0.0.2"]);
  assert.deepEqual(submitted.layout, { c: { x: 10, y: 15 } });
  assert.equal(draft.members.length, 4);
  assert.ok(draft.layout.spare);
  assert.notEqual(members[0], saved.members[0]);
});

test("editing an iBGP endpoint propagates its address only to sessions using the same node default", () => {
  const member = { nodeId: "a", address: "10.0.0.1" };
  const sessions = {
    first: { nodeId: "a", localAddress: member.address },
    independent: { nodeId: "a", localAddress: "192.0.2.1" },
    remote: { nodeId: "b", localAddress: member.address },
  };
  setMemberAddress(member, sessions, "10.0.0.20");
  assert.equal(member.address, "10.0.0.20");
  assert.equal(sessions.first.localAddress, member.address);
  assert.equal(sessions.independent.localAddress, "192.0.2.1");
  assert.equal(sessions.remote.localAddress, "10.0.0.1");
});

test("retiring one disconnected iBGP member preserves the other isolated nodes and reconnection restores the same sessions", () => {
  const members = ["a", "b", "c", "d"].map((nodeId, index) => ({ nodeId, address: "10.0.0." + (index + 1) }));
  const ab = { id: "ab", leftNodeId: "a", rightNodeId: "b", leftSessionId: "aa", rightSessionId: "ba" };
  const bc = { id: "bc", leftNodeId: "b", rightNodeId: "c", leftSessionId: "bb", rightSessionId: "cb", enabled: false };
  const stored = { members, adjacencies: [ab, bc], layout: { a: { x: 10, y: 20 } } };
  const draft = { ...stored, members: canvasMembers([{ id: "free" }], members), adjacencies: [bc] };
  const edits = Object.fromEntries(["aa", "ba", "bb", "cb"].map(id => [id, { id }]));
  const pending = new Set(["a"]);
  assert.deepEqual(isolatedMembers(draft, stored).map(item => item.nodeId), ["a", "d"]);
  assert.deepEqual(configuredDomain(draft, stored, pending).members, members.slice(1));
  assert.deepEqual(configuredDomain(draft, stored, pending).layout, {});
  assert.deepEqual(configuredSessions(draft, edits), [edits.bb, edits.cb]);
  assert.deepEqual(configuredDomain(draft, stored, new Set()).members, members);
  draft.adjacencies.push(ab);
  const connected = configuredDomain(draft, stored, pending);
  assert.deepEqual(connected.members, members);
  assert.deepEqual(connected.layout, stored.layout);
  assert.deepEqual(configuredSessions(connected, edits), [edits.bb, edits.cb, edits.aa, edits.ba]);
  assert.deepEqual(isolatedMembers(draft, stored), [members[3]]);
});
