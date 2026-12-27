import { deploymentReport, matchesId, object, positiveInteger, sessionReceipt, text, validDomain, validLayout, type Fields } from "./receipt-shapes";
import { matchesResourceScope } from "./review-scope";
import { replacementReceipt, upgradeJob } from "../../../../packages/contracts/src/agent-upgrades.js";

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

function upgradeReceipt(path: string, data: Fields, request: Fields): boolean {
  if (path !== "/api/agent/upgrades/batch") {
    const match = /^\/api\/agent\/nodes\/([^/]+)\/upgrade$/.exec(path);
    return !!match && replacementReceipt(data, decodeURIComponent(match[1]!));
  }
  const { nodes } = request;
  return !data.upgradeWarning && Array.isArray(nodes) && nodes.every(item => object(item) && text(item.nodeId))
    && upgradeJob(data.job, nodes.map(item => item.nodeId));
}

function deletionReceipt(kind: string, id: string, items: unknown, data: Fields, force: boolean): boolean {
  if (!Array.isArray(items) || !items.every(item => object(item) && text(item.id) && item.id !== id)) return false;
  if (kind !== "nodes") return true;
  // Only this receipt can authorize instructions to dismantle a local Agent.
  const { deployment, cleanupRequired } = data;
  return cleanupRequired === force && object(deployment) && deployment.applied === !cleanupRequired
    && Array.isArray(deployment.nodeIds) && deployment.nodeIds.length === 1 && deployment.nodeIds[0] === id;
}

function sameScope(request: Fields, resource: Fields): boolean {
  if ("nodeIds" in request) {
    return (request.nodeIds === null || Array.isArray(request.nodeIds)) && matchesResourceScope(request.nodeIds, resource);
  }
  return !("nodeId" in request) || (text(request.nodeId) && matchesResourceScope(request.nodeId, resource));
}

function matchingRevision(request: Fields, current: number, increment: 0 | 1): boolean {
  const base = request.inventoryRevision;
  return base == null || (typeof base === "number" && Number.isSafeInteger(base) && base > 0 && current === base + increment);
}

function savedTarget(kind: string, operation: string | undefined, id: string, request: Fields, data: Fields, items: unknown[]): boolean {
  const newPeer = kind === "nodes" && operation === "peers";
  const domain = kind === "ospf" || kind === "ibgp-domains";
  const value = newPeer || kind === "peers" ? data.peer : kind === "nodes" ? data.node : domain ? data.domain : data.resource;
  if (!matchesId(value, newPeer ? request.candidateId : id || request.id)) return false;
  const saved = items.find(item => matchesId(item, value.id));
  if (!object(saved)) return false;
  if (domain) {
    return validDomain(kind, value, value.id) && validDomain(kind, saved, value.id) && saved.name === value.name
      && (!text(request.name) || value.name === request.name.trim());
  }
  if (newPeer || kind === "peers") {
    return text(value.nodeId) && value.nodeId === saved.nodeId && (!newPeer || value.nodeId === id);
  }
  if (kind === "nodes") {
    const transport = operation === "promote-agent" ? "agent" : request.transport;
    return !text(transport) || (value.transport === transport && saved.transport === transport);
  }
  return sameScope(request, value) && sameScope(request, saved);
}

function birdReceipt(path: string, id: string, data: Fields, request: Fields): boolean {
  const { inventoryRevision, action, previewId, deployment } = data;
  if (!positiveInteger(inventoryRevision) || !positiveInteger(request.inventoryRevision)) return false;
  if (path === "/api/bird/history/label") {
    return request.inventoryRevision === inventoryRevision && positiveInteger(request.revision)
      && Array.isArray(data.entries) && data.entries.some(item => object(item)
        && item.revision === request.revision && item.label === request.label);
  }
  if (!text(previewId) || previewId !== request.previewId) return false;
  if (path.endsWith("/bird/control")) {
    return inventoryRevision === request.inventoryRevision && data.nodeId === id && text(request.op) && data.op === request.op
      && object(request.args) && data.protocolName === request.args.protocol && text(data.command)
      && text(data.checkedAt) && Number.isFinite(Date.parse(data.checkedAt)) && text(data.message)
      && typeof data.output === "string" && typeof data.readback === "string"
      && (data.outcome === "verified" || data.outcome === "accepted" || data.outcome === "unverified");
  }
  if (inventoryRevision !== request.inventoryRevision + 1 || request.action !== action || !deploymentReport(deployment)
      || !deployment.applied) return false;
  if (path === "/api/bird/history/restore") return action === "restore" && positiveInteger(request.sourceRevision)
    && data.sourceRevision === request.sourceRevision && data.nodeId === undefined;
  return (action === "edit" || action === "resync" || action === "repair") && data.nodeId === id && request.nodeId === id
    && data.sourceRevision === undefined && deployment.nodeIds.length === 1 && deployment.nodeIds[0] === id;
}

