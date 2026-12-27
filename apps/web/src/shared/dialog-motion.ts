import { reducedMotion } from "./motion";

type Dialog = HTMLDialogElement | null | undefined;

const leaving = new WeakMap<HTMLDialogElement, { controller: AbortController; finished: Promise<void> }>();

/** The browser keeps open=true during exit, even though the user is done. */
export function isDialogActive(dialog: Dialog): boolean {
  return !!dialog?.open && !leaving.has(dialog);
}

export function waitForDialogExit(dialog: HTMLDialogElement): Promise<void> | undefined {
  return leaving.get(dialog)?.finished;
}

export function showDialog(dialog: Dialog): void {
  if (!dialog) return;
  // A second request can reuse the same editor while it is fading out.
  leaving.get(dialog)?.controller.abort();
  if (!dialog.open) dialog.showModal();
}

/** Keep the native modal, its backdrop and its contents together until the
 * fade ends. The browser then restores focus and emits the usual close event. */
export function closeDialog(dialog: Dialog, afterClose?: () => void): void {
  if (!dialog?.open) {
    afterClose?.();
    return;
  }
  if (leaving.has(dialog)) return;
  const close = () => {
    dialog.close();
    afterClose?.();
  };
  if (reducedMotion() || document.hidden || !dialog.isConnected) return close();

  dialog.dataset.closing = "";
  const fade = dialog.getAnimations?.().find(animation =>
    "transitionProperty" in animation && animation.transitionProperty === "opacity");
  if (!fade) {
    delete dialog.dataset.closing;
    return close();
  }

  const controller = new AbortController();
  const { signal } = controller;
  const finish = () => {
    if (signal.aborted) return;
    controller.abort();
    if (dialog.open && dialog.isConnected) close();
  };
  // Repeated Escape, Enter or pointer input must not submit a closing form
  // or run its discard confirmation twice.
  const block = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of ["cancel", "click", "keydown", "submit"]) {
    dialog.addEventListener(type, block, { capture: true, signal });
  }
  document.addEventListener("visibilitychange", finish, { signal });
  signal.addEventListener("abort", () => {
    leaving.delete(dialog);
    delete dialog.dataset.closing;
  });
  leaving.set(dialog, { controller, finished: fade.finished.then(finish, finish) });
}
