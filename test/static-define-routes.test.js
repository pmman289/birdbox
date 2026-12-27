import assert from "node:assert/strict";
import test from "node:test";
import { computed, effectScope, ref } from "vue";
import { useStaticDefineRoutes } from "../apps/web/src/resources/static-define-routes.ts";
import { isStaticPrefix } from "../apps/web/src/shared/resource-list.ts";

const prefix = index => `10.${index >>> 16}.${(index >>> 8) & 255}.${index & 255}/32`;
const define = count => ({ id: "routes", entries: Array.from({ length: count }, (_, index) => prefix(index)) });
function fixture(t, count) {
  const scope = effectScope();
  t.after(() => scope.stop());
  const selected = ref(define(count));
  const routes = scope.run(() => useStaticDefineRoutes(() => selected.value));
  return { selected, routes };
}

test("Static projects normalized IPv4 and IPv6 exact prefixes and preserves the legacy shape up to 256", t => {
  assert.deepEqual(["192.0.2.0/24", "2001:db8::/48", "192.0.2.0/24+", "::/0-", "192.0.2.0/24{24,28}"].filter(isStaticPrefix),
    ["192.0.2.0/24", "2001:db8::/48"]);
  const { selected, routes } = fixture(t, 256);
  selected.value.entries.push("192.0.2.0/24+", "::/0-", "192.0.2.0/24{24,28}");
  assert.deepEqual(routes.matchingOnly.value, ["192.0.2.0/24+", "::/0-", "192.0.2.0/24{24,28}"]);
  assert.equal(routes.rows.value.length, 256);
  assert.equal(Object.keys(routes.overrides.value.routeActions).length, 256);
  assert.equal(Object.keys(routes.overrides.value.routeFilters).length, 256);
  selected.value.entries.push(prefix(256));
  assert.equal(routes.large.value, true);
  assert.deepEqual(routes.overrides.value, { routeActions: {}, routeFilters: {} });
});

test("100,000 prefixes materialize one page, preserving sparse edits through filtering and source changes", t => {
  const { selected, routes } = fixture(t, 100_000);
  assert.equal(routes.entries.value.length, 100_000);
  assert.equal(routes.rows.value.length, 20);
  assert.deepEqual(routes.overrides.value, { routeActions: {}, routeFilters: {} });
  const first = routes.rows.value[0];
  first.enabled = false;
  first.filter.custom = "   ";
  routes.page.value = routes.pages.value;
  const last = routes.rows.value.at(-1);
  assert.equal(last.prefix, prefix(99_999));
  last.filter.custom = "ospf_metric1 = 25;";
  const payload = routes.overrides.value;
  assert.deepEqual(Object.keys(payload.routeActions), [prefix(0)]);
  assert.equal(payload.routeActions[prefix(0)].enabled, false);
  assert.deepEqual(Object.keys(payload.routeFilters), [last.prefix]);
  routes.query.value = last.prefix;
  assert.equal(routes.page.value, 1);
  assert.equal(routes.rows.value.length, 1);
  const original = selected.value;
  selected.value = null;
  assert.equal(routes.action.value, null);
  selected.value = { id: "other", entries: original.entries.slice(0, 257) };
  assert.deepEqual(routes.overrides.value, { routeActions: {}, routeFilters: {} });
  selected.value = original;
  assert.deepEqual(routes.overrides.value, payload);
  routes.rows.value[0].enabled = true;
  assert.deepEqual(routes.overrides.value.routeActions, {});
  routes.clearFilters();
  assert.deepEqual(routes.overrides.value.routeFilters, {});
});

test("legacy via defaults, disabled entries, ECMP and filters survive bulk forwarding across pages", t => {
  const { routes } = fixture(t, 301);
  const inherited = { type: "via", enabled: true, nextHops: [
    { address: "192.0.2.1", interface: null, weight: 1, bfd: false, onlink: false },
  ], recursiveVia: null };
  const special = { ...inherited, enabled: false };
  const operation = { type: "set", attribute: "preference", value: 200 };
  routes.reset({
    defineId: "routes", action: "via 192.0.2.1",
    routeActions: { [prefix(0)]: inherited, [prefix(300)]: special, "192.0.2.2/32": "unreachable" },
    routeFilters: { [prefix(300)]: { operations: [operation], custom: "" } },
  });
  assert.deepEqual(routes.overrides.value.routeActions, { [prefix(300)]: special });
  routes.rows.value[0].nextHops[0].bfd = true;
  assert.equal(routes.overrides.value.routeActions[prefix(0)].nextHops[0].bfd, true);
  const ecmp = structuredClone(inherited);
  ecmp.nextHops.push({ address: "192.0.2.7", interface: "eth0", weight: 4, bfd: true, onlink: true });
  routes.setForwarding(ecmp);
  assert.deepEqual(routes.action.value, ecmp);
  assert.deepEqual(routes.overrides.value.routeActions, { [prefix(300)]: { ...ecmp, enabled: false } });
  routes.query.value = prefix(300);
  assert.deepEqual(routes.rows.value[0].filter.operations, [operation]);
  assert.equal(routes.rows.value[0].enabled, false);
  routes.rows.value[0].nextHops[0].weight = 8;
  assert.equal(routes.action.value.nextHops[0].weight, 1);
  assert.equal(inherited.nextHops[0].weight, 1);
});


for (const count of [2, 300]) test("editing a nested next hop or filter revokes a serialized review with " + count + " prefixes", t => {
  const { routes } = fixture(t, count);
  const row = routes.rows.value[0];
  row.type = "via";
  row.nextHops.push({ address: "192.0.2.3", interface: null, weight: 1, onlink: false, bfd: false });
  row.filter.operations.push({ type: "set", attribute: "preference", value: 123 });
  const signature = computed(() => JSON.stringify(routes.overrides.value));
  const before = signature.value;
  row.nextHops[0].address = "192.0.2.4";
  const forwardingChanged = signature.value;
  assert.notEqual(forwardingChanged, before);
  row.filter.operations[0].value = 250;
  assert.notEqual(signature.value, forwardingChanged);
  assert.equal(routes.overrides.value.routeFilters[prefix(0)].operations[0].value, 250);
});
