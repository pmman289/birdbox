import type { ChannelPolicy, OspfInterfaceOptions, OspfNodeConfig } from "@birdbox/contracts/inventory";
import type { EditorLink } from "./domain-draft";
import { emptyInterfaceOptions } from "./domain-signature";
import { nodePairKey } from "./topology-geometry";

export const defaultImportPolicy = (): ChannelPolicy => ({
  mode: "combined",
  formAction: "all",
  filterId: null,
  inlineFilterSource: null,
  steps: [{ type: "form" }],
});
export const defaultExportPolicy = (): ChannelPolicy => ({
  mode: "combined",
  formAction: "none",
  filterId: null,
  inlineFilterSource: null,
  steps: [{ type: "form" }],
});

export interface LinkDraft {
  from: string;
  to: string;
  localInterface: string;
  remoteInterface: string;
  area: string;
}

export function validateLinkDraft(input: LinkDraft): string {
  if (!input.from || !input.to) return "请选择两端节点";
  if (input.from === input.to) return "本端和对端必须是不同节点";
  if (!input.localInterface.trim() || !input.remoteInterface.trim()) return "请选择两端接口";
  return "";
}

export function enableEndpoint(nodeId: string, routerId: string | null, existing?: OspfNodeConfig): OspfNodeConfig {
  if (existing) return { ...existing, enabled: true };
  return {
    nodeId, enabled: true, versions: ["ospfv2"], routerId: routerId || null,
    importPolicies: { ospfv2: defaultImportPolicy(), ospfv3: defaultImportPolicy() },
    exportPolicies: { ospfv2: defaultExportPolicy(), ospfv3: defaultExportPolicy() },
    exportDefineIds: { ospfv2: null, ospfv3: null }, bfd: false, gracefulRestart: false,
    redistributeStatic: false, protocolOptions: {}, areaOptions: {}, virtualLinks: [],
  };
}

function interfaceOptions(shared: boolean, prior?: OspfInterfaceOptions): OspfInterfaceOptions {
  return { ...(prior ?? emptyInterfaceOptions()), type: shared ? "ptmp" : "ptp" };
}

/** The same physical interface may appear on either end of other links.
 * Promote only those shared interfaces to multi-access without replacing
 * timers, authentication settings, or the opposite endpoint's options. */
export function appendOspfLink(
  links: readonly EditorLink[], id: string, input: LinkDraft,
  source: (nodeId: string, name: string) => "manual" | "discovered",
): EditorLink[] {
  const error = validateLinkDraft(input);
  if (error) throw new Error(error);
  const { from, to } = input;
  const localInterface = input.localInterface.trim();
  const remoteInterface = input.remoteInterface.trim();
  const pair = nodePairKey(from, to);
  const parallel = links.find(link => nodePairKey(link.from, link.to) === pair);
  const shared = new Set<string>();
  function mark(node: string, name: string) {
    const match = (node === from && name === localInterface) || (node === to && name === remoteInterface);
    if (match) shared.add(node);
    return match;
  }
  const next = links.map(link => {
    const local = mark(link.from, link.localInterface);
    const remote = mark(link.to, link.remoteInterface);
    if (!local && !remote) return link;
    // Resolve both legacy options before changing the local fallback.
    const priorRemote = link.remoteOptions ?? link.options;
    return {
      ...link,
      ...(local ? {
        options: interfaceOptions(true, link.options ?? link.localOptions),
        localOptions: interfaceOptions(true, link.localOptions ?? link.options),
      } : {}),
      remoteOptions: remote ? interfaceOptions(true, priorRemote) : priorRemote ?? emptyInterfaceOptions(),
    };
  });
  next.push({
    id, from, to, area: input.area.trim() || "0.0.0.0", localInterface, remoteInterface,
    localInterfaceSource: source(from, localInterface), remoteInterfaceSource: source(to, remoteInterface),
    cost: parallel?.cost ?? 10, hello: 10, dead: 40, mode: "active", auth: "none",
    options: interfaceOptions(shared.has(from)),
    localOptions: interfaceOptions(shared.has(from)),
    remoteOptions: interfaceOptions(shared.has(to)),
  });
  return next;
}
