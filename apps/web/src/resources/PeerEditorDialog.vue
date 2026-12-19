<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from "vue";

import type { PeerMutationRequest, PeerMutationResponse } from "@birdbox/contracts/api";
import type { Peer } from "@birdbox/contracts/inventory";

import { loadDashboard, useDashboardStore } from "../dashboard/dashboard-store";
import InventoryConflict from "./InventoryConflict.vue";
import { useInventoryReview } from "./use-inventory-review";
import { api, ApiError } from "../shared/api-client";
import { deploymentSummary } from "../shared/deployment";
import { dispatchToast } from "../shared/events";
import { clearFormValidation, presentFormError, validateForm } from "../shared/form-validation";

const dialog = ref<HTMLDialogElement | null>(null);
const form = ref<HTMLFormElement | null>(null);
const editingId = ref<string | null>(null);
const nodeId = ref("");
const pending = ref(false);
const draft = reactive<PeerMutationRequest>({ name: "", address: "", asn: 0, port: 179 });
const { dashboard } = useDashboardStore();
const review = useInventoryReview(inventory => inventory.peers);
const { conflict } = review;
const editing = computed(() => editingId.value !== null);
const nodes = computed(() => dashboard.value?.inventory.nodes ?? []);

const fieldMappings = [
  [/所属节点|不存在的节点/, "peerEditorNodeId"],
  [/Peer.*名称/, "peerEditorName"],
  [/Peer.*地址/, "peerEditorAddress"],
  [/Peer.*ASN/, "peerEditorAsn"],
  [/BGP 端口|Peer.*端口/, "peerEditorPort"],
] as const;

function open(peer: Peer | null): void {
  const selectedNodeId = peer?.nodeId ?? dashboard.value?.node?.id ?? nodes.value[0]?.id ?? "";
  if (!selectedNodeId) {
    dispatchToast("请先添加受管节点", "error");
    return;
  }
  review.begin(peer);
  editingId.value = peer?.id ?? null;
  nodeId.value = selectedNodeId;
  Object.assign(draft, { name: peer?.name ?? "", address: peer?.address ?? "", asn: peer?.asn ?? 0, port: peer?.port ?? 179 });
  if (form.value) clearFormValidation(form.value);
  if (!dialog.value?.open) dialog.value?.showModal();
  void nextTick(() => document.querySelector<HTMLInputElement>("#peerEditorName")?.focus());
}

function close(): void {
  if (pending.value) return;
  conflict.value = null;
  dialog.value?.close();
}

function resolveConflict(useSaved: boolean): void {
  review.accept(useSaved, open, () => {
    if (form.value) clearFormValidation(form.value);
  });
}

async function refreshAfterWrite(message: string, peerId?: string): Promise<void> {
  dialog.value?.close();
  try {
    await loadDashboard(nodeId.value, peerId);
    dispatchToast(message, "success");
  } catch {
    dispatchToast(message + "。列表刷新失败，请刷新页面核对。", "error");
  }
}

async function save(): Promise<void> {
  if (pending.value || conflict.value || !form.value || !validateForm(form.value)) return;
  pending.value = true;
  try {
    const id = editingId.value;
    const result = await api<PeerMutationResponse>(id ? `/api/peers/${encodeURIComponent(id)}` : `/api/nodes/${encodeURIComponent(nodeId.value)}/peers`, {
      method: id ? "PUT" : "POST",
      body: JSON.stringify({ ...draft, inventoryRevision: review.revision.value ?? undefined }),
    });
    await refreshAfterWrite(id ? `Peer 已更新，${result.deployment ? deploymentSummary(result.deployment) : "配置已同步"}` : "Peer 已添加", result.peer.id);
  } catch (error) {
    if (error instanceof ApiError && (error.committed || (!editing.value && error.unknownOutcome))) {
      dialog.value?.close();
      dispatchToast(error.committed ? error.message : "添加 Peer 的结果未知，请核对最新列表后再操作", "error");
      await loadDashboard(nodeId.value).catch(() => null);
      return;
    }
    review.recordConflict(error);
    presentFormError(form.value, error, fieldMappings);
  } finally {
    pending.value = false;
  }
}

async function remove(): Promise<void> {
  if (pending.value || conflict.value) return;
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
    dispatchToast(error instanceof Error ? error.message : "Peer 删除失败", "error");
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
  window.removeEventListener("birdbox:resource-create", handleCreate);
  window.removeEventListener("birdbox:resource-edit", handleEdit);
});
</script>

<template>
  <dialog id="peerDialog" ref="dialog" class="editor-dialog" aria-labelledby="peerDialogTitle" @cancel.prevent="close">
    <form id="peerForm" ref="form" novalidate :aria-busy="pending" @submit.prevent="save">
      <div class="dialog-head"><span class="dialog-icon remote">P</span><div><p class="eyebrow">远端定义</p><h2 id="peerDialogTitle">{{ editing ? "编辑外部 Peer" : "添加外部 Peer" }}</h2></div></div>
      <div class="dialog-grid" :inert="pending">
        <div id="peerNodeField" class="field full-width"><label for="peerEditorNodeId">所属节点</label><select id="peerEditorNodeId" v-model="nodeId" required :disabled="editing"><option v-for="node in nodes" :key="node.id" :value="node.id">{{ node.name }}</option></select></div>
        <div class="field full-width"><label for="peerEditorName">Peer 名称</label><input id="peerEditorName" v-model.trim="draft.name" maxlength="80" required></div>
        <div class="field"><label for="peerEditorAddress">邻居地址</label><input id="peerEditorAddress" v-model.trim="draft.address" required></div>
        <div class="field"><label for="peerEditorAsn">远端 ASN</label><input id="peerEditorAsn" v-model.number="draft.asn" type="number" min="1" max="4294967295" required></div>
        <div class="field"><label for="peerEditorPort">BGP 端口</label><input id="peerEditorPort" v-model.number="draft.port" type="number" min="1" max="65535" required></div>
      </div>
      <InventoryConflict v-if="conflict" direct-edit :conflict="conflict" @compare="review.compare" @accept="resolveConflict" />
      <div class="dialog-actions split-actions">
        <button v-if="editing" id="deletePeerButton" class="text-danger-button" type="button" :disabled="pending || !!conflict" @click="remove">删除 Peer</button><span></span>
        <button class="secondary-button" type="button" data-close="peerDialog" :disabled="pending" @click="close">取消</button>
        <button id="savePeerButton" class="primary-button" type="submit" :disabled="pending || !!conflict">{{ pending ? (editing ? "正在更新 Peer" : "正在添加 Peer") : "保存 Peer" }}</button>
      </div>
    </form>
  </dialog>
</template>
