type Fields = Record<string, unknown>;

function object(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Only credential replacement changes the current Agent's access.
 * Generating an ordinary setup script remains a short request. */
export function rotatesCredential(path: string, body?: BodyInit | null): string | null {
  if (path !== "/api/nodes/setup-script" || typeof body !== "string") return null;
  const request: unknown = JSON.parse(body);
  if (!object(request) || request.rotateCredential !== true) return null;
  return text(request.id) ? request.id : "";
}

function accountReceipt(path: string, data: Fields): boolean {
  if (data.ok !== true) return false;
  if (path === "/api/auth/logout") return true;
  if (path === "/api/auth/sessions") {
    return typeof data.revoked === "number" && Number.isSafeInteger(data.revoked) && data.revoked >= 0;
  }
  if (path.startsWith("/api/auth/sessions/")) return typeof data.current === "boolean";
  return data.configured === true && data.authenticated === true;
}

const collections = new Map([
  ["nodes", "nodes"], ["peers", "peers"], ["sessions", "sessions"],
  ["ospf", "ospfDomains"], ["ibgp-domains", "ibgpDomains"],
  ["defines", "defines"], ["filters", "filters"], ["functions", "functions"], ["rpki", "rpki"],
  ["statics", "staticProtocols"], ["kernels", "kernelProtocols"], ["directs", "directProtocols"],
  ["pipes", "pipeProtocols"], ["source-policies", "sourcePolicies"],
]);

function matchesId(item: unknown, id: unknown): item is Fields & { id: string } {
  return object(item) && text(item.id) && (!text(id) || item.id === id);
}

function upgradeReceipt(path: string, data: Fields, request: Fields): boolean {
  if (path !== "/api/agent/upgrades/batch") {
    return data.ok === true && typeof data.stdout === "string" && typeof data.stderr === "string";
  }
  const { job } = data;
  const { nodes } = request;
  if (!object(job) || !text(job.id) || (job.status !== "running" && job.status !== "completed")
      || !Array.isArray(nodes) || !Array.isArray(job.items) || !nodes.length || nodes.length !== job.items.length) return false;
  const requested = new Set(nodes.map(node => object(node) && node.nodeId));
  return job.items.every(item => object(item) && text(item.nodeId) && requested.delete(item.nodeId)
    && ["pending", "running", "success", "failed", "skipped"].includes(String(item.status)));
}

/** All resource writes return the committed inventory together with a
 * deployment report, including writes that changed no router files. */
function deploymentReport(value: unknown): boolean {
  if (!object(value) || typeof value.applied !== "boolean") return false;
  const { nodes, nodeIds, sessions } = value;
  if (!Array.isArray(nodeIds) || !nodeIds.every(text) || !Array.isArray(nodes)
      || nodes.length !== nodeIds.length || !Array.isArray(sessions)) return false;
  const targets = new Set(nodeIds);
  if (targets.size !== nodeIds.length
      || !sessions.every(session => object(session) && text(session.id) && text(session.nodeId) && targets.has(session.nodeId)
        && text(session.protocolName))) return false;
  return nodes.every(node => object(node) && text(node.id) && text(node.name) && targets.delete(node.id));
}

function deletionReceipt(kind: string, id: string, items: unknown, data: Fields, force: boolean): boolean {
  if (!Array.isArray(items) || !items.every(item => object(item) && text(item.id) && item.id !== id)) return false;
  if (kind !== "nodes") return true;
  // Only this receipt can authorize instructions to dismantle a local Agent.
  const { deployment, cleanupRequired } = data;
  return cleanupRequired === force && object(deployment) && deployment.applied === !cleanupRequired
    && Array.isArray(deployment.nodeIds) && deployment.nodeIds.length === 1 && deployment.nodeIds[0] === id;
}

function sessionReceipt(data: Fields, request: Fields): boolean {
  const { session } = data;
  return data.applied === true && matchesId(session, request.id)
    && text(session.nodeId) && session.nodeId === request.nodeId
    && text(session.peerId) && session.peerId === request.peerId;
}

/** A 2xx from an intermediary may describe a different request or contain only
 * { ok: true }. Check the operation and the target before discarding any draft. */
export function hasWriteReceipt(
  url: string, method: string, data: unknown, rotatedNode: string | null, body?: BodyInit | null,
): boolean {
  if (!object(data) || data.ok === false) return false;
  const [path = "", query = ""] = url.split("#", 1)[0]!.split("?", 2);
  if (path.startsWith("/api/auth/")) return accountReceipt(path, data);
  if (rotatedNode !== null) {
    return text(data.script) && text(data.nodeId) && data.nodeId === rotatedNode && typeof data.includeLine === "string";
  }
  const request: unknown = typeof body === "string" && body ? JSON.parse(body) : {};
  if (!object(request)) return false;
  const [kind = "", id = "", operation] = path.slice(5).split("/").map(decodeURIComponent);
  if (kind === "agent") return upgradeReceipt(path, data, request);
  if (kind === "sessions" && operation === "control") {
    return data.sessionId === id && data.action === request.action && data.enabled === (request.action === "enable")
      && object(data.result) && data.result.ok === true;
  }
  const { inventoryRevision: revision } = data;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1
      || (typeof request.inventoryRevision === "number" && revision < request.inventoryRevision)) return false;
  if (kind === "source-policy-tasks") {
    return method === "POST" && operation === "confirm" && text(id) && data.confirmed === true
      && data.taskId === id && revision === request.inventoryRevision;
  }
  if (kind === "sessions" && method === "POST") return sessionReceipt(data, request);
  if (method === "PATCH") {
    return path === "/api/ospf/layout" ? object(data.layout) : matchesId(data.domain, id);
  }
  const newPeer = kind === "nodes" && operation === "peers";
  const collection = collections.get(newPeer ? "peers" : kind);
  if (!collection) return false;
  const items = object(data.inventory) ? data.inventory[collection] : null;
  const domain = kind === "ospf" || kind === "ibgp-domains";
  const resourceWrite = !domain && kind !== "sessions";
  if (resourceWrite && (!Array.isArray(items) || !deploymentReport(data.deployment))) return false;
  if (resourceWrite && !operation && revision === request.inventoryRevision) return false;
  if (kind === "source-policies" && (!Array.isArray(data.manualPlans) || !Array.isArray(data.manualTasks))) return false;
  if (method === "DELETE") return !!id && deletionReceipt(kind, id, items, data, new URLSearchParams(query).get("force") === "true");
  if (kind === "ospf" && request.mode === "draft") {
    return data.draft === true && matchesId(data.domain, id || request.id);
  }
  if (data.draft === true) return false;
  const value = newPeer || kind === "peers" ? data.peer : kind === "nodes" ? data.node : domain ? data.domain : data.resource;
  const expected = newPeer ? request.candidateId : id || request.id;
  if (!matchesId(value, expected)) return false;
  if (newPeer && value.nodeId !== id) return false;
  if (kind === "nodes" && operation === "promote-agent" && value.transport !== "agent") return false;
  return data.inventory === undefined || (Array.isArray(items) && items.some(item => matchesId(item, value.id)));
}
