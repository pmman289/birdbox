<script setup lang="ts">
import { closeDialog, isDialogActive, showDialog } from "../shared/dialog-motion";
import ConfigDiff from "../shared/ConfigDiff.vue";
import FormHeader from "../shared/FormHeader.vue";
import { useTableCatalog } from "./table-catalog";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type { ChannelPolicy, PipeProtocol } from "@birdbox/contracts/inventory";
import type { PipePreviewResponse } from "@birdbox/contracts/api";
import { resourceScopeContains } from "@birdbox/contracts/resource-scope";
import { loadDashboard, useDashboardStore } from "../dashboard/dashboard-store";
import { api } from "../shared/api-client";
import { dispatchToast, type ResourceEditKind } from "../shared/events";
import InventoryConflict from "./InventoryConflict.vue";
import { assertReviewedResource } from "./editor-recovery";
import { useInventoryReview } from "./use-inventory-review";
import PolicyEditor from "../sessions/PolicyEditor.vue";
const { dashboard } = useDashboardStore();
const review = useInventoryReview(inventory => inventory.pipeProtocols);
const { conflict, revision } = review;
const dialog = ref<HTMLDialogElement>();
const pending = ref(false), previewPending = ref(false), error = ref("");
const preview = ref<PipePreviewResponse | null>(null);
const editingId = ref<string | null>(null), scopeAll = ref(false);
const nodes = computed(() => dashboard.value?.inventory.nodes ?? []);
const policy = (action: "all" | "none"): ChannelPolicy => ({ mode: "form", steps: [], filterId: null, inlineFilterSource: null, formAction: action });
const draft = reactive<Omit<PipeProtocol, "id">>({ label: "", name: "birdbox_pipe", nodeIds: [], family: "ipv4", table: { name: "master4", source: "existing" }, peerTable: { name: "", source: "managed" }, importPolicy: policy("none"), exportPolicy: policy("all"), enabled: true });
const targetIds = computed(() => scopeAll.value ? nodes.value.map(n => n.id) : draft.nodeIds ?? []);
const functions = computed(() => dashboard.value?.inventory.functions.filter(f => f.enabled && resourceScopeContains(f, { nodeIds: scopeAll.value ? null : draft.nodeIds })) ?? []);
const filters = computed(() => dashboard.value?.inventory.filters.filter(f => f.enabled && resourceScopeContains(f, { nodeIds: scopeAll.value ? null : draft.nodeIds })) ?? []);
const nodeSearch = ref("");
const visibleNodes = computed(() => nodes.value.filter(n => `${n.name} ${n.id} ${n.routerId}`.toLocaleLowerCase().includes(nodeSearch.value.toLocaleLowerCase())));
const { suggestions, notice: tableNotice, load: loadTables, clear: clearTables } = useTableCatalog(() => targetIds.value);
const savedIds = ref<string[]>([]);
const impact = computed(() => preview.value
  ? preview.value.configs.map(item => item.nodeId)
  : [...new Set([...savedIds.value, ...targetIds.value])]);

function rememberScope(resource?: PipeProtocol | null) {
  savedIds.value = resource ? [...resource.nodeIds ?? nodes.value.map(node => node.id)] : [];
}

const body = (): Omit<PipeProtocol, "id"> => ({ ...(JSON.parse(JSON.stringify(draft)) as Omit<PipeProtocol, "id">), nodeIds: scopeAll.value ? null : [...draft.nodeIds ?? []] });
const signature = computed(() => JSON.stringify([draft, scopeAll.value]));
let savedSignature = "", generation = 0, controller: AbortController | null = null;
const sameConfig = (item: PipePreviewResponse["configs"][number]) => item.added === 0 && item.removed === 0
  || !item.diff || item.diff === "无配置变化";
const inventoryOnly = computed(() => preview.value?.valid && preview.value.configs.every(sameConfig));
const unchanged = computed(() => inventoryOnly.value && (preview.value?.resourceChanged === false ||
  (preview.value?.resourceChanged == null && !!editingId.value && signature.value === savedSignature)));
