<script setup lang="ts">
import { closeDialog, isDialogActive, showDialog } from "../shared/dialog-motion";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";
import type {
  SourcePolicyManualPlan, SourcePolicyTask, SourcePolicyTaskDetail, SourcePolicyTaskList, SourcePolicyTaskReceipt,
} from "@birdbox/contracts/api";
import { api, ApiError } from "../shared/api-client";
import { useLatestRead } from "../shared/use-latest-read";
import { copyText } from "../shared/copy-text";
import { dispatchToast } from "../shared/events";
import FormHeader from "../shared/FormHeader.vue";
import UiIcon from "../shared/UiIcon.vue";
import SourcePolicyTaskIdentity from "./SourcePolicyTaskIdentity.vue";
import SourcePolicyPlanDetails from "./SourcePolicyPlanDetails.vue";
import SourcePolicyRuleList from "./SourcePolicyRuleList.vue";
import type { PlanField } from "./source-policy-plans";
import { assertTaskCurrent, assertTaskDetail, assertTaskList, confirmedTask, confirmTaskMessage } from "./source-policy-tasks";

const props = defineProps<{ active: boolean; inventoryRevision: number }>();
const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const heading = useTemplateRef<HTMLDivElement>("heading");
const root = "/api/source-policy-tasks";
const selected = shallowRef<SourcePolicyTask | null>(null);
const selectedResource = ref("");
const saving = ref(false);
const copying = ref(false);
const notice = ref("");
const problem = ref("");
const latestRevision = ref(0);
const search = ref("");
const limit = ref(30);
watch(search, () => { limit.value = 30; });

async function getList(signal?: AbortSignal) {
  const list = await api<SourcePolicyTaskList>(root, { signal });
  assertTaskList(list, Math.max(props.inventoryRevision, latestRevision.value));
  return list;
}
const { data: list, refresh: readTasks, reset: clearTasks, error: listError, loading } = useLatestRead(getList);
const tasks = computed(() => list.value?.tasks ?? []);
const cleanups = computed(() => tasks.value.filter(item => item.action === "cleanup").length);
const matching = computed(() => {
  const query = search.value.trim().toLowerCase();
  return tasks.value.filter(task => (!selectedResource.value || selectedResource.value === task.resourceId)
    && (!query || [task.id, task.resourceId, task.resourceLabel, task.nodeId, task.nodeName, task.targetLabel]
      .some(value => value.toLowerCase().includes(query))));
});
const visible = computed(() => matching.value.slice(0, limit.value));

async function readVerified(task: SourcePolicyTask, revision: number, signal?: AbortSignal) {
  const data = await api<SourcePolicyTaskDetail>(root + "/" + encodeURIComponent(task.id), { signal });
  assertTaskDetail(data, task, revision);
  // Confirmation may have removed the task while this read was in flight.
  assertTaskCurrent(await getList(signal), task, revision);
  return data;
}
const { data: detail, refresh: loadDetail, cancel: cancelDetail, reset: clearDetail, error: detailError, loading: checking } = useLatestRead(signal => {
  if (!selected.value || !list.value) throw new Error("请重新选择任务。");
  return readVerified(selected.value, list.value.inventoryRevision, signal);
});

