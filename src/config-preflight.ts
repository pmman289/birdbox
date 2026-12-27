import { SshTargets } from "./ssh-targets.js";
import type { Inventory, PolicyCollection } from "../packages/contracts/src/inventory.js";
import { validateInventory } from "./bird.js";
import { configBundleText, sameRenderedConfig, type NodeConfigBundle } from "./config-bundle.js";
import { configChanges, type DiffStyle } from "./config-diff.js";
import type { DeploymentService } from "./deployment-service.js";
import { fail, isPublicError } from "./errors.js";
import { configBundleForNode, findNode, staticValidationError } from "./inventory-domain.js";
import type { NodeCommandResult } from "./node-executor.js";
import { resourceNodeIds, uniqueNodeIds } from "./resource-impact.js";
import { redactDiagnostic } from "./secret-redaction.js";
import type { InventoryStore } from "./store.js";

interface ConfigPreview {
  nodeId: string;
  nodeName: string;
  checked: boolean;
  config: string;
  previousConfig: string;
  changes: ReturnType<typeof configChanges>;
  validation: NodeCommandResult;
}

interface PreviewOptions {
  signal?: AbortSignal;
  /** Disabled resources are checked as enabled, while the user sees the actual draft. */
  probe?: Inventory;
  mainOnly?: boolean;
  /** Resync checks the current desired files even if inventory is unchanged. */
  force?: boolean;
  offlineRepair?: boolean;
  style?: DiffStyle;
}

interface PreflightContext {
  store: InventoryStore;
  deploymentService: DeploymentService;
}

export type ProbeCollection = PolicyCollection | "pipeProtocols" | "directProtocols" | "kernelProtocols" | "rpki" | "staticProtocols" | "sourcePolicies";

/** Reuse an enabled candidate as-is. A disabled draft must also be valid when enabled later. */
export function enabledResourceProbe(state: Inventory, collection: ProbeCollection, id: string): Inventory {
  const items = state[collection];
  const resource = items.find(item => item.id === id);
  if (!resource) fail(404, "预检资源不存在");
  if (resource.enabled) return state;
  return validateInventory({ ...state, [collection]: items.map(item => item.id === id ? { ...item, enabled: true } : item) });
}

export async function preflightDisabledResource(
  deploy: DeploymentService, candidate: Inventory, collection: ProbeCollection, id: string,
): Promise<void> {
  const probe = enabledResourceProbe(candidate, collection, id);
  if (probe === candidate) return;
  const owners = new SshTargets(probe);
  const resource = probe[collection].find(item => item.id === id)!;
  for (const nodeId of resourceNodeIds(probe, resource)) {
    const node = findNode(probe, nodeId);
    const bundle = configBundleForNode(probe, node);
    const validation = publicValidation(await deploy.preflight(node, bundle, undefined, owners));
    if (validation.ok) continue;
    const detail = redactDiagnostic(validation.stderr || validation.stdout);
    const label = "name" in resource ? resource.name : resource.label;
    const fallback = `${label} 的 BIRD 语法检查失败`;
    const message = collection === "staticProtocols" ? staticValidationError(bundle.main, detail, fallback) : detail || fallback;
    fail(422, `${node.name}：${message}`);
  }
}

export async function assertPreviewRevision(store: InventoryStore, revision: number | null, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const latest = await store.read();
  signal?.throwIfAborted();
  if (revision !== store.revisionOf(latest)) fail(409, "库存在预检期间已变化，请重新预检", "STATE_CONFLICT");
}

// Each in-flight node may hold several large BIRD files and an SSH process.
// Limit each request separately so a slow group cannot block an unrelated preview.
const PREVIEW_CONCURRENCY = 8;

