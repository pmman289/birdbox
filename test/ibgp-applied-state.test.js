import test from 'node:test';
import assert from 'node:assert/strict';
import { appliedAdjacency, appliedSession, endpointStatus } from '../apps/web/src/ibgp/use-ibgp-runtime.ts';
import { compareDomains, deleteIbgpPrompt } from '../apps/web/src/ibgp/domain-comparison.ts';

function sample() {
  const domain = {
    id: 'core', name: 'Core', asn: 64512,
    members: [{ nodeId: 'a', address: '192.0.2.1' }, { nodeId: 'b', address: '192.0.2.2' }],
    adjacencies: [{ id: 'link', leftNodeId: 'a', rightNodeId: 'b', leftSessionId: 'al', rightSessionId: 'bl', enabled: true }],
  };
  const sessions = domain.members.map(({ nodeId, address }) => ({
    id: nodeId + 'l', nodeId, protocolName: 'live_' + nodeId, enabled: true,
    managedBy: { kind: 'ibgp-domain', domainId: 'core', adjacencyId: 'link' },
    localAddress: address, localPort: 179, bgp: {}, channels: { ipv4: {}, ipv6: {} },
  }));
  return { domain, sessions };
}

test('iBGP live session follows the published pair and protocol independently of the draft', () => {
  const { domain, sessions } = sample();
  const draft = { ...domain.adjacencies[0], enabled: false, leftSessionId: 'new' };
  const applied = appliedAdjacency(domain, draft);
  assert.equal(applied, domain.adjacencies[0]);
  const session = appliedSession(domain.id, applied, sessions, 'left');
  const state = { runtime: { protocols: [{ name: 'live_a', configured: true, established: true }] } };
  assert.equal(endpointStatus(session, applied.enabled, state).label, '已建立');
  assert.equal(endpointStatus(session, false, state).label, '已停用');
  assert.equal(appliedSession(domain.id, applied, sessions, 'right'), sessions[1]);
  assert.equal(appliedSession('other', applied, sessions, 'left'), null);
  assert.equal(appliedAdjacency(domain, { ...draft, leftNodeId: 'c' }), null);
  assert.equal(appliedAdjacency(domain, { ...draft, id: 'pending' }), null);
  assert.equal(endpointStatus(null, false, state).label, '尚未应用');
});

test('iBGP compares ASN, member address, link, each endpoint, and channel edits without showing secrets or source', () => {
  const { domain, sessions } = sample();
  const local = structuredClone(domain);
  const [a, b] = structuredClone(sessions);
  local.asn++;
  local.members[1].address = '2001:db8::2';
  local.adjacencies[0].enabled = false;
  a.protocolName = 'new_a';
  a.bgp = { raw: 'PRIVATE_RAW', password: 'PRIVATE_PASSWORD', aoKeys: 'PRIVATE_AO' };
  b.localPort++;
  b.channels.ipv6 = { import: { inlineFilterSource: 'PRIVATE_SRC' }, enabled: true };
  sessions[1].bgp = { password: 'PRIVATE_REMOTE', bfdOptions: 'PRIVATE_OPTIONS' };
  const result = compareDomains(local, domain, { al: a, bl: b }, sessions);
  assert.deepEqual(result.rows.filter(row => row.changed).map(row => row.label), ['内部 ASN', '成员 b']);
  assert.equal(result.connections[0].changed, true);
  const visible = JSON.stringify(result);
  for (const text of ['已停用', '已启用', 'live_a', 'new_a', '180', 'IPv6.enabled']) assert.ok(visible.includes(text), text);
  assert.doesNotMatch(visible, /PRIVATE/);
});

test('iBGP exposes remotely added and removed adjacencies and confirms deletion against saved scope', () => {
  const { domain, sessions } = sample();
  const empty = { ...domain, adjacencies: [] };
  const drafts = { al: sessions[0], bl: sessions[1] };
  assert.equal(compareDomains(empty, domain, {}, sessions).connections[0].changed, true);
  assert.equal(compareDomains(domain, undefined, drafts, []).connections[0].changed, true);
  assert.equal(compareDomains(domain, domain, drafts, sessions).connections[0].changed, false);
  assert.match(deleteIbgpPrompt(domain, true), /Core.*2 个会话配置.*未保存/);
  assert.doesNotMatch(deleteIbgpPrompt(empty, false), /未保存/);
});
