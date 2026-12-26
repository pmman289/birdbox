import type { Route } from "@playwright/test";
import { REVIEW_REQUEST_HEADER, validReviewId } from "../../packages/contracts/src/review-request";
import type { DeploymentReport, EditorScopeNode } from "../../packages/contracts/src/api";

export function reviewHeaders(route: Route) {
  const value = route.request().headers()[REVIEW_REQUEST_HEADER];
  if (!validReviewId(value)) throw new Error("Missing review identifier");
  return { [REVIEW_REQUEST_HEADER]: value };
}

export const scopeNodes: EditorScopeNode[] = [
  { id: "local", name: "E2E Router", transport: "local" },
  { id: "edge", name: "E2E Edge", transport: "ssh" },
];

export function deploymentReport(nodeIds: string[] = ["local"]): DeploymentReport {
  return {
    applied: true,
    nodeIds,
    nodes: nodeIds.map(id => ({ id, name: scopeNodes.find(node => node.id === id)?.name ?? id })),
    nodeResults: nodeIds.map(nodeId => ({ nodeId, status: "success", error: null })),
    sessions: [],
  };
}

export const skippedDeployment: DeploymentReport = { applied: false, nodeIds: [], nodes: [], sessions: [] };

export function manualTask(resourceId: string, resourceLabel: string, operation: "create" | "update" | "delete", taskRevision: number) {
  return {
    id: "task_" + resourceId, resourceId, resourceLabel, nodeId: "local", nodeName: "E2E Router",
    targetLabel: "本机 · 192.0.2.1 · /etc/bird/bird.conf", operation, taskRevision, management: "local", action: operation === "delete" ? "cleanup" : "apply",
    canConfirm: true, blockedReason: null, updatedAt: "2026-01-18T12:00:00Z",
  } as const;
}

export function ruleChanges(resourceId: string) {
  return [{ resourceId, nodeId: "local", nodeName: "E2E Router", management: "local", addRules: [], removeRules: [] }];
}
