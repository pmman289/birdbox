<script setup lang="ts">
// Interpolate the contour lines between two cubic splines. The mesh is static;
// only the glints on the three routes and the bird's entrance are animated.
function contours(from: number[], to: number[], count: number) {
  return Array.from({ length: count }, (_, i) => {
    const t = i / count;
    const [x, y, ...coordinates] = from.map((value, j) => Math.round(value + (to[j]! - value) * t));
    return `M${x} ${y} C${coordinates.join(" ")}`;
  });
}

const distant = contours(
  [0, 436, 168, 510, 265, 620, 482, 536, 740, 436, 765, 332, 1040, 374, 1300, 414, 1410, 571, 1620, 450],
  [0, 788, 190, 721, 300, 640, 560, 693, 760, 734, 866, 765, 1084, 710, 1300, 655, 1490, 573, 1620, 609],
  42,
);
const crest = contours(
  [0, 546, 166, 433, 287, 488, 512, 600, 765, 726, 962, 729, 1184, 583, 1415, 431, 1480, 390, 1620, 403],
  [0, 700, 147, 902, 345, 908, 588, 808, 882, 687, 1106, 737, 1237, 782, 1412, 842, 1493, 850, 1620, 820],
  38,
);
const foreground = contours(
  [0, 654, 270, 790, 462, 778, 727, 650, 890, 571, 1050, 504, 1234, 590, 1428, 680, 1491, 648, 1620, 565],
  [0, 936, 138, 1055, 405, 1027, 704, 879, 866, 799, 1101, 919, 1240, 919, 1440, 920, 1590, 796, 1620, 784],
  30,
);

const waypoints = [[-12, 663], [202, 564], [488, 695], [736, 510], [1117, 595], [1486, 534]];
</script>

<template>
  <div class="flight-map" aria-hidden="true">
    <svg class="landscape" viewBox="0 0 1620 900" preserveAspectRatio="none" fill="none">
      <defs>
        <linearGradient id="ridge" x1=".4" y1="0" x2=".5" y2="1">
          <stop stop-color="var(--ridge-top)"/><stop offset="1" stop-color="var(--ridge-bottom)"/>
        </linearGradient>
        <linearGradient id="fold" x1=".5" y1="0" x2=".5" y2="1">
          <stop stop-color="var(--fold-top)"/><stop offset="1" stop-color="var(--fold-bottom)"/>
        </linearGradient>
        <linearGradient id="slope" x1="0" y1=".3" x2="1" y2=".8">
          <stop stop-color="var(--slope-top)"/><stop offset="1" stop-color="var(--slope-bottom)"/>
        </linearGradient>
        <path id="hop" d="M-12 663Q112 481 202 564Q360 326 736 510Q880 317 1117 595Q1335 290 1486 534T1700 464"/>
        <path id="return-hop" d="M-60 566Q153 322 488 695Q554 484 736 510Q1009 764 1117 595Q1460 840 1700 361"/>
      </defs>
      <path d="M0 388Q320 706 848 352T1620 440V925H0Z" fill="var(--haze)"/>
      <path :d="distant[0] + 'V940H0Z'" fill="url(#ridge)"/>
      <g stroke="var(--contour)" stroke-width=".85" opacity=".36"><path v-for="line in distant" :key="line" :d="line"/></g>
      <path :d="crest[0] + 'V940H0Z'" fill="url(#fold)"/>
      <g stroke="var(--contour)" stroke-width=".8" opacity=".52"><path v-for="line in crest" :key="line" :d="line"/></g>
      <path :d="foreground[0] + 'V940H0Z'" fill="url(#slope)"/>
      <g stroke="var(--contour)" opacity=".37"><path v-for="line in foreground" :key="line" :d="line"/></g>
      <g stroke="var(--flight-line)" stroke-width="1.4" opacity=".82">
        <use href="#hop"/><use href="#return-hop" stroke-dasharray="4 5"/>
      </g>
      <g class="flight-paths" stroke-width="3" stroke-linecap="round" stroke="var(--glint)">
        <use href="#hop" class="glint"/><use href="#return-hop" class="glint reverse"/>
      </g>
      <g v-for="[x, y] in waypoints" :key="x" :transform="`translate(${x} ${y})`" stroke="var(--glint)">
        <circle r="13" stroke-opacity=".54"/><circle r="6" fill="#5361ee" stroke-width="2"/>
      </g>
    </svg>
    <svg class="swift-scene" viewBox="0 0 680 546" fill="none">
      <defs>
        <linearGradient id="wing-light" x1="0" y1="0" x2=".7" y2="1">
          <stop stop-color="#e3f6ff"/><stop offset=".35" stop-color="#9edaff"/><stop offset="1" stop-color="#6165f8"/>
        </linearGradient>
        <linearGradient id="wing-facet" x2="1" y2=".86">
          <stop stop-color="#97dcff"/><stop offset=".55" stop-color="#6870ff"/><stop offset="1" stop-color="#3732b7"/>
        </linearGradient>
        <linearGradient id="swift-body" x1=".86" y1=".12" x2=".28" y2=".85">
          <stop stop-color="#8fc5ff"/><stop offset=".55" stop-color="#5b60f5"/><stop offset="1" stop-color="#352fba"/>
        </linearGradient>
        <linearGradient id="swift-depth" x1="0" y1="1" x2="1" y2="0">
          <stop stop-color="var(--feather-shadow)"/><stop offset="1" stop-color="var(--feather-light)"/>
        </linearGradient>
      </defs>
      <g class="airflow" stroke="var(--flight-line)" stroke-width="1">
        <circle cx="338" cy="262" r="224" stroke-dasharray="2 7"/>
        <path d="M112 218A230 230 0 0 1 524 137M559 307A226 226 0 0 1 175 420"/>
        <ellipse cx="340" cy="270" rx="323" ry="110" transform="rotate(-24 340 270)"/>
        <path d="M71 116h12m-6-6v12M558 72h12m-6-6v12M598 278h12m-6-6v12M37 311h12m-6-6v12"/>
      </g>
      <g fill="var(--flight-line)">
        <circle cx="112" cy="218" r="3.5"/><circle cx="559" cy="307" r="3"/>
        <circle cx="524" cy="137" r="3"/><circle cx="163" cy="425" r="2"/>
      </g>
      <g class="swift">
        <path fill="#3f39ba" d="m92 202 245 24 37 104Z"/>
        <path fill="#5b58e4" d="m92 202 242 56 40 72Z"/>
        <g class="wing">
          <path fill="url(#wing-facet)" d="m124 61 278 127-64 147-82-65Z"/>
          <path fill="url(#wing-light)" d="m124 61 132 209 92-21Z"/>
          <path fill="#3236c0" d="m256 270 146-82-64 147Z"/>
          <path fill="#292394" d="m256 270 102-31-20 96Z"/>
          <path d="M124 61 348 249 402 188" stroke="white" opacity=".58"/>
        </g>
        <path fill="url(#swift-depth)" d="m154 457 87-145 121-8Z"/>
        <path fill="#3b35b9" d="M154 457 303 309 241 312Z"/>
        <path fill="url(#swift-body)" d="M62 412 433 150 501 151 362 304Z"/>
        <path fill="url(#swift-depth)" d="M62 412 461 180 362 304Z"/>
        <path fill="#80acff" d="m433 150 68 1 61 36-101-7Z"/>
        <path fill="#3d40cd" d="m461 180 101 7-87 9-113 108Z"/>
        <path fill="var(--beak)" d="m501 151 61 36-66-15Z"/>
        <path fill="#f0f5ff" d="m433 150 68 1-65 3L62 412Z" opacity=".75"/>
      </g>
    </svg>
  </div>
