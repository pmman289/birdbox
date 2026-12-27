<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, onMounted, ref, shallowRef, watch } from "vue";
import { birdControls, type BirdControlReceipt } from "@birdbox/contracts/bird-operations";
import { BIRD_CONTROL_TTL_MS } from "../../../../packages/contracts/src/review-request.js";
import { useReviewTimer } from "./use-review-timer";
import { useLatestRead } from "../shared/use-latest-read";
import UiIcon from "../shared/UiIcon.vue";
import { applyControl, dateText, previewControl, problem, type BirdTarget, type ControlRequest } from "./bird-client";
import BirdError from "./BirdError.vue";
import BirdOutput from "./BirdOutput.vue";

const props = defineProps<{ target: BirdTarget; request: ControlRequest; blocked: boolean }>();
const emit = defineEmits<{ close: []; changed: []; audit: []; service: [] }>();
const dialog = ref<HTMLDialogElement>();
const busy = ref(false);
const receipt = shallowRef<BirdControlReceipt>();
const failure = ref("");
const initial = props.target;
const request = props.request;
const meta = birdControls[request.op];
const stale = computed(() => props.blocked || initial.node.id !== props.target.node.id || initial.revision !== props.target.revision);
const { data, loading, error, refresh, reset } = useLatestRead(signal => previewControl(initial, request, signal));
const { remaining, active } = useReviewTimer(
  () => busy.value || receipt.value || failure.value ? undefined : data.value?.previewId, BIRD_CONTROL_TTL_MS,
);
const timed = computed(() => !!request.args.timeout && receipt.value?.outcome === "accepted");
const danger = /disable|stop|restart|configure|graceful|down/.test(request.op);

async function review() {
  if (stale.value || busy.value || loading.value || receipt.value || failure.value) return;
  reset();
  await refresh();
}

async function submit() {
  if (!data.value || busy.value || receipt.value || failure.value || stale.value || !active()) return;
  busy.value = true;
  try {
    receipt.value = await applyControl(request, data.value);
  } catch (cause) {
    failure.value = problem(cause, true);
  } finally {
    busy.value = false;
    emit("changed");
  }
}

function close() {
  if (!busy.value) closeDialog(dialog.value);
}
watch(stale, changed => { if (changed && !busy.value && !receipt.value) reset(); });
onMounted(() => {
  showDialog(dialog.value);
  void review();
});
</script>

<template>
  <dialog ref="dialog" class="bo-dialog" aria-labelledby="bird-control-title" @cancel.prevent="close" @close="emit('close')">
    <header>
      <UiIcon name="activity" :size="22" />
      <div><h2 id="bird-control-title">{{ meta[0] }}</h2>
        <p>{{ initial.node.name }} · {{ initial.node.id }}<template v-if="request.args.protocol"> · {{ request.args.protocol }}</template></p>
      </div>
      <button type="button" class="icon-button" aria-label="关闭操作核对" autofocus :disabled="busy" @click="close"><UiIcon name="close" /></button>
    </header>
    <div class="bo-dialog-content">
      <template v-if="receipt">
        <div class="bo-notice" :class="receipt.outcome === 'verified' ? 'bo-success' : 'bo-caution'" role="status">
          <UiIcon :name="receipt.outcome === 'verified' ? 'check' : 'info'" />
          <span><strong>{{ receipt.outcome === 'verified' ? '回读已核实' : receipt.outcome === 'accepted' ? '已受理' : '结果待核实' }}</strong> · {{ receipt.message }}</span>
        </div>
        <p class="bo-note">{{ dateText(receipt.checkedAt, true) }} · {{ receipt.command }}</p>
        <BirdOutput v-if="receipt.output" title="执行回执" :content="receipt.output" name="bird-response.txt" compact />
        <BirdOutput v-if="receipt.readback" title="操作后状态" :content="receipt.readback" name="bird-readback.txt" compact />
      </template>
      <template v-else>
        <div class="bo-notice bo-caution"><UiIcon name="warning" /><span>{{ meta[2] }}</span></div>
        <BirdError v-if="failure" :message="failure" />
        <BirdError v-else-if="stale" message="节点或库存已变更，请关闭后刷新再操作。" />
        <BirdError v-else :message="error" :retry="review" :busy="loading" />
        <p v-if="loading" class="bo-blank" role="status">正在核对节点和运行状态…</p>
        <template v-if="data && !failure">
          <div class="bo-confirm-line"><span>执行命令</span><code>{{ data.command }}</code></div>
          <p v-if="['configure', 'configure-soft', 'service-start', 'service-restart'].includes(request.op)" class="bo-note">
            确认时会复核主配置和受管文件。主配置引用的其他外部文件不在核对范围中。
          </p>
          <p v-if="request.args.message" class="bo-note">维护说明可能发给 BGP 对端，请确认可以公开。</p>
          <p v-if="request.args.timeout" class="bo-note">生效后 {{ request.args.timeout }} 秒内需在「服务与日志」确认重载。超时由 BIRD 自动撤销。</p>
          <BirdOutput title="执行前状态" :content="data.before" name="bird-before.txt" compact />
          <p v-if="!busy" class="bo-note">{{ remaining > 0 ? '核对有效期约剩 ' + remaining + ' 秒' : '核对已过期，请重新核对' }} · {{ dateText(data.checkedAt) }}</p>
        </template>
      </template>
    </div>
    <footer>
      <button type="button" class="secondary-button" :disabled="busy" @click="close">{{ receipt || failure ? "关闭" : "取消" }}</button>
      <button v-if="receipt || failure" class="secondary-button" type="button" @click="closeDialog(dialog, () => emit('audit'))">查看审计</button>
      <button v-if="timed" class="primary-button" type="button" @click="closeDialog(dialog, () => emit('service'))">核对重载状态</button>
      <template v-else-if="!failure && !receipt && !error && !stale">
        <button v-if="data && !remaining && !busy" class="primary-button" type="button" @click="review">重新核对</button>
        <button v-else type="button" class="primary-button" :class="{ danger }" :disabled="!data || loading || busy" @click="submit">{{ request.op === "configure-confirm" ? "确认并保留重载" : "确认" + meta[0] }}</button>
      </template>
    </footer>
  </dialog>
</template>
