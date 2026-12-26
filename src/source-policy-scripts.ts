import type { SourcePolicyRuleInstruction as Rule } from "../packages/contracts/src/api.js";
import { normalizeId, normalizeIPv4 } from "./bird-normalize-common.js";

export interface MappingRules {
  id: string;
  sources: Rule[];
  gateways: Rule[];
}

const rootCheck = [
  "#!/bin/sh",
  "set -eu",
  `[ "$(id -u)" -eq 0 ] || { echo '请使用 root 身份执行此脚本' >&2; exit 1; }`,
  "command -v ip >/dev/null 2>&1 || { echo '缺少 ip 命令' >&2; exit 1; }",
];
const flush = "ip route flush cache 2>/dev/null || true";
const legacyMarker = "# 删除旧规则和目标规则，保证更新、重启时幂等。";

function command(rule: Rule, action: "add" | "del" | "show"): string {
  const selector = rule.kind === "gateway" ? `to '${rule.destination}'` : `from '${rule.source}'`;
  return `ip -4 rule ${action} priority ${rule.priority} ${selector} table ${rule.table === 254 ? "main" : rule.table}`;
}

const remove = (rule: Rule) => command(rule, "del") + " 2>/dev/null || true";
function ensureGateway(rule: Rule): string[] {
  return [`existing=$(${command(rule, "show")})`, `[ -n "$existing" ] || ${command(rule, "add")}`];
}

export function renderApplyScript(mapping: MappingRules, obsolete: Rule[]): string {
  return [
    ...rootCheck,
    ...mapping.gateways.flatMap(ensureGateway),
    ...new Set([...obsolete, ...mapping.sources].map(remove)),
    ...mapping.sources.map(rule => command(rule, "add")),
    flush, "",
  ].join("\n");
}

export function renderCleanupScript(obsolete: Rule[]): string | null {
  return obsolete.length ? [...rootCheck, ...obsolete.map(remove), flush, ""].join("\n") : null;
}

function unitPaths(name: string) {
  return {
    name: `birdbox-${name}.service`,
    unit: `/etc/systemd/system/birdbox-${name}.service`,
    helper: `/usr/local/lib/birdbox/${name}.sh`,
  };
}
type Paths = ReturnType<typeof unitPaths>;

function policyPaths(id: string) {
  return unitPaths("source-policy-" + normalizeId(id, "源地址出口映射 ID"));
}
function gatewayPaths(rule: Rule) {
  const ip = normalizeIPv4(rule.egressAddress, "出口地址");
  return unitPaths("source-gateway-" + ip.replaceAll(".", "_"));
}

/** A service never embeds its neighbors' source rules or a previous plan.
 * The gateway exception has one lifecycle shared by all dependent units. */
function helper(rules: Rule[]) {
  return [
    ...rootCheck,
    'case "${1:-apply}" in',
    "  apply)",
    ...rules.flatMap(rule => rule.kind === "gateway"
      ? ensureGateway(rule) : [remove(rule), command(rule, "add")]).map(line => "    " + line),
    "    ;;",
    "  cleanup)",
    // A sibling may use the gateway without a systemd dependency (e.g. a
    // one-shot manual apply). Only an explicit last-owner cleanup can retire it.
    ...rules.map(rule => rule.kind === "gateway" ? "    :" : "    " + remove(rule)),
    "    ;;",
    "  *) exit 2 ;;",
    "esac",
    flush, "",
  ].join("\n");
}

function unit(paths: Paths, gateways?: Rule[]) {
  const required = gateways?.map(rule => gatewayPaths(rule).name).join(" ");
  return [
    "[Unit]",
    "Description=" + paths.name,
    "Wants=network-online.target",
    "After=network-online.target bird.service",
    ...(required ? ["Requires=" + required, "After=" + required] : []),
    ...(gateways ? [] : ["StopWhenUnneeded=yes"]),
    "",
    "[Service]",
    "Type=oneshot",
    "ExecStart=" + paths.helper + " apply",
    "ExecStop=" + paths.helper + " cleanup",
    "RemainAfterExit=yes",
    ...(gateways ? ["", "[Install]", "WantedBy=multi-user.target"] : []),
    "",
  ].join("\n");
}

