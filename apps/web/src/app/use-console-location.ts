import { shallowRef, watch, type Ref } from "vue";
import type { DashboardResponse } from "@birdbox/contracts/api";
import { resourceTabs } from "../resources/resource-tabs";
import { resourceCatalog } from "../shared/resource-catalog";
import { dispatchToast, type ResourceSelection } from "../shared/events";
import { clearLocation, readLocation, saveLocation } from "./saved-location";
import { workspaces, type Workspace } from "./navigation";

type Restore = {
  active: Ref<Workspace>;
  birdNode: Ref<string | undefined>;
  dashboard: Readonly<Ref<DashboardResponse | null>>;
  open: (id: Workspace) => void;
  resource: (selection: ResourceSelection) => void;
  session: (nodeId: string, peerId: string | null) => Promise<boolean>;
};

export function useConsoleLocation({ active, dashboard, open, resource, session, birdNode }: Restore) {
  let previous = readLocation(workspaces, resourceTabs);
  const current = shallowRef<ResourceSelection>();
  const fallback = () => dispatchToast("上次查看的对象已删除或当前无权访问，已返回可用的列表。", "error");

  // Resolve only after a fresh, authorized inventory has arrived. If a user
  // already picked another workspace during the load, keep that choice.
  watch([active, dashboard], ([workspace, snapshot]) => {
    if (workspace !== "sessionWorkspace") previous = null;
    if (!snapshot || !previous) return;
    const place = previous;
    previous = null;
    if (place.workspace === "resourceWorkspace") {
      const target = place.tab ?? "nodes";
      const found = place.id && resourceCatalog(snapshot.inventory)[target].some(item => item.id === place.id);
      if (place.id && !found) fallback();
      current.value = { target, id: found ? place.id : undefined };
      resource(current.value);
    } else if (place.workspace === "sessionWorkspace") {
      const { nodeId, peerId } = place;
      if (!nodeId) return;
      if (!snapshot.inventory.nodes.some(node => node.id === nodeId)
        || (peerId && !snapshot.inventory.peers.some(peer => peer.nodeId === nodeId && !peer.managedBy && peer.id === peerId))) {
        fallback();
      } else if (nodeId !== snapshot.selection.nodeId || (peerId && peerId !== snapshot.selection.peerId)) {
        void session(nodeId, peerId ?? null);
      }
    } else if (place.workspace === "birdWorkspace") {
      if (place.nodeId && !snapshot.inventory.nodes.some(node => node.id === place.nodeId)) fallback();
      else birdNode.value = place.nodeId;
      open(place.workspace);
    } else open(place.workspace);
  });
  watch([active, current, () => dashboard.value?.selection, birdNode], ([workspace, selected, selection]) => {
    if (!selection) return;
    if (workspace === "resourceWorkspace") saveLocation({ workspace, tab: selected?.target, id: selected?.id });
    else if (workspace === "sessionWorkspace") saveLocation({ workspace, nodeId: selection.nodeId ?? undefined, peerId: selection.peerId ?? undefined });
    else if (workspace === "birdWorkspace") saveLocation({ workspace, nodeId: birdNode.value });
    else saveLocation({ workspace });
  }, { flush: "post" });

  return { locate: (value: ResourceSelection) => { current.value = value; }, clearLocation };
}
