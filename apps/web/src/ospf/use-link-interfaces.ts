import { computed, onBeforeUnmount, shallowReactive, watch } from "vue";
import type { ManagedNode } from "@birdbox/contracts/inventory";
import { api } from "../shared/api-client";

type Target = { id: string; connection: string };
type CacheEntry = Target & { expiresAt: number; interfaces: string[] };

/** Only the endpoints being edited need discovery. Results belong to one
 * connection and cannot be reused after a node has moved to a different host. */
export function useLinkInterfaces(nodes: () => ManagedNode[], endpoints: () => Array<string | null>) {
  const cache = shallowReactive(new Map<string, CacheEntry>());
  const requests = shallowReactive(new Map<string, Target & { controller: AbortController }>());
  const targets = computed(() => {
    const selected = new Set(endpoints().filter(Boolean));
    if (!selected.size) return [];
    return nodes().filter(node => selected.has(node.id)).map(node => ({
      id: node.id,
      connection: JSON.stringify([node.transport, node.sshHost, node.sshPort, node.sshUser, node.socketPath]),
    }));
  });

  async function discover(target: Target) {
    const { id, connection } = target;
    const controller = new AbortController();
    requests.set(id, { ...target, controller });
    try {
      const result = await api<{ interfaces: string[] }>(`/api/nodes/${encodeURIComponent(id)}/interfaces`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const interfaces = [...new Set(result.interfaces.filter(name => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)))];
      cache.set(id, { id, connection, expiresAt: Date.now() + 30_000, interfaces });
    } catch {
      // Manual entry remains available on old Agents and unreachable nodes.
    } finally {
      if (requests.get(id)?.controller === controller) requests.delete(id);
    }
  }

  watch(() => JSON.stringify(targets.value), () => {
    const active = new Map(targets.value.map(target => [target.id, target.connection]));
    for (const [id, request] of requests) {
      if (request.connection !== active.get(id)) {
        request.controller.abort();
        requests.delete(id);
      }
    }
    const now = Date.now();
    for (const [id, entry] of cache) {
      if (entry.expiresAt <= now || (active.has(id) && entry.connection !== active.get(id))) cache.delete(id);
    }
    for (const target of targets.value) {
      if (!cache.has(target.id) && !requests.has(target.id)) void discover(target);
    }
  }, { immediate: true });
  onBeforeUnmount(() => { for (const request of requests.values()) request.controller.abort(); });

  function interfacesForNode(id: string): string[] {
    return cache.get(id)?.interfaces ?? [];
  }

  function interfaceSource(id: string, value: string) {
    return cache.get(id)?.interfaces.includes(value) ? "discovered" : "manual";
  }

  function discoveryHint(id: string): string {
    if (requests.has(id)) return "正在获取接口，也可手动填写。";
    if (!cache.has(id)) return "无法自动发现接口，请手动填写。";
    return interfacesForNode(id).length ? "" : "节点未返回可选接口，请手动填写。";
  }

  return { interfacesForNode, interfaceSource, discoveryHint };
}
