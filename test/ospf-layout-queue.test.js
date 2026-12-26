import assert from 'node:assert/strict';
import test from 'node:test';
import { effectScope } from 'vue';
import { useOspfLayoutQueue } from '../apps/web/src/ospf/use-ospf-layout-queue.ts';

function queueFixture(t, write, domain) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const nodes = new Set(['a', 'b']);
  const writes = [], errors = [];
  const queue = scope.run(() => useOspfLayoutQueue({
    available: () => nodes,
    domain,
    write: async layout => {
      writes.push(layout);
      return write?.(layout);
    },
    report: error => errors.push(error),
  }));
  return { queue, writes, errors, nodes, dispose: () => scope.stop() };
}

test('OSPF positions merge pending edits by node, preserve explicit locks and serialize writes', async t => {
  const barrier = Promise.withResolvers();
  const { queue, writes, nodes } = queueFixture(t, () => barrier.promise);
  queue.schedule({ a: { x: 101, y: 10 } });
  await Promise.resolve();
  queue.schedule({ a: { x: 102, y: 20 } });
  queue.schedule({ a: { x: 103.4, y: 30, locked: false }, b: { x: 55, y: 44 } });
  nodes.delete('b');
  assert.equal(queue.pending.value, true);
  assert.deepEqual(writes, [{ a: { x: 101, y: 10 } }]);
  barrier.resolve();
  await queue.flush();
  assert.deepEqual(writes, [{ a: { x: 101, y: 10 } }, { a: { x: 103, y: 30, locked: false } }]);
  assert.equal(queue.pending.value, false);
  assert.deepEqual(queue.persisted.value, writes[1]);
});

test('a later successful node patch does not hide an earlier failure, retry only writes unsaved positions', async t => {
  let failure = true;
  const { queue, writes, errors } = queueFixture(t, () => {
    if (failure) throw new Error('offline');
  });
  queue.schedule({ a: { x: 1, y: 2 } });
  await queue.flush();
  failure = false;
  queue.schedule({ b: { x: 3, y: 4 } });
  await queue.flush();
  assert.equal(queue.error.value, 'offline');
  assert.deepEqual(errors, ['offline']);
  queue.retry();
  await queue.flush();
  assert.deepEqual(writes.at(-1), { a: { x: 1, y: 2 } });
  assert.equal(queue.error.value, '');
  assert.deepEqual(queue.persisted.value, { a: { x: 1, y: 2 }, b: { x: 3, y: 4 } });
});

test('a failed patch overtaken by a newer position does not report or retry stale coordinates', async t => {
  const barrier = Promise.withResolvers();
  let first = true;
  const { queue, writes, errors } = queueFixture(t, () => {
    if (!first) return;
    first = false;
    return barrier.promise;
  });
  queue.schedule({ a: { x: 1, y: 2 } });
  await Promise.resolve();
  queue.schedule({ a: { x: 8, y: 9 } });
  barrier.reject(new Error('older position'));
  await queue.flush();
  queue.retry();
  await queue.flush();
  assert.equal(writes.length, 2);
  assert.deepEqual(queue.persisted.value, { a: { x: 8, y: 9 } });
  assert.equal(queue.error.value, '');
  assert.deepEqual(errors, []);
});

test('logout drops queued writes', async t => {
  const barrier = Promise.withResolvers();
  const { queue, writes, errors, dispose } = queueFixture(t, () => barrier.promise);
  queue.schedule({ a: { x: 1, y: 2 } });
  await Promise.resolve();
  queue.schedule({ a: { x: 5, y: 6 } });
  dispose();
  barrier.reject(new Error('late error'));
  await queue.flush();
  assert.deepEqual(errors, []);
  assert.equal(writes.length, 1);
});

test('a domain switch restores global positions but never carries over another domain fallback', async t => {
  const barrier = Promise.withResolvers();
  let current = 'first';
  const { queue, writes, nodes } = queueFixture(t, () => barrier.promise, () => current);
  queue.hydrate({}, new Set(['first', 'second']), nodes);
  queue.schedule({ a: { x: 9, y: 1 } });
  await Promise.resolve();
  current = 'second';
  const fallback = { a: { x: 3, y: 3 }, b: { x: 4, y: 4 } };
  assert.deepEqual(queue.restore(fallback), { a: { x: 9, y: 1 }, b: fallback.b });
  queue.schedule({ a: { x: 10, y: 2 } });
  assert.deepEqual(queue.restore().a, { x: 10, y: 2 });
  barrier.reject(new Error('not saved'));
  await queue.flush();
  assert.deepEqual(queue.restore(), { a: { x: 10, y: 2 } });
  queue.hydrate({}, new Set(['first']), nodes);
  assert.deepEqual(queue.restore(fallback), fallback);
  assert.equal(queue.error.value, '');
  queue.retry();
  await queue.flush();
  assert.equal(writes.length, 2);
});

test('removing and recreating a node discards old fallback, queued and in-flight coordinates', async t => {
  const barrier = Promise.withResolvers();
  const { queue, nodes, writes } = queueFixture(t, () => barrier.promise);
  queue.hydrate({ a: { x: 3, y: 4 } }, new Set(), nodes);
  queue.schedule({ a: { x: 9, y: 1 }, b: { x: 10, y: 2 } });
  await Promise.resolve();
  queue.schedule({ a: { x: 11, y: 1 } });
  nodes.delete('a');
  queue.forget(['a']);
  nodes.add('a');
  barrier.resolve();
  await queue.flush();
  assert.equal(writes.length, 1);
  assert.deepEqual(queue.restore({ a: { x: 0, y: 0 } }), { b: { x: 10, y: 2 } });
  queue.schedule({ a: { x: 50, y: 60 } });
  await queue.flush();
  assert.deepEqual(queue.restore().a, { x: 50, y: 60 });
});

test('a refreshed controller inventory drops failed positions for absent nodes before retry', async t => {
  const { queue, writes } = queueFixture(t, () => { throw new Error('retry me'); });
  queue.schedule({ a: { x: 9, y: 1 }, b: { x: 10, y: 2 } });
  await queue.flush();
  queue.hydrate({}, new Set(), new Set(['b']));
  assert.deepEqual(queue.restore(), { b: { x: 10, y: 2 } });
  queue.retry();
  await queue.flush();
  assert.deepEqual(writes[1], { b: { x: 10, y: 2 } });
});