</template>

<style scoped>
.flight-map {
  --feather-shadow: #241976; --feather-light: #5255dc; --beak: #22237d;
  --ridge-top: #9faaf0; --ridge-bottom: #7786cf;
  --fold-top: #7488ea; --fold-bottom: #414dba;
  --slope-top: #414aae; --slope-bottom: #1a245c;
  --haze: #acacf64d; --glint: #deecff; --flight-line: #5662c5;
  --contour: #d5e2ff92;
  position: absolute; inset: 0; overflow: hidden;
  background: radial-gradient(ellipse at 28% 46%, #fff5ec 0%, transparent 48%), linear-gradient(155deg,#c4d8ff 0%,#eceaff 40%,#c1cafa 80%);
}
html[data-theme="dark"] .flight-map {
  --feather-shadow: #3532a9; --feather-light: #798cff; --beak: #b8ddff;
  --ridge-top: #42488e; --ridge-bottom: #283269;
  --fold-top: #323b88; --fold-bottom: #182452;
  --slope-top: #1b2659; --slope-bottom: #0b112c;
  --haze: #5159c74f; --flight-line: #96adff; --glint: #aff0ff;
  --contour: #95afff75;
  background: radial-gradient(ellipse at 28% 50%, #424691 0%, transparent 52%), linear-gradient(160deg,#0e1739 0%,#17245a 60%,#2c316d 100%);
}
.landscape { position: absolute; inset: 0; width: 100%; height: 100%; }
.airflow { opacity: .38; }
.swift-scene {
  position: absolute; left: var(--scene-center); top: 41%; transform: translate(-50%, -50%);
  width: min(48vw, 78svh, 850px); max-height: 76%;
}
.swift { filter: drop-shadow(0 24px 21px #282e9429); animation: arrive 1.1s var(--ease); }
.wing { transform-origin: 355px 268px; animation: unfold 1.2s var(--ease); }
.glint { stroke-dasharray: 35 2700; animation: connect 4.8s ease-out both; }
.glint.reverse { animation-direction: reverse; }
@keyframes arrive {
  from { transform: translate(-66px, 40px) rotate(-6deg); opacity: 0; }
  75% { transform: translate(0, -5px); }
}
@keyframes unfold { from { transform: rotate(-22deg) scaleY(.6); } }
@keyframes connect {
  from { stroke-dashoffset: 80; opacity: 0; }
  12%, 80% { opacity: 1; }
  to { stroke-dashoffset: -2300; opacity: 0; }
}
@media (max-width: 880px) {
  .swift-scene {
    left: 50%; top: calc(max(18px, env(safe-area-inset-top)) + 48px + var(--art-height) / 2);
    width: min(75vw, var(--art-height) * 1.37);
  }
  .landscape { width: 160%; left: -12%; height: 74%; top: 26%; }
}
@media (max-height: 640px) and (max-width: 880px) { .swift-scene { display: none; } }
@media (min-width: 660px) and (max-width: 880px) and (max-height: 540px) {
  .swift-scene { display: block; left: 24%; top: 48%; width: min(45vw, 76svh); }
}
@media (min-width: 600px) and (max-height: 560px) {
  .auth-setup .swift-scene { display: none; }
}
</style>
