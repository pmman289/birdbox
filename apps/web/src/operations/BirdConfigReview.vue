<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, onMounted, ref, shallowRef, watch } from "vue";
import { routingSections, type BirdChangePlan, type BirdChangeReceipt, type RoutingSection } from "@birdbox/contracts/bird-history";
import type { ManagedNode } from "@birdbox/contracts/inventory";
import ConfigDiff from "../shared/ConfigDiff.vue";
import DeploymentFailure from "../shared/DeploymentFailure.vue";
import { deploymentFailure, type FailureDetails } from "../shared/deployment-failure";
import { PREVIEW_TTL_MS } from "../../../../packages/contracts/src/review-request.js";
import { useReviewTimer } from "./use-review-timer";
import { useLatestRead } from "../shared/use-latest-read";
import UiIcon from "../shared/UiIcon.vue";
import { problem } from "./bird-client";
import { applyChange, previewChange } from "./config-client";
import BirdError from "./BirdError.vue";
import BirdOutput from "./BirdOutput.vue";

const sectionName = (key: RoutingSection) => routingSections[key];
const props = defineProps<{ plan: BirdChangePlan; nodes: ManagedNode[]; revision: number; blocked: boolean }>();
const emit = defineEmits<{ close: []; audit: []; committed: [receipt: BirdChangeReceipt] }>();
const dialog = ref<HTMLDialogElement>();
const busy = ref(false);
const submitted = ref(false);
const failure = ref("");
const failureReport = shallowRef<FailureDetails | null>();
const confirmScope = ref(false);
const plan = props.plan;
const names = new Map(props.nodes.map(node => [node.id, node.name]));
const stale = computed(() => props.blocked || props.revision !== plan.inventoryRevision);
const labels = { edit: "发布原生配置", resync: "重新同步受管配置", restore: "恢复路由配置", repair: "离线修复" };
const { data, error, loading, refresh, reset } = useLatestRead(signal => previewChange(plan, props.nodes, signal));
const { remaining, active } = useReviewTimer(
  () => !submitted.value && data.value?.valid ? data.value.previewId : undefined, PREVIEW_TTL_MS,
);
const allowed = computed(() => data.value?.valid && remaining.value > 0 && !stale.value && !busy.value && !submitted.value
  && (plan.action === "edit" || confirmScope.value));
function review() {
  if (stale.value || busy.value || loading.value || submitted.value) return;
  reset();
  confirmScope.value = false;
  void refresh();
}

async function apply() {
  if (!allowed.value || !data.value || !active()) return;
  busy.value = true;
  submitted.value = true;
  try {
    const result = await applyChange(plan, data.value);
    emit("committed", result);
    closeDialog(dialog.value);
  } catch (cause) {
    failure.value = problem(cause, true);
    failureReport.value = deploymentFailure(cause);
  } finally {
    busy.value = false;
  }
}
function close() {
  if (!busy.value) closeDialog(dialog.value);
}
watch(stale, value => { if (value && !busy.value) reset(); });
onMounted(() => { showDialog(dialog.value); review(); });
</script>