/** A 2xx from an intermediary may describe a different request or contain only
 * { ok: true }. Check the operation and the target before discarding any draft. */
export function hasWriteReceipt(
  url: string, method: string, data: unknown, rotatedNode: string | null, body?: BodyInit | null,
): boolean {
  if (!object(data) || data.ok === false || data.success === false || data.error != null) return false;
  const [path = "", query = ""] = url.split("#", 1)[0]!.split("?", 2);
  if (path.startsWith("/api/auth/")) return accountReceipt(path, data);
  if (rotatedNode !== null) {
    return text(data.script) && text(data.nodeId) && data.nodeId === rotatedNode && typeof data.includeLine === "string";
  }
  const request: unknown = typeof body === "string" && body ? JSON.parse(body) : {};
  if (!object(request)) return false;
  const [kind = "", id = "", operation] = path.slice(5).split("/").map(decodeURIComponent);
  if (kind === "bird" || (kind === "nodes" && operation === "bird")) return method === "POST" && birdReceipt(path, id, data, request);
  if (kind === "agent") return upgradeReceipt(path, data, request);
  if (kind === "sessions" && operation === "control") {
    return data.sessionId === id && data.action === request.action && data.enabled === (request.action === "enable")
      && object(data.result) && data.result.ok === true;
  }
  const { inventoryRevision: revision, deployment } = data;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return false;
  if (kind === "source-policy-tasks") {
    return method === "POST" && operation === "confirm" && text(id) && data.confirmed === true
      && data.taskId === id && revision === request.inventoryRevision;
  }
  if (method === "PATCH") {
    return matchingRevision(request, revision, 0)
      && (path === "/api/ospf/layout" ? validLayout(data.layout) : validDomain(kind, data.domain, id));
  }
  if (!deploymentReport(deployment)) return false;

  // Draft storage, idempotent promotion and a move at the list boundary
  // leave the inventory untouched. Force deletion still advances it.
  const draft = kind === "ospf" && (method === "DELETE" ? request.draftOnly === true : request.mode === "draft");
  const unchanged = !deployment.applied && ((kind === "nodes" && operation === "promote-agent")
    || ((kind === "defines" || kind === "functions") && operation === "move"));
  const forced = kind === "nodes" && method === "DELETE" && new URLSearchParams(query).get("force") === "true";
  const untestedAgent = kind === "nodes" && method === "POST" && !id && request.onboardingPreviewId === undefined
    && object(data.node) && data.node.transport === "agent" && text(data.agentToken);
  if (draft || unchanged || untestedAgent) {
    if (deployment.applied || deployment.nodeIds.length) return false;
  } else if (deployment.applied !== !forced) return false;
  if (!matchingRevision(request, revision, draft || unchanged ? 0 : 1)) return false;
  if (draft !== (data.draft === true)) return false;
  if (draft && method !== "DELETE") {
    return validDomain(kind, data.domain, id || request.id) && text(data.savedAt) && Number.isFinite(Date.parse(data.savedAt))
      && (!text(request.draftSavedAt) || Date.parse(data.savedAt) > Date.parse(request.draftSavedAt));
  }
  if (draft && data.deletedDraftId !== id) return false;
  if (kind === "sessions" && method === "POST") return sessionReceipt(data, request, deployment);

  const collection = collections.get(kind === "nodes" && operation === "peers" ? "peers" : kind);
  if (!collection || !object(data.inventory)) return false;
  const items = data.inventory[collection];
  if (!Array.isArray(items)) return false;
  if (kind === "source-policies" && (!Array.isArray(data.manualPlans) || !Array.isArray(data.manualTasks))) return false;
  if (method === "DELETE") return !!id && deletionReceipt(kind, id, items, data, forced);
  return savedTarget(kind, operation, id, request, data, items);
}
