<script setup lang="ts">
import { computed, ref, useId } from "vue";

import type {
  AddressFamily,
  BgpSession,
  Peer,
  PolicyDefine,
  PolicyFilter,
  PolicyFunction,
} from "@birdbox/contracts/inventory";
import { resourceAppliesToNode } from "@birdbox/contracts/resource-scope";

import { firstInvalidControl, policyControl, revealSessionField, sessionControl } from "../sessions/session-fields";
import { firstSessionProblem } from "../sessions/session-validation";
import BgpOptionsEditor from "../sessions/BgpOptionsEditor.vue";
import AddressFamilyTabs from "../sessions/AddressFamilyTabs.vue";
import ChannelEditor from "../sessions/ChannelEditor.vue";
import type { PairField } from "./IbgpPairSummary.vue";

const props = defineProps<{
  side: "left" | "right";
  nodeName: string;
  peer: Peer;
  defines: PolicyDefine[];
  functions: PolicyFunction[];
  filters: PolicyFilter[];
}>();

const emit = defineEmits<{
  "open-policy-action": [context: {
    family: AddressFamily;
    direction: "import" | "export";
  }];
}>();

const model = defineModel<BgpSession>({ required: true });
// Replacing the model notifies the parent to update the opposite peer too.
const localAddress = computed({
  get: () => model.value.localAddress ?? "",
  set: (value: string) => { model.value = { ...model.value, localAddress: value }; },
});
const activeFamily = ref<AddressFamily>("ipv4");
const editor = ref<HTMLElement | null>(null);

function firstProblem() {
  if (!editor.value) return null;
  const invalid = firstInvalidControl(editor.value);
  const problem = invalid ? null : firstSessionProblem(model.value, props.peer);
  if (!invalid && !problem) return null;
  const target = problem ? sessionControl(editor.value, problem.field, problem.family) : invalid;
  return {
    message: props.nodeName + " · " + (problem?.message || invalid?.validationMessage || "请检查输入"),
    reveal: () => revealSessionField(target, activeFamily),
  };
}
async function jumpToField(field: PairField, direction = "export") {
  if (!editor.value) return;
  if (field === "ipv4" || field === "ipv6") {
    await revealSessionField(policyControl(editor.value, field, direction), activeFamily);
  } else await revealSessionField(sessionControl(editor.value, field), activeFamily);
}
defineExpose({ firstProblem, jumpToField });
const formId = useId();
const families = ["ipv4", "ipv6"] as const satisfies readonly AddressFamily[];
const clusterInputId = computed(
  () => `ibgpCluster_${model.value.nodeId}_${model.value.id}`,
);

function visibleDefines(family: AddressFamily) {
  const type = family === "ipv4" ? "cidr4" : "cidr6";
  return props.defines.filter(
    (resource) =>
      resource.enabled &&
      resource.type === type &&
      resourceAppliesToNode(resource, model.value.nodeId),
  );
}

const visibleFunctions = computed(() =>
  props.functions.filter(
    (resource) =>
      resource.enabled &&
      resource.callable &&
      resourceAppliesToNode(resource, model.value.nodeId),
  ),
);

const visibleFilters = computed(() =>
  props.filters.filter(
    (resource) =>
      resource.enabled &&
      resourceAppliesToNode(resource, model.value.nodeId),
  ),
);
</script>

<template>
  <section ref="editor" class="ibgp-side-editor" :data-node-id="model.nodeId">
    <div class="subsection-head ibgp-side-heading">
      <div>
        <div class="ibgp-side-title"><span class="ibgp-side-label">{{ side === "left" ? "端点 A" : "端点 B" }}</span><h3>{{ nodeName }}</h3></div>
        <span>连接到 {{ peer.name }} · {{ peer.address || "待设置 IGP 地址" }}</span>
      </div>
      <span class="ibgp-protocol">iBGP</span>
    </div>

    <div class="ibgp-form-grid">
      <div class="field">
        <label :for="`${formId}-protocol`">协议名称</label
        ><input
          :id="`${formId}-protocol`"
          v-model.trim="model.protocolName"
          pattern="[A-Za-z_][A-Za-z0-9_]*"
          required
          maxlength="48"
        />
      </div>
      <div class="field">
        <label :for="`${formId}-port`">本地端口</label
        ><input
          :id="`${formId}-port`"
          v-model.number="model.localPort"
          type="number"
          inputmode="numeric"
          min="1"
          max="65535"
          required
        />
      </div>
      <div class="field full-width ibgp-transport-field">
        <label :for="`${formId}-local-address`">本端 BGP 地址（IGP / Loopback）</label>
        <input
          :id="`${formId}-local-address`"
          v-model.trim="localAddress"
          placeholder="IPv4 或 IPv6 地址"
          autocomplete="off"
          :aria-describedby="`${formId}-address-hint`"
        />
        <small :id="`${formId}-address-hint`" class="field-hint">同域内使用该节点原地址的会话会同步更新。</small>
      </div>
      <label class="compact-toggle"
        ><span>将对端作为 RR Client</span
        ><input v-model="model.bgp.rrClient" data-field="rr" type="checkbox" /><i
          aria-hidden="true"
        ></i
      ></label>
      <div class="field">
        <label :for="clusterInputId">本端 RR Cluster ID</label
        ><input
          :id="clusterInputId"
          v-model.trim="model.bgp.rrClusterId"
          placeholder="可选，同一集群保持一致"
        />
      </div>
    </div>

    <BgpOptionsEditor v-model="model.bgp" session-type="ibgp" />

    <div class="channel-editors ibgp-channel-editors" data-field="channels" tabindex="-1">
      <AddressFamilyTabs v-model="activeFamily" :id-prefix="formId" :channels="model.channels" :label="nodeName + ' Address Family'" />
      <ChannelEditor
        v-for="family in families"
        :key="family"
        v-model="model.channels[family]"
        :family="family"
        :peer="peer"
        :bgp="model.bgp"
        :functions="visibleFunctions"
        :filters="visibleFilters"
        :defines="visibleDefines(family)"
        :id-prefix="formId"
        :active="activeFamily === family"
        compact-policies
        @open-policy-action="
          emit('open-policy-action', { family, direction: $event })
        "
      />
    </div>
  </section>
</template>