<template>
  <dialog ref="dialog" class="bo-dialog bo-review" aria-labelledby="bo-review-title" @close="emit('close')" @cancel.prevent="close">
    <header>
      <UiIcon name="shield" :size="22" />
      <div>
        <h2 id="bo-review-title">{{ labels[plan.action] }}</h2>
        <p v-if="plan.nodeId">{{ names.get(plan.nodeId) }} · {{ plan.nodeId }} · 当前库存 v{{ plan.inventoryRevision }}</p>
        <p v-else>全局路由配置 · 从当前 v{{ plan.inventoryRevision }} 恢复到 v{{ plan.sourceRevision }}</p>
      </div>
      <button type="button" class="icon-button" aria-label="关闭配置预检" autofocus :disabled="busy" @click="close"><UiIcon name="close" /></button>
    </header>
    <div class="bo-dialog-content">
      <BirdError v-if="failure" :message="failure" />
      <DeploymentFailure v-if="failureReport" :report="failureReport" :allow-preview="false" />
      <BirdError v-if="!failure && stale" message="库存或节点状态已变化，请关闭预检后重新核对。" />
      <BirdError v-else :message="error" :retry="review" :busy="loading" />
      <p v-if="loading" class="bo-blank" role="status">正在生成完整候选并逐节点预检…</p>
      <template v-if="data">
        <div class="bo-notice" :class="data.valid ? 'bo-success' : 'bo-danger'" role="status">
          <UiIcon :name="data.valid ? 'check' : 'warning'" />
          <strong>{{ data.valid ? '预检通过' : '预检未通过' }} · 自动下发 {{ data.affectedNodeIds.length }} 个节点</strong>
        </div>
        <p v-if="data.valid && !submitted" class="bo-note">
          {{ remaining ? "预检有效期约剩 " + remaining + " 秒" : "预检已过期，请重新预检并核对本次变更。" }}
        </p>
        <div v-if="plan.action === 'restore'" class="bo-notice bo-caution">
          恢复范围为整个库存的路由配置，包括当时的协议认证信息。节点接入方式、登录凭据和未发布草稿保持不变。
        </div>
        <p v-if="data.sections.length" class="bo-note">变化范围 · {{ data.sections.map(sectionName).join('、') }}</p>
        <p v-if="!data.configs.length" class="bo-note">本次不自动写入节点。</p>
        <p v-if="data.rulesNodeIds.length" class="bo-notice bo-caution">涉及源地址出口规则 · {{ data.rulesNodeIds.map(id => names.get(id)).join('、') }}。请核对系统路由规则。</p>
        <section v-if="data.manualRules.length" class="bo-notice bo-caution">
          <div><strong>另有 {{ data.manualRules.length }} 项系统规则需手动处理</strong>
            <p>提交后请前往资源管理的「源地址出口」核对任务。SSH 和 Local 节点不会自动修改这些系统规则。</p>
            <p v-for="(task, i) in data.manualRules" :key="i">{{ task.nodeName }} · {{ task.resourceLabel }} · {{ task.action === 'cleanup' ? '清理' : '应用' }}
              {{ task.blockedReason || '' }}</p>
          </div>
        </section>
        <p v-if="plan.action === 'repair'" class="bo-notice bo-caution">仅在系统服务已停止、控制套接字不存在时覆盖本节点的受管文件。不会修改主配置、启动服务或应用 Linux 策略规则。文件会恢复为下方的已发布配置，覆盖本地修改。</p>
        <p v-if="plan.action === 'resync'" class="bo-notice bo-caution">本次会按库存覆盖节点的受管文件并重载。预检展示的是期望配置，不包含磁盘上的手工修改。</p>
        <details v-for="(item, i) in data.configs" :key="item.nodeId" class="bo-details bo-check-result"
          :open="!item.validation.ok || (i === 0 && data.valid)">
          <summary>{{ item.nodeName }} · {{ item.checked ? item.validation.ok ? '校验通过' : '校验失败' : '仅系统规则变化' }}
            <span>+{{ item.added }}　−{{ item.removed }}</span></summary>
          <pre v-if="item.validation.stderr || item.validation.stdout" class="bo-command">{{ [item.validation.stderr, item.validation.stdout].filter(Boolean).join('\n') }}</pre>
          <ConfigDiff v-if="item.diff && (item.added || item.removed)" :config="item.config" :diff="item.diff" />
          <details v-if="plan.action === 'edit' || plan.action === 'restore'" class="bo-details">
            <summary>完整候选配置 · 已脱敏</summary>
            <BirdOutput title="候选配置" :name="item.nodeId + '-candidate.txt'" :content="item.config" />
          </details>
          <BirdOutput v-else title="即将同步的配置 · 已脱敏" :name="item.nodeId + '-candidate.txt'" :content="item.config" />
        </details>
        <label v-if="data.valid && remaining && plan.action !== 'edit' && !submitted" class="bo-check">
          <input v-model="confirmScope" type="checkbox">
          {{ plan.action === 'restore' ? "我已核对全局范围及受影响的节点" : "我已核对目标节点，确认覆盖受管文件" }}
        </label>
      </template>
    </div>
    <footer>
      <button type="button" class="secondary-button" :disabled="busy" @click="close">{{ failure ? "关闭" : "返回" }}</button>
      <button v-if="failure" type="button" class="secondary-button" @click="closeDialog(dialog, () => emit('audit'))">查看审计</button>
      <button v-else-if="data?.valid && !remaining && !submitted && !stale" type="button" class="primary-button" @click="review">重新预检</button>
      <button v-else-if="data?.valid" type="button" class="primary-button" :class="{ danger: plan.action !== 'edit' }" :disabled="!allowed" @click="apply">
        确认{{ labels[plan.action] }}
      </button>
    </footer>
  </dialog>
</template>
