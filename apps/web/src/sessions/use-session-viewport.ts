import { onBeforeUnmount, onMounted } from "vue";

// A mobile keyboard can shrink the visual viewport without changing the
// layout viewport. Recheck the actual focused control once the viewport moves.
export function useSessionViewport() {
  let frame: number | undefined;
  let previousWidth = innerWidth;
  let previousHeight = window.visualViewport?.height ?? innerHeight;
  function adjust() {
    frame = undefined;
    const target = document.activeElement;
    if (!(target instanceof HTMLElement) || !target.matches("input, textarea, select")
      || !target.closest(".ibgp-side-editor, .session-section") || target.closest("dialog")
      || window.innerWidth >= 1100 || !target.getClientRects().length) return;
    const viewport = window.visualViewport;
    const height = viewport?.height ?? innerHeight;
    const top = (viewport?.offsetTop ?? 0) + Math.min(64, height * 0.2);
    const bottom = (viewport?.offsetTop ?? 0) + height - Math.min(72, height * 0.2);
    const bounds = target.getBoundingClientRect();
    if (bounds.top >= top && bounds.bottom <= bottom) return;
    const offset = Math.max(0, (bottom - top - bounds.height) / 2);
    window.scrollBy({ top: bounds.top - top - offset, behavior: "instant" });
  }
  function schedule() {
    if (frame === undefined) frame = requestAnimationFrame(adjust);
  }
  function resize() {
    const height = window.visualViewport?.height ?? innerHeight;
    // A width-only reflow must not undo a deliberate scroll back to the
    // toolbar just because a form field still owns focus.
    const keyboard = height < innerHeight - 80 || (innerWidth === previousWidth && height < previousHeight - 80);
    if (keyboard || (height < 500 && height < previousHeight)) schedule();
    previousWidth = innerWidth;
    previousHeight = height;
  }
  function focus() {
    const height = window.visualViewport?.height ?? innerHeight;
    if (height < innerHeight - 80 || height < 500) schedule();
  }
  onMounted(() => {
    window.visualViewport?.addEventListener("resize", resize);
    window.addEventListener("resize", resize);
    document.addEventListener("focusin", focus);
  });
  onBeforeUnmount(() => {
    window.visualViewport?.removeEventListener("resize", resize);
    window.removeEventListener("resize", resize);
    document.removeEventListener("focusin", focus);
    if (frame !== undefined) cancelAnimationFrame(frame);
  });
}
