import test from "node:test";
import assert from "node:assert/strict";

import { closeDialog, isDialogActive, showDialog, waitForDialogExit } from "../apps/web/src/shared/dialog-motion.ts";
import { createMutationWaitController, resetFormPending, setFormPending } from "../apps/web/src/shared/interaction-state.ts";
import { motionPreference } from "../apps/web/src/shared/motion.ts";

function dialogFixture(t) {
  const media = { matches: false };
  const doc = Object.assign(new EventTarget(), { hidden: false });
  for (const [name, value] of Object.entries({ document: doc, window: { matchMedia: () => media } })) {
    const original = globalThis[name];
    globalThis[name] = value;
    t.after(() => {
      if (original === undefined) delete globalThis[name];
      else globalThis[name] = original;
    });
  }
  const fade = Promise.withResolvers();
  const dialog = Object.assign(new EventTarget(), {
    open: true, isConnected: true, dataset: {},
    showModal() { this.open = true; },
    close() { this.open = false; },
    getAnimations: () => [{ transitionProperty: "opacity", finished: fade.promise }],
  });
  return { dialog, fade, doc, media };
}

test("dialog exit holds the modal and its contents, blocking repeated actions until the fade ends", async t => {
  const { dialog, fade } = dialogFixture(t);
  const cleanup = t.mock.fn(() => assert.equal(dialog.open, false));
  closeDialog(dialog, cleanup);
  closeDialog(dialog, cleanup);
  assert.equal(dialog.open, true);
  assert.equal(dialog.dataset.closing, "");
  assert.equal(isDialogActive(dialog), false);
  for (const type of ["cancel", "click", "keydown", "submit"]) {
    assert.equal(dialog.dispatchEvent(new Event(type, { cancelable: true })), false);
  }
  assert.equal(cleanup.mock.callCount(), 0);
  const exited = waitForDialogExit(dialog);
  assert.ok(exited);
  fade.resolve();
  await exited;
  assert.equal(waitForDialogExit(dialog), undefined);
  assert.equal(cleanup.mock.callCount(), 1);
  assert.equal("closing" in dialog.dataset, false);
  assert.equal(dialog.dispatchEvent(new Event("click", { cancelable: true })), true);
});

test("reopening cancels the previous exit and its deferred cleanup", async t => {
  const { dialog, fade } = dialogFixture(t);
  const cleanup = t.mock.fn();
  closeDialog(dialog, cleanup);
  showDialog(dialog);
  fade.resolve();
  await fade.promise;
  assert.equal(dialog.open, true);
  assert.equal(isDialogActive(dialog), true);
  assert.equal("closing" in dialog.dataset, false);
  assert.equal(cleanup.mock.callCount(), 0);
});

test("a hidden tab or interrupted transition releases the modal exactly once", async t => {
  const { dialog, doc, fade } = dialogFixture(t);
  const cleanup = t.mock.fn();
  closeDialog(dialog, cleanup);
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(dialog.open, false);
  fade.reject(new Error("interrupted"));
  await fade.promise.catch(() => {});
  assert.equal(cleanup.mock.callCount(), 1);
});

test("system and app reduced motion and a missing transition close immediately", t => {
  const { dialog, media } = dialogFixture(t);
  t.after(() => { motionPreference.value = false; });
  for (const [system, app] of [[true, false], [false, true], [false, false]]) {
    media.matches = system;
    motionPreference.value = app;
    if (!system && !app) dialog.getAnimations = () => [];
    showDialog(dialog);
    closeDialog(dialog);
    assert.equal(dialog.open, false);
    assert.equal("closing" in dialog.dataset, false);
  }
});

function fakeForm(inert = false) {
  const attributes = new Map(inert ? [["inert", ""]] : []);
  return {
    dataset: {},
    inert,
    setAttribute(name, value) { attributes.set(name, value); },
    removeAttribute(name) { attributes.delete(name); },
    hasAttribute(name) { return attributes.has(name); },
  };
}

test("restores a pending form after an operation fails", () => {
  const form = fakeForm();
  setFormPending(form, true);
  assert.equal(form.inert, true);
  assert.equal(form.hasAttribute("aria-busy"), true);

  setFormPending(form, false);
  assert.equal(form.inert, false);
  assert.equal(form.hasAttribute("inert"), false);
  assert.equal(form.hasAttribute("aria-busy"), false);
  assert.equal("pendingInert" in form.dataset, false);
});

test("keeps nested operations pending until every operation finishes", () => {
  const form = fakeForm();
  setFormPending(form, true);
  setFormPending(form, true);
  setFormPending(form, false);
  assert.equal(form.inert, true);
  setFormPending(form, false);
  assert.equal(form.inert, false);
});

test("force-resets state left by an interrupted resource edit", () => {
  const form = fakeForm(true);
  form.dataset.pendingInert = "false";
  form.setAttribute("aria-busy", "true");
  resetFormPending(form);
  assert.equal(form.inert, false);
  assert.equal(form.hasAttribute("inert"), false);
  assert.equal(form.hasAttribute("aria-busy"), false);
});

test("can start a new operation after a pending form is reset for reopening", () => {
  const form = fakeForm();
  setFormPending(form, true);
  resetFormPending(form);
  setFormPending(form, true);
  setFormPending(form, false);
  assert.equal(form.inert, false);
  assert.equal(form.hasAttribute("inert"), false);
  assert.equal(form.hasAttribute("aria-busy"), false);
});

test("keeps the latest mutation wait message visible until all operations finish", () => {
  const dialog = {
    open: false,
    showCount: 0,
    closeCount: 0,
    showModal() { this.open = true; this.showCount += 1; },
    close() { this.open = false; this.closeCount += 1; },
  };
  const title = { textContent: "" };
  const detail = { textContent: "" };
  const controller = createMutationWaitController(dialog, title, detail);
  const first = controller.begin({ title: "正在应用会话变更", detail: "请等待" });
  assert.equal(dialog.open, true);
  assert.equal(dialog.showCount, 1);
  assert.equal(title.textContent, "正在应用会话变更");

  const second = controller.begin({ title: "正在更新状态", detail: "仍在处理" });
  assert.equal(dialog.showCount, 1);
  assert.equal(title.textContent, "正在更新状态");
  controller.end(second);
  assert.equal(dialog.open, true);
  assert.equal(title.textContent, "正在应用会话变更");
  assert.equal(detail.textContent, "请等待");
  controller.end(first);
  assert.equal(dialog.open, false);
  assert.equal(dialog.closeCount, 1);
});
