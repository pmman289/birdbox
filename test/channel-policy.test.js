import assert from 'node:assert/strict';
import test from 'node:test';
import { insertFunction, MAX_FUNCTION_STEPS, parseCommunities, policySummary } from '../apps/web/src/sessions/channel-policy.ts';
import { checkTimers, fieldForMessage, firstSessionProblem } from '../apps/web/src/sessions/session-validation.ts';
import { defaultBgpOptions, defaultChannel } from '../apps/web/src/sessions/session-draft.ts';

test('Function insertion respects moved system step, uniqueness and count limit without mutating the current draft', () => {
  const fn = functionId => ({ type: 'function', functionId, action: 'execute' });
  const form = { type: 'form' };
  const policy = { ...defaultChannel().importPolicy, steps: [fn('first'), form, fn('last')] };
  const result = insertFunction(policy, 'new');
  assert.deepEqual(result.steps, [fn('first'), fn('new'), form, fn('last')]);
  assert.deepEqual(policy.steps, [fn('first'), form, fn('last')]);
  assert.equal(insertFunction(result, 'new'), result);
  const full = { ...policy, steps: [...Array.from({ length: MAX_FUNCTION_STEPS }, (_, n) => fn(String(n))), form] };
  assert.equal(insertFunction(full, 'extra'), full);
  assert.deepEqual(insertFunction({ ...policy, steps: [] }, 'only').steps, [fn('only'), form]);
});

test('policy summary distinguishes unavailable references from an item-local filter and omits source text', () => {
  const policy = { ...defaultChannel().importPolicy, mode: 'custom', inlineFilterSource: 'if true then accept;\nreject;' };
  const summary = value => policySummary(value, 'import', [], null, []);
  assert.equal(summary(policy), '当前项 Filter · 2 行');
  assert.equal(summary({ ...policy, inlineFilterSource: '' }), '当前项 Filter · 待填写');
  assert.equal(summary({ ...policy, inlineFilterSource: null, filterId: 'missing' }), 'Filter · 引用不可用');
});

test('Community attributes require decimal components within the standard and large field ranges', () => {
  assert.deepEqual(parseCommunities('65535:0\n1:2, 3:4', false), ['(65535, 0)', '(1, 2)', '(3, 4)']);
  assert.deepEqual(parseCommunities('4294967295:0:23', true), ['(4294967295, 0, 23)']);
  for (const bad of ['1:', ':2', '1:65536', '-1:0', '1:0x10', '1:1e2', '2:3:4', '', '1:2,3:']) {
    assert.throws(() => parseCommunities(bad, false), /Community/);
  }
  assert.throws(() => parseCommunities('1:2:4294967296', true), /Large Community/);
});

test('BGP timers return the actual dependent control and honor disabled or default Hold Time', () => {
  const check = overrides => checkTimers({ ...defaultBgpOptions(), ...overrides })?.field;
  assert.equal(check({ holdTime: 0 }), undefined);
  assert.equal(check({ holdTime: 0, keepaliveTime: 1 }), 'keepaliveTime');
  assert.equal(check({ minKeepaliveTime: 81 }), 'minKeepaliveTime');
  assert.equal(check({ errorWaitMax: 2 }), 'errorWaitMin');
  assert.equal(check({ errorWaitMin: 10, errorWaitMax: 9 }), 'errorWaitMax');
  assert.equal(fieldForMessage('Keepalive Time 不能大于 Hold Time'), 'keepaliveTime');
});

test('channel checks retain family context and require a scope for direct link-local addresses only', () => {
  const draft = { localAsn: 64512, localPort: 179, localAddress: null, bgp: defaultBgpOptions(),
    channels: { ipv4: defaultChannel(), ipv6: defaultChannel() } };
  const check = address => firstSessionProblem(draft, { address });
  assert.equal(check('fe80::1')?.field, 'interface');
  assert.equal(check('fe80::1%eth0'), null);
  draft.bgp.capabilities = 'off';
  assert.equal(check('2001:db8::1')?.field, 'capabilities');
  assert.equal(check('192.0.2.1'), null);
  Object.assign(draft.channels.ipv6, { nextHopKeep: 'on', nextHopSelf: 'ibgp' });
  assert.equal(check('192.0.2.1')?.family, 'ipv6');
  draft.channels.ipv6.enabled = false;
  assert.equal(check('192.0.2.1'), null);
});
