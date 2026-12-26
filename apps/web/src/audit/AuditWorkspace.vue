<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from "vue";
import type { AuditEntry } from "@birdbox/contracts/audit";
import UiIcon from "../shared/UiIcon.vue";
import AuditInspector from "./AuditInspector.vue";
import { actorNames, operationIcon, operationLabel, resultPresentation } from "./audit-model";
import { useAuditLog } from "./use-audit-log";

const props = defineProps<{ active: boolean; failedRequest?: string }>();
const { filters, pending, dirty, page, error, history, search, reset, next, previous } = useAuditLog(() => props.active);
const results = ref<HTMLElement>();
const inspection = shallowRef<{ events: AuditEntry[]; index: number; issuesOnly: boolean }>();

const day = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
const weekday = new Intl.DateTimeFormat("zh-CN", { weekday: "short" });
const time = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const zone = time.resolvedOptions().timeZone;
// Compare adjacent days rather than regrouping by time. The cursor order is authoritative.
const rows = computed(() => (page.value?.events ?? []).map(event => {
  const instant = new Date(event.occurredAt);
  return {
    event, day: day.format(instant) + " · " + weekday.format(instant),
    time: time.format(instant), ms: String(instant.getMilliseconds()).padStart(3, "0"),
    shortId: event.requestId.length > 16 ? event.requestId.slice(0, 8) + "…" + event.requestId.slice(-5) : event.requestId,
    title: operationLabel(event), icon: operationIcon(event), result: resultPresentation(event),
  };
}));
const issues = computed(() => page.value?.events.filter(event => event.outcome === "error") ?? []);
const accepted = computed(() => rows.value.filter(row => row.result.tone === "accepted").length);

function inspect(index: number, issuesOnly = false): void {
  const events = issuesOnly ? issues.value : page.value?.events;
  if (!events?.[index] || pending.value) return;
  inspection.value = { events, index, issuesOnly };
}
function lookup(): void {
  if (!props.failedRequest) return;
  Object.assign(filters, { actor: "", outcome: "error", search: props.failedRequest });
  search();
}
async function turnPage(load: typeof next): Promise<void> {
  if (!await load()) return;
  await nextTick();
  if (!props.active || !results.value || pending.value || dirty.value || inspection.value) return;
  const target = results.value.querySelector<HTMLButtonElement>(".audit-row") ?? results.value;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "start", inline: "nearest", behavior: "instant" });
}
</script>

<template>
  <div class="audit-log">
    <header class="audit-title">
      <div>
        <h2>操作审计</h2>
        <p><UiIcon name="clock" :size="14" />本机时区 · {{ zone }}</p>
      </div>
      <button type="button" class="secondary-button" @click="search" :disabled="pending" :aria-busy="pending">
        <UiIcon name="refresh" :size="16" />刷新记录
      </button>
    </header>

    <div class="audit-surface">
      <form class="audit-filters" role="search" aria-label="筛选操作记录" @submit.prevent="search">
        <label class="audit-query"><UiIcon name="search" :size="17" />
          <input v-model="filters.search" type="search" maxlength="120" autocomplete="off" placeholder="接口路径或请求编号" aria-label="接口路径或请求编号">
        </label>
        <label class="audit-choice">
          <select v-model="filters.actor" aria-label="操作者">
            <option value="">全部操作者</option>
            <option v-for="(name, actor) in actorNames" :key="actor" :value="actor">{{ name }}</option>
          </select>
          <UiIcon name="down" :size="15" />
        </label>
        <label class="audit-choice">
          <select v-model="filters.outcome" aria-label="处理结果">
            <option value="">全部结果</option><option value="success">成功或已受理</option><option value="error">失败或待核对</option>
          </select>
          <UiIcon name="down" :size="15" />
        </label>
        <button class="primary-button" type="submit">查询</button>
        <button class="secondary-button" type="button" @click="reset">重置</button>
      </form>
      <button v-if="failedRequest" class="audit-lookup" type="button" @click="lookup">
        <UiIcon name="warning" :size="16" />定位最近失败或待核对的操作 <code>{{ failedRequest }}</code><UiIcon name="go" :size="16" />
      </button>
      <div v-if="error" class="dashboard-alert" role="alert">
        <span>{{ error }}{{ page ? '。当前保留上一次查询结果。' : '' }}</span>
        <button type="button" class="secondary-button" @click="search">重试查询</button>
      </div>
      <div v-if="pending" class="audit-progress" aria-hidden="true"></div>

      <div v-if="page" ref="results" class="audit-results" :aria-busy="pending" role="region" aria-label="查询结果" tabindex="-1">
        <template v-if="rows.length">
          <div class="audit-summary">
            <h3>{{ dirty || error ? '上次结果' : '本页记录' }} <span>{{ rows.length }}</span></h3>
            <span v-if="dirty && !pending && !error" class="audit-dirty"><UiIcon name="info" :size="15" />筛选尚未应用</span>
            <button v-else-if="issues.length" type="button" class="audit-issues" :disabled="pending" aria-haspopup="dialog" @click="inspect(0, true)">
              <UiIcon name="warning" :size="15" />查看 {{ issues.length }} 条异常<UiIcon name="next" :size="15" />
            </button>
            <span v-else-if="accepted" class="audit-accepted"><UiIcon name="clock" :size="16" />{{ accepted }} 条已受理，升级结果需另行核对</span>
            <span v-else><UiIcon name="check" :size="16" />本页无失败或待核对记录</span>
          </div>
          <ul aria-label="审计记录">
            <li v-for="(row, index) in rows" :key="row.event.id">
              <div v-if="rows[index - 1]?.day !== row.day" class="audit-columns">
                <strong>{{ row.day }}</strong>
                <span>操作与接口</span><span>操作者与来源</span><span class="audit-id">请求编号</span><span>处理结果</span>
              </div>
              <button type="button" class="audit-row" aria-haspopup="dialog" :disabled="pending" @click="inspect(index)">
                <time :datetime="row.event.occurredAt"><span class="visually-hidden">{{ row.day }} </span>{{ row.time }}<small>.{{ row.ms }}</small></time>
                <span class="audit-action">
                  <span class="audit-symbol"><UiIcon :name="row.icon" :size="17" /></span>
                  <strong>{{ row.title }}</strong>
                  <code>{{ row.event.method }} {{ row.event.path }}</code>
                </span>
                <span class="audit-actor">{{ actorNames[row.event.actor] }}<code>{{ row.event.remoteAddress || '无来源地址' }}</code></span>
                <code class="audit-id" :title="row.event.requestId">{{ row.shortId }}</code>
                <span :class="['audit-result', row.result.tone]">
                  <UiIcon v-if="row.result.tone === 'accepted'" name="clock" :size="13" /><i v-else aria-hidden="true"></i>
                  {{ row.result.label }} · {{ row.event.status }}
                </span>
                <UiIcon name="next" :size="16" />
              </button>
            </li>
          </ul>
        </template>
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
    <AuditInspector v-if="inspection" v-bind="inspection" @close="inspection = undefined" />
  </div>
</template>

<style src="./audit.css"></style>
