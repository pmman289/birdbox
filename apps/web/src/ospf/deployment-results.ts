import type { DeploymentReport } from "@birdbox/contracts/api";

export interface OspfApplyNode {
  nodeId: string;
  name: string;
  status: "ready" | "applying" | "success" | "failed" | "unknown" | "rolled_back" | "not_attempted";
  detail?: string;
  added?: number;
  removed?: number;
  diff?: string;
}

type Outcome = "applied" | "failed" | "unknown";

/** Resolve a result for every planned node. Partial reports must not turn a
 * missing receipt into an affirmative claim about the running protocol. */
export function deploymentResults(
  nodes: OspfApplyNode[], report: DeploymentReport | undefined, outcome: Outcome, message = "",
): OspfApplyNode[] {
  const receipts = new Map(report?.nodeResults?.map(item => [item.nodeId, item]));
  const appliedIds = new Set(report?.applied && !report.nodeResults ? report.nodeIds : []);
  const success = report?.transactionId ? "配置已应用 · " + report.transactionId : "配置已应用";
  return nodes.map(node => {
    const receipt = receipts.get(node.nodeId);
    if (!receipt) {
      if (appliedIds.has(node.nodeId)) return { ...node, status: "success", detail: success };
      if (outcome === "failed") return { ...node, status: "failed", detail: message || "节点未完成应用" };
      return { ...node, status: "unknown", detail: "缺少节点执行结果，请核对运行态" };
    }
    const detail = {
      success, rolled_back: "已恢复原配置", not_attempted: "本次未下发",
      failed: message || "节点未完成应用", unknown: "结果未知，请核对运行态",
    }[receipt.status];
    return { ...node, status: receipt.status, detail: receipt.error || detail };
  });
}
