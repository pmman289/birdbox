# Birdbox Agent 通信与故障恢复

控制器和 Agent 使用协议版本 1，新增功能通过注册能力协商。节点主动发起请求，生产部署应使用 HTTPS。每份库存只运行一个控制器副本。注册状态、任务队列和短期回执保留在内存中，凭据摘要、激活顺序、最近一次单节点与批量升级核验摘要和部署恢复记录持久化到 MySQL。安装步骤见 [Agent 指南](agent.md)，接入、换机和运维回执见[节点运维](node-operations.md)。

## 接口与认证

| 请求 | 传入内容 | 成功响应 |
| --- | --- | --- |
| `POST /api/agent/register` | `nodeId`、`protocolVersion: 1`，可附 `agentVersion`、`architecture`、`platform`、`hostname` 和 `capabilities` | `ok: true`、`protocolVersion: 1`、`heartbeatIntervalSeconds: 15` |
| `POST /api/agent/tasks/poll` | `nodeId`、可选布尔值 `deliveryAck` | `{ "task": { … } }`，空闲时必须返回 `{ "task": null }` |
| `POST /api/agent/heartbeat` | `nodeId`，按用途追加任务 ID 或投递 ID | 普通心跳返回 `ok`，查询取消状态增加 `cancelled`，确认投递增加 `accepted` |
| `POST /api/agent/tasks/:taskId/result` | `nodeId`、布尔值 `ok`、可选的 `stdout`、`stderr`、`code`、`result` 及协商的 `deliveryId` | `ok`，启用投递确认后增加 `accepted` |
| `GET /api/agent/releases/latest/download?arch=…` | 安装目标的架构 | 该架构的程序流 |
| `GET /api/agent/releases/latest/checksum?arch=…` | 同上 | SHA-256 十六进制摘要 |

Agent 的 POST 请求使用 UTF-8 JSON 对象和 `Authorization: Bearer <token>`。为兼容早期控制器，Go 端注册时也在请求体发送 `token`。控制器只在没有认证头时读取请求体中的令牌，格式错误的头会导致认证失败。Go 端仅跟随保持原请求方法、协议、主机和端口的 RPC 重定向。公开发布包下载使用独立客户端，不携带节点令牌。安装脚本在控制器的短期内存缓存中含有明文凭据，数据库只存摘要。不要记录请求体、认证头、配置全文或安装 URL。

节点、任务和投递 ID 为 1 至 128 个 ASCII 字母、数字、下划线或连字符。节点管理界面另有库存命名限制。版本、架构和平台各最多 80 个字符，主机名最多 255 个字符，能力列表最多 100 项，每项 1 至 128 个字符。注册元数据不得含控制字符。结果中的 `taskId` 若存在，必须匹配 URL。`code` 可用安全整数或最多 128 个字符的无控制字符字符串。`stdout` 和 `stderr` 为字符串，允许换行，缺省为空串。请求字段不合规返回 400，RPC 响应带 `Cache-Control: no-store`。

## 安装交接

同一节点的凭据按签发顺序记录。生成重装脚本不会切断当前注册。更新凭据第一次成功注册时，控制器先持久化已激活的位置，再关闭旧轮询，以 `AGENT_REGISTRATION_CHANGED` 结束未投递和未确认的工作。部署切换和交接互斥。控制器重启后保留激活位置，节点仍需重新注册。

早于当前激活位置的凭据不能再注册、领任务或下载对应安装脚本。尝试注册或在新实例在线时轮询会收到 HTTP 409 和 `AGENT_REGISTRATION_REPLACED`。无任务心跳保留 `ok` 回执，但不刷新新实例的在线状态。已确认的任务仍由原凭据完成，重复回执也校验凭据。相同凭据重新注册时，主控回收尚未确认的投递，按新能力校验队列，并取消尚未投递的升级。

