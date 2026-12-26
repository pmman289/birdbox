<script setup lang="ts">
import { computed, useId, watch } from "vue";

import type {
  AddressFamily,
  BgpChannel,
  BgpOptions,
  ChannelPolicy,
  Peer,
  PolicyDefine,
  PolicyFilter,
  PolicyFunction,
} from "@birdbox/contracts/inventory";

import NullableNumberInput from "../shared/NullableNumberInput.vue";
import OptionalTextInput from "../shared/OptionalTextInput.vue";
import PolicyEditor from "./PolicyEditor.vue";
import { channelRequiresExtendedNextHop } from "./session-draft";

const fieldId = useId();
const props = withDefaults(defineProps<{
  family: AddressFamily;
  peer: Peer;
  bgp: BgpOptions;
  functions: PolicyFunction[];
  filters: PolicyFilter[];
  defines: PolicyDefine[];
  active: boolean;
  compactPolicies?: boolean;
}>(), { compactPolicies: false });

const emit = defineEmits<{
  "open-policy-action": [direction: "import" | "export"];
}>();

const model = defineModel<BgpChannel>({ required: true });
const label = computed(() => props.family === "ipv4" ? "IPv4" : "IPv6");
const disabled = computed(() => !model.value.enabled);
const capabilitiesEnabled = computed(() => props.bgp.capabilities !== "off");
const multihop = computed(() => props.bgp.connectionMode === "multihop");
const automaticExtendedNextHop = computed(() => model.value.enabled && channelRequiresExtendedNextHop(props.peer, props.family));
const extendedNextHopLabel = computed(() => automaticExtendedNextHop.value ? "Extended Next Hop · 自动" : "Extended Next Hop");
function policySummary(policy: ChannelPolicy, direction: "import" | "export"): string {
  if (policy.mode === "custom") return `Filter · ${props.filters.find(f => f.id === policy.filterId)?.name ?? '尚未选择'}`;
  const count = policy.steps.filter(s => s.type === "function").length;
  const action = policy.formAction === "none" ? (direction === "import" ? "禁止接收" : "禁止发布") : policy.formAction === "cidr" ? `指定前缀 · ${props.defines.find(d => d.id === model.value.exportDefineId)?.name ?? '尚未选择'}` : (direction === "import" ? "接收全部" : "发布全部");
  return count ? `${count} 个 Function · ${action}` : action;
}

watch(automaticExtendedNextHop, (automatic) => {
  if (automatic) model.value.extendedNextHop = true;
}, { immediate: true });

watch([capabilitiesEnabled, () => model.value.extendedNextHop], ([capabilities, extended]) => {
  if (!capabilities || !extended) model.value.requireExtendedNextHop = false;
});

watch([capabilitiesEnabled, () => model.value.addPaths], ([capabilities, addPaths]) => {
  if (!capabilities || addPaths === "off") model.value.requireAddPaths = false;
});

watch(multihop, (enabled) => {
  if (enabled && model.value.gateway === "direct") model.value.gateway = "default";
});

watch(() => props.bgp.disableAfterError, (disabledAfterError) => {
  if (disabledAfterError && model.value.importLimit.action === "restart") model.value.importLimit.action = "disable";
});
</script>

