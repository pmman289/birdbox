import { computed, readonly, ref } from "vue";
import type {
  ChannelPolicy, OspfAreaOptions, OspfNodeConfig, OspfProtocolOptions, OspfVersion, OspfVirtualLink,
} from "@birdbox/contracts/inventory";
import { defaultExportPolicy, defaultImportPolicy, enableEndpoint } from "./link-draft";
import { defaultProtocolOptions } from "./domain-signature";
import type { PathNode } from "./route-path";

export function useOspfMemberEditor(nodes: () => readonly PathNode[]) {
  const selectedNodeId = ref("");
  const enabledVersions = ref<OspfVersion[]>(["ospfv2"]);
  const enabled = ref(false);
  const routerId = ref("");
  const bfd = ref(false);
  const gracefulRestart = ref(false);
  const redistributeStatic = ref(false);
  const protocolOptions = ref<OspfProtocolOptions>(defaultProtocolOptions());
  const areaOptions = ref<Record<string, OspfAreaOptions>>({});
  const virtualLinks = ref<OspfVirtualLink[]>([]);
  const ospfImportPolicies = ref<Record<OspfVersion, ChannelPolicy>>({
    ospfv2: defaultImportPolicy(),
    ospfv3: defaultImportPolicy(),
  });
  const ospfExportPolicies = ref<Record<OspfVersion, ChannelPolicy>>({
    ospfv2: defaultExportPolicy(),
    ospfv3: defaultExportPolicy(),
  });
  const ospfExportDefineIds = ref<Record<OspfVersion, string | null>>({
    ospfv2: null,
    ospfv3: null,
  });
  const nodeConfigs = ref<Record<string, OspfNodeConfig>>({});
  const selectedMember = computed(() => !!selectedNodeId.value && Object.hasOwn(nodeConfigs.value, selectedNodeId.value));

  const memberDrafts = computed(() => {
    // Only explicit members are sent to the controller. Merely inspecting a
    // candidate must not change deployment scope or runtime polling.
    const drafts = { ...nodeConfigs.value };
    if (selectedMember.value) drafts[selectedNodeId.value] = selectedNodeConfigDraft();
    return drafts;
  });

  function joinDomain(): void {
    if (!selectedNodeId.value || selectedMember.value) return;
    enabled.value = true;
    nodeConfigs.value = { ...nodeConfigs.value, [selectedNodeId.value]: selectedNodeConfigDraft() };
  }

  /** Join both endpoints in one reactive update. Mutating individual keys
   * can leave a cached membership check stale when the first endpoint was
   * already selected. Start with the unsaved fields of the active editor. */
  function joinLinkEndpoints(from: string, to: string): void {
    const current = memberDrafts.value;
    const available = nodes();
    const endpoint = (id: string) => enableEndpoint(
      id, available.find(node => node.id === id)?.routerId ?? null, Object.hasOwn(current, id) ? current[id] : undefined,
    );
    nodeConfigs.value = { ...current, [from]: endpoint(from), [to]: endpoint(to) };
    if (selectedNodeId.value === from || selectedNodeId.value === to) loadNodeConfig(selectedNodeId.value);
  }

  function updateImportPolicy(version: OspfVersion, policy: ChannelPolicy): void {
    ospfImportPolicies.value = { ...ospfImportPolicies.value, [version]: policy };
    // Persist the active editor draft immediately. This keeps each node's
    // policy isolated even when another reactive update (link/runtime refresh)
    // happens before the user switches nodes.
    saveSelectedNodeConfig();
  }
  function updateExportPolicy(version: OspfVersion, policy: ChannelPolicy): void {
    ospfExportPolicies.value = { ...ospfExportPolicies.value, [version]: policy };
    saveSelectedNodeConfig();
  }
  function updateExportDefine(
    version: OspfVersion,
    defineId: string | null,
  ): void {
    ospfExportDefineIds.value = {
      ...ospfExportDefineIds.value,
      [version]: defineId,
    };
    saveSelectedNodeConfig();
  }
  function copyPolicy(policy: ChannelPolicy): ChannelPolicy {
    return { ...policy, steps: (policy.steps ?? (policy.mode === "form" ? [{ type: "form" as const }] : [])).map(step => ({ ...step })) };
  }
  function selectedNodeConfigDraft(): OspfNodeConfig {
    return {
      nodeId: selectedNodeId.value,
      enabled: enabled.value,
      versions: [...enabledVersions.value],
      routerId: routerId.value || null,
      importPolicies: {
        ospfv2: copyPolicy(ospfImportPolicies.value.ospfv2),
        ospfv3: copyPolicy(ospfImportPolicies.value.ospfv3),
      },
      exportPolicies: {
        ospfv2: copyPolicy(ospfExportPolicies.value.ospfv2),
        ospfv3: copyPolicy(ospfExportPolicies.value.ospfv3),
      },
      exportDefineIds: { ...ospfExportDefineIds.value },
      bfd: bfd.value,
      gracefulRestart: gracefulRestart.value,
      redistributeStatic: redistributeStatic.value,
      protocolOptions: { ...protocolOptions.value },
      areaOptions: JSON.parse(JSON.stringify(areaOptions.value)) as Record<string, OspfAreaOptions>,
      virtualLinks: JSON.parse(JSON.stringify(virtualLinks.value)) as OspfVirtualLink[],
    };
  }
  function saveSelectedNodeConfig(): void {
    if (!selectedMember.value) return;
    nodeConfigs.value = { ...nodeConfigs.value, [selectedNodeId.value]: selectedNodeConfigDraft() };
  }

  /** Loading a fresh snapshot must not write the old form back into it. */
  function loadNodeConfig(nodeId: string): void {
    const saved = Object.hasOwn(nodeConfigs.value, nodeId) ? nodeConfigs.value[nodeId] : undefined;
    const config = saved ?? enableEndpoint(nodeId, nodes().find(node => node.id === nodeId)?.routerId ?? null);
    selectedNodeId.value = nodeId;
    enabled.value = saved?.enabled ?? false;
    enabledVersions.value = [...config.versions];
    routerId.value = config.routerId ?? "";
    bfd.value = config.bfd === true;
    gracefulRestart.value = config.gracefulRestart === true;
    redistributeStatic.value = config.redistributeStatic === true;
    // Do not merge into the previous node's draft. Empty or legacy protocol
    // options must still reset to defaults before applying this node's values.
    protocolOptions.value = { ...defaultProtocolOptions(), ...(config.protocolOptions ?? {}) };
    areaOptions.value = JSON.parse(JSON.stringify(config.areaOptions ?? {})) as Record<string, OspfAreaOptions>;
    virtualLinks.value = JSON.parse(JSON.stringify(config.virtualLinks ?? [])) as OspfVirtualLink[];
    ospfImportPolicies.value = {
      ospfv2: copyPolicy(config.importPolicies.ospfv2),
      ospfv3: copyPolicy(config.importPolicies.ospfv3),
    };
    ospfExportPolicies.value = {
      ospfv2: copyPolicy(config.exportPolicies.ospfv2),
      ospfv3: copyPolicy(config.exportPolicies.ospfv3),
    };
    ospfExportDefineIds.value = { ...config.exportDefineIds };
  }
  function toggleVersion(version: OspfVersion, checked: boolean): void {
    const current = enabledVersions.value;
    if (!checked && current.length === 1) return;
    enabledVersions.value = checked
      ? current.includes(version)
        ? current
        : [...current, version]
      : current.filter((item) => item !== version);
  }

  /** Interactive selection commits the previous fields under their own ID
   * before changing the selected node. This also handles inventory removals. */
  function selectMember(nodeId: string): void {
    saveSelectedNodeConfig();
    loadNodeConfig(nodeId);
  }

  return {
    selectedNodeId: readonly(selectedNodeId),
    enabledVersions, enabled, routerId, bfd, gracefulRestart, redistributeStatic,
    protocolOptions, areaOptions, virtualLinks, ospfImportPolicies, ospfExportPolicies, ospfExportDefineIds,
    nodeConfigs, selectedMember, memberDrafts, joinDomain, joinLinkEndpoints, loadNodeConfig, selectMember, saveSelectedNodeConfig,
    updateImportPolicy, updateExportPolicy, updateExportDefine, toggleVersion,
  };
}
