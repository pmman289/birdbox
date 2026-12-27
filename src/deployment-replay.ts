import { applyStagedConfig, rollbackNode, stageAndValidate } from "./bird.js";
import { SshTargets, sshTargetLock } from "./ssh-targets.js";
import { sameRenderedConfig } from "./config-bundle.js";
import type { ActiveDeploymentJournal, DeploymentDirection, DeploymentTarget } from "./deployment-journal.js";
import { deploySourcePolicyRules, sourcePolicyChange } from "./source-policy-deployment.js";

// Derive the same work on normal execution and journal replay. An edit of
// source CIDRs alone requires an Agent RPC, but no BIRD candidate or reload.
export function deploymentSteps(plan: ActiveDeploymentJournal, direction: DeploymentDirection, onlyChanges = false) {
  const targets = direction === "forward" ? plan.forwardTargets : plan.rollbackTargets;
  const other = direction === "forward" ? plan.rollbackTargets : plan.forwardTargets;
  const previous = new Map(other.map(target => [target.node.id, target]));
  return targets.flatMap(target => {
    const id = target.node.id;
    const opposite = previous.get(id);
    if (plan.offlineRepair) return [{ ...target, bird: true, rules: null }];
    const rules = sourcePolicyChange(id, plan.before, plan.after, plan.resync);
    const filesChanged = !opposite || opposite.node.transport !== target.node.transport
      || sshTargetLock(opposite.node) !== sshTargetLock(target.node)
      || !sameRenderedConfig(target.config, opposite.config);
    if (!plan.resync && onlyChanges && !filesChanged && !rules) return [];
    return [{ ...target, bird: !!plan.resync || filesChanged || !rules, rules }];
  });
}

export type DeploymentStep = ReturnType<typeof deploymentSteps>[number];

async function stage(target: DeploymentTarget, deploymentId: string) {
  const result = await stageAndValidate(target.node, target.config, { deploymentId });
  if (!result.ok) throw new Error(result.stderr || result.stdout || `${target.node.name} 的恢复配置检查失败`);
}

async function apply(target: DeploymentTarget, deploymentId: string) {
  const result = await applyStagedConfig(target.node, target.config, { deploymentId });
  if (!result.ok) throw new Error(result.stderr || result.stdout || `${target.node.name} 的恢复配置应用失败`);
}

/** Legacy forward journals must pass every preflight before the first switch. */
export async function replayForward(plan: ActiveDeploymentJournal): Promise<void> {
  if (plan.offlineRepair) throw new Error("离线修复无需重放已提交的文件");
  const targets = deploymentSteps(plan, "forward");
  const owners = new SshTargets(plan.after, plan.before);
  for (const target of targets) owners.check(target.node, target.config);
  for (const target of targets) if (target.bird) await stage(target, plan.id);
  for (const target of targets) if (target.bird) await apply(target, plan.id);
  for (const target of targets) if (target.rules) await deploySourcePolicyRules(target.rules, "forward", plan);
}

/** Each rollback is independent. An offline node must not keep healthy nodes
 * on the uncommitted configuration. Return the failures for durable retry. */
export async function replayRollback(plan: ActiveDeploymentJournal, scope?: ReadonlySet<string>): Promise<Map<string, string>> {
  const failures = new Map<string, string>();
  const prepared = new Set(plan.rollbackPreparedNodeIds);
  const untouched = new Set(plan.rulesNotStartedNodeIds);
  const pending = plan.pendingRollbackNodeIds && new Set(plan.pendingRollbackNodeIds);
  const original = new Map(plan.forwardTargets.map(target => [target.node.id, target]));
  const previous = new Set(plan.before.nodes.map(node => node.id));
  const owners = new SshTargets(plan.before, plan.after);
  const targets = deploymentSteps(plan, "rollback").reverse().filter(({ node }) =>
    (!scope || scope.has(node.id)) && (!pending || pending.has(node.id)));
  // Check every legacy candidate before switching any. Independent backup
  // restores need no stage, which would replace their transaction markers.
  for (const target of targets) {
    const id = target.node.id;
    if (!target.bird) continue;
    try {
      if (prepared.has(id)) {
        const snapshot = original.get(id)!;
        owners.check(snapshot.node, snapshot.config);
        continue;
      }
      if (!previous.has(id)) throw new Error("首次接入中断，缺少本次部署的备份标记，已保留现场，拒绝写入空配置");
      owners.check(target.node, target.config);
      await stage(target, plan.id);
    } catch (cause) {
      failures.set(id, cause instanceof Error ? cause.message : "节点恢复配置检查失败");
    }
  }
  for (const target of targets) {
    const id = target.node.id;
    if (failures.has(id)) continue;
    try {
      if (target.bird) {
        // Use the transport and complete file list of the attempted switch.
        const snapshot = prepared.has(id) ? original.get(id) : undefined;
        if (snapshot) {
          const result = await rollbackNode(snapshot.node, snapshot.config, { deploymentId: plan.id, offlineRepair: plan.offlineRepair });
          if (!result.ok) throw new Error(result.stderr || result.stdout || "节点备份恢复失败");
          if (result.code === "APPLY_NOT_STARTED") continue;
        } else {
          await apply(target, plan.id);
        }
      }
      if (target.rules && !untouched.has(id)) await deploySourcePolicyRules(target.rules, "rollback", plan);
    } catch (cause) {
      failures.set(id, cause instanceof Error ? cause.message : "节点回滚失败");
    }
  }
  return failures;
}
