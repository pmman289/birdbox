import type { BgpSession, IbgpAdjacency, IbgpDomain } from "@birdbox/contracts/inventory";
import { isCredentialField, SECRET_PLACEHOLDER } from "../../../../packages/contracts/src/credential-fields.js";
import { isBirdSourceField } from "../../../../packages/contracts/src/credential-text.js";

interface ComparisonRow {
  label: string;
  local: string;
  latest: string;
  changed: boolean;
}

function field(label: string, local?: string | number, latest?: string | number): ComparisonRow {
  return { label, local: String(local ?? "—"), latest: String(latest ?? "—"), changed: local !== latest };
}

function connection(edge?: IbgpAdjacency) {
  return edge && edge.leftNodeId + " ↔ " + edge.rightNodeId + (edge.enabled ? " · 已启用" : " · 已停用");
}

function sessionLine(session?: BgpSession) {
  if (!session) return undefined;
  return [session.nodeId, session.protocolName, session.enabled ? "启用" : "停用",
    session.localAddress || "使用成员地址", "端口 " + session.localPort].join(" · ");
}

// Never render arbitrary session JSON. In particular, raw directives and
// inline policy source may contain credentials outside structured key fields.
function options(session?: BgpSession) {
  const result = new Map<string, string>();
  function visit(path: string, key: string, value: unknown) {
    if (isCredentialField(key)) {
      if (value) result.set(path, value === SECRET_PLACEHOLDER ? "已保存（隐藏）" : "已填写（隐藏）");
    } else if (isBirdSourceField(key) && typeof value === "string") {
      if (value) result.set(path, "已填写（源码隐藏）");
    } else if (value != null && typeof value === "object") {
      for (const [name, child] of Object.entries(value)) visit(path + "." + name, name, child);
    } else if (value != null && value !== "") result.set(path, String(value));
  }
  if (session) {
    visit("BGP", "bgp", session.bgp);
    visit("IPv4", "ipv4", session.channels.ipv4);
    visit("IPv6", "ipv6", session.channels.ipv6);
  }
  return result;
}

function sideRows(side: string, local?: BgpSession, latest?: BgpSession) {
  const rows = [field(side + "协议", sessionLine(local), sessionLine(latest))];
  if (!local || !latest) return rows;
  const before = options(local), after = options(latest);
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(key), b = after.get(key);
    if (a !== b) rows.push(field(side + " · " + key, a, b));
  }
  return rows;
}

export function compareDomains(
  local: IbgpDomain, latest: IbgpDomain | undefined, sessions: Record<string, BgpSession>, saved: readonly BgpSession[],
) {
  const rows = [
    field("域名称", local.name, latest?.name),
    field("内部 ASN", local.asn, latest?.asn),
    field("成员数", local.members.length, latest?.members.length),
    field("邻接数", local.adjacencies.length, latest?.adjacencies.length),
  ];
  const a = new Map(local.members.map(member => [member.nodeId, member.address]));
  const b = new Map(latest?.members.map(member => [member.nodeId, member.address]));
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(id) !== b.get(id)) rows.push(field("成员 " + id, a.get(id), b.get(id)));
  }
  const before = new Map(local.adjacencies.map(edge => [edge.id, edge]));
  const after = new Map(latest?.adjacencies.map(edge => [edge.id, edge]));
  const published = new Map(saved.filter(item => item.managedBy?.domainId === latest?.id).map(item => [item.id, item]));
  const connections = Array.from(new Set([...before.keys(), ...after.keys()]), id => {
    const current = before.get(id), remote = after.get(id);
    const fields = [
      field("连接", connection(current), connection(remote)),
      ...sideRows("A 端", current && sessions[current.leftSessionId], remote && published.get(remote.leftSessionId)),
      ...sideRows("B 端", current && sessions[current.rightSessionId], remote && published.get(remote.rightSessionId)),
    ];
    return { id, rows: fields, changed: fields.some(row => row.changed) };
  });
  return { rows, connections };
}

export function deleteIbgpPrompt(domain: IbgpDomain, dirty: boolean): string {
  const count = domain.adjacencies.length;
  const scope = count ? "将移除 " + count + " 条连接，撤销两端共 " + (2 * count) + " 个会话配置。" : "该域没有已保存的会话。";
  return "删除已保存的 iBGP 域“" + domain.name + "”（AS" + domain.asn + "）？" + scope
    + (dirty ? "未保存的本地修改也会丢弃。" : "");
}
