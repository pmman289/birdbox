import { ref } from "vue";

export const motionKey = "birdbox-reduce-motion";
export const motionPreference = ref(typeof document !== "undefined" && document.documentElement.dataset.motion === "reduce");

export function reducedMotion(): boolean {
  return motionPreference.value || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function syncReducedMotion(reduce: boolean): void {
  motionPreference.value = reduce;
  document.documentElement.dataset.motion = reduce ? "reduce" : "system";
}

export function setReducedMotion(reduce: boolean): void {
  syncReducedMotion(reduce);
  try {
    window.localStorage.setItem(motionKey, reduce ? "reduce" : "system");
  } catch {
    // The current tab still honours the choice when storage is unavailable.
  }
}

export function scrollBehavior(): ScrollBehavior {
  return reducedMotion() ? "instant" : "smooth";
}
