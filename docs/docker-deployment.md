# Docker Compose 部署流程

当前源码为 **`0.40.0-alpha.1`**。要使用本次改动，选择[本地构建](#本地构建)。Docker Hub 部署请选择已发布版本，配套使用该版本的配置和说明。`latest` 可能指向预发布版本，也不会自动包含工作树中的代码。

## 前置条件

本文命令适用于 Linux、Bash、Docker Engine 24 或更新版本、支持 `--wait` 的 Compose v2。本地构建还需 BuildKit 和可用的依赖源。生产环境先准备受限管理网、节点可访问的 HTTPS 入口、独立加密备份位置和恢复演练环境。

- **每个环境只运行一个控制器。** Agent 任务队列、长轮询、待下载的脚本、部分锁和事件保存在进程内。MySQL 锁无法共享这些状态。升级先停止旧控制器，禁止滚动重叠。
- 控制器以 `10001:10001` 运行，根文件系统只读，移除全部 Linux capabilities，`/tmp` 使用 64 MiB 的 noexec 临时文件系统。`birdbox_data` 挂载到 `/var/lib/birdbox`。镜像没有本机 BIRD 服务。
- MySQL 8.4 在 `birdbox_mysql` 保存数据，通过 `birdbox_mysql_run` 共享 Unix Socket，控制器只读挂载该运行目录。默认不发布数据库端口。运行目录无需备份。卷名带项目名前缀。两个服务都配置了日志轮转。
- 新节点优先用 Agent。节点主动回连控制器，不需要给 Agent 映射入站端口。已有 SSH 节点及待恢复的 SSH 目标仍需要控制器能连接目标的 SSH 端口。

## 首次部署

以下步骤用于新环境。从源码构建时，请进入已核验的完整交付工作树根目录，确认包含本次改动、`Dockerfile`、`docker-compose.yml` 和 `compose.build.yml`。直接克隆远端默认分支无法保证取得这些改动。部署已发布版本时，使用对应标签的部署文件。只在没有 `.env` 时创建，已有部署按[升级和回滚](#升级和回滚)操作。

```bash
(
  set -euC
  umask 077
  test ! -e .env
  test ! -L .env
  cat .env.example > .env
)
```

在本地受保护的编辑器中更新 `.env`，保持权限 `0600`。使用密码管理器分别生成独立的 32 字节随机值，建议以 64 位十六进制保存。禁止把配置、密钥、完整安装链接或带凭据的命令提交 Git、发到工单或写入构建日志。

| 设置 | 建议值或检查 |
| --- | --- |
| `MYSQL_DATABASE`、`MYSQL_USER` | 默认均为 `birdbox`。控制器用应用账户连接 |
| `MYSQL_PASSWORD`、`MYSQL_ROOT_PASSWORD` | 两项必填、互不相同。既有库保留原密码。只改环境文件无法轮换库内密码 |
| `BIRDBOX_SETUP_TOKEN` | 在允许其他人访问前设置独立初始化令牌。留空时未初始化的实例允许访问者直接设置管理员密码 |
| `BIRDBOX_METRICS_TOKEN` | 留空关闭生产指标。启用时单独生成抓取令牌 |
| `BIRDBOX_BIND_ADDRESS`、`BIRDBOX_PORT` | 默认宿主机 `127.0.0.1:3000` 映射到容器 `3000`。同机代理可保持默认。另机入口仅绑定受防火墙保护的必要接口 |
| `BIRDBOX_PUBLIC_URL` | 写入节点可达的完整地址，如 `https://birdbox.example.net`，包含必要的外部端口。不能包含用户信息、查询、片段或通配监听地址。留空默认使用本机 HTTP，生产默认拒绝用回环地址生成远端 Agent 脚本 |
| `BIRDBOX_SECURE_COOKIE` | HTTPS 部署建议设为 `true`。留空时按 HTTPS 公开地址或可信的 HTTPS 请求启用 Secure。旧配置里的 `false` 会覆盖自动判断，限本地 HTTP 试用 |
| `BIRDBOX_TRUST_PROXY` | 直连保持 `false`。代理部署填写控制器实际看到的代理 IP 或最小可信 CIDR，多个值用逗号分隔。避免 `true`，纯数字跳数会被忽略 |
| `BIRDBOX_SHUTDOWN_TIMEOUT_MS` | 默认 `1800000`，允许 `30000` 至 `1800000`。Compose 停止宽限期为 30 分 10 秒，外层编排也应留出更长时间 |
| `BIRDBOX_IRR_SCHEDULER_INTERVAL_MS` | 默认 `60000`，允许 `250` 至 `3600000`。到期的 IRR 刷新可能部署变更，备份前需要排空控制器 |

### 数据库 TLS

内置 MySQL 使用 `/run/birdbox-mysql/mysqld.sock`，保持 `BIRDBOX_DB_SSL=false`。使用外部 MySQL 时，在 Compose 配置中清空 `BIRDBOX_DB_SOCKET_PATH` 并设置真实主机名和端口。显式赋值只接受小写 `true` 或 `false`，不要留空。跨主机部署先配置服务端证书与受信任的 DNS 名，再设 `BIRDBOX_DB_SSL=true`。控制器同时验证证书链和主机名。TLS 与 Unix Socket 不能同时启用。

私有 CA 需要通过 Compose 覆盖文件只读挂入控制器，并在该服务的 `environment` 中提供 `NODE_EXTRA_CA_CERTS` 容器内路径。更换数据库地址也要显式修改服务配置。TLS 模式拒绝直接写 IP 或 Unix 套接字，连接 URL 中不能混用 SSL 或 TLS 参数。详见[连接与审计](storage.md#连接与审计)。

## 选择镜像

两种方式任选一种。在 `.env` 中**增加**对应的 `COMPOSE_FILE`，后续备份、启动、恢复都使用同一设置。Linux 通过 `:` 合并文件。确认 Shell 中没有同名变量覆盖 `.env`，固定并记录项目名，避免换目录后误用新卷。参见 [Compose 环境变量](https://docs.docker.com/compose/how-tos/environment-variables/envvars/)和[项目名优先级](https://docs.docker.com/compose/how-tos/project-name/)。

使用 [`docker compose config --quiet` 校验配置、`docker compose config --images` 仅列出镜像](https://docs.docker.com/reference/cli/docker/compose/config/)。确认实际镜像与选定的来源和版本一致。直接输出完整配置、环境变量或容器详情可能泄露数据库密码和令牌。任一步失败都应停止，修复后重新检查。

### 已发布镜像

设置 `COMPOSE_FILE=docker-compose.yml`，把 `BIRDBOX_IMAGE_TAG` 改为已验证的版本标签，生产建议填入对应的 `版本标签@sha256:完整清单摘要`。基础文件使用 `pmman/birdbox:` 前缀。确认选定版本已存在且变更与数据库兼容，再准备镜像。

```bash
(
  set -eu
  docker compose config --quiet
  docker compose config --images
  docker compose pull
)
```

### 本地构建

设置 `COMPOSE_FILE=docker-compose.yml:compose.build.yml`，为每次构建分配独立的 `BIRDBOX_LOCAL_TAG`，如 `0.40.0-alpha.1-local1`。可以把 `BIRDBOX_VCS_REF` 设为对应的提交号。覆盖文件使用 `birdbox-local:<本地标签>`，默认标签为 `source`，设置 `pull_policy: never`。只拉取数据库，构建控制器并保留其镜像 ID 与源码版本。

```bash
(
  set -eu
  docker compose config --quiet
  docker compose config --images
  docker compose pull db
  docker compose build birdbox
)
```

这相当于每次显式指定 `-f docker-compose.yml -f compose.build.yml`。本地构建不推送镜像，`BIRDBOX_IMAGE_TAG` 不参与本地控制器的选择。备份旧镜像后再更新本地标签，避免复用标签丢失回退依据。

## HTTPS 反向代理

先限制入口，只允许管理员和需要接入的节点。以下 Nginx 示例用于直接终止 TLS 的同机代理，域名、证书及两个文档示例网段必须换成实际值。若存在上游代理，先按可信来源还原真实客户端地址。不要把来访者自行提供的转发链当作登录限流依据。

```nginx
server {
    listen 443 ssl;
    server_name birdbox.example.net;
    ssl_certificate     /etc/letsencrypt/live/birdbox.example.net/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/birdbox.example.net/privkey.pem;
    allow 192.0.2.0/28;
    allow 2001:db8:1::/64;
    deny all;
    access_log off;

    location = /metrics { return 404; }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        client_max_body_size 20m;
        proxy_read_timeout 1900s;
        proxy_send_timeout 1900s;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header Forwarded "";
    }
}
```

- 代理保留外部 Host 及端口，便于同源校验。`BIRDBOX_TRUST_PROXY` 使用容器看到的代理源地址。宿主机代理经容器网桥转发，源地址可能与监听地址不同。
- 保留 `/api/agent/` 下的下载、注册、轮询和结果回传，以及 `/api/nodes/setup-script/` 安装入口。安装 URL 含凭据，禁止中间缓存和记录完整请求路径。额外核对错误日志、网关与追踪平台的脱敏规则。
- 控制器默认请求体上限 128 KiB，Agent 结果接口允许 20 MiB。长部署还需检查上游各层的超时。Nginx 的[代理读写超时](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)约束相邻读写间隔。控制器另有请求头 30 秒、接收请求 120 秒及任务自身的期限。
- 示例关闭公开指标入口。监控可经回环接口或另设只允许监控网访问的 HTTPS 入口抓取。

## 启动和准入

**只在新装空环境直接执行下列步骤。** 恢复备份和导入旧数据要先完成[恢复](#恢复)或[旧 JSON 迁移](#从旧-json-安装迁移)，不能提前初始化控制器。

```bash
(
  set -eu
  docker compose config --quiet
  docker compose up -d --no-build --pull never
  docker compose ps
)
```

等待数据库与控制器健康检查。默认宿主机端口下，可在本机检查两个探针。

```bash
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:3000/api/ready
```

| 信号 | 放行条件 |
| --- | --- |
| `GET /api/health` | 进程可响应且数据库探测成功返回 `status=ok`。进行维护前还要看 `deploymentLocked=false`、`recovery=idle` |
| `GET /api/ready` | 镜像健康检查使用此接口。数据库不可用、关闭排空或恢复待处理时返回 503。`status=ready` 时仍可能有普通部署正在进行 |
| 管理员与节点 | 通过 HTTPS 核对初始化和登录，确认代理来源、证书和回连通道。节点 BGP 会话与路由需单独验证 |

首次打开控制台时输入已设置的初始化令牌，为固定账户 `admin` 设置 10 至 128 个字符的独立密码。初始化完成后设置入口关闭。登录 Cookie 为 HttpOnly、SameSite=Strict，有效期 12 小时。初始化前后均限制来源，保持 HTTPS。若旧环境意外出现初始化界面，立即停止写入，核对项目名、数据库和挂载卷。

新环境从“资源管理 → 受管节点”添加 Agent Include 节点。检查运行中的 BIRD 2、主配置、控制 Socket、device 协议及文件型 RPKI 依赖。准备脚本和下载地址按凭据保管。连接测试通过后 5 分钟内保存。已有 SSH、整文件部署、节点退役与失效凭据处理见[节点操作](node-operations.md)。

## 部署中断恢复

启动时控制器先开放 HTTP 供 Agent 回连。`recovery=pending` 或 `failed` 时暂停新部署，按 5 秒至 5 分钟退避重试。此时 `/api/ready` 返回 503，**保持 Agent 请求能到达控制器**，不要让负载均衡器切断恢复通道或循环重启容器。

控制器在远端切换前写入恢复日志，库存与提交方向在同一事务内提交。`DEPLOYMENT_CLEANUP_PENDING` 表示已提交，等待清理即可。`COMMIT_OUTCOME_UNKNOWN` 要等待数据库恢复并重新核对库存、日志和节点状态。出现恢复冲突，保留日志、节点备份和标记，暂停人工切换。详见[存储与恢复](storage.md#提交和故障处理)及[节点锁](node-operations.md#ssh-超时和节点上的配置锁)。

## 日志和监控

排障优先看 `docker compose ps` 与探针。在受限终端查看 `docker compose logs --tail=100 birdbox` 和 `docker compose logs --tail=100 db`，只转交经过脱敏的时间、请求 ID、错误码及恢复状态。

控制器将人工变更请求及失败结果异步写入 MySQL 审计表，目标保留最近 50,000 条。Agent 注册、心跳、轮询和结果回传不逐条写入。登录后用 `GET /api/audit/page` 按条件分页，默认 25 条，`nextBefore` 按原字符串传给下页 `before`。兼容接口 `GET /api/audit/events?limit=100` 可查最近 1 至 1000 条。

生产环境未设置 `BIRDBOX_METRICS_TOKEN` 时 `/metrics` 默认返回 **404**。启用后缺失或错误的 `Authorization: Bearer <令牌>` 返回 401。抓取器从密钥管理器读取令牌，禁止通过 URL 或命令行传递。除 HTTP 请求量、耗时和状态外，建议监控以下信号。

| 指标 | 关注点 |
| --- | --- |
| `birdbox_agent_tasks_active` | `pending`、`queued` 和 `awaiting_confirmation` 之间可能重叠，按状态分别观察 |
| `birdbox_agent_queue_bytes`、`birdbox_agent_waiting_polls` | 积压字节数与等待中的长轮询 |
| `birdbox_agent_task_events_total` | `timeout`、`failed`、`late_result`、`redelivery` 的增量 |
| `birdbox_audit_pending`、`birdbox_audit_errors_total` | 审计积压及 `storage`、`overload` 导致的写入失败或丢弃 |
| `birdbox_recovery_active` | 持续为 1 时核对数据库与待恢复节点，结合 `/api/health` 判断 |

## 备份

**采用停写备份。** 先冻结变更和外部数据库写入，等待部署结束、恢复状态为 `idle`，记录库存版本、会话数、镜像摘要、项目名与 SSH 公钥指纹。随后停止唯一控制器，确认已退出。内置 MySQL 只保留给备份连接，期间禁止其他写入和 DDL。仅看到 `deploymentLocked=false` 不能保证后续没有定时任务。

升级前的基线版本 `0.38.0-alpha.21` 仅检查 `/api/health`，确认 `status=ok`、`deploymentLocked=false` 且 `recovery=idle`。更早版本缺少恢复状态字段时，通过该版日志、数据库与节点实际状态确认没有待完成部署。

一个恢复点包括数据库、整个 `birdbox_data`、镜像及对应的部署配置。数据库含认证、Agent 凭据摘要、草稿、审计与恢复日志，数据卷含 SSH 身份和 `known_hosts`。另外保留覆盖文件、证书、代理与防火墙设置、镜像来源及节点现场。独立备份节点上的 BIRD 配置、Include、事务标记、Agent 环境与系统规则。控制器备份不能恢复节点上的文件。

### 内置数据库客户端

以下 Bash 函数供本节备份和后续恢复共用。在操作端的当前 Shell 定义一次。使用应用用户，在数据库容器内生成仅所有者可读的临时[客户端选项文件](https://dev.mysql.com/doc/refman/8.4/en/password-security-user.html)，结束时移除。不要启用命令跟踪。示例接受常用的十六进制和 Base64 密码。旧密码含其他字符时，保留旧密码，改由凭据管理器提供经正确转义的受保护选项文件。

```bash
birdbox_db_client() {
  docker compose exec -T db sh -c '
    set -eu
    umask 077
    case "$MYSQL_PASSWORD" in
      ""|*[!a-zA-Z0-9_+/=-]*) exit 2 ;;
    esac
    cfg=$(mktemp /dev/shm/birdbox.XXXXXX)
    cleanup_db() { rm -f -- "$cfg"; }
    trap cleanup_db EXIT
    printf "[client]\npassword=%s\n" "$MYSQL_PASSWORD" > "$cfg"
    case "$1" in
      dump)
        mysqldump --defaults-extra-file="$cfg" --user="$MYSQL_USER" \
          --single-transaction --no-tablespaces --set-gtid-purged=OFF \
          --skip-add-drop-table --skip-add-locks "$MYSQL_DATABASE" ;;
      tables)
        mysql --defaults-extra-file="$cfg" --user="$MYSQL_USER" -N -B \
          -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE()" \
          "$MYSQL_DATABASE" ;;
      rows)
        mysql --defaults-extra-file="$cfg" --user="$MYSQL_USER" -N -B \
          -e "SELECT COUNT(*) FROM birdbox_state" "$MYSQL_DATABASE" ;;
      import)
        mysql --defaults-extra-file="$cfg" --user="$MYSQL_USER" "$MYSQL_DATABASE" ;;
      *) exit 2 ;;
    esac
  ' sh "$1"
}
```

### 创建同批备份

示例适用于标准 Compose 和已初始化的数据库。将 `BACKUP_ROOT` 设为项目外部、仅备份管理员可访问的已加密绝对目录。确认备份空间充足，其他编排器不会自行拉起控制器。命令通过 [mysqldump](https://dev.mysql.com/doc/refman/8.4/en/mysqldump.html) 导出应用库，通过[一次性容器](https://docs.docker.com/reference/cli/docker/compose/run/)读取已停机控制器的数据卷。

```bash
(
  set -euo pipefail
  umask 077
  : "${BACKUP_ROOT:?}"
  [[ "$BACKUP_ROOT" = /* && -d "$BACKUP_ROOT" && ! -L "$BACKUP_ROOT" ]]
  docker compose config --quiet
  app=$(docker compose ps -q birdbox)
  db=$(docker compose ps -q db)
  test -n "$app"
  test -n "$db"
  point=$(mktemp -d "$BACKUP_ROOT/birdbox-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
  docker inspect --format '{{.Image}}' "$app" "$db" > "$point/image-ids"
  docker compose stop birdbox
  stopped=$(docker inspect --format '{{.State.Status}}:{{.State.ExitCode}}' "$app")
  test "$stopped" = exited:0
  rows=$(birdbox_db_client rows)
  test "$rows" -gt 0
  printf '%s\n' "$rows" > "$point/state-rows"
  birdbox_db_client dump > "$point/mysql.sql"
  test -s "$point/mysql.sql"
  docker compose run --rm -T --no-deps --pull never --entrypoint sh birdbox -c '
    set -eu
    cd /var/lib/birdbox
    test -s ssh/id_ed25519
    test -s ssh/id_ed25519.pub
    test -f ssh/known_hosts
    tar czf - .
  ' > "$point/data.tar.gz"
  tar tzf "$point/data.tar.gz" > /dev/null
  files=(.env docker-compose.yml)
  if test -f compose.build.yml; then files+=(compose.build.yml); fi
  cp -- "${files[@]}" "$point/"
  cd "$point"
  sha256sum -- mysql.sql data.tar.gz image-ids state-rows "${files[@]}" > SHA256SUMS
  sha256sum --check --strict --quiet SHA256SUMS
  printf '备份目录 %s\n' "$point"
)
```

仅在全部成功后，将受信任的校验清单独立保存，为同一恢复点补齐部署记录和镜像归档，并执行隔离恢复演练。镜像 ID 用于核对本机构建物，另存仓库清单摘要或可恢复的镜像副本。遇到非正常退出、空文件或校验错误时保留现场，禁止将该批标为可恢复。常规备份完成后可用 `docker compose start birdbox` 恢复原实例。准备升级时保持停机。

## 恢复

**恢复到全新项目与空卷，原环境保持停机。** 在隔离主机阻断到生产 SSH、Agent、IRR 等目标的通信，避免生产 Agent 回连演练环境。先保存故障现场。选用同一批且来源可信的备份，在项目外核验独立保管的清单。只解包自己核实过的归档，校验和本身不能证明来源。

### 检查新项目

使用独立工作目录和 Docker 上下文，按备份准备匹配的旧镜像、MySQL 版本和配置。数据库连接只能指向本次隔离的内置 `db`。检查覆盖文件未复用外部卷、宿主机目录或外部数据库。将新的项目名（例如 `birdbox-restore-20261226a`）写到工作副本的 `.env`，在操作 Shell 中导出相同的 `COMPOSE_PROJECT_NAME`，每次尝试使用不同名称。先按[选择镜像](#选择镜像)只准备镜像。使用已归档的私有镜像时核对 ID，无需重建。

以下 Bash 函数也用于旧 JSON 迁移。它只适配仓库默认命名规则。不要与其他人并发操作该项目。

```bash
birdbox_check_new_project() (
  set -euo pipefail
  : "${COMPOSE_PROJECT_NAME:?}"
  [[ "$COMPOSE_PROJECT_NAME" =~ ^birdbox-restore-[a-z0-9-]+$ ]]
  docker compose config --quiet
  ids=$(docker ps -aq --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")
  test -z "$ids"
  volumes=$(docker volume ls --format '{{.Name}}')
  networks=$(docker network ls --format '{{.Name}}')
  while IFS= read -r name; do
    case "$name" in
      "${COMPOSE_PROJECT_NAME}_birdbox_mysql"|"${COMPOSE_PROJECT_NAME}_birdbox_mysql_run"|"${COMPOSE_PROJECT_NAME}_birdbox_data"|"${COMPOSE_PROJECT_NAME}_default")
        exit 1 ;;
    esac
  done <<< "$volumes"$'\n'"$networks"
)
```

### 恢复卷和数据库

在当前 Shell 中定义上述两个函数，设置 `RESTORE_POINT` 为已验证备份目录的绝对路径。只启动目标数据库，保持控制器关闭。下列步骤对数据卷和数据库分别检查是否为空，导入后核对状态行数。

```bash
(
  set -euo pipefail
  umask 077
  : "${RESTORE_POINT:?}"
  [[ "$RESTORE_POINT" = /* && -d "$RESTORE_POINT" && ! -L "$RESTORE_POINT" ]]
  (cd "$RESTORE_POINT" && sha256sum --check --strict --quiet SHA256SUMS)
  test -s "$RESTORE_POINT/mysql.sql"
  tar tzf "$RESTORE_POINT/data.tar.gz" > /dev/null
  birdbox_check_new_project
  docker compose run --rm -T --no-deps --pull never --entrypoint sh birdbox -c '
    set -eu
    cd /var/lib/birdbox
    entries=$(ls -A .)
    test -z "$entries"
    test -w .
    tar xzf -
    test -s ssh/id_ed25519
    test -s ssh/id_ed25519.pub
    test -f ssh/known_hosts
  ' < "$RESTORE_POINT/data.tar.gz"
  docker compose up -d --pull never --wait --wait-timeout 180 db
  count=$(birdbox_db_client tables)
  test "$count" = 0
  birdbox_db_client import < "$RESTORE_POINT/mysql.sql"
  rows=$(birdbox_db_client rows)
  test "$rows" = "$(cat "$RESTORE_POINT/state-rows")"
)
```

任何一步失败都**不要启动控制器，不要清空、覆盖或直接重试已写入的目标卷**。先排查来源、认证、权限和空间，保留失败现场，另选全新项目重做。检查导入错误时注意保护可能含数据的报错。

成功后按[只读核对步骤](storage.md#升级和核验)比对迁移版本、库存、会话和恢复方向，核验 SSH 公钥指纹、私钥与 `known_hosts`。有受管 SSH 目标或待恢复的 SSH 目标时，缺少原身份或对应主机记录会阻止启动。SSH 目录权限为 `0700`，私钥和 `known_hosts` 为 `0600`，公钥为 `0644`，文件应由控制器持有且不得是符号链接或多重硬链接。

核对通过后，仍在隔离环境中执行 `docker compose up -d --no-deps --no-build --pull never birdbox`。检查该版本支持的探针、管理员登录、审计、草稿和路由配置。存在待恢复部署时，隔离状态下可能无法完成恢复。先核对日志、节点上的文件与实际状态，再安排唯一控制器接通目标完成恢复。评估备份之后的改密、会话撤销和 Agent 凭据轮换，必要时重新作废旧凭据。确认 `recovery=idle` 后才放行变更。

## 升级和回滚

使用 0.40 的[BIRD 运维工作区](bird-operations.md)时，请同步规划 Agent 升级。先验证一台测试设备的运行协议、文件核对与服务绑定，再扩大范围。使用原生配置后，旧控制器可能无法读取库存。回退前排空部署与离线修复，使用控制器和数据匹配的完整备份。

### 在原项目建立恢复点

阅读[数据兼容说明](data-compatibility.md)，先在隔离副本演练升级、重启和恢复。以下步骤适用于仓库默认的两个持久数据卷和内置 MySQL。使用自定义卷、额外挂载或外部数据库时，先按实际部署调整备份和卷名检查，并在演练中确认映射正确。

锁定变更窗口，在**旧目录、原 Docker 上下文和原 Compose 参数**下，先[查询运行中容器](https://docs.docker.com/reference/cli/docker/compose/ps/)。按顺序记录控制器与数据库的完整容器 ID、[项目标签](https://docs.docker.com/reference/compose-file/container-spec/#labels)中的项目名、镜像 ID 和卷名。

```bash
docker inspect --format '{{.Id}} {{index .Config.Labels "com.docker.compose.project"}} {{.Image}}{{range .Mounts}}{{if eq .Type "volume"}} {{.Destination}}={{.Name}}{{end}}{{end}}' \
  "$(docker compose ps -q birdbox)" "$(docker compose ps -q db)"
```

两个服务应各有一个容器且属于同一项目。完成[同批备份](#备份)，保留旧镜像及配置。确认旧控制器正常退出并保持停机，数据库继续运行。不要在新目录执行首次部署或初始化。

### 固定项目名和镜像来源

在目标版本的独立目录使用原 `.env` 的受保护副本，权限保持 `0600`。保留数据库名、用户、密码及现有入口设置，对照新版 `.env.example` 补齐缺项。**旧版 `.env` 可能没有 `COMPOSE_FILE`。** 仅加载 `docker-compose.yml` 时，`birdbox` 没有构建配置，`docker compose build birdbox` 可能跳过构建。

本地源码构建可使用以下设置。将 `birdbox-prod` 改成刚记录的项目名，选择从未使用过的本地标签。每个键只保留一行。

```dotenv
COMPOSE_PROJECT_NAME=birdbox-prod
COMPOSE_FILE=docker-compose.yml:compose.build.yml
BIRDBOX_LOCAL_TAG=0.40.0-alpha.1-local2
```

升级到已发布镜像时同样固定原项目名，改用 `COMPOSE_FILE=docker-compose.yml` 和已核实的 `BIRDBOX_IMAGE_TAG`。检查 Shell 变量、`-p` 与 `-f` 参数没有覆盖所选配置。始终使用同一 Docker 上下文，不要用 `source .env` 导入配置。

### 核对数据库挂载并替换控制器

从未共享 Socket 的旧版升级时，需在停机窗口内使用新 Compose 文件重建数据库容器，沿用原数据库镜像和数据卷。先核实数据库镜像一致，版本不同时单独演练数据库升级。保持原项目名。只替换旧控制器镜像可能在首次认证或 MySQL 重启后遇到 `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`。

在当前 Bash 中把 `OLD_APP_ID`、`OLD_DB_ID` 分别设为刚记录的完整容器 ID。按预定目标设置 `EXPECTED_IMAGE`，上述本地示例使用 `EXPECTED_IMAGE=birdbox-local:0.40.0-alpha.1-local2`，已发布版填入完整的 `pmman/birdbox:版本标签@sha256:清单摘要`。不要从检查命令的结果反填预期值。

以下命令先确认原容器、卷和目标镜像名，再[按需更新数据库挂载和控制器](https://docs.docker.com/reference/cli/docker/compose/up/)。保留[目标镜像 ID](https://docs.docker.com/reference/cli/docker/image/inspect/)和[运行中容器的 ID 与镜像 ID](https://docs.docker.com/reference/cli/docker/inspect/)，用容器的 `.Image` 核对本地镜像的 `.Id`。

```bash
(
  set -euo pipefail
  : "${OLD_APP_ID:?}" "${OLD_DB_ID:?}" "${EXPECTED_IMAGE:?}"
  docker compose config --quiet
  images=$(docker compose config --images)
  printf '%s\n' "$images"
  grep -Fxq -- "$EXPECTED_IMAGE" <<< "$images"
  app=$(docker compose ps --all -q birdbox)
  db=$(docker compose ps -q db)
  test "$(docker inspect --format '{{.Id}}' "$app")" = "$OLD_APP_ID"
  test "$(docker inspect --format '{{.Id}}' "$db")" = "$OLD_DB_ID"
  test "$(docker inspect --format '{{.State.Status}}:{{.State.ExitCode}}' "$app")" = exited:0
  test "$(docker inspect --format '{{.State.Health.Status}}' "$db")" = healthy
  project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$app")
  test -n "$project"
  volume='{{range .Mounts}}{{if or (eq .Destination "/var/lib/mysql") (eq .Destination "/var/lib/birdbox")}}{{.Destination}}={{.Name}}{{end}}{{end}}'
  socket='{{range .Mounts}}{{if eq .Destination "/var/run/mysqld"}}{{.Name}}{{end}}{{end}}'
  test "$(docker inspect --format "$volume" "$app")" = "/var/lib/birdbox=${project}_birdbox_data"
  test "$(docker inspect --format "$volume" "$db")" = "/var/lib/mysql=${project}_birdbox_mysql"
  case "$EXPECTED_IMAGE" in
    birdbox-local:*) docker compose build birdbox ;;
    pmman/birdbox:*@sha256:*) docker compose pull birdbox ;;
    *) exit 1 ;;
  esac
  image_id=$(docker image inspect --format '{{.Id}}' "$EXPECTED_IMAGE")
  test -n "$image_id"
  printf '目标镜像 ID %s\n' "$image_id"
  if test -z "$(docker inspect --format "$socket" "$db")"; then
    db_image=$(docker compose config --images db)
    test "$(docker image inspect --format '{{.Id}}' "$db_image")" = "$(docker inspect --format '{{.Image}}' "$db")"
    docker compose up -d --no-deps --no-build --pull never --wait --wait-timeout 180 db
    db=$(docker compose ps -q db)
  fi
  test "$(docker inspect --format "$socket" "$db")" = "${project}_birdbox_mysql_run"
  test "$(docker inspect --format "$volume" "$db")" = "/var/lib/mysql=${project}_birdbox_mysql"
  docker compose up -d --no-deps --no-build --pull never --wait --wait-timeout 180 birdbox
  running=$(docker compose ps -q birdbox)
  docker inspect --format '控制器 ID {{.Id}} 使用镜像 ID {{.Image}}' "$running"
  test "$(docker inspect --format '{{.Image}}' "$running")" = "$image_id"
  test "$(docker inspect --format "$volume" "$running")" = "/var/lib/birdbox=${project}_birdbox_data"
  test "$(docker compose ps -q db)" = "$db"
)
```

检查失败时保持变更冻结，先核对实际容器、镜像和卷。通过后按新版探针检查 `/api/health` 与 `/api/ready`，核对恢复日志、库存版本、会话数与 SSH 指纹。确认 `recovery=idle` 并检查重启不会重复迁移，按节点分批核验实际状态。控制器更新不会自动替换已安装的 Agent。

### 回滚

如需回退，停止新版本并保全现场。先用能识别当前日志的版本处理未完成部署。将升级前的数据库、控制器卷和配置一起[恢复](#恢复)给匹配的旧镜像。**回到基线版本时仅请求 `/api/health`，该版本没有 `/api/ready`。** 逐项核对升级后已下发的路由和凭据变化，再切换入口。仅改镜像标签无法撤销库内迁移和节点变更。`inventory_before_v31_rN` 仅含旧库存，不足以恢复整个系统。

停机时先排空控制器，再停止数据库。不要使用 `docker compose down -v`、手工删除恢复日志或强行改低数据库版本。

## 从旧 JSON 安装迁移

仅用于原来以 `data/inventory.json` 为权威库存、尚未使用 MySQL 的安装。已使用 MySQL 时按[恢复](#恢复)处理。数据库没有库存行时才读取旧文件。`auth.json` 按一次性标记导入，旧文件中的登录会话失效。更早的 `session.json` 和种子节点需另行按[兼容说明](data-compatibility.md)核对，不要用缺少库存的目录触发全新初始化。

1. 停止旧控制器及所有写入者。离线备份旧数据、SSH 身份、节点现场和配置，核实旧库存、管理员账户及使用过的主机身份。`transport: "local"` 节点应先在支持本机 BIRD 的旧环境完成独立节点迁移。
2. 按[检查新项目](#检查新项目)准备独立隔离环境、全新项目和对应的 Bash 函数。配置安全的初始化令牌，确认没有既有数据库或外部卷。只准备镜像，保持两个服务均未启动。
3. 将 `LEGACY_DATA` 设为只读备份中 `data` 目录的绝对路径。以下示例默认已有管理员和 SSH 身份。只有确知旧系统从未设置管理员，才把 `auth_mode` 设为 `absent`。只有确知从无 SSH 身份、受管 SSH 节点及相关恢复目标，才把 `ssh_mode` 设为 `absent`。缺文件或无法确定来源时应先找回备份。

```bash
(
  set -euo pipefail
  umask 077
  : "${LEGACY_DATA:?}"
  [[ "$LEGACY_DATA" = /* && -d "$LEGACY_DATA" && ! -L "$LEGACY_DATA" ]]
  auth_mode=required
  ssh_mode=required
  files=(inventory.json)
  case "$auth_mode" in
    required) files+=(auth.json) ;;
    absent) [[ ! -e "$LEGACY_DATA/auth.json" && ! -L "$LEGACY_DATA/auth.json" ]] ;;
    *) exit 2 ;;
  esac
  case "$ssh_mode" in
    required)
      [[ -d "$LEGACY_DATA/ssh" && ! -L "$LEGACY_DATA/ssh" ]]
      files+=(ssh/id_ed25519 ssh/id_ed25519.pub ssh/known_hosts) ;;
    absent) [[ ! -e "$LEGACY_DATA/ssh" && ! -L "$LEGACY_DATA/ssh" ]] ;;
    *) exit 2 ;;
  esac
  for name in "${files[@]}"; do
    src="$LEGACY_DATA/$name"
    [[ -f "$src" && -r "$src" && ! -L "$src" ]]
    test "$(stat -c %h -- "$src")" = 1
    if [[ "$name" != ssh/known_hosts ]]; then test -s "$src"; fi
  done
  birdbox_check_new_project
  tar -C "$LEGACY_DATA" -cf - -- "${files[@]}" |
    docker compose run --rm -T --no-deps --pull never --entrypoint sh birdbox -c '
      set -eu
      umask 077
      cd /var/lib/birdbox
      entries=$(ls -A .)
      test -z "$entries"
      test -w .
      tar xf -
      for name do
        test -f "$name"
        test ! -L "$name"
        if [ "$name" != ssh/known_hosts ]; then test -s "$name"; fi
        chmod 0600 "$name"
      done
      if [ -d ssh ]; then
        chmod 0700 ssh
        chmod 0644 ssh/id_ed25519.pub
      fi
    ' sh "${files[@]}"
)
```

**任何错误都必须停止，不能执行启动命令。** 上例只允许指定文件进入空卷，按容器默认用户写入。`known_hosts` 仅在没有受管 SSH 目标时可以为空。若旧安装有非默认路径或只剩私钥，请先由管理员在受保护的副本中核实和整理原身份，避免生成替代密钥。

复制成功后，手动复核目标文件与原件的一致性，再单独启动本项目的 `db` 并等待其健康。用[数据库客户端](#内置数据库客户端)执行 `birdbox_db_client tables`，仅在明确返回 `0` 后才按[启动和准入](#启动和准入)首次启动控制器。导入失败时保留源文件、目标卷和数据库，停止目标控制器并排查。核对库存版本、数量、管理员登录和主机指纹，通过恢复与灰度验收再切换。

## 删除节点

优先使用正常删除，先核对依赖、配置清理与部署结果。仅在节点无法清理且已制定人工收尾计划时选择强制移除。离线移除后节点上的旧配置、规则、Agent 服务、SSH 公钥及主配置中的 Include 仍可能生效。主机恢复或重新投入使用前，按[节点退役说明](node-operations.md#选择接入操作)完成核对与清理。
