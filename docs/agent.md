# Birdbox Agent

Agent 是受管节点的主动连接模式。节点上的 `birdbox-agent` 以 root 身份运行，只向主控发起 HTTPS/HTTP 长轮询连接；主控不需要能够从公网 SSH 进入节点。现有 SSH 节点仍然完全兼容。

## 新建 Agent 节点

1. 在节点管理中点击“添加节点”，填写节点名称、Router ID、BIRD 主配置、生成配置和 Socket 路径。新建节点默认且只能使用 Agent；页面不再提供 SSH 新建选项。
2. 点击“生成准备脚本”，复制一键命令，在目标 Linux/OpenWrt 节点以 root 执行。命令先将脚本完整下载到临时文件，通过 `sh -n` 语法检查后执行。也可以手动复制完整脚本。两种方式都需要节点能访问主控，下载 Agent 并完成注册。
3. 脚本先检查全局 RPKI 文件、BIRD 主配置和 Socket，再按架构下载 Agent 并校验 SHA-256。已有生成配置会保留。需要添加 include 时会先备份主配置，检查或重载失败则恢复。通过 BIRD 检查和重载后才替换程序、环境文件和 systemd 或 OpenWrt procd 服务。
4. 等待 Agent 注册后点击“测试连接”。主控检查 BIRD 版本、运行状态、Include 访问权限以及包含全局资源的候选配置。
5. 检查通过后，在 5 分钟内保存节点。改动接入参数、Agent 重新注册或库存发生变化后，需要重新测试。主控只在受管配置有变化时下发文件，同时处理适用的系统路由规则。没有需要下发的配置时，原有文件保持不变。

