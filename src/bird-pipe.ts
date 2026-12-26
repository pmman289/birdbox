import type { ChannelPolicy, PipeProtocol } from "../packages/contracts/src/inventory.js";
import { assertValidation, normalizeEnum, normalizeId, normalizeLabel, normalizeMultiNodeResourceScope, reservedBirdName } from "./bird-normalize-common.js";
import { masterTable, normalizeRoutingTableReference } from "./bird-routing-tables.js";
import { normalizeChannelPolicy } from "./bird-session.js";

export { normalizeRoutingTableReference, knownPipeTables, pipeManagedTables } from "./bird-routing-tables.js";

export function normalizePipeProtocol(value: unknown): PipeProtocol {
  assertValidation(value && typeof value === "object" && !Array.isArray(value), "Pipe 资源参数不能为空");
  const input = value as Record<string, unknown>;
  const family = normalizeEnum(input.family, new Set(["ipv4", "ipv6"] as const), "ipv4", "Pipe 地址族");
  const name = normalizeId(input.name ?? "birdbox_pipe", "Pipe 协议名称");
  assertValidation(!reservedBirdName(name) && !name.startsWith("bb_spe_"), "Pipe 协议名称与 BIRD 内部标识符冲突");
  const table = normalizeRoutingTableReference(input.table, family, masterTable(family));
  const peerTable = normalizeRoutingTableReference(input.peerTable, family);
  assertValidation(table.name !== peerTable.name, "Pipe 两侧必须使用不同路由表");
  const policy = (direction: "import" | "export"): ChannelPolicy => {
    const normalized = normalizeChannelPolicy(input[`${direction}Policy`] ?? { mode: "form", formAction: direction === "import" ? "none" : "all" }, `Pipe ${direction} 策略`, direction);
    assertValidation(normalized.formAction === "all" || normalized.formAction === "none", "Pipe 策略请选择 all/none，前缀筛选请使用 Filter");
    return normalized;
  };
  return {
    id: normalizeId(input.id, "Pipe 资源 ID"), label: normalizeLabel(input.label ?? name, "Pipe 显示名称"), name,
    nodeIds: normalizeMultiNodeResourceScope(input.nodeIds, input.nodeId), family, table, peerTable,
    importPolicy: policy("import"), exportPolicy: policy("export"), enabled: input.enabled !== false,
  };
}
