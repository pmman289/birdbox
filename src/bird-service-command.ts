import { isBirdControl, supportsBirdService, type BirdOperation, type BirdOptions } from "../packages/contracts/src/bird-operations.js";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { fail } from "./errors.js";

/** The manager and unit are observed on the node, never chosen by the caller. */
export function serviceBinding(manager?: string, unit?: string) {
  if ((manager === "systemd" && unit && /^bird2?(?:@[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,62})?\.service$/.test(unit))
    || (manager === "procd" && (unit === "bird" || unit === "bird2"))) return manager + "/" + unit;
  fail(409, "服务管理器或 BIRD 服务名不匹配，请先核对绑定", "BIRD_SERVICE_UNBOUND");
}

export function serviceCommand(node: ManagedNode, op: BirdOperation, args: BirdOptions, binding?: string) {
  if (node.transport !== "ssh" || !supportsBirdService(node)) {
    fail(409, "该节点未绑定系统 BIRD 服务。自定义实例请在 Agent 上绑定服务。", "BIRD_SERVICE_UNBOUND");
  }
  if (isBirdControl(op) && (!binding || !["systemd/bird.service", "procd/bird", "procd/bird2"].includes(binding))) {
    fail(409, "系统服务绑定已变化，请重新预检", "BIRD_SERVICE_UNBOUND");
  }
  const lines = args.lines ?? "100";
  const action = op.slice("service-".length);
  const systemd = op === "logs" ? `journalctl --no-pager -q -u bird.service -o short-iso -n ${lines}`
    : op === "service-status" ? `printf 'Manager=systemd\\nUnit=bird.service\\n'
    systemctl --no-pager show --property=LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecMainStatus,ActiveEnterTimestamp,Result bird.service`
    : `systemctl --no-pager --no-ask-password ${action} bird.service`;
  const procd = op === "logs" ? `logread -l ${lines} -e '^bird2?(\\[[0-9]+\\])?:'`
    : op === "service-status" ? `active=active
    enabled=enabled
    "$init" running >/dev/null || { [ "$?" -eq 1 ] || exit 1; active=inactive; }
    "$init" enabled >/dev/null || { [ "$?" -eq 1 ] || exit 1; enabled=disabled; }
    printf 'Manager=procd\\nUnit=%s\\nLoadState=loaded\\nActiveState=%s\\nUnitFileState=%s\\n' "\${init##*/}" "$active" "$enabled"`
    : `"$init" ${action}`;
  // Do not reselect a different procd script if it appears or disappears
  // between the last read and the write. Both paths below are literals.
  if (binding) {
    const changed = "echo '系统服务绑定已变化，请重新预检' >&2; exit 1";
    if (binding === "systemd/bird.service") return `test -d /run/systemd/system || { ${changed}; }
${systemd}`;
    const name = binding === "procd/bird2" ? "bird2" : "bird";
    return `test ! -d /run/systemd/system || { ${changed}; }
init=/etc/init.d/${name}
${name === "bird2" ? `test ! -e /etc/init.d/bird || { ${changed}; }` : ""}
test -x "$init" || { ${changed}; }
${procd}`;
  }
  return `if [ -d /run/systemd/system ]; then
    ${systemd}
  else
    init=/etc/init.d/bird
    if [ ! -e "$init" ]; then init=/etc/init.d/bird2; fi
    test -x "$init" || { echo '未找到可用的 BIRD 系统服务' >&2; exit 1; }
    ${procd}
  fi`;
}

export function stoppedBirdCommand(node: ManagedNode): string {
  const command = serviceCommand(node, "service-status", {});
  return `bird_state=$(
${command}
) || { echo '不能确认 BIRD 服务状态' >&2; exit 1; }
printf '%s\\n' "$bird_state" | awk -F= '
  $1 == "Manager" { manager = $2 }
  $1 == "LoadState" { loaded = $2 == "loaded" }
  $1 == "ActiveState" { stopped = $2 == "inactive" || $2 == "failed" }
  $1 == "MainPID" { idle = $2 == "0" }
  END { exit !(loaded && stopped && (manager == "procd" || (manager == "systemd" && idle))) }
' || { echo '离线修复需要先确认绑定的 BIRD 服务已停止' >&2; exit 1; }
if [ -e '${node.socketPath}' ] || [ -L '${node.socketPath}' ]; then
  echo '控制套接字仍存在，拒绝离线修复' >&2
  exit 1
fi`;
}
