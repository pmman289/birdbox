import { nextTick, type Ref } from "vue";

import type { AddressFamily } from "@birdbox/contracts/inventory";
import { scrollBehavior } from "../shared/motion";

export function firstInvalidControl(container: HTMLElement) {
  return container.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
    "input:invalid,select:invalid,textarea:invalid",
  );
}

export function sessionControl(container: HTMLElement, field: string, family?: AddressFamily): HTMLElement | null {
  const panel = family ? container.querySelector<HTMLElement>(`[data-family="${family}"]`) : container;
  return panel?.querySelector<HTMLElement>(`[id$="-${field}"]`)
    ?? panel?.querySelector<HTMLElement>(`[data-field="${field}"]`) ?? null;
}

export function policyControl(container: HTMLElement, family: AddressFamily | undefined, direction: string) {
  if (!family) return container.querySelector<HTMLElement>(".raw-options textarea");
  const panel = container.querySelector<HTMLElement>(`[data-family="${family}"]`);
  if (!panel) return null;
  const policy = panel.querySelector<HTMLElement>(direction === "import" ? '[data-direction="import"]' : '[data-direction="export"]');
  const target = direction === "raw" ? panel.querySelector<HTMLElement>('textarea[id$="-raw"]')
    : policy?.querySelector<HTMLElement>('select[id$="-formAction"], select[id$="-filterId"], textarea')
      ?? policy?.querySelector<HTMLElement>("button");
  return target && !target.matches(":disabled") ? target : panel.querySelector<HTMLElement>(".channel-enable-row input");
}

/** Native validation cannot focus a control in a hidden panel or collapsed
 * details block. Reveal its ancestors and wait for Vue to activate its tab. */
export async function revealSessionField(target: HTMLElement | null, active: Ref<AddressFamily>) {
  if (!target) return;
  for (let element = target.parentElement; element; element = element.parentElement) {
    if (element instanceof HTMLDetailsElement) element.open = true;
    const panel = element.dataset.family;
    if (panel === "ipv4" || panel === "ipv6") active.value = panel;
  }
  await nextTick();
  if (!target.isConnected || !target.getClientRects().length) return;
  target.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
  target.focus({ preventScroll: true });
  if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) {
    if (!target.validity.valid) target.reportValidity();
  }
}
