import { birdControls, isBirdControl, type BirdControl } from "./bird-operations.js";
import type { AuditAction, AuditEntry } from "./audit.js";

const actionLabels: Record<Exclude<AuditAction, BirdControl>, string> = {
  setup_script: "生成节点准备脚本", rotate_credential: "轮换 Agent 凭据并生成脚本",
  save_ospf_draft: "保存 OSPF 草稿", apply_ospf: "应用 OSPF 配置",
  source_policy_plan: "预览源地址出口计划", force_delete_node: "强制删除节点", resync_node: "重新同步节点",
  bird_repair: "离线修复 BIRD 配置", bird_edit: "发布 BIRD 原生配置", bird_resync: "重同步 BIRD 配置", bird_save: "保留 BIRD 配置版本",
  bird_unpin: "取消保留 BIRD 配置版本", bird_restore: "恢复 BIRD 配置版本",
  enable_session: "启动 BGP 会话", disable_session: "停止 BGP 会话",
};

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

export function operationLabel({ method, path, action: intent }: Pick<AuditEntry, "method" | "path" | "action">): string {
  if (isBirdControl(intent)) return (path.endsWith("/preview") ? "预检 " : "") + "BIRD " + birdControls[intent][0];
  if (intent) return (path.endsWith("/preview") && intent.startsWith("bird_") ? "预检 " : "") + actionLabels[intent];
  if (method === "POST" && /^\/api\/retirements\/[^/]+\/confirm$/.test(path)) return "核对退役主机清理";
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

// Legacy records have paths but no operation metadata. Resolve the common
// localized labels to exactly the same literal as a path search.
export function auditSearchLiteral(search: string): string {
  const lower = search.trim().toLowerCase();
  const normalized = lower.replace(/\s+/g, "");
  for (const [key, name] of resources) {
    const label = name.replace(/\s+/g, "").toLowerCase();
    if (normalized === "预检" + label || normalized === label + "预检"
      || (key === "sessions" && ["预检ebgp", "ebgp预检"].includes(normalized))) return key + "/preview";
  }
  for (const [path, name] of operations) {
    if (normalized === name.replace(/\s+/g, "").toLowerCase()) return path;
  }
  return lower;
}
