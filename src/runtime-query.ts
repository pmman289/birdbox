import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { inspectProtocolDetails } from "./bird-runtime.js";

// Leave time for serialization and transport within the dashboard's 20s read deadline.
export const RUNTIME_READ_TIMEOUT_MS = 15_000;

/** Bound one read. Stop the underlying RPC too, even if the caller has gone away. */
export async function timedRead<T>(
  timeoutMs: number,
  read: (signal: AbortSignal) => Promise<T>,
  message = "运行态查询超时",
  parent?: AbortSignal,
): Promise<T> {
  parent?.throwIfAborted();
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal;
  const timer = setTimeout(() => controller.abort(new Error(message)), timeoutMs);
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      read(signal).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener("abort", cancel);
  }
}

/** A missing protocol is a valid inspection result, distinct from a failed node query. */
export async function protocolOutput(
  node: ManagedNode, name: string, timeoutMs = RUNTIME_READ_TIMEOUT_MS, parent?: AbortSignal,
): Promise<string> {
  const result = await timedRead(timeoutMs, signal => inspectProtocolDetails(node, name, timeoutMs, signal), undefined, parent);
  if (!result.ok && !/no protocols? match(?:es)?|no such protocol/i.test(`${result.error} ${result.output}`)) {
    throw new Error(result.error || "无法读取协议状态");
  }
  return result.output;
}

const NODE_CONCURRENCY = 12;

/** Bounded fan-out with a single wall-clock budget, preserving inventory order.
 * Every node reader accepts an aborted signal and can return its own "not
 * checked" representation. A disconnected HTTP reader discards the whole batch.
 */
export async function mapRuntimeNodes<Input, Output>(
  inputs: readonly Input[], parent: AbortSignal | undefined,
  read: (input: Input, signal: AbortSignal) => Promise<Output>,
  timeoutMs = RUNTIME_READ_TIMEOUT_MS,
): Promise<Output[]> {
  parent?.throwIfAborted();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("本轮检查超时，请刷新后重试")), timeoutMs);
  const signal = parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal;
  const output = new Array<Output>(inputs.length);
  let next = 0;
  const work = async () => {
    while (next < inputs.length) {
      parent?.throwIfAborted();
      const index = next++;
      output[index] = await read(inputs[index]!, signal);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(inputs.length, NODE_CONCURRENCY) }, work));
    parent?.throwIfAborted();
    return output;
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}
