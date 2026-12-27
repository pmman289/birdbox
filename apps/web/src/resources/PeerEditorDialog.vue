<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import NullableNumberInput from "../shared/NullableNumberInput.vue";
import FormHeader from "../shared/FormHeader.vue";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from "vue";

import type { PeerMutationRequest, PeerMutationResponse } from "@birdbox/contracts/api";
import type { Peer } from "@birdbox/contracts/inventory";

import { loadDashboard, useDashboardStore } from "../dashboard/dashboard-store";
import InventoryConflict from "./InventoryConflict.vue";
import { peerDeploymentImpact } from "./node-editor-review";
import { useInventoryReview } from "./use-inventory-review";
import { api, ApiError } from "../shared/api-client";
import { deploymentSummary } from "../shared/deployment";
import { dispatchToast } from "../shared/events";
import { clearFormValidation, presentFormError, validateForm } from "../shared/form-validation";

const dialog = ref<HTMLDialogElement | null>(null);
const applyDialog = ref<HTMLDialogElement | null>(null);
const approval = shallowRef<{
  impact: NonNullable<ReturnType<typeof peerDeploymentImpact>>;
  body: string;
} | null>(null);
const form = ref<HTMLFormElement | null>(null);
const editingId = ref<string | null>(null);
let candidateId: string | undefined;
const nodeId = ref("");
const pending = ref(false);
const draft = reactive<Omit<PeerMutationRequest, "asn"> & { asn: number | null }>({ name: "", address: "", asn: null, port: 179 });
const { dashboard } = useDashboardStore();
const review = useInventoryReview(inventory => inventory.peers);
const { conflict } = review;
const editing = computed(() => editingId.value !== null);
const nodes = computed(() => dashboard.value?.inventory.nodes ?? []);
const dependentSessions = computed(() => !editingId.value ? [] : dashboard.value?.inventory.sessions.filter(
  item => item.peerId === editingId.value && item.nodeId === nodeId.value,
) ?? []);

function inspectSession() {
  const peer = dashboard.value?.inventory.peers.find(item => item.id === editingId.value && item.nodeId === nodeId.value);
  if (!peer || pending.value || conflict.value) return;
  if ((peer.name !== draft.name || peer.address !== draft.address || peer.asn !== draft.asn || peer.port !== draft.port)
    && !window.confirm("离开后会丢弃未保存的 Peer 修改，继续查看会话？")) return;
  close();
  window.dispatchEvent(new CustomEvent("birdbox:workspace-session-open", {
    detail: { nodeId: peer.nodeId, peerId: peer.id },
  }));
}

const fieldMappings = [
  [/所属节点|不存在的节点/, "peerEditorNodeId"],
  [/Peer.*名称/, "peerEditorName"],
  [/Peer.*地址/, "peerEditorAddress"],
  [/Peer.*ASN/, "peerEditorAsn"],
  [/BGP 端口|Peer.*端口/, "peerEditorPort"],
] as const;

function open(peer: Peer | null): void {
  if (pending.value || approval.value) return;
  const selectedNodeId = peer?.nodeId ?? dashboard.value?.node?.id ?? nodes.value[0]?.id ?? "";
  if (!selectedNodeId) {
    dispatchToast("请先添加受管节点", "error");
    return;
  }
  review.begin(peer);
  candidateId = peer ? undefined : "peer_" + Array.from(crypto.getRandomValues(new Uint8Array(12)),
    value => value.toString(16).padStart(2, "0")).join("");
  editingId.value = peer?.id ?? null;
  nodeId.value = selectedNodeId;
  Object.assign(draft, { name: peer?.name ?? "", address: peer?.address ?? "", asn: peer?.asn ?? null, port: peer?.port ?? 179 });
  if (form.value) clearFormValidation(form.value);
  showDialog(dialog.value);
  void nextTick(() => document.querySelector<HTMLInputElement>("#peerEditorName")?.focus());
}

function close(): void {
  if (pending.value || approval.value) return;
  closeDialog(dialog.value, () => { conflict.value = null; });
}

function resolveConflict(useSaved: boolean): void {
  review.accept(useSaved, open, id => {
    if (id) {
      editingId.value = id;
      nodeId.value = dashboard.value?.inventory.peers.find(item => item.id === id)?.nodeId ?? nodeId.value;
    }
    if (form.value) clearFormValidation(form.value);
  });
}

async function refreshAfterWrite(message: string, peerId?: string): Promise<void> {
  closeDialog(dialog.value);
  try {
    await loadDashboard(nodeId.value, peerId);
    dispatchToast(message, "success");
  } catch {
    dispatchToast(message + "。列表刷新失败，请刷新页面核对。", "error");
  }
}

