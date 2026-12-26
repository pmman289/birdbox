import type { StaticProtocol, StaticRouteFilter, StaticRouteFilterOperation } from "../packages/contracts/src/inventory.js";
import { resolveStaticDefine, type PolicyBindings } from "./bird-bindings.js";
import { birdIdentifierList } from "./bird-identifiers.js";
import { isExactPrefix } from "./bird-prefix.js";
import { masterTable } from "./bird-routing-tables.js";
import { staticRouteAction } from "./bird-static.js";
import { indentBirdBlock, renderPolicy } from "./bird-render-policy.js";

interface StaticRouteDiagnosticLocation {
  resourceId: string;
  prefix: string;
  section: "route" | "custom" | "operation";
  operationIndex: number | null;
  line: number;
  column: number;
}

interface RenderedStaticRoute {
  prefix: string;
  action: string;
  routeFilter: StaticRouteFilter;
}

function renderStaticRouteFilterOperation(operation: StaticRouteFilterOperation): string {
  if (operation.type === "set") {
    const value = operation.attribute === "bgp_origin" ? `ORIGIN_${operation.value.toUpperCase()}` : operation.value;
    return `${operation.attribute} = ${value};`;
  }
  if (operation.type === "community") {
    const attribute = operation.list === "large" ? "bgp_large_community" : "bgp_community";
    if (operation.operation === "empty") return `${attribute}.empty;`;
    return `${attribute}.${operation.operation}((${operation.value.join(", ")}));`;
  }
  return Array.from({ length: operation.count }, () => `bgp_path.prepend(${operation.asn});`).join("\n");
}

function renderStaticRoute(resourceId: string, prefix: string, action: string, routeFilter: StaticRouteFilter): string {
  if (!routeFilter.operations.length && !routeFilter.custom) return `  route ${prefix} ${action};\n`;
  let source = `  # birdbox-source static=${resourceId} cidr=${prefix} route\n` +
    `  route ${prefix} ${action} {\n`;
  routeFilter.operations.forEach((operation, index) => {
    source += `    # birdbox-source static=${resourceId} cidr=${prefix} operation=${index + 1}\n`;
    source += indentBirdBlock(renderStaticRouteFilterOperation(operation), 4);
  });
  if (routeFilter.custom) {
    source += `    # birdbox-source static=${resourceId} cidr=${prefix} custom\n`;
    source += indentBirdBlock(routeFilter.custom, 4);
  }
  return `${source}  };\n`;
}

export function locateStaticRouteDiagnostic(config: unknown, diagnostic: unknown): StaticRouteDiagnosticLocation | null {
  const location = String(diagnostic ?? "").match(/:(\d+):(\d+)(?:\s|$)/);
  if (!location) return null;
  const lines = String(config ?? "").split("\n");
  const target = Number(location[1]) - 1;
  if (target < 0 || target >= lines.length) return null;
  for (let cursor = target; cursor >= 0; cursor -= 1) {
    const line = lines[cursor]!;
    // A failure later in the file must not inherit an earlier route's
    // operation marker. The closing line itself may carry a parser error.
    if (/^(?:protocol\s|\}|  route .*;\s*$)/.test(line)) return null;
    if (cursor < target && line === "  };") return null;
    const marker = line.match(/^\s*# birdbox-source static=([A-Za-z_][A-Za-z0-9_]*) cidr=(\S+) (route|custom|operation=(\d+))\s*$/);
    if (!marker) continue;
    return {
      resourceId: marker[1] ?? "",
      prefix: marker[2] ?? "",
      section: marker[3] === "route" ? "route" : marker[3] === "custom" ? "custom" : "operation",
      operationIndex: marker[4] ? Number(marker[4]) - 1 : null,
      line: Number(location[1]),
      column: Number(location[2]),
    };
  }
  return null;
}

function requiresBfd(source: string): boolean {
  if (!/\bbfd\b/i.test(source)) return false;
  const words = birdIdentifierList(source);
  return words.some((word, i) => word.toLowerCase() === "bfd" && !/^(off|no|false)$/i.test(words[i + 1] ?? ""));
}

export function renderStaticProtocols(staticProtocols: StaticProtocol[], bindings: PolicyBindings) {
  let config = "";
  let needsBfd = false;
  for (const resource of staticProtocols) {
    const staticDefine = resolveStaticDefine(resource, bindings.defineMap);
    const routes: RenderedStaticRoute[] = [];
    if (staticDefine) {
      for (const prefix of staticDefine.entries.filter(isExactPrefix)) {
        const action = resource.routeActions[prefix] ?? resource.action;
        if (action === null || (typeof action !== "string" && !action.enabled)) continue;
        const routeFilter = resource.routeFilters[prefix] ?? { operations: [], custom: "" };
        routes.push({ prefix, action: typeof action === "string" ? action : staticRouteAction(action), routeFilter });
      }
    }
    routes.push(...(resource.routes ?? []).filter(route => route.enabled).map(route => ({ prefix: route.prefix, action: staticRouteAction(route), routeFilter: route.filter })));
    const hasDirectRoutes = Boolean(resource.routes?.length || Object.values(resource.routeActions).some(action => typeof action !== "string")
      || (resource.action && typeof resource.action !== "string" && staticDefine?.entries.some(isExactPrefix)));
    if (!routes.length && !resource.raw && !hasDirectRoutes) continue;
    if (routes.some((route) => requiresBfd(route.action)) || requiresBfd(resource.raw)) needsBfd = true;
    config += `\nprotocol static ${resource.name} {\n` +
      `  ${resource.family} {\n` +
      (resource.table && resource.table.name !== masterTable(resource.family) ? `    table ${resource.table.name};\n` : "") +
      (resource.importPolicy ? renderPolicy(resource.importPolicy, "import", null, bindings) : `    import ${resource.import};\n`) +
      `    export ${resource.export};\n` +
      "  };\n";
    if (resource.checkLink) config += "  check link yes;\n";
    if (resource.igpTable) config += `  igp table ${resource.igpTable};\n`;
    for (const { prefix, action, routeFilter } of routes) {
      config += renderStaticRoute(resource.id, prefix, action, routeFilter);
    }
    if (resource.raw) config += indentBirdBlock(resource.raw, 2);
    config += "}\n";
  }
  return { config, needsBfd };
}
