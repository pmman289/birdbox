<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from "vue";
import { birdCommand } from "@birdbox/contracts/bird-command";
import type { BirdChangeReceipt } from "@birdbox/contracts/bird-history";
import type { BirdOptions, BirdQuery } from "@birdbox/contracts/bird-operations";
import { useDashboardStore } from "../dashboard/dashboard-store";
import { dispatchToast, type BirdFocus } from "../shared/events";
import UiIcon from "../shared/UiIcon.vue";
import { dateText, problem, type BirdTarget, type ControlRequest } from "./bird-client";
import type { RouteOpen } from "./export-trace";
import type { Inspection, InspectionRow } from "./fleet";
import { protocolState, sections, type BirdSection } from "./presentation";
import { useBirdOverview } from "./use-bird-overview";
import BirdProtocols from "./BirdProtocols.vue";
import BirdRoutes from "./BirdRoutes.vue";
import BirdDiagnostics from "./BirdDiagnostics.vue";
import BirdService from "./BirdService.vue";
import BirdConfig from "./BirdConfig.vue";
import BirdControlDialog from "./BirdControlDialog.vue";
import BirdFleet from "./BirdFleet.vue";
import BirdError from "./BirdError.vue";

const props = defineProps<{
  active: boolean;
  nodeId?: string;
  focusTarget?: BirdFocus;
  refreshDashboard: () => Promise<boolean>;
}>();
const emit = defineEmits<{ "update:nodeId": [nodeId: string]; focused: []; audit: []; policies: []; nodes: [nodeId?: string] }>();
const { dashboard, inventoryChanged, loading } = useDashboardStore();
const nodes = computed(() => dashboard.value?.inventory.nodes ?? []);
const section = ref<BirdSection>("protocols");
const seen = reactive(new Set<BirdSection>(["protocols"]));
const selected = ref("");
const nodeId = ref(props.nodeId || "");
const dirty = ref(false);
const routeOpen = shallowRef<RouteOpen>();
const compare = shallowRef<Inspection>();
const request = shallowRef<ControlRequest>();
const protocolPanel = ref<InstanceType<typeof BirdProtocols>>();
const diagnostics = ref<InstanceType<typeof BirdDiagnostics>>();
const locationIssue = ref("");
const manualNotice = ref("");
const lastTarget = shallowRef<BirdTarget | null>(null);
const current = computed<BirdTarget | null>(() => {
  const node = nodes.value.find(item => item.id === nodeId.value);
  const revision = dashboard.value?.inventoryRevision;
  return node && revision && Number.isSafeInteger(revision) ? { node, revision } : null;
});
const target = computed(() => current.value || (dirty.value ? lastTarget.value : null));
const active = computed(() => !!current.value && props.active && !inventoryChanged.value);
const blocked = computed(() => !active.value || loading.value);
const { live, busy, status, protocols, config, info, pending, countdown, generation, refresh } =
  useBirdOverview(() => current.value, () => active.value);
const rows = computed(() => protocols.data.value?.protocols ?? []);
const attention = computed(() => rows.value.filter(item => protocolState(item) === "attention").length);
const online = computed(() => !!status.data.value && !status.error.value && info.value.running);
const alert = computed(() => !status.error.value && info.value.router && info.value.router !== target.value?.node.routerId);

