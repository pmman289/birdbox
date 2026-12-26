<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from "vue";
import type { AuditEntry } from "@birdbox/contracts/audit";
import { copyText } from "../shared/copy-text";
import { dispatchToast } from "../shared/events";
import UiIcon from "../shared/UiIcon.vue";
import { actorNames, operationLabel, resultPresentation } from "./audit-model";
import { useAuditLog } from "./use-audit-log";

const props = defineProps<{ active: boolean; failedRequest?: string }>();
const { filters, pending, dirty, page, error, history, search, reset, next, previous } = useAuditLog(() => props.active);
const selected = shallowRef<AuditEntry>();
const selectedResult = computed(() => selected.value && resultPresentation(selected.value));
const dialog = ref<HTMLDialogElement>();
const results = ref<HTMLElement>();
const time = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

function show(event: AuditEntry): void {
  selected.value = event;
  void nextTick(() => dialog.value?.showModal());
}
function lookup(): void {
  if (!props.failedRequest) return;
  Object.assign(filters, { actor: "", outcome: "error", search: props.failedRequest });
  search();
}
async function turnPage(load: typeof next): Promise<void> {
  if (!await load()) return;
  await nextTick();
  if (!props.active || !results.value || pending.value || dirty.value || selected.value) return;
  const target = results.value.querySelector<HTMLButtonElement>(".audit-row") ?? results.value;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "start", inline: "nearest", behavior: "instant" });
}
async function copy(id: string): Promise<void> {
  try {
    await copyText(id);
    dispatchToast("请求编号已复制", "success");
  } catch {
    dispatchToast("浏览器未允许复制，请选中请求编号手动复制", "error");
  }
}
</script>

<template>
  <div class="audit-log">
    <header class="audit-title">
      <div>
        <h2>操作审计</h2>
        <p>登录、预检和变更请求的处理结果，时间按本机时区显示。</p>
      </div>
      <button type="button" class="secondary-button" @click="search" :disabled="pending"><UiIcon name="refresh" :size="16" />刷新记录</button>
    </header>
    <div class="audit-surface">
      <form class="audit-filters" role="search" aria-label="筛选操作记录" @submit.prevent="search">
        <label class="audit-query"><UiIcon name="search" :size="17" />
          <input v-model="filters.search" type="search" maxlength="120" autocomplete="off" placeholder="接口路径或请求编号" aria-label="接口路径或请求编号">
        </label>
        <select v-model="filters.actor" aria-label="操作者">
          <option value="">全部操作者</option>
          <option v-for="(name, actor) in actorNames" :key="actor" :value="actor">{{ name }}</option>
        </select>
        <select v-model="filters.outcome" aria-label="处理结果">
          <option value="">全部结果</option><option value="success">成功或已受理</option><option value="error">失败或待核对</option>
        </select>
        <button class="primary-button" type="submit">查询</button>
        <button class="secondary-button" type="button" @click="reset">重置</button>
      </form>
      <button v-if="failedRequest" class="audit-lookup" type="button" @click="lookup">
        <UiIcon name="search" :size="16" />查看最近一次失败或待核对的操作 <code>{{ failedRequest }}</code>
      </button>
      <div v-if="error" class="dashboard-alert" role="alert">
        <span>{{ error }}{{ page ? '。当前保留上一次查询结果。' : '' }}</span>
        <button type="button" class="secondary-button" @click="search">重试查询</button>
      </div>
      <div v-if="page" ref="results" class="audit-results" :aria-busy="pending" role="region" aria-label="查询结果" tabindex="-1">
        <div v-if="page.events.length" class="audit-columns" aria-hidden="true">
          <span>时间</span><span>操作与接口</span><span>操作者与来源</span><span>处理结果</span><span></span>
        </div>
        <ul v-if="page.events.length" aria-label="审计记录">
          <li v-for="event in page.events" :key="event.id">
            <button type="button" class="audit-row" aria-haspopup="dialog" @click="show(event)">
              <time :datetime="event.occurredAt">{{ time.format(new Date(event.occurredAt)) }}</time>
              <span class="audit-action"><strong>{{ operationLabel(event) }}</strong>
                <code>{{ event.method }} {{ event.path }}</code>
              </span>
              <span class="audit-actor">{{ actorNames[event.actor] }}<code>{{ event.remoteAddress || '无来源地址' }}</code></span>
              <span :class="['audit-result', resultPresentation(event).tone]">
                <i aria-hidden="true"></i>{{ resultPresentation(event).label }} · {{ event.status }}
              </span>
              <UiIcon name="next" :size="16" />
            </button>
          </li>
        </ul>
        <div v-else-if="!pending && !error" class="audit-empty">
          <UiIcon name="shield" :size="32" /><strong>没有符合条件的操作记录</strong>
          <span>可以更换筛选条件，或稍后刷新最新记录。</span>
        </div>
      </div>
      <footer class="audit-pagination">
        <span role="status" aria-live="polite" aria-atomic="true">{{ pending ? '正在查询…' : dirty && page ? '筛选条件已更改，请查询' : page ? '第 ' + (history.length + 1) + ' 页 · 本页 ' + page.events.length + ' 条' : '' }}</span>
        <button type="button" class="secondary-button" :disabled="pending || dirty || !history.length" @click="turnPage(previous)">上一页</button>
        <button type="button" class="secondary-button" :disabled="pending || dirty || !page?.nextBefore" @click="turnPage(next)">下一页</button>
      </footer>
    </div>
    <dialog ref="dialog" class="editor-dialog audit-dialog" aria-labelledby="auditHeading" @close="selected = undefined">
      <template v-if="selected && selectedResult">
        <header><h2 id="auditHeading">{{ operationLabel(selected) }}</h2>
          <button class="icon-button" type="button" aria-label="关闭操作详情" autofocus @click="dialog?.close()"><UiIcon name="close" /></button>
        </header>
        <div class="form-notice-slot"></div>
        <dl>
          <dt>处理结果</dt><dd :class="['audit-result', selectedResult.tone]">{{ selectedResult.label }} · HTTP {{ selected.status }}</dd>
          <template v-if="selectedResult.guidance"><dt>处理建议</dt><dd>{{ selectedResult.guidance }}</dd></template>
          <dt>发生时间</dt><dd><time :datetime="selected.occurredAt">{{ time.format(new Date(selected.occurredAt)) }} · {{ time.resolvedOptions().timeZone }}</time></dd>
          <dt>操作者</dt><dd>{{ actorNames[selected.actor] }}</dd>
          <dt>来源地址</dt><dd><code>{{ selected.remoteAddress || '—' }}</code></dd>
          <dt>客户端</dt><dd>{{ selected.userAgent || '—' }}</dd>
          <dt>接口</dt><dd><code>{{ selected.method }} {{ selected.path }}</code></dd>
          <dt>请求编号</dt><dd><code>{{ selected.requestId }}</code>
            <button class="compact-icon" type="button" aria-label="复制请求编号" title="复制请求编号" @click="copy(selected.requestId)"><UiIcon name="copy" :size="15" /></button>
          </dd>
          <template v-if="selected.detail && selected.detail !== 'HTTP ' + selected.status"><dt>说明</dt><dd>{{ selected.detail }}</dd></template>
        </dl>
      </template>
    </dialog>
  </div>
</template>

<style src="./audit.css"></style>
