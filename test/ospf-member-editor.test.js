import test from 'node:test';
import assert from 'node:assert/strict';
import { useOspfMemberEditor } from '../apps/web/src/ospf/use-ospf-member-editor.ts';
import { enableEndpoint } from '../apps/web/src/ospf/link-draft.ts';

const nodes = [
  { id: 'a', routerId: '192.0.2.1' },
  { id: 'b', routerId: '192.0.2.2' },
];

test('only explicitly joined OSPF members appear in the domain, disabled members remain editable', () => {
  const editor = useOspfMemberEditor(() => nodes);
  editor.loadNodeConfig('a');
  assert.equal(editor.selectedMember.value, false);
  assert.equal(editor.enabled.value, false);
  editor.saveSelectedNodeConfig();
  assert.deepEqual(editor.memberDrafts.value, {});
  editor.joinDomain();
  assert.equal(editor.enabled.value, true);
  assert.equal(editor.memberDrafts.value.a.routerId, nodes[0].routerId);
  editor.enabled.value = false;
  editor.bfd.value = true;
  editor.toggleVersion('ospfv3', true);
  editor.toggleVersion('ospfv2', false);
  editor.toggleVersion('ospfv3', false);
  editor.selectMember('b');
  assert.equal(editor.selectedMember.value, false);
  assert.equal(editor.bfd.value, false);
  assert.deepEqual(editor.enabledVersions.value, ['ospfv2']);
  editor.selectMember('a');
  assert.equal(editor.selectedMember.value, true);
  assert.equal(editor.enabled.value, false);
  assert.equal(editor.bfd.value, true);
  assert.deepEqual(editor.enabledVersions.value, ['ospfv3']);
  assert.deepEqual(Object.keys(editor.memberDrafts.value), ['a']);
});

for (const selected of ["a", "b"]) {
  test(`creating a new OSPF link immediately joins selected endpoint ${selected} and preserves edits`, () => {
    const editor = useOspfMemberEditor(() => nodes);
    editor.loadNodeConfig(selected);
    assert.equal(editor.selectedMember.value, false);
    assert.deepEqual(editor.memberDrafts.value, {});
    editor.joinLinkEndpoints("a", "b");
    assert.equal(editor.selectedMember.value, true);
    assert.equal(editor.enabled.value, true);
    editor.toggleVersion("ospfv3", true);
    editor.routerId.value = "192.0.2.81";
    editor.joinLinkEndpoints("b", "a");
    assert.deepEqual(editor.enabledVersions.value, ["ospfv2", "ospfv3"]);
    assert.equal(editor.routerId.value, "192.0.2.81");
    editor.selectMember(selected === "a" ? "b" : "a");
    assert.equal(editor.selectedMember.value, true);
    assert.deepEqual(editor.enabledVersions.value, ["ospfv2"]);
    assert.deepEqual(editor.memberDrafts.value[selected].versions, ["ospfv2", "ospfv3"]);
    assert.equal(Object.keys(editor.memberDrafts.value).length, 2);
  });
}

test('switching or removing the selected node cannot write A settings back under B', () => {
  let available = nodes;
  const editor = useOspfMemberEditor(() => available);
  const a = enableEndpoint('a', nodes[0].routerId);
  const b = enableEndpoint('b', nodes[1].routerId);
  b.areaOptions = { '0.0.0.8': { networks: [{ prefix: '192.0.2.0/24', hidden: true }] } };
  editor.nodeConfigs.value = { a, b };
  editor.loadNodeConfig('a');
  editor.routerId.value = '192.0.2.99';
  editor.areaOptions.value['0.0.0.3'] = { stub: true };
  editor.updateImportPolicy('ospfv2', { ...a.importPolicies.ospfv2, formAction: 'none' });
  available = [nodes[1]];
  editor.selectMember('b');
  assert.equal(editor.routerId.value, nodes[1].routerId);
  assert.deepEqual(editor.memberDrafts.value.b.areaOptions, b.areaOptions);
  assert.equal(editor.memberDrafts.value.b.importPolicies.ospfv2.formAction, 'all');
  assert.equal(editor.memberDrafts.value.a.routerId, '192.0.2.99');
  editor.nodeConfigs.value = { b };
  editor.loadNodeConfig('b');
  assert.deepEqual(Object.keys(editor.memberDrafts.value), ['b']);
  assert.equal(editor.memberDrafts.value.b.routerId, nodes[1].routerId);
});

test('loading an external snapshot replaces the same member form without mutating the saved data', () => {
  const editor = useOspfMemberEditor(() => nodes);
  editor.loadNodeConfig('a');
  editor.joinDomain();
  editor.routerId.value = '192.0.2.90';
  const replacement = enableEndpoint('a', '192.0.2.80');
  replacement.areaOptions = { '0.0.0.0': { networks: [{ prefix: '192.0.2.0/24', hidden: true }] } };
  editor.nodeConfigs.value = { a: replacement };
  editor.loadNodeConfig('a');
  assert.equal(editor.routerId.value, '192.0.2.80');
  editor.areaOptions.value['0.0.0.0'].networks[0].hidden = false;
  assert.equal(replacement.areaOptions['0.0.0.0'].networks[0].hidden, true);
  assert.equal(editor.memberDrafts.value.a.areaOptions['0.0.0.0'].networks[0].hidden, false);
});
