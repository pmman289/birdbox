<script setup lang="ts">
import type { ManagedNode } from "@birdbox/contracts/inventory";
import type { DashboardPeer } from "@birdbox/contracts/api";
import NetworkDevice from "./NetworkDevice.vue";
import AddressText from "./AddressText.vue";

defineProps<{ peer: DashboardPeer; node: ManagedNode; established: boolean }>();
</script>

<template>
  <div class="session-link" :class="{ established }" role="group" aria-label="当前节点与 Peer 的会话关系">
    <div class="link-art">
      <span class="link-label">eBGP</span>
      <div class="signal-track outbound"></div>
      <div class="signal-track inbound"></div>
      <span v-if="peer.session" class="link-mode">{{ peer.session.bgp.connectionMode === 'multihop' ? '多跳' : '直连' }}</span>
    </div>
    <div class="endpoint local">
      <NetworkDevice kind="node" />
      <small>本地节点 <span>{{ peer.session?.localAsn ? "AS" + peer.session.localAsn : "ASN 未设置" }}</span></small>
      <strong>{{ node.name }}</strong>
      <code><AddressText :address="peer.session ? peer.session.localAddress || '自动选择' : '尚未配置'" /></code>
    </div>
    <div class="endpoint remote">
      <NetworkDevice kind="peer" />
      <small>远端 Peer <span>AS{{ peer.asn }}</span></small>
      <strong><AddressText :address="peer.address" /></strong>
      <code>TCP {{ peer.port }}</code>
    </div>
  </div>
</template>

<style scoped>
.session-link {
  --device: 90px;
  --terminal: 21%;
  display: flex; justify-content: space-between; position: relative;
  text-align: center; padding-block: 4px 22px; color: var(--network-ink);
}
.endpoint { min-width: 0; width: calc(2 * var(--terminal)); display: flex; flex-direction: column; align-items: center; gap: 3px; padding-inline: 8px; overflow-wrap: anywhere; }
.network-device { width: var(--device); margin-bottom: 6px; animation: arrive var(--motion-slow) var(--ease) both; }
.remote .network-device { animation-delay: 75ms; }
@keyframes arrive { from { opacity: 0; transform: translateY(7px) scale(.88); } }
.endpoint small {
  display: flex; flex-wrap: wrap; justify-content: center; align-items: baseline;
  gap: 0 7px; color: var(--network-muted); font-size: 12px;
}
.endpoint small span { color: var(--network-wire); font: 600 12px var(--font-mono); }
.endpoint strong { color: var(--network-ink); font-size: 16px; line-height: 1.35; font-weight: 630; }
.endpoint code { font: 13px/1.45 var(--font-mono); color: #d3dbfc; }
.remote strong { font-family: var(--font-mono); }
.link-art {
  position: absolute; top: calc(4px + var(--device) * .4); transform: translateY(-50%);
  inset-inline: calc(var(--terminal) + var(--device) * .55);
  display: grid; justify-items: center; gap: 10px; color: #96a3ce;
}
.link-label { font-size: 12px; line-height: 1; font-weight: 650; }
.link-mode { font-size: 12px; line-height: 1; color: var(--network-muted); }
.signal-track { position: relative; width: 100%; height: 2px; background: repeating-linear-gradient(90deg, currentColor 0 4px, transparent 4px 9px); opacity: .6; }
.signal-track::after {
  content: ""; position: absolute; top: -2px; right: 0; width: 5px; height: 5px;
  border: solid currentColor; border-width: 1.5px 1.5px 0 0; transform: rotate(45deg);
}
.inbound { transform: scaleX(-1); }
.established .link-art { color: var(--network-wire); }
.established .signal-track {
  opacity: 1; background: #919fff91;
  animation: establish 540ms 80ms var(--ease) backwards; transform-origin: left;
}
.established .inbound { transform-origin: center; }
@keyframes establish { from { clip-path: inset(-6px 100% -6px -5px); } to { clip-path: inset(-6px -5px); } }
.established .signal-track::before {
  content: ""; position: absolute; inset: 0 auto 0 0; width: 16%; border-radius: 2px;
  background: linear-gradient(90deg, transparent, #8cddff 76%, #eff7ff);
  box-shadow: 4px 0 8px #599bffcc; animation: signal 2.65s ease-in-out infinite;
}
.established .inbound::before { animation-delay: -1.2s; }
@keyframes signal {
  0%, 90%, 100% { opacity: 0; }
  15%, 70% { opacity: 1; }
  0% { transform: translateX(0); }
  90%, 100% { transform: translateX(525%); }
}
@media (forced-colors: active) {
  .signal-track { opacity: 1; border-top: 2px dashed currentColor; }
  .signal-track::after { top: -4px; }
  .established .signal-track { border-top-style: solid; }
  .established .signal-track::before { display: none; }
}
@container peer-detail (max-width: 525px) {
  .session-link { --device: 72px; --terminal: 22.5%; }
  .endpoint strong { font-size: 14px; }
  .endpoint code, .endpoint small, .endpoint small span { font-size: 11.5px; }
}
@container peer-detail (max-width: 345px) {
  .session-link { --device: 62px; --terminal: 24%; }
  .link-art { gap: 7px; }
  .link-mode { font-size: 11px; }
}
</style>