const saveLabel = computed(() => unchanged.value ? "无待保存变更" : inventoryOnly.value ? "仅保存 Pipe 信息" : "保存并应用");
function invalidate() { generation++; controller?.abort(); controller = null; previewPending.value = false; preview.value = null; }
watch(scopeAll, value => { if (!value && draft.nodeIds === null) draft.nodeIds = []; });
watch(signature, invalidate, { flush: "sync" });
function close() {
  if (pending.value) return;
  if (signature.value !== savedSignature && !window.confirm("放弃尚未保存的 Pipe 修改？")) return;
  controller?.abort();
  closeDialog(dialog.value, () => { clearTables(); invalidate(); });
}
async function open(resource?: PipeProtocol) {
  if (pending.value) return;
  review.begin(resource);
  rememberScope(resource);
  invalidate(); editingId.value = resource?.id ?? null;
  Object.assign(draft, resource ? (({ id: _id, ...rest }) => rest)(structuredClone(resource)) : { label: "", name: "birdbox_pipe", nodeIds: [dashboard.value?.node?.id ?? nodes.value[0]?.id].filter(Boolean), family: "ipv4", table: { name: "master4", source: "existing" }, peerTable: { name: "", source: "managed" }, importPolicy: policy("none"), exportPolicy: policy("all"), enabled: true });
  scopeAll.value = resource?.nodeIds === null;
  savedSignature = signature.value; error.value = ""; clearTables(); nodeSearch.value = "";
  dialog.value?.querySelectorAll("details[open]").forEach(element => element.removeAttribute("open"));
  showDialog(dialog.value);
  await nextTick(); dialog.value?.querySelector(".pipe-content")?.scrollTo({ top: 0 });
  if (isDialogActive(dialog.value)) void loadTables();
}
function changeFamily() { if (["master4", "master6"].includes(draft.table.name)) draft.table.name = draft.family === "ipv4" ? "master4" : "master6"; }
function validate() {
  if (!draft.label.trim() || !draft.name.trim() || !draft.peerTable.name.trim() || !draft.table.name.trim()) throw new Error("请填写显示名称、协议名称和两侧路由表");
  if (!targetIds.value.length) throw new Error("请至少选择一个下发节点");
}
function resolveConflict(saved: boolean) {
  const latest = conflict.value?.latest;
  review.accept(saved, open, id => {
    rememberScope(latest);
    editingId.value = id;
    invalidate();
    error.value = "";
    void inspect();
  });
}
async function inspect() {
  if (conflict.value || pending.value) return;
  invalidate(); const request = generation; controller = new AbortController(); const signal = controller.signal;
  error.value = "";
  try {
    validate(); previewPending.value = true;
    const result = await api<PipePreviewResponse>("/api/pipes/preview", { method: "POST", body: JSON.stringify({ ...body(), inventoryRevision: revision.value, ...(editingId.value ? { id: editingId.value } : {}) }), signal, timeoutMs: 120_000, mutationWait: false });
    if (request === generation && !signal.aborted) {
      assertReviewedResource(result, editingId.value, revision.value, impact.value, scopeAll.value ? null : draft.nodeIds);
      preview.value = result; await nextTick();
      const content = dialog.value?.querySelector<HTMLElement>(".pipe-content"), panel = dialog.value?.querySelector<HTMLElement>("#pipePreview");
      if (content && panel) content.scrollTop += panel.getBoundingClientRect().top - content.getBoundingClientRect().top;
    }
  } catch (e) {
    if (request === generation && !signal.aborted) {
      error.value = e instanceof Error ? e.message : "预检失败";
      review.recordConflict(e);
    }
  }
  finally { if (request === generation) previewPending.value = false; }
}
async function mutate(remove = false) {
  if (pending.value || previewPending.value || conflict.value) return;
  try { if (!remove) validate(); } catch (e) { error.value = (e as Error).message; return; }
  if (remove && !window.confirm(`删除此 Pipe 并应用到已保存范围内的 ${savedIds.value.length} 个节点？最后一个管理引用删除后，相关表声明也会移除。`)) return;
  const reviewed = preview.value;
  if (!remove && (!reviewed?.valid || unchanged.value)) return;
  const onlyInfo = inventoryOnly.value;
  const payload = remove || !reviewed
    ? { inventoryRevision: revision.value }
    : { ...reviewed.resource, mode: "apply", previewId: reviewed.previewId, candidateHash: reviewed.candidateHash, inventoryRevision: reviewed.inventoryRevision };
  invalidate();
  pending.value = true;
  error.value = "";
  try {
    await api(editingId.value ? `/api/pipes/${encodeURIComponent(editingId.value)}` : "/api/pipes", {
      method: remove ? "DELETE" : editingId.value ? "PUT" : "POST", body: JSON.stringify(payload),
    });
    savedSignature = signature.value; closeDialog(dialog.value, clearTables);
    dispatchToast(remove ? "Pipe 已删除并应用" : onlyInfo ? "Pipe 信息已保存，节点无需更新" : "Pipe 已保存并应用", "success");
    try { await loadDashboard(dashboard.value?.node?.id ?? null, dashboard.value?.selectedPeer?.id ?? null); }
    catch { dispatchToast("操作已成功，请刷新资源列表", "error"); }
  } catch (e) {
    error.value = e instanceof Error ? e.message : "操作失败，编辑内容已保留";
    review.recordConflict(e, reviewed?.resource.id);
  }
  finally { pending.value = false; }
}
function create(e: CustomEvent<{ kind: ResourceEditKind }>) { if (e.detail.kind === "pipes") void open(); }
function edit(e: CustomEvent<{ kind: ResourceEditKind; id: string }>) { if (e.detail.kind === "pipes") { const resource = dashboard.value?.inventory.pipeProtocols?.find(p => p.id === e.detail.id); if (resource) void open(resource); } }
onMounted(() => { window.addEventListener("birdbox:resource-create", create); window.addEventListener("birdbox:resource-edit", edit); });
onBeforeUnmount(() => { clearTables(); invalidate(); window.removeEventListener("birdbox:resource-create", create); window.removeEventListener("birdbox:resource-edit", edit); });
const summary = (p: ChannelPolicy) => p.mode === "custom" ? "自定义 Filter" : p.mode === "combined" ? "Function 组合策略" : p.formAction === "all" ? "允许全部" : "禁止全部";
</script>
<template>
  <dialog id="pipeDialog" ref="dialog" class="editor-dialog form-dialog pipe-dialog protocol-editor" aria-labelledby="pipeTitle" @cancel.prevent="close">
    <FormHeader title-id="pipeTitle" icon="transfer" :title="editingId ? '编辑 Pipe' : '添加 Pipe'" close-label="关闭 Pipe 编辑器" :busy="pending" @close="close">
      选择下发节点和两侧路由表，分别设置传递方向。
    </FormHeader>
    <form @submit.prevent="inspect">
      <div class="form-body pipe-content">
        <InventoryConflict v-if="conflict" :conflict="conflict" @compare="review.compare" @accept="resolveConflict" />
        <fieldset :disabled="pending || !!conflict" class="pipe-fields">
          <section class="protocol-section" aria-labelledby="pipeBasicsTitle">
            <div class="protocol-section-title"><span>1</span><div><h3 id="pipeBasicsTitle">基本信息</h3><p>每条 Pipe 对应一个地址族。</p></div></div>
            <div class="dialog-grid"><label class="protocol-form-field">显示名称<input id="pipeLabel" v-model="draft.label" required></label><label class="protocol-form-field">协议名称<input id="pipeName" v-model="draft.name" required pattern="[A-Za-z_][A-Za-z0-9_]*"></label><label class="protocol-form-field">地址族<select id="pipeFamily" v-model="draft.family" @change="changeFamily"><option value="ipv4">IPv4</option><option value="ipv6">IPv6</option></select></label></div>
            <label class="toggle-row" for="pipeEnabled"><span><strong>启用协议</strong><small>{{ draft.enabled ? '应用后在两侧表间传递路由' : '保留配置与管理表，停用协议' }}</small></span><input id="pipeEnabled" v-model="draft.enabled" type="checkbox"><i aria-hidden="true"></i></label>
          </section>
          <section class="protocol-section" aria-labelledby="pipeNodesTitle">
            <div class="protocol-section-title"><span>2</span><div><h3 id="pipeNodesTitle">下发节点</h3><p>两侧路由表与策略需要在所选节点上可用。</p></div><span class="protocol-count">已选 {{ targetIds.length }} 个</span></div>
            <label class="protocol-form-field protocol-source-field">节点范围<select id="pipeScope" v-model="scopeAll"><option :value="false">指定节点</option><option :value="true">所有节点（含后续新增）</option></select></label>
            <div v-if="!scopeAll" class="policy-scope-selector"><div class="policy-scope-toolbar"><input v-model="nodeSearch" type="search" placeholder="搜索节点" aria-label="搜索 Pipe 下发节点"><span><button class="secondary-button compact-command" type="button" @click="draft.nodeIds = nodes.map(n => n.id)">全选</button><button class="secondary-button compact-command" type="button" @click="draft.nodeIds = []">清空</button></span></div>
              <div class="pipe-node-list"><label v-for="node in visibleNodes" :key="node.id" class="protocol-checkbox pipe-node-option"><input v-model="draft.nodeIds" type="checkbox" :value="node.id"><span><strong>{{ node.name }}</strong><small>{{ node.routerId || node.id }}</small></span></label><p v-if="!visibleNodes.length" class="protocol-help">没有匹配的节点</p></div>
            </div>
          </section>
          <section class="protocol-section" aria-labelledby="pipeTablesTitle">
            <div class="protocol-section-title"><span>3</span><div><h3 id="pipeTablesTitle">路由表与传递方向</h3><p>默认允许主表到对端表，反向默认禁止。</p></div></div>
            <div class="pipe-tables"><section v-for="(side, i) in [draft.table, draft.peerTable]" :key="i"><h4>{{ i === 0 ? '主表' : '对端表' }}</h4><label class="protocol-form-field">表来源<select v-model="side.source" :aria-label="`${i === 0 ? '主表' : '对端表'}来源`"><option value="existing">引用已有表</option><option value="managed">由 Birdbox 创建</option></select></label><label class="protocol-form-field">表名<input v-model="side.name" :id="i === 0 ? 'pipeTable' : 'pipePeerTable'" :list="side.source === 'existing' ? 'pipeKnownTables' : undefined" required placeholder="选择或手动输入表名"></label><p class="protocol-help">{{ side.source === 'managed' ? '由 Birdbox 创建并维护；停用协议时保留表。' : '支持手动输入，由节点预检确认表是否可用。' }}</p></section></div>
            <p v-if="tableNotice" role="status" class="protocol-help">{{ tableNotice }}</p>
            <datalist id="pipeKnownTables"><option v-for="name in suggestions[draft.family]" :key="name" :value="name" /></datalist>
            <details class="pipe-policy protocol-disclosure"><summary><span>主表 → 对端表（Export）</span><span class="protocol-policy-summary">{{ summary(draft.exportPolicy) }}</span></summary><p class="protocol-help">{{ draft.table.name || '主表' }} → {{ draft.peerTable.name || '对端表' }}</p><PolicyEditor :family="draft.family" direction="export" :policy="draft.exportPolicy" :export-define-id="null" :functions="functions" :filters="filters" :defines="[]" :disabled="pending" :show-policy-action="false" :allow-export-cidr="false" @update:policy="draft.exportPolicy = $event" /></details>
            <details class="pipe-policy protocol-disclosure"><summary><span>对端表 → 主表（Import）</span><span class="protocol-policy-summary">{{ summary(draft.importPolicy) }}</span></summary><p class="protocol-help">{{ draft.peerTable.name || '对端表' }} → {{ draft.table.name || '主表' }}</p><PolicyEditor :family="draft.family" direction="import" :policy="draft.importPolicy" :export-define-id="null" :functions="functions" :filters="filters" :defines="[]" :disabled="pending" :show-policy-action="false" :allow-export-cidr="false" @update:policy="draft.importPolicy = $event" /></details>
          </section>
        </fieldset>
        <p v-if="error" role="alert" class="protocol-notice protocol-error">{{ error }}</p>
        <section v-if="preview" id="pipePreview" class="protocol-preview" aria-live="polite">
          <h3>{{ !preview.valid ? '预检未通过 · 请修正后重试' : unchanged ? '预检通过 · 表单和配置均未变化' : inventoryOnly ? '预检通过 · 仅保存 Pipe 信息，节点无需更新' : '预检通过 · 请核对变更后保存' }}</h3>
          <article v-for="item in preview.configs" :key="item.nodeId">
            <h4>
              {{ nodes.find(node => node.id === item.nodeId)?.name ?? item.nodeId }} ·
              {{ sameConfig(item) ? '不更新' : !targetIds.includes(item.nodeId) ? '移除原配置' : savedIds.includes(item.nodeId) ? '更新' : '新增' }} ·
              {{ item.validation.ok ? '通过' : '失败' }}
            </h4>
            <p v-if="!item.validation.ok" role="alert" class="protocol-error">{{ item.validation.stderr || item.validation.stdout }}</p>
            <details open><summary>配置差异<span v-if="item.added != null && item.removed != null"> · +{{ item.added }} / −{{ item.removed }} 行</span></summary><ConfigDiff :config="item.config" :diff="item.diff || '该节点配置未变化'" /></details>
            <details><summary>完整候选配置</summary><pre>{{ item.config }}</pre></details>
            <details v-if="item.validation.stdout || item.validation.stderr">
              <summary>预检输出</summary><pre>{{ item.validation.stdout }}{{ item.validation.stderr }}</pre>
            </details>
          </article>
        </section>
      </div>
      <footer class="dialog-actions form-footer pipe-actions protocol-editor-actions">
        <button v-if="editingId" type="button" class="text-danger-button" :disabled="pending || !!conflict" @click="mutate(true)">删除 Pipe</button>
        <span class="protocol-save-hint">
          {{ pending ? '正在保存，请稍候' : inventoryOnly ? '无需下发或重载 BIRD' : `影响 ${impact.length} 个节点 · ${preview?.valid ? '请核对配置差异' : '请先预检'}` }}
        </span>
        <button type="button" class="secondary-button" :disabled="pending" @click="close">取消</button>
        <button type="submit" :class="preview?.valid ? 'secondary-button' : 'primary-button'"
          :disabled="pending || previewPending || !!conflict">{{ previewPending ? '预检中…' : preview?.valid ? '重新预检' : '预检配置' }}</button>
        <button type="button" class="primary-button" :disabled="unchanged || !preview?.valid || pending || previewPending || !!conflict"
          @click="mutate()">{{ pending ? '正在保存…' : saveLabel }}</button>
      </footer>
    </form>
  </dialog>
