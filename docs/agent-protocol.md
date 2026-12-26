# Birdbox Agent 通信与故障恢复

本页面向部署维护者和协议实现者。首次接入、安装和升级步骤见[节点安装指南](agent.md)。控制器与节点沿用协议版本 1。节点只主动发起请求，生产部署应使用 HTTPS。控制器的任务队列和注册状态保存在单进程内存中，同一个库存只运行一个控制器副本。

## 接口与认证

| 请求 | 传入内容 | 成功响应 |
| --- | --- | --- |
| `POST /api/agent/register` | 节点 ID、协议版本 1、Agent 版本、架构、平台、主机名及能力列表 | `ok`、`protocolVersion` 和 15 秒心跳间隔 |
| `POST /api/agent/tasks/poll` | `nodeId`、可选布尔值 `deliveryAck` | `task` 对象，空闲时返回 `null` |
| `POST /api/agent/heartbeat` | `nodeId`，按用途追加任务 ID 或投递 ID | 普通心跳返回 `ok`，查询取消状态增加 `cancelled`，确认投递增加 `accepted` |
| `POST /api/agent/tasks/:taskId/result` | `nodeId`、布尔值 `ok`、可选的 `stdout`、`stderr`、`code`、`result` 及协商的 `deliveryId` | `ok`，启用投递确认后增加 `accepted` |
| `GET /api/agent/releases/latest/download?arch=…` | 安装目标的架构 | 该架构的程序流 |
| `GET /api/agent/releases/latest/checksum?arch=…` | 同上 | SHA-256 十六进制摘要 |

POST 请求使用 UTF-8 JSON 对象和 `Authorization: Bearer <token>`。为兼容早期控制器，Go 端注册时也在请求体发送令牌。没有认证头的旧客户端仍可使用请求体令牌。认证头存在时以认证头为准。不要记录请求体、认证头、配置全文或安装 URL。控制器只保存凭据摘要。重新获取安装脚本会保留原凭据，轮换和撤销会使全部旧凭据失效。

节点、任务和投递 ID 为 1 至 128 个 ASCII 字母、数字、下划线或连字符。节点管理界面另有库存命名限制。能力列表最多 100 项，每项最多 128 个字符。标量类型错误或包含控制字符时返回 400。结果正文上限为 20 MiB。结果中的任务 ID 若存在，必须匹配 URL。响应不缓存。

## 安装交接

同一节点的凭据按签发顺序记录。生成重装脚本不会切断当前注册。更新凭据第一次成功注册时，控制器先持久化已激活的位置，再关闭旧轮询，以 `AGENT_REGISTRATION_CHANGED` 结束未投递和未确认的工作。部署切换和交接互斥。控制器重启后保留激活位置，节点仍需重新注册。

