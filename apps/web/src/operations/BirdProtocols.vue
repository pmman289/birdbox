<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import {
  birdChannels, birdControls, debugOptions, mrtOptions, protocolControls, safeBirdSymbol,
  type BirdControl, type BirdOptions, type BirdProtocol, type BirdQueryResult,
} from "@birdbox/contracts/bird-operations";
import { validBirdMessage } from "../../../../packages/contracts/src/bird-command.js";
import UiIcon from "../shared/UiIcon.vue";
import BirdOutput from "./BirdOutput.vue";
import BirdError from "./BirdError.vue";
import type { ControlRequest } from "./bird-client";
import { compactArgs, count, protocolState, stateNames } from "./presentation";

const props = defineProps<{
  data: BirdQueryResult | null;
  loading: boolean;
  error: string;
  blocked: boolean;
}>();
const selected = defineModel<string>("selected", { required: true });
const emit = defineEmits<{
  control: [request: ControlRequest];
  refresh: [];
  routes: [args: BirdOptions];
  trace: [peer: string];
  service: [];
}>();
const type = ref("");
const state = ref("");
const keyword = ref("");
const message = ref("");
const invalidMessage = computed(() => !!message.value.trim() && !validBirdMessage(message.value.trim()));
const acceptsMessage = (op: BirdControl) => op === "enable" || op === "disable" || op === "restart";
const logging = ref<"debug" | "mrtdump">("debug");
const mask = ref(["off"]);
const channel = ref("");
const panel = ref<HTMLElement>();
const rows = computed(() => props.data?.protocols ?? []);
const kinds = computed(() => [...new Set(rows.value.map(item => item.type))].sort());
const counts = computed(() => {
  const groups = { up: 0, disabled: 0, attention: 0 };
  for (const item of rows.value) groups[protocolState(item)]++;
  return groups;
});
const visible = computed(() => {
  const term = keyword.value.trim().toLowerCase();
  return rows.value.filter(row => (!type.value || row.type === type.value) && (!state.value || protocolState(row) === state.value)
    && (!term || [row.name, row.type, row.table, row.state, row.info, stateNames[protocolState(row)],
      ...row.channels.map(c => c.name + " " + c.table)].some(value => value.toLowerCase().includes(term))));
});
const current = computed(() => visible.value.find(row => row.name === selected.value) || (!selected.value ? visible.value[0] : undefined));
const actionable = computed(() => current.value && safeBirdSymbol(current.value.name));
const locked = computed(() => props.blocked || props.loading || !!props.error || !actionable.value);
const channels = computed(() => current.value?.channels.map(c => c.name).filter(value => birdChannels.some(id => id === value)) ?? []);
const options = computed(() => logging.value === "debug" ? debugOptions : mrtOptions);
const details = computed(() => {
  if (!current.value || !props.data) return "";
  const row = current.value;
  const lines = props.data.output.split("\n");
  const first = lines.findIndex(line => line.split(/\s+/, 1)[0] === row.name);
  const next = rows.value[rows.value.indexOf(row) + 1];
  const last = next ? lines.findIndex((line, i) => i > first && line.split(/\s+/, 1)[0] === next.name) : -1;
  return first < 0 ? "" : lines.slice(first, last < 0 ? lines.length : last).join("\n").trim();
});

function choose(row: BirdProtocol) {
  selected.value = row.name;
  if (window.matchMedia("(max-width: 850px)").matches) {
    void nextTick(() => panel.value?.focus());
  }
}
function clear() {
  keyword.value = "";
  state.value = "";
  type.value = "";
}
function protocolAction(op: BirdControl) {
  if (!current.value || locked.value) return;
  const args = compactArgs({
    protocol: current.value.name,
    message: acceptsMessage(op) ? message.value : "",
    mask: op === "debug" || op === "mrtdump" ? mask.value.join(",") : "",
    channel: op === "debug" ? channel.value : "",
  });
  emit("control", { op, args });
  if (acceptsMessage(op)) message.value = "";
}
function toggleMask(option: string) {
  if (option === "all" || option === "off") mask.value = [option];
  else if (mask.value.includes(option)) mask.value = mask.value.filter(value => value !== option);
  else mask.value = [...mask.value.filter(value => value !== "off" && value !== "all"), option];
}
watch(() => current.value?.name, () => { message.value = ""; });
watch([logging, () => current.value?.name], () => { mask.value = ["off"]; channel.value = ""; });
watch([type, state, keyword], () => {
  if (!current.value) selected.value = "";
});
watch(() => props.data, value => {
  if (value && !selected.value) selected.value = visible.value.find(row => protocolState(row) === "attention")?.name || visible.value[0]?.name || "";
}, { immediate: true });
defineExpose({ clear });
</script>

