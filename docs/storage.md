# 库存、审计与部署恢复

Birdbox 的一个环境使用一个控制器和一个 MySQL 8.4 库。InnoDB 负责多行事务，控制器负责路由引用校验、Agent 队列和节点文件锁。多个副本无法共享后两项。请保持单副本，升级时先排空旧实例。

## 状态和边界

每次预检和部署都需要完整的路由配置图。将同一版本的节点、Peer、会话、策略、协议和拓扑域保存在一个库存 JSON 文档中，可以一次读取一致快照。独立变化的草稿、坐标、凭据及恢复记录各自拥有版本号。审计事件按行追加，可按自增 ID 倒序分页，不会随库存读写整个历史。

| 位置 | 内容和约束 |
| --- | --- |
| `birdbox_schema_migrations` | 以版本号为主键，v1 建立状态表，v2 建立审计表。启动时在持有迁移锁的同一连接上检查、执行、登记 |
| `birdbox_state` | 主键 `state_key` 最长 64 字符，`revision` 从 1 开始，`document` 为 JSON。应用拒绝超出安全整数范围的版本号 |
| `inventory` | v31 生效库存。读取、普通预览及拖动坐标不会修改库存版本 |
| `inventory_bird_history`、`inventory_bird_history_0` 至 `inventory_bird_history_15` | 路由历史目录及最多 16 份变更前库存。目录含保留名称、变更范围及设备接入变更标志，历史内容可能含协议凭据 |
| `inventory_before_v31_rN` | 升级或规范化实际改写数据库库存时，保留第 N 版原始 JSON。只允许插入，与库存更新同一事务提交。完整文档可能含敏感配置 |
| `inventory_ospf_drafts` | 待应用域、保存时的库存版本和保存时间，按域检查并发编辑。部署时已有草稿与生效库存、恢复方向一并提交 |
| `inventory_source_policy_tasks` | v1 手工规则任务，首次产生时创建。按节点、目标和映射保留历史规则，最多 2,048 项或 4 MiB。与库存同事务保存，数据库不存生成的命令和安装脚本 |
| `inventory_ibgp_layouts`、`inventory_ospf_layouts` | UI 坐标，按域和节点合并，与库存版本独立 |
| `auth`、`agent_credentials` | 管理员认证和节点凭据摘要。登录会话及旧文件导入规则见[兼容说明](data-compatibility.md) |
| `inventory_retirements` | 随节点移除一起提交。保留未核对的交接事项，每次移除时还保留此前最近 1,000 条已核对记录 |
| `agent_upgrade_status` | v1 最近一次单节点升级、最近一批与此前最多五批的核验摘要。重启后等待已确认替换的节点重新注册，未知结果不会重放 |
| `deployment_journal` | v1 恢复记录，保留事务 ID、方向、双向快照、节点目标、备份标记和未恢复节点 |
| `deployment_cursor` | 缺少节点本地切换标记时记录部署 ID、已进入下发阶段的目标数量，复用一行，不复制配置正文 |
| `birdbox_audit_events` | 自增主键及时间、路径索引。单个事件只写入有界字段，按插入序号定期清理，目标保留最近 50,000 条 |

表结构、主键和唯一约束不兼容，历史版本缺失、重名错位或未来版本都会阻止启动。建表成功而登记失败时，重启复用已建表并再次核对，绝不自动删表或修改用户列。无需为本次更新执行手工 DDL。

## 升级和核验

