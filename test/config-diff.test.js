import test from 'node:test';
import assert from 'node:assert/strict';
import { configChanges, configDiff } from '../src/config-diff.js';
test('Config diff preserves changed policy order and repeated statements, with bounded output', () => {
 assert.equal(configDiff('same', 'same'), '');
 const diff = configDiff('filter x {\na();\nb();\na();\n}', 'filter x {\nb();\na();\na();\n}');
 assert.match(diff, /- a\(\);/); assert.match(diff, /\+ a\(\);/); assert.doesNotMatch(diff, /[+-] b\(\);/);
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

test('separated Kernel/table insertions never count intervening policy lines as changes', () => {
  const middle = Array.from({ length: 22 }, (_, i) => '  policy_' + i + '();');
  const kernel = Array.from({ length: 11 }, (_, i) => '  kernel_' + i + ';');
  const before = ['# router', ...middle, '# end'];
  const after = ['# router', 'ipv4 table transit;', ...middle, ...kernel, '# end'];
  for (const style of ['spaced', 'compact', 'unified']) {
    const diff = configChanges(before.join('\n'), after.join('\n'), style);
    assert.equal(diff.added, 12);
    assert.equal(diff.removed, 0);
    assert.equal(diff.unified.match(/^@@ /gm).length, 2);
    assert.doesNotMatch(diff.unified, /policy_10|^[+-] +policy_/m);
  }
});

test('cost-only updates collapse unchanged interfaces and count just the touched statements', () => {
  const render = cost => Array.from({ length: 14 }, (_, i) => [
    'interface "eth' + i + '" {', '  cost ' + (i === 1 || i === 12 ? cost : 10) + ';', '  hello 5;', '}',
  ].join('\n')).join('\n');
  const result = configChanges(render(11), render(25));
  assert.equal(result.removed, 2);
  assert.equal(result.added, 2);
  assert.doesNotMatch(result.unified, /eth6/);
});

test('one isolated change retains coordinates for both omitted context blocks', () => {
  const before = Array.from({ length: 20 }, (_, i) => "rule_" + i).join("\n");
  for (const style of ["spaced", "compact"]) {
    const { unified } = configChanges(before, before.replace("rule_10", "new_rule"), style);
    assert.match(unified, /^@@ -9,5 \+9,5 @@$/m);
    assert.doesNotMatch(unified, /rule_0|rule_19/);
  }
});

test('short repeated inputs agree with a reference longest common subsequence', () => {
  const combinations = Array.from({ length: 32 }, (_, i) => i.toString(2).split(''));
  for (const a of combinations) for (const b of combinations) {
    let row = new Array(b.length + 1).fill(0);
    for (const line of a) {
      const prev = row;
      row = [0];
      for (let j = 0; j < b.length; j++) row.push(line === b[j] ? prev[j] + 1 : Math.max(row[j], prev[j + 1]));
    }
    const result = configChanges(a.join('\n'), b.join('\n'));
    assert.equal(result.added, b.length - row[b.length]);
    assert.equal(result.removed, a.length - row[b.length]);
  }
});
