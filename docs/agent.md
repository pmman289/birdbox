# Birdbox Agent

`birdbox-agent` 以 root 身份运行在受管节点上，主动向控制器发起 HTTPS 长轮询。Agent 无需监听管理端口。新节点从控制台按 Agent Include 模式接入。库存中的旧 SSH 节点可继续维护，在计划好的窗口切换管理方式。

## 新建 Agent 节点

1. 确认节点运行 BIRD 2，核对正在使用的主配置、控制 Socket、配置目录及其持久性。主配置需要活动的 `protocol device`。使用全局文件型 RPKI 时先准备各地址族所需的 ROA 文件。保存原配置和独立维护通道。
2. 让目标机能验证 `BIRDBOX_PUBLIC_URL` 的证书并访问该地址。使用真实 HTTPS 域名及必要的外部端口。地址可带路径前缀，不允许用户名、密码、查询、片段或通配监听地址。若有前缀，先验证代理能将引导与 Agent 请求路由到正确接口。主控生产模式默认拒绝用回环地址生成远端脚本。
3. 在“资源管理 → 受管节点 → 添加节点”选择 Linux 或 OpenWrt 预设，填写节点名称、IGP 地址、Router ID、默认端口、BIRD 主配置、生成配置和 Socket 路径。三条文件路径需互相独立，避开候选、版本、事务、资源、凭据及规则快照路径。OpenWrt 生成配置使用持久目录，例如 `/etc/birdbox/generated.conf`，安装脚本拒绝 `/var/` 和 `/tmp/`。
4. 点击“生成准备脚本”。核对目标节点、下载来源和文件路径后，在目标节点以 root 执行页面命令或完整脚本。命令使用 `curl` 或 `wget` 下载完整脚本，先用 `sh -n` 做语法检查。脚本需要 POSIX `sh`，校验 Agent 文件需 `sha256sum` 或 `openssl`。
5. 脚本检查 RPKI 文件、BIRD 主配置和 Socket，识别架构，下载对应程序并比对 SHA-256。已有生成文件会保留。需要添加 Include 时先备份主配置。BIRD 检查和重载通过后再替换程序、环境文件及 systemd 或 OpenWrt procd 服务。安装中断、清理与恢复见[节点操作](node-operations.md#安装顺序与故障处理)。
6. 等待 Agent 注册后点击“测试连接”。核对 BIRD 2、控制 Socket、Include 权限和包含全局资源的候选配置。测试通过后 5 分钟内保存。节点参数、库存或 Agent 注册改变后重新测试。保存时可能下发适用配置和系统规则。没有待下发内容时保留已有文件。

Include 应以独占行引用生成文件的实际绝对路径。保持主文件中的 device 协议和 Include 有效。声明被注释或删除后，Agent 会拒绝应用。独立实例还需隔离配置路径、控制 Socket 以及节点身份，防止混用。

## 凭据与重装

**完整脚本、下载链接、接入命令和环境文件均含敏感信息。** 脚本链接自签发起最多有效 15 分钟、最多下载 3 次，并发访问共用次数。重启、缓存淘汰或凭据撤销可能使链接提前失效。下载链接到期后，已安装凭据仍然有效。禁止记录完整 URL、凭据或脚本正文。

| 需求 | 操作与结果 |
| --- | --- |
| 重装或迁移已入库的 Agent | 在原节点点击“生成重新安装脚本”，沿用已保存的 ID 和路径。签发时保留原连接，新凭据注册后接管。迁移前停止旧主机的 Agent |
| 新服务启动失败 | 核对控制器实际注册状态。若新凭据已经激活，旧实例只能完成已接受的任务并重试回执。遇到 `AGENT_REGISTRATION_REPLACED` 时停止旧实例，回迁也需重新签发脚本 |
| 怀疑凭据泄露 | 编辑原节点，展开“重置 Agent 凭据”，输入节点 ID 并执行“撤销旧凭据并生成脚本”。旧连接和链接立即失效。响应丢失时先刷新并核查状态 |
| 重新同步 | 在目标机安装完成后重新测试连接并保存节点，核对生成文件及由 Agent 管理的规则。只改显示名称通常不会触发重新同步 |

一份凭据仅用于一台设备。控制器持久保存凭据摘要和接管状态。旧实例完成任务的权利不会因重启主控而变成重新注册权限。详细流程见[安装交接与凭据重置](node-operations.md#安装交接与凭据重置)。

## 安装归属

同一主机的安装程序和服务名是全局唯一的。安装器检查两处环境文件和已有服务，使用主机级安装锁。已有其他节点、身份不明确、环境文件或其目录为符号链接时停止。先核实原节点、备份并完成退役。旧版精简 OpenWrt 首次升级可能仍需通过系统服务手动重启。单节点升级会拒绝重复替换相同版本，确需重装时使用重装入口。

## 安全要求

- 默认使用 `/etc/birdbox/agent.env`，权限为 `0600`。如果 `/etc/birdbox` 归旧 SSH 用户所有或允许组及其他用户写入且没有旧环境文件，安装器保留原目录权限，改用 `/etc/birdbox-agent.env` 并提示实际位置。服务配置引用该文件。重装或迁移后检查原路径是否仍有旧凭据。
- HTTPS 地址生成的脚本写入 `BIRDBOX_AGENT_REQUIRE_HTTPS=true`，Agent 会拒绝明文主控及明文升级 URL。注册、轮询、回传仅支持保持请求方法的同源重定向。生产入口按管理网与节点来源限制访问，不要缓存脚本下载。
- 使用私有 CA 时，先让节点下载工具信任证书。将 CA PEM 置于受 root 保护的路径，在实际环境文件中设置 `BIRDBOX_CONTROLLER_CA_FILE=/etc/birdbox-controller-ca.pem`，随后重启 Agent。systemd 和 procd 都会传递此变量。重装会重写环境文件，须复核 CA 设置。
- 安装器为主配置、生成文件与 Socket 固定允许路径。保留 `BIRDBOX_AGENT_LEGACY_EXEC=disabled`，使用结构化 RPC。仅显式开启旧兼容模式才有 `legacy.exec` 能力，生产主控默认拒绝该方法。

## 旧 SSH 节点升级

**先确认部署模式。** SSH Include 节点可直接在编辑器的“升级为 Agent 管理”区域生成升级脚本。旧整文件 SSH 节点必须先在维护窗口暂停 SSH 下发，备份并拆分真实运行实例的主配置，保留 `router id` 和 `protocol device`，把受管部分移入原主文件路径追加 `.agent.conf` 的片段。完成 Include 检查、重载并确认邻居与路由无意外变化。不要把旧整文件接入另一套服务的主配置。完整操作及撤销步骤见[旧整文件节点迁移](node-operations.md#旧整文件节点迁移)。

核对主文件、片段和 Socket 后，在节点执行升级脚本，确认目标 Agent 注册，再点击“切换为 Agent”。控制器会检查运行实例、预检并同步配置。若有源地址出口映射，先核对本机规则和持久化脚本，优先使用支持规则事务的 Agent。切换成功后旧 SSH 安装链接失效，已有账户和公钥要在验证新通道后另行处理。

切换失败时保留节点及原身份，让 Agent 在线完成恢复。待日志清除，再根据实际库存决定重试或回迁。已拆分主文件的节点在还原整文件和启动设置前禁止旧 SSH 部署。`LEGACY_INSTANCE_MISMATCH` 提示实际实例路径或 Socket 不匹配，`AGENT_INCLUDE_REQUIRED` 提示当前 Agent 接入或部署需要可验证的 Include。旧整文件 Agent 的迁移也请参照上述维护流程。

## Agent RPC

注册、心跳、长轮询和结果回传使用 `POST /api/agent/register`、`POST /api/agent/heartbeat`、`POST /api/agent/tasks/poll` 和 `POST /api/agent/tasks/:taskId/result`。控制器与 Agent 都支持投递确认时，Agent 先携任务和投递 ID 确认再执行。已确认的变更不会因结果迟到而自动重发。

| 范围 | 方法和调度 |
| --- | --- |
| 只读 | `system.info`、`system.interfaces`、`bird.inspect`、`bird.access`、`bird.protocol`、`bird.routes`、`bird.ospf` 和 `network.ip_rules.inspect`。可与另一项工作并行 |
| 预检与暂存 | `bird.validate`、`bird.stage`。占用变更槽位，预检不会切换生效配置 |
| 应用与恢复 | `bird.apply`、`bird.rollback`、`bird.protocol_state`、`network.ip_rules.transaction`、`network.ip_rules` 和 `agent.self_upgrade`。同节点串行执行 |

控制器对每个节点最多保留 32 个未结束任务，其中后台查询最多 8 个。变更任务优先，已投递的查询不会被替换。Agent 保持一个长轮询，最多并行处理两个任务。读取、校验和暂存每 3 秒经心跳检查是否取消。应用、回滚、规则变更和升级采用 15 秒心跳，浏览器关闭后仍会继续执行至完成或截止。

收到 SIGTERM 或 SIGINT 后停止取新任务，取消读取与下载，已开始的配置切换、回滚和两种规则写入最多保留 8 秒，原截止时间仍生效。主控与目标机需保持时钟同步。确认、重投及兼容语义详见[Agent 协议](agent-protocol.md)。

## 系统规则和快照

Agent 仅管理与节点相关的 IPv4 源策略规则。首次接管前，核对现存的 Linux、OpenWrt 或旧 SSH 持久化规则，避免其他服务继续改写同一优先级。具备 `network.ip_rules.transaction` 能力时，控制器固定本次协议并发送部署 ID 和方向。旧节点仍可用 `network.ip_rules`，该协议使用逆向清单，首次接管前建议先升级。

- 启动恢复快照默认在 `/etc/birdbox/source-policy-rules.json`，受保护的备用路径为 `/etc/birdbox-source-policy-rules.json`。旁边同名追加 `.transaction` 的文件保存部署前状态和请求指纹。若存在，两者必须同批备份和迁移。不要删除只剩下的事务记录。
- 本地快照记录上次已提交的受管规则和待清理范围。Agent 启动时可以离线恢复，失败后每隔 30 秒重试。事务记录还可以在控制器库存提交失败时恢复第一次接管前已有的匹配规则。
- 每个 Agent 变更后的规则集最多 4096 条，包含去重后的目的地址例外。历史超限库存需一次缩减到限制以内，并由支持事务的 Agent 使用有效、没有待清理项的本机快照。缺失或不可信时保留现场，勿截断或伪造规则。具体步骤见[规则快照与整改](source-policy-routing.md#规则快照和事务恢复)。

## 升级 Agent

在受管节点编辑器的“Agent 版本”区域核对在线状态、运行版本和架构。只有在线节点才能点击“升级到当前版本”。以下下载与摘要接口来自当前运行的控制器，架构范围见[Agent 构建与发布](docker-release.md#agent-构建与发布)。

```text
GET /api/agent/releases/latest/download?arch=<arch>
GET /api/agent/releases/latest/checksum?arch=<arch>
```

1. 控制器确定架构、下载地址、SHA-256、目标路径和服务名。Agent 在安装目录内暂存文件，发布包上限 128 MiB。下载与替换受任务截止时间约束。
2. 校验完整摘要后，用最多 10 秒探测程序。已有程序通过硬链接备份为相邻的 `birdbox-agent.prev`，再原子替换。目录需要支持硬链接和目录同步。发生替换或同步错误时，先检查磁盘和实际运行版本。
3. **文件替换和运行版本分开核对。** 单节点 `POST /api/agent/nodes/:nodeId/upgrade` 返回 202 和 `stage: "replaced"` 时，仅确认程序文件已替换。Agent 收到控制器确认后才请求重启。`systemctl`、备用的 `service` 和最小化 OpenWrt 上缺少 `service` 时使用的 `/etc/init.d/birdbox-agent restart` 共用 30 秒上限。
4. 控制器等待最多 90 秒。只有原安装实例在替换后重新注册且实际版本匹配目标版本时，才计为成功。心跳、旧注册和更换凭据后的其他实例都无法确认本次升级。重新注册的版本不符时显示失败和实际版本。超时或身份改变时显示待核实，先核对服务日志、程序路径和实际运行版本，再决定是否重试。
5. 批量升级每批最多选择 100 个 Agent，跨页选择合计计数。控制器依次处理，跳过离线、已运行目标版本或排队期间重新注册的节点。升级超时、重新注册版本不符或回执待核实时，暂停后续下发，剩余节点标为跳过。关闭窗口后后台任务继续。重新选择同一组节点可查看最近批次。连接中断、提交冲突或进度查询暂停时，点「刷新状态」核对节点版本，避免把旧批次当成本次结果。

`GET /api/agent/status` 的 `upgrade` 返回最近一次单节点升级，`GET /api/agent/upgrades/batch` 的 `job` 返回最近一批。`verifying` 表示文件已替换，等待核验。批次 `completed` 只表示流程已结束，请分别查看每个节点的 `success`、`failed`、`unconfirmed` 和 `skipped`。页面暂停自动查询后仍可手动刷新。

控制器在 `birdbox_state` 的 `agent_upgrade_status` 行保存最近一次单节点升级和最近一批的核验摘要。重启后，已收到文件替换回执且未超时的节点继续等待新注册。没有回执的在途下载标为待核实，尚未启动的节点跳过，控制器不会自动重发下载。记录无法读取、格式不兼容或写入失败时，控制器暂停新升级。保留记录，检查存储和节点现场，修复后再重启并核对。

## 任务回传与故障诊断

- 短暂断连、网关错误或超时后，Agent 按 1 至 30 秒退避轮询。收到 401，或轮询返回 `409 AGENT_REGISTRATION_REQUIRED`、`409 AGENT_REGISTRATION_REPLACED` 时重新注册。持续提示实例已替换时，请核对是否已有另一份凭据接管，停止旧实例。
- 结果最多上传 3 次，单次最多等待 15 秒，共用任务截止时间。超时或取消的任务从队列移除。迟到结果不能覆盖已开始的恢复。出现 `AGENT_TIMEOUT` 时比对 Agent 任务完成时间、回传错误、代理日志与控制器恢复状态，避免重复提交。
- 管理端 `GET /api/agent/status` 提供版本、在线状态和排队统计。遇到 `TASK_QUEUE_FULL` 时查看待处理任务、等待轮询和积压字节。`/metrics` 的生产默认值为关闭，启用后可按[监控说明](docker-deployment.md#日志和监控)查看回执、超时和重投。
- `BIRD_TRANSACTION_BUSY` 或系统规则回执不明时，优先检查原部署日志、实际运行文件及快照。不要手工切换版本链接、清理事务记录或重复下发。
