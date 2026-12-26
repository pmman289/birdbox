import assert from 'node:assert/strict';
import test from 'node:test';
import { endpointStatus } from '../apps/web/src/ibgp/use-ibgp-runtime.ts';
import { ospfDomainNodeIds } from '../packages/contracts/src/ospf-scope.ts';
import { projectOspfReview } from '../apps/web/src/ospf/preview-state.ts';
import { deploymentResults } from '../apps/web/src/ospf/deployment-results.ts';

const expected = { id: "core", nodeIds: ["local", "edge"] };
function validReview() {
  return { domain: { id: "core" }, inventoryRevision: 4, valid: true, previewId: 'confirmed', candidateHash: 'version-4',
    configs: ['local', 'edge'].map(nodeId => ({
      nodeId, config: 'candidate-' + nodeId, checked: true,
      diff: { changed: true, added: 1, removed: 0, unified: '+ ' + nodeId }, validation: { ok: true },
    })) };
}

test('OSPF preview preserves the successful candidate and the other node diagnostic when an aggregate success is inconsistent', () => {
  const review = validReview();
  review.configs[1].validation = { ok: false };
  review.diagnostics = [{ nodeId: 'edge', message: '接口不存在' }];
  const state = projectOspfReview(review, 4, expected);
  assert.match(state.error, /预检失败/);
  assert.equal(state.configs.local, 'candidate-local');
  assert.equal(state.diffs.local.unified, '+ local');
  assert.equal(state.diffs.edge.error, '接口不存在');
});

test('OSPF review checks revision, required checks, duplicate results and complete proof, including metadata-only changes', () => {
  const review = validReview();
  assert.equal(projectOspfReview(review, 4, expected).error, '');
  assert.match(projectOspfReview(review, 5, expected).error, /版本/);
  assert.match(projectOspfReview(review, null, expected).error, /版本/);
  assert.match(projectOspfReview({ ...review, candidateHash: '' }, 4, expected).error, /凭据/);
  assert.match(projectOspfReview({ ...review, configs: [review.configs[0], review.configs[0]] }, 4, expected).error, /重复/);
  assert.equal(projectOspfReview({ ...review, configs: [] }, 4, { ...expected, nodeIds: [] }).error, '');
  assert.match(projectOspfReview({ ...review, configs: [] }, 4, expected).error, /不完整/);
  for (const patch of [
    { domain: { id: 'other' } }, { configs: review.configs.slice(1) }, { configs: [null] },
    { configs: [review.configs[0], { ...review.configs[1], nodeId: 'extra' }] },
    { configs: [review.configs[0], { ...review.configs[1], diff: {} }] },
    { configs: [review.configs[0], { ...review.configs[1], checked: undefined }] },
    { configs: [review.configs[0], { ...review.configs[1], config: undefined }] },
  ]) assert.ok(projectOspfReview({ ...review, ...patch }, 4, expected).error);
  review.configs[0].checked = false;
  assert.match(projectOspfReview(review, 4, expected).error, /预检失败/);
  review.configs[0].diff.changed = false;
  assert.equal(projectOspfReview(review, 4, expected).diffs.local.checked, false);
  assert.equal(projectOspfReview(review, 4, expected).error, '');
});

test("OSPF review covers detached and disabled members together with newly linked endpoints", () => {
  const previous = { nodeConfigs: [{ nodeId: "removed", enabled: false }, { nodeId: "local" }], links: [] };
  const next = { nodeConfigs: [{ nodeId: "isolated" }], links: [{ fromNodeId: "local", toNodeId: "edge" }] };
  assert.deepEqual(ospfDomainNodeIds(previous, next), ["removed", "local", "isolated", "edge"]);
  const partial = projectOspfReview(validReview(), 4, { id: "core", nodeIds: ospfDomainNodeIds(previous, next) });
  assert.match(partial.error, /范围/);
  assert.equal(partial.diffs.local.valid, true);
});

test('OSPF partial receipts preserve rollback, unavailable and missing results independently', () => {
  const nodes = ['a', 'b', 'c', 'd', 'e'].map(nodeId => ({ nodeId, status: 'applying' }));
  const report = { applied: false, transactionId: 'test-tx', nodeResults: [
    { nodeId: 'a', status: 'rolled_back' }, { nodeId: 'b', status: 'not_attempted' },
    { nodeId: 'c', status: 'unknown', error: '节点失联' }, { nodeId: 'd', status: 'success' },
  ] };
  const results = deploymentResults(nodes, report, 'unknown');
  assert.deepEqual(results.map(result => result.status), ['rolled_back', 'not_attempted', 'unknown', 'success', 'unknown']);
  assert.equal(results[2].detail, '节点失联');
  assert.match(results[3].detail, /test-tx/);
  assert.match(results[4].detail, /缺少/);
  assert.equal(nodes[0].status, 'applying');
  assert.deepEqual(deploymentResults(nodes.slice(0, 2), { applied: true, nodeIds: ['a'] }, 'applied')
    .map(result => result.status), ['success', 'unknown']);
});

test('iBGP draft disable or failed reads never present stale established status', () => {
  const session = { enabled: true, protocolName: 'ibgp_core' };
  const protocol = { configured: true, established: true, name: session.protocolName };
  const ready = { runtime: { protocols: [protocol] }, pending: false };
  assert.equal(endpointStatus(session, true, ready).label, '已建立');
  assert.equal(endpointStatus(session, false, ready).label, '已停用');
  assert.equal(endpointStatus(session, true, { error: 'offline', pending: false }).label, '读取失败');
  protocol.disabled = true;
  assert.equal(endpointStatus(session, true, ready).label, '已停用');
});
