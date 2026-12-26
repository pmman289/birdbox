<script setup lang="ts">
import type { ManagedNode } from "@birdbox/contracts/inventory";
import type { DashboardPeer } from "@birdbox/contracts/api";
import UiIcon from "../shared/UiIcon.vue";

defineProps<{ peer: DashboardPeer; node: ManagedNode; established: boolean }>();
</script>

<template>
  <div class="session-link" :class="{ established }" role="group" aria-label="当前节点与 Peer 的会话关系">
    <div class="endpoint local">
      <small><UiIcon name="server" :size="15" />本地节点</small>
      <strong>{{ node.name }}</strong>
      <code>{{ peer.session?.localAddress || node.igpAddress || "自动选择" }}</code>
      <span>{{ peer.session?.localAsn ? "AS" + peer.session.localAsn : "ASN 未设置" }}</span>
    </div>
    <div class="link-art" :title="established ? '会话已建立' : '会话未建立'" aria-hidden="true">
      <UiIcon name="transfer" :size="17" />
    </div>
    <div class="endpoint remote">
      <small>远端 Peer <UiIcon name="globe" :size="15" /></small>
      <strong>{{ peer.address }}</strong>
      <code>TCP {{ peer.port }}</code>
      <span>AS{{ peer.asn }}</span>
    </div>
  </div>
</template>

<style scoped>
.session-link {
  display: grid; grid-template-columns: minmax(0, 1fr) clamp(68px, 20%, 132px) minmax(0, 1fr);
  gap: 10px; align-items: center; padding: 14px 16px;
  border-block: 1px solid var(--line); background: var(--surface-soft);
}
.endpoint { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.remote { text-align: right; justify-items: end; }
.endpoint small { display: flex; gap: 6px; align-items: center; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
.endpoint small .ui-icon { color: var(--accent); }
.endpoint strong { color: var(--ink); font-size: 15px; font-weight: 620; }
.endpoint code, .endpoint span { color: var(--ink-soft); font: 13px/1.55 var(--font-mono); }
.endpoint span { color: var(--accent-dark); font-weight: 600; }
.link-art {
  position: relative; display: flex; gap: 6px; align-items: center; justify-content: center;
  color: var(--neutral); padding-inline: 2px;
}
.link-art::before, .link-art::after { content: ""; flex: 1; border-top: 1px dashed; }
.established .link-art { color: var(--positive); }
.established .link-art::before, .established .link-art::after { border-top: 2px solid; }
@container peer-detail (max-width: 460px) {
  .session-link { padding: 13px 10px; grid-template-columns: minmax(0, 1fr) 26px minmax(0, 1fr); gap: 6px; }
  .endpoint strong { font-size: 14px; }
  .endpoint code, .endpoint span { font-size: 12px; }
  .link-art::before, .link-art::after { display: none; }
}
</style>
