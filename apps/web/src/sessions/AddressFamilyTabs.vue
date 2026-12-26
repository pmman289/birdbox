<script setup lang="ts">
import type { AddressFamily, BgpSession } from "@birdbox/contracts/inventory";

const props = defineProps<{
  idPrefix: string;
  label: string;
  channels: BgpSession["channels"];
}>();
const current = defineModel<AddressFamily>({ required: true });
const families = ["ipv4", "ipv6"] as const;

function navigate(event: KeyboardEvent) {
  if (event.altKey || event.metaKey || event.ctrlKey) return;
  let next: AddressFamily;
  if (event.key === "Home") next = "ipv4";
  else if (event.key === "End") next = "ipv6";
  else if (event.key === "ArrowLeft" || event.key === "ArrowRight") next = current.value === "ipv4" ? "ipv6" : "ipv4";
  else return;
  event.preventDefault();
  current.value = next;
  document.getElementById(props.idPrefix + "-" + next + "-tab")?.focus();
}
</script>

<template>
  <nav class="afi-tabs" :class="{ ipv6: current === 'ipv6' }" role="tablist" :aria-label="label" @keydown="navigate">
    <button v-for="family in families" :id="idPrefix + '-' + family + '-tab'" :key="family" class="afi-tab"
      :class="{ active: current === family, disabled: !channels[family].enabled }" type="button" role="tab"
      :aria-controls="idPrefix + '-' + family" :aria-selected="current === family"
      :tabindex="current === family ? 0 : -1" @click="current = family">
      {{ family === "ipv4" ? "IPv4" : "IPv6" }} <span>{{ channels[family].enabled ? "开启" : "关闭" }}</span>
    </button>
  </nav>
</template>
