<script setup lang="ts">
import type { ManagedNode } from "@birdbox/contracts/inventory";
import type { DashboardPeer } from "@birdbox/contracts/api";

defineProps<{ peer: DashboardPeer; node: ManagedNode; established: boolean }>();
</script>

<template>
  <div class="session-link" :class="{ established }" aria-label="当前节点与 Peer 的会话关系">
    <div class="endpoint local">
      <small>本地节点</small>
      <strong>{{ node.name }}</strong>
      <code>{{ peer.session?.localAddress || node.igpAddress || "自动选择" }}</code>
      <span>{{ peer.session?.localAsn ? "AS" + peer.session.localAsn : "ASN 未设置" }}</span>
    </div>
    <div class="link-art" aria-hidden="true">
      <svg viewBox="0 0 60 60" fill="none">
        <path d="M3 42 30 28 57 42 30 56Z" fill="#609dff" opacity=".24"/>
        <g v-for="level in [16, 5]" :key="level" :transform="'translate(0 ' + level + ')'">
          <path fill="#3164db" d="m7 17 23 11v8L7 25z"/>
          <path fill="#214bbc" d="m30 28 23-11v8L30 36z"/>
          <path fill="#619aff" d="M7 17 30 6l23 11-23 11Z"/>
          <path stroke="#bce6ff" d="m7 17 23 11 23-11"/>
          <path stroke="#c1ffed" stroke-width="2" stroke-linecap="round" d="m12 23 .3.1m4 1.9 .3.1"/>
        </g>
        <path d="m21 21 7-3m-7 3 5 .5m-5-.5 1.5-3m9 8 7-3-5-.6m5 .6-1.6 3.2" stroke="white" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <div class="link-path"><i></i></div>
      <svg viewBox="0 0 60 60" fill="none">
        <circle cx="30" cy="30" r="28" fill="#609dff" opacity=".16"/>
        <circle cx="30" cy="30" r="21" fill="#437df1"/>
        <path d="M14 43A21 21 0 1 0 42 13Q48 39 14 43" fill="#2255d7"/>
        <g stroke="#e5f3ff" stroke-width="1.4">
          <ellipse cx="30" cy="30" rx="10" ry="21"/>
          <path d="M9 30h42M13 18q17 7 34 0M13 42q17-7 34 0M30 9v42"/>
        </g>
      </svg>
    </div>
    <div class="endpoint remote">
      <small>远端 Peer</small>
      <strong>{{ peer.address }}</strong>
      <code>TCP {{ peer.port }}</code>
      <span>AS{{ peer.asn }}</span>
    </div>
  </div>
</template>

<style scoped>
.session-link {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(150px, .85fr) minmax(0, 1fr);
  gap: 10px;
  align-items: center;
  padding: 18px 20px;
  border: 1px solid color-mix(in srgb, var(--accent-border) 55%, var(--line));
  border-radius: 12px;
  background: linear-gradient(115deg, var(--accent-soft), var(--surface-soft));
  isolation: isolate;
}
.session-link::before {
  content: ""; position: absolute; inset: 0; z-index: -1;
  background: radial-gradient(circle, var(--accent) 1px, transparent 1px) center / 15px 15px;
  mask-image: linear-gradient(90deg, transparent 6%, black 48%, transparent 94%); opacity: .21;
}
.endpoint { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.remote { text-align: right; justify-items: end; }
.endpoint small { color: var(--muted); font-size: 12px; }
.endpoint strong { font-size: 15px; }
.endpoint code { font: 12px/1.6 var(--font-mono); color: var(--ink-soft); }
.endpoint span { color: var(--accent-dark); font: 600 12px/1.6 var(--font-mono); }
.link-art { display: flex; align-items: center; }
.link-art svg { width: min(32%, 58px); filter: drop-shadow(0 4px 4px rgb(22 63 168 / 12%)); }
.link-path {
  flex: 1; height: 2px; position: relative;
  background: repeating-linear-gradient(90deg, var(--neutral) 0 4px, transparent 4px 8px);
}
.established .link-path { background: var(--accent-border); }
.link-path::before, .link-path::after { content: ""; position: absolute; top: -2px; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
.link-path::after { right: 0; }
.established .link-path i {
  position: absolute; top: -2px; width: 100%; height: 6px; animation: route-signal 1.8s ease-in-out 2;
  background: radial-gradient(circle at 3px, var(--positive-dot) 3px, transparent 3px); opacity: 0;
}
@keyframes route-signal {
  0% { transform: translateX(0); }
  22%, 78% { opacity: 1; }
  100% { transform: translateX(calc(100% - 6px)); }
}
@container peer-detail (max-width: 520px) {
  .session-link { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 12px; padding: 13px 15px; }
  .link-art { grid-row: 1; grid-column: 1/-1; }
  .link-art svg { width: 40px; }
  .endpoint strong { font-size: 14px; }
}
</style>
