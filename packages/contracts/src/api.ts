import type {
  AddressFamily,
  BgpSession,
  IbgpDomain,
  Inventory,
  ManagedNode,
  Peer,
  PolicyDefine,
  PolicyFilter,
  PolicyFunction,
  RpkiSource,
  SourcePolicyEgress,
  StaticProtocol,
  DirectProtocol,
  KernelProtocol,
  PipeProtocol,
  OspfDomain,
  OspfVersion,
} from "./inventory.js";
import type { DefineReference } from "./define-references.js";
import type { SourcePolicyRuleChange, SourcePolicyTask } from "./source-policy-tasks.js";
export type * from "./source-policy-tasks.js";

/** Nodes from the very same inventory read as the saved resource. */
export type EditorScopeNode = Pick<ManagedNode, "id" | "name" | "transport"> & Partial<Pick<ManagedNode, "routerId">>;


export type SystemProtocolKind = "directs" | "kernels";
export interface RpkiEditorContext {
  scopeNodes: EditorScopeNode[];
  inventoryRevision: number | null;
  resource: RpkiSource | null;
  references: Array<{ kind: Exclude<DefineReference["kind"], "sourcePolicies">; id: string; label: string; symbols: string[] }>;
}
export interface RpkiPreviewResponse extends Omit<RpkiEditorContext, "scopeNodes"> {
  valid: boolean;
  previewId: string;
  candidateHash: string;
  resource: RpkiSource;
  configs: Array<{ nodeId: string; config: string; diff: string; validation: NodeCommandResponse }>;
}
export interface RpkiRuntimeResponse {
  resourceId: string;
  nodes: Array<{ nodeId: string; lastCheckedAt: string; protocols: Array<{
    name: string; state: "up" | "down" | "start" | "disabled" | "not_configured" | "error" | "unknown";
    rtrState: string | null;
    channels: Array<{ family: AddressFamily; table: string; state: string | null; imported: number | null }>;
    raw: string; error: string | null;
  }> }>;
}
export interface RpkiRoaResponse {
  resourceId: string; nodeId: string; family: AddressFamily; table: string;
  entries: Array<{ prefix: string; maxLength: number; asn: number; protocol: string | null; raw: string }>;
  truncated: boolean; limit: number;
}
export interface SystemProtocolEditorContext {
  scopeNodes: EditorScopeNode[];
  inventoryRevision: number | null;
  resource: DirectProtocol | KernelProtocol | null;
}
export interface SystemProtocolPreviewResponse extends Omit<SystemProtocolEditorContext, "scopeNodes"> {
  valid: boolean;
  previewId: string;
  candidateHash: string;
  resource: DirectProtocol | KernelProtocol;
  configs: Array<{ nodeId: string; config: string; diff: string; added?: number; removed?: number; validation: { ok: boolean; stdout: string; stderr: string } }>;
}
export interface SystemProtocolRuntimeResponse {
  resourceId: string;
  nodes: Array<{
    nodeId: string;
    lastCheckedAt: string;
    protocols: Array<{
      name: string;
      family: AddressFamily | "dual";
      state: "up" | "down" | "start" | "disabled" | "not_configured" | "error" | "unknown";
      imported: number | null;
      exported: number | null;
      raw: string;
      error: string | null;
    }>;
  }>;
}

export interface PolicyResourceEditorContext {
  scopeNodes: EditorScopeNode[];
  inventoryRevision: number | null;
  resource: PolicyDefine | PolicyFunction | PolicyFilter | null;
  references: DefineReference[];
}
export interface DefineEditorContext extends PolicyResourceEditorContext {
  resource: PolicyDefine | null;
}

export interface PolicyResourcePreviewResponse extends Omit<PolicyResourceEditorContext, "scopeNodes"> {
  valid: boolean;
  previewId: string;
  candidateHash: string;
  resource: PolicyDefine | PolicyFunction | PolicyFilter;
  changes: { added: string[]; removed: string[]; addedCount: number; removedCount: number };
  configs: Array<{
    nodeId: string;
    config: string;
    diff: string;
    validation: NodeCommandResponse;
  }>;
}

