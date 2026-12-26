import type { IconName } from "../shared/UiIcon.vue";
import type { AuditAction, AuditEntry, AuditPage, AuditResult } from "@birdbox/contracts/audit";
import { auditSemantics, parseAuditPageQuery } from "../../../../packages/contracts/src/audit.js";

export type AuditFilters = {
  search: string;
  actor: AuditEntry["actor"] | "";
  outcome: AuditEntry["outcome"] | "";
};
export const actorNames = { admin: "管理员", anonymous: "未认证", system: "系统" } as const;

const actionLabels: Record<AuditAction, string> = {
  setup_script: "生成节点准备脚本", rotate_credential: "轮换 Agent 凭据并生成脚本",
  save_ospf_draft: "保存 OSPF 草稿", apply_ospf: "应用 OSPF 配置",
  source_policy_plan: "预览源地址出口计划", force_delete_node: "强制删除节点", resync_node: "重新同步节点",
  enable_session: "启动 BGP 会话", disable_session: "停止 BGP 会话",
};

interface Presentation {
  label: string;
  tone: "error" | "warning" | "success" | "accepted";
  guidance?: string;
}
const results: Record<AuditResult | AuditEntry["outcome"], Presentation> = {
  success: { label: "成功", tone: "success" },
  error: { label: "失败", tone: "error" },
  preflight_failed: { label: "预检未通过", tone: "error", guidance: "候选配置未通过检查。请查看预检详情，修正后重新预检。" },
  cleanup_pending: { label: "已提交待清理", tone: "warning", guidance: "库存已提交，控制器正在重试收尾。请核对恢复状态，避免重复提交。" },
  commit_unknown: { label: "提交结果未知", tone: "warning", guidance: "控制器未能确认提交结果。请先核对最新配置、凭据或登录状态，避免重复提交。" },
  rolled_back: { label: "失败已回滚", tone: "error", guidance: "本次变更失败，控制器已完成回滚。请核对节点状态后重新预检。" },
  rollback_pending: { label: "回滚未完成", tone: "warning", guidance: "部分节点仍需恢复。请先检查恢复进度和节点状态。" },
  accepted: { label: "已受理", tone: "accepted", guidance: "控制器已接收升级任务。请在节点详情或批量升级进度中核对实际运行版本。" },
};

export function resultPresentation(event: Pick<AuditEntry, "result" | "outcome">): Presentation {
  return results[event.result ?? event.outcome];
}

const operations = new Map([
  ["/api/auth/setup", "初始化管理账户"], ["/api/auth/login", "登录"], ["/api/auth/logout", "退出登录"],
  ["/api/auth/password", "更新管理密码"], ["/api/auth/sessions", "注销其他会话"],
  ["/api/agent/upgrades/batch", "批量升级 Agent"], ["/api/sessions/apply", "应用 eBGP 会话"],
  ["/api/nodes/test", "检测节点"], ["/api/nodes/setup-script", "生成节点准备脚本"],
  ["/api/defines/irr/resolve", "展开 IRR AS-SET"],
]);
const resources = new Map([
  ["nodes", "节点"], ["peers", "Peer"], ["sessions", "eBGP 会话"], ["ibgp-domains", "iBGP 域"],
  ["ospf", "OSPF 域"], ["defines", "Define"], ["functions", "Function"], ["filters", "Filter"],
  ["statics", "Static"], ["directs", "Direct"], ["kernels", "Kernel"], ["pipes", "Pipe"],
  ["source-policies", "源地址策略"], ["rpki", "RPKI"],
]);

export function operationIcon({ path }: Pick<AuditEntry, "path">): IconName {
  switch (path.split("/")[2]) {
    case "auth": return "lock";
    case "agent": return "arrowUp";
    case "nodes": return "server";
    case "ospf": return "topology";
    case "ibgp-domains": return "network";
    case "peers":
    case "sessions": return "globe";
    case "rpki": return "shield";
    default: return "policy";
  }
}

export function operationLabel({ method, path, action: intent }: Pick<AuditEntry, "method" | "path" | "action">): string {
  if (intent) return actionLabels[intent];
  const action = operations.get(path);
  if (action) return action;
  if (method === "POST" && /^\/api\/source-policy-tasks\/[^/]+\/confirm$/.test(path)) return "确认已手工处理源地址规则";
  if (path.startsWith("/api/auth/sessions/")) return "注销登录会话";
  if (/^\/api\/agent\/nodes\/[^/]+\/upgrade$/.test(path)) return "升级 Agent";
  if (/^\/api\/nodes\/[^/]+\/peers$/.test(path)) return "添加 Peer";
  const [, , kind, , suffix] = path.split("/");
  const label = resources.get(kind ?? "");
  if (!label) return "接口请求";
  if (method === "DELETE") return "删除 " + label;
  if (method === "PUT") return "更新 " + label;
  if (method === "PATCH" && path.endsWith("/layout")) return "调整 " + label + " 布局";
  if (method === "POST") {
    if (path.endsWith("/preview")) return "预检 " + label;
    if (suffix === "move") return "调整 " + label + " 顺序";
    if (suffix === "sync") return "同步 IRR";
    if (suffix === "control") return "启停会话";
    if (suffix === "reinstall-script") return "生成重装脚本";
    if (suffix === "agent-upgrade-script") return "生成升级脚本";
    if (suffix === "promote-agent") return "切换到 Agent";
    if (path === "/api/" + kind) return "创建 " + label;
  }
  return label + " 操作";
}

export function auditPath(filters: AuditFilters, before?: string): string {
  const query = parseAuditPageQuery({
    before, actor: filters.actor || undefined, outcome: filters.outcome || undefined,
    search: filters.search, limit: 25,
  });
  if (!query) throw new Error("筛选条件无效，请检查输入");
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) params.set(key, String(value));
  return "/api/audit/page?" + params;
}

function validEntry(value: unknown): value is AuditEntry {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<AuditEntry>;
  const semantics = auditSemantics(row);
  return typeof row.id === "string" && Boolean(parseAuditPageQuery({ before: row.id }))
    && row.action === semantics.action && row.result === semantics.result
    && typeof row.actor === "string" && Object.hasOwn(actorNames, row.actor)
    && typeof row.occurredAt === "string" && Number.isFinite(Date.parse(row.occurredAt))
    && typeof row.requestId === "string" && typeof row.path === "string" && typeof row.method === "string"
    && typeof row.status === "number" && Number.isSafeInteger(row.status)
    && (row.outcome === "error" || row.outcome === "success")
    && [row.detail, row.remoteAddress, row.userAgent].every(item => item === null || typeof item === "string");
}

export function readPage(value: unknown, before?: string): AuditPage {
  const page = value as Partial<AuditPage> | null;
  if (page && Array.isArray(page.events) && page.events.length <= 25 && page.events.every(validEntry)) {
    let last = before;
    for (const event of page.events) {
      if (last && BigInt(event.id) >= BigInt(last)) throw new Error("记录顺序不正确，请刷新审计记录");
      last = event.id;
    }
    if (page.nextBefore === null || (page.events.length > 0 && typeof page.nextBefore === "string" && page.nextBefore === last)) {
      return { events: page.events, nextBefore: page.nextBefore };
    }
  }
  throw new Error("控制器返回的审计记录不完整，请重试");
}