<template>
  <div class="bo-protocols">
    <div class="bo-box bo-protocol-list">
      <div class="bo-heading">
        <h3>协议实例 <span v-if="data" class="bo-badge">{{ rows.length }}</span></h3>
        <button type="button" class="bo-link" :disabled="loading" @click="emit('refresh')"><UiIcon name="refresh" :size="15" />刷新协议</button>
      </div>
      <div class="bo-filters">
        <label class="bo-search"><UiIcon name="search" :size="16" />
          <input v-model="keyword" aria-label="搜索协议实例" type="search" maxlength="128" placeholder="搜索名称、路由表或状态">
        </label>
        <select v-model="type" aria-label="协议类型">
          <option value="">全部类型</option><option v-for="kind in kinds" :key="kind">{{ kind }}</option>
        </select>
      </div>
      <div v-if="data" class="bo-states">
        <button type="button" :aria-pressed="!state" @click="state = ''">全部</button>
        <button v-for="(label, key) in stateNames" :key="key" type="button" :aria-pressed="state === key"
          :class="'bo-' + key" @click="state = state === key ? '' : key">{{ label }} {{ counts[key] }}</button>
      </div>
      <BirdError :message="error" :busy="loading" :retry="() => emit('refresh')" />
      <p v-if="loading && !data" class="bo-blank" role="status">正在读取全部协议…</p>
      <p v-else-if="data?.empty" class="bo-blank">节点没有运行协议实例。</p>
      <p v-else-if="data && !visible.length" class="bo-blank">没有匹配的协议。<button type="button" class="bo-link" @click="clear">清除筛选</button></p>
      <div v-if="visible.length" class="bo-rows" :aria-busy="loading" role="group" aria-label="协议实例列表">
        <button v-for="row in visible" :key="row.name" type="button" class="bo-row"
          :aria-pressed="current?.name === row.name" :class="'bo-' + protocolState(row)" @click="choose(row)">
          <i></i><span><strong>{{ row.name }}</strong>
            <small>{{ row.type }} · {{ row.info || (row.table === '---' ? row.state : row.table) }}</small>
          </span><span class="bo-state">{{ stateNames[protocolState(row)] }}</span><UiIcon name="next" :size="14" />
        </button>
      </div>
      <details v-if="data" class="bo-details"><summary>全部协议原始输出</summary><BirdOutput :result="data" :stale="!!error" /></details>
    </div>

    <section ref="panel" class="bo-box bo-protocol-detail" tabindex="-1" aria-label="协议详情">
      <template v-if="current">
        <div class="bo-heading">
          <h3>{{ current.name }}</h3>
          <span class="bo-state" :class="'bo-' + protocolState(current)">{{ stateNames[protocolState(current)] }} · {{ current.state }}</span>
        </div>
        <p v-if="error" class="bo-notice bo-caution">正在显示上次结果。请刷新后再操作。</p>
        <dl class="bo-facts">
          <div><dt>类型</dt><dd>{{ current.type }}</dd></div>
          <div><dt>状态起始时间</dt><dd>{{ current.since }}</dd></div>
          <div><dt>运行信息</dt><dd>{{ current.info || "—" }}</dd></div>
        </dl>
        <div class="bo-heading">
          <h4>通道与路由</h4>
          <div class="bo-actions">
            <button type="button" class="bo-link" :disabled="!actionable" @click="emit('routes', { source: current.name })">
              <UiIcon name="inbound" :size="15" />查来源路由</button>
            <button type="button" class="bo-link" :disabled="!actionable" @click="emit('routes', { view: 'export', peer: current.name })">
              <UiIcon name="outbound" :size="15" />查导出</button>
            <button v-if="current.channels.some(c => ['ipv4', 'ipv6'].includes(c.name))" type="button" class="bo-link"
              :disabled="!actionable" @click="emit('trace', current.name)">排查路由导出</button>
          </div>
        </div>
        <div v-if="current.channels.length" class="bo-channels">
          <div v-for="item in current.channels" :key="item.name" class="bo-channel">
            <div><b>{{ item.name }}</b> <small>{{ item.state }}</small>
              <button v-if="item.table" type="button" class="bo-link" :disabled="!safeBirdSymbol(item.table)"
                @click="emit('routes', { table: item.table })">{{ item.table }} <UiIcon name="go" :size="13" /></button>
            </div>
            <div><small>导入</small>{{ count(item.imported) }}</div>
            <div><small>导出</small>{{ count(item.exported) }}</div>
            <div><small>过滤</small>{{ count(item.filtered) }}</div>
          </div>
        </div>
        <p v-else class="bo-note">该实例未报告通道统计{{ current.table === '---' ? '。' : '，主表为 ' + current.table + '。' }}</p>
        <h4>临时操作</h4>
        <p v-if="!actionable" class="bo-note">实例标识含有当前控制接口不支持的字符，仅供查看。</p>
        <details class="bo-details">
          <summary>启停或重启时附加维护说明{{ message ? " · 已填写" : "" }}</summary>
          <input v-model="message" type="text" aria-label="维护说明" placeholder="例如 计划维护 02:00 UTC" maxlength="128" autocomplete="off">
          <p class="bo-note">BGP 关闭说明可能发给对端，请勿填写敏感信息。最多 128 字节。</p>
          <p v-if="invalidMessage" class="bo-notice bo-caution" role="alert">请缩短说明，仅使用中英文、数字、空格及常用标点。</p>
        </details>
        <div class="bo-actions bo-control-group">
          <button v-for="op in protocolControls.slice(0, 6)" :key="op" type="button" class="secondary-button"
            :disabled="locked || (acceptsMessage(op) && invalidMessage) || (op === 'restart' && current.disabled) || (op.startsWith('reload') && current.state !== 'up')" @click="protocolAction(op)">
            {{ birdControls[op][0] }}
          </button>
        </div>
        <p class="bo-note">仅影响当前运行状态。持久变更请编辑资源或受管配置。</p>
        <details class="bo-details">
          <summary>协议调试与 MRT 记录</summary>
          <div class="bo-pair">
            <label>记录类型<select v-model="logging"><option value="debug">调试日志</option><option value="mrtdump">MRT 记录</option></select></label>
            <label v-if="logging === 'debug' && channels.length">调试范围<select v-model="channel">
              <option value="">整个协议</option><option v-for="c in channels" :key="c">{{ c }}</option>
            </select></label>
          </div>
          <div class="bo-states" role="group" aria-label="记录范围">
            <button v-for="item in options" :key="item" type="button" :aria-pressed="mask.includes(item)" @click="toggleMask(item)">{{ item }}</button>
          </div>
          <p class="bo-note">选 off 关闭记录。MRT 需要节点预先设置记录目标。</p>
          <button type="button" class="secondary-button" :disabled="locked || !mask.length" @click="protocolAction(logging)">核对{{ birdControls[logging][0] }}</button>
        </details>
        <BirdOutput v-if="details" :title="current.name + ' · 详细状态'" :content="details"
          :name="data?.nodeId + '-' + current.name + '.txt'" :stale="!!error" compact />
      </template>
      <div v-else class="bo-blank">
        <UiIcon name="activity" :size="30" />
        <p v-if="error">暂时无法读取运行协议。可从服务与日志检查进程或离线校验配置。</p>
        <p v-else-if="selected && data">当前列表未找到 {{ selected }}，请重新选择。</p>
        <p v-else>选择一个协议，查看通道、路由和运行详情。</p>
        <button type="button" class="secondary-button" @click="emit('service')">查看服务与日志</button>
      </div>
    </section>
  </div>
</template>