export interface DefinePreviewResponse extends PolicyResourcePreviewResponse { resource: PolicyDefine; }

export type SessionMutationRequest = Omit<BgpSession, "id" | "managedBy">;
export type NodeMutationRequest = Omit<ManagedNode, "id" | "kind">;
export type PeerMutationRequest = Omit<Peer, "id" | "nodeId" | "managedBy">;
export type StaticMutationRequest = Omit<StaticProtocol, "id">;
export type DirectMutationRequest = Omit<DirectProtocol, "id">;
export type KernelMutationRequest = Omit<KernelProtocol, "id">;
export type RpkiMutationRequest = Omit<RpkiSource, "id">;
export type SourcePolicyMutationRequest = Omit<SourcePolicyEgress, "id" | "rulePriorityBase">;

export type PolicyResource = PolicyDefine | PolicyFunction | PolicyFilter;
export type PolicyMutationRequest<Resource extends PolicyResource = PolicyResource> = Omit<Resource, "id">;

export interface ApiErrorResponse {
  error: string;
  code?: string;
  events?: ChangeEvent[];
  deployment?: DeploymentReport;
}

export interface OspfProtocolRuntime {
  state: "up" | "down" | "start" | "disabled" | "not_configured" | "unknown" | "error";
  areas: Array<{ area: string; type?: "normal" | "stub" | "nssa" | null; interfaces: number | null; neighbors: number | null; adjacentNeighbors: number | null; raw: string }>;
  areasAvailable?: boolean;
  areaError?: string | null;
  raw: string;
  error: string | null;
}

export interface ProtocolChannelRuntime {
  state: string | null;
  table: string | null;
  imported: number | null;
  exported: number | null;
  preferred: number | null;
}

export interface ProtocolRuntime {
  name: string;
  configured: boolean;
  disabled: boolean;
  state: string | null;
  established: boolean;
  neighbor: string | null;
  neighborAs: number | null;
  imported: number | null;
  exported: number | null;
  channels?: Record<string, ProtocolChannelRuntime>;
}

export interface NodeRuntime {
  nodeId: string | null;
  reachable: boolean;
  bird2: boolean;
  version: string | null;
  protocols: ProtocolRuntime[];
  error: string | null;
  raw?: string;
}

export interface InventoryHealth {
  status: "ready" | "warning" | "error";
  totalNodes: number;
  onlineNodes: number;
  activeSessions: number;
  normalSessions: number;
  abnormalSessions: number;
  nodeStatuses?: NodeHealthSummary[];
}

export interface NodeHealthSummary {
  nodeId: string;
  name: string;
  status: "ready" | "warning" | "error";
  reachable: boolean;
  bird2: boolean;
  version: string | null;
  error: string | null;
  activeSessions: number;
  normalSessions: number;
  /** Absent if BIRD could not be inspected, or on older controllers. */
  abnormalSessionIds?: string[];
}

export interface ChangeEvent {
  timestamp: string;
  level: string;
  message: string;
  nodeId: string | null;
}

export interface DashboardPeer extends Peer {
  session: BgpSession | null;
  protocol: ProtocolRuntime | null;
}

export interface NodeHealthResponse {
  inventoryRevision: number | null;
  nodeStatuses: NodeHealthSummary[];
}

export interface DashboardResponse {
  simulated?: boolean;
  /** Omitted for a complete response. The console requests the selected node first. */
  healthScope?: "selected";
  /** Revision at the last complete inventory load. Runtime refreshes do not advance it. */
  inventoryRevision: number | null;
  inventory: Inventory;
  selection: { nodeId: string | null; peerId: string | null };
  node: ManagedNode | null;
  peers: DashboardPeer[];
  cidrDefines: Record<AddressFamily, PolicyDefine[]>;
  defines: PolicyDefine[];
  functions: PolicyFunction[];
  filters: PolicyFilter[];
  rpki: RpkiSource[];
  staticProtocols: StaticProtocol[];
  directProtocols: DirectProtocol[];
  kernelProtocols: KernelProtocol[];
  pipeProtocols: PipeProtocol[];
  sourcePolicies: SourcePolicyEgress[];
  selectedPeer: DashboardPeer | null;
  runtime: NodeRuntime;
  health: InventoryHealth;
  established: boolean;
  config: string;
  events: ChangeEvent[];
}

