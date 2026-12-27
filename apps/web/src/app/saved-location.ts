import type { ResourceWorkspaceTarget } from "../shared/events";
import type { Workspace } from "./navigation";

const key = "birdbox.location.v1";

export interface SavedLocation {
  workspace: Workspace;
  tab?: ResourceWorkspaceTarget;
  id?: string;
  nodeId?: string;
  peerId?: string;
}

export function clearLocation() {
  try { sessionStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
}

// Whitelist location IDs only. Never serialize an entire selection, which can
// carry search text or view-specific options, or any part of an editor.
export function saveLocation({ workspace, tab, id, nodeId, peerId }: SavedLocation) {
  try {
    sessionStorage.setItem(key, JSON.stringify({ workspace, tab, id, nodeId, peerId }));
  } catch { /* Browsing without storage still works. */ }
}

export function readLocation(workspaces: readonly { id: Workspace }[], tabs: readonly { id: ResourceWorkspaceTarget }[]): SavedLocation | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || "null");
    if (!value || typeof value !== "object") return null;
    const workspace = workspaces.find(row => row.id === value.workspace)?.id;
    if (!workspace) return null;
    const valid = (id: unknown) => typeof id === "string" && /^[a-zA-Z0-9_.:-]{1,192}$/.test(id) ? id : undefined;
    if (workspace === "resourceWorkspace") {
      const tab = tabs.find(row => row.id === value.tab)?.id;
      return { workspace, tab, id: tab && valid(value.id) };
    }
    if (workspace === "birdWorkspace") return { workspace, nodeId: valid(value.nodeId) };
    if (workspace === "sessionWorkspace") return { workspace, nodeId: valid(value.nodeId), peerId: valid(value.peerId) };
    return { workspace };
  } catch { return null; }
}
