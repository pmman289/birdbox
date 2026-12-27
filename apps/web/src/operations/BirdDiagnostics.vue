<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import {
  birdFields, birdQueries, isBirdControl, isBirdQuery, isServiceOperation, supportsBirdService, routeMaxPage, symbolKinds,
  type BirdOptions, type BirdProtocol, type BirdQuery,
} from "@birdbox/contracts/bird-operations";
import UiIcon from "../shared/UiIcon.vue";
import BirdOutput from "./BirdOutput.vue";
import BirdError from "./BirdError.vue";
import { compactArgs } from "./presentation";
import { useBirdQuery } from "./use-query";
import { catalog, parseCommand } from "./bird-console";
import type { BirdTarget, ControlRequest } from "./bird-client";

const props = defineProps<{ target: BirdTarget; blocked: boolean; protocols: BirdProtocol[] }>();
const emit = defineEmits<{ control: [request: ControlRequest]; fleet: [op: BirdQuery, args: BirdOptions] }>();
const groups: Record<string, BirdQuery[]> = {
  "系统与接口": ["status", "links", "interfaces", "memory", "symbols", "mpls"],
  "协议与会话": ["protocols", "details", "static", "bfd", "roa-check", "aspa-check"],
  OSPF: ["ospf", "ospf-neighbors", "ospf-interface", "ospf-state", "ospf-topology", "ospf-lsadb"],
  "RIP 和 Babel": ["rip-interfaces", "rip-neighbors", "babel-interfaces", "babel-neighbors", "babel-entries", "babel-routes"],
  "服务与配置": ["config-status", "config-check", "disk-check", "service-status", "logs"],
};
const labels: Record<string, [string, string]> = {
  target: ["待验证前缀", "如 203.0.113.0/24"], asn: ["起源 AS 号", "如 64512"], path: ["AS 路径", "如 64500 64501 64502"],
  protocol: ["协议实例", "全部实例"], interface: ["网络接口", "如 eth0.2"], address: ["地址或前缀", "如 192.0.2.0/24"],
  type: ["LSA 类型", "如 1"], lsid: ["链路状态 ID", "如 10.0.0.1"], router: ["通告路由器", "Router ID 或 self"],
  area: ["区域 ID", "如 0.0.0.0"], name: ["符号名", "指定单个名称"], lines: ["行数", "1–500，默认 100"],
};
const op = ref<BirdQuery>("interfaces");
const options = ref<BirdOptions>({});
const lineMode = ref(false);
const input = ref<HTMLInputElement>();
const entry = ref("");
const recent = ref<string[]>([]);
const page = ref(1);
const fields = computed(() => birdFields(op.value));
const validationTables = computed(() => [...new Set(props.protocols.flatMap(row => row.channels)
  .filter(c => c.table && (op.value === "roa-check" ? /^roa[46]$/.test(c.name) : c.name === "aspa")).map(c => c.table))]);
const parsed = computed(() => {
  try { return parseCommand(entry.value); } catch (cause) {
    return cause instanceof Error ? cause.message : "请核对命令";
  }
});
const selection = computed(() => {
  if (!lineMode.value) {
    const args = compactArgs(options.value);
    if (args.path) args.path = args.path.replace(/\s*,\s*|\s+/g, ",");
    return { op: op.value, args };
  }
  if (typeof parsed.value === "string") return null;
  const { op: key, args } = parsed.value;
  return { op: key, args: key === "routes" && args.summary !== "count" ? { ...args, page: String(page.value) } : args };
});
const control = computed(() => selection.value && isBirdControl(selection.value.op));
const { command, error, dirty, loading, result, clear, run } = useBirdQuery(() => props.target, () =>
  selection.value && isBirdQuery(selection.value.op) ? [selection.value.op, selection.value.args] : ["status", {}]);
