<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { BirdQueryResult } from "@birdbox/contracts/bird-operations";
import { copyText } from "../shared/copy-text";
import UiIcon from "../shared/UiIcon.vue";
import { dateText, downloadText } from "./bird-client";

const props = defineProps<{
  result?: BirdQueryResult;
  title?: string;
  content?: string;
  name?: string;
  compact?: boolean;
  stale?: boolean;
}>();
const keyword = ref("");
const wrap = ref(window.matchMedia("(max-width: 620px)").matches);
const copyMessage = ref("");
const body = computed(() => props.content ?? props.result?.output ?? "");
const titleText = computed(() => props.title ?? props.result?.command);
const matched = computed(() => {
  const term = keyword.value.trim().toLowerCase();
  return term ? body.value.split("\n").filter(line => line.toLowerCase().includes(term)) : null;
});
const output = computed(() => matched.value ? matched.value.join("\n") : body.value);
const file = computed(() => props.name || [props.result?.nodeId, props.result?.op,
  props.result?.page, props.result?.checkedAt].filter(Boolean).join("-") + ".txt");
watch([body, titleText], () => { copyMessage.value = ""; });
watch(titleText, () => { keyword.value = ""; });
async function copy() {
  try {
    await copyText(body.value);
    copyMessage.value = "已复制本次输出";
  } catch {
    copyMessage.value = "请选中输出手动复制";
  }
}
</script>

<template>
  <div class="bo-output" :class="{ 'bo-output-mini': compact }">
    <div class="bo-output-title">
      <code>{{ titleText }}</code>
      <span v-if="result?.checkedAt" :title="dateText(result.checkedAt, true)">{{ dateText(result.checkedAt) }}</span>
      <span v-if="stale" class="bo-caution">上次结果</span>
    </div>
    <div v-if="body" class="bo-output-bar">
      <label class="bo-search"><UiIcon name="search" :size="15" />
        <input v-model="keyword" type="search" placeholder="筛选输出行" :aria-label="'筛选输出行 ' + titleText" maxlength="200">
      </label>
      <small v-if="matched" role="status">{{ matched.length }} 行</small>
      <button type="button" class="bo-link" :aria-pressed="wrap" @click="wrap = !wrap">{{ wrap ? "不换行" : "换行" }}</button>
      <button type="button" class="compact-icon" title="复制本次完整输出" aria-label="复制本次完整输出" @click="copy"><UiIcon name="copy" :size="15" /></button>
      <button type="button" class="compact-icon" title="下载本次完整输出" aria-label="下载本次完整输出" @click="downloadText(file, body)">
        <UiIcon name="arrowDown" :size="16" />
      </button>
      <span v-if="copyMessage" class="bo-copy-message" role="status">{{ copyMessage }}</span>
    </div>
    <p v-if="result?.empty" class="bo-blank" role="status">{{ result.op === 'routes' ? '未找到符合条件的路由' : '节点已响应，没有匹配记录。' }}</p>
    <pre v-if="body" tabindex="0" :aria-label="titleText" :class="{ 'bo-wrapped': wrap }">{{ output || '没有匹配的行' }}</pre>
    <p v-if="result?.truncated" class="bo-note">还有后续路由。复制和下载仅包含本页。</p>
  </div>
</template>
