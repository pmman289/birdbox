import type { AgentBatchUpgradeJob, AgentStatus } from "@birdbox/contracts/api";
import { knownAgentVersion, upgradeSkipKind } from "@birdbox/contracts/agent-upgrades";

export interface RetryNode {
  nodeId: string;
  name: string;
  version: string;
  notStarted: boolean;
}

export function batchObservation(
  job: AgentBatchUpgradeJob | null,
  registrations: ReadonlyMap<string, AgentStatus>,
  nodes: ReadonlyMap<string, { name: string; transport?: string }>,
  target: string,
) {
  const candidates: RetryNode[] = [];
  let matched = 0, unknown = 0;
  for (const item of job?.items ?? []) {
    const { nodeId } = item;
    const node = nodes.get(nodeId);
    const agent = registrations.get(nodeId);
    if (!knownAgentVersion(target) || !node || node.transport !== "agent" || !agent?.connected || !knownAgentVersion(agent.agentVersion)) {
      unknown++;
    } else if (agent.agentVersion === target) {
      matched++;
    } else {
      candidates.push({
        nodeId, name: node.name, version: agent.agentVersion, notStarted: upgradeSkipKind(item) === "not_started",
      });
    }
  }
  return { candidates, matched, unknown, remaining: candidates.filter(node => node.notStarted) };
}