const hint = computed(() => {
  if (selection.value && isServiceOperation(selection.value.op) && !supportsBirdService(props.target.node)) {
    return "该节点未绑定 BIRD 系统服务，请在「服务与日志」查看当前可用的操作。";
  }
  if (lineMode.value) return typeof parsed.value === "string" ? parsed.value : "";
  return typeof command.value === "string" ? command.value : "";
});
const preview = computed(() => {
  const item = lineMode.value ? parsed.value : command.value;
  return typeof item === "string" ? "" : item.text;
});

function submit(n = 1) {
  if (!selection.value || hint.value || loading.value || n < 1 || n > routeMaxPage) return;
  page.value = n;
  const { op: key, args } = selection.value;
  if (lineMode.value) recent.value = [preview.value, ...recent.value.filter(text => text !== preview.value)].slice(0, 12);
  if (isBirdControl(key)) {
    clear();
    if (!props.blocked) emit("control", { op: key, args });
  } else void run();
}

function fleet() {
  const item = selection.value;
  if (item && isBirdQuery(item.op)) emit("fleet", item.op, item.args);
}

function openCommand() {
  lineMode.value = true;
  void nextTick(() => input.value?.focus());
}
function fill(value: string) {
  entry.value = value;
  openCommand();
}
watch(op, () => { options.value = {}; clear(); });
watch(lineMode, clear);
watch(() => options.value.scope, scope => { if (scope !== "area") delete options.value.area; });
watch(() => options.value.kind, kind => { if (kind) delete options.value.name; });
defineExpose({ openCommand });
</script>

