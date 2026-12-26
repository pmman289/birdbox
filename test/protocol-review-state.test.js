import assert from 'node:assert/strict';
import test from 'node:test';
import { endpointStatus } from '../apps/web/src/ibgp/use-ibgp-runtime.ts';
import { projectOspfReview } from '../apps/web/src/ospf/preview-state.ts';
import { deploymentResults } from '../apps/web/src/ospf/deployment-results.ts';

function validReview() {
  return { inventoryRevision: 4, valid: true, previewId: 'confirmed', candidateHash: 'version-4',
    configs: ['local', 'edge'].map(nodeId => ({
      nodeId, config: 'candidate-' + nodeId, checked: true,
      diff: { changed: true, added: 1, removed: 0, unified: '+ ' + nodeId }, validation: { ok: true },
    })) };
}

test('OSPF preview preserves the successful candidate and the other node diagnostic when an aggregate success is inconsistent', () => {
  const review = validReview();
  review.configs[1].validation = { ok: false };
  review.diagnostics = [{ nodeId: 'edge', message: '接口不存在' }];
  const state = projectOspfReview(review, 4);
  assert.match(state.error, /预检失败/);
  assert.equal(state.configs.local, 'candidate-local');
  assert.equal(state.diffs.local.unified, '+ local');
  assert.equal(state.diffs.edge.error, '接口不存在');
});

test('OSPF review checks revision, required checks, duplicate results and complete proof, including metadata-only changes', () => {
  const review = validReview();
  assert.equal(projectOspfReview(review, 4).error, '');
  assert.match(projectOspfReview(review, 5).error, /版本/);
  assert.match(projectOspfReview({ ...review, candidateHash: '' }, 4).error, /凭据/);
  assert.match(projectOspfReview({ ...review, configs: [review.configs[0], review.configs[0]] }, 4).error, /重复/);
  assert.equal(projectOspfReview({ ...review, configs: [] }, 4).error, '');
  review.configs[0].checked = false;
  assert.match(projectOspfReview(review, 4).error, /预检失败/);
  review.configs[0].diff.changed = false;
  assert.equal(projectOspfReview(review, 4).diffs.local.checked, false);
  assert.equal(projectOspfReview(review, 4).error, '');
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