async function previewNodes(
  ids: string[], parent: AbortSignal | undefined, preview: (nodeId: string, signal: AbortSignal) => Promise<ConfigPreview>,
): Promise<ConfigPreview[]> {
  parent?.throwIfAborted();
  const group = new AbortController();
  const signal = parent ? AbortSignal.any([parent, group.signal]) : group.signal;
  const nodeIds = uniqueNodeIds(ids);
  const results = new Array<ConfigPreview>(nodeIds.length);
  let next = 0;
  async function worker() {
    while (!signal.aborted && next < nodeIds.length) {
      const index = next++;
      try {
        results[index] = await preview(nodeIds[index]!, signal);
      } catch (error) {
        // A broken draft invalidates the entire response. Stop submitting
        // work, cancel active transfers and drain their locks before returning.
        if (!signal.aborted) group.abort(error);
        return;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(nodeIds.length, PREVIEW_CONCURRENCY) }, worker));
  signal.throwIfAborted();
  return results;
}

/** Only the public result fields cross the review boundary. A malformed
 * agent response cannot be treated as a successful syntax check. */
export function publicValidation(result: NodeCommandResult): NodeCommandResult {
  if (!result || typeof result.ok !== "boolean"
    || (result.stdout != null && typeof result.stdout !== "string")
    || (result.stderr != null && typeof result.stderr !== "string")) {
    return { ok: false, stdout: "", stderr: "节点预检未返回有效结果", code: "NODE_PREFLIGHT_INVALID" };
  }
  return {
    ok: result.ok, stdout: redactDiagnostic(result.stdout ?? ""), stderr: redactDiagnostic(result.stderr ?? ""),
    ...(typeof result.code === "number" && { code: result.code }),
    ...(typeof result.code === "string" && { code: redactDiagnostic(result.code) }),
    ...(result.rollbackPrepared === true && { rollbackPrepared: true }),
  };
}

export function createConfigPreflight({ store, deploymentService }: PreflightContext) {
  return async function previewConfigs(current: Inventory, candidate: Inventory, ids: string[], options: PreviewOptions): Promise<ConfigPreview[]> {
    const { probe } = options;
    options.signal?.throwIfAborted();
    const revision = store.revisionOf(current);
    const owners = new SshTargets(probe ?? candidate, current);
    const configs = await previewNodes(ids, options.signal, async (nodeId, signal) => {
      signal?.throwIfAborted();
      const node = findNode(candidate, nodeId);
      const before = configBundleForNode(current, findNode(current, nodeId));
      const after = configBundleForNode(candidate, node);
      const targets: NodeConfigBundle[] = [];
      if (options.force || !sameRenderedConfig(before, after)) targets.push(after);
      if (probe && probe !== candidate) {
        const enabled = configBundleForNode(probe, node);
        if (!sameRenderedConfig(after, enabled)) targets.push(enabled);
      }
      const checked = targets.length > 0;
      let validation: NodeCommandResult = { ok: true, stdout: "", stderr: "" };
      if (checked) {
        try {
          for (const target of targets) {
            signal?.throwIfAborted();
            validation = publicValidation(await deploymentService.preflight(node, target, signal, owners, options.offlineRepair));
            signal.throwIfAborted();
            if (!validation.ok) break;
          }
        } catch (error) {
          signal?.throwIfAborted();
          validation = {
            ok: false, stdout: "", code: isPublicError(error) && error.code ? error.code : "NODE_PREFLIGHT_ERROR",
            stderr: isPublicError(error) ? redactDiagnostic(error.message) : "节点预检失败",
          };
        }
      }
      const config = options.mainOnly ? after.main : configBundleText(after);
      const previousConfig = options.mainOnly ? before.main : configBundleText(before);
      const changes = configChanges(previousConfig, config, options.style);
      return { nodeId, nodeName: node.name, checked, config, previousConfig, changes, validation };
    });
    await assertPreviewRevision(store, revision, options.signal);
    return configs;
  };
}

export function resourcePreview({ nodeId, config, changes, validation, checked }: ConfigPreview) {
  return { nodeId, config, diff: changes.unified, added: changes.added, removed: changes.removed, validation, checked };
}

/** A missing, duplicated or out-of-scope response cannot approve a change. */
export function passedPreflight(scope: string[], results: Pick<ConfigPreview, "nodeId" | "validation">[]): boolean {
  const ids = uniqueNodeIds(scope);
  return ids.length === results.length
    && results.every((result, i) => result.nodeId === ids[i] && result.validation.ok === true);
}
