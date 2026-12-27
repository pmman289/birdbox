# Birdbox 开发架构

Birdbox 由 Vue 3 管理界面、单副本 Fastify 控制器、MySQL 8.4 和 Linux 节点组成。控制器运行在 Node.js 24 上，按库存生成 BIRD 2 配置。新节点使用主动回连的 Go Agent，已有 Local 和 SSH 节点沿用各自的执行方式。控制器镜像没有本机 BIRD 守护进程。

阅读代码时，先区分三种状态。**编辑草稿**记录用户准备提交的意图，**已提交库存**记录控制器要求设备采用的配置，**节点运行态**反映最近一次实际查询。保存成功后，邻接建立与路由收敛仍需单独观察。

## 一次变更经过哪些模块

```text
Vue 工作区 ── 共享 HTTP 客户端 ── Fastify 路由 ── 领域应用服务
                                                     ├─ 候选库存与 BIRD 渲染
                                                     ├─ 预检与部署协调
                                                     │    └─ node-executor.ts ── Agent / SSH / Local
                                                     └─ InventoryStore ── MySQL
```

| 职责 | 关键入口 |
| --- | --- |
| 入口、依赖注入与停机 | [server.ts](../src/server.ts) 读取环境并处理信号，[controller.ts](../src/controller.ts) 创建服务、监听和释放资源 |
| HTTP 边界 | [http/application.ts](../src/http/application.ts) 注册插件。`request-policy.ts` 检查请求来源和预检关联，`request-session.ts` 校验会话，`admin-json.ts` 统一处理管理响应 |
| 共享约定 | [packages/contracts/src](../packages/contracts/src) 定义库存、接口、凭据占位符、作用域和协议语义。前端与服务端分别在输入边界校验运行时数据 |
| 领域变更 | `session-application-service.ts` 管理外部会话，`ibgp-application-service.ts` 和 `ospf-application-service.ts` 管理域。`resource-application-service.ts` 组织资源操作，策略、路由协议、RPKI、源规则各有应用服务 |
| BIRD 领域 | `bird-inventory.ts` 校验全局约束，`inventory-domain.ts` 选择节点资源，`bird-render.ts` 组织各协议渲染，`config-bundle.ts` 汇集主配置和独立片段。详见[从库存生成 BIRD 配置](bird-domain.md) |
| 运行查询 | `dashboard-service.ts` 解析节点与 Peer 选择。`runtime-query.ts`、`bird-runtime-*.ts` 负责运行查询及解析，协议详情按节点、协议和地址族单独读取 |
| 设备执行 | `node-executor.ts` 分发到 Agent、SSH 或本机。`agent-broker.ts` 管理注册与在线状态，`agent-task-queue.ts` 处理任务投递、超时和迟到回执 |
| 持久化 | `store.ts` 负责迁移与库存版本，`database.ts` 和 `mysql-*.ts` 实现事务、命名锁、审计及结构校验。`memory-database.ts` 供独立夹具使用 |

Vue 可以依赖共享契约和浏览器端模块。领域规范化、配置生成与解析保持独立于 Vue、DOM 和 Fastify。HTTP 路由把已校验的请求交给应用服务，配置部署统一经过 [DeploymentService](../src/deployment-service.ts)。

## 控制台与工作区

[AppRoot.vue](../apps/web/src/app/AppRoot.vue) 管理认证边界和主题。登录后才加载 [ConsoleShell.vue](../apps/web/src/app/ConsoleShell.vue)，由它协调导航、快速跳转、状态刷新、变更等待和退出。`public/index.html` 引用样式、主题初始化和 Vite 生成的稳定入口。`public/migrated/app-root.js` 指向带内容摘要的模块，其他工作区按需载入。静态文件版本和压缩响应由 `http/static-files.ts` 与 `http/static-encoding.ts` 管理。

登录前只加载全局样式 `public/styles.css` 和入口样式 `migrated/console.css`。公共控件、会话编辑器和共享画布样式随控制台加载。其余工作区将各自的样式和脚本一起载入。带内容摘要的 JS 和 CSS 资源可以长期缓存。[工作区加载器](../apps/web/src/app/workspace-loaders.ts) 合并同一视图的并发请求，记录未加载成功的样式表。点击「重试」会重新请求缺失的样式并等待成功，其他工作区可以继续使用。

