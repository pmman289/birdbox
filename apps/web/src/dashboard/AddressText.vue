<script setup lang="ts">
defineProps<{ address: string }>();
</script>

<template>
  <!-- Wrap IPv6 between groups without adding spaces or splitting a double colon. -->
  <template v-for="(part, index) in address.split(/(:+)/)" :key="index">{{ part }}<wbr v-if="index % 2"></template>
</template>