function show(id: BirdSection) {
  seen.add(id);
  section.value = id;
}
function confirmDiscard(reason: string) {
  return !dirty.value || window.confirm(reason + "将丢弃 " + (target.value?.node.name ?? "") + " 的原生配置草稿，确认继续？");
}
function choose(id: string) {
  if (id === nodeId.value) return true;
  if (!nodes.value.some(node => node.id === id) || !confirmDiscard("切换节点")) return false;
  dirty.value = false;
  selected.value = "";
  live.value = false;
  request.value = undefined;
  routeOpen.value = undefined;
  locationIssue.value = "";
  lastTarget.value = null;
  nodeId.value = id;
  emit("update:nodeId", id);
  return true;
}
function changeNode(event: Event) {
  const input = event.target as HTMLSelectElement;
  if (!choose(input.value)) input.value = nodeId.value;
}
function focus({ nodeId: id, protocol }: BirdFocus) {
  if (!nodes.value.some(node => node.id === id)) {
    locationIssue.value = "找不到指定节点，请刷新列表。";
    return;
  }
  if (!choose(id)) return;
  locationIssue.value = "";
  protocolPanel.value?.clear();
  selected.value = protocol ?? "";
  show("protocols");
}
function compareNodes(op: BirdQuery, args: BirdOptions) {
  const title = birdCommand(op, args).text + (args.page ? " · 第 " + args.page + " 页" : "");
  compare.value = { op, args, title };
  show("fleet");
}
function locate(row: InspectionRow) {
  focus({ nodeId: row.target.node.id, protocol: row.protocol });
}
function openCommand() {
  show("diagnostics");
  void nextTick(() => diagnostics.value?.openCommand());
}
function control(value: ControlRequest) {
  if (blocked.value || request.value) return;
  try {
    birdCommand(value.op, value.args);
    request.value = value;
  } catch (cause) {
    dispatchToast(problem(cause), "error");
  }
}
function readback() {
  refresh();
  void props.refreshDashboard();
}
async function committed(receipt: BirdChangeReceipt) {
  dispatchToast("配置已提交 · v" + receipt.inventoryRevision + " · 自动下发 " + receipt.deployment.nodeIds.length + " 个节点", "success");
  if (receipt.manualRules.length) {
    manualNotice.value = "版本 v" + receipt.inventoryRevision + " 已生成 " + receipt.manualRules.length + " 项系统规则待办，请核对后手动处理。";
  }
  await props.refreshDashboard();
}
function guardUnload(event: BeforeUnloadEvent) {
  if (dirty.value) { event.preventDefault(); event.returnValue = true; }
}
watch(current, value => { if (value) lastTarget.value = value; }, { immediate: true });
watch([() => props.focusTarget, () => props.active, dashboard], ([location, visible, snapshot]) => {
  if (!visible || !snapshot) return;
  if (location) { focus(location); emit("focused"); }
  if (!current.value && !dirty.value) {
    const fallback = nodes.value.find(node => node.id === snapshot.selection.nodeId) ?? nodes.value[0];
    if (!fallback) return;
    const removed = nodeId.value && !nodes.value.some(node => node.id === nodeId.value);
    choose(fallback.id);
    if (removed) locationIssue.value = "之前的节点已不可用，已切换到 " + fallback.name + "。";
  } else if (current.value && !props.nodeId) emit("update:nodeId", nodeId.value);
}, { immediate: true });
onMounted(() => window.addEventListener("beforeunload", guardUnload));
onBeforeUnmount(() => window.removeEventListener("beforeunload", guardUnload));
defineExpose({ confirmLogout: () => confirmDiscard("退出登录") });
</script>