1. 确认没有进行中的部署，记录运行镜像和库存版本。停止新写入并等待控制器排空。按[备份步骤](docker-deployment.md#备份)同时保留数据库、数据卷、SSH 身份及 `known_hosts`。备份使用只允许所有者访问的目录和文件权限，限制访问并加密保管。
2. 先在不通往真实节点的独立环境恢复一份副本。检查下面的只读摘要，核对节点数、会话数、版本及未完成日志。凭据、库存正文、恢复目标和归档均不应输出到终端或日志。
3. 启动一个新控制器。数据库没有库存行时才读取旧 `inventory.json`。该文件不存在时才考虑节点种子和旧 `session.json`。旧文件只读，解析失败、旧会话缺少匹配节点或通告前缀时停止导入，不发布示例路由。数据库已有库存时忽略这些文件。
4. 启动迁移先检查源格式，再转换旧前缀、会话 Static、iBGP 地址和策略设置。Direct、Kernel、Pipe 资源必须显式存在。若需改写库存，按当前 revision 比较并交换，同时保留原始文档。冲突时重新读取，已有同名归档不会被覆盖。正常重启不再改写。
5. 重复只读检查，确认库存版本 31，节点和会话数量符合预期。再次重启核对库存 revision 不变。查看 `GET /api/health` 的 `recovery`，确认 `idle` 后再恢复人工变更。迁移本身不会访问节点，有未完成的部署时控制器会另行启动恢复。

```sql
SELECT version, name, applied_at
FROM birdbox_schema_migrations ORDER BY version;

SELECT state_key, revision,
       JSON_EXTRACT(document, '$.version') AS format_version,
       JSON_LENGTH(document, '$.nodes') AS nodes,
       JSON_LENGTH(document, '$.sessions') AS sessions
FROM birdbox_state
WHERE state_key = 'inventory'
   OR state_key REGEXP '^inventory_before_v[0-9]+_r[0-9]+$'
ORDER BY updated_at DESC;

SELECT revision,
       JSON_EXTRACT(document, '$.active.direction') AS direction,
       JSON_EXTRACT(document, '$.active.beforeRevision') AS before_revision,
       JSON_LENGTH(document, '$.active.pendingRollbackNodeIds') AS pending_nodes
FROM birdbox_state WHERE state_key = 'deployment_journal';

SELECT revision,
       JSON_EXTRACT(document, '$.version') AS format_version,
       JSON_LENGTH(document, '$.tasks') AS pending_tasks
FROM birdbox_state WHERE state_key = 'inventory_source_policy_tasks';
```

未创建过手工规则任务时，最后一个查询不返回记录。任务记录的 `revision`、任务自己的 `taskRevision` 和库存版本分别推进。确认时事务只更新任务记录，同时检查库存版本。恢复时比较备份记录和[手工任务列表](source-policy-routing.md#处理手工规则任务)，并在原设备上核实规则及启动服务。仅恢复库存 JSON 会丢失待办和旧目标的清理依据。

**回退**时停止新版本并保留故障现场。先在另一套隔离环境将升级前同一时点的 MySQL 和数据卷恢复给匹配的旧镜像，核对 SSH 身份、恢复日志、库存 revision 和路由差异后再切换。单行归档只用于比对或提取旧库存，无法独立恢复凭据、节点文件、审计和日志。不要直接覆盖生效行、重置 revision、删除恢复记录或执行 `docker compose down -v`。若升级后已下发路由，应先核对节点当前运行配置与备份差异，避免把旧状态当作已生效配置。

## 路由配置历史

路由库存发生实际变化时，控制器将变更前的库存版本、历史目录和必要的历史槽位写入与新库存相同的事务。已经命名保留的当前版本会更新变更摘要，不重复占用空间。命名保留检查库存与目录的当前版本，不提高库存版本号。目录和槽位代数不一致时拒绝读取。历史列表不返回库存正文或逐节点管理信息。

最多 4 个版本可命名保留，其余位置按最早的未命名版本轮换。只刷新 IRR 同步信息不会挤掉可用恢复点。节点退役或接入目标变化时，包含该节点的旧版本不能整版恢复。整版恢复会生成新的预检和部署记录。登录、Agent 凭据、独立布局和 OSPF 草稿不参与路由恢复。

离线修复只接受一个未改变路由库存的 Include 节点，日志标记 `offlineRepair`。前进、撤回与崩溃重放均需确认服务已停止。不得改用普通重载来清理离线事务。参见[操作指南](bird-operations.md)。

## 提交和故障处理

预检通过后，控制器先持久化回滚方向，再下发配置。支持部署标记的节点可证明本次切换是否开始。旧 Agent 和纯系统规则操作在下发前先推进小型进度记录。故障恢复只覆盖已进入下发阶段的无标记目标和需要核验本地标记的目标。写进度与实际发送之间若中断，已记录的目标按结果未知处理。首次接入缺少可验证备份时拒绝写入空配置。

所有远端操作成功后，库存和日志方向一起提交。明确版本冲突会回滚。提交响应丢失时先等写事务结束，再核对库存、日志和全部关联记录是否都精确前进了一版。无法确认时保留日志，由恢复流程决定是否回滚。回滚按逆序执行，已完成的节点从待处理集合中移除。新事务还要求库存 revision 与恢复方向匹配，即使两个版本的内容相同也不会自动覆盖。

| 信号 | 处理 |
| --- | --- |
| `STATE_CONFLICT` | 刷新库存和草稿，在当前版本重新预检 |
| `DATABASE_BUSY`、`DATABASE_TIMEOUT` | 核对连接容量、长事务和数据库状态。写入结果请结合恢复状态判断 |
| `INVENTORY_ARCHIVE_CONFLICT`、`INVENTORY_FORMAT_INVALID` | 保留源数据及归档，核对来源版本和备份，避免强行覆盖 |
| `AUTH_COMMIT_OUTCOME_UNKNOWN` | 刷新登录状态。若已设置或更改密码，先尝试新密码并复核登录会话，不要盲目重放改密或注销 |
| `COMMIT_OUTCOME_UNKNOWN` | 等待数据库恢复并核对库存、部署日志和节点结果，避免重复提交 |
| `DEPLOYMENT_CLEANUP_PENDING` | 库存已经提交，系统将重试凭据撤销及日志清理 |
| `DEPLOYMENT_RECOVERY_CONFLICT`、`DEPLOYMENT_CURSOR_INVALID` | 暂停写入，核对同一部署 ID、库存版本和完整备份，保留节点文件及本地标记 |

恢复期间 Agent 仍可注册和轮询。系统按 5 秒至 5 分钟退避重试，拒绝新的路由变更。完成后自动解锁。

## 连接与审计

控制器接受 `BIRDBOX_DATABASE_URL` 或 `BIRDBOX_DB_HOST`、`BIRDBOX_DB_PORT`、`BIRDBOX_DB_NAME`、`BIRDBOX_DB_USER`、`BIRDBOX_DB_PASSWORD`。URL 优先，支持 IPv6 和显式绝对路径 `socketPath`。

内置 Compose 通过共享 Unix Socket 连接 MySQL，没有发布数据库端口。分项设置中，`BIRDBOX_DB_SOCKET_PATH` 指定绝对路径时优先于主机和端口，无法连接时不会回退到 TCP。外部数据库请显式设为空值。跨主机部署应先配置证书，再开启 `BIRDBOX_DB_SSL=true`。控制器检查信任链和主机名。使用与证书匹配的 DNS 名称，名称可以解析到 IPv4 或 IPv6。使用私有 CA 时将 CA 文件只读挂载至控制器，通过 `NODE_EXTRA_CA_CERTS` 指定容器内路径并重启控制器。不要用关闭校验的方式消除证书错误。

升级时检查变量值。未设置时 TLS 默认关闭，显式取值仅允许小写 `true` 或 `false`。URL 中的 SSL 或 TLS 参数、开启 TLS 时直接填写 IP 地址或 Unix 套接字都会在连接前报错。若原配置使用 IP 与 TLS，应先为数据库设置可解析的证书主机名，并在隔离环境检查连接及就绪探针。

| 变量 | 默认值 | 范围与作用 |
| --- | ---: | --- |
| `BIRDBOX_DB_POOL_SIZE` | 10 | 1–100，至少分配 2 个连接，分别用于部署锁和状态操作 |
| `BIRDBOX_DB_CONNECT_RETRIES` | 30 | 1–300，启动连接总尝试次数 |
| `BIRDBOX_DB_CONNECT_RETRY_MS` | 1000 | 0–60000，启动重试间隔 |
| `BIRDBOX_DB_ACQUIRE_TIMEOUT_MS` | 15000 | 1–300000，等待借用连接的上限，超时后不再执行请求 |
| `BIRDBOX_DB_QUERY_TIMEOUT_MS` | 60000 | 1–300000，单条命令上限，显式命名锁等待时间另计 |

SQL 超时、回滚失败和未能确认解锁的连接会被销毁。只有已确认回滚的临时锁冲突才重试整个事务，最多尝试 8 次。数据库变更回调应只计算新状态，不应发出网络命令。

### 如何核对一次操作

进入「操作审计」，点击「查看最近一次失败或待核对的操作」，或粘贴响应头 `x-request-id` 中的请求编号。列表中的数字是原始 HTTP 状态码。打开详情可查看该请求发生时的处理结果和建议。一次提交之后的恢复进展仍需查看控制器恢复状态和最新库存。

| 审计结果 | 筛选值 | 含义 |
| --- | --- | --- |
| 预检未通过 | `error` | 即使 HTTP 200 返回完整节点诊断，`valid: false` 仍表示检查未通过 |
| 已提交待清理 | `error` | `DEPLOYMENT_CLEANUP_PENDING` 表示库存已经保存。等待控制器完成收尾，避免重复提交 |
| 提交结果未知 | `error` | `COMMIT_OUTCOME_UNKNOWN` 或 `AUTH_COMMIT_OUTCOME_UNKNOWN` 表示当时无法核实结果。先核对库存、凭据或登录状态 |
| 失败已回滚、回滚未完成 | `error` | 部署回执确认已尝试回滚。若仍有节点未恢复，先检查这些节点和恢复进度 |
| 已受理 | `success` | 批量升级任务已接收。各节点的实际升级结果见任务进度 |

受审计的响应使用 `x-birdbox-audit-outcome` 返回同一筛选值。控制器将可选的操作类型 `action` 和结果 `result` 枚举写入现有 `detail` JSON 列。接口将两者与原有文字说明分开返回。生成准备脚本与轮换 Agent 凭据、保存 OSPF 草稿与应用配置等共享接口的动作可据此区分。旧记录仍按当时保存的结果和路径显示，无需重建表或回填。

审计保存请求编号、时间、操作者、方法、去除查询参数的路径、状态码、结果和受限的来源信息。新增枚举不复制表单、配置、脚本、令牌或原始错误。控制器在形成响应时排队写入，客户端提前断开仍可记录之后完成的提交。审计异步写入，查询不到近期请求时可稍后刷新。若持续缺失，检查 `birdbox_audit_pending` 和 `birdbox_audit_errors_total`。队列过载或存储失败可能造成记录缺失，不能据此判定变更未提交。

登录后查询 `GET /api/audit/page`，默认 25 条，每页 1–100 条。可选 `actor`、`outcome` 及 `search`，支持操作名、协议名、对象 ID、路径或请求 ID 检索。eBGP 预检和应用仅提取响应中通过校验的协议标识符。还可用 `objectId` 和 `nodeId` 精确匹配已记录的标识。`stage` 区分 `auto_preview`、`manual_preview`、`preview` 和 `commit`。时间区间从 `from` 开始，到 `until` 之前为止，使用包含毫秒的 UTC ISO 时间。旧记录不补造缺失的节点和对象信息。保持筛选条件不变，将响应的 `nextBefore` 原样作为下页 `before`，为 `null` 时结束。ID 和游标使用十进制字符串，不要转换成浏览器数字。旧 `GET /api/audit/events` 继续提供最近 1–1000 条，超出安全整数范围的可选数字 ID 省略。

## 隔离验证

使用 Node.js 24 和项目锁文件安装的工具。数据库与库存单测可运行 `node --import=tsx --test --test-concurrency=1 test/database-*.test.js test/store*.test.js test/deployment-{coordinator,service,failures}.test.js`。真实数据库验证还可在**专用可销毁库**设置 `BIRDBOX_TEST_MYSQL_URL` 后串行运行 `test/mysql.test.js`、`test/upgrade-safety.test.js` 和 `test/bgp-ospf-compatibility.test.js`。测试会建表、写入模拟状态、验证未来迁移版本及临时审计表，严禁指向生产。
