import { ref, watch, type Ref } from "vue";
import { scrollBehavior } from "../shared/motion";

/** Track the section in view whether the editor or the whole page scrolls. */
export function useEditorNavigation(form: Ref<HTMLFormElement | null>) {
  const currentSection = ref("basics");

  watch(form, (element, _, cleanup) => {
    const panel = element?.parentElement;
    if (!element || !panel) return;
    const sections = Array.from(element.querySelectorAll<HTMLElement>("[data-workflow-section]")).reverse();
    const actions = element.querySelector<HTMLElement>(".protocol-action-bar");
    const nav = element.querySelector<HTMLElement>(".protocol-workflow");
    let frame = 0;
    function update() {
      frame = 0;
      if (!nav?.offsetHeight || !panel || !actions) return;
      const bounds = panel.getBoundingClientRect();
      // In a short viewport the step bar scrolls away with the form.
      const top = Math.max(0, bounds.top, nav.getBoundingClientRect().bottom);
      const bottom = Math.min(innerHeight, bounds.bottom, actions.getBoundingClientRect().top);
      if (top >= bottom) return;
      // The final review can be shorter than the remaining viewport.
      const selected = sections.find(section =>
        section.getBoundingClientRect().top < (section.dataset.workflowSection === "review" ? bottom - 12 : top + 48));
      currentSection.value = selected?.dataset.workflowSection ?? "basics";
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(update);
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    observer.observe(panel);
    window.addEventListener("resize", schedule);
    panel.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("scroll", schedule, { passive: true });
    cleanup(() => {
      observer.disconnect();
      panel.removeEventListener("scroll", schedule);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
    });
  }, { flush: "post" });

  function focusWorkflowStep(id: string) {
    const target = form.value?.querySelector<HTMLElement>(`[data-workflow-section="${id}"]`);
    if (!target) return;
    currentSection.value = id;
    target.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
    target.focus({ preventScroll: true });
  }

  return { currentSection, focusWorkflowStep };
}