<template>
  <div class="bo" aria-labelledby="bird-workspace-title">
    <header class="bo-top">
      <h2 id="bird-workspace-title">BIRD 运维</h2>
      <label v-if="nodes.length" class="bo-target">
        <UiIcon name="server" :size="17" />
        <select aria-label="运维节点" :value="nodeId" :disabled="loading" @change="changeNode">
          <option v-for="node in nodes" :key="node.id" :value="node.id">{{ node.name }} · {{ node.routerId }}</option>
        </select>
      </label>
      <div class="bo-actions">
        <button v-if="current" class="secondary-button" type="button" @click="openCommand"><UiIcon name="policy" :size="16" />命令输入</button>
        <button type="button" class="secondary-button" @click="emit('nodes', current?.node.id)"><UiIcon name="inventory" :size="16" />节点管理</button>
        <button type="button" class="bo-link" @click="emit('audit')">操作审计<UiIcon name="go" :size="14" /></button>
      </div>
    </header>
    <div v-if="manualNotice" class="bo-notice bo-caution" role="alert">
      <span>{{ manualNotice }}</span>
      <button type="button" class="bo-link" @click="emit('policies')">前往源地址出口<UiIcon name="go" :size="15" /></button>
      <button type="button" class="icon-button" aria-label="关闭规则提醒" @click="manualNotice = ''"><UiIcon name="close" /></button>
    </div>
    <p v-if="locationIssue" class="bo-notice bo-caution" role="alert">{{ locationIssue }}</p>
    <div v-if="!target" class="bo-box bo-blank">
      <UiIcon name="server" :size="36" />
      <p v-if="!dashboard || loading">正在载入节点…</p>
      <template v-else-if="!nodes.length">
        <h3>尚未接入 BIRD 节点</h3>
        <p>接入后可查看运行协议、查询路由、检查服务与管理配置。</p>
        <button type="button" class="primary-button" @click="emit('nodes')">前往节点管理</button>
      </template>
      <template v-else>
        <p>未取得可用的节点和库存版本，暂时无法进行运维。</p>
        <button type="button" class="secondary-button" @click="refreshDashboard()">刷新库存</button>
      </template>
    </div>
    <template v-else>
      <section class="bo-overview" aria-label="BIRD 运行概况">
        <div class="bo-vitals">
          <div class="bo-daemon">
            <span class="bo-signal" :class="{ 'is-on': online, 'is-off': !!status.error.value }"><UiIcon name="activity" :size="24" /></span>
            <div>
              <strong>{{ online ? "运行中" : status.error.value ? "状态未获取" : status.data.value ? "运行状态变化" : "读取中" }}</strong>
              <small><span class="bo-transport">{{ target.node.transport.toUpperCase() }} · </span>{{ !status.error.value && info.version ? 'BIRD ' + info.version : target.node.name }}</small>
            </div>
          </div>
          <div>
            <small>Router ID</small>
            <b>{{ !status.error.value && info.router || "—" }}</b>
          </div>
          <div class="bo-date">
            <small>进程启动 · 节点时间</small>
            <b>{{ !status.error.value && info.boot || "—" }}</b>
          </div>
          <div class="bo-date">
            <small>最近重载 · 节点时间</small>
            <b>{{ !status.error.value && info.loaded || "—" }}</b>
          </div>
          <div>
            <small>协议实例</small>
            <b v-if="protocols.data.value && !protocols.error.value">{{ rows.length }} <em v-if="attention">{{ attention }} 需关注</em></b>
            <b v-else>—</b>
          </div>
        </div>
        <div class="bo-strip">
          <span>库存 v{{ target.revision }} · {{ target.node.deploymentMode === "include" ? "Include" : "整文件" }}</span>
          <small>{{ status.data.value ? '最近读取 ' + dateText(status.data.value.checkedAt) : '等待运行数据' }}</small>
          <label class="bo-check"><input v-model="live" type="checkbox">每 10 秒刷新概况</label>
          <button type="button" class="bo-link" :disabled="busy || !active" @click="refresh">
            <UiIcon name="refresh" :size="15" :class="{ 'bo-spin': busy }" />{{ busy ? "正在刷新" : "刷新概况" }}
          </button>
        </div>
      </section>
      <div v-if="!current || inventoryChanged" class="bo-notice bo-caution" role="alert">
        <span>{{ current ? "库存版本已变化，请刷新。" : "原节点已不在库存中，已保留草稿供复制。" }}</span>
        <button type="button" class="bo-link" @click="refreshDashboard()">刷新库存</button>
      </div>
      <div v-if="alert" class="bo-notice bo-caution" role="alert">当前运行的 Router ID 与库存 {{ target.node.routerId }} 不一致，请核对实例和受管配置。</div>
      <BirdError v-if="status.error.value" :message="status.error.value" :retry="status.refresh" :busy="status.loading.value">
        <button type="button" class="bo-link" @click="show('service')">检查服务</button>
      </BirdError>
      <div v-if="pending" class="bo-notice bo-caution" role="status">
        <UiIcon name="clock" :size="18" />
        <span v-if="config.error.value">上次读取时配置等待确认，当前状态未获取。请立即核对。</span>
        <span v-else>配置正在等待确认{{ countdown === null ? '' : countdown > 0 ? '，预计 ' + countdown + ' 秒后自动撤销' : '，正在核对撤销状态' }}。请检查邻居和关键路由。</span>
        <button type="button" class="bo-link" @click="show('service')">核对重载状态</button>
      </div>
      <nav class="bo-sections" aria-label="BIRD 运维功能">
        <button v-for="[id, label, icon] in sections" :key="id" type="button"
          :aria-current="id === section ? 'page' : undefined" @click="show(id)">
          <UiIcon :name="icon" :size="17" />{{ label }}
          <i v-if="id === 'config' && dirty" title="有未发布草稿"></i>
        </button>
      </nav>
      <div v-show="section !== 'fleet'" :key="target.node.id" class="bo-body">
        <datalist id="bo-protocols"><option v-for="item in rows" :key="item.name" :value="item.name">{{ item.type }}</option></datalist>
        <BirdProtocols v-show="section === 'protocols'" ref="protocolPanel" v-model:selected="selected"
          :data="protocols.data.value" :loading="protocols.loading.value" :error="protocols.error.value" :blocked="blocked"
          @refresh="protocols.refresh" @control="control" @service="show('service')"
          @trace="peer => { routeOpen = { kind: 'trace', peer }; show('routes'); }"
          @routes="args => { routeOpen = { kind: 'query', args }; show('routes'); }" />
        <BirdRoutes v-if="seen.has('routes')" v-show="section === 'routes'" :target="target" :protocols="rows" :open="routeOpen"
          :active="active && section === 'routes'" @opened="routeOpen = undefined" @fleet="args => compareNodes('routes', args)" />
        <BirdDiagnostics v-if="seen.has('diagnostics')" v-show="section === 'diagnostics'" ref="diagnostics"
          :target="target" :protocols="rows" :blocked="blocked" @control="control" @fleet="compareNodes" />
        <BirdService v-if="seen.has('service')" v-show="section === 'service'" :target="target"
          :active="active && section === 'service'" :config="config.data.value" :config-error="config.error.value" :busy="config.loading.value"
          :blocked="blocked" :pending="pending" :generation="generation" @refresh="config.refresh" @config="show('config')" @control="control" />
        <BirdConfig v-if="seen.has('config') || seen.has('history')" v-show="section === 'config' || section === 'history'"
          :target="target" :nodes="nodes" :active="active && (section === 'config' || section === 'history')" :history="section === 'history'"
          :blocked="blocked" :pending="pending" @dirty="dirty = $event" @committed="committed" @audit="emit('audit')"
          @config="show('config')" @history="show('history')" @service="show('service')" />
        <BirdControlDialog v-if="request" :target="target" :request="request" :blocked="blocked"
          @close="request = undefined" @changed="readback" @service="show('service')" @audit="emit('audit')" />
      </div>
      <BirdFleet v-if="seen.has('fleet')" v-show="section === 'fleet'" :active="active && section === 'fleet'"
        :nodes="nodes" :revision="target.revision" :open="compare" @opened="compare = undefined" @locate="locate" />
    </template>
  </div>
</template>

<style src="./operations.css"></style>
