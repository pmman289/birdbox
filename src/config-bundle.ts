import path from "node:path";
import type { CidrDefine, ManagedNode, PolicyDefine } from "../packages/contracts/src/inventory.js";
import { activeConfigPath, assertValidation } from "./bird-normalize-common.js";
import { optionalRecord } from "./errors.js";

export interface ConfigResourceFile {
  relativePath: string;
  content: string;
}

export interface NodeConfigBundle {
  main: string;
  resources: ConfigResourceFile[];
  removedResources?: string[];
}

export function usesIrrFile(resource: PolicyDefine): resource is CidrDefine & { entrySource: { kind: "irr-as-set" } } {
  return resource.enabled && resource.type !== "expression" && resource.entrySource.kind === "irr-as-set";
}

export function irrFileName(resource: CidrDefine): string {
  return `define_${resource.id}.conf`;
}

export function configResourcePath(node: ManagedNode, relativePath: string): string {
  return path.posix.join(path.posix.dirname(activeConfigPath(node)), "resources", relativePath);
}

const RESOURCE_PATH = /^define_[A-Za-z_][A-Za-z0-9_]*\.conf$/;

/** Older journal records contain only the generated main file. */
export function configBundle(value: unknown): NodeConfigBundle {
  if (typeof value === "string") return { main: value, resources: [], removedResources: [] };
  const input = optionalRecord(value);
  assertValidation(typeof input.main === "string" && Array.isArray(input.resources), "节点配置格式不合法");
  const seen = new Set<string>();
  const resources = input.resources.map((item: unknown) => {
    const { relativePath, content } = optionalRecord(item);
    assertValidation(typeof relativePath === "string" && RESOURCE_PATH.test(relativePath), "资源片段路径不合法");
    assertValidation(typeof content === "string", "资源片段内容不合法");
    assertValidation(!seen.has(relativePath), "资源片段路径重复");
    seen.add(relativePath);
    return { relativePath, content };
  });
  const removed = input.removedResources === undefined ? [] : input.removedResources;
  assertValidation(Array.isArray(removed), "待删除资源片段列表不合法");
  const removedResources = removed.map((relativePath: unknown) => {
    assertValidation(typeof relativePath === "string" && RESOURCE_PATH.test(relativePath), "待删除资源片段路径不合法");
    assertValidation(!seen.has(relativePath), "资源片段不能同时更新和删除或重复删除");
    seen.add(relativePath);
    return relativePath;
  });
  return { main: input.main, resources, removedResources };
}

export function configBundleText(bundle: NodeConfigBundle): string {
  return [bundle.main, ...bundle.resources.map(file => `\n# 文件 ${file.relativePath}\n${file.content}`)].join("\n");
}

/** Compare rendered inventories before adding the per-transaction removal list. */
export function sameRenderedConfig(left: NodeConfigBundle, right: NodeConfigBundle): boolean {
  return left.main === right.main && left.resources.length === right.resources.length &&
    left.resources.every(({ relativePath, content }, index) => {
      const other = right.resources[index];
      return other?.relativePath === relativePath && other.content === content;
    });
}
