import type { DirectProtocol, KernelExportPolicy, KernelProtocol, PipeProtocol } from "../packages/contracts/src/inventory.js";
import type { PolicyBindings } from "./bird-bindings.js";
import { birdString, renderPolicy } from "./bird-render-policy.js";
import { FAMILIES } from "./bird-routing-tables.js";

export function renderNodeProtocols(
  directList: DirectProtocol[], kernelList: KernelProtocol[], bindings: PolicyBindings,
): string {
  let output = "";
  for (const direct of directList) {
    output += `\nprotocol direct ${direct.name} {\n`;
    const interfaces = direct.interfaces.length ? direct.interfaces : ["*"];
    output += `  interface ${interfaces.map((item) => birdString(item)).join(", ")};\n`;
    if (direct.checkLink) output += "  check link yes;\n";
    // Direct's native defaults are import-all/export-none. Omitting the
    // policy block also keeps the generated declaration compatible with
    // BIRD versions that treat the two policies as a single channel type.
    if (direct.ipv4) output += "  ipv4;\n";
    if (direct.ipv6) output += "  ipv6;\n";
    output += "}\n";
  }
  for (const kernel of kernelList) {
    if (!kernel.enabled) continue;
    for (const family of FAMILIES) {
      if (!kernel[family]) continue;
      const suffix = family === "ipv4" ? "4" : "6";
      const protocolName = kernel.ipv4 && kernel.ipv6 ? `${kernel.name}${suffix}` : kernel.name;
      output += `\nprotocol kernel ${protocolName} {\n`;
      if (kernel.table !== null) output += `  kernel table ${kernel.table};\n`;
      if (kernel.scanTime !== null) output += `  scan time ${kernel.scanTime};\n`;
      if (kernel.persist) output += "  persist;\n";
      if (kernel.learn) output += "  learn;\n";
      if (kernel.gracefulRestart) output += "  graceful restart;\n";
      if (kernel.metric !== null && kernel.metric !== undefined) output += `  metric ${kernel.metric};\n`;
      if (kernel.mergePaths !== null && kernel.mergePaths !== undefined) output += `  merge paths on limit ${kernel.mergePaths};\n`;
      const importPolicy = renderPolicy(kernel.importPolicies?.[family] ?? kernel.importPolicy, "import", null, bindings).replace(/^    /gm, "  ");
      const kernelExport: KernelExportPolicy = kernel.exportPolicies?.[family] ?? {
        mode: "visual",
        policy: kernel.exportPolicy,
        prefSrc: null,
      };
      const exportPolicy = kernelExport.mode === "krt_prefsrc"
        ? `    export filter {\n      krt_prefsrc = ${kernelExport.prefSrc};\n      accept;\n    };\n`
        : renderPolicy(kernelExport.policy, "export", null, bindings);
      const renderedExportPolicy = exportPolicy.replace(/^    /gm, "  ");
      const table = kernel.tables?.[family]?.name;
      output += `  ${family} {\n${table ? `    table ${table};\n` : ""}${importPolicy}${renderedExportPolicy}  };\n`;
      output += "}\n";
    }
  }
  return output;
}

export function renderPipes(pipes: PipeProtocol[], bindings: PolicyBindings): string {
  let config = "";
  for (const pipe of pipes.filter((item) => item.enabled)) {
    config += `\nprotocol pipe ${pipe.name} {\n  table ${pipe.table.name};\n  peer table ${pipe.peerTable.name};\n`;
    config += renderPolicy(pipe.importPolicy, "import", null, bindings);
    config += renderPolicy(pipe.exportPolicy, "export", null, bindings);
    config += "}\n";
  }
  return config;
}
