import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import type { NodeRuntime } from "../packages/contracts/src/api.js";
import { inspectNode } from "./bird-runtime.js";
import { timedRead } from "./runtime-query.js";

const INSPECT_TIMEOUT_MS = 5_000;

export function unavailableNode(node: ManagedNode, error: unknown): NodeRuntime {
  return {
    nodeId: node.id, reachable: false, bird2: false, version: null, protocols: [], raw: "",
    error: error instanceof Error ? error.message.slice(0, 500) : "节点状态检查失败",
  };
}

export async function inspectNodeForDashboard(
  node: ManagedNode, parent?: AbortSignal, inspect: typeof inspectNode = inspectNode,
): Promise<NodeRuntime> {
  try {
    return await timedRead(INSPECT_TIMEOUT_MS, signal => inspect(node, INSPECT_TIMEOUT_MS, signal), "节点状态检查超时", parent);
  } catch (error) {
    return unavailableNode(node, error);
  }
}

interface Pending {
  controller: AbortController;
  readers: number;
  result: Promise<NodeRuntime>;
}

/** One controller can serve multiple browsers. Only unfinished reads of the
 * same revision are shared. A reader may leave without cancelling its peers. */
export class NodeInspections {
  readonly #pending = new Map<string, Pending>();
  readonly #inspect: typeof inspectNode;

  constructor(inspect: typeof inspectNode = inspectNode) {
    this.#inspect = inspect;
  }

  async read(node: ManagedNode, revision: number | null, signal?: AbortSignal): Promise<NodeRuntime> {
    if (signal?.aborted) return unavailableNode(node, signal.reason);
    if (revision === null) return inspectNodeForDashboard(node, signal, this.#inspect);
    const key = revision + ":" + node.id;
    let entry = this.#pending.get(key);
    if (!entry) {
      const controller = new AbortController();
      const result = inspectNodeForDashboard(node, controller.signal, this.#inspect).finally(() => {
        if (this.#pending.get(key)?.controller === controller) this.#pending.delete(key);
      });
      entry = { controller, readers: 0, result };
      this.#pending.set(key, entry);
    }
    entry.readers++;
    let cancel: (() => void) | undefined;
    try {
      if (!signal) return await entry.result;
      const left = new Promise<NodeRuntime>(resolve => {
        cancel = () => resolve(unavailableNode(node, signal.reason));
        signal.addEventListener("abort", cancel, { once: true });
      });
      return await Promise.race([entry.result, left]);
    } finally {
      if (cancel) signal?.removeEventListener("abort", cancel);
      entry.readers--;
      if (!entry.readers && this.#pending.get(key) === entry) {
        this.#pending.delete(key);
        entry.controller.abort();
      }
    }
  }
}