</template>
<style scoped>
.pipe-fields { border: 0; margin: 0; padding: 0; min-width: 0; display: grid; gap: 16px; }
.pipe-node-list { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 10px; max-height: 220px; overflow: auto; }
.pipe-node-option { min-height: 52px; padding: 10px; border: 1px solid var(--line); border-radius: 5px; background: var(--surface); }
.pipe-node-option:has(input:checked) { border-color: var(--accent); background: var(--accent-soft); }
.pipe-node-option span { display: grid; gap: 4px; min-width: 0; }
.pipe-node-option strong { font-size: 12px; overflow-wrap: anywhere; }
.pipe-node-option small { color: var(--muted); font: 10px ui-monospace, monospace; overflow-wrap: anywhere; }
.pipe-tables { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-top: 16px; }
.pipe-tables section { padding: 16px; min-width: 0; background: var(--surface-soft); border: 1px solid var(--line); border-radius: 6px; display: grid; gap: 12px; }
.pipe-tables h4 { margin: 0; font-size: 13px; }
.pipe-tables p { margin: 0; }
.pipe-policy { margin-top: 12px; }
pre { max-width: 100%; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 600px) {
  .pipe-tables, .pipe-dialog .dialog-grid, .pipe-node-list { grid-template-columns: minmax(0, 1fr); }
  .pipe-tables { gap: 10px; }
}
</style>
