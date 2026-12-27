<script setup lang="ts">
import { computed, ref } from "vue";
import type { AddressFamily, BgpSession, Inventory } from "@birdbox/contracts/inventory";
import { policyText } from "../sessions/session-changes";

export type PairField = "port" | "rr" | "protocol" | "local-address" | AddressFamily;
const props = defineProps<{
  left: BgpSession;
  right: BgpSession;
  leftName: string;
  rightName: string;
  inventory: Pick<Inventory, "defines" | "filters" | "functions">;
  readonly?: boolean;
}>();
const emit = defineEmits<{ jump: [side: "left" | "right", field: PairField] }>();
const differences = ref(false);
const panel = ref<HTMLElement>();
let source: HTMLElement | null = null;

function summary(session: BgpSession, family: AddressFamily) {
  const channel = session.channels[family];
  if (!channel.enabled) return { label: "通道停用", match: null };
  const { exportPolicy, exportDefineId } = channel;
  return {
    label: policyText(exportPolicy, "export", exportDefineId, props.inventory),
    match: JSON.stringify([exportPolicy, exportDefineId]),
  };
}

const rows = computed(() => {
  const { left, right } = props;
  const fields: Array<{ key: PairField; label: string; left: string; right: string; differs?: boolean }> = [
    { key: "port", label: "本地端口", left: String(left.localPort || "未填"), right: String(right.localPort || "未填") },
    { key: "rr", label: "对端为 RR Client", left: left.bgp.rrClient ? "是" : "否", right: right.bgp.rrClient ? "是" : "否" },
  ];
  for (const family of ["ipv4", "ipv6"] as const) {
    const a = summary(left, family), b = summary(right, family);
    fields.push({ key: family, label: (family === "ipv4" ? "IPv4" : "IPv6") + " 导出",
      left: a.label, right: b.label, differs: a.match !== b.match });
  }
  if (!props.readonly) fields.push(
    { key: "local-address", label: "本端地址", left: left.localAddress || "未填", right: right.localAddress || "未填" },
    { key: "protocol", label: "协议名称", left: left.protocolName, right: right.protocolName },
  );
  return fields.map(item => ({ ...item, differs: item.differs ?? item.left !== item.right }))
    .filter(item => !differences.value || item.differs);
});

function jump(event: Event, side: "left" | "right", key: PairField) {
  source = event.currentTarget as HTMLElement;
  emit("jump", side, key);
}
defineExpose({ restore() {
  const target = source?.isConnected ? source : panel.value;
  panel.value?.scrollIntoView({ block: "center", behavior: "instant" });
  target?.focus({ preventScroll: true });
} });
</script>

<template>
  <section ref="panel" tabindex="-1" class="pair-compare" aria-label="双端差异摘要">
    <div class="compare-title"><strong>双端对照</strong>
      <button v-if="!readonly" type="button" :aria-pressed="differences" @click="differences = !differences">仅看不同</button>
    </div>
    <div class="compare-grid">
      <span>字段</span><strong>A · {{ leftName }}</strong><strong>B · {{ rightName }}</strong>
      <template v-for="row of rows" :key="row.key">
        <span :class="{ differs: row.differs }">{{ row.label }}
          <small v-if="row.differs && row.left === row.right">内容不同</small>
        </span>
        <template v-for="side in (['left', 'right'] as const)" :key="side">
          <span v-if="readonly">{{ row[side] }}</span>
          <button v-else type="button" :class="{ differs: row.differs }"
            :aria-label="`定位 ${side === 'left' ? leftName : rightName} ${row.label} · ${row[side]}`"
            @click="jump($event, side, row.key)">{{ row[side] }}</button>
        </template>
      </template>
    </div>
    <p v-if="!rows.length">上述字段两端相同。</p>
  </section>
</template>

<style scoped>
.pair-compare { margin: 12px 0; padding: 10px; border: 1px solid var(--line); border-radius: var(--control-radius);
  background: var(--surface-soft); font-size: 12px; color: var(--ink-soft); line-height: 1.4; overflow-wrap: anywhere; }
.compare-title { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.compare-title strong { font-size: 14px; color: var(--ink); }
.compare-grid { display: grid; grid-template-columns: minmax(60px, .76fr) repeat(2, minmax(0, 1fr)); gap: 3px 6px; align-items: center; }
.compare-grid > * { min-width: 0; padding: 5px 2px; }
.pair-compare button {
  background: var(--surface); color: var(--ink); border: 1px solid var(--line); font-size: 12px; min-height: 36px;
  border-radius: 6px; padding: 5px; white-space: normal; overflow-wrap: anywhere; text-align: left;
}
.pair-compare button:hover, .pair-compare button[aria-pressed=true] { border-color: var(--accent); color: var(--accent); }
.compare-grid .differs { color: var(--accent); font-weight: 600; }
.compare-grid small { display: block; }
</style>
