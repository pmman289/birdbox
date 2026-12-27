<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, nextTick, onMounted, ref } from "vue";
import type { AuditEntry } from "@birdbox/contracts/audit";
import { copyText } from "../shared/copy-text";
import UiIcon from "../shared/UiIcon.vue";
import RetirementHandoff from "./RetirementHandoff.vue";
import { actorNames, operationIcon, operationLabel, resultPresentation, stageNames } from "./audit-model";

const props = defineProps<{ events: AuditEntry[]; index: number; issuesOnly: boolean }>();
defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement>();
const body = ref<HTMLElement>();
const index = ref(props.index);
const entry = computed(() => props.events[index.value]!);
const result = computed(() => resultPresentation(entry.value));
const direction = ref(1);
const copyStatus = ref<"idle" | "copied" | "error">("idle");
const timestamp = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23",
});

async function step(offset: number): Promise<void> {
  const target = index.value + offset;
  if (!props.events[target]) return;
  direction.value = offset;
  index.value = target;
  copyStatus.value = "idle";
  body.value?.scrollTo({ top: 0, behavior: "instant" });
  // At either end of the sequence the focused button becomes disabled.
  // Keep keyboard navigation in the dialog even if the browser moves focus to body.
  await nextTick();
  if (dialog.value?.open && (!dialog.value.contains(document.activeElement) || document.activeElement?.matches(":disabled"))) {
    dialog.value.querySelector<HTMLButtonElement>("footer button:enabled")?.focus({ preventScroll: true });
  }
}
async function copy(): Promise<void> {
  const source = entry.value;
  try {
    await copyText(source.requestId);
    if (entry.value === source) copyStatus.value = "copied";
  } catch {
    if (entry.value === source) copyStatus.value = "error";
  }
}
onMounted(() => showDialog(dialog.value));
</script>

<template>
  <dialog ref="dialog" class="editor-dialog audit-dialog" aria-labelledby="auditHeading" @close="$emit('close')"
    @cancel.prevent="closeDialog(dialog)" @click.self="closeDialog(dialog)"
    @keydown.left.exact.prevent="step(-1)" @keydown.right.exact.prevent="step(1)">
    <header>
      <span>{{ issuesOnly ? '本页异常' : '操作详情' }}</span>
      <span role="status" aria-live="polite" aria-atomic="true">
        <span class="visually-hidden">{{ operationLabel(entry) }}，{{ result.label }}，</span>
        {{ index + 1 }} / {{ events.length }}
      </span>
      <button type="button" class="icon-button" title="关闭操作详情" aria-label="关闭操作详情" autofocus @click="closeDialog(dialog)">
        <UiIcon name="close" />
      </button>
    </header>

    <div ref="body" class="audit-detail-body">
      <article :key="entry.id" :class="{ 'audit-back': direction < 0 }">
        <h2 id="auditHeading"><UiIcon :name="operationIcon(entry)" :size="21" />{{ operationLabel(entry) }}</h2>
        <time :datetime="entry.occurredAt">{{ timestamp.format(new Date(entry.occurredAt)) }} · {{ timestamp.resolvedOptions().timeZone }}</time>
        <div :class="['audit-outcome', result.tone]">
          <strong><i aria-hidden="true"></i>{{ result.label }} · HTTP {{ entry.status }}</strong>
          <p v-if="result.guidance">{{ result.guidance }}</p>
          <p v-if="entry.detail && entry.detail !== 'HTTP ' + entry.status">{{ entry.detail }}</p>
        </div>
        <dl>
          <template v-if="entry.stage"><dt>操作阶段</dt><dd>{{ stageNames[entry.stage] }}</dd></template>
          <template v-if="entry.objectId"><dt>对象 ID</dt><dd><code>{{ entry.objectId }}</code></dd></template>
          <template v-if="entry.protocolName"><dt>协议名称</dt><dd><code>{{ entry.protocolName }}</code></dd></template>
          <template v-if="entry.nodeIds?.length"><dt>涉及节点</dt><dd><code>{{ entry.nodeIds.join(' · ') }}</code></dd></template>
          <dt>接口</dt><dd><code>{{ entry.method }} {{ entry.path }}</code></dd>
          <dt>请求编号</dt>
          <dd>
            <div class="audit-copy">
              <code>{{ entry.requestId }}</code>
              <button class="compact-icon" :class="{ copied: copyStatus === 'copied' }" type="button" aria-label="复制请求编号" title="复制请求编号" @click="copy">
                <UiIcon :name="copyStatus === 'copied' ? 'check' : 'copy'" :size="16" />
              </button>
            </div>
            <span role="status" aria-live="polite" :class="{ 'visually-hidden': copyStatus === 'copied' }">
              <template v-if="copyStatus === 'copied'">请求编号已复制</template>
              <template v-else-if="copyStatus === 'error'">浏览器未允许复制，请选中请求编号手动复制</template>
            </span>
          </dd>
          <dt>操作者</dt><dd>{{ actorNames[entry.actor] }}</dd>
          <dt>来源地址</dt><dd><code>{{ entry.remoteAddress || '—' }}</code></dd>
          <dt>客户端</dt><dd>{{ entry.userAgent || '—' }}</dd>
        </dl>
        <RetirementHandoff v-if="entry.method === 'DELETE' && entry.path.startsWith('/api/nodes/')
          && (entry.outcome === 'success' || entry.result === 'cleanup_pending' || entry.result === 'commit_unknown')"
          :key="entry.requestId" :request-id="entry.requestId" :node-id="entry.path.split('/')[3]" />
      </article>
    </div>

    <footer v-if="events.length > 1">
      <button class="secondary-button" type="button" :disabled="!index" aria-keyshortcuts="ArrowLeft" @click="step(-1)">
        <UiIcon name="back" :size="16" />上一条
      </button>
      <button class="secondary-button" type="button" :disabled="index === events.length - 1" aria-keyshortcuts="ArrowRight" @click="step(1)">
        下一条<UiIcon name="forward" :size="16" />
      </button>
    </footer>
  </dialog>
</template>
