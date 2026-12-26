import test from "node:test";
import assert from "node:assert/strict";
import { domainAreaCount, planAreaRemoval } from "../apps/web/src/ospf/area-draft.ts";
import { deleteDomainPrompt, domainSelection, readDomains } from "../apps/web/src/ospf/domain-draft.ts";

const backbone = "0.0.0.0", transit = "0.0.0.8", other = "0.0.0.9";
test("OSPF area removal includes disconnected and disabled members, preserving all unrelated options", () => {
  const members = {
    a: {
      nodeId: "a", areaOptions: { [transit]: { stub: true }, [other]: { networks: [{ prefix: "192.0.2.0/24", hidden: true }] } },
      virtualLinks: [{ id: "192.0.2.2", area: transit }, { id: "192.0.2.3", area: other }],
    },
    b: { nodeId: "b", areaOptions: { [backbone]: {}, [transit]: { defaultCost: 42 } }, virtualLinks: [] },
    c: { nodeId: "c", enabled: false, virtualLinks: [{ id: "192.0.2.1", area: transit }] },
    d: { nodeId: "d", areaOptions: { [transit]: {} } },
    e: { nodeId: "e", areaOptions: { [other]: {} } },
  };
  const links = [{ from: "a", to: "b", area: transit }, { from: "b", to: "a", area: transit }, { from: "b", to: "e", area: other }];
  const before = structuredClone({ members, links });
  assert.equal(domainAreaCount(members, links), 3);
  assert.equal(planAreaRemoval(backbone, members, links), null);
  const plan = planAreaRemoval(transit, members, links);
  assert.deepEqual({ members, links }, before);
  assert.deepEqual([plan.nodeCount, plan.linkCount, plan.virtualCount], [4, 2, 2]);
  assert.equal(domainAreaCount(plan.members, plan.links), 2);
  assert.deepEqual(plan.links.map(link => link.area), [backbone, backbone, other]);
  for (const member of Object.values(plan.members)) assert.ok(!Object.hasOwn(member.areaOptions ?? {}, transit));
  assert.deepEqual(plan.members.a.virtualLinks, [members.a.virtualLinks[1]]);
  assert.deepEqual(plan.members.c.virtualLinks, []);
  assert.deepEqual(plan.members.a.areaOptions[other], members.a.areaOptions[other]);
  assert.equal(plan.members.e, members.e);
});

test("OSPF domain inventory and active name come from the list revision even if a saved draft shadows selection", () => {
  const active = { id: "prod", name: "Live mesh", links: [{ id: "link" }] };
  const draft = { ...active, name: "Future mesh", links: [] };
  const inventory = { nodes: [{ id: "a" }, { id: "b" }], ospfDomains: [active] };
  const snapshot = readDomains({
    inventoryRevision: 42, inventory, domains: [draft],
    drafts: { prod: { inventoryRevision: 41, domain: draft, savedAt: "2026-12-26T00:00:00Z" } },
  });
  assert.equal(snapshot.inventory, inventory);
  assert.equal(domainSelection(snapshot, "prod").conflict, true);
  assert.equal(domainSelection(snapshot, "prod", true).domain, active);
  const prompt = deleteDomainPrompt(snapshot, "prod", true);
  assert.match(prompt, /已生效的 OSPF 域“Live mesh”/);
  assert.match(prompt, /撤销生效配置及 1 条链路的邻接/);
  assert.match(prompt, /同时删除已保存草稿“Future mesh”/);
  assert.match(prompt, /本地未保存/);
  assert.equal(deleteDomainPrompt(snapshot, "unknown", true), null);
});

test("OSPF deletion distinguishes a draft-only domain from an active domain without links", () => {
  const domain = { id: "fresh", name: "Fresh", links: [] };
  const snapshot = readDomains({ domains: [domain], inventory: { ospfDomains: [] }, drafts: { fresh: { domain } } });
  const prompt = deleteDomainPrompt(snapshot, domain.id, false);
  assert.match(prompt, /尚未应用的 OSPF 草稿“Fresh”/);
  assert.match(prompt, /不会撤销任何实际邻接/);
  assert.doesNotMatch(prompt, /本地未保存/);
  const active = readDomains({ domains: [domain] });
  assert.match(deleteDomainPrompt(active, domain.id, false), /没有已配置的链路邻接/);
});
