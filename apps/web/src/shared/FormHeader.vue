<script setup lang="ts">
import UiIcon, { type IconName } from "./UiIcon.vue";

defineProps<{
  titleId: string;
  title: string;
  icon: IconName;
  busy?: boolean;
  closeLabel?: string;
}>();
defineEmits<{ close: [] }>();
</script>

<template>
  <header class="dialog-head form-header">
    <span class="form-icon"><UiIcon :name="icon" :size="20" /></span>
    <div class="form-heading">
      <h2 :id="titleId">{{ title }}</h2>
      <div v-if="$slots.default" class="form-caption"><slot /></div>
    </div>
    <button class="icon-button form-close" type="button" :disabled="busy"
      :aria-label="closeLabel ?? '关闭' + title" :title="closeLabel ?? '关闭' + title" @click="$emit('close')">
      <UiIcon name="close" />
    </button>
  </header>
  <div class="form-notice-slot"></div>
</template>