export interface DashboardRuntimeResponse {
  inventoryRevision?: number | null;
  nodeId: string;
  runtime: NodeRuntime;
  sessions: BgpSession[];
  config: string;
  events: ChangeEvent[];
}

export interface DeploymentReport {
  applied: boolean;
  /** Stable transaction identifier for querying or explaining a deployment. */
  transactionId?: string;
  nodeIds: string[];
  nodes: Array<{ id: string; name: string }>;
  nodeResults?: Array<{
    nodeId: string;
    status: "success" | "failed" | "rolled_back" | "unknown" | "not_attempted";
    error?: string | null;
    code?: string | number | null;
    phase?: "preflight" | "apply" | "rollback";
    preflight?: "passed" | "failed";
    write?: "attempted" | "not_started" | "confirmed";
    configRollback?: "confirmed" | "unknown";
    rulesRollback?: "confirmed" | "unknown";
  }>;
  rollback?: { attempted: boolean; succeeded: boolean; error?: string | null };
  sessions: Array<{ id: string; nodeId: string; protocolName: string }>;
}

export interface NodeCommandResponse {
  ok: boolean;
  stdout: string;
  stderr: string;
  code?: string | number;
}

export interface OspfSavedDraft {
  domain: OspfDomain;
  inventoryRevision: number | null;
  savedAt: string;
}

export interface OspfDomainListResponse {
  matchesPreview?: boolean | null;
  domains: OspfDomain[];
  drafts: Record<string, OspfSavedDraft>;
  layout: Inventory["ospfLayout"];
  inventory: Inventory;
  inventoryRevision: number | null;
}

export interface OspfPreviewNode {
  nodeId: string;
  checked: boolean;
  config: string;
  diff: { changed: boolean; added: number; removed: number; unified: string };
  validation: NodeCommandResponse;
}

export interface OspfPreviewResponse {
  valid: boolean;
  inventoryRevision: number | null;
  previewId: string;
  candidateHash: string;
  domain: OspfDomain;
  configs: OspfPreviewNode[];
  diagnostics: Array<{ nodeId: string; message: string; code: string | number | null }>;
}

export interface OspfVersionRuntime {
  state: string | null;
  neighbors: number;
  routes: number | null;
  configured?: boolean;
  error?: string | null;
  protocol?: OspfProtocolRuntime;
}

export interface OspfRuntimeResult {
  reachable: boolean;
  error: string | null;
  v2: OspfVersionRuntime;
  v3: OspfVersionRuntime;
  neighbors: OspfNeighborRuntime[];
  routes: OspfRouteRuntime[];
  routesTruncated: boolean;
  interfaces: string[];
}

export interface OspfNeighborRuntime {
  version: OspfVersion;
  routerId: string;
  priority: number | null;
  state: string;
  deadTime: number | null;
  interface: string;
  address: string;
}

export interface OspfRouteRuntime extends RouteDetail {
  version: OspfVersion;
}

export interface OspfRuntimeResponse {
  domainId: string;
  lastCheckedAt: string;
  nodes: Array<{ nodeId: string; name: string; runtime: OspfRuntimeResult }>;
}

export interface SessionEditorContext {
  inventoryRevision: number | null;
  /** Remote endpoint from the same inventory read. Older controllers omit it. */
  peer?: Peer;
  session: BgpSession | null;
  /** Omitted for normal reads, null when the preview is no longer available. */
  matchesPreview?: boolean | null;
}

