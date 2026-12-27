import { ref, watch, type Ref } from "vue";
import type { StaticRoutesResponse } from "@birdbox/contracts/api";
import { api } from "../shared/api-client";
import { closeDialog, isDialogActive, showDialog } from "../shared/dialog-motion";

import { useLatestRead } from "../shared/use-latest-read";
export { useLatestRead } from "../shared/use-latest-read";

export function useRuntimeDialog<T, Detail = StaticRoutesResponse>(
  dialog: Readonly<Ref<HTMLDialogElement | undefined>>,
  base: () => string, path: () => string | null, timeoutMs = 35_000,
) {
  const status = useLatestRead<T>(signal => api<T>(base() + "/runtime", { signal, timeoutMs }));
  const query = useRuntimeQuery<Detail>(dialog, path);
  function reset() {
    status.reset();
    query.reset();
  }
  function show(initialize: () => void) {
    // Switching targets must finish initialization before the path watcher runs.
    dialog.value?.close();
    reset();
    initialize();
    showDialog(dialog.value);
    void status.refresh();
    query.load();
  }
  function close() {
    status.cancel();
    query.cancel();
    closeDialog(dialog.value, reset);
  }
  return { status, query, show, close };
}

/** A selection change triggers one immediate lookup. Typing in the target
 * field only clears the previous result until the user submits the query. */
export function useRuntimeQuery<T = StaticRoutesResponse>(
  dialog: Readonly<Ref<HTMLDialogElement | undefined>>,
  path: () => string | null,
) {
  const target = ref("");
  const query = useLatestRead<T>(signal => {
    const url = path();
    if (!url) throw new Error("请选择可用的节点和查询范围。");
    const suffix = target.value.trim() ? "&" + new URLSearchParams({ target: target.value.trim() }) : "";
    return api<T>(url + suffix, { signal, timeoutMs: 35_000 });
  });
  function load() {
    query.reset();
    if (isDialogActive(dialog.value) && path()) void query.refresh();
  }
  // Initialization takes place while the dialog is closed. A queued watcher
  // would run after showModal(), doubling the initial request.
  watch(path, load, { flush: "sync" });
  watch(target, query.reset, { flush: "sync" });
  return { ...query, target, load };
}

export function runtimePath(base: string, params: Record<string, string>, action: "routes" | "roas" = "routes") {
  if (Object.values(params).some(value => !value)) return null;
  return base + "/" + action + "?" + new URLSearchParams(params);
}

export const runtimeLabels = {
  up: "运行中", down: "未运行", start: "启动中", disabled: "配置已停用",
  not_configured: "协议未加载", error: "节点检查失败", unknown: "未知",
};
