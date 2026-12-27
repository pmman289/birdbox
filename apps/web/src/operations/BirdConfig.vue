<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import type { BirdChangePlan, BirdChangeReceipt, BirdConfigContext } from "@birdbox/contracts/bird-history";
import { supportsBirdService } from "@birdbox/contracts/bird-operations";
import type { BirdExtension, ManagedNode } from "@birdbox/contracts/inventory";
import { useLatestRead } from "../shared/use-latest-read";
import UiIcon from "../shared/UiIcon.vue";
import { dateText, type BirdTarget } from "./bird-client";
import { readConfig, readFiles, fileStatus, includeStatus } from "./config-client";
import BirdConfigReview from "./BirdConfigReview.vue";
import BirdNativeEditor from "./BirdNativeEditor.vue";
import BirdHistory from "./BirdHistory.vue";
import BirdBundle from "./BirdBundle.vue";
import BirdError from "./BirdError.vue";

const props = defineProps<{
  target: BirdTarget; nodes: ManagedNode[]; active: boolean; history: boolean; blocked: boolean; pending: boolean;
}>();
const emit = defineEmits<{
  audit: []; config: []; history: []; service: []; dirty: [state: boolean]; committed: [receipt: BirdChangeReceipt];
}>();
const { data, error, loading, refresh, reset } = useLatestRead(signal => readConfig(props.target, signal));
const files = useLatestRead(signal => readFiles(props.target, signal));
const base = shallowRef<BirdConfigContext>();
const draft = shallowRef<BirdExtension>();
const plan = shallowRef<BirdChangePlan>();
const lastCommit = ref(0);
const notice = ref("");
const repaired = ref(false);
const dirty = computed(() => !!draft.value && !!base.value && !equal(base.value.extension, draft.value));
const stale = computed(() => !!base.value && base.value.inventoryRevision !== props.target.revision);
const blocked = computed(() => props.blocked || props.pending || lastCommit.value > props.target.revision);
const canChange = computed(() => !!data.value && !error.value && !loading.value && !stale.value && !blocked.value);
const filesReport = computed(() => files.data.value);

function equal(a: BirdExtension, b: BirdExtension) {
  return a.nodeId === b.nodeId && a.preamble === b.preamble && a.epilogue === b.epilogue && a.bfdBody === b.bfdBody;
}

function accept(current: BirdConfigContext, keepDraft = false) {
  base.value = current;
  if (!keepDraft) draft.value = { ...current.extension };
}

function discard() {
  if (dirty.value && !window.confirm("放弃当前节点未发布的原生配置草稿？")) return;
  if (data.value) accept(data.value);
  else if (base.value) accept(base.value);
  repaired.value = false;
  notice.value = "";
}

async function take(extension: BirdExtension) {
  if (extension.nodeId !== props.target.node.id || loading.value || blocked.value) return;
  if (dirty.value && !window.confirm("用历史原生配置覆盖当前草稿？不会立即部署。")) return;
  emit("config");
  if (!data.value || error.value) await refresh();
  if (!data.value || error.value || data.value.nodeId !== extension.nodeId || data.value.inventoryRevision !== props.target.revision) return;
  accept(data.value);
  draft.value = { ...extension };
  repaired.value = false;
  notice.value = dirty.value ? "已取回本节点历史原生配置，请预检三段差异后再发布。" : "该版本的原生配置与当前版本相同。";
}

function review(action: BirdChangePlan["action"], sourceRevision?: number) {
  if (blocked.value || plan.value || (action !== "restore" && !canChange.value)) return;
  const inventoryRevision = props.target.revision;
  const nodeId = props.target.node.id;
  if (action === "restore") {
    if (!dirty.value && sourceRevision) plan.value = { action, inventoryRevision, sourceRevision };
  } else if (action === "edit" && dirty.value && draft.value) {
    plan.value = { action, nodeId, inventoryRevision, extension: { ...draft.value } };
  } else if ((action === "resync" || action === "repair") && !dirty.value) {
    plan.value = { action, nodeId, inventoryRevision };
  }
}

function committed(receipt: BirdChangeReceipt) {
  lastCommit.value = receipt.inventoryRevision;
  draft.value = undefined;
  base.value = undefined;
  repaired.value = receipt.action === "repair";
  notice.value = repaired.value ? "受管文件已离线修复，系统服务仍处于停止状态。请再次检查配置并手动启动服务。" : "";
  reset();
  files.reset();
  emit("committed", receipt);
}