export interface SessionPreviewResponse {
  valid: boolean;
  inventoryRevision: number | null;
  previewId: string;
  candidateHash: string;
  session: BgpSession;
  config: string;
  previousConfig: string;
  diff: string;
  /** Only the BGP block represented by the submitted draft. */
  sessionConfig: string;
  validation: NodeCommandResponse;
  events: ChangeEvent[];
}

export interface SessionApplyResponse {
  inventoryRevision: number;
  deployment: DeploymentReport;
  applied: true;
  enabled: boolean;
  established: boolean;
  session: BgpSession;
  config: string;
  /** Only the BGP block represented by the applied session. */
  sessionConfig: string;
  status: unknown;
  events: ChangeEvent[];
}

export interface SessionDeleteResponse {
  inventoryRevision: number;
  deployment: DeploymentReport;
  inventory: Inventory;
  events: ChangeEvent[];
}

export interface ResourceMutationResponse<Resource> {
  /** Revision of the committed inventory, when returned by this controller. */
  inventoryRevision?: number | null;
  resource: Resource;
  inventory: Inventory;
  deployment: DeploymentReport;
  events: ChangeEvent[];
}

export interface SourcePolicyRuleInstruction {
  priority: number;
  /** Source selector for a policy rule. Exactly one of source/destination is set. */
  source: string | null;
  /** Destination selector used to keep an egress gateway on the underlay table. */
  destination: string | null;
  kind: "source" | "gateway";
  table: number;
  egressAddress: string;
  groupId: string;
}

export interface SourcePolicyManualPlan {
  operation: "create" | "update" | "delete" | "reconcile";
  resourceId: string;
  resourceLabel: string;
  nodeId: string;
  nodeName: string;
  platform: "linux" | "openwrt";
  birdConfig: string;
  rules: SourcePolicyRuleInstruction[];
  removeRules: SourcePolicyRuleInstruction[];
  gatewayRules: SourcePolicyRuleInstruction[];
  removeGatewayRules: SourcePolicyRuleInstruction[];
  /** Agent plans report the full node rule set. Manual plans include this resource and its gateway dependencies. */
  managedRules: SourcePolicyRuleInstruction[];
  removeManagedRules: SourcePolicyRuleInstruction[];
  applyScript: string | null;
  cleanupScript: string | null;
  systemdUnit: string | null;
  systemdInstallScript: string | null;
  instructions: string[];
  /** Whether the controller applies kernel rules automatically. */
  management: "agent" | "local" | "manual";
  upgradeRequired: boolean;
  warning: string | null;
}

export interface SourcePolicyMutationResponse extends ResourceMutationResponse<SourcePolicyEgress> {
  inventoryRevision: number | null;
  manualPlans: SourcePolicyManualPlan[];
  manualTasks: SourcePolicyTask[];
}

export interface SourcePolicyEditorContext {
  scopeNodes: EditorScopeNode[];
  resource: SourcePolicyEgress | null;
  inventoryRevision: number | null;
}

export interface SourcePolicyPreviewResponse extends Omit<SourcePolicyEditorContext, "scopeNodes"> {
  resource: SourcePolicyEgress;
  manualPlans: SourcePolicyManualPlan[];
  ruleChanges: SourcePolicyRuleChange[];
  valid?: boolean;
  previewId?: string;
  candidateHash?: string;
  configs?: PolicyResourcePreviewResponse["configs"];
}

export interface SourcePolicyRuntimeResponse {
  resourceId: string;
  nodes: Array<{
    nodeId: string;
    lastCheckedAt: string;
    rules: {
      expected: number;
      installed: number | null;
      missing: SourcePolicyRuleInstruction[];
      unexpected: Array<{ priority: number; source?: string; destination?: string; table: number }>;
      persistence: "ready" | "pending" | "missing" | "manual" | "error" | "unknown";
      error: string | null;
      raw: string;
    };
    groups: Array<{
      groupId: string;
      egressAddress: string;
      table: string;
      kernelTable: number;
      skipped: boolean;
      protocols: Array<{
        name: string; kind: "Static" | "Kernel" | "Pipe";
        state: "up" | "down" | "start" | "disabled" | "not_configured" | "error" | "unknown";
        raw: string; error: string | null;
      }>;
      kernelRoutes: Array<{ prefix: string; gateway: string | null; interface: string | null; type: string; raw: string }>;
      routesTruncated: boolean;
      routeError: string | null;
    }>;
  }>;
}

