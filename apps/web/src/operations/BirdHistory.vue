<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { historyPinLimit, historyRetention, routingSections, type BirdSnapshot, type RoutingSection } from "@birdbox/contracts/bird-history";
import type { BirdExtension } from "@birdbox/contracts/inventory";
import UiIcon from "../shared/UiIcon.vue";
import { useLatestRead } from "../shared/use-latest-read";
import ConfigDiff from "../shared/ConfigDiff.vue";
import { dateText, problem, type BirdTarget } from "./bird-client";
import { readConfig, readHistory, saveLabel } from "./config-client";
import { bundleText } from "./native-examples";
import BirdBundle from "./BirdBundle.vue";
import BirdError from "./BirdError.vue";

const sectionName = (key: RoutingSection) => routingSections[key];
const props = defineProps<{
  target: BirdTarget; active: boolean; blocked: boolean; dirty: boolean; nodeCount: number;
}>();
const emit = defineEmits<{ restore: [version: number]; draft: [source: BirdExtension] }>();
const chosen = ref<number>();
const label = ref("");
const pending = ref(false);
const issue = ref("");
const message = ref("");
const { data, error, loading, refresh, reset } = useLatestRead(signal => readHistory(props.target.revision, signal));
const snapshot = useLatestRead(signal => readConfig(props.target, signal, chosen.value));
const pinCount = computed(() => data.value?.entries.filter(row => row.label).length ?? 0);
const entries = computed<BirdSnapshot[]>(() => {
  const rev = props.target.revision;
  const current = data.value?.entries.find(item => item.revision === rev);
  return [current ?? { revision: rev, nodeCount: props.nodeCount, label: null, sections: [], savedAt: "" },
    ...(data.value?.entries.filter(item => item.revision !== rev) ?? [])];
});
const selected = computed(() => entries.value.find(item => item.revision === chosen.value));
const current = computed(() => chosen.value === props.target.revision);
const disabled = computed(() => pending.value || props.blocked || !selected.value || !!error.value || loading.value);
const scopeChanged = computed(() => !!selected.value?.scopeChanged || selected.value?.nodeCount !== props.nodeCount);
const view = computed(() => snapshot.data.value);
const detail = ref<HTMLElement>();

function select(item: BirdSnapshot, focus = true) {
  snapshot.reset();
  chosen.value = item.revision;
  label.value = item.label ?? "";
  message.value = issue.value = "";
  if (!current.value) void snapshot.refresh();
  if (focus && window.matchMedia("(max-width: 850px)").matches) detail.value?.focus();
}

async function labelVersion(next: string | null) {
  const prior = selected.value;
  if (!prior || disabled.value) return;
  pending.value = true;
  message.value = issue.value = "";
  try {
    const history = await saveLabel(props.target.revision, prior.revision, prior.label, next);
    if (history.inventoryRevision !== props.target.revision) return;
    data.value = history;
    label.value = next ?? "";
    message.value = next ? "已保留 v" + prior.revision + " · " + next : "已取消保留，版本将按时间轮换。";
  } catch (cause) {
    issue.value = problem(cause, true);
  } finally {
    pending.value = false;
  }
}

async function reload() {
  await refresh();
  if (data.value && !error.value) select(selected.value ?? entries.value[0]!, false);
}

watch([() => props.active, () => props.target.revision], ([active, rev], old) => {
  if (old?.[1] !== rev) {
    reset();
    snapshot.reset();
    chosen.value = undefined;
    label.value = message.value = issue.value = "";
  }
  if (active) void reload();
}, { immediate: true });
</script>

