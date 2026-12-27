import { createHmac, randomBytes } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { auditId, auditProtocolName, PREVIEW_TRIGGER_HEADER, type AuditSemantics } from "../../packages/contracts/src/audit.js";
import { optionalRecord } from "../errors.js";

// A display group is local to this controller lifetime. Never write the preview
// ticket, its candidate hash, request body, or rendered configuration to audit.
const groupingKey = randomBytes(32);
const tracked = /^\/api\/(?:nodes|bird|peers|sessions|ibgp-domains|ospf|defines|functions|filters|statics|directs|kernels|pipes|source-policies|rpki|agent|retirements)(?:\/|$)/;

export function auditContext(request: FastifyRequest, payload: unknown): AuditSemantics {
  const route = request.routeOptions.url;
  if (!route || !tracked.test(route)) return {};
  const body = optionalRecord(request.body);
  const output = optionalRecord(payload);
  const params = optionalRecord(request.params);
  const resource = optionalRecord(output.resource ?? output.session ?? output.domain ?? output.node ?? output.entry);
  const deployment = optionalRecord(output.deployment);
  const preview = route.endsWith("/preview");
  const trigger = request.headers[PREVIEW_TRIGGER_HEADER];
  const stage = preview ? trigger === "auto" ? "auto_preview" : trigger === "manual" ? "manual_preview" : "preview"
    : route === "/api/nodes/test" || route.endsWith("/resolve") ? "preview" : "commit";
  const result: AuditSemantics = { stage };
  const id = resource.id ?? params.sessionId ?? params.resourceId ?? params.domainId ?? params.peerId
    ?? params.id ?? params.nodeId ?? body.id ?? (route.startsWith("/api/sessions/") ? body.sessionId : undefined);
  if (auditId(id)) result.objectId = id;
  if (route.startsWith("/api/bird/history/")) {
    const revision = route.endsWith("/label") ? body.revision : output.sourceRevision;
    if (typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0) result.objectId = "revision_" + revision;
  }
  // Capture the reviewed identifier only. Never take an unvalidated name,
  // arbitrary display text or policy code from the submitted body.
  if (route.startsWith("/api/sessions/") && output.session && auditProtocolName(resource.protocolName)) {
    result.protocolName = resource.protocolName;
  }
  if (route.startsWith("/api/nodes/:nodeId/bird/control") && auditProtocolName(output.protocolName)) {
    result.protocolName = output.protocolName;
  }
  if (route.startsWith("/api/retirements/") && auditId(resource.nodeId)) result.objectId = resource.nodeId;
  const ids = new Set<string>();
  function add(value: unknown) { if (auditId(value) && ids.size < 1000) ids.add(value); }
  add(params.nodeId);
  add(resource.nodeId);
  if (route.startsWith("/api/nodes/")) add(result.objectId);
  for (const value of [deployment.nodeIds, resource.nodeIds]) if (Array.isArray(value)) value.forEach(add);
  for (const value of [output.configs, optionalRecord(output.job).items, resource.members]) {
    if (Array.isArray(value)) for (const item of value) add(optionalRecord(item).nodeId);
  }
  if (!ids.size) {
    add(body.nodeId);
    if (Array.isArray(body.nodeIds)) body.nodeIds.forEach(add);
  }
  if (ids.size) result.nodeIds = [...ids].sort();
  if (preview && typeof output.candidateHash === "string" && output.candidateHash && output.candidateHash.length <= 256) {
    result.previewGroup = createHmac("sha256", groupingKey)
      .update(JSON.stringify([route, output.inventoryRevision, output.candidateHash])).digest("hex").slice(0, 32);
  }
  return result;
}