明确重置凭据或已提交的节点删除会阻止全部旧凭据继续使用，连同在途任务一起断开，此时不会保留收尾权限。若凭据写入结果不明且暂时无法回读，控制器暂停该节点的凭据认证，注册时重新核对持久化记录。详见[安装交接与凭据重置](node-operations.md#安装交接与凭据重置)。

## 投递确认

1. 新 Agent 在注册能力中加入 `task.delivery_ack`，并在每次轮询中发送 `deliveryAck: true`。只有两个信号都存在时，主控才为本次投递生成 `deliveryId`。旧 Agent 连接新控制器、新 Agent 连接旧控制器，都能继续执行原有任务。
2. 轮询返回 `taskId`、`nodeId`、`method`、`params`、`createdAt`、`deadlineAt` 以及可选的 `deliveryId`。Agent 校验身份和截止时间。存在投递 ID 时，执行前必须向心跳接口发送该节点、任务和投递的三个 ID。只有同时收到 `ok: true` 和 `accepted: true` 才能执行。
3. 主控收到重复确认会返回同一个决定。若轮询响应在代理层丢失，主控在 10 秒后回收未确认的投递。参数超过 1 MiB 时窗口为 40 秒。原任务截止时间始终优先。重投复用任务 ID，换用新投递 ID。旧响应、旧连接的关闭事件和旧投递的结果都不能接管新投递。
4. 一经确认，主控不再自动重发这项操作。Agent 使用同一投递 ID 上传结果。主控仅第一次完成调用方的请求。重复上传时按节点、凭据、任务和投递 ID 确认已收，忽略新内容。取消、超时、错误归属或未确认的投递返回 `accepted: false`。已完成记录和超时或取消记录各最多 512 条，确认窗口最长 10 分钟，只保存标识和状态。
5. 旧客户端没有确认步骤。主控可在响应发送中断时重新排队。代理接受响应后又丢失内容时，旧客户端仍依赖原有超时和部署恢复机制。

**分开判断任务结果与 HTTP 回执。** 上传请求中的 `ok` 表示任务本身是否成功。HTTP 回执中的 `ok: true` 表示主控已处理请求。启用投递确认后还要检查 `accepted`。任务失败也可以得到 `accepted: true`。收到 `accepted: false` 时停止重试，旧版没有投递 ID 时仅返回 `ok`。

确认机制无法保证跨主控重启的恰好一次执行。若主控已收到确认但 Agent 没收到任何成功应答，Agent 不执行任务，主控会等到任务截止。若 Agent 已切换配置但回执丢失，控制器按部署日志和节点的恢复记录处理。操作员应先核对部署状态和运行版本，避免盲目重新下发。

## 能力与并发

| 类型 | 方法 | 调度和取消 |
| --- | --- | --- |
| 只读 | `system.info`、`system.interfaces`、`network.ip_rules.inspect`、`bird.inspect`、`bird.access`、`bird.protocol`、`bird.routes`、`bird.ospf`、`bird.query`、`bird.compare` | 可与另一任务重叠。每 3 秒携任务 ID 查询是否取消 |
| 校验与暂存 | `bird.validate`、`bird.stage` | 写候选文件，独占节点变更槽位。可通过心跳取消 |
| 变更 | `bird.apply`、`bird.rollback`、`bird.protocol_state`、`bird.control`、`bird.repair`、`network.ip_rules`、`network.ip_rules.transaction`、`agent.self_upgrade` | 同节点串行。每 15 秒普通心跳，浏览器断开后继续执行到完成或截止 |
| 兼容 | `legacy.exec` | 仅用于显式开启兼容模式的旧部署。生产控制器与节点都需开启，默认关闭 |

`capabilities` 非空时，主控只投递其中声明且在允许列表中的方法。空列表或未提供列表按旧客户端处理。下列能力始终要求明确声明。

| 注册能力 | 启用条件 |
| --- | --- |
| `task.delivery_ack` | 本次轮询还需发送 `deliveryAck: true` |
| `task.large_payload` | 序列化后的参数超过 1,900,000 字节时必需 |
| `network.ip_rules.transaction` | 使用部署 ID 与本机快照恢复规则时必需 |
| `bird.query`、`bird.compare` | 按目录查询运行状态和日志，或比较受管文件。分别声明 |
| `bird.control`、`bird.repair` | 执行固定的运行变更或停机文件事务。分别声明 |

主控对单节点最多保留 32 个任务，其中后台读取最多 8 个。每个节点最多同时挂起两个空闲轮询。变更优先于尚未投递的读取。任务数量达到上限时，变更可让未投递的后台查询以 `TASK_PREEMPTED` 结束。任务入队时固定 JSON 参数快照。单项参数最多 16 MiB，节点待处理参数合计最多 64 MiB，单个控制器最多 256 MiB。

Go 端限制轮询响应为 24 MiB，其他 RPC 响应为 64 KiB。上传前分别将标准输出和错误输出限制在 6 MiB 和 1 MiB 内。结果编码成 JSON 后仍超过 20 MiB 时，Agent 改报 `RESULT_TOO_LARGE`。控制器对结果请求体的上限也是 20 MiB。

Go Agent 保持一个长轮询，最多同时处理两个任务。轮询线程执行变更，已开始的读任务可以并行完成。主控轮询等待 25 秒，Agent 轮询请求超时 40 秒，反向代理需为下载配置留出时间。当前实例 45 秒无活动即显示离线。主控任务默认超时 120 秒，可设为 250 毫秒至 10 分钟。`deadlineAt` 使用 UTC 绝对时间，排队、投递、执行和结果上传共用此期限。节点拒绝执行已过期或超过本机当前时间 11 分钟的任务，应保持双方时钟同步。

## BIRD 运维方法

四项方法均走现有 v1 任务通道，使用安装时绑定的路径。缺少注册能力时不使用 `legacy.exec` 代替。参数定义见[运行契约](../packages/contracts/src/bird-operations.ts)和[共享样本](../agent/testdata/bird_operations.json)。

- `bird.query` 接收 `op`、`args` 和节点路径。Agent 自行校验并重建命令，按需从流中选择路由页。查询不接收浏览器提交的命令文本。输出上限为 2 MiB，用户可按前缀缩小范围。
- `bird.compare` 接收 `expected` 列表，第一项 `main` 表示生成文件，后续仅允许受管资源相对名。返回文件状态和 Include 检查。`bind` 仅用于加载前核对，另回传主文件和受管文件的整体摘要，控制器不对页面公开该摘要。
- `bird.control` 对指定的真实协议、进程或绑定服务执行单项操作。控制器核对预检信息和即时状态，Agent 持有文件锁时再次核对待加载文件与配置状态。不允许任意服务名、文件路径或通配启停。
- `bird.repair` 的 `stage`、`apply`、`rollback` 用于已停止的 Include 实例。服务管理器和 Socket 必须同时满足停机条件。修复不重载、不启动服务、不删除资源文件，不变更 Linux 规则。执行阶段和部署标记保存在恢复记录中。

## 状态和升级回执

以下管理端接口使用管理员会话。节点令牌只用于 Agent 通信。

| 请求 | 返回值与判定 |
| --- | --- |
| `GET /api/agent/status` | `agents` 为各注册实例的状态，`targetVersion` 为当前控制器提供的目标版本，`versions` 为版本摘要，`tasks` 汇总当前控制器的队列和计数，`upgrade` 返回最近的单节点操作，`upgradeWarning` 提示存储异常 |
| `POST /api/agent/nodes/:nodeId/upgrade` | 主控根据注册架构生成升级参数。替换文件后返回 202 和 `stage: "replaced"`，等待同一安装实例重新注册。已是目标版本返回 409，任务失败返回 502 |
| `POST /api/agent/upgrades/batch` | `nodes` 提供 1 至 100 个带 `nodeId` 的对象，按 ID 去重并顺序处理。202 和 `job` 表示已受理 |
| `GET /api/agent/upgrades/batch` | `job` 为最近一次任务或 `null`。`completed` 表示队列已处理完，逐项查看 `success`、`failed`、`unconfirmed` 或 `skipped` |

单节点与批量升级互斥。批量升级跳过离线、已是目标版本或等待期间重新注册的节点。回执不明或替换后注册版本不符时，后续项一律跳过。下载任务最多 10 分钟，文件替换后另等 90 秒核对注册版本。Agent 在替换前检查下载大小、SHA-256 和程序探测结果。安装结果先回传，确认后再请求服务重启。若升级回执不明或重启失败，旧进程可能仍在运行。最终以重新注册的 `agentVersion` 和在线状态为准。

## 异常与恢复

| 现象 | 处理方式 |
| --- | --- |
| 401 `AGENT_AUTH_REQUIRED` | 核对凭据、代理认证头和撤销记录。Agent 退避后重新注册 |
| 409 `AGENT_REGISTRATION_REQUIRED` | 常见于主控重启。重新注册能力，继续轮询 |
| 409 `AGENT_REGISTRATION_REPLACED` | 安装实例已被接管。停用旧服务，核对目标主机后再决定是否需要回迁 |
| 409 `AGENT_PROTOCOL_MISMATCH` | 核对 Agent 与控制器是否都使用 v1 |
| 429 `AGENT_POLL_LIMIT` | 核对是否有多个进程同时持有同一节点身份，检查代理断连和连接积压 |
| `TASK_QUEUE_FULL` 或 `TASK_DEDUPED` | 核对 `tasks` 中的 `pending`、`queued`、`waitingPolls`、`pendingBytes`、`awaitingConfirmation`、`redeliveries` 和 `byMethod` |
| `AGENT_TIMEOUT` | 比较主控截止时间、节点日志、代理延时和上传记录。`timeouts`、`lateResults` 和 `failures` 分开统计，迟到回执不改写已判定结果 |
| `AGENT_REGISTRATION_CHANGED` | 核对当前实例、架构和版本。重新注册会使已绑定注册实例的连接测试或升级失效 |
| `AGENT_UPGRADE_REQUIRED` | 核对缺失的方法、参数大小和规则事务能力。恢复日志已选中的规则事务不能自动降级 |
| `OUTPUT_LIMIT` 或 `RESULT_TOO_LARGE` | 缩小查询范围。路由按页读取，流式跳过偏移之前的记录，OSPF 每个地址族预览最多 200 条 |

遇到短暂网络错误，Agent 保留注册状态，按 1、2、4、8、16、30 秒退避。成功轮询后重置。确认与结果上传各最多尝试三次，单次上限分别为 2.5 秒和 15 秒，始终受任务截止时间约束。限流和临时故障可通过 `Retry-After` 延后重试，最大延迟 30 秒。

收到 `SIGTERM` 或 `SIGINT` 后停止取新任务，立即取消读取、校验、暂存和下载。仅 `bird.apply`、`bird.rollback`、`bird.control`、`bird.repair`、`network.ip_rules` 和 `network.ip_rules.transaction` 有最多 8 秒收尾时间，原截止时间仍然有效。

部署暂存写入配置与资源清单的指纹。带部署 ID 的应用只接受匹配的暂存记录或本次已开始切换的记录。应用前保存每个活动路径的类型和恢复摘要。普通文件的恢复记录保留所有者、组和权限，系统生成的版本链接还校验目标文件内容。旧版没有指纹或摘要的恢复记录仍按原格式校验。预检不会覆盖经活动软链接手工编辑的版本。版本与资源子目录不能重定向到符号链接。

暂存、应用和回滚共用活动路径上的[配置锁](node-operations.md#ssh-超时和节点上的配置锁)。`BIRD_TRANSACTION_BUSY` 表示无法独占该路径，控制器应保留结果不明的部署并重试恢复。重复应用先核对原始备份和当前内容。回滚尚未切换的暂存时，Agent 先原子写入已终止状态，再返回 `APPLY_NOT_STARTED`。已回滚或被新事务替代的 ID 不允许重新暂存或应用，节点保留最近 128 个被替代的 ID。

## 源策略规则事务

只有注册时明确声明 `network.ip_rules.transaction` 的 Agent 才会使用该方法。控制器在部署日志中固定协议，重连后继续校验能力。未声明该能力的旧节点仍使用 `network.ip_rules` 和逆向规则列表。旧协议无法区分节点上原有的匹配规则与本次新建的规则，首次接管前建议先升级 Agent。

事务请求包含 `deploymentId`、`direction`、`removeRules` 和 `rules`。前向操作使用 `forward`，回滚使用 `rollback`，两个列表和可选的 `useSavedRules` 在两个方向保持一致。Agent 在系统规则快照旁的 `.transaction` 文件中记录请求指纹和切换前状态，保留最近 128 个已结束或已替代的部署 ID。首次接管没有快照时，以实际匹配的规则为恢复基线。若后续库存提交失败，回滚会恢复这些规则，并撤销本次新增的启动恢复记录。

Agent 在写入前读取实际 IPv4 规则，发现非受管规则占用优先级时拒绝覆盖。只有能确认本次失败尚未更改系统规则和启动快照时，才报告 `IP_RULES_NOT_STARTED`。控制器收到前向操作的此代码后记录进度，保留同节点的 BIRD 回滚，跳过规则撤销。对于超时、回执丢失或旧版 `IP_RULES_FAILED`，控制器仍尝试恢复，不能只凭诊断文本推断规则未变。

每个规则列表最多 4096 条。旧 Agent 节点的库存超限时，需要一次性把候选范围缩减到上限以内。支持事务的 Agent 可以使用 `useSavedRules: true` 和空的 `removeRules`，以本机有效且没有待恢复变更的持久化快照确定清理范围。没有有效快照时停止下发。旧 SSH 节点迁移没有此例外。遇到 `IP_RULE_LIMIT` 时先核对原有规则和快照，禁止通过截断列表或清空快照跳过检查。详见[源策略路由](source-policy-routing.md)。
