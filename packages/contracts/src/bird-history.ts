import type { SourcePolicyTask } from "./source-policy-tasks.js";
import type { BirdExtension, Inventory } from "./inventory.js";
import type { DeploymentReport, NodeCommandResponse } from "./api.js";

export const historyRetention = 16;
export const historyPinLimit = 4;

export const routingSections = {
  nodes: "节点", peers: "Peer", sessions: "会话", ibgpDomains: "iBGP 域", ospfDomains: "OSPF 域",
  defines: "Define", functions: "Function", filters: "Filter", rpki: "RPKI", staticProtocols: "Static",
  directProtocols: "Direct", kernelProtocols: "Kernel", pipeProtocols: "Pipe", sourcePolicies: "源地址出口",
  birdExtensions: "原生配置",
} as const satisfies Partial<Record<keyof Inventory, string>>;
export type RoutingSection = keyof typeof routingSections;

export interface BirdSnapshot {
  revision: number;
  savedAt: string;
  nodeCount: number;
  sections: RoutingSection[];
  label: string | null;
  /** A node in the snapshot was retired or its management target changed. */
  scopeChanged?: true;
}

export interface BirdHistory {
  inventoryRevision: number;
  entries: BirdSnapshot[];
}

export interface BirdFileReport {
  nodeId: string;
  inventoryRevision: number;
  checkedAt: string;
  include: "included" | "invalid" | "legacy";
  files: { name: string; path: string; status: "match" | "different" | "missing" | "unreadable" }[];
  matched: boolean;
}

export interface BirdConfigContext {
  nodeId: string;
  inventoryRevision: number;
  extension: BirdExtension;
  config: string;
  resources: { name: string; config: string }[];
  filePath: string;
  sourceRevision?: number;
  comparison?: { changed: boolean; added: number; removed: number; unified: string };
}

export type BirdChange = "edit" | "resync" | "restore" | "repair";
export interface BirdChangePlan {
  action: BirdChange;
  inventoryRevision: number;
  nodeId?: string;
  sourceRevision?: number;
  extension?: BirdExtension;
}

export type BirdRuleTask = Pick<SourcePolicyTask, "resourceLabel" | "nodeId" | "nodeName" | "action" | "blockedReason">;

export interface BirdChangeReview {
  valid: boolean;
  previewId: string;
  candidateHash: string;
  inventoryRevision: number;
  action: BirdChange;
  nodeId?: string;
  sourceRevision?: number;
  sections: RoutingSection[];
  affectedNodeIds: string[];
  rulesNodeIds: string[];
  manualRules: BirdRuleTask[];
  configs: {
    nodeId: string;
    nodeName: string;
    validation: NodeCommandResponse;
    added: number;
    removed: number;
    diff: string;
    checked: boolean;
    config: string;
  }[];
}

export interface BirdChangeReceipt {
  action: BirdChange;
  previewId: string;
  nodeId?: string;
  sourceRevision?: number;
  inventoryRevision: number;
  deployment: DeploymentReport;
  manualRules: BirdRuleTask[];
}
