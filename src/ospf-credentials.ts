import type { OspfDomain } from "../packages/contracts/src/inventory.js";
import { optionalRecord, record, type UnknownRecord } from "./errors.js";
import { resolveSubmittedSecrets } from "./inventory-redaction.js";
import { toOspfDomainModel } from "./ospf-model.js";

/** The compact API identifies passwords as local and remote. Match them by
 * link ID and endpoint node across direction changes. A replacement node
 * never inherits the password of the endpoint it replaced. */
export function resolveOspfCredentials(input: UnknownRecord, source: OspfDomain | null): UnknownRecord {
  const previous = source && toOspfDomainModel(source);
  if (!Array.isArray(input.links)) return resolveSubmittedSecrets(input, previous);
  if (Array.isArray(input.members) || Array.isArray(input.areas)) {
    // The editor sends both projections. Structured endpoints own the
    // credentials here, even when the compact aliases still hold masks
    // from an earlier unsaved preview.
    const links = input.links.map((raw, i) => {
      const { options: _shared, localOptions: _local, remoteOptions: _remote, ...link } =
        record(raw, `OSPF 链路 ${i + 1} 必须是对象`);
      return link;
    });
    return resolveSubmittedSecrets({ ...input, links }, previous);
  }
  if (!previous) return resolveSubmittedSecrets(input, null);
  const byId = new Map(previous.links.map((link) => [link.id, link]));
  const credentials: UnknownRecord[] = [];
  const links = input.links.map((raw, i) => {
    const link = record(raw, `OSPF 链路 ${i + 1} 必须是对象`);
    const old = byId.get(String(link.id ?? ""));
    if (!old) return link;
    const local = String(link.fromNodeId ?? link.from ?? "").trim();
    const remote = String(link.toNodeId ?? link.to ?? "").trim();
    const byNode = (id: string) => old.endpoints?.find((endpoint) => endpoint.nodeId === id)?.options;
    credentials.push({ ...old, options: byNode(local), localOptions: byNode(local), remoteOptions: byNode(remote) });
    // A legacy shared password placeholder must be resolved independently
    // when the stored endpoints have different keys.
    if (optionalRecord(link.options).password !== undefined) {
      return { ...link, localOptions: link.localOptions ?? link.options, remoteOptions: link.remoteOptions ?? link.options };
    }
    return link;
  });
  return resolveSubmittedSecrets({ ...input, links }, { ...previous, links: credentials });
}