<template>
  <section class="afi-channel-panel" :class="{ active }" :data-family="family" role="tabpanel" :hidden="!active">
    <div class="channel-enable-row">
      <div><span>{{ label }}</span><h3>{{ label }} Channel</h3></div>
      <label class="compact-toggle"><span>启用</span><input v-model="model.enabled" type="checkbox" :aria-label="`启用 ${label} Channel`"><i aria-hidden="true"></i></label>
    </div>
    <div class="channel-content" :class="{ disabled }">
      <component :is="compactPolicies ? 'details' : 'div'" :class="{ 'channel-policy-disclosure': compactPolicies }">
      <summary v-if="compactPolicies"><strong>导入策略（Import）</strong><span>{{ policySummary(model.importPolicy, 'import') }}</span></summary>
      <PolicyEditor
        :family="family"
        direction="import"
        :policy="model.importPolicy"
        :export-define-id="model.exportDefineId"
        :functions="functions"
        :filters="filters"
        :defines="defines"
        :disabled="disabled"
        @update:policy="model.importPolicy = $event"
        @open-policy-action="emit('open-policy-action', 'import')"
      />
      </component>
      <component :is="compactPolicies ? 'details' : 'div'" :class="{ 'channel-policy-disclosure': compactPolicies }">
      <summary v-if="compactPolicies"><strong>导出策略（Export）</strong><span>{{ policySummary(model.exportPolicy, 'export') }}</span></summary>
      <PolicyEditor
        :family="family"
        direction="export"
        :policy="model.exportPolicy"
        :export-define-id="model.exportDefineId"
        :functions="functions"
        :filters="filters"
        :defines="defines"
        :disabled="disabled"
        @update:policy="model.exportPolicy = $event"
        @update:export-define-id="model.exportDefineId = $event"
        @open-policy-action="emit('open-policy-action', 'export')"
      />
      </component>

      <component :is="compactPolicies ? 'details' : 'div'" :class="{ 'channel-policy-disclosure': compactPolicies }">
      <summary v-if="compactPolicies"><strong>路由数量限制</strong><span>{{ model.importLimit.value === null && model.exportLimit.value === null ? 'Import / Export 均无上限' : `Import ${model.importLimit.value ?? '无上限'} / Export ${model.exportLimit.value ?? '无上限'}` }}</span></summary>
      <section class="session-options">
        <div class="option-heading"><span>{{ label }}</span><h3>Channel 限制</h3></div>
        <div class="limit-grid">
          <div class="field"><label :for="fieldId + '-importLimit-value'">Import Limit</label><NullableNumberInput :id="fieldId + '-importLimit-value'" v-model="model.importLimit.value" min="1" placeholder="关闭" :disabled="disabled" /></div>
          <div class="field"><label :for="fieldId + '-importLimit-action'">导入动作</label><select :id="fieldId + '-importLimit-action'" v-model="model.importLimit.action" :disabled="disabled"><option value="disable">disable</option><option value="restart" :disabled="bgp.disableAfterError">restart</option><option value="block">block</option><option value="warn">warn</option></select></div>
          <div class="field"><label :for="fieldId + '-exportLimit-value'">Export Limit</label><NullableNumberInput :id="fieldId + '-exportLimit-value'" v-model="model.exportLimit.value" min="1" placeholder="关闭" :disabled="disabled" /></div>
          <div class="field"><label :for="fieldId + '-exportLimit-action'">导出动作</label><select :id="fieldId + '-exportLimit-action'" v-model="model.exportLimit.action" :disabled="disabled"><option value="disable">disable</option><option value="restart">restart</option><option value="block">block</option><option value="warn">warn</option></select></div>
        </div>
      </section>
      </component>

      <details class="channel-advanced-settings">
        <summary><span>{{ label }} 高级配置</span><small>Address family</small></summary>
        <div class="advanced-content">
          <section class="advanced-group">
            <h3>路由表与接收限制</h3>
            <div class="option-grid">
              <div class="field"><label :for="fieldId + '-table'">Table</label><OptionalTextInput :id="fieldId + '-table'" v-model="model.table" pattern="[A-Za-z_][A-Za-z0-9_]*" :disabled="disabled" /></div>
              <div class="field"><label :for="fieldId + '-preference'">Preference</label><NullableNumberInput :id="fieldId + '-preference'" v-model="model.preference" min="0" max="4294967295" :disabled="disabled" /></div>
              <div class="field"><label :for="fieldId + '-rpkiReload'">RPKI Reload</label><select :id="fieldId + '-rpkiReload'" v-model="model.rpkiReload" :disabled="disabled"><option value="default">默认</option><option value="on">启用</option><option value="off">关闭</option></select></div>
              <div class="field"><label :for="fieldId + '-cost'">Cost</label><NullableNumberInput :id="fieldId + '-cost'" v-model="model.cost" min="1" max="4294967295" :disabled="disabled" /></div>
              <div class="field"><label :for="fieldId + '-receiveLimit-value'">Receive Limit</label><NullableNumberInput :id="fieldId + '-receiveLimit-value'" v-model="model.receiveLimit.value" min="1" placeholder="关闭" :disabled="disabled" /></div>
              <div class="field"><label :for="fieldId + '-receiveLimit-action'">Receive 动作</label><select :id="fieldId + '-receiveLimit-action'" v-model="model.receiveLimit.action" :disabled="disabled"><option value="disable">disable</option><option value="restart">restart</option><option value="block">block</option><option value="warn">warn</option></select></div>
            </div>
          </section>
          <section class="advanced-group">
            <h3>下一跳与网关</h3>
            <div class="option-grid">
              <div class="field full-width"><label :for="fieldId + '-nextHopAddress'">Next Hop Address</label><OptionalTextInput :id="fieldId + '-nextHopAddress'" v-model="model.nextHopAddress" :disabled="disabled" /></div>
              <div class="field"><label :for="fieldId + '-nextHopKeep'">Next Hop Keep</label><select :id="fieldId + '-nextHopKeep'" v-model="model.nextHopKeep" :disabled="disabled"><option value="default">默认</option><option value="on">全部</option><option value="ibgp">iBGP</option><option value="ebgp">eBGP</option><option value="off">关闭</option></select></div>
              <div class="field"><label :for="fieldId + '-nextHopSelf'">Next Hop Self</label><select :id="fieldId + '-nextHopSelf'" v-model="model.nextHopSelf" :disabled="disabled"><option value="default">默认</option><option value="on">全部</option><option value="ibgp">iBGP</option><option value="ebgp">eBGP</option><option value="off">关闭</option></select></div>
              <div class="field"><label :for="fieldId + '-nextHopPrefer'">Next Hop Prefer</label><select :id="fieldId + '-nextHopPrefer'" v-model="model.nextHopPrefer" :disabled="disabled"><option value="default">自动</option><option value="global">Global</option><option value="local">Link-local</option></select></div>
              <div v-if="family === 'ipv6'" class="field"><label :for="fieldId + '-linkLocalNextHopFormat'">Link-local Next Hop</label><select :id="fieldId + '-linkLocalNextHopFormat'" v-model="model.linkLocalNextHopFormat" :disabled="disabled"><option value="default">默认 Native</option><option value="native">Native</option><option value="single">Single</option><option value="double">Double</option></select></div>
              <div class="field"><label :for="fieldId + '-gateway'">Gateway</label><select :id="fieldId + '-gateway'" v-model="model.gateway" :disabled="disabled"><option value="default">自动</option><option value="direct" :disabled="multihop">direct</option><option value="recursive">recursive</option></select></div>
              <div class="field"><label :for="fieldId + '-igpTable'">IGP Table</label><OptionalTextInput :id="fieldId + '-igpTable'" v-model="model.igpTable" pattern="[A-Za-z_][A-Za-z0-9_]*" :disabled="disabled" /></div>
            </div>
          </section>
          <section class="advanced-group">
            <h3>路径与平滑重启</h3>
            <div class="option-grid">
              <div class="field"><label :for="fieldId + '-addPaths'">Add Paths</label><select :id="fieldId + '-addPaths'" v-model="model.addPaths" :disabled="disabled"><option value="off">关闭</option><option value="on">RX + TX</option><option value="rx">RX</option><option value="tx">TX</option></select></div>
              <div class="field"><label :for="fieldId + '-aigp'">AIGP</label><select :id="fieldId + '-aigp'" v-model="model.aigp" :disabled="disabled"><option value="default">默认</option><option value="on">启用</option><option value="originate">Originate</option><option value="off">关闭</option></select></div>
              <div class="field"><label :for="fieldId + '-gracefulRestart'">Channel GR</label><select :id="fieldId + '-gracefulRestart'" v-model="model.gracefulRestart" :disabled="disabled"><option value="default">默认</option><option value="on">启用</option><option value="off">关闭</option></select></div>
              <div class="field"><label :for="fieldId + '-longLivedGracefulRestart'">Channel LLGR</label><select :id="fieldId + '-longLivedGracefulRestart'" v-model="model.longLivedGracefulRestart" :disabled="disabled"><option value="default">默认</option><option value="on">启用</option><option value="off">关闭</option></select></div>
              <div class="field full-width"><label :for="fieldId + '-longLivedStaleTime'">Channel Stale Time</label><NullableNumberInput :id="fieldId + '-longLivedStaleTime'" v-model="model.longLivedStaleTime" min="0" max="16777215" :disabled="disabled" /></div>
              <div class="field"><label :for="fieldId + '-minLongLivedStaleTime'">Min Channel Stale</label><NullableNumberInput :id="fieldId + '-minLongLivedStaleTime'" v-model="model.minLongLivedStaleTime" min="0" max="16777215" :disabled="disabled" /></div>
              <div class="field"><label :for="fieldId + '-maxLongLivedStaleTime'">Max Channel Stale</label><NullableNumberInput :id="fieldId + '-maxLongLivedStaleTime'" v-model="model.maxLongLivedStaleTime" min="0" max="16777215" :disabled="disabled" /></div>
            </div>
          </section>
          <section class="advanced-group">
            <h3>通道选项</h3>
            <div class="option-grid">
              <label class="compact-toggle"><span>Keep Filtered</span><input v-model="model.importKeepFiltered" type="checkbox" :disabled="disabled"><i aria-hidden="true"></i></label>
              <label class="compact-toggle"><span>Mandatory</span><input v-model="model.mandatory" type="checkbox" :disabled="disabled"><i aria-hidden="true"></i></label>
              <label class="compact-toggle"><span>Import Table</span><input v-model="model.importTable" type="checkbox" :disabled="disabled"><i aria-hidden="true"></i></label>
              <label class="compact-toggle"><span>Export Table</span><input v-model="model.exportTable" type="checkbox" :disabled="disabled"><i aria-hidden="true"></i></label>
              <label class="compact-toggle"><span>Secondary</span><input v-model="model.secondary" type="checkbox" :disabled="disabled"><i aria-hidden="true"></i></label>
              <label class="compact-toggle" :class="{ automatic: automaticExtendedNextHop }" :title="automaticExtendedNextHop ? `${peer.address.includes(':') ? 'IPv6' : 'IPv4'} 邻居承载 ${label} Channel，已自动启用` : ''"><span>{{ extendedNextHopLabel }}</span><input v-model="model.extendedNextHop" type="checkbox" :disabled="disabled || automaticExtendedNextHop"><i aria-hidden="true"></i></label>
              <label v-if="family === 'ipv4'" class="compact-toggle"><span>Require Extended Next Hop</span><input v-model="model.requireExtendedNextHop" type="checkbox" :disabled="disabled || !capabilitiesEnabled || !model.extendedNextHop"><i aria-hidden="true"></i></label>
              <label class="compact-toggle"><span>Require Add Paths</span><input v-model="model.requireAddPaths" type="checkbox" :disabled="disabled || !capabilitiesEnabled || model.addPaths === 'off'"><i aria-hidden="true"></i></label>
              <div class="field full-width"><label :for="fieldId + '-raw'">{{ label }} Channel Block</label><textarea :id="fieldId + '-raw'" v-model="model.raw" class="compact-code-editor" spellcheck="false" placeholder="debug { routes };" :disabled="disabled"></textarea></div>
            </div>
          </section>
        </div>
      </details>
    </div>
  </section>
</template>
