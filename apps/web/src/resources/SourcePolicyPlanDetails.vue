<script setup lang="ts">
import { computed } from "vue";
import type { SourcePolicyManualPlan } from "@birdbox/contracts/api";
import type { PlanField } from "./source-policy-plans";

// Sketches and mutation receipts supply only birdConfig. Executable
// plans require an explicit read against a current task or saved resource.
const props = defineProps<{ birdConfig?: string; plan: SourcePolicyManualPlan | null }>();
const emit = defineEmits<{ copy: [plan: SourcePolicyManualPlan, field: PlanField] }>();
const manual = computed(() => props.plan?.management === "agent" ? null : props.plan);
const linux = computed(() => manual.value?.platform === "linux" ? manual.value : null);
const cleanup = computed(() => !linux.value?.applyScript);
const script = computed(() => cleanup.value ? "cleanupScript" : "applyScript");
const lists = computed(() => {
  const selected = manual.value;
  if (selected?.platform !== "openwrt") return [];
  return [
    { title: "在 LuCI 删除旧规则", rules: selected.removeManagedRules },
    { title: "在 LuCI 添加当前规则", rules: selected.managedRules },
  ].filter(item => item.rules.length);
});
</script>

<template>
  <div class="source-policy-code-grid">
    <div v-if="birdConfig !== undefined">
      <div class="source-policy-code-head">BIRD 配置片段</div>
      <pre>{{ birdConfig || "此节点无需生成 BIRD 片段" }}</pre>
    </div>
    <div v-if="linux && linux[script] && (!cleanup || linux.removeManagedRules.length)">
      <div class="source-policy-code-head">
        <span>{{ cleanup ? "Linux 清理脚本" : "Linux root 脚本" }}</span>
        <button class="secondary-button compact-command" type="button" :disabled="!linux[script]"
          @click="emit('copy', linux, script)">{{ cleanup ? "复制清理脚本" : "复制脚本" }}</button>
      </div>
      <pre>{{ linux[script] }}</pre>
    </div>
    <div v-else-if="manual?.platform === 'openwrt'" class="source-policy-openwrt">
      <template v-for="list in lists" :key="list.title">
        <div class="source-policy-code-head">{{ list.title }}</div>
        <ol>
          <li v-for="rule in list.rules" :key="`${rule.kind}:${rule.priority}:${rule.source ?? rule.destination}`">
            <code>Priority {{ rule.priority }}</code>
            <code v-if="rule.kind === 'gateway'">to {{ rule.destination }}</code>
            <code v-else>from {{ rule.source }}</code>
            <code>lookup {{ rule.table === 254 ? "main" : rule.table }}</code>
          </li>
        </ol>
      </template>
    </div>
  </div>
  <section v-if="linux?.systemdInstallScript" class="source-policy-systemd">
    <div class="source-policy-section-head"><div>
      <h3>{{ cleanup ? "systemd 卸载" : "systemd 持久化" }}</h3>
      <small v-if="cleanup">停止并禁用服务，清理对应规则和服务文件。</small>
      <small v-else>安装脚本会写入服务文件，重新加载 systemd 并立即重启服务。</small>
    </div></div>
    <div class="source-policy-code-grid">
      <div v-if="linux.systemdUnit">
        <div class="source-policy-code-head">
          <span>systemd unit</span>
          <button class="secondary-button compact-command" type="button" @click="emit('copy', linux, 'systemdUnit')">复制 unit</button>
        </div>
        <pre>{{ linux.systemdUnit }}</pre>
      </div>
      <div>
        <div class="source-policy-code-head">
          <span>{{ cleanup ? "systemd 卸载脚本" : "systemd 安装/更新脚本" }}</span>
          <button class="secondary-button compact-command" type="button" @click="emit('copy', linux, 'systemdInstallScript')">{{ cleanup ? "复制卸载脚本" : "复制脚本" }}</button>
        </div>
        <pre>{{ linux.systemdInstallScript }}</pre>
      </div>
    </div>
  </section>
  <ul v-if="manual?.instructions.length && manual.operation !== 'delete' && (!linux || !cleanup)" class="source-policy-instructions">
    <li v-for="instruction in manual.instructions" :key="instruction">{{ instruction }}</li>
  </ul>
</template>

<style scoped>
.source-policy-code-grid > div:only-child { grid-column: 1 / -1; }
.source-policy-code-grid pre { max-width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 700px) {
  .source-policy-code-grid { grid-template-columns: minmax(0, 1fr); }
  .source-policy-section-head { flex-wrap: wrap; }
}
</style>
