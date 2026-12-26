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

import BgpOptionsEditor from "../sessions/BgpOptionsEditor.vue";
import ChannelEditor from "../sessions/ChannelEditor.vue";

const props = defineProps<{
  side: "left" | "right";
  nodeName: string;
  peer: Peer;
  defines: PolicyDefine[];
  functions: PolicyFunction[];
  filters: PolicyFilter[];
}>();

const emit = defineEmits<{
  dirty: [];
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
const formId = useId();
const families = ["ipv4", "ipv6"] as const satisfies readonly AddressFamily[];
const clusterInputId = computed(
  () => `ibgpCluster_${model.value.nodeId}_${model.value.id}`,
);

const visibleDefines = computed(() => {
  const type = activeFamily.value === "ipv4" ? "cidr4" : "cidr6";
  return props.defines.filter(
    (resource) =>
      resource.enabled &&
      resource.type === type &&
      resourceAppliesToNode(resource, model.value.nodeId),
  );
});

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
  <section class="ibgp-side-editor" :data-node-id="model.nodeId" @input="emit('dirty')" @change="emit('dirty')">
    <div class="subsection-head ibgp-side-heading">
      <div>
        <div class="ibgp-side-title"><span class="ibgp-side-label">{{ side === "left" ? "端点 A" : "端点 B" }}</span><h3>{{ nodeName }}</h3></div>
        <span>连接到 {{ peer.name }} · {{ peer.address || "待设置 IGP 地址" }}</span>
      </div>
      <span class="status-pill unconfigured">iBGP</span>
    </div>

    <div class="ibgp-form-grid">
      <div class="field">
        <label :for="`${formId}-protocol`">协议名称</label
        ><input
          :id="`${formId}-protocol`"
          v-model.trim="model.protocolName"
          pattern="[A-Za-z_][A-Za-z0-9_]*"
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
        ><input v-model="model.bgp.rrClient" type="checkbox" /><i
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

    <div class="channel-editors ibgp-channel-editors">
      <nav class="afi-tabs" role="tablist" :aria-label="`${nodeName} Address Family`">
        <button
          v-for="family in families"
          :key="family"
          class="afi-tab"
          :class="{
            active: activeFamily === family,
            disabled: !model.channels[family].enabled,
          }"
          type="button"
          role="tab"
          :aria-selected="activeFamily === family"
          @click="activeFamily = family"
        >
          {{ family === "ipv4" ? "IPv4" : "IPv6" }}
          <span>{{ model.channels[family].enabled ? "开启" : "关闭" }}</span>
        </button>
      </nav>
      <ChannelEditor
        v-for="family in families"
        :key="family"
        v-model="model.channels[family]"
        :family="family"
        :peer="peer"
        :bgp="model.bgp"
        :functions="visibleFunctions"
        :filters="visibleFilters"
        :defines="visibleDefines"
        :active="activeFamily === family"
        compact-policies
        @open-policy-action="
          emit('open-policy-action', { family, direction: $event })
        "
      />
    </div>
  </section>
</template>
