<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, useTemplateRef } from "vue";
import UiIcon from "../shared/UiIcon.vue";
import type { ConnectionStep } from "./use-connection-selection";

const props = defineProps<{
  protocol: "ibgp" | "ospf";
  step: ConnectionStep;
  from?: string;
  to?: string;
}>();
const emit = defineEmits<{ change: [step: "a" | "b"]; edit: []; cancel: [] }>();
const bar = useTemplateRef<HTMLElement>("bar");
const prefix = computed(() => props.protocol === "ibgp" ? "ibgp-connection" : "ospf-link");
const action = computed(() => props.protocol === "ibgp" ? "配置双端" : "配置链路");
const hint = computed(() => {
  if (props.step === "a") return "第 1 步 · 选择端点 A";
  if (props.step === "b") return "第 2 步 · 选择端点 B";
  return "已完成端点选择";
});
function escape(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented || !bar.value?.getClientRects().length || document.querySelector("dialog[open]")) return;
  event.preventDefault();
  emit("cancel");
}
onMounted(() => window.addEventListener("keydown", escape));
onBeforeUnmount(() => window.removeEventListener("keydown", escape));
</script>

<template>
  <div ref="bar" class="connection-bar" :class="prefix + '-selection-flow'">
    <span class="connection-hint" :class="prefix + '-selection-hint'" role="status">{{ hint }}</span>
    <button type="button" :class="[prefix + '-endpoint-card', { active: step === 'a' }]"
      :aria-label="'选择端点 A ' + (from ?? '待选择')" @click="emit('change', 'a')">
      <b>A</b><span>{{ from ?? "待选择" }}</span>
    </button>
    <UiIcon name="transfer" :size="15" />
    <button type="button" :disabled="!from" :class="[prefix + '-endpoint-card', { active: step === 'b' }]"
      :aria-label="'选择端点 B ' + (to ?? '待选择')" @click="emit('change', 'b')">
      <b>B</b><span>{{ to ?? "待选择" }}</span>
    </button>
    <button v-if="step === 'config'" type="button" class="connection-edit active" @click="emit('edit')">{{ action }}</button>
    <button type="button" class="connection-cancel" :aria-label="step === 'config' ? '收起连接信息' : '取消选择端点'"
      :title="step === 'config' ? '收起连接信息' : '取消选择端点 (Esc)'" @click="emit('cancel')"><UiIcon name="close" :size="16" /></button>
  </div>
</template>