function cancelApply(): void {
  closeDialog(applyDialog.value, () => { approval.value = null; });
}

async function save(confirmed: boolean): Promise<void> {
  if (pending.value || conflict.value || confirmed !== !!approval.value || !form.value
    || !validateForm(form.value) || draft.asn === null) return;
  const id = editingId.value;
  const snapshot = dashboard.value;
  const revision = review.revision.value;
  const peer = snapshot?.inventory.peers.find(item => item.id === id && item.nodeId === nodeId.value);
  if ((id && !peer) || revision == null || snapshot?.inventoryRevision !== revision) {
    cancelApply();
    review.recordConflict(new ApiError("Peer 库存已变化", { code: "STATE_CONFLICT" }));
    return;
  }
  const payload = { ...draft, asn: draft.asn, candidateId: id ? undefined : candidateId, inventoryRevision: revision ?? undefined };
  const body = JSON.stringify(payload);
  const impact = snapshot && peer ? peerDeploymentImpact(snapshot.inventory, peer, payload) : null;
  if (approval.value) {
    // Send only the values reviewed for this Peer and inventory revision.
    const matches = approval.value.body === body && approval.value.impact.peerId === impact?.peerId;
    cancelApply();
    if (!matches) {
      dispatchToast("Peer 参数已变化，请重新核对后保存", "error");
      return;
    }
  } else if (impact) {
    approval.value = { impact, body };
    await nextTick();
    if (approval.value) showDialog(applyDialog.value);
    return;
  }
  pending.value = true;
  try {
    const result = await api<PeerMutationResponse>(id ? `/api/peers/${encodeURIComponent(id)}` : `/api/nodes/${encodeURIComponent(nodeId.value)}/peers`, {
      method: id ? "PUT" : "POST",
      body,
    });
    await refreshAfterWrite(id ? `Peer 已更新，${result.deployment ? deploymentSummary(result.deployment) : "配置已同步"}` : "Peer 已添加", result.peer.id);
  } catch (error) {
    review.recordConflict(error, candidateId);
    if (error instanceof ApiError && (error.committed || error.unknownOutcome)) {
      dispatchToast(error.committed ? error.message : "Peer 写入结果未确认，请加载最新版本并核对后再操作", "error");
      return;
    }
    presentFormError(form.value, error, fieldMappings);
  } finally {
    pending.value = false;
  }
}

async function remove(): Promise<void> {
  if (pending.value || conflict.value || approval.value || review.revision.value == null || dependentSessions.value.length) return;
  const peer = dashboard.value?.inventory.peers.find((item) => item.id === editingId.value);
  if (!peer || !window.confirm(`删除 Peer ${peer.name}？`)) return;
  pending.value = true;
  try {
    await api(`/api/peers/${encodeURIComponent(peer.id)}`, {
      method: "DELETE", body: JSON.stringify({ inventoryRevision: review.revision.value ?? undefined }),
    });
    await refreshAfterWrite("Peer 已删除");
  } catch (error) {
    review.recordConflict(error);
    dispatchToast(error instanceof ApiError && error.unknownOutcome ? "Peer 删除结果未确认，请加载最新版本并核对"
      : error instanceof Error ? error.message : "Peer 删除失败", "error");
  } finally {
    pending.value = false;
  }
}

function handleCreate(event: CustomEvent<{ kind: string }>): void {
  if (event.detail.kind === "peers") open(null);
}

function handleEdit(event: CustomEvent<{ kind: string; id: string }>): void {
  if (event.detail.kind !== "peers") return;
  const peer = dashboard.value?.inventory.peers.find((item) => item.id === event.detail.id) ?? null;
  if (peer) open(peer);
}

onMounted(() => {
  window.addEventListener("birdbox:resource-create", handleCreate);
  window.addEventListener("birdbox:resource-edit", handleEdit);
});
onBeforeUnmount(() => {
  cancelApply();
  window.removeEventListener("birdbox:resource-create", handleCreate);
  window.removeEventListener("birdbox:resource-edit", handleEdit);
});
</script>