function back() {
  selected.value = null;
  clearDetail();
  problem.value = "";
  notice.value = "";
}
async function refresh(minimum = 0) {
  if (saving.value) return;
  latestRevision.value = Math.max(minimum, latestRevision.value);
  back();
  clearTasks();
  await readTasks();
  if (list.value) latestRevision.value = list.value.inventoryRevision;
}
function open(resourceId?: string) {
  search.value = "";
  limit.value = 30;
  selectedResource.value = resourceId ?? "";
  showDialog(dialog.value);
  void refresh();
}
function close() {
  if (saving.value) return;
  cancelDetail();
  closeDialog(dialog.value, back);
}
async function inspect(task: SourcePolicyTask) {
  if (saving.value || loading.value) return;
  back();
  selected.value = task;
  await loadDetail();
  await nextTick();
  if (selected.value === task && isDialogActive(dialog.value)) heading.value?.focus();
}
async function copyPlan(plan: SourcePolicyManualPlan, field: PlanField) {
  const current = detail.value;
  if (!current || current.plan !== plan || !plan[field] || copying.value || saving.value) return;
  copying.value = true;
  try {
    const verified = await readVerified(current.task, current.inventoryRevision);
    if (current !== detail.value || !isDialogActive(dialog.value)) return;
    const text = verified.plan?.[field];
    if (!text || text !== plan[field]) throw new Error("计划已变化，请刷新任务后重新核对。");
    try {
      await copyText(text);
      dispatchToast(field === "systemdUnit" ? "systemd unit 已复制" : "脚本已复制", "success");
    } catch {
      dispatchToast("浏览器未允许访问剪切板，请手动选择脚本复制。", "error");
    }
  } catch (error) {
    if (current !== detail.value || !isDialogActive(dialog.value)) return;
    clearDetail();
    problem.value = error instanceof Error ? error.message : "无法重新确认该任务，请刷新后重试。";
  } finally { copying.value = false; }
}

async function confirmDone() {
  const current = detail.value;
  if (!current?.task.canConfirm || saving.value || copying.value) return;
  const { task, inventoryRevision } = current;
  if (!window.confirm(confirmTaskMessage(task))) return;
  saving.value = true;
  clearDetail();
  try {
    const receipt = await api<SourcePolicyTaskReceipt>(root + "/" + encodeURIComponent(task.id) + "/confirm", {
      method: "POST", body: JSON.stringify({ inventoryRevision, taskRevision: task.taskRevision }),
    });
    if (!confirmedTask(receipt, task, inventoryRevision)) throw new Error("手工确认结果不明，请刷新列表核对。");
  } catch (error) {
    problem.value = error instanceof ApiError && (error.unknownOutcome || error.committed)
      ? "确认结果待核对，请刷新任务列表。无需重复执行系统操作。"
      : (error instanceof Error ? error.message : "登记失败") + "。请刷新任务并重新核对。";
    return;
  } finally { saving.value = false; }
  await refresh();
  notice.value = "已登记手工完成。请在目标节点核实实际规则与持久化状态。";
}

function hideScripts() {
  if (document.hidden && !saving.value && selected.value) {
    clearDetail();
    problem.value = "页面曾切到后台。请刷新并重新核对最新任务。";
  }
}
watch(() => [props.active, props.inventoryRevision] as const, ([active]) => {
  if (saving.value) return;
  if (active || isDialogActive(dialog.value)) void refresh();
  else { back(); clearTasks(); }
}, { immediate: true });
onMounted(() => document.addEventListener("visibilitychange", hideScripts));
onBeforeUnmount(() => document.removeEventListener("visibilitychange", hideScripts));
defineExpose({ open, refresh });
</script>

