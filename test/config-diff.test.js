import test from 'node:test';
import assert from 'node:assert/strict';
import { configChanges, configDiff } from '../src/config-diff.js';
test('Config diff preserves changed policy order and repeated statements, with bounded output', () => {
 assert.equal(configDiff('same', 'same'), '');
 const diff = configDiff('filter x {\na();\nb();\na();\n}', 'filter x {\nb();\na();\na();\n}');
 assert.match(diff, /- a\(\);/); assert.match(diff, /\+ b\(\);/);
 const deletion = configDiff('a();\na();', 'a();'); assert.match(deletion, /- a\(\);/);
 const large = configDiff('before', Array.from({length:2000},(_,i)=>`after${i}`).join('\n')); assert.ok(large.split('\n').length<=1001); assert.match(large,/完整配置/);
});

test('reports full line counts when both sides exceed the display budget', () => {
 const before = Array.from({ length: 2500 }, (_, i) => 'old' + i).join('\n');
 const after = Array.from({ length: 2100 }, (_, i) => 'new' + i).join('\n');
 const diff = configChanges(before, after);
 assert.equal(diff.removed, 2500);
 assert.equal(diff.added, 2100);
 assert.ok(diff.unified.split('\n').length <= 1001);
});

test("credential-only edits stay visible when the directive is outside the diff context", () => {
  const rendered = value => `key { id 17; secret
    # rotated
    # independently
    # of the algorithm
    # and key id
    "${value}";
};`;
  for (const style of ["compact", "spaced", "unified"]) {
    const diff = configChanges(rendered("first-sample-key"), rendered("next-sample-key"), style);
    assert.equal(diff.changed, true);
    assert.equal(diff.added, 1);
    assert.equal(diff.removed, 1);
    assert.doesNotMatch(diff.unified, /sample-key/);
    assert.equal(diff.unified.split("********").length, 3);
  }
});
