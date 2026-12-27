<script setup lang="ts">
import { computed } from "vue";
import { configFragments } from "./config-fragments";

const props = defineProps<{ source: string }>();
const parts = computed(() => configFragments(props.source));
</script>

<template>
  <code class="bird-code"><span v-for="(part, i) in parts" :key="i" :class="part.tone">{{ part.text }}</span></code>
</template>

<style scoped>
.bird-code { font: inherit; tab-size: 2; }
.keyword { color: #71e2c4; }
.address { color: #96d3ff; }
.literal { color: #ffda94; }
.value { color: #deb2ff; }
.comment { color: #95b5bb; }
</style>
