<script lang="ts">
const paths = {
  copy: "M9 9h12v12H9zM15 6V3H3v12h3",
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2c-5.8 5.5-5.8 14.5 0 20 5.8-5.5 5.8-14.5 0-20Z",
  network: "M9 3h6v5H9zM2 16h6v5H2zM16 16h6v5h-6zM12 8v4M5 16v-4h14v4",
  topology: "M14.5 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M7.5 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M21.5 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M10.6 7.2l-4.4 8.4m7.2-8.4 4.4 8.4M7.5 18h9",
  inventory: "m12 2 9 5-9 5-9-5zM3 7v10l9 5 9-5V7M12 12v10M7.5 4.5l9 5",
  search: "M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0M16 16l5 5",
  refresh: "M20 10a8.4 8.4 0 0 0-14-4L3 9m0-5v5h5M4 14a8.4 8.4 0 0 0 14 4l3-3m0 5v-5h-5",
  sun: "M16.5 12a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
  moon: "M20.8 14.5A9.2 9.2 0 0 1 9.5 3.2a9.1 9.1 0 1 0 11.3 11.3Z",
  settings: "M9.8 3h4.4l.6 2.3 1.8 1 2.3-.6 2.2 3.8-1.7 1.7v2l1.7 1.6-2.2 3.7-2.3-.6-1.8 1-.6 2.2H9.8l-.6-2.2-1.8-1-2.3.6-2.2-3.7 1.7-1.6v-2L2.9 9.5l2.2-3.8 2.3.6 1.8-1zM15.3 12a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 1 1 6.6 0",
  logout: "M10 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h5M10 12h11m-4-4 4 4-4 4",
  user: "M16 7.5a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4.5 21v-1a5 5 0 0 1 5-5h5a5 5 0 0 1 5 5v1",
  lock: "M7 10V7a5 5 0 1 1 10 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2M12 14v3",
  eye: "M2 12C6 3 18 3 22 12 18 21 6 21 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  eyeOff: "M3 3l18 18M7 6.5A13 13 0 0 0 2 12c2 4 7 8 13 6.2M10 5.6C15 4.5 20 8 22 12a12 12 0 0 1-3 4M10 10a3 3 0 0 0 4 4",
  check: "m5 12 4.5 4.5L19 7",
  close: "M6 6l12 12M6 18 18 6",
  arrowUp: "M12 20V4m-7 7 7-7 7 7",
  arrowDown: "M12 4v16m-7-7 7 7 7-7",
  next: "m9 5 7 7-7 7",
  down: "m5 9 7 7 7-7",
  back: "m11 5-7 7 7 7M4 12h16",
  forward: "M4 12h16m-7-7 7 7-7 7",
  go: "m5 19 14-14M6 5h13v13",
  enter: "M20 5v10H4m5-5-5 5 5 5",
  server: "M4 3h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM4 14h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1ZM7 6.5h.5M7 17.5h.5",
  edit: "M14.5 5.5l4 4M4 16 16.5 3.5a1.4 1.4 0 0 1 2 0l2 2a1.4 1.4 0 0 1 0 2L8 20l-5 1zM13 21h8",
  routes: "M8 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M21 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M8 18h9a3 3 0 0 0 0-6H7a3 3 0 0 1 0-6h9",
  activity: "M2 12h5l3.5-9L14 21l3-9h5",
  shield: "M12 2 4 5v6q0 7 8 11 8-4 8-11V5zM8.5 12l2.4 2.4L16 9.3",
  policy: "M9 7 3 12l6 5m6-10 6 5-6 5M13.5 4l-3 16",
  filter: "M3 5h18l-7 8v6l-4 2v-8Z",
  direct: "M4 6h16M4 12h12M4 18h8M17 14l4 4-4 4",
  transfer: "M3 8h17l-4-4M21 16H4l4 4",
  layers: "m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5",
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  settings2: "M3 7h3m4 0h11M3 17h11m4 0h3M10 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  info: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5M12 7.5v.2",
  warning: "M10.5 4.5a1.7 1.7 0 0 1 3 0l8 14a1.7 1.7 0 0 1-1.5 2.5H4a1.7 1.7 0 0 1-1.5-2.5zM12 9v5m0 3v.1",
  plus: "M12 4v16M4 12h16",
  minus: "M4 12h16",
  fit: "M4 9V4h5M15 4h5v5M4 15v5h5M15 20h5v-5",
  link: "M10 13a5 5 0 0 0 7 .5l3-3a5 5 0 1 0-7-7l-1.5 1.6M14 11a5 5 0 0 0-7-.5l-3 3a5 5 0 1 0 7 7l1.5-1.6",
  pause: "M8 5v14M16 5v14",
  start: "M6 4v16l14-8z",
  inbound: "M18 6 6 18M6 8v10h10",
  outbound: "M6 18 18 6M8 6h10v10",
};

export type IconName = keyof typeof paths;
</script>

<script setup lang="ts">
defineProps<{ name: IconName; size?: number }>();
</script>

<template>
  <svg class="ui-icon" :width="size ?? 18" :height="size ?? 18" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
    aria-hidden="true" focusable="false">
    <path :d="paths[name]" />
  </svg>
</template>
