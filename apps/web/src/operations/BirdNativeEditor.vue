<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import type { BirdExtension } from "@birdbox/contracts/inventory";
import UiIcon from "../shared/UiIcon.vue";
import { examples, fragments, type Fragment } from "./native-examples";

const draft = defineModel<BirdExtension>({ required: true });
const props = defineProps<{ original: BirdExtension; blocked: boolean; dirty: boolean }>();
const emit = defineEmits<{ review: []; reset: [] }>();
const fragment = ref<Fragment>("preamble");
const editor = ref<HTMLTextAreaElement>();
const scroll = ref(0);
const position = ref(1);
const bytes = computed(() => {
  const encoder = new TextEncoder();
  return Object.fromEntries(Object.keys(fragments).map(key => [key, encoder.encode(draft.value[key as Fragment]).length])) as Record<Fragment, number>;
});
const overflow = computed(() => (Object.keys(fragments) as Fragment[]).find(key => bytes.value[key] > 1024 * fragments[key].limit));
const content = computed({
  get: () => draft.value[fragment.value],
  set: value => { draft.value = { ...draft.value, [fragment.value]: value }; },
});
const numbers = computed(() => {
  const lines = content.value.split("\n").length;
  return Array.from({ length: Math.min(lines, 12_000) }, (_, index) => index + 1).join("\n");
});

function cursor() {
  if (editor.value) position.value = editor.value.value.slice(0, editor.value.selectionStart).split("\n").length;
}
function select(key: Fragment) {
  fragment.value = key;
  scroll.value = 0;
  position.value = 1;
  void nextTick(() => { if (editor.value) editor.value.scrollTop = 0; });
}
function append(code: string) {
  content.value = [content.value.trimEnd(), code].filter(Boolean).join("\n\n") + "\n";
  void nextTick(() => {
    const el = editor.value;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
    cursor();
  });
}
</script>

<template>
  <section class="bo-box bo-editor">
    <div class="bo-heading">
      <h3>原生 BIRD 配置 <span v-if="dirty" class="bo-badge">未发布</span></h3>
      <button class="bo-link" type="button" :disabled="!dirty" @click="emit('reset')">放弃草稿</button>
    </div>
    <p class="bo-note">仅应用到当前节点。预检会将三段内容与资源配置一起生成。请勿填写密钥、外部文件或控制通道。</p>
    <div class="bo-switch" role="group" aria-label="原生配置段">
      <button v-for="(item, key) in fragments" :key="key" type="button" :aria-pressed="fragment === key" @click="select(key)">
        {{ item.title }}<i v-if="draft[key] !== props.original[key]" aria-label="有改动"></i>
      </button>
    </div>
    <p id="bo-fragment-help" class="bo-note">{{ fragments[fragment].help }}</p>
    <div class="bo-code-input">
      <div aria-hidden="true"><pre :style="{ transform: 'translateY(-' + scroll + 'px)' }">{{ numbers }}</pre></div>
      <textarea :key="fragment" ref="editor" v-model="content" :aria-label="fragments[fragment].title"
        aria-describedby="bo-fragment-help" wrap="off" spellcheck="false" autocapitalize="off" autocomplete="off"
        :placeholder="'# 在此填写' + fragments[fragment].title"
        @scroll="scroll = editor?.scrollTop ?? 0" @input="cursor" @click="cursor" @keyup="cursor"
        @keydown.ctrl.enter.prevent="!overflow && !blocked && dirty && emit('review')"
        @keydown.meta.enter.prevent="!overflow && !blocked && dirty && emit('review')"></textarea>
    </div>
    <div class="bo-heading bo-note"><span>第 {{ position }} 行 · Ctrl / ⌘ + Enter 预检</span>
      <span>{{ bytes[fragment].toLocaleString() }} 字节 / {{ fragments[fragment].limit }} KiB</span>
    </div>
    <p v-if="overflow" class="bo-notice bo-danger" role="alert">{{ fragments[overflow].title }}超过 {{ fragments[overflow].limit }} KiB，请精简后再预检。</p>
    <details class="bo-details">
      <summary>添加示例 · {{ fragments[fragment].title }}</summary>
      <p class="bo-note">示例追加到段尾。请按节点环境修改名称、地址和接口，确认已编译相关模块。后置协议示例默认停用。</p>
      <div class="bo-actions">
        <button v-for="(code, name) in examples[fragment]" :key="name" class="secondary-button" type="button" @click="append(code)">
          <UiIcon name="plus" :size="14" />{{ name }}
        </button>
      </div>
    </details>
    <div class="bo-actions">
      <button type="button" class="primary-button" :disabled="blocked || !dirty || !!overflow" @click="emit('review')">
        <UiIcon name="shield" :size="16" />预检原生配置
      </button>
      <span class="bo-note">发布前将展示完整差异。</span>
    </div>
  </section>
</template>
