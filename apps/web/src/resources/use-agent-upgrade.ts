import { onBeforeUnmount, ref, type Ref } from "vue";
import type { AgentStatus, AgentStatusResponse, AgentUpgradeResponse } from "@birdbox/contracts/api";
import { api, ApiError } from "../shared/api-client";
import { dispatchToast } from "../shared/events";

interface AgentView {
  nodeId: string;
  reads: AbortController;
  targetVersion?: string;
  attempts: number;
}

// A dialog owns its status reads. An upgrade already posted to the controller
// keeps running across a close, logout or component replacement.
export function useAgentUpgrade(pending: Ref<boolean>) {
  const agentStatus = ref<AgentStatus | null>(null);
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
    try {
      const response = await api<AgentStatusResponse>("/api/agent/status", {
        signal: current.reads.signal, mutationWait: false,
      });
      if (current !== view) return;
      agentStatus.value = response.agents.find(item => item.nodeId === current.nodeId) ?? null;
      if (!current.targetVersion) agentUpgradeStatus.value = "";
    } catch {
      if (current !== view) return;
      agentStatus.value = null;
      agentUpgradeStatus.value = "读取 Agent 状态失败，请刷新状态。";
    } finally {
      if (current === view) reading.value = false;
    }
    if (!current.targetVersion) return;
    if (agentStatus.value?.connected && agentStatus.value.agentVersion === current.targetVersion) {
      agentUpgradeStatus.value = `Agent 已重新上线，当前版本 ${current.targetVersion}`;
      waiting.value = false;
      current.targetVersion = undefined;
      dispatchToast("Agent 已重新上线", "success");
    } else if (++current.attempts >= 30) {
      agentUpgradeStatus.value = "升级任务已提交，但 Agent 尚未重新上线。请检查节点服务日志后手动刷新状态。";
      waiting.value = false;
    } else {
      agentUpgradeStatus.value = `升级任务已提交，正在等待 Agent 重新上线（${current.attempts}/30）`;
      timer = window.setTimeout(loadAgentStatus, 2000);
    }
  }

  async function upgradeAgent(): Promise<void> {
    const current = view;
    if (!current || pending.value || reading.value || waiting.value || !agentStatus.value?.connected) return;
    pending.value = true;
    upgrading.value = true;
    agentUpgradeStatus.value = "正在下发升级任务，请等待 Agent 重启";
    try {
      const result = await api<AgentUpgradeResponse>(`/api/agent/nodes/${encodeURIComponent(current.nodeId)}/upgrade`, {
        method: "POST", timeoutMs: 650_000, body: "{}",
      });
      if (current !== view) return;
      if (!result.ok) throw new Error(result.stderr || result.stdout || "Agent 升级失败");
      current.targetVersion = String(result.result?.version ?? __BIRDBOX_VERSION__);
      current.attempts = 0;
      waiting.value = true;
      agentStatus.value = null;
      agentUpgradeStatus.value = `升级任务完成，目标版本 ${current.targetVersion}。正在等待 Agent 重新注册。`;
      timer = window.setTimeout(loadAgentStatus, 2000);
    } catch (error) {
      if (current !== view) return;
      const unknown = error instanceof ApiError && error.unknownOutcome;
      if (unknown) agentStatus.value = null;
      agentUpgradeStatus.value = unknown ? "升级结果尚未确认，请刷新状态并核对版本。" : "升级失败";
      dispatchToast(error instanceof Error ? error.message : "Agent 升级失败", "error");
    } finally {
      pending.value = false;
      upgrading.value = false;
    }
  }

  onBeforeUnmount(() => resetAgentView());
  return { agentStatus, agentUpgradeStatus, reading, upgrading, waiting, resetAgentView, loadAgentStatus, upgradeAgent };
}
