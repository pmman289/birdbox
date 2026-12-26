# 数据兼容与迁移

升级保留现有 MySQL 库和数据卷。先暂停写入，等待部署与恢复完成，再把数据库、数据卷、SSH 私钥和 `known_hosts` 作为同一时点的备份保存。切换前在隔离副本上演练升级和回退。版本摘要查询与故障处理见[库存、审计与部署恢复](storage.md)。

## 当前格式

同一库存有两个数字。`version` 描述 JSON 的格式，当前为 31。`revision` 是数据库行的并发版本，每次替换递增。格式相同的两份库存仍可能属于不同的部署。

| 数据 | 位置 | 版本或用途 |
| --- | --- | --- |
| 生效库存 | `birdbox_state` 的 `inventory` 行 | v31，包含节点、会话、资源和拓扑域 |
| 原库存归档 | `inventory_before_v31_rN` | 需要改写数据库库存时保留第 N 版的原始 JSON |
| 管理员认证 | `auth` | v2，账号、密码校验参数和会话 |
| Agent 凭据 | `agent_credentials` | 按节点保存令牌摘要、激活和撤销状态 |
| 升级核验 | `agent_upgrade_status` | 最近一次单节点和最近一批的核验摘要 |
| 手工规则任务 | `inventory_source_policy_tasks` | 同一事务保存原目标及未确认的操作 |
| 部署恢复 | `deployment_journal`、`deployment_cursor` | v1，双向快照和缺少节点切换标记时的进度 |
| 拓扑坐标 | `inventory_ibgp_layouts`、`inventory_ospf_layouts` | iBGP 按域保存，OSPF 画布共享节点位置 |
| OSPF 未应用草稿 | `inventory_ospf_drafts` | 按域保存内容、库存版本和保存时间 |
| 数据库结构 | `birdbox_schema_migrations` | v1 建立状态表，v2 建立审计表 |
| 持久审计 | `birdbox_audit_events` | `/api/audit/events` 返回近期事件，`/api/audit/page` 使用十进制字符串游标分页 |

## 启动与回退

1. [库存存储](../src/store.ts)首先读取数据库。缺少库存行时才导入数据目录中的 `inventory.json`。该文件不存在时再考虑 `BIRDBOX_NODES_FILE` 指定的节点文件和旧 `session.json`。容器的数据目录通常为 `/var/lib/birdbox`，可通过 `BIRDBOX_DATA_DIR` 指定。原文件保留。旧单会话必须有对端、通告前缀和匹配的节点。多个节点时还需明确 `local.nodeId` 或 `left.nodeId`，否则返回 `INVENTORY_LEGACY_SESSION_INVALID`。
2. [迁移函数](../src/inventory-migrations.ts)把未声明版本的旧库存按 v1 解释，按源版本转换前缀、会话和拓扑字段，再用当前校验器规范化。高于 v31 的库存返回 `INVENTORY_VERSION_TOO_NEW`。未知顶层字段、缺少节点数组或集合类型不合法等情况返回 `INVENTORY_FORMAT_INVALID`。保留源记录，先核实来源版本和备份。
3. 仅当持久化内容变化时，控制器按读取到的 revision 同时写入原始文档归档和新库存。同为 v31 的旧文档补齐字段或压缩重复值时也可能触发一次归档。并发冲突会重新读取，原 revision 的归档键已占用时返回 `INVENTORY_ARCHIVE_CONFLICT`。比较按 JSON 语义进行，忽略对象键顺序和未设置的可选字段，保留数组顺序。再次正常启动或读取不会因此递增版本。
4. 升级过程不访问节点。启动后的未完成部署恢复和已配置的 IRR 刷新各自运行，可能涉及实际节点。切回生产流量前，核对协议数量、路由差异和 `GET /api/health` 的 `recovery` 状态。恢复完成后状态应为 `idle`。

原始归档、草稿和恢复日志可能含有路由凭据，按生效库存相同的权限和加密要求保存。HTTP 接口不提供原始归档。回退前先用能识别当前日志的版本处理未完成事务。保留故障现场，在隔离环境按同一时点的完整备份和匹配的镜像验证回退。单独覆盖库存行、重置 revision 或删除日志会破坏与凭据和节点文件的对应关系。

## 静态前缀与策略

