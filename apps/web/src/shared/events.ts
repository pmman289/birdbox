import type { PolicyUseLocation } from "@birdbox/contracts/policy-uses";
import type { DashboardResponse } from "@birdbox/contracts/api";

export type ToastType = "" | "success" | "error";

export interface ToastEventDetail {
  message: string;
  type?: ToastType;
}

export interface MutationStartEventDetail {
  requestId: number;
  presentation: { title: string; detail: string };
}

export interface AuthShowEventDetail {
  configured: boolean;
  authenticated: false;
  username: "admin";
  setupTokenRequired?: boolean;
}

export interface DashboardUpdatedEventDetail {
  dashboard: DashboardResponse;
  updatedAt: number;
}

export interface DashboardSelectionEventDetail {
  nodeId: string | null;
  peerId: string | null;
}

export interface IbgpFocus {
  domainId: string;
  adjacencyId: string;
  nodeId: string;
  sessionId: string;
  location?: PolicyUseLocation;
}

export interface BirdFocus {
  nodeId: string;
  protocol?: string;
}

export interface OspfFocus {
  domainId: string;
  nodeId: string;
  location?: PolicyUseLocation;
}

export type ResourceWorkspaceTarget = "nodes" | "peers" | "defines" | "statics" | "directs" | "kernels" | "pipes" | "functions" | "filters" | "rpki" | "sourcePolicies";
export type ResourceEditKind = ResourceWorkspaceTarget;
export interface ResourceSelection {
  target: ResourceWorkspaceTarget;
  keyword?: string;
  id?: string;
}

declare global {
  interface WindowEventMap {
    "birdbox:account-sessions-open": CustomEvent<void>;
    "birdbox:app-ready": CustomEvent<void>;
    "birdbox:authenticated": CustomEvent<void>;
    "birdbox:operation-failed": CustomEvent<{ id: string }>;
    "birdbox:auth-required": CustomEvent<void>;
    "birdbox:auth-show": CustomEvent<AuthShowEventDetail>;
    "birdbox:dashboard-loading": CustomEvent<{ loading: boolean }>;
    "birdbox:dashboard-selection": CustomEvent<DashboardSelectionEventDetail>;
    "birdbox:dashboard-updated": CustomEvent<DashboardUpdatedEventDetail>;
    "birdbox:protocol-details-open": CustomEvent<{ peerId: string }>;
    "birdbox:routes-open": CustomEvent<{ peerId: string }>;
    "birdbox:static-runtime-open": CustomEvent<{ id: string }>;
    "birdbox:source-policy-runtime-open": CustomEvent<{ id: string }>;
    "birdbox:system-runtime-open": CustomEvent<{ kind: "directs" | "kernels"; id: string }>;
    "birdbox:rpki-runtime-open": CustomEvent<{ id: string }>;
    "birdbox:pipe-runtime-open": CustomEvent<{ id: string }>;
    "birdbox:resource-edit": CustomEvent<{ kind: ResourceEditKind; id: string }>;
    "birdbox:resource-create": CustomEvent<{ kind: ResourceEditKind }>;
    "birdbox:resource-tab-select": CustomEvent<{ target: ResourceWorkspaceTarget }>;
    "birdbox:agent-batch-upgrade": CustomEvent<{ nodeIds: string[] }>;
    "birdbox:mutation-start": CustomEvent<MutationStartEventDetail>;
    "birdbox:mutation-end": CustomEvent<{ requestId: number }>;
    "birdbox:deployment-committed": CustomEvent<{ path: string; method: string }>;
    "birdbox:unknown-mutation-outcome": CustomEvent<{ path: string; method: string }>;
    "birdbox:toast": CustomEvent<ToastEventDetail>;
    "birdbox:workspace-bird-open": CustomEvent<BirdFocus>;
    "birdbox:workspace-resource-open": CustomEvent<ResourceSelection>;
    "birdbox:workspace-session-open": CustomEvent<{ nodeId: string; peerId: string }>;
  }
}

export function dispatchAuthRequired(): void {
  window.dispatchEvent(new CustomEvent("birdbox:auth-required"));
}

export function dispatchToast(message: string, type: ToastType = ""): void {
  window.dispatchEvent(new CustomEvent("birdbox:toast", { detail: { message, type } }));
}

export function locateBird(nodeId: string, protocol?: string) {
  window.dispatchEvent(new CustomEvent("birdbox:workspace-bird-open", { detail: { nodeId, protocol } }));
}

export function locateStatic(id: string) {
  window.dispatchEvent(new CustomEvent("birdbox:workspace-resource-open", { detail: { target: "statics", id } }));
}