旧凭据不能再注册或领任务，返回 HTTP 409 和 `AGENT_REGISTRATION_REPLACED`。无任务心跳保留 `ok` 回执，但不刷新新实例的在线状态。已经接受的任务只能由接收它的凭据完成，重复回执也校验凭据。需回迁时请再次签发安装脚本。明确重置或删除节点会撤销整个凭据集合。详见[节点运维](node-operations.md#安装交接与凭据重置)。

## 投递确认

1. 新 Agent 在注册能力中加入 `task.delivery_ack`，并在每次轮询中发送 `deliveryAck: true`。只有两个信号都存在时，主控才为本次投递生成 `deliveryId`。旧 Agent 连接新控制器、新 Agent 连接旧控制器，都能继续执行原有任务。
2. 轮询返回 `taskId`、`nodeId`、`method`、`params`、`createdAt`、`deadlineAt` 以及可选的 `deliveryId`。Agent 校验身份和截止时间。存在投递 ID 时，执行前必须向心跳接口发送该节点、任务和投递的三个 ID。只有同时收到 `ok: true` 和 `accepted: true` 才能执行。
3. 主控收到重复确认会返回同一个决定。若轮询响应在代理层丢失，主控在 10 秒后回收未确认的投递。参数超过 1 MiB 时窗口为 40 秒。原任务截止时间始终优先。重投复用任务 ID，换用新投递 ID。旧响应、旧连接的关闭事件和旧投递的结果都不能接管新投递。
4. 一经确认，主控不再自动重发这项操作。Agent 使用同一投递 ID 上传结果。主控仅第一次完成调用方的请求。收到已完成任务的同一份回执重试时返回确认，收到取消、超时、错误归属或未确认的回执时返回 `accepted: false`。短期记录只保存标识和状态，完成与超时各最多 512 条，最长保留 10 分钟。队列指标不含凭据、参数和任务结果。
5. 旧客户端没有确认步骤。主控可在响应发送中断时重新排队。代理接受响应后又丢失内容时，旧客户端仍依赖原有超时和部署恢复机制。

确认机制无法保证跨主控重启的恰好一次执行。若主控已收到确认但 Agent 没收到任何成功应答，Agent 不执行任务，主控会等到任务截止。若 Agent 已切换配置但回执丢失，控制器按部署日志和节点的恢复记录处理。操作员应先核对部署状态和运行版本，避免盲目重新下发。

## 能力与并发

| 类型 | 方法 | 调度和取消 |
| --- | --- | --- |
| 只读 | `system.info`、`system.interfaces`、`network.ip_rules.inspect`、`bird.inspect`、`bird.access`、`bird.protocol`、`bird.routes`、`bird.ospf` | 可与另一任务重叠。每 3 秒携任务 ID 查询是否取消 |
| 校验与暂存 | `bird.validate`、`bird.stage` | 写候选文件，独占节点变更槽位。可通过心跳取消 |
| 变更 | `bird.apply`、`bird.rollback`、`bird.protocol_state`、`network.ip_rules`、`network.ip_rules.transaction`、`agent.self_upgrade` | 同节点串行。每 15 秒普通心跳，浏览器断开后继续执行到完成或截止 |
| 兼容 | `legacy.exec` | 仅用于显式开启兼容模式的旧部署。生产控制器与节点都需开启，默认关闭 |

主控对单节点最多保留 32 个任务，其中后台读取最多 8 个。每个节点最多同时挂起两个空闲轮询。单项参数最多 16 MiB，节点待处理参数合计最多 64 MiB，单个控制器最多 256 MiB。任务入队时固定参数快照。节点重新注册会关闭旧的空闲轮询，重新校验待投递任务的能力，取消尚未开始的旧架构升级。任务尚未投递到 Agent 时，变更任务优先于读请求。

Go Agent 保持一个长轮询，最多同时处理两个任务。轮询线程执行变更，已开始的读任务可以并行完成。主控轮询等待 25 秒，Agent 请求超时 40 秒，反向代理需为下载配置留出时间。普通事件间隔达到 45 秒时节点会显示离线。主控和节点需要保持系统时钟同步，`deadlineAt` 使用 UTC 绝对时间。

## 异常与恢复

| 现象 | 处理方式 |
| --- | --- |
| 401 `AGENT_AUTH_REQUIRED` | 核对凭据、代理认证头和撤销记录。Agent 退避后重新注册 |
| 409 `AGENT_REGISTRATION_REQUIRED` | 常见于主控重启。重新注册能力，继续轮询 |
| 409 `AGENT_PROTOCOL_MISMATCH` | 核对 Agent 与控制器是否都使用 v1 |
| 429 `AGENT_POLL_LIMIT` | 核对是否有多个进程同时持有同一节点身份，检查代理断连和连接积压 |
| `TASK_QUEUE_FULL` 或 `TASK_DEDUPED` | 从管理端 `GET /api/agent/status` 查看 `tasks.pending`、`queued`、`waitingPolls`、`pendingBytes`、`awaitingConfirmation`、`redeliveries` 和各方法计数 |
| `AGENT_TIMEOUT` | 比较主控截止时间、节点日志、代理延时和上传记录。迟到回执不改写已判定结果 |
| `AGENT_REGISTRATION_CHANGED` | 排队中的升级目标发生变化。重新确认当前架构和版本 |
| `OUTPUT_LIMIT` 或 `RESULT_TOO_LARGE` | 缩小查询范围。路由按页读取，流式跳过偏移之前的记录，OSPF 每个地址族预览最多 200 条 |

遇到短暂网络错误，Agent 保留注册状态，按 1、2、4、8、16、30 秒退避。成功轮询后重置。确认与结果上传各最多尝试三次，单次上限分别为 2.5 秒和 15 秒，始终受任务截止时间约束。限流和临时故障可通过 `Retry-After` 延后重试，最大延迟 30 秒。收到 SIGTERM 或 SIGINT 后停止取新任务，取消读取和下载，为正在切换的配置、回滚和规则变更保留最多 8 秒，并遵守原截止时间。

部署暂存写入配置与资源清单的指纹。带部署 ID 的应用只接受匹配的暂存记录或本次已开始切换的记录。应用前保存每个活动路径的类型和恢复摘要。普通文件的恢复记录保留所有者、组和权限，系统生成的版本链接还校验目标文件内容。旧版没有指纹或摘要的恢复记录仍按原格式校验。预检不会覆盖经活动软链接手工编辑的版本。版本与资源子目录不能重定向到符号链接。

暂存、应用和回滚共用活动路径上的[配置锁](node-operations.md#ssh-超时和节点上的配置锁)。`BIRD_TRANSACTION_BUSY` 表示无法独占该路径，控制器应保留结果不明的部署并重试恢复。重复应用先核对原始备份和当前内容。回滚尚未切换的暂存时，Agent 先原子写入已终止状态，再返回 `APPLY_NOT_STARTED`。已回滚或被新事务替代的 ID 不允许重新暂存或应用，节点保留最近 128 个被替代的 ID。

IPv4 源策略规则先读取系统现状，发现非受管规则占用优先级时拒绝写入。仅添加缺失项和移除过期或重复项。首次接管时，现有匹配规则作为失败恢复基线。变更前将清理范围和此前状态持久化，中断后按快照恢复。详情见[源策略路由](source-policy-routing.md)。

## 源策略规则事务

只有注册时明确声明 `network.ip_rules.transaction` 的 Agent 才会使用该方法。控制器在部署日志中固定协议，重连后继续校验能力。未声明该能力的旧节点仍使用 `network.ip_rules` 和逆向规则列表。旧协议无法区分节点上原有的匹配规则与本次新建的规则，首次接管前建议先升级 Agent。

事务请求包含 `deploymentId`、`direction`、`removeRules` 和 `rules`。前向操作使用 `forward`，回滚使用 `rollback`，两个列表和可选的 `useSavedRules` 在两个方向保持一致。Agent 在系统规则快照旁的 `.transaction` 文件中记录请求指纹和切换前状态，保留最近 128 个已结束或已替代的部署 ID。首次接管没有快照时，以实际匹配的规则为恢复基线。若后续库存提交失败，回滚会恢复这些规则，并撤销本次新增的启动恢复记录。

预检确认没有更改系统规则和启动快照时，Agent 以 `IP_RULES_NOT_STARTED` 拒绝本次写入。控制器记录这一事实，保留同节点的 BIRD 回滚，跳过规则撤销。对于超时、回执丢失或旧版 `IP_RULES_FAILED`，控制器仍尝试恢复，不能只凭诊断文本推断规则未变。

每个规则列表最多 4096 条。旧库存超限时，先把候选范围缩减到上限以内。支持事务的 Agent 可以使用 `useSavedRules` 和空的 `removeRules`，以本机有效且没有待恢复变更的持久化快照确定清理范围。没有有效快照时停止下发，请先核对目标节点和原快照。不要通过截断列表或清空快照跳过检查。
