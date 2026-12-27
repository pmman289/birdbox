<script setup lang="ts">
import { indexPolicyReferences } from "@birdbox/contracts/define-references";
import UiIcon from "../shared/UiIcon.vue";
import { computed, toRef } from "vue";

import type {
  Inventory,
  PolicyCollection,
  PolicyDefine,
  SourcePolicyEgress,
  StaticProtocol,
} from "@birdbox/contracts/inventory";

import { locateBird } from "../shared/events";
import type { ResourceEditKind } from "../shared/events";
import { useDashboardStore } from "../dashboard/dashboard-store";
import { abnormalNode, nodeConnectionStatus, resourcePageLookup, type ResourceListItem } from "../shared/resource-list";
import { resourceScopeCompactLabel, resourceScopeLabel } from "../shared/resource-scope";

const props = defineProps<{ kind: ResourceEditKind; selectedNodeIds?: string[]; items: ResourceListItem[]; reorderDisabled?: boolean }>();
const emit = defineEmits<{
  inspect: [id: string];
  "toggle-node": [nodeId: string];
  move: [collection: "defines" | "functions", id: string, direction: "up" | "down"];
}>();
const kind = toRef(props, "kind");
const { dashboard } = useDashboardStore();
const inventory = computed<Inventory | null>(() => dashboard.value?.inventory ?? null);
const nodeNames = computed(() => new Map((inventory.value?.nodes ?? []).map((node) => [node.id, node.name])));
const selection = computed(() => new Set(props.selectedNodeIds));
const resourceIds = computed(() => props.items.map(item => item.id));
function visibleRows<T extends { id: string }>(read: () => T[] | undefined) {
  const resources = computed(read);
  const lookup = computed(() => resourcePageLookup(resources.value ?? []));
  return computed(() => lookup.value(resourceIds.value));
}
const externalPeers = visibleRows(() => inventory.value?.peers.filter(peer => !peer.managedBy));
const nodes = visibleRows(() => inventory.value?.nodes);
const defines = visibleRows(() => inventory.value?.defines);
const staticProtocols = visibleRows(() => inventory.value?.staticProtocols);
const staticDefines = computed(() => new Map(props.items.map(item => [item.id, item.staticDefine])));
const directProtocols = visibleRows(() => inventory.value?.directProtocols);
const pipeProtocols = visibleRows(() => inventory.value?.pipeProtocols);
const kernelProtocols = visibleRows(() => inventory.value?.kernelProtocols);
const functions = visibleRows(() => inventory.value?.functions);
const filters = visibleRows(() => inventory.value?.filters);
const rpki = visibleRows(() => inventory.value?.rpki);
const sourcePolicies = visibleRows(() => inventory.value?.sourcePolicies);
const defineOrder = computed(() => new Map((inventory.value?.defines ?? []).map((resource, i) => [resource.id, i + 1])));
const functionOrder = computed(() => new Map((inventory.value?.functions ?? []).map((resource, i) => [resource.id, i + 1])));
const nodeHealth = computed(() => new Map((dashboard.value?.health.nodeStatuses ?? []).map(node => [node.nodeId, node])));
function connectionLabel(nodeId: string): string {
  return ({ online: '在线', offline: '离线', unknown: '未检查' })[nodeConnectionStatus(nodeHealth.value.get(nodeId))]!;
}

function edit(kind: ResourceEditKind, id: string): void {
  window.dispatchEvent(new CustomEvent("birdbox:resource-edit", { detail: { kind, id } }));
}

function status(resource: { enabled: boolean }, collection: PolicyCollection): string {
  if (!resource.enabled) return "已停用";
  if (collection === "functions" && "callable" in resource && resource.callable === false) return "仅源码引用";
  return "已启用";
}

