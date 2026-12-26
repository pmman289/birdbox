import net from "node:net";
import path from "node:path";
import type { CidrDefine, Inventory, ManagedNode } from "../packages/contracts/src/inventory.js";
import { resourceAppliesToNode } from "../packages/contracts/src/resource-scope.js";
import { managedFile } from "./bird-include.js";
import { activeConfigPath } from "./bird-normalize-common.js";
import { configResourcePath, irrFileName, usesIrrFile, type NodeConfigBundle } from "./config-bundle.js";
import { fail } from "./errors.js";

/** Never resolve DNS from an ownership check. Canonicalize the literal
 * endpoints the SSH client can reach under more than one spelling. */
function canonicalHost(name: string): string {
  if (!net.isIPv6(name)) return name.replace(/\.$/, "");
  const address = new URL(`http://[${name}]`).hostname;
  const mapped = /^\[::ffff:([\da-f]+):([\da-f]+)\]$/.exec(address);
  if (!mapped) return address;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >>> 8, high & 255, low >>> 8, low & 255].join(".");
}

function endpoint(node: ManagedNode): string | null {
  if (node.transport !== "ssh" || !node.sshHost) return null;
  const name = node.sshHost.slice(node.sshHost.lastIndexOf("@") + 1).toLowerCase();
  return `ssh:${canonicalHost(name)}:${node.sshPort}`;
}

export { endpoint as sshEndpoint };

export function sshTargetLock(node: ManagedNode): string | null {
  const host = endpoint(node);
  return host && `${host}:${activeConfigPath(node)}`;
}

function resourceNames(config: NodeConfigBundle): string[] {
  return [...config.resources.map(file => file.relativePath), ...(config.removedResources ?? [])];
}

/** A router being onboarded has no durable node ID. Lock its physical files
 * as well, including IRR includes that are shared by every main file in a directory. */
export function sshFileLocks(node: ManagedNode, config: NodeConfigBundle): string[] {
  const host = endpoint(node);
  if (!host) return [];
  return [
    `${host}:${activeConfigPath(node)}`,
    ...resourceNames(config).map(name => `${host}:${configResourcePath(node, name)}`),
  ];
}

interface Owner {
  node: ManagedNode;
  active: string;
  defines: ReadonlyMap<string, CidrDefine>;
}

function usesManagedPath(node: ManagedNode, active: string, generated: string): boolean {
  return managedFile(active, generated) || managedFile(node.socketPath, generated)
    || (node.deploymentMode === "include" && managedFile(node.mainConfigPath, generated));
}

/** Old inventories may contain aliases. Keep them readable and check for
 * collisions only on the host about to be changed. Include the old inventory
 * during a transition so deleting an IRR file cannot overwrite another backup. */
export class SshTargets {
  readonly #owners = new Map<string, Owner[]>();
  readonly #defines: CidrDefine[];

  constructor(state: Inventory, previous?: Inventory) {
    this.#defines = state.defines.filter(usesIrrFile);
    this.#index(state.nodes, this.#defines);
    if (previous && previous !== state) this.#index(previous.nodes, previous.defines.filter(usesIrrFile));
  }

  #index(nodes: ManagedNode[], defines: CidrDefine[]): void {
    let byFile: Map<string, CidrDefine> | undefined;
    for (const node of nodes) {
      const host = endpoint(node);
      if (!host) continue;
      const owners = this.#owners.get(host) ?? [];
      byFile ??= new Map(defines.map(item => [irrFileName(item), item]));
      owners.push({ node, active: activeConfigPath(node), defines: byFile });
      this.#owners.set(host, owners);
    }
  }

  check(node: ManagedNode, config?: NodeConfigBundle): void {
    const host = endpoint(node);
    if (!host) return;
    const active = activeConfigPath(node);
    let resources: Set<string> | undefined;
    for (const owner of this.#owners.get(host) ?? []) {
      if (owner.node.id === node.id) continue;
      if (usesManagedPath(node, active, owner.active) || usesManagedPath(owner.node, owner.active, active)) {
        fail(409, `节点 ${node.name} 的 SSH 配置部署目标已被其他节点使用，请检查主机、端口和配置路径`, "SSH_TARGET_CONFLICT");
      }
      if (path.posix.dirname(active) !== path.posix.dirname(owner.active)) continue;
      resources ??= new Set(config ? resourceNames(config)
        : this.#defines.filter(item => resourceAppliesToNode(item, node.id)).map(irrFileName));
      for (const file of resources) {
        const item = owner.defines.get(file);
        if (!item || !resourceAppliesToNode(item, owner.node.id)) continue;
        fail(409, `节点 ${node.name} 与 ${owner.node.name} 共用 SSH 上的 IRR 文件，请为节点设置独立的生成配置目录`, "SSH_TARGET_CONFLICT");
      }
    }
  }
}
