import type { ChannelPolicy, CidrDefine } from "../packages/contracts/src/inventory.js";
import type { PolicyBindings } from "./bird-bindings.js";
import { assertValidation } from "./bird-normalize-common.js";

export function birdString(value: unknown): string {
  return `"${String(value).replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
}

export function indentBirdBlock(source: string, spaces: number): string {
  if (!source) return "";
  const indentation = " ".repeat(spaces);
  return `${source.split("\n").map((line) => `${indentation}${line}`).join("\n")}\n`;
}

export function renderPolicy(
  policy: ChannelPolicy,
  direction: "import" | "export",
  exportDefine: CidrDefine | null,
  { functionMap, filterMap }: PolicyBindings,
): string {
  if (policy.mode === "custom") {
    if (policy.inlineFilterSource !== null) {
      return `    ${direction} filter {\n${policy.inlineFilterSource.split("\n").map((line) => `      ${line}\n`).join("")}    };\n`;
    }
    const filter = policy.filterId === null ? undefined : filterMap.get(policy.filterId);
    assertValidation(filter, "会话引用了不可用的 Filter");
    return `    ${direction} filter ${filter.name};\n`;
  }
  if (direction === "export" && policy.formAction === "cidr") {
    assertValidation(exportDefine, "导出指定 CIDR 模式必须选择 CIDR Define");
  }
  const formDecision = direction === "import"
    ? `      ${policy.formAction === "all" ? "accept" : "reject"};\n`
    : policy.formAction === "all"
      ? "      accept;\n"
      : policy.formAction === "none"
        ? "      reject;\n"
        : `      if net ~ ${exportDefine?.name} then accept;\n`;
  const stepLines = policy.mode === "combined"
    ? policy.steps.map((step, index) => {
      if (step.type === "form") {
        const finalExportReject = direction === "export" && policy.formAction === "none" && index === policy.steps.length - 1;
        return finalExportReject ? "" : formDecision;
      }
      const resource = functionMap.get(step.functionId);
      assertValidation(resource?.callable, "会话引用了不可用的 Function");
      if (step.action === "execute") return `      ${resource.name}();\n`;
      return `      if ${resource.name}() then ${step.action};\n`;
    }).join("")
    : "";
  if (direction === "import") {
    return stepLines
      ? `    import filter {\n${stepLines}    };\n`
      : `    import ${policy.formAction};\n`;
  }
  if (policy.mode === "form") {
    if (policy.formAction === "all") return "    export all;\n";
    if (policy.formAction === "none") return "    export none;\n";
  }
  const renderedSteps = policy.mode === "combined" ? stepLines : formDecision;
  return `    export filter {\n${renderedSteps}      reject;\n    };\n`;
}
