<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import {
  birdChannels, routeMaxPage, routePageSize, type BirdOptions, type BirdProtocol,
} from "@birdbox/contracts/bird-operations";
import { useLatestRead } from "../shared/use-latest-read";
import UiIcon from "../shared/UiIcon.vue";
import { queryBird, type BirdTarget } from "./bird-client";
import { compactArgs } from "./presentation";
import { useBirdQuery } from "./use-query";
import type { RouteOpen } from "./export-trace";
import BirdExportTrace from "./BirdExportTrace.vue";
import BirdOutput from "./BirdOutput.vue";
import BirdError from "./BirdError.vue";

const props = defineProps<{ target: BirdTarget; protocols: BirdProtocol[]; open?: RouteOpen; active: boolean }>();
const emit = defineEmits<{ opened: []; fleet: [args: BirdOptions] }>();
const defaults = () => ({
  target: "", table: "", match: "for", source: "", view: "", peer: "", channel: "",
  predicate: "", word: "", primary: false, filtered: false, verbose: false, summary: "",
});
const fields = reactive(defaults());
const views: Record<string, string> = {
  export: "按当前策略导出", preexport: "应用导出过滤器前", noexport: "导出过滤器拒绝", exported: "已导出记录",
  "import-table": "通道导入表", "export-table": "通道导出表",
};
const expressions: Record<string, [string, string]> = {
  filter: ["命名过滤器", "accept_customer"],
  "as-path": ["AS 路径包含", "64500"],
  community: ["标准团体", "64500:100"],
  "large-community": ["大团体", "64500:100:1"],
  from: ["来源地址", "192.0.2.1"],
  preference: ["优先级", "100"],
};
const page = ref(1);
const trace = ref<{ peer: string; prefix: string }>();
function diagnose(peer = fields.peer) {
  if (loading.value) clear();
  trace.value = { peer, prefix: fields.target.includes("/") ? fields.target : "" };
}
const independent = computed(() => fields.view.endsWith("-table"));
const showFiltered = computed(() => !fields.primary && (!fields.view || independent.value));
const symbols = useLatestRead(signal => queryBird(props.target, "symbols", { kind: "table" }, signal));
const tables = computed(() => [...new Set(["master4", "master6", "all",
  ...props.protocols.flatMap(row => [row.table, ...row.channels.map(c => c.table)]).filter(t => t && t !== "---"),
  ...symbols.data.value?.symbols?.map(item => item.name) ?? [],
])]);
const channels = computed(() => {
  const peer = props.protocols.find(row => row.name === fields.peer);
  return birdChannels.filter(name => !peer?.channels.length || peer.channels.some(c => c.name === name));
});
const args = computed(() => compactArgs({
  table: independent.value ? "" : fields.table,
  target: fields.target, match: fields.target.trim() ? fields.match : "",
  source: fields.source, view: independent.value ? "" : fields.view,
  peer: fields.view ? fields.peer : "", channel: fields.view ? fields.channel : "",
  channelTable: independent.value ? fields.view.split("-", 1)[0] : "",
  filter: fields.predicate === "filter" ? fields.word : "",
  predicate: fields.predicate === "filter" ? "" : fields.predicate,
  word: fields.predicate && fields.predicate !== "filter" ? fields.word : "",
  primary: fields.primary, filtered: showFiltered.value && fields.filtered,
  verbose: fields.verbose, summary: fields.summary,
  page: fields.summary === "count" ? "" : String(page.value),
}));
const { command, run, result, loading, error, dirty, clear } = useBirdQuery(() => props.target, () => ["routes", args.value]);
const formError = computed(() => {
  if (fields.match !== "for" && !fields.target.trim()) return "精确匹配和子网查询需要填写前缀";
  if (fields.predicate && !fields.word.trim()) return "请填写筛选值";
  return typeof command.value === "string" ? command.value : "";
});

function turn(value: number) {
  if (!formError.value && value >= 1 && value <= routeMaxPage) {
    page.value = value;
    void run();
  }
}
function reset() {
  clear();
  page.value = 1;
  Object.assign(fields, defaults());
}
watch(() => fields.peer, () => {
  if (fields.channel && !channels.value.some(c => c === fields.channel)) fields.channel = "";
}, { flush: "sync" });
watch(() => props.open, value => {
  if (!value) return;
  emit("opened");
  if (value.kind === "trace") return diagnose(value.peer);
  trace.value = undefined;
  reset();
  Object.assign(fields, value.args);
  turn(1);
}, { immediate: true });
watch([() => props.active, () => props.target.revision], ([yes]) => {
  if (symbols.data.value && symbols.data.value.inventoryRevision !== props.target.revision) symbols.reset();
  if (yes && !symbols.loading.value && !symbols.data.value) void symbols.refresh();
}, { immediate: true });
</script>