// Count distinct consumers using the same references as the editor and preview.
const policyReferences = computed(() => inventory.value && indexPolicyReferences(inventory.value));
const referenceCounts = computed(() => {
  const state = inventory.value;
  const collection = kind.value;
  const counts = new Map<string, number>();
  if (!state || (collection !== "defines" && collection !== "functions" && collection !== "filters")) return counts;
  const references = policyReferences.value;
  if (!references) return counts;
  const page = { defines, functions, filters }[collection];
  for (const resource of page.value) {
    counts.set(resource.id, references(resource, collection).length);
  }
  return counts;
});

function openPipeRuntime(id: string): void {
  window.dispatchEvent(new CustomEvent("birdbox:pipe-runtime-open", { detail: { id } }));
}
function openSourceRuntime(id: string): void {
  window.dispatchEvent(new CustomEvent("birdbox:source-policy-runtime-open", { detail: { id } }));
}
function pipePolicySummary(policy: Inventory["pipeProtocols"][number]["exportPolicy"]): string {
  return policy.mode === "custom" ? "Filter" : policy.mode === "combined" ? "组合策略" : policy.formAction === "all" ? "允许" : "禁止";
}
function kernelExportSummary(resource: Inventory["kernelProtocols"][number]): string {
  if (!resource.exportPolicies) return resource.exportPolicy.formAction;
  return (["ipv4", "ipv6"] as const)
    .filter((family) => resource[family])
    .map((family) => {
      const setting = resource.exportPolicies?.[family];
      if (!setting || setting.mode === "visual") return `${family === "ipv4" ? "v4" : "v6"}: 可视化`;
      return `${family === "ipv4" ? "v4" : "v6"}: krt_prefsrc ${setting.prefSrc ?? "未设置"}`;
    })
    .join(" / ");
}


function defineType(resource: PolicyDefine): string {
  if (resource.type === "cidr4") return resource.entrySource.kind === "irr-as-set" ? "IPv4 · AS-SET" : "IPv4 CIDR";
  if (resource.type === "cidr6") return resource.entrySource.kind === "irr-as-set" ? "IPv6 · AS-SET" : "IPv6 CIDR";
  return "表达式";
}

function defineValue(resource: PolicyDefine): string {
  if (resource.type === "expression") return resource.value;
  if (resource.entrySource.kind === "irr-as-set") {
    const state = resource.sync.status === "error" ? `同步失败 · 旧快照 ${resource.entries.length} 条` : `${resource.entrySource.asSet} · ${resource.entries.length} 条`;
    return `${state} · ${resource.entrySource.server}`;
  }
  return resource.entries.join(", ");
}

function openRpkiRuntime(id: string): void { window.dispatchEvent(new CustomEvent("birdbox:rpki-runtime-open", { detail: { id } })); }
function openSystemRuntime(kind: "directs" | "kernels", id: string): void { window.dispatchEvent(new CustomEvent("birdbox:system-runtime-open", { detail: { kind, id } })); }
function openStaticRuntime(id: string) { window.dispatchEvent(new CustomEvent("birdbox:static-runtime-open", { detail: { id } })); }

function staticSummary(resource: StaticProtocol): string {
  if (!resource.defineId) return `${resource.routes?.length ?? 0} 条直接路由${resource.raw ? " · + 自定义" : ""} · ${resource.table?.name ?? (resource.family === "ipv4" ? "master4" : "master6")}`;
  const filterCount = Object.values(resource.routeFilters ?? {})
    .filter((filter) => filter.operations.length > 0 || filter.custom).length;
  const source = staticDefines.value.get(resource.id);
  const summary = `${source?.name ?? resource.defineId} · ${source ? source.count + " 条 CIDR" : "未找到关联 Define"} · ${filterCount} 条有 per-route 块`;
  return `${summary}${resource.routes?.length ? ` · ${resource.routes.length} 条直接路由` : ""}${resource.raw ? " · + 自定义" : ""} · ${resource.table?.name ?? (resource.family === "ipv4" ? "master4" : "master6")}`;
}

