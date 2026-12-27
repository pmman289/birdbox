<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { AgentStatusResponse } from "@birdbox/contracts/api";
import { api } from "../shared/api-client";

const props = defineProps<{ agentId: string | null; verified: boolean; managed: boolean }>();
const registered = ref<boolean | null>(null);
const error = ref(false);
const observed = computed(() => props.verified || registered.value === true);
const first = computed(() => observed.value ? "Agent 已注册" : error.value ? "注册待核对"
  : props.agentId ? "等待 Agent 注册" : "准备接入脚本");

// Registration offers guidance only. Save remains bound to the server's
// connection test of the exact current draft and its five-minute expiry.
watch(() => [props.agentId, props.verified, props.managed] as const, ([id, verified, managed], _, onCleanup) => {
  registered.value = null;
  error.value = false;
  if (!id || verified || managed) return;
  const controller = new AbortController();
  let timer: number | undefined;
  async function update() {
    try {
      const response = await api<AgentStatusResponse>("/api/agent/status", {
        signal: controller.signal, mutationWait: false,
      });
      if (controller.signal.aborted) return;
      const matches = response.agents.filter(agent => agent.nodeId === id);
      if (matches.length > 1 || (matches.length && typeof matches[0]?.connected !== "boolean")) throw new Error();
      registered.value = !!matches[0]?.connected;
      error.value = false;
    } catch {
      if (controller.signal.aborted) return;
      registered.value = null;
      error.value = true;
    }
    timer = window.setTimeout(update, error.value ? 10000 : 5000);
  }
  onCleanup(() => { controller.abort(); window.clearTimeout(timer); });
  void update();
}, { immediate: true });
</script>

<template>
  <p v-if="managed" class="dialog-note">已纳管 · {{ agentId }} · 重新安装后请再测试并保存</p>
  <ol v-else class="agent-steps" aria-label="Agent 接入进度" aria-live="polite">
    <li :class="{ done: observed }" :aria-current="!observed ? 'step' : undefined">{{ first }}</li>
    <li :class="{ done: verified }" :aria-current="observed && !verified ? 'step' : undefined">{{ verified ? '测试通过' : '待测试连接' }}</li>
    <li :aria-current="verified ? 'step' : undefined">{{ verified ? '待保存纳管' : '尚未纳管' }}</li>
  </ol>
</template>

<style scoped>
.agent-steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; padding: 0; list-style: none; margin: 14px 0; }
.agent-steps li { padding: 7px 3px; border-top: 3px solid var(--line); color: var(--muted); font-size: 12px; line-height: 1.5; }
.agent-steps li.done { color: var(--positive); border-color: currentColor; }
.agent-steps [aria-current=step] { color: var(--accent); border-color: currentColor; font-weight: 600; }
</style>