<template>
  <BirdExportTrace v-if="trace" :key="trace.peer" :target="target" :active="active" :initial="trace" @close="trace = undefined" />
  <div v-else class="bo-route-layout">
    <form class="bo-box bo-query" aria-label="路由查询条件" @submit.prevent="turn(1)">
      <div class="bo-heading"><h3>路由查询</h3>
        <div class="bo-actions">
          <button type="button" class="bo-link" @click="diagnose()">排查路由导出</button>
          <button type="button" class="bo-link" @click="reset">重置条件</button>
        </div>
      </div>
      <label>目标 IP 或前缀
        <input v-model="fields.target" spellcheck="false" placeholder="如 192.0.2.1 或 2001:db8::/32" maxlength="80">
      </label>
      <div class="bo-pair">
        <label>匹配方式<select v-model="fields.match">
          <option value="for">最长匹配</option><option value="exact">精确前缀</option><option value="in">前缀内所有路由</option>
        </select></label>
        <label v-if="!independent">路由表
          <input v-model="fields.table" list="bo-tables" placeholder="默认表" maxlength="64" spellcheck="false">
          <datalist id="bo-tables"><option v-for="t in tables" :key="t" :value="t" /></datalist>
        </label>
        <label v-else>路由表<input disabled value="使用独立通道表"></label>
      </div>
      <p v-if="symbols.error.value" class="bo-note">表名读取失败，仍可手动填写。<button type="button" class="bo-link" @click="symbols.refresh">重试</button></p>
      <div class="bo-pair">
        <label>来源协议<input v-model="fields.source" list="bo-protocols" placeholder="全部来源" maxlength="64" spellcheck="false"></label>
        <label>路由视图<select v-model="fields.view">
          <option value="">本地路由</option>
          <option v-for="(name, key) in views" :key="key" :value="key">{{ name }}</option>
        </select></label>
      </div>
      <div v-if="fields.view" class="bo-pair">
        <label>目标协议<input v-model="fields.peer" list="bo-protocols" placeholder="协议实例名" maxlength="64" required spellcheck="false"></label>
        <label>目标通道<select v-model="fields.channel" :required="independent">
          <option value="">{{ independent ? '选择通道' : '自动选择' }}</option>
          <option v-for="value in channels" :key="value">{{ value }}</option>
        </select></label>
      </div>
      <p v-if="independent" class="bo-note">需要协议已开启相应的独立通道表。</p>
      <p v-if="fields.view === 'noexport'" class="bo-note">仅列出被导出过滤器拒绝的路由，其他原因导致的未导出不计入。</p>
      <div class="bo-pair">
        <label>策略条件<select v-model="fields.predicate" @change="fields.word = ''">
          <option value="">不限</option>
          <option v-for="(expr, key) in expressions" :key="key" :value="key">{{ expr[0] }}</option>
        </select></label>
        <label v-if="fields.predicate">筛选值<input v-model="fields.word" :placeholder="expressions[fields.predicate]?.[1]" maxlength="64" required spellcheck="false"></label>
        <label>统计方式<select v-model="fields.summary">
          <option value="">路由明细</option><option value="stats">附加统计</option><option value="count">仅计数</option>
        </select></label>
      </div>
      <div class="bo-actions">
        <label class="bo-check"><input v-model="fields.primary" type="checkbox" :disabled="fields.filtered && showFiltered">仅最佳</label>
        <label class="bo-check"><input v-model="fields.filtered" type="checkbox" :disabled="!showFiltered">被过滤</label>
        <label class="bo-check"><input v-model="fields.verbose" type="checkbox">详细属性</label>
      </div>
      <p v-if="fields.filtered && showFiltered" class="bo-note">需要已启用 import keep filtered。</p>
      <p v-if="formError" class="bo-note" role="status">{{ formError }}</p>
      <code v-else-if="typeof command !== 'string'" class="bo-command">{{ command.text }}</code>
      <div class="bo-actions">
        <button type="submit" class="primary-button" :disabled="loading || !!formError"><UiIcon name="search" :size="16" />{{ loading ? "查询中…" : "查询路由" }}</button>
        <button type="button" class="secondary-button" :disabled="!!formError" @click="emit('fleet', { ...args })">多节点对照</button>
      </div>
    </form>
    <div class="bo-box bo-route-output">
      <div class="bo-heading"><h3>查询结果</h3><small>每页最多 {{ routePageSize }} 条</small></div>
      <BirdError :message="error" />
      <p v-if="loading" class="bo-blank" role="status">正在查询 {{ target.node.name }}…</p>
      <p v-else-if="!result && !error" class="bo-blank"><UiIcon name="routes" :size="32" />输入地址查最佳路径，或留空浏览路由表。<br>大表建议先按前缀缩小范围或选择仅计数。</p>
      <template v-if="result">
        <p v-if="dirty || formError" class="bo-notice bo-caution">条件已变化。下方仍为上次结果，请重新查询。</p>
        <BirdOutput :result="result" :stale="dirty || !!formError" />
        <div v-if="result.page" class="bo-actions bo-pagination">
          <button class="secondary-button" type="button" :disabled="dirty || !!formError || result.page <= 1" @click="turn(result.page - 1)">上一页</button>
          <span>第 {{ result.page }} 页</span>
          <button class="secondary-button" type="button" :disabled="dirty || !!formError || !result.truncated || result.page >= routeMaxPage" @click="turn(result.page + 1)">下一页</button>
        </div>
      </template>
    </div>
  </div>
</template>