- v11 之前的 Prefix List 转为 CIDR Define，保持符号和引用。旧的 Define、Function 和 Filter 顺序参与生成配置。旧共享资源的单一 `nodeId` 转为 `nodeIds`，全局范围保留为 `null`。升级和读取允许保留旧资源依赖图中的不一致，便于修正。新的候选库存写入前会检查完整依赖图。节点、地址族和显式协议资源校验仍会执行。
- v18 及以前的 Session Static 按节点和地址族提取为 Static 资源，保留会话、通道的启停语义和原来的 Define 绑定。v29 及以前缺省的表、直接路由和链路检查分别采用对应的 `master4` 或 `master6`、空列表和 `checkLink=false`。保留导入策略、逐前缀动作和自定义指令。
- v31 同时接受字符串和结构化动作。直接路由和 Define 动作使用一致的下一跳、ECMP、递归、BFD、Onlink 与启停校验。通过旧接口只更新 `action`、省略 `routeActions` 时，非空动作会统一替换旧逐条动作。需要保留例外时务必一并提交 `routeActions`。
- [Static 前缀绑定](../src/bird-static.ts)按当前 Define 的精确 CIDR 生成路由。小列表在大小限制内保留逐条默认动作和空属性块。精确前缀超过 256 个时，按默认动作继承，只保存不同的动作和非空属性。读取旧式展开列表时会校验条目，必要时去掉等价默认值和空属性。单个 Static 最多保留 256 条动作覆盖和 256 条属性覆盖，序列化上限分别为 1 MiB 和 256 KiB。超限会拒绝操作，不会截断路由。
- 例如 IRR 从 256 条增至 257 条，若只有一条不同的动作，新增前缀继承默认动作，原覆盖继续生效。读取 API 时应按 `routeActions[prefix] ?? action` 求实际动作。未设置的逐前缀属性视为空。前缀已从 Define 移除时，其覆盖也会随本次绑定移除。

## 显式协议与旧客户端

库存中的 `directProtocols`、`kernelProtocols`、`pipeProtocols` 缺失时按空数组处理。旧节点的 `directProtocol` 与 `kernelProtocol` 仍可读取，启动、迁移、Dashboard 和渲染都不会据此创建协议。源地址出口内部生成的 Pipe 也不会成为独立资源。候选规范化和历史迁移都核对三类资源的 ID 集合，发现隐式增删会返回 `INVENTORY_PROTOCOL_SET_CHANGED`。用户显式变更按提交的候选集合核对。

| 操作 | 过渡规则 |
| --- | --- |
| 已保存 Kernel 缺少策略 | 旧缺省为 Import `all`、Export `none`。新建默认值为 `none`、`all`。保留已配置的分地址族策略、作用域和停用状态 |
| 旧接口更新协议 | Kernel 的 `nodeId`、`importPolicy`、`exportPolicy`，Pipe 的 `nodeId`，Static 的 `import` 均可更新。仅传旧字段时，同一资源已保存的新格式字段不会遮蔽这次修改 |
| 更新节点、删除节点或修改外部 Peer | 旧客户端可省略 `inventoryRevision`。传入时校验当前版本。节点更新传 `resync: true` 可重新下发 BIRD 配置及适用的 Agent 规则 |
| 提交已预检资源 | 使用本次预检返回的 ID、版本和候选摘要。支持旧客户端直接写入的接口仍可使用旧格式。传入预检字段后，过期、错配或不完整的凭证不能绕过校验 |
| 回传掩码 | 口令字段按原记录身份还原。BGP 的 `raw`、自定义策略等源码块需与同一字段的脱敏结果完整一致。来源为已保存记录或有效预检保留的凭据。无法恢复时报 `CREDENTIAL_SOURCE_MISSING`，重新输入并预检。请勿将脱敏响应当作库存备份 |

## 源地址出口与系统规则

旧的 `nodeId`、`mappings`、`name` 可继续用于更新映射。出口组按原 ID 或出口地址匹配，保存时沿用已分配的 ID、优先级块和规则槽位。未另行指定时沿用原表号。仅调整组顺序不会重新分配槽位。组内源地址的顺序决定每条规则的优先级。历史出口位于源 CIDR 内的映射可读取，新增此类冲突时预检会拒绝。

**Agent 节点。** 按节点统计启用的源规则和去重后的网关例外。出口地址等于该节点 IPv4 IGP 地址的组跳过。单次下发上限为 4,096 条，候选变更后超限返回 `IP_RULE_LIMIT`。超额旧库存仍可读取，规则未改变且无需重发的节点不影响其他节点变更。整改时要在一次变更中将该节点的规则减到上限以内。

