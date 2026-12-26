import type { SourcePolicyEgress } from "../packages/contracts/src/inventory.js";
import { assertValidation, normalizeIPv4 } from "./bird-normalize-common.js";

function addressNumber(address: string): number {
  return address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

export function canonicalIPv4Cidr(value: unknown): string {
  const source = String(value ?? "").trim();
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(source);
  assertValidation(match, `源地址必须是合法的 IPv4 CIDR：${source}`);
  const address = normalizeIPv4(match[1], "源地址");
  const prefix = Number(match[2]);
  assertValidation(prefix <= 32, `源地址前缀长度不合法：${source}`);
  const mask = prefix === 0 ? 0 : 0xffffffff << (32 - prefix);
  const network = addressNumber(address) & mask;
  return `${[network >>> 24, (network >>> 16) & 255, (network >>> 8) & 255, network & 255].join(".")}/${prefix}`;
}

// Normalized IPv4 networks are half-open intervals. The upper endpoint of
// 0.0.0.0/0 is 2^32, which must never be coerced to a 32-bit bitmask.
function range(source: string) {
  const separator = source.indexOf("/");
  const start = addressNumber(source.slice(0, separator));
  return { source, start, end: start + 2 ** (32 - Number(source.slice(separator + 1))) };
}

export { range as sourceRange };

export function assertDisjointSources(sources: string[], describe: (a: string, b: string) => string): void {
  const ranges = sources.map(range).sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    const first = ranges[i - 1]!, second = ranges[i]!;
    if (second.start < first.end) assertValidation(false, describe(first.source, second.source));
  }
}

export interface SourcePolicyGatewayConflict {
  gatewayResourceId: string;
  gatewayResourceLabel: string;
  gatewayGroupId: string;
  gateway: string;
  sourceResourceId: string;
  sourceResourceLabel: string;
  sourceGroupId: string;
  source: string;
}

/** Match a source range only against gateways within it, keeping the original
 * gateway and selector order used by manual plan diagnostics. */
export function sourcePolicyGatewayConflicts(resources: readonly SourcePolicyEgress[]): SourcePolicyGatewayConflict[] {
  const groups = resources.flatMap((resource) => resource.groups.map((group) => ({
    resource, group, address: addressNumber(group.egressAddress), conflicts: [] as SourcePolicyGatewayConflict[],
  })));
  const gateways = [...groups].sort((a, b) => a.address - b.address);
  for (const { resource, group } of groups) {
    for (const source of group.sources) {
      const { start, end } = range(source);
      let low = 0, high = gateways.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (gateways[middle]!.address < start) low = middle + 1;
        else high = middle;
      }
      for (let i = low; i < gateways.length && gateways[i]!.address < end; i++) {
        const gateway = gateways[i]!;
        gateway.conflicts.push({
          gatewayResourceId: gateway.resource.id,
          gatewayResourceLabel: gateway.resource.label,
          gatewayGroupId: gateway.group.id,
          gateway: gateway.group.egressAddress,
          sourceResourceId: resource.id,
          sourceResourceLabel: resource.label,
          sourceGroupId: group.id,
          source,
        });
      }
    }
  }
  return groups.flatMap(({ conflicts }) => conflicts);
}