function sourcePolicySources(resource: SourcePolicyEgress): number {
  return resource.groups.reduce((count, group) => count + group.sources.length, 0);
}

</script>

<template>
  <template v-if="kind === 'nodes'">
    <tr v-if="!inventory?.nodes.length"><td colspan="6" class="empty-cell">尚无受管节点</td></tr>
    <tr v-for="node in nodes" v-else :key="node.id" :data-resource-id="node.id" :class="{ 'is-selected': selection.has(node.id) }">
      <td>
        <div class="resource-node">
          <div v-if="node.transport === 'agent'" class="resource-node-select">
            <input type="checkbox" :checked="selection.has(node.id)" :aria-label="`选择节点 ${node.name} 批量升级 Agent`"
              title="选择此 Agent 节点" @change="emit('toggle-node', node.id)">
            <span><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (node.name)" @click="emit('inspect', node.id)"><strong>{{ node.name }}</strong></button><small :title="node.id">{{ node.id }}</small></span>
          </div>
          <template v-else>
            <UiIcon name="server" :size="17" /><span><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (node.name)" @click="emit('inspect', node.id)"><strong>{{ node.name }}</strong></button><small :title="node.id">{{ node.id }}</small></span>
          </template>
        </div>
      </td>
      <td>
        <span class="resource-transport">
          <UiIcon :name="node.transport === 'agent' ? 'network' : node.transport === 'ssh' ? 'link' : 'server'" :size="15" />
          {{ node.transport === 'agent' ? 'Agent' : node.transport === 'ssh' ? 'SSH' : '本机' }}
        </span>
        <small v-if="node.transport === 'ssh'">{{ node.sshUser ? `${node.sshUser}@` : "" }}{{ node.sshHost }}:{{ node.sshPort }}</small>
        <small v-if="node.transport === 'agent'" class="agent-description">节点主动连接</small>
      </td>
      <td><code>{{ node.routerId }}</code><small v-if="node.igpAddress">IGP {{ node.igpAddress }}</small></td>
      <td><code>{{ node.listenPort }}</code></td>
      <td>
        <span class="resource-state" :class="nodeConnectionStatus(nodeHealth.get(node.id))" :title="nodeHealth.get(node.id)?.error ?? undefined">{{ connectionLabel(node.id) }}</span>
        <small v-if="nodeHealth.get(node.id)?.reachable && abnormalNode(nodeHealth.get(node.id))" class="resource-bird-warning">
          {{ nodeHealth.get(node.id)?.bird2 === false ? "BIRD 不可用" : "状态异常" }}
        </small>
      </td>
      <td><span class="resource-row-actions">
        <button class="row-edit-button" type="button" title="BIRD 运维" :aria-label="'BIRD 运维 ' + node.name"
          @click="locateBird(node.id)"><UiIcon name="activity" :size="16" /></button>
        <button class="row-edit-button" type="button" title="编辑节点" :aria-label="`编辑节点 ${node.name}`" @click="edit('nodes', node.id)"><UiIcon name="edit" :size="16" /></button>
      </span></td>
    </tr>
  </template>

  <template v-else-if="kind === 'peers'">
    <tr v-if="!externalPeers.length"><td colspan="5" class="empty-cell">尚无 eBGP 远端</td></tr>
    <tr v-for="peer in externalPeers" v-else :key="peer.id" :data-resource-id="peer.id">
      <td><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (peer.name)" @click="emit('inspect', peer.id)"><strong>{{ peer.name }}</strong></button><small :title="peer.id">{{ peer.id }}</small></td>
      <td>{{ nodeNames.get(peer.nodeId) ?? peer.nodeId }}</td>
      <td><code>{{ peer.address.includes(":") ? `[${peer.address}]` : peer.address }}:{{ peer.port }}</code></td>
      <td><code>AS{{ peer.asn }}</code></td>
      <td><button class="row-edit-button" type="button" title="编辑 Peer" :aria-label="`编辑 Peer ${peer.name}`" @click="edit('peers', peer.id)"><UiIcon name="edit" :size="16" /></button></td>
    </tr>
  </template>

  <template v-else-if="kind === 'defines'">
    <tr v-if="!inventory?.defines.length"><td colspan="8" class="empty-cell">尚无 Define</td></tr>
    <tr v-for="resource in defines" v-else :key="resource.id" :data-resource-id="resource.id">
      <td><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (resource.label)" @click="emit('inspect', resource.id)"><strong>{{ resource.label }}</strong></button><small :title="`${resource.name} · ${resource.id}`">{{ resource.name }} · {{ resource.id }}</small></td>
      <td>{{ defineType(resource) }}</td>
      <td :title="resourceScopeLabel(resource, nodeNames)">{{ resourceScopeCompactLabel(resource, nodeNames) }}</td>
      <td>{{ defineOrder.get(resource.id) }}</td>
      <td><code class="entry-summary" :title="defineValue(resource)">{{ defineValue(resource) }}</code></td>
      <td><span class="resource-state" :class="resource.enabled ? 'enabled' : 'disabled'">{{ status(resource, 'defines') }}</span></td>
      <td>{{ referenceCounts.get(resource.id) }}</td>
      <td><span class="resource-row-actions">
        <button class="row-edit-button" type="button" title="上移 Define" :aria-label="`上移 Define ${resource.name}`" data-move-resource :disabled="reorderDisabled || defineOrder.get(resource.id) === 1" @click="emit('move', 'defines', resource.id, 'up')"><UiIcon name="arrowUp" :size="16" /></button>
        <button class="row-edit-button" type="button" title="下移 Define" :aria-label="`下移 Define ${resource.name}`" data-move-resource :disabled="reorderDisabled || defineOrder.get(resource.id) === inventory?.defines.length" @click="emit('move', 'defines', resource.id, 'down')"><UiIcon name="arrowDown" :size="16" /></button>
        <button class="row-edit-button" type="button" title="编辑 Define" :aria-label="`编辑 Define ${resource.name}`" @click="edit('defines', resource.id)"><UiIcon name="edit" :size="16" /></button>
      </span></td>
    </tr>
  </template>

  <template v-else-if="kind === 'statics'">
    <tr v-if="!inventory?.staticProtocols.length"><td colspan="7" class="empty-cell">尚无 Static 资源</td></tr>
    <tr v-for="resource in staticProtocols" v-else :key="resource.id" :data-resource-id="resource.id">
      <td><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (resource.label)" @click="emit('inspect', resource.id)"><strong>{{ resource.label }}</strong></button><small :title="`${resource.name} · ${resource.id}`">{{ resource.name }} · {{ resource.id }}</small></td>
      <td>{{ nodeNames.get(resource.nodeId) ?? resource.nodeId }}</td>
      <td>{{ resource.family === "ipv4" ? "IPv4" : "IPv6" }}</td>
      <td><code>{{ staticSummary(resource) }}</code></td>
      <td><code>{{ resource.importPolicy?.mode === "custom" ? "Filter" : resource.importPolicy?.mode === "combined" ? "Function" : resource.importPolicy?.formAction ?? resource.import }} / {{ resource.export }}</code></td>
      <td><span class="resource-state" :class="resource.enabled ? 'enabled' : 'disabled'">{{ resource.enabled ? "已启用" : "已停用" }}</span></td>
      <td><span class="resource-row-actions"><button class="secondary-button compact-command" type="button" title="查看 Static 运行态" :aria-label="`查看 Static ${resource.name} 运行态`" @click="openStaticRuntime(resource.id)">运行态</button><button class="row-edit-button" type="button" title="编辑 Static" :aria-label="`编辑 Static ${resource.name}`" @click="edit('statics', resource.id)"><UiIcon name="edit" :size="16" /></button></span></td>
    </tr>
  </template>

  <template v-else-if="kind === 'directs'">
    <tr v-if="!inventory?.directProtocols.length"><td colspan="6" class="empty-cell">尚无 Direct 资源</td></tr>
    <tr v-for="resource in directProtocols" v-else :key="resource.id" :data-resource-id="resource.id">
      <td><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (resource.label)" @click="emit('inspect', resource.id)"><strong>{{ resource.label }}</strong></button><small :title="`${resource.name} · ${resource.id}`">{{ resource.name }} · {{ resource.id }}</small></td>
      <td>{{ nodeNames.get(resource.nodeId) ?? resource.nodeId }}</td>
      <td><code>{{ resource.interfaces.length ? resource.interfaces.join(', ') : '*' }}</code></td>
      <td>{{ [resource.ipv4 ? 'IPv4' : '', resource.ipv6 ? 'IPv6' : ''].filter(Boolean).join(' / ') }}</td>
      <td><span class="resource-state" :class="resource.enabled ? 'enabled' : 'disabled'">{{ resource.enabled ? '已启用' : '已停用' }}</span></td>
      <td><span class="resource-row-actions"><button class="secondary-button compact-command" type="button" :aria-label="`查看 Direct ${resource.name} 运行态`" @click="openSystemRuntime('directs', resource.id)">运行态</button><button class="row-edit-button" type="button" title="编辑 Direct" :aria-label="`编辑 Direct ${resource.name}`" @click="edit('directs', resource.id)"><UiIcon name="edit" :size="16" /></button></span></td>
    </tr>
  </template>

  <template v-else-if="kind === 'pipes'">
    <tr v-if="!(inventory?.pipeProtocols ?? []).length"><td colspan="7" class="empty-cell">尚无 Pipe 资源。添加 Pipe，在同一节点的两张 BIRD 路由表间传递路由。</td></tr>
    <tr v-for="resource in pipeProtocols" v-else :key="resource.id" :data-resource-id="resource.id">
      <td><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (resource.label)" @click="emit('inspect', resource.id)"><strong>{{ resource.label }}</strong></button><small :title="`${resource.name} · ${resource.id}`">{{ resource.name }} · {{ resource.id }}</small></td>
      <td :title="resourceScopeLabel(resource, nodeNames)">{{ resourceScopeCompactLabel(resource, nodeNames) }}</td>
      <td>{{ resource.family === 'ipv4' ? 'IPv4' : 'IPv6' }}</td>
      <td><code>{{ resource.table.name }} ⇄ {{ resource.peerTable.name }}</code></td>
      <td><small>主表 → 对端：{{ pipePolicySummary(resource.exportPolicy) }}</small><small>对端 → 主表：{{ pipePolicySummary(resource.importPolicy) }}</small></td>
      <td><span class="resource-state" :class="resource.enabled ? 'enabled' : 'disabled'">{{ resource.enabled ? '配置已启用' : '配置已停用' }}</span></td>
      <td><span class="resource-row-actions"><button class="secondary-button compact-command" type="button" :aria-label="`查看 Pipe ${resource.name} 运行态`" @click="openPipeRuntime(resource.id)">运行态</button><button class="row-edit-button" type="button" :aria-label="`编辑 Pipe ${resource.name}`" @click="edit('pipes', resource.id)"><UiIcon name="edit" :size="16" /></button></span></td>
    </tr>
  </template>

  <template v-else-if="kind === 'kernels'">
    <tr v-if="!inventory?.kernelProtocols.length"><td colspan="6" class="empty-cell">尚无 Kernel 资源</td></tr>
    <tr v-for="resource in kernelProtocols" v-else :key="resource.id" :data-resource-id="resource.id">
      <td><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (resource.label)" @click="emit('inspect', resource.id)"><strong>{{ resource.label }}</strong></button><small :title="`${resource.name} · ${resource.id}`">{{ resource.name }} · {{ resource.id }}</small></td>
      <td :title="resourceScopeLabel(resource, nodeNames)">{{ resourceScopeCompactLabel(resource, nodeNames) }}</td>
      <td>{{ [resource.ipv4 ? 'IPv4' : '', resource.ipv6 ? 'IPv6' : ''].filter(Boolean).join(' / ') }}</td>
      <td><small>Import：{{ resource.importPolicies ? [resource.ipv4 ? `v4 ${pipePolicySummary(resource.importPolicies.ipv4)}` : '', resource.ipv6 ? `v6 ${pipePolicySummary(resource.importPolicies.ipv6)}` : ''].filter(Boolean).join(' / ') : pipePolicySummary(resource.importPolicy) }}</small><small>Export：{{ kernelExportSummary(resource) }}</small><small>{{ [resource.ipv4 ? resource.tables?.ipv4.name ?? 'master4' : '', resource.ipv6 ? resource.tables?.ipv6.name ?? 'master6' : ''].filter(Boolean).join(' / ') }} → Linux {{ resource.table ?? 'main' }}</small></td>
      <td><span class="resource-state" :class="resource.enabled ? 'enabled' : 'disabled'">{{ resource.enabled ? '已启用' : '已停用' }}</span></td>
      <td><span class="resource-row-actions"><button class="secondary-button compact-command" type="button" :aria-label="`查看 Kernel ${resource.name} 运行态`" @click="openSystemRuntime('kernels', resource.id)">运行态</button><button class="row-edit-button" type="button" title="编辑 Kernel" :aria-label="`编辑 Kernel ${resource.name}`" @click="edit('kernels', resource.id)"><UiIcon name="edit" :size="16" /></button></span></td>
    </tr>
  </template>

  <template v-else-if="kind === 'functions'">
    <tr v-if="!inventory?.functions.length"><td colspan="6" class="empty-cell">尚无 Function</td></tr>
    <tr v-for="resource in functions" v-else :key="resource.id" :data-resource-id="resource.id">
      <td><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (resource.label ?? resource.name)" @click="emit('inspect', resource.id)"><strong>{{ resource.label ?? resource.name }}</strong></button><small :title="`${resource.name} · ${resource.id}`">{{ resource.name }} · {{ resource.id }}</small></td>
      <td :title="resourceScopeLabel(resource, nodeNames)">{{ resourceScopeCompactLabel(resource, nodeNames) }}</td>
      <td>{{ functionOrder.get(resource.id) }}</td>
      <td><span class="resource-state" :class="resource.enabled ? 'enabled' : 'disabled'">{{ status(resource, 'functions') }}</span></td>
      <td>{{ referenceCounts.get(resource.id) }}</td>
      <td><span class="resource-row-actions">
        <button class="row-edit-button" type="button" title="上移 Function" :aria-label="`上移 Function ${resource.name}`" data-move-resource :disabled="reorderDisabled || functionOrder.get(resource.id) === 1" @click="emit('move', 'functions', resource.id, 'up')"><UiIcon name="arrowUp" :size="16" /></button>
        <button class="row-edit-button" type="button" title="下移 Function" :aria-label="`下移 Function ${resource.name}`" data-move-resource :disabled="reorderDisabled || functionOrder.get(resource.id) === inventory?.functions.length" @click="emit('move', 'functions', resource.id, 'down')"><UiIcon name="arrowDown" :size="16" /></button>
        <button class="row-edit-button" type="button" title="编辑 Function" :aria-label="`编辑 Function ${resource.name}`" @click="edit('functions', resource.id)"><UiIcon name="edit" :size="16" /></button>
      </span></td>
    </tr>
  </template>

  <template v-else-if="kind === 'filters'">
    <tr v-if="!inventory?.filters.length"><td colspan="5" class="empty-cell">尚无 Filter</td></tr>
    <tr v-for="resource in filters" v-else :key="resource.id" :data-resource-id="resource.id">
      <td><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (resource.label ?? resource.name)" @click="emit('inspect', resource.id)"><strong>{{ resource.label ?? resource.name }}</strong></button><small :title="`${resource.name} · ${resource.id}`">{{ resource.name }} · {{ resource.id }}</small></td>
      <td :title="resourceScopeLabel(resource, nodeNames)">{{ resourceScopeCompactLabel(resource, nodeNames) }}</td>
      <td><span class="resource-state" :class="resource.enabled ? 'enabled' : 'disabled'">{{ status(resource, 'filters') }}</span></td>
      <td>{{ referenceCounts.get(resource.id) }}</td>
      <td><button class="row-edit-button" type="button" title="编辑 Filter" :aria-label="`编辑 Filter ${resource.name}`" @click="edit('filters', resource.id)"><UiIcon name="edit" :size="16" /></button></td>
    </tr>
  </template>

  <template v-else-if="kind === 'rpki'">
    <tr v-if="!inventory?.rpki.length"><td colspan="6" class="empty-cell">尚无 RPKI 来源</td></tr>
    <tr v-for="resource in rpki" v-else :key="resource.id" :data-resource-id="resource.id">
      <td><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (resource.label)" @click="emit('inspect', resource.id)"><strong>{{ resource.label }}</strong></button><small :title="`${resource.name} · ${resource.id}`">{{ resource.name }} · {{ resource.id }}</small></td>
      <td>{{ resource.sourceType === "file" ? "本地文件" : `RPKI-RTR · ${resource.remote}` }}</td>
      <td :title="resourceScopeLabel(resource, nodeNames)">{{ resourceScopeCompactLabel(resource, nodeNames) }}</td>
      <td><code>{{ [resource.roa4Table, resource.roa6Table].filter(Boolean).join(" / ") }}</code></td>
      <td><span class="resource-state" :class="resource.enabled ? 'enabled' : 'disabled'">{{ resource.enabled ? "已启用" : "已停用" }}</span></td>
      <td><div class="resource-row-actions"><button class="secondary-button compact-command" type="button" :aria-label="`查看 RPKI ${resource.name} 运行态`" @click="openRpkiRuntime(resource.id)">运行态</button><button class="row-edit-button" type="button" title="编辑 RPKI" :aria-label="`编辑 RPKI ${resource.name}`" @click="edit('rpki', resource.id)"><UiIcon name="edit" :size="16" /></button></div></td>
    </tr>
  </template>

  <template v-else>
    <tr v-if="!(inventory?.sourcePolicies ?? []).length"><td colspan="6" class="empty-cell">尚无源地址出口映射</td></tr>
    <tr v-for="resource in sourcePolicies" v-else :key="resource.id" :data-resource-id="resource.id">
      <td><button type="button" class="resource-view-name" :aria-label="'只读查看 ' + (resource.label)" @click="emit('inspect', resource.id)"><strong>{{ resource.label }}</strong></button><small :title="resource.id">{{ resource.id }}</small></td>
      <td :title="resourceScopeLabel(resource, nodeNames)">{{ resourceScopeCompactLabel(resource, nodeNames) }}</td>
      <td>{{ resource.groups.length }}</td>
      <td>{{ sourcePolicySources(resource) }}</td>
      <td><span class="resource-state" :class="resource.enabled ? 'enabled' : 'disabled'">{{ resource.enabled ? "配置已启用" : "配置已停用" }}</span></td>
      <td><span class="resource-row-actions"><button class="secondary-button compact-command" type="button" :aria-label="`查看源地址出口映射 ${resource.label} 运行态`" @click="openSourceRuntime(resource.id)">运行态</button><button class="row-edit-button" type="button" title="编辑源地址出口映射" :aria-label="`编辑源地址出口映射 ${resource.label}`" @click="edit('sourcePolicies', resource.id)"><UiIcon name="edit" :size="16" /></button></span></td>
    </tr>
  </template>
</template>
