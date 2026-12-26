import { onScopeDispose, ref } from "vue";
import type { IbgpDomain } from "@birdbox/contracts/inventory";
import { api } from "../shared/api-client";

type Layout = IbgpDomain["layout"];
interface LayoutOptions {
  selectedId: () => string | null;
  draft: () => IbgpDomain | null;
  stored: (id: string) => IbgpDomain | undefined;
  blocked: () => boolean;
  report: (message: string) => void;
  write?: (id: string, layout: Layout) => Promise<{ domain?: IbgpDomain }>;
}

/** Layout responses include the full domain. Adopt only the submitted cards
 * so an old response cannot replace other pending positions or a new draft. */
export function useIbgpLayout(options: LayoutOptions) {
  const pending = ref(false);
  const write = options.write ?? ((id, layout) => api<{ domain?: IbgpDomain }>(
    "/api/ibgp-domains/" + encodeURIComponent(id) + "/layout", {
      method: "PATCH", body: JSON.stringify({ layout }), mutationWait: false,
    },
  ));
  let disposed = false;
  onScopeDispose(() => { disposed = true; });

  async function save(nodeId?: string) {
    const id = options.selectedId();
    const draft = options.draft();
    if (!id || !draft || disposed || pending.value || options.blocked()) return;
    const positions = Object.entries(draft.layout).filter(([key]) => !nodeId || key === nodeId);
    if (!positions.length) return;
    const stored = options.stored(id);
    const snapshot = Object.fromEntries(positions.map(([key, point]) => [key, { ...point }]));
    pending.value = true;
    const current = () => options.selectedId() === id && options.draft() === draft;
    try {
      const response = await write(id, snapshot);
      if (disposed) return;
      for (const [key, position] of Object.entries(snapshot)) {
        const saved = response.domain?.layout[key] ?? position;
        if (stored && stored === options.stored(id)) stored.layout[key] = { ...saved };
        const local = draft.layout[key];
        if (current() && local?.x === position.x && local.y === position.y && local.locked === position.locked) {
          draft.layout[key] = { ...saved };
        }
      }
    } catch (cause) {
      if (!disposed && current()) options.report(cause instanceof Error ? cause.message : "保存拓扑位置失败");
    } finally {
      pending.value = false;
    }
  }

  return { pending, save };
}
