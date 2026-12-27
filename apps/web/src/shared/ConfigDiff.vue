<script setup lang="ts">
import { computed, ref, watch } from "vue";

const props = defineProps<{ diff: string; config: string }>();
const expanded = ref(new Set<number>());
watch(() => [props.diff, props.config], () => expanded.value.clear());
const lines = computed(() => props.config.split("\n"));
const segments = computed(() => {
  const result: Array<{ text: string; from: number; to: number; kind: string }> = [];
  let cursor = 0;
  const diff = props.diff.split("\n");
  const hasHeader = diff[0]?.startsWith("--- ") && diff[1]?.startsWith("+++ ");
  for (const text of diff) {
    const hunk = text.match(/^@@ -\d+,\d+ \+(\d+),(\d+) @@$/);
    const from = cursor, to = hunk ? Number(hunk[1]) - 1 : cursor;
    if (hunk) cursor = to + Number(hunk[2]);
    const kind = hunk ? "marker" : text.startsWith("+") ? "addition" : text.startsWith("-") ? "removal" : "";
    result.push({ text, from, to, kind: hasHeader && result.length < 2 ? "marker" : kind });
  }
  // A truncated response may still have changes after the last visible hunk.
  const end = lines.value.length - Number(props.config.endsWith("\n"));
  if (cursor && cursor < end && !diff.at(-1)?.startsWith("…差异共")) {
    result.push({ text: "", from: cursor, to: end, kind: "marker" });
  }
  return result;
});
</script>

<template>
  <pre class="configuration-diff" tabindex="0"><template v-for="(line, i) in segments" :key="i"><template v-if="line.to > line.from && line.to <= lines.length"><button type="button" :aria-expanded="expanded.has(i)" @click="expanded.has(i) ? expanded.delete(i) : expanded.add(i)">{{ expanded.has(i) ? '收起' : '展开' }} {{ line.to - line.from }} 行未变配置</button><span v-if="expanded.has(i)" class="unchanged">{{ lines.slice(line.from, line.to).join('\n') + '\n' }}</span></template><span :class="line.kind">{{ line.text + (i + 1 < segments.length ? '\n' : '') }}</span></template></pre>
</template>

<style scoped>
.configuration-diff .addition { background: color-mix(in srgb, var(--positive-dot) 19%, transparent); }
.configuration-diff .removal { background: color-mix(in srgb, var(--red) 22%, transparent); }
.configuration-diff .marker, .configuration-diff .unchanged { opacity: .8; }
.configuration-diff button {
  display: block; width: 100%; padding: 5px 8px; margin: 4px 0; color: inherit;
  background: color-mix(in srgb, currentColor 10%, transparent); cursor: pointer; border: 0; font-size: 12px;
}
</style>