export interface NodeMutationResponse {
  inventoryRevision?: number | null;
  node: ManagedNode;
  agentToken?: string;
  inventory: Inventory;
  deployment: DeploymentReport;
  events: ChangeEvent[];
}

export interface NodeOnboardingRpkiRequirement {
  resourceId: string;
  resourceLabel: string;
  family: AddressFamily;
  path: string;
}

export interface NodeSetupScriptResponse {
  script: string;
  includeLine: string;
  /** Short-lived capability URL for downloading the complete setup script. */
  setupScriptUrl?: string;
  publicKey: string;
  /** Returned only once for Agent onboarding; do not persist in inventory responses. */
  agentToken?: string;
  nodeId?: string;
  rpkiRequirements: NodeOnboardingRpkiRequirement[];
}

export interface AgentStatus {
  nodeId: string;
  connected: boolean;
  registeredAt: string;
  lastSeenAt: string;
  agentVersion: string;
  protocolVersion: number;
  capabilities: string[];
  platform: string | null;
  architecture: string | null;
  hostname: string | null;
}

export interface AgentStatusResponse {
  agents: AgentStatus[];
  /** Release served by this controller, independent of the last upgrade. */
  targetVersion?: string;
  /** Last single-node attempt. Absence of a record is not proof of success. */
  upgrade?: AgentBatchUpgradeItem | null;
  upgradeWarning?: string;
}

export interface AgentUpgradeResponse {
  nodeId: string;
  taskId: string;
  targetVersion: string;
  /** A replacement acknowledgement precedes the service restart. */
  stage: "replaced" | "failed";
  ok: boolean;
  stdout: string;
  stderr: string;
  code?: string | number;
  result?: { version?: unknown };
}

export interface AgentBatchUpgradeItem {
  nodeId: string;
  skipKind?: "current" | "not_started" | "offline" | "version_unknown" | "registration_changed" | "other";
  targetVersion: string;
  status: "pending" | "running" | "verifying" | "success" | "failed" | "skipped" | "unconfirmed";
  /** Only a fresh registration after the replacement can set this field. */
  runningVersion: string | null;
  verifyUntil: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  result?: AgentUpgradeResponse;
}

export interface AgentBatchUpgradeJob {
  id: string;
  targetVersion: string;
  status: "running" | "completed";
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  currentNodeId: string | null;
  items: AgentBatchUpgradeItem[];
}

export interface AgentBatchUpgradeResponse {
  job: AgentBatchUpgradeJob | null;
  history?: AgentBatchUpgradeJob[];
  upgradeWarning?: string;
}

export interface NodeTestResponse {
  ok: true;
  /** Returned for a new Agent after validating the candidate and its registration. */
  onboardingPreviewId?: string;
  node: Pick<ManagedNode, "name" | "sshHost" | "sshPort" | "sshUser">;
  runtime: Pick<NodeRuntime, "version" | "bird2">;
}

export interface PeerMutationResponse {
  inventoryRevision?: number | null;
  peer: Peer;
  inventory: Inventory;
  deployment?: DeploymentReport;
  events: ChangeEvent[];
}

export interface ResourceDeleteResponse {
  inventoryRevision?: number | null;
  inventory: Inventory;
  deployment: DeploymentReport;
  events: ChangeEvent[];
}

export interface IbgpDomainListResponse {
  matchesPreview?: boolean | null;
  inventoryRevision?: number | null;
  domains: IbgpDomain[];
  inventory: Inventory;
}

