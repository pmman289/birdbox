// Vite inserts the stylesheet links as soon as a dynamic import starts.
// Its preload cache remembers even failed URLs. Keep the links per view so
// retry (including after a new login) never opens a view without its styles.
function workspace<T>(importModule: () => Promise<T>): () => Promise<T> {
  const failed = new Set<HTMLLinkElement>();
  let pending: Promise<T> | undefined;

  function retrySheet(sheet: HTMLLinkElement) {
    return new Promise<void>(resolve => {
      const next = sheet.cloneNode(false) as HTMLLinkElement;
      next.addEventListener("load", () => { failed.delete(next); resolve(); }, { once: true });
      next.addEventListener("error", () => resolve(), { once: true });
      failed.delete(sheet);
      failed.add(next);
      sheet.replaceWith(next);
    });
  }

  async function load() {
    if (failed.size) {
      await Promise.all([...failed].map(retrySheet));
      if (failed.size) throw new Error("工作区样式加载失败");
    }
    const linked = () => document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]');
    const before = new Set(linked());
    const result = importModule();
    // Some browsers expose an empty CSSStyleSheet even on network failure.
    for (const sheet of linked()) {
      if (!before.has(sheet)) sheet.addEventListener("error", () => failed.add(sheet), { once: true });
    }
    return result;
  }

  return () => pending ??= load().finally(() => { pending = undefined; });
}

export const loadConsole = workspace(() => import("./ConsoleShell.vue"));
export const loadPolicyEditor = workspace(() => import("../resources/PolicyResourceDialog.vue"));
export const loadResources = workspace(() => import("../resources/ResourceWorkspace.vue"));
export const loadIbgp = workspace(() => import("../ibgp/IbgpWorkspace.vue"));
export const loadOspf = workspace(() => import("../ospf/OspfWorkspace.vue"));
export const loadBird = workspace(() => import("../operations/BirdWorkspace.vue"));
export const loadAudit = workspace(() => import("../audit/AuditWorkspace.vue"));
