import { randomUUID } from "node:crypto";
import path from "node:path";

import { AuthStore } from "./auth.js";
import { AgentBroker, type AgentBrokerOptions } from "./agent-broker.js";
import type { nodeProcess } from "./node-process.js";
import type { resolveIrrAsSet } from "./irr-as-set.js";
import { ChangeEventLog } from "./change-event-log.js";
import type { controllerSettings } from "./controller-settings.js";
import { ControllerSshIdentity } from "./controller-ssh.js";
import { DashboardService } from "./dashboard-service.js";
import type { StateDatabase } from "./database.js";
import { removedNodeIds } from "./deployment-journal.js";
import { DeploymentCoordinator, type WithNodeLock } from "./deployment-coordinator.js";
import { DeploymentService } from "./deployment-service.js";
import { fail } from "./errors.js";
import { createHttpApplication } from "./http/application.js";
import { configBundleForNode, emptyConfigForNode, staticValidationError } from "./inventory-domain.js";
import { NodeOnboardingService } from "./node-onboarding-service.js";
import { createResourceApplicationService } from "./resource-application-service.js";
import { SessionApplicationService } from "./session-application-service.js";
import { startIrrScheduler } from "./irr-scheduler.js";
import { InventoryStore } from "./store.js";
import { configureAgentBroker, withNodeConnections } from "./node-executor.js";
import { errorContext, logger } from "./logger.js";
import { createDeploymentRecoveryRunner } from "./deployment-recovery.js";

/** The production entry point uses the real transports. Embedded instances
 * may supply isolated adapters without mutating process-wide modules. */
export interface ControllerAdapters {
  simulated?: boolean;
  runNodeProcess?: typeof nodeProcess.run;
  runSshKeygen?: (args: readonly string[]) => Promise<string>;
  bindHttp?: (app: Awaited<ReturnType<typeof createHttpApplication>>) => Promise<string>;
  createAgentBroker?: (options: AgentBrokerOptions, store: InventoryStore) => AgentBroker;
  resolveIrr?: typeof resolveIrrAsSet;
}

interface ControllerOptions {
  adapters?: ControllerAdapters;
  settings: ReturnType<typeof controllerSettings>;
  database: StateDatabase;
  appVersion: string;
}

export interface RunningController {
  address: string;
  close(): Promise<void>;
}

/** Own the database from initialization through shutdown. No process listeners
 * or exits here, so a failed startup cannot leak a pool or an SSH identity. */
export function startController(options: ControllerOptions): Promise<RunningController> {
  return withNodeConnections(async () => {
    try {
      return await initializeController(options);
    } catch (error) {
      await options.database.close().catch(cause => logger.error("启动失败后关闭数据库出错", errorContext(cause)));
      throw error;
    }
  }, options.adapters?.runNodeProcess);
}

