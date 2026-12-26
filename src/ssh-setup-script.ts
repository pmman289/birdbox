import type { NodeOnboardingRpkiRequirement } from "../packages/contracts/src/api.js";
import type { ManagedNode } from "../packages/contracts/src/inventory.js";
import { fail } from "./errors.js";
import { birdIncludeTransaction, setupPreamble, shellSingleQuote } from "./setup-script-common.js";
import { prepareSshAccount } from "./ssh-setup-script-account.js";
import { grantBirdAccess, prepareBirdGroup } from "./ssh-setup-script-group.js";
import { prepareSshInclude, stageSshKey } from "./ssh-setup-script-files.js";

export function sshSetupScript(
  node: ManagedNode & { sshUser: string },
  controllerPublicKey: string,
  rpkiRequirements: readonly NodeOnboardingRpkiRequirement[],
) {
  if (!/^ssh-ed25519 [A-Za-z0-9_+=/-]+(?: [^\r\n\0]+)?$/.test(controllerPublicKey)) {
    fail(503, "控制器 SSH 公钥格式无效", "SSH_CONTROLLER_KEY_INVALID");
  }
  const { includeLine, script } = setupPreamble(node, rpkiRequirements);
  return {
    includeLine,
    script: `${script}
BIRDBOX_USER=${shellSingleQuote(node.sshUser)}
CONTROLLER_KEY=${shellSingleQuote(controllerPublicKey)}
KEY_LINE="restrict $CONTROLLER_KEY"
MANAGED_SHELL=/bin/sh
if [ "$IS_OPENWRT" -eq 1 ]; then MANAGED_SHELL=/bin/ash; fi
for REQUIRED_COMMAND in birdc mkdir mktemp awk grep chown chgrp chmod cp mv ln readlink id cut tr ls rm; do
  command -v "$REQUIRED_COMMAND" >/dev/null 2>&1 || { echo "缺少 $REQUIRED_COMMAND 命令" >&2; exit 1; }
done

${birdIncludeTransaction}

INIT_BACKUP=''
INIT_PATCH=''
INIT_MODIFIED=0
KEY_TEMP=''
SSH_COMMITTED=0
cleanup_ssh() {
  trap - 0
  trap '' 1 2 15
  set +e
  if [ -n "$KEY_TEMP" ]; then rm -f "$KEY_TEMP"; fi
  if [ -n "$INIT_PATCH" ]; then rm -f "$INIT_PATCH"; fi
  if [ "$SSH_COMMITTED" -eq 1 ]; then
    commit_main_config
  else
    restore_main_config
    if [ "$INIT_MODIFIED" -eq 1 ]; then
      if cp -p "$INIT_BACKUP" "$BIRD_INIT" && "$BIRD_INIT" restart >/dev/null 2>&1; then
        echo "OpenWrt init 脚本已恢复" >&2
      else
        echo "恢复 OpenWrt BIRD 服务失败，请保留并检查 $INIT_BACKUP" >&2
        exit 1
      fi
    fi
  fi
  if [ -n "$INIT_BACKUP" ]; then rm -f "$INIT_BACKUP"; fi
}
trap 'cleanup_ssh' 0
trap 'exit 1' 1 2 15

${prepareSshAccount}

${prepareBirdGroup}

${prepareSshInclude}

${stageSshKey}

apply_bird_include

${grantBirdAccess}

mv -f "$KEY_TEMP" "$HOME_DIR/.ssh/authorized_keys"
SSH_COMMITTED=1
echo "Birdbox 节点准备完成：用户、SSH 公钥、Include 和 BIRD 配置均已就绪"
`,
  };
}