export function renderSystemdUnit(mapping: MappingRules): string {
  return unit(policyPaths(mapping.id), mapping.gateways);
}

function writeHelper(paths: Paths, rules: Rule[]) {
  return [
    `write_file '${paths.helper}' 0755 <<'BIRDBOX_SOURCE_POLICY_HELPER'`,
    helper(rules).trimEnd(),
    "BIRDBOX_SOURCE_POLICY_HELPER",
  ];
}

function writeUnit(paths: Paths, rules: Rule[], gateways?: Rule[]) {
  return [
    ...writeHelper(paths, rules),
    `write_file '${paths.unit}' 0644 <<'BIRDBOX_SOURCE_POLICY_UNIT'`,
    unit(paths, gateways).trimEnd(),
    "BIRDBOX_SOURCE_POLICY_UNIT",
  ];
}

function install(mapping: MappingRules, migrating: boolean) {
  const paths = policyPaths(mapping.id);
  return [
    ...mapping.gateways.flatMap(rule => writeUnit(gatewayPaths(rule), [rule])),
    ...writeUnit(paths, mapping.sources, mapping.gateways),
    "systemctl daemon-reload",
    ...(migrating
      ? [`systemctl try-restart '${paths.name}'`]
      : [`systemctl enable '${paths.name}'`, `systemctl restart '${paths.name}'`, `systemctl --no-pager --full status '${paths.name}'`]),
  ];
}

function legacy(paths: Paths) {
  return `[ -f '${paths.unit}' ] && [ -f '${paths.helper}' ] && grep -Fq '${legacyMarker}' '${paths.helper}'`;
}

function uninstall(paths: Paths) {
  return [
    // The explicit removal list has already excluded current sibling rules.
    // Even a per-policy ExecStop may contain a selector since reassigned.
    `if [ -f '${paths.unit}' ] && [ -f '${paths.helper}' ]; then`,
    `  printf '%s\\n' '#!/bin/sh' 'exit 0' | write_file '${paths.helper}' 0755`,
    "fi",
    `if [ -f '${paths.unit}' ]; then systemctl disable --now '${paths.name}'; fi`,
    `rm -f '${paths.helper}' '${paths.unit}'`,
  ];
}

export function renderSystemdInstallScript(mapping: MappingRules, obsolete: Rule[], siblings: MappingRules[], shared: Rule[]) {
  const lines = [
    ...rootCheck,
    "command -v systemctl >/dev/null 2>&1 || exit 1",
    "install -d -m 0755 /usr/local/lib/birdbox",
    "write_file() (",
    '  tmp=$(mktemp "$1.XXXXXX")',
    `  trap 'rm -f "$tmp"' EXIT`,
    '  cat > "$tmp"',
    '  chmod "$2" "$tmp"',
    '  mv -f "$tmp" "$1"',
    ")",
  ];
  // Previous gateway helpers removed the exception in ExecStop. Refresh an
  // installed helper before disabling a unit can trigger StopWhenUnneeded.
  for (const gateway of shared) {
    const paths = gatewayPaths(gateway);
    lines.push(`if [ -f '${paths.unit}' ]; then`, ...writeHelper(paths, [gateway]), "fi");
  }
  // Only upgrade installed legacy helpers. A dormant sibling stays dormant.
  for (const sibling of siblings) {
    const paths = policyPaths(sibling.id);
    lines.push(`if ${legacy(paths)}; then`,
      ...(sibling.sources.length ? install(sibling, true) : uninstall(paths)), "fi");
  }
  const live = new Set(mapping.sources.map(remove));
  const stale = obsolete.filter(rule => !live.has(remove(rule)));
  lines.push(...stale.filter(rule => rule.kind === "source").map(remove));
  lines.push(...(mapping.sources.length ? install(mapping, false) : uninstall(policyPaths(mapping.id))));
  for (const gateway of stale.filter(rule => rule.kind === "gateway")) {
    const paths = gatewayPaths(gateway);
    lines.push(
      `if [ -f '${paths.unit}' ]; then systemctl stop '${paths.name}'; fi`,
      `rm -f '${paths.helper}' '${paths.unit}'`,
      remove(gateway),
    );
  }
  return [...lines, flush, "systemctl daemon-reload", ""].join("\n");
}
