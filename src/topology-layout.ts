import type { TopologyPosition } from "../packages/contracts/src/inventory.js";
import { assertValidation } from "./bird-normalize-common.js";
import { optionalRecord, record } from "./errors.js";

type Layout = Record<string, TopologyPosition>;
type Members = { has(id: string): boolean };
type LayoutKind = "ibgp" | "ospf" | "global";

/** Validate new writes before merging. Historical records still use the
 * tolerant decoder below. OSPF clients can send cards removed since load. */
export function layoutPatch(value: unknown, members: Members, kind: LayoutKind): Layout {
  const entries: [string, TopologyPosition][] = [];
  const input = record(value, "拓扑布局必须是对象");
  for (const [id, raw] of Object.entries(input)) {
    if (!members.has(id)) {
      assertValidation(kind !== "ibgp", "拓扑布局包含不属于域成员的节点");
      continue;
    }
    const { x, y, locked } = record(raw, "拓扑坐标必须是对象");
    assertValidation(
      typeof x === "number" && typeof y === "number"
      && Number.isSafeInteger(Math.round(x)) && Number.isSafeInteger(Math.round(y)),
      "拓扑坐标必须是有效范围内的数字",
    );
    assertValidation(locked === undefined || typeof locked === "boolean", "拓扑锁定状态必须是布尔值");
    entries.push([id, { x: Math.round(x), y: Math.round(y), locked: locked === true }]);
  }
  return Object.fromEntries(entries);
}

/** Keep historical layout semantics without revalidating routing protocols.
 * An iBGP draft must have valid coordinates for its own members. Stored OSPF
 * coordinates may outlive their routers, so ignore invalid or stale entries. */
export function normalizeLayout(value: unknown, members: Members, kind: LayoutKind): Layout {
  const entries: [string, TopologyPosition][] = [];
  for (const [id, raw] of Object.entries(optionalRecord(value))) {
    const member = members.has(id);
    if (kind === "ibgp") assertValidation(member, "拓扑布局包含不属于域成员的节点");
    else if (!member || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const position = optionalRecord(raw);
    const x = Number(kind === "global" ? position.x : position.x ?? 0);
    const y = Number(kind === "global" ? position.y : position.y ?? 0);
    const valid = Number.isFinite(x) && Number.isFinite(y);
    if (kind === "ibgp") assertValidation(valid, "拓扑坐标必须是数字");
    if (valid) entries.push([id, { x: Math.round(x), y: Math.round(y), locked: position.locked === true }]);
  }
  return Object.fromEntries(entries);
}

/** Explicit global coordinates take precedence over layouts from older domains. */
export function inventoryLayout(value: unknown, members: Members, domains: readonly { layout: Layout }[]): Layout {
  const layout = new Map(Object.entries(normalizeLayout(value, members, "global")));
  for (const domain of domains) {
    for (const [id, position] of Object.entries(domain.layout)) {
      if (members.has(id) && !layout.has(id)) layout.set(id, position);
    }
  }
  return Object.fromEntries(layout);
}
