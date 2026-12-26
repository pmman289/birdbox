import { scrollBehavior } from "./motion";
import { dispatchToast } from "./events";

type FormControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

function controlLabel(control: FormControl): string {
  const label = [...control.labels ?? []]
    .map((item) => {
      // A wrapped select includes every option in the label's textContent.
      const copy = item.cloneNode(true) as HTMLLabelElement;
      copy.querySelectorAll("select, input, textarea, small, [aria-hidden]").forEach((child) => child.remove());
      return copy.textContent?.replace(/\s+/g, " ").trim();
    })
    .find(Boolean);
  return label || control.getAttribute("aria-label") || control.name || control.id || "输入项";
}

function validationHint(control: FormControl): string {
  const validity = control.validity;
  if (validity.customError) return control.validationMessage;
  if (validity.badInput) return "请输入有效数值";
  if (validity.valueMissing) return control instanceof HTMLSelectElement ? "请选择一项" : "此项必填";
  if (control instanceof HTMLInputElement) {
    if (validity.rangeUnderflow) return `不能小于 ${control.min}`;
    if (validity.rangeOverflow) return `不能大于 ${control.max}`;
    if (validity.stepMismatch && (!control.step || control.step === "1")) return "请输入整数";
  }
  return control.validationMessage;
}

function clearCorrectedField(event: Event): void {
  const control = event.target;
  if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement)) return;
  if (!control.validity.valid || control.getAttribute("aria-invalid") !== "true") return;
  control.removeAttribute("aria-invalid");
  const field = control.closest(".field, .channel-enable-row, .toggle-row");
  if (!field?.querySelector('[aria-invalid="true"]')) field?.classList.remove("field-invalid");
}

export function clearFormValidation(form: HTMLFormElement): void {
  form.removeEventListener("input", clearCorrectedField);
  form.classList.remove("validation-attempted");
  form.querySelectorAll(".field-invalid").forEach((field) => field.classList.remove("field-invalid"));
  form.querySelectorAll('[aria-invalid="true"]').forEach((field) => field.removeAttribute("aria-invalid"));
}

export function revealAndFocus(control: HTMLElement): void {
  for (let details = control.closest("details"); details; details = details.parentElement?.closest("details") ?? null) {
    details.open = true;
  }
  requestAnimationFrame(() => {
    control.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
    control.focus({ preventScroll: true });
  });
}

export function markFieldInvalid(form: HTMLFormElement, control: HTMLElement): void {
  form.addEventListener("input", clearCorrectedField);
  form.classList.add("validation-attempted");
  control.setAttribute("aria-invalid", "true");
  control.closest(".field, .channel-enable-row, .toggle-row")?.classList.add("field-invalid");
  revealAndFocus(control);
}

export function validateForm(form: HTMLFormElement): boolean {
  if (form.checkValidity()) {
    clearFormValidation(form);
    return true;
  }
  clearFormValidation(form);
  form.addEventListener("input", clearCorrectedField);
  form.classList.add("validation-attempted");
  const controls = [...form.querySelectorAll<FormControl>("input:invalid, select:invalid, textarea:invalid")];
  for (const control of controls) {
    control.setAttribute("aria-invalid", "true");
    control.closest(".field, .channel-enable-row, .toggle-row")?.classList.add("field-invalid");
  }
  const first = controls[0];
  if (!first) return false;
  dispatchToast(`请检查“${controlLabel(first)}”。${validationHint(first)}`, "error");
  revealAndFocus(first);
  return false;
}

export function presentFormError(
  form: HTMLFormElement,
  error: unknown,
  mappings: ReadonlyArray<readonly [RegExp, string]>,
): void {
  const message = error instanceof Error ? error.message : "表单提交失败";
  const fieldId = mappings.find(([pattern]) => pattern.test(message))?.[1];
  const control = fieldId ? form.querySelector<HTMLElement>(`#${CSS.escape(fieldId)}`) : null;
  if (control) markFieldInvalid(form, control);
  dispatchToast(message, "error");
}