| 工作区 | 状态与行为 |
| --- | --- |
| eBGP 管理 | `dashboard/` 保存当前节点、Peer 和运行快照。首屏可只查选中节点，其余健康状态随后补齐。`sessions/` 单独保存会话草稿和编辑基线。切换对象前核对未保存编辑 |
| iBGP 管理 | `ibgp/domain-draft.ts` 从画布投影出实际域。已保存的无连接成员保留到用户明确移除。恢复成员或重新连接会撤销待移除状态。冲突对照使用 `inventory.ibgpDomains`，画布候选卡片不计入成员 |
| OSPF 管理 | `ospf/` 以同一域响应中的库存、域和版本为基线，分开处理本地编辑、服务端草稿与生效配置。Area 参数属于节点。邻居与协议按启用版本汇总，逐跳路径只沿已生效拓扑查询 |
| 资源管理 | `resources/` 覆盖节点、Peer、Define、Function、Filter、Static、Direct、Kernel、Pipe、RPKI 和源地址出口映射。编辑器用同一版本的 `scopeNodes` 核对范围，删除依据已保存对象。源规则手工任务有独立入口 |
| BIRD 运维 | [operations/](../apps/web/src/operations/) 按选定节点读取协议、路由、服务和配置。批量查询可取消。运行控制与持续配置使用不同预检票据 |
| 操作审计 | `audit/` 通过 `GET /api/audit/page` 查询有界分页，可按条件缩小记录范围。旧客户端仍可使用 `GET /api/audit/events` |

[主题初始化](../apps/web/src/theme-init.ts) 在首屏渲染前读取当前浏览器的偏好。主题与减少动态效果的设置会在同源标签页间同步。系统要求减少动态效果时，界面关闭动效和平滑滚动，保留文字、图标与状态标记。

`topology/` 管理视口、连接选择、键盘和触控。位置独立合并，拖动节点不会改变配置预检的内容。隐藏或卸载工作区时停止无关轮询，读请求通过取消信号和当前选择校验防止旧结果覆盖新结果。`shared/events.ts` 中的事件用于传递打开编辑器、切换目标或展示提示等意图。退出登录时销毁控制台并使旧会话中的请求失效。

## 预检、应用与回执

1. **生成候选。** 应用服务从同一库存快照解析编辑对象、旧范围和新范围，复用提交时的规范化和引用校验。更新声明保留原先顺序。IRR 动态 Define 在预检时确定前缀快照，避免应用时再次查询得到不同内容。
2. **逐节点检查。** [config-preflight.ts](../src/config-preflight.ts) 比较两版完整配置包。一次预检最多并发检查八个节点，占用对应节点的操作锁，返回前再次核对库存版本。停用的资源可额外检查临时启用的配置。实际部署只下发有变化的内容，源地址系统规则另行比较。
3. **绑定本次请求。** 浏览器向 `POST /api/…/preview` 发送独立的 `x-birdbox-review-id`，服务端原样返回合法值。浏览器拒绝缺失或错配的响应。该标识只关联请求。可应用的预检还要核对草稿、版本、对象、目标、差异和验证结果，服务端用 `previewId` 和 `candidateHash` 检查候选。成功凭据在进程内最多保留五分钟，可能因容量限制或重启提前失效。
4. **核对范围。** iBGP 预检的 `configs` 对应 `affectedNodeIds`。另列的 `unchangedNodeIds` 表示配置未变的节点。两组互不重复，合计应覆盖原成员和新成员的并集。每条邻接都要核对两端会话、归属、方向和预览片段。检查失败时保留诊断并阻止提交。
5. **正式提交。** [deployment-coordinator.ts](../src/deployment-coordinator.ts) 协调部署互斥和节点锁。部署服务持久化回滚方向后才开始设备变更。成功后按预期版本比较并交换库存，同一事务更新恢复方向和相关记录。普通预检可随请求断开取消，已经开始的部署或回滚由控制器继续完成。
6. **校验回执。** `shared/write-receipts.ts` 检查写入结果与对象、版本和部署报告。回执缺失或内容不完整时，`shared/reconcile-write.ts` 对支持核对的操作发起只读查询。`matchesPreview` 为真表示库存版本前进且服务端核对候选一致。票据失效时可能返回 `null`。iBGP 还要求库存包含与预检一致的全部双端会话。无法确认时保留草稿并进入对比，禁止自动重发变更。

