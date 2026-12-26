# Docker Hub 发布流程

本页供发布维护者使用。当前源码版本 `0.39.0-alpha.1` 尚未发布。验证这份源码可用下文的 `--verify-only`。长期运行私有构建请按[部署流程](docker-deployment.md#选择镜像)使用 `compose.build.yml`。使用 Docker Hub 的环境应选择已发布、已验证的版本和摘要。

## 发布约定

- `package.json` 的 `version` 决定版本标签。同步更新 `Dockerfile` 的 `BIRDBOX_VERSION` 默认值、变更日志和交付记录。脚本拒绝非法标签及 `latest` 作为版本号。
- 默认目标为 `pmman/birdbox:<version>`，**预发布和正式发布都会更新 `latest`**。如本次不应移动该标签，停在本地验证阶段。
- 版本标签按不可变处理。修复时递增版本。发布时发现同名版本，或无法确认仓库中该版本是否存在，脚本会中止。正式验收不要使用 `--overwrite-version`、`ALLOW_VERSION_OVERWRITE=1`、`--skip-tests` 或 `--skip-smoke`。

## 发布前检查

使用专用、可销毁的构建环境，隔离生产数据库、节点、凭据、代理配置和 Docker 上下文。要求工作树干净，包括未跟踪文件。检查被忽略的文件和构建上下文，避免把 `.env`、备份、SSH 身份、节点数据和下载链接放入构建目录。不要开启 Shell 命令跟踪。

1. 准备 Bash、Git、Node.js 24、npm、Go 1.26、支持 Go 竞态检测的编译工具链、curl、sha256sum、awk、grep、tr 及常用 Linux 工具。预装与锁文件匹配的 Playwright 浏览器及系统依赖。真实 BIRD 2、SSH 和进程测试限在获准的隔离测试环境进行。
2. 准备 Docker Engine、Compose v2 与 Buildx。构建机需要能运行 `linux/amd64` 冒烟镜像，正式构建还要支持 `linux/arm64`。确认构建与依赖源可达。脚本会创建或复用指定的 Buildx 构建器。
3. 清除继承的部署变量，使用空闲的本地端口，确保没有并发任务复用临时项目名或本地镜像标签。数据库集成测试仅可通过受保护的环境变量 `BIRDBOX_TEST_MYSQL_URL` 指向专用、可写且允许销毁的测试库。记录实际执行和跳过的用例。生产准入还要完成[逐项验收](production-readiness-checklist.md)。

## 本机镜像冒烟测试

从仓库根目录执行第一条命令核对版本、提交和目标。`--dry-run` 会检查 Git 状态，随后退出，不进行依赖安装、容器操作或仓库查询。第二条才进行本地发布验证。

```bash
./scripts/docker-release.sh --verify-only --dry-run
./scripts/docker-release.sh --verify-only
```

`--verify-only` 会加载本地镜像 `birdbox-verify:<version>`，跳过目标仓库的版本探测和发布。依赖安装、审计、拉取基础镜像和测试仍可能联网。脚本按以下顺序检查交付物。

1. 执行 `npm ci`、`npm audit --audit-level=moderate`、`npm run typecheck`、`npm test`。在 `agent/` 执行 `go vet ./...` 和 `go test -race -shuffle=on ./...`。随后执行 `npm run build` 与 `npm run test:e2e`。
2. 用 Buildx 构建并加载 amd64 镜像，核对 OCI 元数据和 10 个可执行 Agent 文件。
3. 在回环地址创建独立 Compose 项目。脚本为两个数据库密码与初始化令牌分别生成随机值，叠加临时镜像配置，禁止拉取同名控制器镜像，并用 `docker compose config --quiet` 校验。检测到已有同项目容器、数据卷或网络时中止。`.env.example` 的数据库密码为空，不能单独用它启动服务。
4. 等待两个容器均为 `healthy`。核对 `/api/health` 的 `ok`、`/api/ready` 的 `ready`、未登录且需要初始化令牌的认证状态、浏览器入口、匿名访问 Dashboard 返回 401，以及十种 Agent 下载文件与 SHA-256 摘要一致。
5. 脚本只清理本次创建的冒烟项目和临时文件。清理报错同样算失败。若强制中断，先比对运行记录、Docker 上下文、项目标签和卷名，确认为本次临时资源后再单独处理。不要复制固定项目名或对业务项目批量删卷。

| 环境变量 | 默认值与用途 |
| --- | --- |
| `RELEASE_BUILDER` | `birdbox-builder`，Buildx 构建器名称 |
| `RELEASE_SMOKE_PORT` | `33100`，宿主机回环端口 |
| `RELEASE_SMOKE_TIMEOUT` | `180`，等待健康状态的秒数 |
| `RELEASE_SMOKE_PROJECT` | 由版本及进程 ID 生成，建议保持自动分配 |
| `RELEASE_IMAGE` | 发布仓库默认为 `pmman/birdbox`。仅在明确授权的目标仓库使用 |

## 构建并推送多架构镜像

**以下操作会推送镜像并更新公开标签。** 仅在发布获批、目标仓库和版本已核对、隔离验收通过后进行。使用仅具所需写权限的发布凭据，通过凭据管理器或标准输入登录。避免在命令行、工单或日志中显示令牌。

```bash
./scripts/docker-release.sh
```

正式流程再次执行验证，生成 `linux/amd64` 和 `linux/arm64` 两种控制器镜像，携带 `--provenance=mode=max` 和 `--sbom=true`，先推送版本清单，再从该清单创建 `latest`。脚本核对两个标签的清单摘要相同，并检查两个目标平台。记录 Git 提交、版本、UTC 构建时间、清单摘要、各平台验收结果及回退方案。

版本推送后，更新 `latest` 或验收仍可能失败。先只读检查目标仓库中两个标签各自的摘要、平台及构建记录，暂停推广，保留现场。不要在不确定状态下覆盖已存在的版本。发布完成后仍需单独安排控制器与节点的升级窗口。

## Agent 构建与发布

`Dockerfile` 用 `BIRDBOX_VERSION` 对照包版本并写入 Agent 和镜像标签，`VCS_REF` 与 `BUILD_DATE` 记录源码提交和 UTC 构建时间。`agent-build` 在构建机上运行 Go 检查并交叉编译 Linux 文件，每个控制器平台都携带完整的 `/usr/local/lib/birdbox-agent/birdbox-agent-<arch>` 集合。

| 节点平台 | 下载参数 `arch` | 编译设置 |
| --- | --- | --- |
| x86_64 | `amd64` | `GOARCH=amd64` |
| AArch64 | `arm64` | `GOARCH=arm64` |
| ARMv7 | `arm` | `GOARCH=arm GOARM=7` |
| ARMv6 | `armv6` | `GOARCH=arm GOARM=6` |
| ARMv5 | `armv5` | `GOARCH=arm GOARM=5` |
| MIPS 大端、小端 | `mips`、`mipsle` | 对应 `GOARCH`，`GOMIPS=softfloat` |
| MIPS64 大端、小端 | `mips64`、`mips64le` | 对应 `GOARCH`，`GOMIPS64=softfloat` |
| RISC-V 64 | `riscv64` | `GOARCH=riscv64` |

节点可在注册前通过 HTTPS 访问以下接口。这里的 `latest` 由**正在运行的控制器镜像**决定。控制器升级后，现有 Agent 仍运行原版本。

```text
GET /api/agent/releases/latest/download?arch=<arch>
GET /api/agent/releases/latest/checksum?arch=<arch>
```

冒烟校验覆盖下载内容。各平台实际启动、BIRD 2 预检、systemd 或 OpenWrt procd 集成、升级失败恢复及旧节点兼容性还需在授权的隔离节点逐项验证。先灰度升级控制器，再分批安排[节点升级](node-operations.md)，保留原程序与配置。

## 发布后的检查与回滚

在干净环境使用已发布的 `版本标签@sha256:清单摘要` 验证首次初始化和旧数据升级。旧数据演练必须隔离真实节点和生产 Agent 回连。核对管理员登录、库存与草稿、SSH 身份、审计、恢复状态、Agent 版本、指标准入及 HTTP 探针。

上线前保留升级前的镜像、数据库、控制器卷和部署配置。出现回退需求时停止新版本并保留现场，按[同批备份恢复](docker-deployment.md#恢复)在全新隔离环境恢复匹配的旧版本。已下发的路由变更还需核对节点现场，确认恢复方向后再切换流量。
