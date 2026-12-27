import type { SourcePolicyManualPlan, SourcePolicyRuleInstruction } from "./api.js";

/** Net changes to Linux policy routing for this candidate, without commands. */
export interface SourcePolicyRuleChange {
  resourceId: string;
  nodeId: string;
  nodeName: string;
  management: SourcePolicyManualPlan["management"];
  addRules: SourcePolicyRuleInstruction[];
  /** Intersection of previous and desired managed rule keys. */
  retainedCount?: number;
  removeRules: SourcePolicyRuleInstruction[];
}

/** A pending manual action survives deletion of the mapping or the node. */
export interface SourcePolicyTask {
  id: string;
  taskRevision: number;
  resourceId: string;
  resourceLabel: string;
  nodeId: string;
  nodeName: string;
  /** Original management location, without usernames or credentials. */
  targetLabel: string;
  management: "local" | "manual";
  operation: "create" | "update" | "delete";
  action: "apply" | "cleanup";
  /** The original target is unavailable or no longer matches. Never execute a plan in this case. */
  blockedReason: string | null;
  /** False until an active target can safely obtain its current instructions. */
  canConfirm: boolean;
  updatedAt: string;
}

export interface SourcePolicyTaskList {
  inventoryRevision: number;
  tasks: SourcePolicyTask[];
}

export interface SourcePolicyTaskDetail {
  inventoryRevision: number;
  task: SourcePolicyTask;
  /** Derived from this inventory snapshot. Null for a blocked task. */
  plan: SourcePolicyManualPlan | null;
  /** Historical rules for comparison. Shared or reused rules may still be required. */
  previousRules: SourcePolicyRuleInstruction[];
}

export interface SourcePolicyTaskConfirmation {
  inventoryRevision: number;
  taskRevision: number;
}

export interface SourcePolicyTaskReceipt {
  confirmed: true;
  taskId: string;
  inventoryRevision: number;
}
