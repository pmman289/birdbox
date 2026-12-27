import net from "node:net";

import type {
  AddressFamily,
} from "../packages/contracts/src/inventory.js";
import type {
  ProtocolChannelRuntime,
  ProtocolRuntime,
  RouteDetail,
} from "../packages/contracts/src/api.js";

type ProtocolStatus = Omit<ProtocolRuntime, "name">;

interface ParsedRouteDetails {
  family: AddressFamily;
  table: string | null;
  routes: RouteDetail[];
  truncated: boolean;
  limit: number;
}

export interface RoutePathHop {
  address: string | null;
  interface: string | null;
}

export interface RoutePathEntry extends RouteDetail {
  nextHops: RoutePathHop[];
}

interface PendingRoute extends Omit<RouteDetail, "details"> {
  details: string[];
}

function validationError(message: string): never {
  const error = new Error(message) as Error & { status: number };
  error.status = 400;
  throw error;
}

function routeCount(
  channels: ProtocolChannelRuntime[],
  key: "imported" | "exported",
): number | null {
  return channels.some((channel) => channel[key] !== null)
    ? channels.reduce((total, channel) => total + (channel[key] ?? 0), 0)
    : null;
}

export function parseProtocolStatus(raw: unknown): ProtocolStatus {
  const text = String(raw ?? "");
  const header = text.match(/^1002-[^\s]+\s+BGP\b[^\r\n]*$/m)?.[0] ?? "";
  const state = text.match(/BGP state:\s+([^\r\n]+)/i)?.[1]?.trim() ?? null;
  const bgpSection = state ? text.slice(text.search(/BGP state:/i)) : text;
  const neighbor = text.match(/Neighbor address:\s+([^\s]+)/i)?.[1] ?? null;
  const neighborAs = text.match(/Neighbor AS:\s+(\d+)/i)?.[1] ?? null;
  const channelHeaders = [...text.matchAll(/^(?:\d{4}[- ]?)?\s*Channel\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/gmi)];
  const channelEntries: Array<[string, ProtocolChannelRuntime]> = [];

  for (let index = 0; index < channelHeaders.length; index += 1) {
    const match = channelHeaders[index];
    const name = match?.[1];
    if (!match || !name || match.index === undefined) continue;
    const end = channelHeaders[index + 1]?.index ?? text.length;
    const section = text.slice(match.index, end);
    const routeCounts = section.match(/Routes:\s+(\d+) imported,\s+(\d+) exported(?:,\s+(\d+) preferred)?/i);
    channelEntries.push([name.toLowerCase(), {
      state: section.match(/State:\s+([^\r\n]+)/i)?.[1]?.trim() ?? null,
      table: section.match(/Table:\s+([^\s]+)/i)?.[1] ?? null,
      imported: routeCounts ? Number(routeCounts[1]) : null,
      exported: routeCounts ? Number(routeCounts[2]) : null,
      preferred: routeCounts?.[3] ? Number(routeCounts[3]) : null,
    }]);
  }

  const channels = Object.fromEntries(channelEntries);
  const fallbackRoutes = bgpSection.match(/Routes:\s+(\d+) imported,\s+(\d+) exported/i);
  const channelValues = Object.values(channels);
  return {
    configured: text.length > 0 && !/Unable to connect/i.test(text),
    disabled: /\b(?:Admin down|Disabled)\b/i.test(header),
    state,
    established: state?.toLowerCase() === "established",
    neighbor,
    neighborAs: neighborAs ? Number(neighborAs) : null,
    imported: channelValues.length ? routeCount(channelValues, "imported") : (fallbackRoutes ? Number(fallbackRoutes[1]) : null),
    exported: channelValues.length ? routeCount(channelValues, "exported") : (fallbackRoutes ? Number(fallbackRoutes[2]) : null),
    ...(channelValues.length ? { channels } : {}),
  };
}

export function parseProtocolStatuses(raw: unknown): ProtocolRuntime[] {
  const text = String(raw ?? "");
  const headers = [...text.matchAll(/^1002-([^\s]+)[ \t]+(\S+)/gm)];
  return headers.flatMap((match, index) => {
    const name = match[1];
    if (!name || match[2] !== "BGP" || match.index === undefined) return [];
    const end = headers[index + 1]?.index ?? text.length;
    return [{ name, ...parseProtocolStatus(text.slice(match.index, end)) }];
  });
}

