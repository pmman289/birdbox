import { onBeforeUnmount, ref, type Ref } from "vue";
import type { AgentStatus, AgentStatusResponse, AgentUpgradeResponse } from "@birdbox/contracts/api";
import { REGISTRATION_WAIT_MS, upgradeItem } from "@birdbox/contracts/agent-upgrades";
import { api, ApiError } from "../shared/api-client";
import { dispatchToast } from "../shared/events";

interface AgentView {
  nodeId: string;
  reads: AbortController;
  receipt?: AgentUpgradeResponse;
  uncertain?: boolean;
  attempts: number;
}

// A dialog owns its status reads. An upgrade already posted to the controller
// keeps running across a close, logout or component replacement.
export function useAgentUpgrade(pending: Ref<boolean>) {
  const agentStatus = ref<AgentStatus | null>(null);
  const alreadyCurrent = ref(false);
  const agentUpgradeStatus = ref("");
  const upgrading = ref(false);
  const reading = ref(false);
  const waiting = ref(false);
  let view: AgentView | undefined;
  let timer: number | undefined;

  function resetAgentView(nodeId?: string): void {
    view?.reads.abort();
    view = undefined;
    window.clearTimeout(timer);
    agentStatus.value = null;
    alreadyCurrent.value = false;
    agentUpgradeStatus.value = "";
    reading.value = false;
    waiting.value = false;
    if (nodeId) {
      view = { nodeId, reads: new AbortController(), attempts: 0 };
      void loadAgentStatus();
    }
  }

  async function loadAgentStatus(): Promise<void> {
    const current = view;
    if (!current || reading.value) return;
    window.clearTimeout(timer);
    reading.value = true;
    alreadyCurrent.value = false;
    try {
      const response = await api<AgentStatusResponse>("/api/agent/status", {
        signal: current.reads.signal, mutationWait: false,
      });
      if (current !== view) return;
      const matches = response.agents.filter(item => item.nodeId === current.nodeId);
      if (matches.length > 1 || matches.some(item => typeof item.connected !== "boolean" || !item.agentVersion)) {
        throw new Error("无法验证节点状态");
      }
      agentStatus.value = matches[0] ?? null;
      alreadyCurrent.value = !!agentStatus.value?.connected && agentStatus.value.agentVersion === response.targetVersion;
      waiting.value = false;
      const item = response.upgrade;
      const expected = current.receipt;
      if (response.upgradeWarning || (item != null && !upgradeItem(item))) {
        agentUpgradeStatus.value = response.upgradeWarning || "升级记录不完整，请核对服务和运行版本。";
        return;
      }
      if (!item || item.nodeId !== current.nodeId || (expected &&
          (item.result?.taskId !== expected.taskId || item.targetVersion !== expected.targetVersion))) {
        agentUpgradeStatus.value = expected || current.uncertain ? "无法核实本次升级，请核对节点日志与运行版本。" : "";
        return;
      }
      if (current.uncertain) {
        agentUpgradeStatus.value = "本次升级回执未确认。请核对服务日志和实际版本，勿重复下发。";
        return;
      }
      const target = item.targetVersion;
      if (item.status === "success") {
        const online = agentStatus.value?.connected && agentStatus.value.agentVersion === target;
        agentUpgradeStatus.value = online ? `Agent 已重新上线，当前版本 ${target}`
          : `曾确认版本 ${target} 上线，当前连接或运行版本已变化，请重新核对。`;
        if (online && expected) dispatchToast("Agent 已重新上线", "success");
        current.receipt = undefined;
        return;
      }
      if (item.status !== "running" && item.status !== "verifying") {
        agentUpgradeStatus.value = item.error || "升级结果待核实，请核对实际运行版本。";
        return;
      }
      if (++current.attempts > Math.ceil(REGISTRATION_WAIT_MS / 2000) + 1) {
        agentUpgradeStatus.value = "尚未核实目标版本上线，请检查服务日志并手动刷新状态。";
        return;
      }
      waiting.value = true;
      agentUpgradeStatus.value = item.status === "running" ? "正在下发升级任务，请稍后核对运行版本。"
        : `文件已替换，正在等待 Agent 重新注册并核对版本 ${target}。`;
      timer = window.setTimeout(loadAgentStatus, 2000);
    } catch {
      if (current !== view) return;
      agentStatus.value = null;
      waiting.value = false;
      agentUpgradeStatus.value = "读取 Agent 状态失败，请刷新状态。";
    } finally {
      if (current === view) reading.value = false;
    }
  }

  async function upgradeAgent(): Promise<void> {
    const current = view;
    if (!current || pending.value || reading.value || waiting.value || alreadyCurrent.value || !agentStatus.value?.connected) return;
    pending.value = true;
    upgrading.value = true;
    current.receipt = undefined;
    current.uncertain = false;
    agentUpgradeStatus.value = "正在下发升级任务，请等待 Agent 重启";
    try {
      const result = await api<AgentUpgradeResponse>(`/api/agent/nodes/${encodeURIComponent(current.nodeId)}/upgrade`, {
        method: "POST", timeoutMs: 650_000, body: "{}",
      });
      if (current !== view) return;
      if (!result.ok) throw new Error(result.stderr || result.stdout || "Agent 升级失败");
      current.receipt = result;
      current.attempts = 0;
      waiting.value = true;
      agentStatus.value = null;
      agentUpgradeStatus.value = `文件已替换，正在等待 Agent 重新注册并核对版本 ${result.targetVersion}。`;
      timer = window.setTimeout(loadAgentStatus, 2000);
    } catch (error) {
      if (current !== view) return;
      const unknown = error instanceof ApiError && (error.unknownOutcome || error.code === "AGENT_TIMEOUT"
        || error.code === "AGENT_UPGRADE_UNCONFIRMED" || error.code === "AGENT_UPGRADE_STATE_UNAVAILABLE");
      current.uncertain = unknown;
      if (unknown) agentStatus.value = null;
      agentUpgradeStatus.value = unknown ? "升级结果尚未确认，请刷新状态并核对版本。" : "升级失败";
      dispatchToast(error instanceof Error ? error.message : "Agent 升级失败", "error");
    } finally {
      pending.value = false;
      upgrading.value = false;
    }
  }

  onBeforeUnmount(() => resetAgentView());
  return { agentStatus, agentUpgradeStatus, alreadyCurrent, reading, upgrading, waiting, resetAgentView, loadAgentStatus, upgradeAgent };
}
