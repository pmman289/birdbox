<template>
  <svg class="flight-map" viewBox="0 0 640 570" fill="none" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="wing-top" x1="128" y1="70" x2="330" y2="278" gradientUnits="userSpaceOnUse">
        <stop stop-color="#91dbff"/><stop offset=".56" stop-color="#428eff"/><stop offset="1" stop-color="#2750ee"/>
      </linearGradient>
      <linearGradient id="wing-tip" x1="125" y1="67" x2="255" y2="260" gradientUnits="userSpaceOnUse">
        <stop stop-color="#beefff"/><stop offset="1" stop-color="#57afff"/>
      </linearGradient>
      <linearGradient id="bird-body" x1="164" y1="386" x2="414" y2="179" gradientUnits="userSpaceOnUse">
        <stop stop-color="#2036b5"/><stop offset=".56" stop-color="#315dff"/><stop offset="1" stop-color="#61b1ff"/>
      </linearGradient>
      <linearGradient id="tail-fold" x1="115" y1="460" x2="316" y2="291" gradientUnits="userSpaceOnUse">
        <stop stop-color="#467bfb"/><stop offset="1" stop-color="#152d9c"/>
      </linearGradient>
      <radialGradient id="flight-shadow">
        <stop stop-color="#4770e0" stop-opacity=".28"/><stop offset="1" stop-color="#4375fe" stop-opacity="0"/>
      </radialGradient>
      <g id="waypoint">
        <circle r="15" fill="currentColor" opacity=".1"/>
        <circle r="6" fill="var(--surface)" stroke="currentColor" stroke-width="2.5"/>
      </g>
    </defs>
    <g class="orbit" stroke="currentColor">
      <circle cx="320" cy="280" r="233" stroke-dasharray="3 6"/>
      <circle cx="320" cy="280" r="182"/>
      <ellipse cx="320" cy="280" rx="314" ry="134" transform="rotate(-24 320 280)"/>
      <path stroke-dasharray="4 6" d="M57 183 184 114 382 91 566 258 448 445 268 500 85 369Z"/>
      <path d="m57 183 206 116 185 146 82 34M85 369 263 299 382 91 493 59M268 500l-5-201 303-41"/>
      <path d="M67 274h12m-6-6v12m454 67h14m-7-7v14M245 42h12m-6-6v12m-94 420h10m-5-5v10"/>
    </g>
    <g fill="currentColor">
      <circle cx="57" cy="183" r="3"/><circle cx="85" cy="369" r="3.5"/>
      <circle cx="382" cy="91" r="3"/><circle cx="493" cy="59" r="2"/>
      <circle cx="268" cy="500" r="3"/><circle cx="530" cy="479" r="3"/>
    </g>
    <use href="#waypoint" x="566" y="258"/>
    <use href="#waypoint" x="448" y="445"/>
    <use href="#waypoint" x="90" y="244"/>
    <ellipse cx="294" cy="433" rx="174" ry="29" fill="url(#flight-shadow)"/>
    <g class="swift">
      <!-- The wing and the forked tail fold along the same diagonal as the wordmark. -->
      <path fill="#284cc2" d="m65 203 242 31 13 91Z"/>
      <path fill="#4567ee" d="m65 203 218 58 37 64Z"/>
      <path fill="url(#wing-top)" d="m121 65 253 126-47 132-77-49Z"/>
      <path fill="url(#wing-tip)" d="m121 65 129 209 74-25Z"/>
      <path fill="#1c40ce" d="m250 274 124-83-47 132Z"/>
      <path fill="#1432a7" d="m250 274 72-22 5 71Z"/>
      <path fill="url(#tail-fold)" d="m119 459 87-128 121-8Z"/>
      <path fill="#3054e6" d="m53 410 211-147 63 60Z"/>
      <path fill="url(#bird-body)" d="m53 410 351-248 61 1-138 160Z"/>
      <path fill="#2552df" d="m253 350 212-187-34 45-104 115Z"/>
      <path fill="#91d7ff" d="m404 162 61 1 48 31-88-6Z"/>
      <path fill="#2554cc" d="m425 188 88 6-82 14-104 115Z"/>
      <path fill="#1735a9" d="m465 163 48 31-49-13Z"/>
      <path d="m121 65 203 184 50-58m-321 219 351-248" stroke="white" stroke-opacity=".4"/>
    </g>
    <path class="flight-arc" d="M40 361C20 458 224 431 385 349S631 158 581 131" pathLength="100" stroke="currentColor" stroke-linecap="round" stroke-width="2"/>
  </svg>
</template>

<style scoped>
.flight-map { display: block; width: 100%; color: var(--accent); overflow: visible; }
.orbit { opacity: .23; }
.swift { transform-origin: center; animation: take-flight 900ms var(--ease) both; }
.flight-arc { stroke-dasharray: 8 92; animation: flight-route 5s ease-in-out 2 both; }
@keyframes take-flight {
  from { opacity: 0; transform: translate(-18px, 12px) scale(.97); }
  to { opacity: 1; transform: none; }
}
@keyframes flight-route {
  0% { stroke-dashoffset: 8; opacity: 0; }
  22%, 62% { opacity: .75; }
  88%, 100% { stroke-dashoffset: -95; opacity: 0; }
}
</style>