## BIRD 运维的三条路径

- [运行控制](../src/bird-operation-service.ts)基于操作目录生成固定命令。读取与写入分槽，运行控制在节点锁内重验目标和预检内容。加载磁盘的操作在节点锁内校验文件版本。命令已受理、回读验证和仍需核对分开记录。
- [受管配置](../src/bird-config-service.ts)将节点原生段与既有资源合并预检。重新同步走正常部署。离线修复只允许单个已停止的受管实例，恢复日志保留离线执行方式。
- [路由配置历史](../src/bird-history.ts)随库存事务保存变更前版本。恢复是新的一次路由库存发布。独立草稿、管理接入凭据和登录状态不随历史回退。

## 设备事务与恢复

部署有唯一 ID。`deployment-journal.ts`、`deployment-progress.ts` 和 `deployment-replay.ts` 分别处理恢复记录、下发进度和恢复动作。提交前失败时按逆序回滚已尝试的节点，已确认库存提交后仅重试收尾操作。数据库应答丢失时，`state-confirmation.ts` 等待相关事务完成，再核对库存及关联记录的版本和内容。方向不明确时保留记录，避免用猜测的状态覆盖设备。

- **文件事务**由 `bird-file-transaction.ts` 和 Agent 的 `bird_transaction.go` 等模块实现。支持事务标记的设备能区分预检、切换和恢复。核对部署 ID、目标、路径和备份后才能恢复。旧 Agent 和纯规则变更还要靠下发进度限定恢复范围。单一节点离线时继续恢复其余节点，保留未完成目标。
- **Include 与 SSH** 共用路径冲突检查。`bird-include.ts` 识别活动 Include 与 device 声明，`ssh-targets.ts` 按远端主机、端口和实际路径确定互斥范围。设备主配置、生成文件、Socket、独立片段、候选和备份路径必须保持兼容。
- **源地址出口映射**由 `source-policy-*.ts` 计算逐节点规则与待办。Agent 通过结构化 RPC 更新并恢复系统规则。Local 和历史 SSH 的待办与库存一起提交，在删除或缩小范围后仍可核对原目标。手工确认同时核对库存与任务版本。脚本按现状生成，详见[源地址出口映射](source-policy-routing.md)。
- **Agent 升级**独立于路由配置事务。`agent-upgrades.ts` 在分发后核对重新注册的运行版本，`agent-upgrade-history.ts` 保存最近状态摘要。重启后仍无法确认的升级需要人工核对。详见 [Agent 通信与故障恢复](agent-protocol.md)。

## 数据所有权与进程生命周期

MySQL 的 `birdbox_state` 保存生效库存、认证与凭据、升级状态、独立域草稿及坐标、手工任务和部署恢复记录。各类记录有独立版本。`birdbox_audit_events` 按行保存操作摘要。控制器数据卷保存 SSH 身份、`known_hosts` 和历史导入材料。备份范围和回退步骤见[库存、审计与部署恢复](storage.md)。

**每个环境只运行一个控制器。** Agent 在线状态、投递队列、部分锁、短期预检凭据和安装链接由单个进程持有。MySQL 事务无法在多个进程之间共享这些对象。升级先排空旧控制器再切换。

启动时初始化数据库、认证、库存、Agent、恢复记录和 SSH 身份。开始监听后再执行恢复，以便 Agent 回连。恢复未完成时限制新部署，`GET /api/health` 返回恢复状态，恢复未完成或正在停机时 `GET /api/ready` 返回 503。关闭时停止接收新部署，等待已有部署及 IRR 调度排空，再关闭 Agent Broker、HTTP 服务与数据库。

`http/telemetry.ts` 为请求记录指标并异步投递审计摘要。操作审计用于追查请求与结果，恢复决策依据部署日志和设备状态。生产模式下未设置 `BIRDBOX_METRICS_TOKEN` 时 `GET /metrics` 返回 404。启用后需提供相应的 Bearer 令牌。指标与部署检查见[部署文档](docker-deployment.md#日志和监控)。
