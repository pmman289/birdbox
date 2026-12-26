import { promises as fs } from "node:fs";
import type { Inventory } from "../packages/contracts/src/inventory.js";
import { makeStaticProtocolName } from "./bird-identifiers.js";
import { validateInventory } from "./bird-inventory.js";
import { normalizeNode } from "./bird-normalize-common.js";
import { fail, optionalRecord } from "./errors.js";
import { migrateInventory, safeLegacyId, safeLegacySymbol } from "./inventory-migrations.js";

async function optionalJson(file: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    fail(409, `${label} JSON 格式无效，未写入库存`, "INVENTORY_FORMAT_INVALID");
  }
}

export async function importInventoryFile(file: string): Promise<Inventory | undefined> {
  const raw = await optionalJson(file, "旧库存");
  return raw === undefined ? undefined : migrateInventory(raw);
}

/** Read only on first boot with neither an inventory row nor an inventory file.
 * Never infer an advertised prefix or choose a different node on malformed input. */
export async function importSeedInventory(nodesPath: string, sessionPath: string): Promise<Inventory> {
  const rawNodes = await optionalJson(nodesPath, "初始节点");
  if (rawNodes !== undefined && !Array.isArray(rawNodes)) fail(409, "受管节点配置必须是数组", "INVENTORY_FORMAT_INVALID");
  const nodes = (rawNodes ?? []).map(normalizeNode);
  const rawSession = await optionalJson(sessionPath, "旧会话");
  if (rawSession === undefined) return validateInventory({ nodes });
  const legacy = optionalRecord(rawSession);
  const local = optionalRecord(legacy.local ?? legacy.left);
  const remote = optionalRecord(legacy.remote ?? legacy.right);
  if (local.nodeId == null && nodes.length > 1) {
    fail(409, "旧会话未指定本端节点。请核对所属节点并补充 local.nodeId 或 left.nodeId，已保留原文件", "INVENTORY_LEGACY_SESSION_INVALID");
  }
  const node = local.nodeId == null ? nodes[0] : nodes.find(item => item.id === local.nodeId);
  if (!node || !remote.address || !local.advertisePrefix) {
    fail(409, "旧会话缺少匹配的节点、对端或通告前缀，已保留原文件", "INVENTORY_LEGACY_SESSION_INVALID");
  }
  const protocolName = String(legacy.name ?? "birdbox_peer");
  const peerId = safeLegacyId("peer", remote.name ?? "external");
  const defineId = safeLegacyId("prefix", protocolName);
  const sessionId = safeLegacyId("session", protocolName);
  return validateInventory({
    nodes,
    peers: [{
      id: peerId, nodeId: node.id, name: remote.name ?? "External peer",
      address: remote.address, asn: remote.asn, port: remote.port ?? 179,
    }],
    defines: [{
      id: defineId, nodeId: node.id, label: `${protocolName} CIDRs`,
      name: safeLegacySymbol(protocolName), type: "cidr4", entries: [local.advertisePrefix],
    }],
    sessions: [{
      id: sessionId, nodeId: node.id, peerId, exportDefineId: defineId, protocolName,
      localAddress: local.address, localAsn: local.asn, localPort: node.listenPort,
      multihop: legacy.multihop, enabled: true,
    }],
    staticProtocols: [{
      id: safeLegacyId("static", sessionId), nodeId: node.id,
      label: `${protocolName} IPv4 Static`, name: makeStaticProtocolName("ipv4", protocolName),
      family: "ipv4", defineId, action: "blackhole", import: "all", export: "none", raw: "", enabled: true,
    }],
  });
}