<template>
  <dialog id="peerDialog" ref="dialog" class="editor-dialog form-dialog peer-form-dialog" aria-labelledby="peerDialogTitle" @cancel.prevent="close">
    <form id="peerForm" ref="form" novalidate :aria-busy="pending" @submit.prevent="save(false)">
      <FormHeader title-id="peerDialogTitle" icon="globe" :title="editing ? '编辑外部 Peer' : '添加外部 Peer'" :busy="pending" @close="close">
        指定本地节点和远端 BGP 邻居
      </FormHeader>
      <div class="form-body">
        <div class="dialog-grid" :inert="pending">
          <div id="peerNodeField" class="field"><label for="peerEditorNodeId">所属节点</label><select id="peerEditorNodeId" v-model="nodeId" required :disabled="editing"><option v-for="node in nodes" :key="node.id" :value="node.id">{{ node.name }}</option></select></div>
          <div class="field"><label for="peerEditorName">Peer 名称</label><input id="peerEditorName" v-model.trim="draft.name" maxlength="80" required></div>
          <div class="field full-width"><label for="peerEditorAddress">邻居地址</label><input id="peerEditorAddress" v-model.trim="draft.address" placeholder="IPv4 或 IPv6 地址" required></div>
          <div class="peer-numbers full-width">
            <div class="field"><label for="peerEditorAsn">远端 ASN</label><NullableNumberInput id="peerEditorAsn" v-model="draft.asn" min="1" max="4294967295" placeholder="例如 64513" required /></div>
            <div class="field"><label for="peerEditorPort">BGP 端口</label><input id="peerEditorPort" v-model.number="draft.port" type="number" inputmode="numeric" min="1" max="65535" required></div>
          </div>
        </div>
        <section v-if="dependentSessions.length" id="peerDeleteBlock" class="protocol-notice">
          <p>此 Peer 仍被会话引用，须先移除会话才能删除。停用的会话也保留引用。</p>
          <button v-for="session in dependentSessions" :key="session.id" type="button" class="secondary-button"
            :disabled="pending || !!conflict" @click="inspectSession">查看会话 {{ session.protocolName }}{{ session.enabled ? '' : '（已停用）' }}</button>
        </section>
        <InventoryConflict v-if="conflict" direct-edit :conflict="conflict" @compare="review.compare" @accept="resolveConflict" />
      </div>
      <div class="dialog-actions form-footer">
        <button v-if="editing" id="deletePeerButton" class="text-danger-button" type="button"
          :aria-describedby="dependentSessions.length ? 'peerDeleteBlock' : undefined"
          :disabled="pending || !!conflict || review.revision.value == null || !!dependentSessions.length" @click="remove">删除 Peer</button>
        <button class="secondary-button" type="button" data-close="peerDialog" :disabled="pending" @click="close">取消</button>
        <button id="savePeerButton" class="primary-button" type="submit" :disabled="pending || !!conflict || review.revision.value == null">{{ pending ? (editing ? "正在更新 Peer" : "正在添加 Peer") : "保存 Peer" }}</button>
      </div>
    </form>
  </dialog>
  <dialog id="peerApplyDialog" ref="applyDialog" class="editor-dialog form-dialog peer-form-dialog"
    aria-labelledby="peerApplyTitle" @cancel.prevent="cancelApply">
    <template v-if="approval">
      <FormHeader title-id="peerApplyTitle" icon="globe" title="确认下发 Peer 变更" @close="cancelApply">
        {{ approval.impact.peerName }} · {{ approval.impact.protocolName }}
      </FormHeader>
      <div class="form-body peer-impact">
        <strong>节点 {{ approval.impact.nodeName }}（{{ approval.impact.nodeId }}）</strong>
        <p>保存后将预检并向该节点下发 BGP 配置。{{ approval.impact.enabled ? "变更邻居参数可能中断当前会话。" : "该会话当前已停用，启用后将使用新参数。" }}</p>
        <dl>
          <template v-for="(endpoint, index) in [approval.impact.before, approval.impact.after]" :key="index">
            <dt>{{ index === 0 ? "当前" : "变更后" }}</dt>
            <dd><strong>{{ endpoint.address }}</strong><br>AS{{ endpoint.asn }} · 端口 {{ endpoint.port }}</dd>
          </template>
        </dl>
      </div>
      <div class="dialog-actions form-footer">
        <button class="secondary-button" type="button" autofocus @click="cancelApply">取消</button>
        <button class="primary-button" type="button" @click="save(true)">保存并应用</button>
      </div>
    </template>
  </dialog>
</template>

<style scoped>
.peer-impact { overflow-wrap: anywhere; line-height: 1.6; }
.peer-impact p { margin: 6px 0 16px; color: var(--muted); }
.peer-impact dl {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 12px 16px;
  margin: 0;
  padding: 14px;
  background: var(--surface-soft);
  border: 1px solid var(--line);
  border-radius: 10px;
}
.peer-impact dt { color: var(--muted); }
.peer-impact dd { margin: 0; font-variant-numeric: tabular-nums; }
.peer-impact dd:last-child strong { color: var(--accent); }
</style>