export interface IbgpDomainMutationResponse {
  inventoryRevision?: number | null;
  domain?: IbgpDomain;
  inventory: Inventory;
  deployment?: DeploymentReport;
  events?: ChangeEvent[];
}

export interface IbgpPreviewSide {
  side: "left" | "right";
  nodeId: string;
  nodeName: string;
  session: BgpSession;
  config: string;
  validation: NodeCommandResponse;
}

export interface IbgpDomainPreviewResponse {
  inventoryRevision?: number | null;
  previewId?: string;
  candidateHash?: string;
  /** Targets requiring remote validation. */
  affectedNodeIds: string[];
  /** Other members of the saved or candidate domain whose bundles matched. */
  unchangedNodeIds?: string[];
  configs?: Array<{ nodeId: string; nodeName: string; config: string; previousConfig: string; diff: string; checked: boolean; validation: NodeCommandResponse }>;
  valid: boolean;
  domain: IbgpDomain;
  sessions: BgpSession[];
  sides: IbgpPreviewSide[];
}

export interface RouteDetail {
  prefix: string;
  summary: string;
  details: string;
}

export interface RouteDetailsResponse {
  lookup?: { target: string; view: "table" | "protocol"; checkedAt: string; inventoryRevision: number | null };
  session: { id: string; protocolName: string };
  family: AddressFamily;
  direction: "import" | "export";
  table: string | null;
  routes: RouteDetail[];
  truncated: boolean;
  limit: number;
  page: number;
  pageSize: number;
}

export interface ProtocolDetailsResponse {
  session: { id: string; protocolName: string };
  ok: boolean;
  output: string;
  error: string | null;
}

export interface RoutePathHop {
  address: string | null;
  interface: string | null;
}

export interface RoutePathEntry extends RouteDetail {
  nextHops: RoutePathHop[];
}

export interface RoutePathResponse {
  status?: "found" | "no_match" | "unparsed" | "failed";
  checkedAt?: string;
  node: { id: string; name: string };
  target: string;
  family: AddressFamily;
  table: string;
  reachable: boolean;
  error: string | null;
  routes: RoutePathEntry[];
  truncated: boolean;
  limit: number;
}

export interface PipePreviewResponse extends RouteProtocolPreview<PipeProtocol> {}
export interface PipeChannelRuntime {
  table: string | null;
  state: string | null;
  imported: number | null;
  exported: number | null;
}
export interface PipeRuntimeResponse {
  resourceId: string;
  lastCheckedAt: string;
  nodes: Array<{
    nodeId: string;
    ok: boolean;
    state: "up" | "down" | "start" | "disabled" | "not_configured" | "error" | "unknown";
    lastCheckedAt: string;
    primary: PipeChannelRuntime;
    peer: PipeChannelRuntime;
    error: string | null;
    raw: string;
  }>;
}
export interface PipeRoutesResponse {
  resourceId: string;
  nodeId: string;
  family: AddressFamily;
  side: "primary" | "peer";
  table: string;
  routes: RouteDetail[];
  truncated: boolean;
  limit: number;
}

export interface StaticPreviewResponse extends RouteProtocolPreview<StaticProtocol> {}

interface RouteProtocolPreview<Resource> {
  resourceChanged?: boolean;
  valid: boolean;
  previewId: string;
  candidateHash: string;
  inventoryRevision: number | null;
  resource: Resource;
  configs: Array<{ nodeId: string; config: string; previousConfig: string; diff: string; added?: number; removed?: number; validation: NodeCommandResponse }>;
}
export interface StaticRuntimeResponse {
  resourceId: string;
  nodeId: string;
  lastCheckedAt: string;
  state: "up" | "down" | "start" | "disabled" | "not_configured" | "error" | "unknown";
  table: string;
  imported: number | null;
  exported: number | null;
  error: string | null;
  raw: string;
}
export interface StaticRoutesResponse {
  resourceId: string;
  nodeId: string;
  family: AddressFamily;
  table: string;
  routes: RouteDetail[];
  truncated: boolean;
  limit: number;
}