<template>
  <aside v-if="active" class="source-task-strip" :class="{ warning: tasks.length || listError }" aria-label="手工规则待办">
    <UiIcon :name="tasks.length || listError ? 'warning' : 'transfer'" :size="18" />
    <div>
      <strong v-if="listError">手工任务状态待核对</strong>
      <strong v-else-if="loading">正在读取手工任务…</strong>
      <strong v-else>{{ tasks.length }} 项待手工处理 · {{ cleanups }} 项清理</strong>
      <p>本机和旧 SSH 节点需手工维护系统规则。停用或删除映射后，旧规则仍可能改变流量出口。</p>
    </div>
    <button type="button" class="secondary-button compact-command" @click="open()">手工规则任务</button>
  </aside>
  <dialog ref="dialog" class="source-task-dialog editor-dialog form-dialog" aria-labelledby="sourceTaskTitle" @cancel.prevent="close">
    <div class="source-task-panel">
      <FormHeader title-id="sourceTaskTitle" icon="transfer" title="手工规则任务" :busy="saving" @close="close">
        <span v-if="list">库存版本 {{ list.inventoryRevision }} · {{ tasks.length }} 项待处理</span>
      </FormHeader>
      <div class="form-body source-task-body" :aria-busy="loading || saving || checking">
        <p v-if="problem || detailError || listError" class="field-error" role="alert">{{ problem || detailError || listError }}</p>
        <p v-if="notice" class="protocol-notice" role="status">{{ notice }}</p>
        <p v-if="loading || checking" role="status">{{ checking ? '正在核对最新任务…' : '正在刷新手工任务…' }}</p>
        <template v-else-if="!selected && list">
          <p class="source-task-note">任务保留至人工确认。系统不会代替你在本机或旧 SSH 节点执行这些步骤。</p>
          <div v-if="selectedResource" class="source-task-filter">
            <span>映射编号 <code>{{ selectedResource }}</code></span>
            <button class="secondary-button compact-command" type="button" @click="selectedResource = ''">查看全部任务</button>
          </div>
          <div v-if="tasks.length > 5 || search" class="source-task-search">
            <input type="search" aria-label="筛选手工任务" placeholder="按任务编号、映射、节点或原目标筛选" v-model="search" />
            <small>{{ matching.length }} 项匹配</small>
          </div>
          <p v-if="!visible.length" class="empty-cell">{{ search ? "没有匹配的任务，请调整筛选条件。" : "当前没有待处理的手工任务。" }}</p>
          <article v-for="task in visible" :key="task.id" class="source-task-row">
            <div>
              <SourcePolicyTaskIdentity :task="task" />
              <p v-if="task.blockedReason" class="source-task-caution">目标需人工核实 · {{ task.blockedReason }}</p>
            </div>
            <button type="button" class="secondary-button" @click="inspect(task)">核对最新任务</button>
          </article>
          <button v-if="visible.length < matching.length" type="button" class="secondary-button" @click="limit += 30">
            继续显示 {{ Math.min(30, matching.length - visible.length) }} 项
          </button>
        </template>
        <div v-if="selected && !checking" ref="heading" tabindex="-1">
          <SourcePolicyTaskIdentity :task="selected" />
        </div>
        <section v-if="detail" class="source-task-detail" aria-label="手工任务核对结果">
          <p v-if="detail.task.blockedReason" class="protocol-notice" role="alert">
            {{ detail.task.blockedReason }} 已隐藏执行内容。
            <template v-if="detail.task.canConfirm">请核实原节点身份及历史规则，再人工处理。</template>
            <template v-else>暂不能确认完成。请先解决上述问题，刷新任务并重新核对目标规则。</template>
          </p>
          <p class="source-task-caution">先核对节点和持久化方式。历史规则可能被其他映射复用，请勿按历史清单直接删除。</p>
          <details v-if="detail.previousRules.length" :open="!detail.plan">
            <summary>查看历史规则 · {{ detail.previousRules.length }} 条</summary>
            <SourcePolicyRuleList :rules="detail.previousRules" title="仅供比对" />
          </details>
          <template v-if="detail.plan">
            <SourcePolicyRuleList title="计划清理" tone="remove" :rules="detail.plan.removeManagedRules" />
            <SourcePolicyRuleList title="目标规则" tone="add" :rules="detail.plan.managedRules" />
            <SourcePolicyPlanDetails :plan="detail.plan" @copy="copyPlan" />
          </template>
          <p v-if="detail.task.canConfirm" class="source-task-note">执行后核实内核规则、路由表和持久化配置。确认只登记人工完成，不会执行脚本。</p>
        </section>
      </div>
      <div class="dialog-actions form-footer">
        <button type="button" :disabled="saving || loading" class="secondary-button" @click="refresh()">刷新任务</button>
        <button v-if="selected" type="button" :disabled="saving" class="secondary-button" @click="back">返回列表</button>
        <button v-else type="button" class="secondary-button" @click="close">关闭</button>
        <button v-if="detail?.task.canConfirm" type="button" :disabled="saving || copying" class="primary-button" @click="confirmDone">确认已手工完成</button>
      </div>
    </div>
  </dialog>
</template>

<style src="./source-policy-tasks.css"></style>
