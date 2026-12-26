import type { DeploymentReport } from "@birdbox/contracts/api";

export type Fields = Record<string, unknown>;

export function object(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function matchesId(item: unknown, id: unknown): item is Fields & { id: string } {
  return object(item) && text(item.id) && (!text(id) || item.id === id);
}

export function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** A successful HTTP response must never override a failed node or rollback.
 * Legacy operations omit nodeResults. If present it must cover exactly the
 * targets in the report, including the empty set for a no-op. */
export function deploymentReport(value: unknown): value is DeploymentReport {
  if (!object(value) || typeof value.applied !== "boolean") return false;
  const { nodes, nodeIds, sessions, nodeResults, rollback } = value;
  if (!Array.isArray(nodeIds) || !nodeIds.every(text) || !Array.isArray(nodes)
      || nodes.length !== nodeIds.length || !Array.isArray(sessions)) return false;
  const targets = new Set(nodeIds);
  if (targets.size !== nodeIds.length || !nodes.every(node =>
    object(node) && text(node.id) && text(node.name) && targets.delete(node.id))) return false;
  if (rollback !== undefined && (!object(rollback) || rollback.attempted !== false
      || rollback.succeeded !== true || rollback.error != null)) return false;
  if (nodeResults !== undefined) {
    const results = new Set(nodeIds);
    if (!Array.isArray(nodeResults) || nodeResults.length !== nodeIds.length
        || !nodeResults.every(result => object(result) && result.status === "success" && result.error == null
          && result.phase !== "rollback" && text(result.nodeId) && results.delete(result.nodeId))) return false;
  }
  const affected = new Set(nodeIds);
  const ids = new Set<string>();
  for (const session of sessions) {
    if (!object(session) || !text(session.id) || ids.has(session.id) || !text(session.nodeId)
        || !affected.has(session.nodeId) || !text(session.protocolName)) return false;
    ids.add(session.id);
  }
  return true;
}

export function validLayout(layout: unknown): boolean {
  return object(layout) && Object.values(layout).every(point =>
    object(point) && Number.isFinite(point.x) && Number.isFinite(point.y));
}

/** These objects replace the editor's current domain. Reject partial records
 * even when an intermediary echoes the right id and HTTP status. */
export function validDomain(kind: string, domain: unknown, id: unknown): domain is Fields & { id: string } {
  if (!matchesId(domain, id) || !text(domain.name) || !validLayout(domain.layout)) return false;
  if (kind === "ospf") {
    return Array.isArray(domain.nodeConfigs) && domain.nodeConfigs.every(node =>
      object(node) && text(node.nodeId) && typeof node.enabled === "boolean" && Array.isArray(node.versions))
      && Array.isArray(domain.links) && domain.links.every(link =>
        object(link) && text(link.id) && text(link.fromNodeId) && text(link.toNodeId));
  }
  return kind === "ibgp-domains" && positiveInteger(domain.asn)
    && Array.isArray(domain.members) && domain.members.every(member =>
      object(member) && text(member.nodeId) && text(member.address))
    && Array.isArray(domain.adjacencies) && domain.adjacencies.every(pair =>
      object(pair) && text(pair.id) && text(pair.leftNodeId) && text(pair.rightNodeId));
}

function validChannel(value: unknown) {
  if (!object(value) || typeof value.enabled !== "boolean") return false;
  return [value.importPolicy, value.exportPolicy].every(policy => object(policy) && text(policy.mode)
    && Array.isArray(policy.steps) && policy.steps.every(step => object(step) && text(step.type)))
    && [value.importLimit, value.receiveLimit, value.exportLimit].every(limit => object(limit) && text(limit.action));
}

/** Apply reuses the reviewed session, so reject a partial or unrelated
 * candidate before it can become a draft or open the confirmation dialog. */
export function matchingSession(session: unknown, request: Fields): session is Fields & { id: string } {
  return matchesId(session, request.id) && text(session.nodeId) && session.nodeId === request.nodeId
    && text(session.peerId) && session.peerId === request.peerId
    && session.enabled === (request.enabled !== false) && session.sessionType === "ebgp"
    && text(session.protocolName) && (!text(request.protocolName) || session.protocolName === request.protocolName.trim())
    && positiveInteger(session.localAsn) && session.localAsn === request.localAsn
    && positiveInteger(session.localPort) && session.localPort === request.localPort
    && (session.localAddress === null || text(session.localAddress))
    && object(session.bgp) && text(session.bgp.connectionMode) && text(session.bgp.authentication)
    && object(session.channels) && validChannel(session.channels.ipv4) && validChannel(session.channels.ipv6);
}

export function sessionReceipt(data: Fields, request: Fields, deployment: DeploymentReport): boolean {
  const { session } = data;
  if (data.applied !== true || !matchingSession(session, request)) return false;
  // An unchanged session can have no router work. When a node was targeted,
  // the controller also lists its sessions in the deployment report.
  if (deployment.nodeIds.length && (deployment.nodeIds.length !== 1 || deployment.nodeIds[0] !== session.nodeId
      || !deployment.sessions.some(item => item.id === session.id && item.nodeId === session.nodeId
        && item.protocolName === session.protocolName))) return false;
  return data.enabled === session.enabled && data.established === false
    && typeof data.config === "string" && typeof data.sessionConfig === "string" && Array.isArray(data.events);
}
