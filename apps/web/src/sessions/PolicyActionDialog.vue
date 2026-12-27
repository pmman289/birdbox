<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import FormHeader from "../shared/FormHeader.vue";
import { computed, useId, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";

import type { PolicyResourceEditorContext, PolicyResourcePreviewResponse, ResourceMutationResponse } from "@birdbox/contracts/api";
import type {
  AddressFamily,
  PolicyFunction,
  Inventory,
} from "@birdbox/contracts/inventory";
import { resourceAppliesToNode } from "@birdbox/contracts/resource-scope";

import {
  setDashboardSnapshot,
  useDashboardStore,
} from "../dashboard/dashboard-store";
import { api, ApiError } from "../shared/api-client";
import { needsReconciliation, readCommittedState } from "../shared/reconcile-write";
import { parseCommunities } from "./channel-policy";
import { dispatchToast } from "../shared/events";
import { uniqueBirdName } from "../shared/resource-names";
import { resourceScopeShortLabel } from "../shared/resource-scope";

type Direction = "import" | "export";
type ActionType = "local_pref" | "prepend" | "community";

const fieldId = useId();
const props = defineProps<{
  localAsn: number | null;
  nodeId?: string | null;
  inventoryRevision: number | null | undefined;
  inventory?: Inventory | null;
  conflict: boolean;
}>();
const emit = defineEmits<{ saved: [resource: PolicyFunction, revision: number | null]; conflict: [] }>();
const { dashboard } = useDashboardStore();
const dialog = ref<HTMLDialogElement | null>(null);
const form = ref<HTMLFormElement | null>(null);
const family = ref<AddressFamily>("ipv4");
const direction = ref<Direction>("import");
const name = ref("");
const label = ref("");
const condition = ref("");
const action = ref<ActionType>("local_pref");
const localPref = ref<number | null>(null);
const prependMode = ref<"local" | "custom">("local");
const prependAsn = ref<number | null>(null);
const prependCount = ref(1);
const communityOperation = ref<"add" | "delete" | "empty">("add");
const communityKind = ref<"standard" | "large">("standard");
const communityValues = ref("");
const pending = ref(false);
const errorMessage = ref("");
const targetNodeId = computed(() => props.nodeId ?? dashboard.value?.node?.id);
const inventory = computed(() => props.inventory ?? dashboard.value?.inventory);
const preview = shallowRef<PolicyResourcePreviewResponse | null>(null);
const unresolved = shallowRef<PolicyResourcePreviewResponse | null>(null);
const lifetime = new AbortController();
onBeforeUnmount(() => lifetime.abort());

watch([label, name, condition, action, localPref, prependMode, prependAsn, prependCount,
  communityOperation, communityKind, communityValues, targetNodeId, () => props.inventoryRevision, () => props.conflict],
() => { preview.value = null; errorMessage.value = ""; }, { flush: "sync" });

const availableDefines = computed(() => {
  const value = inventory.value;
  const nodeId = targetNodeId.value;
  if (!value || !nodeId) return [];
  const type = family.value === "ipv4" ? "cidr4" : "cidr6";
  return value.defines.filter(
    (resource) =>
      resource.type === type &&
      resource.enabled &&
      resourceAppliesToNode(resource, nodeId),
  );
});

const actionOptions = computed<Array<{ value: ActionType; label: string }>>(
  () =>
    direction.value === "import"
      ? [
          { value: "local_pref", label: "设置 Local Preference" },
          { value: "community", label: "修改 Community" },
        ]
      : [
          { value: "prepend", label: "AS Path Prepend" },
          { value: "community", label: "修改 Community" },
        ],
);

function defaultLabel(): string {
  if (action.value === "local_pref") return "设置 Local Preference";
  if (action.value === "prepend") return "AS Path Prepend";
  return `${direction.value === "import" ? "导入" : "导出"} Community 操作`;
}

function syncGeneratedName(): void {
  if (!inventory.value) return;
  name.value = uniqueBirdName(
    inventory.value,
    "fn",
    label.value || defaultLabel(),
  );
}

function reset(nextFamily: AddressFamily, nextDirection: Direction): void {
  preview.value = unresolved.value = null;
  family.value = nextFamily;
  direction.value = nextDirection;
  action.value = nextDirection === "import" ? "local_pref" : "prepend";
  label.value = defaultLabel();
  condition.value = "";
  localPref.value = null;
  prependMode.value = "local";
  prependAsn.value = null;
  prependCount.value = 1;
  communityOperation.value = "add";
  communityKind.value = "standard";
  communityValues.value = "";
  errorMessage.value = "";
  syncGeneratedName();
}

function open(nextFamily: AddressFamily, nextDirection: Direction): void {
  reset(nextFamily, nextDirection);
  showDialog(dialog.value);
  void nextTick(() =>
    form.value
      ?.querySelector<HTMLInputElement>("input:not([type=hidden])")
      ?.focus(),
  );
}

function close(): void {
  if (!pending.value) closeDialog(dialog.value);
}

function insertDefine(symbol: string): void {
  if (symbol) condition.value = `net ~ ${symbol}`;
}

function buildSource(): string {
  const normalizedCondition = condition.value.trim();
  if (!normalizedCondition) throw new Error("筛选表达式不能为空");
  const statements: string[] = [];
  if (action.value === "local_pref") {
    if (
      localPref.value === null ||
      !Number.isSafeInteger(localPref.value) ||
      localPref.value < 0 ||
      localPref.value > 4294967295
    ) {
      throw new Error("Local Preference 必须为 0 到 4294967295 的整数");
    }
    statements.push(`bgp_local_pref = ${localPref.value};`);
  } else if (action.value === "prepend") {
    const asn =
      prependMode.value === "local" ? props.localAsn : prependAsn.value;
    if (
      asn === null ||
      !Number.isSafeInteger(asn) ||
      asn < 1 ||
      asn > 4294967295
    )
      throw new Error("prepend ASN 不合法");
    if (
      !Number.isSafeInteger(prependCount.value) ||
      prependCount.value < 1 ||
      prependCount.value > 20
    )
      throw new Error("prepend 次数必须为 1 到 20 的整数");
    for (let index = 0; index < prependCount.value; index += 1)
      statements.push(`bgp_path.prepend(${asn});`);
  } else {
    const attribute =
      communityKind.value === "large" ? "bgp_large_community" : "bgp_community";
    if (communityOperation.value === "empty")
      statements.push(`${attribute}.empty;`);
    else
      for (const value of parseCommunities(communityValues.value, communityKind.value === "large"))
        statements.push(`${attribute}.${communityOperation.value}(${value});`);
  }
  return `function ${name.value}()\n{\n  if ${normalizedCondition} then {\n${statements.map((statement) => `    ${statement}`).join("\n")}\n  }\n}`;
}

function finish(resource: PolicyFunction, revision: number | null) {
  const current = dashboard.value;
  if (!current || lifetime.signal.aborted) return;
  const functions = current.inventory.functions.filter(item => item.id !== resource.id);
  functions.push(resource);
  // When an update happens concurrently, only add the created resource to the
  // local snapshot. A later revision must still trigger normal conflict review.
  const node = current.node;
  setDashboardSnapshot({
    ...current,
    inventory: { ...current.inventory, functions },
    functions: node ? functions.filter(item => item.enabled && resourceAppliesToNode(item, node.id)) : [],
    inventoryRevision: props.inventoryRevision != null && current.inventoryRevision === props.inventoryRevision
      && revision === props.inventoryRevision + 1 ? revision : current.inventoryRevision,
  });
  emit("saved", resource, revision);
  closeDialog(dialog.value);
  dispatchToast(`已生成 Function ${resource.name} 并加入策略草稿，请预检会话配置。`, "success");
}

async function reconcile() {
  const accepted = unresolved.value;
  if (!accepted || pending.value) return;
  pending.value = true;
  try {
    const candidate = accepted.resource;
    const saved = await readCommittedState(accepted.inventoryRevision, lifetime.signal,
      signal => api<PolicyResourceEditorContext>("/api/functions/editor-context?id=" + encodeURIComponent(candidate.id), { signal }),
      result => result.resource?.id === candidate.id && result.resource.name === candidate.name &&
        "source" in result.resource && "source" in candidate && result.resource.source === candidate.source);
    if (saved?.resource && "callable" in saved.resource) {
      // The read may include another writer's update. Never advance the
      // parent draft's CAS revision on the strength of a read alone.
      finish(saved.resource, null);
    } else {
      errorMessage.value = "暂时无法确认 Function 创建结果。可再次核对或关闭后检查资源管理，系统不会重发创建请求。";
    }
  } finally {
    pending.value = false;
  }
}

async function save(confirmed = false): Promise<void> {
  const nodeId = targetNodeId.value;
  if (pending.value || unresolved.value || !form.value?.reportValidity() || !nodeId || props.conflict || props.inventoryRevision == null) return;
  const reviewed = preview.value;
  // The Enter key in an input may request validation. Only the explicit
  // confirmation button is allowed to create a reusable Function.
  if (!!reviewed?.valid !== confirmed) return;
  pending.value = true;
  errorMessage.value = "";
  try {
    if (!reviewed?.valid) {
      const result = await api<PolicyResourcePreviewResponse>("/api/functions/preview", {
        method: "POST",
        body: JSON.stringify({
          nodeIds: [nodeId], label: label.value, name: name.value, source: buildSource(), enabled: true,
          inventoryRevision: props.inventoryRevision,
        }),
        signal: lifetime.signal, mutationWait: false,
      });
      if (result.inventoryRevision !== props.inventoryRevision || targetNodeId.value !== nodeId || props.conflict) {
        emit("conflict");
        return;
      }
      if (!("callable" in result.resource) || !result.resource.callable) throw new Error("生成的 Function 无法作为策略步骤调用。");
      if (result.valid && (!result.previewId || !result.candidateHash || !result.configs.some(item => item.nodeId === nodeId)
        || !result.configs.every(item => item.validation.ok))) {
        throw new Error("未取得完整的预检结果，请重新预检。");
      }
      preview.value = result;
      if (!result.valid) errorMessage.value = "节点预检失败，请检查下方的节点结果。";
    } else {
      const result = await api<ResourceMutationResponse<PolicyFunction>>("/api/functions", {
        method: "POST",
        body: JSON.stringify({ ...reviewed.resource, mode: "apply", previewId: reviewed.previewId,
          candidateHash: reviewed.candidateHash, inventoryRevision: reviewed.inventoryRevision }),
      });
      const saved = result.resource;
      if (!saved?.callable || saved.id !== reviewed.resource.id || saved.name !== reviewed.resource.name ||
        !("source" in reviewed.resource) || saved.source !== reviewed.resource.source) {
        unresolved.value = reviewed;
        throw new Error("保存回执与预检内容不一致，请核对创建结果。");
      }
      const previous = reviewed.inventoryRevision;
      const revision = previous != null && result.inventoryRevision === previous + 1
        ? result.inventoryRevision : null;
      finish(saved, revision);
    }
  } catch (error) {
    preview.value = null;
    if (error instanceof ApiError && error.code === "STATE_CONFLICT") emit("conflict");
    if (reviewed?.valid && needsReconciliation(error)) unresolved.value = reviewed;
    errorMessage.value = error instanceof Error ? error.message : "生成 Function 失败";
  } finally {
    pending.value = false;
    await nextTick();
    dialog.value?.querySelector<HTMLElement>(".action-preview, [role=alert]:not([hidden])")?.scrollIntoView({ block: "nearest" });
  }
}

defineExpose({ open });
</script>

<template>
  <dialog
    ref="dialog"
    class="editor-dialog form-dialog policy-action-dialog"
    :aria-labelledby="fieldId + '-title'"
    @cancel.prevent="close"
  >
    <form ref="form" @submit.prevent="save()">
      <FormHeader :title-id="fieldId + '-title'" title="生成策略属性动作" icon="policy" :busy="pending" @close="close">
        设置匹配条件和动作，生成可复用的 BIRD Function。
      </FormHeader>
      <div class="form-body">
        <div class="dialog-grid" :inert="pending || !!unresolved">
          <div class="field">
            <label :for="fieldId + '-label'">显示名称 / 备注</label>
            <input :id="fieldId + '-label'"
              v-model="label"
              maxlength="80"
              required
              @input="syncGeneratedName"
            />
          </div>
          <div class="field">
            <label :for="fieldId + '-name'">BIRD Function 名称</label>
            <input :id="fieldId + '-name'"
              v-model="name"
              pattern="[A-Za-z_][A-Za-z0-9_]*"
              maxlength="64"
              required
            />
          </div>
          <div class="field full-width">
            <label :for="fieldId + '-condition'">筛选表达式</label>
            <textarea :id="fieldId + '-condition'"
              v-model="condition"
              class="compact-code-editor policy-action-condition"
              spellcheck="false"
              required
              placeholder="net ~ CUSTOMER_ROUTES"
            ></textarea
            ><small class="field-help"
              >填写 BIRD 表达式本身，不需要写 if 或 then。</small
            >
          </div>
          <div class="field">
            <label :for="fieldId + '-insertDefine'">快速插入 CIDR Define</label>
            <select :id="fieldId + '-insertDefine'"
              @change="
                insertDefine(($event.currentTarget as HTMLSelectElement).value)
              "
            >
              <option value="">不选择</option>
              <option
                v-for="resource in availableDefines"
                :key="resource.id"
                :value="resource.name"
              >
                {{ resource.name }} · {{ resourceScopeShortLabel(resource, nodeId) }}
              </option>
            </select>
          </div>
          <div class="field">
            <label :for="fieldId + '-action'">属性动作</label>
            <select :id="fieldId + '-action'"
              v-model="action"
              @change="
                label = defaultLabel();
                syncGeneratedName();
              "
            >
              <option
                v-for="option in actionOptions"
                :key="option.value"
                :value="option.value"
              >
                {{ option.label }}
              </option>
            </select>
          </div>
          <div v-if="action === 'local_pref'" class="field full-width">
            <label :for="fieldId + '-localPref'">Local Preference</label>
            <input :id="fieldId + '-localPref'"
              v-model.number="localPref"
              type="number"
              min="0"
              max="4294967295"
              required
              placeholder="例如 200"
            />
          </div>
          <template v-if="action === 'prepend'">
            <div class="field">
              <label :for="fieldId + '-prependMode'">prepend ASN</label><select :id="fieldId + '-prependMode'" v-model="prependMode">
                <option value="local">本地 ASN</option>
                <option value="custom">自定义 ASN</option>
              </select>
            </div>
            <div class="field">
              <label :for="fieldId + '-prependAsn'">自定义 ASN</label>
              <input :id="fieldId + '-prependAsn'"
                v-model.number="prependAsn"
                type="number"
                min="1"
                max="4294967295"
                :disabled="prependMode !== 'custom'"
                :required="prependMode === 'custom'"
              />
            </div>
            <div class="field">
              <label :for="fieldId + '-prependCount'">次数</label>
              <input :id="fieldId + '-prependCount'"
                v-model.number="prependCount"
                type="number"
                min="1"
                max="20"
                required
              />
            </div>
          </template>
          <template v-if="action === 'community'">
            <div class="field">
              <label :for="fieldId + '-communityOperation'">Community 操作</label><select :id="fieldId + '-communityOperation'" v-model="communityOperation">
                <option value="add">添加</option>
                <option value="delete">删除指定值</option>
                <option value="empty">删除全部</option>
              </select>
            </div>
            <div class="field">
              <label :for="fieldId + '-communityKind'">Community 类型</label>
              <select :id="fieldId + '-communityKind'"
                v-model="communityKind"
              >
                <option value="standard">Standard</option>
                <option value="large">Large</option>
              </select>
            </div>
            <div class="field full-width">
              <label :for="fieldId + '-communityValues'">Community 值</label>
              <textarea :id="fieldId + '-communityValues'"
                v-model="communityValues"
                class="compact-code-editor"
                spellcheck="false"
                :disabled="communityOperation === 'empty'"
                :required="communityOperation !== 'empty'"
                placeholder="65001:100&#10;65001:200"
              ></textarea>
            </div>
          </template>
        </div>
        <p v-if="conflict || inventoryRevision == null" class="protocol-notice" role="alert">
          请返回会话编辑器，先读取或核对最新库存版本。
        </p>
        <p class="auth-error" role="alert" :hidden="!errorMessage">{{ errorMessage }}</p>
        <section v-if="preview" class="action-preview" aria-label="属性动作预检">
          <strong>{{ preview.valid ? '预检通过' : '预检未通过' }} · {{ preview.resource.name }}</strong>
          <p>确认后将创建并下发 Function。属性动作会添加到会话草稿，应用会话后才参与路由策略。</p>
          <pre v-if="'source' in preview.resource">{{ preview.resource.source }}</pre>
          <details v-for="item in preview.configs" :key="item.nodeId" :open="!item.validation.ok">
            <summary>{{ item.nodeId }} · {{ item.validation.ok ? "查看配置差异" : "检查失败" }}</summary>
            <pre>{{ item.validation.ok ? item.diff || "配置无变化" : item.validation.stderr || item.validation.stdout }}</pre>
          </details>
        </section>
      </div>
      <div class="dialog-actions form-footer">
        <button
          class="secondary-button"
          type="button"
          :disabled="pending"
          @click="close"
        >
          取消</button
        >
        <button v-if="unresolved" type="button" class="primary-button" :disabled="pending" @click="reconcile">
          {{ pending ? "正在核对…" : "核对创建结果" }}
        </button>
        <button v-else-if="preview?.valid" class="primary-button" type="button"
          :disabled="pending || conflict || inventoryRevision == null" @click="save(true)">
          {{ pending ? "正在创建…" : "确认创建并加入策略" }}
        </button>
        <button v-else class="primary-button" type="submit" :disabled="pending || conflict || inventoryRevision == null">
          {{ pending ? "正在预检…" : "预检属性动作" }}
        </button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.action-preview { border-top: 1px solid var(--line); margin-top: 16px; padding-top: 16px; font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.action-preview pre { background: var(--code); color: var(--code-text); border-radius: 6px; padding: 12px; overflow: auto; max-height: 30dvh; font: 12px/1.6 var(--font-mono); }
</style>
