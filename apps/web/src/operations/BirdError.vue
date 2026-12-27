<script setup lang="ts">
import UiIcon from "../shared/UiIcon.vue";
defineProps<{ message: string; retry?: () => unknown; busy?: boolean }>();
</script>

<template>
  <div v-if="message" class="bo-notice bo-danger" role="alert">
    <UiIcon name="warning" :size="17" />
    <span>{{ message }}</span>
    <button v-if="retry" class="bo-link" type="button" :disabled="busy" @click="retry()">重试</button>
    <slot />
  </div>
</template>
