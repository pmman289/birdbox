# Birdbox

Birdbox 是面向 **BIRD 2** 的多节点路由控制台。网络管理员可以在一个地方查看会话和路由，编辑 eBGP、iBGP、OSPF 和共享策略，核对每台节点的配置差异，再决定是否下发。

**当前源码为 `0.40.0-alpha.2`。** 内置 MySQL 改用共享 Unix Socket。从尚未使用共享 Socket 的旧版升级时，必须同步更新 Compose 文件和数据库容器挂载。要使用这个工作树，请按下文构建本地镜像。Compose 基础文件的 `pmman/birdbox:latest` 独立于当前源码。已有数据的环境先看[升级与回退](#升级与回退)。

![eBGP 工作区中的节点、Peer、会话配置和实时详情](docs/images/ebgp-overview.png)

| 工作区 | 常用任务 |
| --- | --- |
| eBGP 管理 | 按节点、地址、ASN 或会话状态定位 Peer，编辑双栈通道和进出口策略，查看协议、路由及路径 |
| iBGP 管理 | 编辑成员、邻接、反射器和双端差异，核对每端实际会话 |
| OSPF 管理 | 配置 v2/v3、区域、接口和虚链路，保存独立草稿，查看邻居、LSDB、路由及路径 |
| 资源管理 | 管理受管节点、外部 Peer、Define、Function、Filter、Static、Direct、Kernel、Pipe、RPKI 和源地址出口映射 |
| [BIRD 运维](docs/bird-operations.md) | 巡检所有运行协议，排查前缀，核验 ROA 和 ASPA，检查与重载服务，发布原生配置并按版本恢复 |
| 操作审计 | 用请求编号、操作人或结果追踪管理变更，区分预检失败、回滚和提交待清理 |

使用「BIRD 运维」前，请先核对[接入方式和权限](docs/bird-operations.md#接入方式和权限)。Agent 节点须升级到具备新运维能力的版本。准备停服前确认管理通道独立于被维护的路由。

[用户操作手册](docs/user-guide.md) · [协议工作流](docs/protocol-workflows.md) · [部署手册](docs/docker-deployment.md) · [开发规范](docs/development.md) · [全部文档](docs/README.md)

## 用这份源码新装

适用于独立的 Linux 环境、Bash、Docker Engine 24+、Compose v2 和 BuildKit。控制器按单实例运行，Compose 自带私网 MySQL 8.4。构建机需要能访问镜像、npm 和 Go 所用的依赖源。命令从当前工作树根目录执行。

1. 在没有现用 `.env` 的新目录创建私有配置。以下命令遇到既有文件或符号链接会退出。

   ```bash
   (
     set -euC
     umask 077
     test ! -e .env
     test ! -L .env
     cat .env.example > .env
   )
   ```

2. 编辑 `.env`。为 `MYSQL_PASSWORD`、`MYSQL_ROOT_PASSWORD` 和 `BIRDBOX_SETUP_TOKEN` 分别生成独立的高熵随机值。可分别使用 `openssl rand -hex 32`，不要将值写入 Git、截图或工单。再加入或替换下列设置，确保同名键只有一份，并检查当前 Shell 没有覆盖它们。

   ```dotenv
   COMPOSE_FILE=docker-compose.yml:compose.build.yml
   BIRDBOX_LOCAL_TAG=0.40.0-alpha.2-local1
   BIRDBOX_BIND_ADDRESS=127.0.0.1
   BIRDBOX_PORT=3000
   ```

3. 在全新、未使用旧卷的项目中校验、构建和启动。`config --quiet` 可避免在终端展开密码。为每个源码快照使用不同的本地标签。

   ```bash
   (
     set -eu
     docker compose config --quiet
     docker compose pull db
     docker compose build birdbox
     docker compose up -d --no-build --pull never
     docker compose ps
   )
   ```

4. 等待数据库和控制器就绪，查看 [健康探针](http://127.0.0.1:3000/api/health) 和 [就绪探针](http://127.0.0.1:3000/api/ready)。首次打开 [本地控制台](http://127.0.0.1:3000)，输入初始化令牌并设置管理员密码。此时还没有受管节点。

默认入口只供本机使用。接入其他机器前按[反向代理说明](docs/docker-deployment.md#https-反向代理)设置受限 HTTPS 入口和节点可访问的 `BIRDBOX_PUBLIC_URL`。代理信任范围仅填写控制器实际看到的代理 IP 或 CIDR。启用安全 Cookie，验证长轮询、安装文件下载和大请求的代理限额。远端 Agent 无法连接控制器的回环地址。

## 第一条变更

1. **接入实验节点。** 确认目标机 BIRD 2 已启动且控制套接字可用。先备份主配置。在「资源管理 → 受管节点 → 添加节点」填写名称、Router ID、IGP 地址，选对 Linux 或 OpenWrt 预设。生成准备脚本，审阅后由目标机管理员在目标节点上执行。脚本和临时下载地址包含接入凭据，按密钥管理。
2. **测试连接并保存。** Agent 从节点主动连接控制器。旧 SSH 节点可保留既有登录身份和主机指纹，按[节点接入与升级](docs/agent.md)单独迁移。控制器容器不提供本机路由服务。
3. **登记外部 Peer。** 在资源目录填写所属节点、远端地址、ASN 和端口。在「eBGP 管理」选中该节点和 Peer，填写协议名、本地地址与 ASN，选择通道和过滤策略。修改已有会话的远端参数会影响线上邻居。
4. **预检、确认、核对。** 检查节点、会话名、差异和实际影响范围。确认应用后，分别核对保存的配置与运行状态。收到提交回执并不代表远端 BGP 已建立。共享资源可能影响多台节点，源地址规则还涉及 Linux 策略路由，详见[源地址出口映射](docs/source-policy-routing.md)。

![OSPF 域、拓扑、成员状态和节点配置](docs/images/ospf-domain.png)

新节点采用 Include 模式，由 Birdbox 维护生成配置和片段。部署按节点比较完整配置，由目标机原生解析器校验真实配置上下文。先记录恢复方向，再切换相关节点，最终在一个数据库事务中提交库存和恢复方向。控制器重启后会继续核对尚未结束的操作。

**提交中断时先查结果。** 不要根据网络超时、错误码或空响应重放变更。核对最新库存、操作审计和实际节点。`DEPLOYMENT_CLEANUP_PENDING` 表示库存已提交，仍需完成收尾。`/api/ready` 在恢复期间可能返回 503，此时必须允许 Agent 继续回连。

## 升级与回退

- **停写并保留原环境。** 确认 `/api/health` 显示 `recovery=idle` 和 `deploymentLocked=false`。按[同批备份步骤](docs/docker-deployment.md#备份)先记录原 Compose 项目、运行中的容器、挂载卷及镜像，再停旧控制器。成套保留数据库、控制器卷、SSH 私钥和主机指纹、节点配置与规则快照、旧镜像及部署设置。先在隔离项目中演练恢复。
- **升级一个控制器。** 对已有 MySQL 库，启动时执行有序迁移。数据库结构版本、库存格式 v31 和库存并发版本是三个独立概念。升级会校验旧格式，拒绝比本版更新的记录。旧 JSON 安装按[文件导入步骤](docs/docker-deployment.md#从旧-json-安装迁移)另行迁移。保留原文件。
- **放行或回退。** 先验收登录、节点清单、协议、草稿、审计和预检，再分批更新节点。回退需恢复匹配的数据库、卷、旧控制器和节点状态。禁止两个控制器同时接管同一批节点，避免使用 `down -v` 删除数据。详见[迁移兼容表](docs/data-compatibility.md)和[存储恢复说明](docs/storage.md)。

## 开发与验证

前端使用 Vue 3 和 Vite，控制器使用 Node.js 24、TypeScript 和 Fastify，节点 Agent 使用 Go。依赖锁定在 `package-lock.json`。开发测试和生产数据目录必须分离。准备 Node.js 24、npm、BIRD 2 原生解析器、Go 及 Chromium 后，可从下列入口验证源码。

```bash
npm ci
npm run typecheck
npm run build
npm run test:isolated
npx playwright install chromium
npm run test:e2e
npm run test:demo
npm run test:visual
```

`test:isolated` 拒绝大部分子进程并筛除独立程序和脚本场景，完整测试及环境要求见[开发规范](docs/development.md)。浏览器套件使用回环监听、临时库存和受控节点适配器。`test:demo` 会真实提交到每例独立的测试控制器。`docs:screenshots` 仅在手册项目所有断言通过后更新文档图片。截图中的路由器和数据是隔离演示样本。

[架构与数据边界](docs/architecture.md) · [可复现的性能对比](docs/performance.md) · [本次验证记录](.agent/TEST_REPORT.md) · [生产放行清单](docs/production-readiness-checklist.md)