function createServices({ database, settings, adapters }: ControllerOptions) {
  const {
    publicUrl, dataDirectory, controllerSshDirectory, nodesPath, controllerSshKeyPath, controllerKnownHostsPath,
  } = settings;
  const authStore = new AuthStore({ database, dataDir: dataDirectory });
  const store = new InventoryStore({
    database,
    dataDir: dataDirectory,
    nodesPath,
    legacySessionPath: path.join(dataDirectory, "session.json"),
  });
  const eventLog = new ChangeEventLog();

  const coordinator = new DeploymentCoordinator(database, async () => Boolean((await deploymentService.readJournal()).active));
  const { withDeploymentLock, withNodeOperationLock, withRuntimeLock } = coordinator;

  const addEvent = eventLog.add.bind(eventLog);
  const getEvents = eventLog.list.bind(eventLog);
  const makeId = (prefix: string): string =>
    `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  // A different installation must not take over between the prepare and
  // commit steps of a deployment. Normal reconnects use the original identity.
  const withHandoverLock: WithNodeLock = (nodeId, transfer) =>
    withDeploymentLock(() => withNodeOperationLock(nodeId, async () => {
      // Recovery itself may require the replacement Agent to be online.
      // Accept it between attempts, except after a durable deletion.
      const pending = (await deploymentService.readJournal(true)).active;
      if (pending?.direction === "forward" && removedNodeIds(pending.before, pending.after).includes(nodeId)
          && !(await store.read()).nodes.some(node => node.id === nodeId)) {
        agentBroker.blockRemovedNode(nodeId);
        fail(401, "Agent 凭据已撤销", "AGENT_AUTH_REQUIRED");
      }
      return transfer();
    }), { allowPendingJournal: true });
  const brokerOptions = { database, makeId, onEvent: addEvent, withUpgradeLock: withRuntimeLock, withHandoverLock };
  const agentBroker = adapters?.createAgentBroker?.(brokerOptions, store) ?? new AgentBroker(brokerOptions);

  const deploymentService: DeploymentService = new DeploymentService({
    database,
    store,
    withDeploymentLock,
    withNodeOperationLock,
    withPreviewLock: withRuntimeLock,
    revokeAgent: nodeId => agentBroker.revokeRemovedNode(nodeId),
    configForNode: configBundleForNode,
    emptyConfigForNode,
    validationError: staticValidationError,
    addEvent,
    fail,
  });
  const controllerSshIdentity = new ControllerSshIdentity({
    store,
    runKeygen: adapters?.runSshKeygen,
    sshDirectory: controllerSshDirectory,
    identityFile: controllerSshKeyPath,
    knownHostsFile: controllerKnownHostsPath,
  });
  const dashboardService = new DashboardService({ revisionOf: state => store.revisionOf(state), getEvents });
  const common = { store, deploymentService, withDeploymentLock, makeId, addEvent, getEvents };
  const nodeOnboarding = new NodeOnboardingService({
    ...common,
    controllerPublicKey: () => controllerSshIdentity.publicKey,
    agentBroker,
    agentControllerUrl: publicUrl,
  });
  const sessions = new SessionApplicationService(common);
  const mutationService = createResourceApplicationService({ ...common, nodeOnboarding, sessions, resolveIrr: adapters?.resolveIrr });
  return {
    authStore, store, coordinator, agentBroker, deploymentService, controllerSshIdentity,
    dashboardService, mutationService, addEvent, getEvents,
  };
}

async function initializeController(options: ControllerOptions): Promise<RunningController> {
  const { database, settings, appVersion } = options;
  const {
    host, port, publicUrl, trustProxy, secureCookieSetting, publicDirectory, irrSchedulerIntervalMs,
    metricsToken, setupToken, agentBinaryPath, warnings,
  } = settings;
  for (const warning of warnings) logger.warn(warning);

  const {
    authStore, store, coordinator, agentBroker, deploymentService, controllerSshIdentity,
    dashboardService, mutationService, addEvent, getEvents,
  } = createServices(options);
  await database.initialize();
  await authStore.initialize();
  await store.initialize();
  await agentBroker.initialize();
  configureAgentBroker(agentBroker);
  await deploymentService.initialize();

  const pendingDeployment = (await deploymentService.readJournal(true)).active;
  if (pendingDeployment?.direction === "forward") {
    // An older forward journal can still require the original Agent for replay.
    // Block only IDs that have already disappeared from the durable inventory.
    const current = await store.read();
    const present = new Set(current.nodes.map(node => node.id));
    for (const id of removedNodeIds(pendingDeployment.before, pendingDeployment.after)) {
      if (!present.has(id)) agentBroker.blockRemovedNode(id);
    }
  }
  const recoveryNodes = pendingDeployment
    ? [...pendingDeployment.forwardTargets, ...pendingDeployment.rollbackTargets].map((target) => target.node)
    : [];
  await controllerSshIdentity.initialize(recoveryNodes);
  const recoveryRunner = createDeploymentRecoveryRunner({
    pending: Boolean(pendingDeployment),
    recover: () => deploymentService.recover(),
    onStateChange: (state) => { coordinator.recoveryState = state; },
    onFailure: (error, retryInMs) => {
      logger.error("未完成部署恢复失败，稍后重试", { retryInMs, ...errorContext(error) });
      addEvent("error", `未完成部署恢复失败：${error instanceof Error ? error.message : String(error)}`);
    },
  });
  coordinator.recoveryState = recoveryRunner.state;
  coordinator.onRecoveryNeeded = () => { void recoveryRunner.run(); };

  const app = await createHttpApplication({
    publicDirectory,
    appVersion,
    authStore,
    store,
    setupToken,
    secureCookieSetting,
    ping: () => database.ping(),
    isDeploymentLocked: () => coordinator.locked,
    stopping: () => coordinator.stopping,
    production: settings.production,
    recoveryState: () => coordinator.recoveryState,
    loadDashboard: async (nodeId, peerId, read) => {
      const dashboard = await dashboardService.load(await store.read(), nodeId, peerId, read);
      if (options.adapters?.simulated) dashboard.simulated = true;
      return dashboard;
    },
    loadNodeHealth: async (exclude, signal) => dashboardService.health(await store.read(), exclude, signal),
    withNodeOperationLock: coordinator.withRuntimeLock,
    mutationService,
    addEvent,
    getEvents,
    agentBroker,
    database,
    metricsToken,
    agentBinaryPath,
    agentPublicUrl: publicUrl,
    trustProxy,
  });

  let address: string;
  try {
    if (options.adapters?.bindHttp) {
      await app.ready();
      address = await options.adapters.bindHttp(app);
    } else {
      address = await app.listen({ port, host });
    }
  } catch (error) {
    await app.close().catch(cause => logger.error("监听失败后关闭 HTTP 服务出错", errorContext(cause)));
    throw error;
  }
  logger.info("Birdbox 服务已启动", { address, version: appVersion });

  if (pendingDeployment) void recoveryRunner.run();

  const irrScheduler = startIrrScheduler({
    intervalMs: irrSchedulerIntervalMs,
    available: () => !coordinator.stopping && !coordinator.locked,
    read: () => store.read(),
    sync: mutationService.syncScheduledIrrDefine,
  });

  async function close() {
    recoveryRunner.stop();
    // Preserve polling and result delivery until every in-flight deployment,
    // rollback and scheduled write has finished.
    await Promise.all([coordinator.drain(), irrScheduler.stop()]);
    agentBroker.close();
    try {
      const serverClosed = app.close();
      app.server.closeIdleConnections?.();
      await serverClosed;
    } finally {
      await database.close();
    }
  }

  let closing: Promise<void> | undefined;
  return { address, close: () => closing ??= close() };
}