<template>
  <div class="bo-history">
    <section class="bo-box">
      <div class="bo-heading"><h3>路由配置历史</h3>
        <button class="bo-link" type="button" :disabled="loading || pending" @click="reload"><UiIcon name="refresh" :size="15" />刷新历史</button>
      </div>
      <p class="bo-note">全局库存 · 变更前自动保存，最多 {{ historyRetention }} 个版本。已命名保留 {{ pinCount }} / {{ historyPinLimit }}。</p>
      <BirdError :message="error" :busy="loading" :retry="reload" />
      <p v-if="loading" class="bo-note" role="status">正在读取历史…</p>
      <div v-if="data" class="bo-rows" role="group" aria-label="路由配置版本">
        <button v-for="item in entries" :key="item.revision" type="button" :aria-pressed="chosen === item.revision"
          class="bo-row bo-version" :disabled="pending || loading" @click="select(item)">
          <UiIcon :name="item.label ? 'shield' : 'clock'" :size="17" />
          <span><strong>v{{ item.revision }} {{ item.revision === target.revision ? '· 当前版本' : '' }} {{ item.label }}</strong>
            <small>{{ item.savedAt ? dateText(item.savedAt, true) + ' · ' : '' }}{{ item.nodeCount }} 个节点</small>
            <small v-if="item.sections.length">后续变更 · {{ item.sections.map(sectionName).join('、') }}</small>
          </span>
          <UiIcon name="next" :size="14" />
        </button>
      </div>
      <p v-if="data && entries.length === 1" class="bo-note">尚无更早版本，可在维护前命名保留当前版本。</p>
    </section>
    <section ref="detail" class="bo-box" tabindex="-1" aria-label="版本详情">
      <template v-if="selected">
        <h3>v{{ selected.revision }} · {{ current ? "当前库存" : "历史快照" }}</h3>
        <form class="bo-actions" @submit.prevent="labelVersion(label.trim())">
          <input v-model="label" aria-label="版本名称" maxlength="64" placeholder="版本名称，如 割接前" required :disabled="disabled">
          <button type="submit" class="secondary-button"
            :disabled="disabled || !label.trim() || selected.label === label.trim() || (!selected.label && pinCount >= historyPinLimit)">
            {{ selected.label ? "更新名称" : "命名保留" }}
          </button>
          <button v-if="selected.label" type="button" class="bo-link" :disabled="disabled" @click="labelVersion(null)">取消保留</button>
        </form>
        <p v-if="!selected.label && pinCount >= historyPinLimit" class="bo-note">保留名额已满，请先取消一个版本的保留。</p>
        <BirdError :message="issue" />
        <p v-if="message" class="bo-notice bo-success" role="status">{{ message }}</p>
        <p v-if="current" class="bo-note">命名保留会固定所有节点当前的路由配置。库存版本不会变化，节点不会重载。</p>
        <template v-else>
          <h4>当前节点 · {{ target.node.name }}</h4>
          <p v-if="snapshot.loading.value" role="status">正在对比受管文件…</p>
          <BirdError :message="snapshot.error.value" :retry="snapshot.refresh" :busy="snapshot.loading.value" />
          <template v-if="view?.comparison">
            <div class="bo-actions">
              <span class="bo-note">v{{ target.revision }} → v{{ selected.revision }} · +{{ view.comparison.added }}　−{{ view.comparison.removed }}</span>
              <button type="button" class="bo-link" :disabled="disabled" @click="emit('draft', view.extension)">取回本节点原生配置到草稿</button>
            </div>
            <ConfigDiff v-if="view.comparison.changed" :config="bundleText(view)" :diff="view.comparison.unified" />
            <p v-else class="bo-note">此节点受管文件与当前版本一致。</p>
            <details class="bo-details"><summary>查看节点历史文件</summary><BirdBundle :snapshot="view" /></details>
          </template>
          <h4>整版恢复</h4>
          <p class="bo-note">将比较所有节点的路由库存和协议认证配置。预检不会写入节点，确认后才部署受影响的部分。</p>
          <p v-if="scopeChanged" class="bo-notice bo-caution">节点数量或接入目标发生过变化，不能整版恢复。请核对设备身份后再取回单个节点的原生配置。</p>
          <p v-else-if="dirty" class="bo-notice bo-caution">请先发布或放弃受管配置的草稿，再恢复整版。</p>
          <button class="primary-button" type="button" :disabled="disabled || dirty || scopeChanged" @click="emit('restore', selected.revision)">预检整版恢复</button>
        </template>
      </template>
      <p v-else class="bo-blank">选择版本，查看 {{ target.node.name }} 的历史差异和恢复范围。</p>
    </section>
  </div>
</template>
