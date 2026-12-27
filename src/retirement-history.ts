import type { StateDatabase, StateReplacement } from "./database.js";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { isRetirement, type Retirement } from "../packages/contracts/src/retirements.js";
import { fail } from "./errors.js";

function records(value: unknown): Retirement[] {
  if (!Array.isArray(value) || !value.every(isRetirement)
    || new Set(value.map(entry => entry.requestId)).size !== value.length) {
    fail(503, "无法读取退役交接记录，请核对存储", "RETIREMENT_UNAVAILABLE");
  }
  return value.map(({ requestId, nodeId, transport, deploymentMode, managedConfig, openWrt, recordedAt, checkedAt }) =>
    ({ requestId, nodeId, transport, deploymentMode, managedConfig, openWrt, recordedAt, checkedAt }));
}

export class RetirementHistory {
  private readonly key: string;
  constructor(private readonly database: StateDatabase, inventoryKey: string) {
    this.key = inventoryKey + "_retirements";
  }

  async list() {
    const state = await this.database.readState(this.key, { waitForWriter: true });
    return state ? records(state.value) : [];
  }

  // The entry and inventory are committed together. Failed applications,
  // conflicts and rollbacks must leave no receipt claiming a successful clear.
  async prepare(node: ManagedNode, force: boolean, requestId: string): Promise<StateReplacement> {
    const state = await this.database.readState(this.key, { waitForWriter: true });
    const entry: Retirement = {
      requestId, nodeId: node.id, transport: node.transport, deploymentMode: node.deploymentMode,
      openWrt: node.mainConfigPath === "/etc/bird.conf",
      managedConfig: force ? "manual" : "cleared", recordedAt: new Date().toISOString(), checkedAt: null,
    };
    const existing = state ? records(state.value) : [];
    let checked = 0;
    const retained = existing.filter(item => !item.checkedAt || ++checked <= 1000);
    return { key: this.key, expectedRevision: state?.revision ?? 0, value: records([entry, ...retained]) };
  }

  async confirm(requestId: string, nodeId: string) {
    const outcome = await this.database.mutateState<Retirement[], Retirement>(this.key, [], value => {
      const entries = records(value);
      const entry = entries.find(item => item.requestId === requestId && item.nodeId === nodeId);
      if (!entry) fail(404, "未找到对应节点和请求的退役交接记录", "RETIREMENT_NOT_FOUND");
      if (entry.checkedAt) return { result: entry };
      entry.checkedAt = new Date().toISOString();
      return { value: entries, result: entry };
    });
    return outcome.result;
  }
}
