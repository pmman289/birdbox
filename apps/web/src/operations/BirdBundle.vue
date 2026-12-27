<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { BirdConfigContext } from "@birdbox/contracts/bird-history";
import UiIcon from "../shared/UiIcon.vue";
import { downloadText } from "./bird-client";
import { bundleText } from "./native-examples";
import BirdOutput from "./BirdOutput.vue";

const props = defineProps<{ snapshot: BirdConfigContext }>();
const active = ref("");
const files = computed(() => [{ name: props.snapshot.filePath, config: props.snapshot.config }, ...props.snapshot.resources]);
const file = computed(() => files.value.find(item => item.name === active.value) ?? files.value[0]!);
const filename = computed(() => props.snapshot.nodeId + "-v" + (props.snapshot.sourceRevision ?? props.snapshot.inventoryRevision));
watch(() => props.snapshot, () => { active.value = ""; });
</script>

<template>
  <div class="bo-bundle">
    <div class="bo-heading">
      <h4>受管文件 · 已脱敏</h4>
      <button class="bo-link" type="button" @click="downloadText(filename + '-bundle.txt', bundleText(snapshot))">
        <UiIcon name="arrowDown" :size="15" />下载全部文件快照</button>
    </div>
    <select v-if="files.length > 1" :value="file.name" aria-label="预览文件" @change="active = ($event.target as HTMLSelectElement).value">
      <option v-for="item in files" :key="item.name">{{ item.name }}</option>
    </select>
    <BirdOutput :title="file.name" :content="file.config" :name="filename + '-' + file.name.split('/').at(-1)" />
    <p v-if="!file.config" class="bo-note">文件内容为空</p>
    <p class="bo-note">快照用于对照和故障复盘。已遮盖的凭据无法从导出文件恢复。</p>
  </div>
</template>