/** Keep only one verbose protocol block when a BIRD version ignores the name filter. */
export function extractProtocolDetails(raw: unknown, protocolName: string): string {
  const text = String(raw ?? "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const headers = lines.map((line, index) => {
    const match = line.match(/^1002-([^\s]+)\s/);
    return match?.[1] ? { name: match[1], index } : null;
  }).filter((item): item is { name: string; index: number } => item !== null);
  const header = headers.find((item) => item.name === protocolName);
  if (!header) return headers.length ? "" : text.trim();
  const next = headers.find((item) => item.index > header.index);
  return lines.slice(header.index, next?.index ?? lines.length).join("\n").trim();
}

/** Older nodes may still send an entire route table. Do not allocate one
 * string per row or scan past the first complete page and its lookahead. */
function* responseLines(text: string): Generator<string> {
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf("\n", start);
    if (end === -1) {
      yield text.slice(start);
      break;
    }
    yield text.slice(start, text.charCodeAt(end - 1) === 13 ? end - 1 : end);
    start = end + 1;
  }
}

export function parseRouteDetails(raw: unknown, family: AddressFamily, limit = 200, offset = 0): ParsedRouteDetails {
  if (family !== "ipv4" && family !== "ipv6") validationError("路由地址族不合法");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) validationError("路由明细数量限制不合法");
  if (!Number.isSafeInteger(offset) || offset < 0) validationError("路由明细偏移量不合法");
  const expectedFamily = family === "ipv4" ? 4 : 6;
  const routes: RouteDetail[] = [];
  let current: PendingRoute | null = null;
  let table: string | null = null;
  let truncated = false;
  let routeCount = 0;
  let effectiveOffset = offset;
  const pushCurrent = (): void => {
    if (!current) return;
    routes.push({ ...current, details: current.details.join("\n").trim() });
    current = null;
  };

  for (const inputLine of responseLines(String(raw ?? ""))) {
    if (!routeCount && inputLine.trim() === "---BIRDBOX-ROUTE-PAGED---") {
      // New Agents trim skipped routes before sending the response. Older
      // Agents send the complete output, so only the explicit marker changes
      // the parser's offset behavior.
      effectiveOffset = 0;
      continue;
    }
    if (inputLine.trim() === "---BIRDBOX-ROUTE-TRUNCATED---") {
      truncated = true;
      break;
    }
    const line = inputLine.replace(/^\d{4}[- ]/, "");
    const tableMatch = line.match(/^Table\s+([^:]+):\s*$/i);
    if (tableMatch?.[1]) {
      table = tableMatch[1].trim();
      continue;
    }
    if (/^BIRD\s+\S+\s+ready\.?$/i.test(line.trim()) || /^\d{4}\s*$/.test(line.trim())) continue;
    const routeMatch = line.match(/^\s*([0-9A-Fa-f:.]+\/(\d{1,3})(?:-\d{1,3})?)\s+(.+)$/);
    const prefix = routeMatch?.[1];
    if (prefix && Number(routeMatch[2]) <= (expectedFamily === 4 ? 32 : 128)
      && net.isIP(prefix.slice(0, prefix.lastIndexOf("/"))) === expectedFamily) {
      pushCurrent();
      routeCount += 1;
      if (routeCount <= effectiveOffset) {
        continue;
      }
      if (routes.length >= limit) {
        truncated = true;
        break;
      }
      current = { prefix, summary: routeMatch[3]?.trim() ?? "", details: [] };
      continue;
    }
    if (current && line.trim()) current.details.push(line.trimEnd());
  }
  pushCurrent();
  return { family, table, routes, truncated, limit };
}

/** Parse the selected route returned by `show route ... for <address> all`. */
export function parseRoutePath(raw: unknown, family: AddressFamily, limit = 16): {
  family: AddressFamily;
  table: string | null;
  routes: RoutePathEntry[];
  truncated: boolean;
  limit: number;
} {
  const parsed = parseRouteDetails(raw, family, limit);
  const routes = parsed.routes.map((route) => {
    const nextHops: RoutePathHop[] = [];
    for (const line of [route.summary.split("[", 1)[0] ?? "", ...route.details.split(/\r?\n/)]) {
      const via = line.match(/^\s*via\s+(\S+)(?:\s+on\s+(\S+))?/i);
      if (via) {
        nextHops.push({ address: via[1] ?? null, interface: via[2] ?? null });
        continue;
      }
      const device = line.match(/^\s*dev\s+(\S+)/i);
      if (device) nextHops.push({ address: null, interface: device[1] ?? null });
    }
    return { ...route, nextHops };
  });
  return { ...parsed, routes };
}
