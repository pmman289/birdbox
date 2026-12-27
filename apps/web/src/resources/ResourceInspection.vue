<script setup lang="ts">
import { closeDialog, showDialog } from "../shared/dialog-motion";
import { computed, onBeforeUnmount, onMounted, ref, useId } from "vue";
import { useDashboardStore } from "../dashboard/dashboard-store";
import FormHeader from "../shared/FormHeader.vue";
import { inspectResource, locationText, type ResourceTarget, type UseLocation } from "./resource-inspection";

const props = defineProps<{ target: ResourceTarget; origin?: string; revision?: number | null }>();
const emit = defineEmits<{ back: []; edit: [part?: UseLocation] }>();
const dialog = ref<HTMLDialogElement>();
const title = useId();
const { dashboard } = useDashboardStore();
const snapshot = computed(() => dashboard.value && inspectResource(dashboard.value.inventory, props.target));
const stale = computed(() => props.revision != null && props.revision !== dashboard.value?.inventoryRevision);
const locations = computed(() => props.target.locations ?? []);
const choose = computed(() => locations.value.length > 1 && ["sessions", "ospf"].includes(props.target.kind));
const back = computed(() => props.origin ? "返回 " + props.origin + " 的引用" : "返回资源列表");
function backToList() {
  closeDialog(dialog.value, () => emit("back"));
}
function edit(part?: UseLocation) {
  closeDialog(dialog.value, () => emit("edit", part));
}
onMounted(() => showDialog(dialog.value));
onBeforeUnmount(() => dialog.value?.close());
</script>

<template>
  <dialog ref="dialog" class="resource-inspection" :aria-labelledby="title" @cancel.prevent="backToList">
    <FormHeader :title-id="title" icon="inventory" :title="snapshot?.label ?? target.label ?? '资源不可用'"
      close-label="关闭只读详情" @close="backToList">
      {{ snapshot?.category }} · 只读 · 库存版本 {{ dashboard?.inventoryRevision ?? '未知' }}
    </FormHeader>
    <div class="inspection-body">
      <p v-if="!snapshot || stale" role="alert" class="protocol-notice">
        {{ !snapshot ? '当前库存中找不到此对象，可能已删除或不可见。' : '引用清单与当前库存版本不同。请刷新并对比，再进入编辑。' }}
      </p>
      <template v-if="snapshot">
        <section v-if="origin" class="inspection-dependency" aria-label="引用位置">
          <strong>{{ origin }} → {{ snapshot.label }}</strong>
          <div v-for="(part, index) in locations" :key="index">
            <span>{{ locationText(part, snapshot.nodeNames) }}
              <small>{{ part.via.length ? '经 ' + part.via.join(' → ') : '直接引用' }}</small>
            </span>
            <button v-if="choose" type="button" class="secondary-button compact-command" :disabled="stale"
              :aria-label="'进入编辑 · ' + locationText(part, snapshot.nodeNames)" @click="edit(part)">进入编辑</button>
          </div>
          <p v-if="!locations.length">{{ target.via?.length ? '经 ' + target.via.join(' → ') : '直接引用' }}</p>
        </section>
        <dl>
          <div v-for="(row, index) in snapshot.rows" :key="index">
            <dt>{{ row.label }}</dt><dd>{{ row.value }}</dd>
          </div>
        </dl>
        <small v-if="origin">需先在使用位置解除引用并应用，再返回刷新引用清单。</small>
      </template>
    </div>
    <footer>
      <button class="secondary-button" type="button" @click="backToList">{{ back }}</button>
      <button v-if="snapshot && !choose" type="button" class="primary-button" :disabled="stale" @click="edit(locations[0])">
        进入编辑
      </button>
    </footer>
  </dialog>
</template>

<style scoped>
.resource-inspection { padding: 0; width: min(580px, calc(100vw - 24px)); max-height: min(86dvh, 760px); }
.resource-inspection[open] { display: flex; flex-direction: column; overflow: hidden; }
.inspection-body { padding: 4px 22px 20px; overflow: auto; overscroll-behavior: contain; font-size: 14px; }
.inspection-dependency { display: grid; gap: 8px; background: var(--accent-soft); color: var(--accent-dark); padding: 14px; border-radius: 12px; }
.inspection-dependency div { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.inspection-dependency small { display: block; margin-top: 3px; }
.inspection-dependency p { margin: 0; }
dl div { display: grid; grid-template-columns: minmax(84px, 32%) 1fr; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--line); }
dt, small { color: var(--muted); }
dd { margin: 0; white-space: pre-wrap; }
footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 14px 20px; border-top: 1px solid var(--line); }
footer button { min-width: 0; white-space: normal; }
footer button:last-child { flex-shrink: 0; max-width: 100%; }
.resource-inspection, footer button { overflow-wrap: anywhere; }
@media(max-width: 480px) {
  .inspection-body { padding-inline: 14px; }
  footer { padding: 12px; }
}
</style>
