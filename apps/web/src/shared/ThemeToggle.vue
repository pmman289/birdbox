<script setup lang="ts">
import { computed } from "vue";
import UiIcon from "./UiIcon.vue";

const props = defineProps<{ theme: "light" | "dark" }>();
const emit = defineEmits<{ toggle: [] }>();
const label = computed(() => props.theme === "dark" ? "切换到白色模式" : "切换到暗色模式");

function toggle(event: MouseEvent) {
  const button = event.currentTarget as HTMLButtonElement;
  const box = button.getBoundingClientRect();
  const origin = `${box.left + box.width / 2}px ${box.top + box.height / 2}px`;
  document.documentElement.style.setProperty("--theme-origin", origin);
  emit("toggle");
}
</script>

<template>
  <button class="icon-button theme-toggle" type="button" data-theme-toggle
    :title="label" :aria-label="label" @click="toggle">
    <UiIcon :key="theme" :name="theme === 'dark' ? 'sun' : 'moon'" :size="19" />
  </button>
</template>

<style scoped>
.theme-toggle .ui-icon { animation: theme-icon-in .3s var(--ease); }
@keyframes theme-icon-in { from { transform: rotate(-50deg) scale(.6); opacity: 0; } }
</style>