Agent 节点的历史库存已超限时，先确认节点支持 `network.ip_rules.transaction`，并核实节点有已提交、校验通过且没有待清理项的本地规则快照。缺少能力会收到 `AGENT_UPGRADE_REQUIRED`。缺少可用快照时需核对节点实际规则并恢复可信快照。[控制器](../src/source-policy-deployment.ts)通过 `useSavedRules` 指定以[本地快照](../agent/network_transaction.go)为清理和回滚依据，禁止截断旧规则。若单次修改无法达标，先暂停自动接管并核对完整规则清单和迁移方案。旧 SSH 节点的手工计划若超限，迁为 Agent 前应先缩小范围并核对手工清理结果。

**本机和旧 SSH 节点。** 手工计划不受 Agent RPC 数量限制。新映射不能选择旧 SSH 节点。控制台只在重新读取任务或已生效计划并核对版本和目标后提供可执行内容。删除、停用、缩域或更换目标后，从「资源管理 → 源地址出口 → 手工规则任务」找回待办。部署响应丢失时也可重新登录核对。旧版安装在升级前已删除的映射无法从空库存反推历史规则，应另备份原设备的实际规则和开机服务。

手工任务随库存变更写入 `birdbox_state` 的独立记录 `inventory_source_policy_tasks`，不改变库存格式 v31 或建表迁移版本。首次需要待办时创建，已有库存会在相关映射或目标下一次变化时纳入检查。升级或回退必须成套备份库存、任务和节点状态。切换 Agent 前确认原 SSH 目标没有未结任务，涉及同机多实例时按[多实例与 SSH 切换](source-policy-routing.md#多实例与-ssh-切换)处理。

Linux 手工安装时，每个映射单独维护源规则，共享出口地址由独立的网关单元维护。新版安装脚本会检查同一节点的其他已安装映射，识别旧生成标记后替换整节点脚本，并对正在运行的单元执行 `try-restart`。控制器升级不会替用户执行这些脚本。旧脚本已手工修改或映射已从库存删除时，先核对服务、选择器与网关依赖，防止其他服务重启后恢复旧规则。操作细节见[源地址出口映射](source-policy-routing.md)。

## 身份与拓扑

[认证存储](../src/auth-repository.ts)保留数据库中 v1 的未过期会话，升级为 v2 后继续支持多会话、密码校验参数和会话来源。数据库尚未配置且一次性导入尚未完成时，启动会检查数据目录的 `auth.json`。从旧文件导入账号时清空文件中的会话。认证记录和导入标记同时提交，后续重置账号不会重新导入旧文件。

旧客户端可直接调用 `POST /api/nodes` 添加 Agent 节点，无需下发配置。没有可用凭据时，首个令牌摘要和库存一并提交。已有准备阶段凭据时沿用原记录。新控制台会携带 `POST /api/nodes/test` 签发的 `onboardingPreviewId`。票据在当前控制器进程内最多保留 5 分钟，绑定接入参数、库存版本和注册状态，保存时在节点锁内复核。轮换、撤销遇到响应丢失时先核对持久记录。无法确认时断开并停用相关节点的缓存凭据，数据库恢复后再核对。

旧库存中的坐标作为初值，独立布局记录按节点 ID 合并。拖动节点不改变库存 revision。仅读取库存布局的旧版本看不到之后单独保存的位置。v23 以前的 iBGP 成员地址按 `address`、`address4`、`address6` 的顺序取已有值。

每个 OSPF 草稿保留库存版本和保存时间。新版提交的 `draftSavedAt` 必须匹配上次读取值，`null` 表示打开时没有草稿。旧客户端可省略。应用或删除生效域时，已有对应草稿与库存一起更新。单独删除未应用草稿不会改库存或联系节点。旧紧凑模型中仅由链路推导出的 Area 原样回传后，不会自动扩展到无关节点。

普通删除需先解除生效域成员和相关资源依赖。强制删除不访问节点，遗留配置和规则需另行核对。两种删除都会在同一事务中更新库存、相关 OSPF 草稿和恢复方向，移除退役成员、关联链路、虚链路及其凭据。受影响草稿的 `savedAt` 递增。与原库存版本一致的草稿随库存前进一版，已过期的草稿保留旧版本以便复核，其他草稿保持不变。凭据撤销在库存提交后收尾。

## 中断与恢复

[恢复日志](../src/deployment-journal.ts)继续接受 v1 的纯主配置目标。新部署有受管目标或删除节点时，先记录回滚方向，再切换配置。所有目标操作成功后，库存、关联草稿与日志方向在同一事务中提交。显式冲突会回滚，提交响应丢失时先等待写入完成，再逐行核对内容和版本。

| 记录或信号 | 解释和处理 |
| --- | --- |
| `beforeRevision` | 回滚方向要求库存仍在原版，提交方向要求恰好前进一版，内容也须匹配。旧日志缺少该字段时核对双向快照。遇到第三种状态停止自动覆盖 |
| `rollbackPreparedNodeIds`、`rollbackCursorRevision` | 有备份标记的节点按部署 ID 核验，无标记的目标根据下发前记录的进度确定范围。首次接入若没有旧库存和所需备份标记，保留日志并核对节点现场 |
| `resync`、`pendingRollbackNodeIds` | 记录重新下发意图和仍需重试的节点。恢复按逆序回滚，失败节点保留供后续重试 |
| `ruleTransactionNodeIds`、`rulesNotStartedNodeIds` | 记录使用事务式规则 RPC 的节点和明确返回 `IP_RULES_NOT_STARTED` 的节点。只跳过已确认未开始的系统规则回滚，仍需恢复已切换的 BIRD 配置。超时或旧版错误文本无法作此证明 |
| `COMMIT_OUTCOME_UNKNOWN` | 保留日志和原候选 ID，等待恢复，读取最新库存、节点状态和审计再决定下一次变更 |
| `DEPLOYMENT_CLEANUP_PENDING` | 库存已提交，系统将重试凭据撤销或日志清理。请勿重复创建、删除或直接清除恢复记录 |

事务式 Agent 会在本地规则状态文件旁保存后缀为 `.transaction` 的检查点。恢复沿用原部署 ID、原请求内容和原协议，重连时不切换回旧协议。旧日志或旧 Agent 的普通规则操作仍使用 `network.ip_rules`。升级或回退前保留节点的部署备份、规则快照和检查点，待控制器恢复完成后再切换版本。

## 发布前数据演练

在隔离网络、临时 MySQL 和临时数据卷中恢复旧数据副本。检查启动迁移、登录、Dashboard、无变更预检、重启后库存内容和 revision。核对 Define 和 Function 顺序、各节点协议、Static 覆盖、拓扑草稿、SSH 身份和系统规则，再用未来版本样本验证拒绝写入且原数据保留。历史样本只使用合成凭据和测试地址。移除旧迁移代码前须先发布停止支持的说明及跨版本升级路径。

| 回归入口 | 核对内容 |
| --- | --- |
| [升级保护](../test/upgrade-safety.test.js) | v2、8、10、14、18、19、20、22、23、25、26、27、28、29、30、31 的空集合、缺省集合与显式协议，真实 MySQL 项需专用可销毁库 |
| [库存迁移](../test/store.test.js)、[归档与回执](../test/store-integrity.test.js) | 历史会话、作用域、依赖修复、并发初始化、版本与响应丢失 |
| [Static](../test/static.test.js)、[Static API](../test/static-api.test.js)、[Define API](../test/define-api.test.js) | 大列表、稀疏覆盖、IRR 刷新与落库后重读 |
| [源地址出口](../test/source-policy.test.js)、[源地址 API](../test/source-policy-api.test.js)、[规则恢复](../test/deployment-rules.test.js) | 分配顺序、共享网关、4,096 条边界、旧计划与回滚 |
| [OSPF 候选](../test/ospf-candidates.test.js)、[iBGP API](../test/ibgp-api.test.js) | 旧 Area 投影、双端绑定与节点变更范围 |
| [退役节点草稿](../test/node-removal-drafts.test.js)、[凭据往返](../test/inventory-redaction.test.js) | 清理关联成员与凭据，拒绝找不到来源的掩码 |

## 历史记录（2026-10-19）

当时的存量节点安全专项使用临时 MySQL 8.4.11，记录为专项 42 项与全量 368 项通过，另有前后端类型检查和构建。以 v28 为基线，集合缺失、显式为空、已有资源、已有 Kernel 缺省策略四组配置的协议声明保持一致。隔离 BIRD 2.17.5 和 2.19.0 解析通过，未运行 `birdcc`。同批存量 eBGP、iBGP、OSPF 的 API 与 MySQL 记录见[流程与旧数据验收](bgp-ospf-flow-verification.md)。这些数字只对应当时的验证环境。
