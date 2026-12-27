<script setup lang="ts">
import { useId } from "vue";
defineProps<{ kind: "node" | "peer" }>();
const id = useId();
</script>

<template>
  <svg class="network-device" viewBox="0 0 120 96" fill="none" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient :id="id + '-plate'" x2="0.88" y2="1">
        <stop stop-color="#708aff"/><stop offset="1" stop-color="#33347e"/>
      </linearGradient>
      <linearGradient :id="id + '-front'">
        <stop stop-color="#3949ac"/><stop offset=".48" stop-color="#26316a"/>
        <stop offset=".5" stop-color="#161c49"/><stop offset="1" stop-color="#2f3c86"/>
      </linearGradient>
      <radialGradient :id="id + '-ocean'" cx=".28" cy=".18" r=".9">
        <stop stop-color="#9fe1ff"/><stop offset=".52" stop-color="#646de5"/><stop offset="1" stop-color="#342e90"/>
      </radialGradient>
    </defs>
    <g v-if="kind === 'node'" stroke-linejoin="round">
      <path d="M9 68 60 43 111 68 60 93Z" stroke="#839fff" stroke-opacity=".38" stroke-dasharray="3 3"/>
      <g v-for="level in [1,0]" :key="level" :transform="'translate(0,' + 20 * level + ')'">
        <path d="M16 30 60 52 104 30 V46L60 68 16 46Z" :fill="'url(#' + id + '-front)'" stroke="#748dfe" stroke-width="1.5"/>
        <path d="M16 30 60 8 104 30 60 52Z" :fill="'url(#' + id + '-plate)'" stroke="#b1d6ff" stroke-width="1.6"/>
        <path d="m60 52 0 15" stroke="#576acd" stroke-width="1.5"/>
        <path d="m26 43 13 6.5m5 2.5 7 3.5" stroke="#91b5ff" stroke-width="2.5" stroke-linecap="round"/>
        <g fill="#b7e9ff">
          <circle v-for="i in 3" :key="i" :cx="100 - 6*i" :cy="41 + 3*i" r="1.8"/>
        </g>
      </g>
      <g stroke="#f5f8ff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="m43 30 18-9m-10 0h10l-1 5M77 30 59 39m10 0H59l1-5"/>
      </g>
    </g>
    <g v-else>
      <ellipse cx="60" cy="83" rx="32" ry="7" fill="#858fff" opacity=".12"/>
      <circle cx="60" cy="47" r="36" :fill="'url(#' + id + '-ocean)'" stroke="#aecfff" stroke-width="1.6"/>
      <g stroke="#d0e0ff" opacity=".78" stroke-width="1.4" transform="rotate(22 60 47)">
        <ellipse cx="60" cy="47" rx="19" ry="36"/>
        <path d="M60 11v72M24 47h72M29 29q31 13 62 0M29 65q31-13 62 0"/>
      </g>
      <path d="M25 49C-19 98 114 55 108 32q-1-4-13-4" stroke="#b9dfff" stroke-width="2"/>
      <circle cx="42" cy="25" r="3.5" fill="#f2fbff"/>
      <circle cx="85" cy="52" r="3.5" fill="#f2fbff"/>
    </g>
  </svg>
</template>

<style scoped>
.network-device { display: block; max-width: 100%; filter: drop-shadow(0 5px 10px #090d3255); }
</style>
