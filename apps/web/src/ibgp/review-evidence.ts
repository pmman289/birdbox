import type { IbgpDomainPreviewResponse, NodeCommandResponse } from "@birdbox/contracts/api";
import type { BgpSession, IbgpDomain, Inventory } from "@birdbox/contracts/inventory";
import { extractBgpProtocolConfig } from "../../../../packages/contracts/src/config-snippet.js";
import { isCredentialField, SECRET_PLACEHOLDER } from "../../../../packages/contracts/src/credential-fields.js";
import { isBirdSourceField, redactBirdSource } from "../../../../packages/contracts/src/credential-text.js";
import { object, text, validDomain, positiveInteger } from "../shared/receipt-shapes";
import { matchingScope } from "../shared/review-scope";

type Review = IbgpDomainPreviewResponse;
type Config = NonNullable<Review["configs"]>[number];
export interface ReviewInput {
  domain: IbgpDomain;
  sessions: BgpSession[];
  previousIds: string[];
  revision: number | null | undefined;
}

/** Field order is irrelevant. The server trims input and never echoes keys
 * or credentials embedded in BIRD directives. Review-to-receipt comparisons
 * use exact values without any input transformations. */
function sameFields(left: unknown, right: unknown, submitted = false, key = ""): boolean {
  if (submitted && typeof left === "string") {
    const value = left.replaceAll("\r\n", "\n").trim();
    if (isCredentialField(key) && value) return right === SECRET_PLACEHOLDER;
    left = isBirdSourceField(key) ? redactBirdSource(value, key) : value;
    if (left === "" && right === null) return true;
  }
  if (left === right) return true;
  if (Array.isArray(left)) return Array.isArray(right) && left.length === right.length
    && left.every((value, i) => sameFields(value, right[i], submitted));
  if (!object(left) || !object(right)) return false;
  const fields = Object.keys(left).filter(name => left[name] !== undefined);
  return fields.length === Object.keys(right).length && fields.every(name =>
    Object.hasOwn(right, name) && sameFields(left[name], right[name], submitted, name));
}

function sameDomain(draft: IbgpDomain, actual: IbgpDomain, submitted = false): boolean {
  if (!validDomain("ibgp-domains", actual, draft.id) || draft.name.trim() !== actual.name || draft.asn !== actual.asn) return false;
  const members = new Map(draft.members.map(member => [member.nodeId, member.address.trim()]));
  const edges = new Map(draft.adjacencies.map(edge => [edge.id, edge]));
  return members.size === draft.members.length && members.size === actual.members.length
    && actual.members.every(member => members.get(member.nodeId) === member.address && members.delete(member.nodeId))
    && edges.size === draft.adjacencies.length && edges.size === actual.adjacencies.length
    && actual.adjacencies.every(edge => sameFields(edges.get(edge.id), edge, submitted) && edges.delete(edge.id));
}

function sessionCandidate(input: ReviewInput, domain: IbgpDomain): Map<string, BgpSession> {
  const byId = new Map(input.sessions.map(session => [session.id, session]));
  const addresses = new Map(domain.members.map(member => [member.nodeId, member.address]));
  const expected = new Map<string, BgpSession>();
  for (const edge of domain.adjacencies) {
    for (const side of ["left", "right"] as const) {
      const id = side === "left" ? edge.leftSessionId : edge.rightSessionId;
      const nodeId = side === "left" ? edge.leftNodeId : edge.rightNodeId;
      const session = byId.get(id);
      if (!session || session.nodeId !== nodeId || !text(session.peerId) || !text(session.protocolName)
          || !session.bgp || !session.channels?.ipv4 || !session.channels?.ipv6 || !addresses.has(nodeId)) continue;
      expected.set(id, {
        ...session, localAddress: session.localAddress || addresses.get(nodeId) || null,
        localAsn: domain.asn, enabled: edge.enabled, sessionType: "ibgp",
        managedBy: { kind: "ibgp-domain", domainId: domain.id, adjacencyId: edge.id },
      });
    }
  }
  return expected;
}

function successful(validation: NodeCommandResponse): boolean {
  return validation?.ok === true && typeof validation.stdout === "string" && typeof validation.stderr === "string";
}

function matchesSessions(input: ReviewInput, result: Review, configs: Map<string, Config>): boolean {
  const { domain, sessions, sides } = result;
  const expected = sessionCandidate(input, domain);
  if (expected.size !== domain.adjacencies.length * 2 || expected.size !== input.sessions.length
      || !Array.isArray(sessions) || !Array.isArray(sides)
      || expected.size !== sessions.length || expected.size !== sides.length) return false;
  const reviewed = new Map<string, BgpSession>();
  for (const session of sessions) {
    if (!session || !sameFields(expected.get(session.id), session, true) || !expected.delete(session.id)) return false;
    reviewed.set(session.id, session);
  }
  const left = new Set(domain.adjacencies.map(edge => edge.leftSessionId));
  for (const side of sides) {
    const session = reviewed.get(side?.session?.id);
    if (!session || side.nodeId !== session.nodeId || !text(side.nodeName)
        || side.side !== (left.has(session.id) ? "left" : "right") || !sameFields(session, side.session)
        || !successful(side.validation) || typeof side.config !== "string") return false;
    const config = configs.get(side.nodeId);
    if (config && (config.nodeName !== side.nodeName || !config.config.includes(side.config))) return false;
    if (session.enabled ? !text(side.config) || extractBgpProtocolConfig(side.config, session.protocolName) !== side.config.trim()
      : side.config !== "") return false;
    reviewed.delete(session.id);
  }
  return true;
}

export function completeReview(input: ReviewInput, result: Review): boolean {
  if (result?.valid !== true || !positiveInteger(input.revision) || result.inventoryRevision !== input.revision
      || !text(result.previewId) || !text(result.candidateHash) || !sameDomain(input.domain, result.domain, true)) return false;
  const { configs, affectedNodeIds, unchangedNodeIds = [] } = result;
  const all = new Set([...input.previousIds, ...input.domain.members.map(member => member.nodeId)]);
  if (!Array.isArray(configs) || !Array.isArray(affectedNodeIds) || !Array.isArray(unchangedNodeIds)
      || !matchingScope([...all], [...affectedNodeIds, ...unchangedNodeIds])
      || !matchingScope(affectedNodeIds, configs.map(item => item?.nodeId))) return false;
  // A credential-only edit can have equal masked before/after text.
  if (!configs.every(item => item.checked === true && text(item.nodeName) && text(item.diff)
      && text(item.config) && typeof item.previousConfig === "string" && successful(item.validation))) return false;
  return matchesSessions(input, result, new Map(configs.map(config => [config.nodeId, config])));
}

/** A ticket match alone cannot populate the editor. Both the write response
 * and a subsequent read must carry the complete pair of committed sessions. */
export function matchesCommittedReview(candidate: Review, inventory: Inventory): boolean {
  const { domain, sessions } = candidate;
  if (!Array.isArray(inventory?.ibgpDomains) || !Array.isArray(inventory.sessions)) return false;
  const domains = inventory.ibgpDomains.filter(item => item?.id === domain.id);
  if (domains.length !== 1 || !domains[0] || !sameDomain(domain, domains[0])) return false;
  const expected = new Map(sessions.map(session => [session.id, session]));
  const ids = new Set(expected.keys());
  return expected.size === sessions.length && inventory.sessions.every(session => {
    if (!session) return false;
    if (session.managedBy?.domainId !== domain.id && !ids.has(session.id)) return true;
    return sameFields(expected.get(session.id), session) && expected.delete(session.id);
  }) && expected.size === 0;
}
