<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import type { BirdQueryResult } from "@birdbox/contracts/bird-operations";
import UiIcon from "../shared/UiIcon.vue";
import { useLatestRead } from "../shared/use-latest-read";
import { dateText, downloadText, problem, queryBird, type BirdTarget } from "./bird-client";
import { explainExport, stages, traceQueries, traceRequest, validateTraceResult, type Evidence } from "./export-trace";
import BirdOutput from "./BirdOutput.vue";
import BirdError from "./BirdError.vue";

const props = defineProps<{ target: BirdTarget; active: boolean; initial: { peer: string; prefix: string } }>();
const emit = defineEmits<{ close: [] }>();
const peer = ref(props.initial.peer);
const prefix = ref(props.initial.prefix);
const plan = computed(() => {
  try { return traceRequest(peer.value, prefix.value); }
  catch (cause) { return problem(cause); }
});
const protocol = shallowRef<BirdQueryResult>();
const evidence = shallowRef<Evidence>({});
const table = ref("");
const completed = computed(() => Object.keys(evidence.value).length);

const { data, loading, error, reset, refresh } = useLatestRead(async signal => {
  const request = plan.value;
  if (typeof request === "string") throw new Error(request);
  const target = props.target;
  const status = await queryBird(target, "details", { protocol: request.peer }, signal);
  signal.throwIfAborted();
  protocol.value = status;
  const { queries, channel, ready } = traceQueries(request, status.protocols![0]!);
  table.value = channel.table;
  // Keep independent evidence if one optional view is missing on the node.
  // A lost controller connection must never be interpreted as an empty route.
  for (const { step, args, text } of queries) {
    signal.throwIfAborted();
    let result: BirdQueryResult | undefined;
    let error: string | undefined;
    try {
      result = await queryBird(target, "routes", args, signal);
      validateTraceResult(result, channel.table, request.target);
    } catch (cause) {
      error = problem(cause);
    }
    signal.throwIfAborted();
    evidence.value = { ...evidence.value, [step]: { command: text, result, error } };
  }
  return explainExport(ready, evidence.value);
});

function clear() {
  reset();
  protocol.value = undefined;
  table.value = "";
  evidence.value = {};
}
function run() {
  if (!props.active || loading.value || typeof plan.value === "string") return;
  clear();
  void refresh();
}
function download() {
  const status = protocol.value;
  if (!data.value || !status || typeof plan.value === "string") return;
  const { node, revision } = props.target;
  const lines = [
    node.name + " · " + node.id + " · 库存 v" + revision,
    plan.value.target + " · " + plan.value.peer + " · " + table.value, data.value,
    "查询分次完成，导出记录不能证明对端已接收。", "", status.checkedAt, status.command, status.output,
  ];
  for (const [key, label] of stages) {
    const item = evidence.value[key];
    if (!item) continue;
    lines.push("", label, item.command, item.error || item.result?.checkedAt || "",
      item.result?.output || (item.result?.empty ? "无匹配" : ""));
  }
  downloadText(node.id + "-export-" + status.checkedAt + ".txt", lines.join("\n"));
}
watch([peer, prefix, () => props.target.revision, () => props.target.node.id], clear, { flush: "sync" });
watch(() => props.active, yes => { if (!yes && loading.value) clear(); });
</script>

<template>
  <div class="bo-route-layout bo-trace">
    <form class="bo-box bo-query" @submit.prevent="run">
      <div class="bo-heading">
        <h3>排查路由导出</h3>
        <button type="button" class="bo-link" @click="emit('close')">返回普通查询</button>
      </div>
      <p class="bo-note">读取协议实际使用的单播表，逐步核对一条精确前缀。全程只读。</p>
      <label>目标协议实例
        <input v-model="peer" required list="bo-protocols" spellcheck="false" maxlength="64" placeholder="如 upstream1">
      </label>
      <label>精确前缀
        <input v-model="prefix" required spellcheck="false" maxlength="80" placeholder="如 192.0.2.0/24">
      </label>
      <p v-if="typeof plan === 'string' && peer && prefix" class="bo-note" role="status">{{ plan }}</p>
      <div v-else-if="typeof plan !== 'string'" class="bo-command">{{ plan.peer }}.{{ plan.channel }} · {{ table || '自动读取通道表' }}<br>{{ plan.target }}</div>
      <div class="bo-actions">
        <button type="submit" class="primary-button" :disabled="!active || typeof plan === 'string' || loading">
          <UiIcon name="search" :size="16" />{{ loading ? "正在排查…" : data ? "重新排查" : "开始排查" }}
        </button>
        <button v-if="loading" type="button" class="secondary-button" @click="clear">取消排查</button>
        <button v-if="data" type="button" class="secondary-button" @click="download">下载排查结果</button>
      </div>
    </form>
    <section class="bo-box">
      <div class="bo-heading"><h3>导出路径</h3><small v-if="protocol">{{ dateText(protocol.checkedAt, true) }}</small></div>
      <BirdError :message="error" />
      <p v-if="loading" class="bo-note" role="status">{{ !protocol ? '正在读取目标协议和通道…' : '正在核对路由 · 已查 ' + completed + ' / ' + stages.length }}</p>
      <p v-if="data" class="bo-notice" role="status">{{ data }}</p>
      <details v-if="protocol" class="bo-details">
        <summary>协议和通道 · {{ protocol.protocols?.[0]?.state }} {{ protocol.protocols?.[0]?.info }}</summary>
        <BirdOutput :result="protocol" compact />
      </details>
      <div class="bo-trace-steps">
        <details v-for="([step, label, hint], index) in stages" :key="step" class="bo-details">
          <summary>
            <span class="bo-trace-title">
              <span><b>{{ index + 1 }}. {{ label }}</b><small>{{ hint }}</small></span>
              <span v-if="evidence[step]?.error" class="bo-state bo-danger">查询异常</span>
              <span v-else-if="evidence[step]?.result?.empty" class="bo-state">无匹配</span>
              <span v-else-if="evidence[step]?.result" class="bo-state" :class="step === 'noexport' ? 'bo-caution' : 'bo-success'">有匹配</span>
              <span v-else class="bo-note">{{ loading && index === completed && protocol ? '核对中' : '待查询' }}</span>
            </span>
          </summary>
          <p v-if="!evidence[step]" class="bo-note">{{ hint }}，展开后可查看节点原始结果。</p>
          <div v-else>
            <code v-if="!evidence[step]?.result" class="bo-command">{{ evidence[step]?.command }}</code>
            <BirdError :message="evidence[step]?.error || ''" />
            <BirdOutput v-if="evidence[step]?.result" :result="evidence[step]?.result" compact />
          </div>
        </details>
      </div>
      <p class="bo-note">各步查询时间可能不同。节点导出记录不代表对端已经接收。展开每一步可查看命令、时间和路径属性。</p>
    </section>
  </div>
</template>
