<script setup lang="ts" generic="T extends Component">
import { onBeforeUnmount, onMounted, ref, shallowRef, type Component } from "vue";

const props = defineProps<{ load: () => Promise<{ default: T }>; label: string }>();
const view = shallowRef<T>();
const failed = ref(false);
let disposed = false;

async function load(): Promise<void> {
  failed.value = false;
  try {
    const module = await props.load();
    if (!disposed) view.value = module.default;
  } catch {
    if (!disposed) failed.value = true;
  }
}

function reload(): void {
  if (window.confirm("重新加载页面将丢弃未保存的编辑。确认重新加载？")) window.location.reload();
}

onMounted(load);
onBeforeUnmount(() => { disposed = true; });
</script>

<template>
  <slot v-if="view" :view="view" />
  <div v-else-if="failed" class="dashboard-alert view-unavailable" role="alert">
    <span>无法加载{{ label }}。请检查网络，若控制器刚刚升级，请重新加载页面。</span>
    <button class="secondary-button" type="button" @click="load">重试</button>
    <button class="secondary-button" type="button" @click="reload">重新加载页面</button>
  </div>
  <div v-else class="view-pending" role="status"><span class="mutation-wait-spinner" aria-hidden="true"></span>正在加载{{ label }}…</div>
</template>

<style>
.view-pending { display: flex; justify-content: center; gap: 12px; padding-block: 12vh; color: var(--muted); align-items: center; animation: reveal-loader .16s .15s both; }
.view-pending .mutation-wait-spinner { width: 18px; height: 18px; }
.view-unavailable { margin: 2em auto; max-width: 760px; flex-wrap: wrap; }
.view-unavailable span { flex: 1 1 320px; }
</style>