<template>
  <section class="bo-box bo-diagnostics">
    <div class="bo-heading">
      <h3>诊断工具</h3>
      <div class="bo-switch" role="group" aria-label="诊断方式">
        <button type="button" :aria-pressed="!lineMode" @click="lineMode = false">常用工具</button>
        <button type="button" :aria-pressed="lineMode" @click="openCommand">命令输入</button>
      </div>
    </div>
    <form class="bo-query" @submit.prevent="submit()">
      <template v-if="lineMode">
        <div class="bo-cli">
          <label for="bo-command">birdc &gt;</label>
          <input id="bo-command" ref="input" v-model="entry" autocomplete="off" autocapitalize="off" aria-label="输入 BIRD 命令"
            spellcheck="false" maxlength="500" list="bo-command-list" placeholder="show protocols all">
          <datalist id="bo-command-list">
            <option v-for="item in catalog" :key="item.op" :value="item.prefix">{{ item.label }}</option>
          </datalist>
        </div>
        <p class="bo-note">仅接受支持的完整命令。控制命令会先核对影响范围。最近命令仅在此节点的当前页面保留。</p>
        <div class="bo-states bo-examples">
          <button v-for="sample in ['show protocols all', 'show bfd sessions', 'show route for 192.0.2.1', 'show ospf neighbors', 'configure status']"
            :key="sample" type="button" @click="fill(sample)">{{ sample }}</button>
        </div>
        <details v-if="recent.length" class="bo-details">
          <summary>最近命令 · {{ recent.length }}</summary>
          <button v-for="commandText in recent" :key="commandText" type="button" class="bo-link" @click="fill(commandText)">{{ commandText }}</button>
        </details>
      </template>
      <template v-else>
        <div class="bo-diagnostic-fields">
          <label>查询项目
            <select v-model="op">
              <optgroup v-for="(items, group) in groups" :key="group" :label="group">
                <option v-for="key in items" :key="key" :value="key">{{ birdQueries[key][0] }}</option>
              </optgroup>
            </select>
          </label>
          <template v-for="key in fields" :key="key">
            <label v-if="key === 'table'">验证表
              <input v-model="options.table" list="bo-validation-tables" :placeholder="op === 'roa-check' ? 'ROA4 或 ROA6 表名' : 'ASPA 表名'" maxlength="64" spellcheck="false">
              <datalist id="bo-validation-tables"><option v-for="name in validationTables" :key="name" :value="name" /></datalist>
            </label>
            <label v-else-if="key === 'direction'">验证方向<select v-model="options.direction">
              <option :value="undefined">选择方向</option><option value="upstream">上游验证</option><option value="downstream">下游验证</option>
            </select></label>
            <label v-else-if="key === 'family'">地址族<select v-model="options.family">
              <option :value="undefined">全部地址族</option><option value="ipv4">IPv4</option><option value="ipv6">IPv6</option>
            </select></label>
            <label v-else-if="key === 'kind'">符号分类<select v-model="options.kind">
              <option :value="undefined">全部类型</option><option v-for="kind in symbolKinds" :key="kind" :value="kind">{{ kind }}</option>
            </select></label>
            <label v-else-if="key === 'scope' && op === 'bfd'">BFD 模式<select v-model="options.scope">
              <option :value="undefined">全部</option><option value="direct">单跳</option><option value="multihop">多跳</option>
            </select></label>
            <label v-else-if="key === 'scope'">LSA 范围<select v-model="options.scope">
              <option :value="undefined">全部</option><option value="global">全局</option><option value="area">区域</option><option value="link">链路</option>
            </select></label>
            <label v-else-if="key === 'verbose'" class="bo-check"><input v-model="options.verbose" type="checkbox" true-value="yes" false-value="">显示详情</label>
            <label v-else-if="(key !== 'area' || options.scope === 'area') && (key !== 'name' || !options.kind)">
              {{ labels[key]?.[0] }}
              <input v-model="options[key]" :list="key === 'protocol' ? 'bo-protocols' : undefined" :placeholder="labels[key]?.[1]" spellcheck="false" :maxlength="key === 'path' ? 128 : 64">
            </label>
          </template>
        </div>
      </template>
      <p v-if="selection?.op === 'roa-check'" class="bo-note">使用节点当前的验证数据。请选择与前缀地址族一致的 ROA 表。未知结果也可能是地址族不符或验证表尚未同步。</p>
      <p v-if="selection?.op === 'aspa-check'" class="bo-note">按收到的 AS_PATH 顺序，从邻居到起源 AS 输入，使用空格或逗号分隔。节点需要支持 ASPA 且已有验证数据。</p>
      <div class="bo-actions">
        <code v-if="preview && !hint" class="bo-command">{{ preview }}</code>
        <p v-else-if="!lineMode || entry" class="bo-note" role="status">{{ hint }}</p>
        <button type="submit" class="primary-button" :disabled="!!hint || loading || (!!control && blocked)">
          <UiIcon :name="control ? 'shield' : 'start'" :size="15" />
          {{ control ? '核对操作' : loading ? '正在查询…' : '执行查询' }}
        </button>
        <button v-if="!control && preview" class="secondary-button" type="button" @click="fleet">多节点对照</button>
      </div>
    </form>
    <BirdError :message="error" />
    <p v-if="result && (dirty || !selection || control)" class="bo-notice bo-caution">查询条件已变化，当前显示上次结果。</p>
    <BirdOutput v-if="result" :result="result" :stale="dirty || !selection || !!control" />
    <div v-if="result?.page" class="bo-actions bo-pagination">
      <button class="secondary-button" type="button" :disabled="dirty || page === 1" @click="submit(page - 1)">上一页</button>
      第 {{ result.page }} 页
      <button class="secondary-button" type="button" :disabled="dirty || !result.truncated || page >= routeMaxPage" @click="submit(page + 1)">下一页</button>
    </div>
    <div v-if="!result && !error && !loading && !lineMode" class="bo-tool-grid">
      <div v-for="(items, group) in groups" :key="group">
        <h4>{{ group }}</h4>
        <button v-for="key in items" :key="key" type="button" :aria-pressed="op === key" @click="op = key">
          {{ birdQueries[key][0] }}<UiIcon name="next" :size="14" /></button>
      </div>
    </div>
  </section>
</template>