watch(dirty, value => emit("dirty", value), { flush: "sync" });
watch(data, current => {
  if (!current || current.inventoryRevision !== props.target.revision) return;
  if (!dirty.value) accept(current);
  else if (base.value && equal(current.extension, base.value.extension)) accept(current, true);
});
watch([() => props.active, () => props.history, () => props.target.revision], ([active, history, revision], old) => {
  if (old?.[2] !== revision) {
    reset();
    files.reset();
    if (!dirty.value) { base.value = undefined; draft.value = undefined; }
  }
  if (active && !history && !data.value && !loading.value && lastCommit.value <= revision) void refresh();
}, { immediate: true });
</script>

<template>
  <div>
    <p v-if="lastCommit > target.revision" class="bo-notice bo-caution" role="status">已提交 v{{ lastCommit }}，正在等待控制台同步。如果版本未更新，请刷新控制台。</p>
    <BirdHistory v-if="history" :target="target" :active="active" :blocked="blocked" :dirty="dirty" :node-count="nodes.length"
      @draft="take" @restore="version => review('restore', version)" />
    <div v-else class="bo-config">
      <div class="bo-stack">
        <BirdError :message="error" :retry="refresh" :busy="loading" />
        <p v-if="loading" role="status" class="bo-blank">正在载入受管配置…</p>
        <div v-if="notice" class="bo-notice bo-success" role="status">
          <span>{{ notice }}</span>
          <button v-if="repaired" type="button" class="bo-link" @click="emit('service')">前往服务与日志<UiIcon name="next" :size="14" /></button>
        </div>
        <div v-if="stale && data && base" class="bo-box">
          <div class="bo-notice bo-caution">原生配置已由其他操作更新。下方编辑器仍保留 v{{ base.inventoryRevision }} 的草稿，请核对最新内容。</div>
          <details class="bo-details">
            <summary>查看库存 v{{ data.inventoryRevision }} 的原生配置</summary>
            <pre class="bo-command">{{ [data.extension.preamble, data.extension.bfdBody, data.extension.epilogue].join('\n\n') || '（空）' }}</pre>
          </details>
          <div class="bo-actions">
            <button type="button" class="secondary-button" @click="discard">采用最新版本</button>
            <button type="button" class="secondary-button" @click="accept(data, true)">保留草稿，按新版重新预检</button>
          </div>
        </div>
        <BirdNativeEditor v-if="draft && base" v-model="draft" :original="base.extension" :dirty="dirty" :blocked="!canChange"
          @reset="discard" @review="review('edit')" />
      </div>
      <div class="bo-stack">
        <section class="bo-box">
          <div class="bo-heading"><h3>文件一致性</h3>
            <button type="button" class="bo-link" @click="emit('history')">历史版本<UiIcon name="next" :size="15" /></button>
          </div>
          <p class="bo-note">按库存 v{{ target.revision }} 核对节点磁盘上的受管文件。手动修改或缺失时可以重新同步。</p>
          <div class="bo-actions">
            <button type="button" class="secondary-button" :disabled="files.loading.value || blocked" @click="files.refresh">
              <UiIcon name="shield" :size="16" />{{ files.loading.value ? "核对中…" : "核对磁盘文件" }}
            </button>
            <button type="button" class="secondary-button" :disabled="!canChange || dirty || files.loading.value"
              @click="review('resync')">预检重新同步</button>
            <button v-if="supportsBirdService(target.node)" type="button" class="bo-link"
              :disabled="!canChange || dirty || files.loading.value" @click="review('repair')">预检离线修复</button>
          </div>
          <p v-if="dirty" class="bo-note">未发布的草稿不会参与磁盘核对。请先发布或放弃草稿再重新同步。</p>
          <BirdError :message="files.error.value" :retry="files.refresh" :busy="files.loading.value" />
          <template v-if="filesReport && !files.error.value">
            <div class="bo-notice" :class="filesReport.matched ? 'bo-success' : 'bo-caution'" role="status">
              {{ filesReport.matched ? "受管文件一致" : "存在差异" }} · {{ includeStatus[filesReport.include] }} · {{ dateText(filesReport.checkedAt) }}
            </div>
            <div class="bo-file-list">
              <p v-for="row in filesReport.files" :key="row.name"><code>{{ row.path }}</code>
                <span :class="{ 'bo-attention': row.status !== 'match' }">{{ fileStatus[row.status] }}</span>
              </p>
            </div>
          </template>
        </section>
        <section v-if="data" class="bo-box">
          <div class="bo-heading"><h3>已发布配置 · v{{ data.inventoryRevision }}</h3>
            <button type="button" class="bo-link" :disabled="loading" @click="refresh"><UiIcon name="refresh" :size="15" />刷新配置</button>
          </div>
          <BirdBundle :snapshot="data" />
        </section>
      </div>
    </div>
    <BirdConfigReview v-if="plan" :plan="plan" :nodes="nodes" :revision="target.revision" :blocked="blocked"
      @committed="committed" @close="plan = undefined" @audit="emit('audit')" />
  </div>
</template>