重装或迁移已入库的节点时，在编辑器里重新生成安装脚本。生成脚本会保留旧连接，新凭据注册后旧凭据只能完成已接收的任务。如需回迁或撤销旧凭据，参见[安装交接与凭据重置](node-operations.md#安装交接与凭据重置)。完成安装后测试连接，再点击“保存节点”，会重新下发该节点的配置和 Agent 管理的系统路由规则。仅修改节点名称并保存不会触发重新同步。

主配置、生成配置和 Socket 需要使用独立的文件路径。请避开 Birdbox 的候选文件、回滚备份、事务记录及资源版本文件。应用前主配置中必须仍有活动的 `protocol device` 声明和指向生成文件的 `include`。任一声明被注释或移除后，Agent 会保留现有文件并返回错误。

主控生成脚本时使用 `BIRDBOX_PUBLIC_URL` 作为节点回连地址。生产环境必须把它设置为节点可达的主控 URL，不能使用监听地址 `0.0.0.0`。当该 URL 使用 `https://` 时，生成脚本会自动写入 `BIRDBOX_AGENT_REQUIRE_HTTPS=true`，Agent 会拒绝明文主控和明文升级地址。主控地址允许带路径前缀，不能包含用户名、密码、查询参数或片段。注册、轮询和结果回传只允许保留请求方法的同源重定向。

一键命令使用 `curl` 或 `wget` 配合 POSIX `sh`，兼容默认没有 `bash` 的 OpenWrt。脚本分发 URL 使用随机令牌，15 分钟后失效且最多下载 3 次；不要把 URL 发布到工单、聊天记录或日志中，失效后从页面重新生成即可。

默认环境文件是 `/etc/birdbox/agent.env`。如果 `/etc/birdbox` 是符号链接、归旧 SSH 用户所有，或允许组及其他用户写入，脚本会保留原目录权限，改用 `/etc/birdbox-agent.env` 并打印实际路径。服务启动配置会引用同一路径。

系统路由规则快照也会避开不受保护的目录。旧快照在原目录中无法安全读取时，Agent 保留文件，暂停相关规则的恢复和写入。请按[源策略路由的快照说明](source-policy-routing.md#linux-和-openwrt-操作)核对后处理。

## 旧 SSH 节点升级

编辑旧 SSH 节点，点击“生成 Agent 升级脚本”，在节点上执行脚本。脚本不会删除旧 SSH 配置。确认 Agent 在线后点击“切换为 Agent”，主控才会把后续预检、应用、回滚和状态采集切换为 Agent 通道。

切换失败时保留原 SSH 节点配置，重新执行升级脚本或从节点管理继续使用 SSH，不会影响已有 BIRD 会话。

## Agent RPC

Agent 使用以下主控接口：

- `POST /api/agent/register`
- `POST /api/agent/heartbeat`
- `POST /api/agent/tasks/poll`
- `POST /api/agent/tasks/:taskId/result`
- `GET /api/agent/releases/latest/download?arch=<arch>`
- `GET /api/agent/releases/latest/checksum?arch=<arch>`

结构化方法包括 `system.info`、`bird.inspect`、`bird.validate`、`bird.stage`、`bird.apply`、`bird.rollback`、`bird.protocol`、`bird.routes`、`network.ip_rules` 和 `agent.self_upgrade`。仅显式启用兼容模式时才提供 `legacy.exec`。

主控为每个节点最多保留 32 个未结束任务，其中后台查询最多 8 个。变更任务优先，已投递的查询不会被新请求替换。新版 Agent 保持一个长轮询，最多同时处理两个任务。读取和回传可以并行，配置切换、回滚、系统规则变更和升级仍串行执行。

读取、校验和暂存任务每 3 秒通过心跳询问主控是否还需要结果。浏览器取消预检后，主控立即清理该请求，Agent 收到取消信号后停止工作。应用、回滚和升级采用 15 秒心跳，继续执行到完成或任务截止。旧 Agent 仍可使用原心跳格式，升级后才能获得执行中的取消能力。

## 升级 Agent

在节点管理中编辑已接入的 Agent 节点，打开“Agent 版本”区域即可查看在线状态、当前版本和架构。点击“升级到当前版本”后，主控会按节点架构读取当前发布包的 SHA-256，并向 Agent 下发固定的控制器下载地址；Agent 在安装目录内下载到临时文件。发布包最大为 128 MiB，下载和升级全过程受任务截止时间约束。升级过程中 BIRD 配置和会话不会被改动。

Agent 校验完整摘要后，最多用 10 秒探测新程序能否启动。已有程序先通过硬链接备份为同目录的 `birdbox-agent.prev`，然后原子替换。摘要校验、探测或备份失败时保留当前版本。安装目录需要支持硬链接和目录同步。

升级按钮只对在线 Agent 开放。旧 SSH 节点应先按上一节生成并执行 Agent 升级脚本，再切换管理方式；已切换的 Agent 节点无需再次执行脚本即可从节点管理页面升级。

批量升级逐个执行，同一时刻只允许一个节点下载发布包。主控会提前跳过离线节点和已运行目标版本的节点。关闭窗口后任务在后台继续，重新选择同一批节点可查看进度。仅部分节点相同时，页面不会把旧任务当作本次选择。任务被替换后，旧窗口停止跟踪。

Agent 先回传升级结果，再重启自身服务。`systemctl` 和备用的 `service` 命令共用 30 秒时限。重启失败时旧进程会重新注册，需检查节点日志和实际运行版本。重启期间，主控等待该节点重新注册后再下发任务。已排队的升级如遇 Agent 重新注册，需要按最新架构和版本重新发起。

## 任务回传与故障诊断

- 遇到连接重置、代理 `520` 或超时，Agent 保留注册状态，按 1 到 30 秒的退避间隔重试轮询。收到 `401` 或主控重启后的 `409 AGENT_REGISTRATION_REQUIRED` 时重新注册并报告能力。
- 任务结果最多上传三次，每次最多等待 15 秒，执行和上传共用主控下发的截止时间。
- 主控判超时后会在短期 tombstone 中保留任务 ID；迟到结果只作为幂等确认记录，不重新执行任务，也不覆盖已开始的回滚。
- 同一节点已有互斥操作时，接口可返回 `TASK_BUSY`。遇到 `TASK_QUEUE_FULL` 时先检查节点是否在线和积压任务数。超时或取消的任务会从队列移除。
- `GET /api/agent/status` 返回在线 Agent、版本分布、pending/queued 数量和任务生命周期计数；`/metrics` 增加 `birdbox_agent_tasks_active`、`birdbox_agent_task_events_total`。
- 如果日志持续出现 `AGENT_TIMEOUT`，先区分执行超时和回传超时：检查 Agent 的 `agent task finished` 时间、`result delivery failed`、公网入口 `520/522` 和残余 pending 数量，再决定是否升级 Agent 或调整网络入口。

## 安全要求

- Agent token 只在生成脚本和创建响应中显示一次，库存接口不返回明文 token。
- Agent 以 root 运行。环境文件权限为 `0600`，服务文件只引用环境文件路径，不包含明文凭据。
- 生产环境建议使用 HTTPS，并限制主控发布二进制的下载地址。
- 使用私有 CA 时，先让下载工具信任主控证书。将 CA PEM 文件放到受 root 保护的路径，在实际使用的环境文件中增加 `BIRDBOX_CONTROLLER_CA_FILE=/etc/birdbox-controller-ca.pem`，然后重启 `birdbox-agent`。重装会重新生成环境文件，需再次核对该设置。systemd 和 procd 都会传递此变量。不要关闭证书校验。
- 旧 SSH 节点保持 SSH 管理时，不需要安装 Agent；两种模式可以在同一套 Birdbox 库存中并存。
