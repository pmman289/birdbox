# Birdbox 开发架构

本文描述当前生产代码的实际结构，并约束后续功能应放置的位置。Birdbox 已完成从浏览器原生
JavaScript 与单文件服务入口向 Vue 3、严格 TypeScript 和 Fastify 路由模块的迁移。

## 技术基线

- 运行时：Node.js 24 LTS
- 后端：TypeScript、Fastify 5、MySQL 8.4、BIRD 2
- 前端：Vue 3、TypeScript、Vite 6
- 共享契约：`packages/contracts`
- 测试：Node Test Runner、Playwright、原生 `bird -p`

## 目录结构

```text
apps/web/
  src/app/                 单一 Vue 根应用、应用壳和全局交互状态
  src/auth/                登录和首次设置
  src/account-sessions/    有效登录会话管理
  src/dashboard/           拓扑、运行状态、路由详情和 Dashboard store
  src/sessions/            BGP 会话草稿、Channel、策略和高级参数
  src/resources/           Node、Peer、Define、Function、Filter、Static、Pipe、RPKI
  src/ibgp/                iBGP 双端草稿、拓扑和保存前预检
  src/ospf/route-path.ts    逐跳读取路由，解析共享接口、环路和终止条件
  src/ospf/domain-draft.ts  读取生效域、草稿版本及凭据来源
  src/ospf/domain-signature.ts 对比服务端模型和编辑器的路由字段
  src/ospf/                OSPF 域、拓扑投影、运行查询和路径
  src/shared/              HTTP 客户端、表单、命名和跨功能事件
packages/contracts/src/    HTTP 与当前持久化数据的共享类型
packages/contracts/src/policy-uses.ts 按节点提取协议引用的策略 ID 和 BIRD 符号
packages/contracts/src/define-references.ts 编辑器、列表和删除检查共用的引用索引
src/http/                  Fastify 应用工厂、认证、查询、运行控制和写接口路由
src/bird-render.ts         原始输入的兼容入口与已校验库存的逐节点渲染
src/ospf-model.ts          OSPF 新旧数据结构转换与节点级 Area 参数保留
src/ospf.ts                OSPF 邻接、端点和配置校验
src/bird-runtime.ts        运行解析与远端操作
src/bird-include.ts        受管路径冲突检查、活动 Include 和 device 声明识别
src/bird-file-transaction.ts 本机与 SSH 文件备份、切换和恢复
agent/client.go            Agent 注册、RPC 请求和结果回传
agent/polling.go           长轮询、任务并发与重试
agent/command.go           子进程的时间和输出限制
agent/bird.go              BIRD 结构化 RPC 与查询
agent/bird_config.go       配置包校验、预检与候选文件
agent/bird_include.go      主配置中的 Include 与 device 解析
agent/bird_files.go        节点文件的原子写入、路径与版本清理
agent/bird_transaction.go  部署标记、备份、应用和回滚
agent/upgrade.go           Agent 自升级、备份和重启
src/node-executor.ts       本机、SSH 和 Agent 执行边界
src/node-process.ts        本机与 SSH 子进程的输入、输出和退出状态
src/ssh-targets.ts         SSH 目标归属检查和按实际部署路径生成的互斥键
src/agent-broker.ts        凭据、在线状态、升级和任务调度
src/agent-task-queue.ts    按节点排队、长轮询、取消、超时和结果归属
src/config-preflight.ts    完整配置比较、候选检查和逐节点差异
src/preview-cache.ts       限时审核凭证和库存版本校验
src/expiring-cache.ts      预检与脚本分发共用的容量和到期清理
src/deployment-coordinator.ts 部署互斥、节点操作锁和停机等待
src/deployment-service.ts  部署锁内的预检、恢复日志、提交和回滚
src/deployment-journal.ts  恢复记录兼容读取与目标校验
src/deployment-replay.ts   计算节点差异，按事务标记还原文件或重建历史配置
src/deployment-recovery.ts 可中断、带退避的单次恢复循环
src/inventory-domain.ts    库存查找、资源作用域、引用检查和节点配置生成
src/controller-ssh.ts      控制器 SSH 身份、密钥权限和 known_hosts 信任
src/node-onboarding-service.ts 节点接入、接入检查、脚本分发和删除
src/agent-setup-script.ts  Agent 下载、环境文件与服务安装脚本
src/ssh-setup-script.ts    旧 SSH 节点的账户和密钥设置脚本
src/setup-script-common.ts 接入环境检查、RPKI 检查和 BIRD 主配置恢复
src/dashboard-service.ts   Dashboard 选择、运行状态和库存健康汇总
src/session-application-service.ts 会话候选配置、预检、应用、等待和删除
src/resource-application-service.ts 节点、Peer 和共用的资源变更入口
src/resource-operations.ts 资源共用的配置预检、事务和布局操作接口
src/policy-application-service.ts Define、Function、Filter 的预检、排序与应用
src/rpki-application-service.ts RPKI 来源的引用检查和应用
src/source-policy-service.ts 源地址出口映射的预检和应用
src/ibgp-application-service.ts  iBGP 邻接、双端会话和审核凭证
src/ospf-application-service.ts  OSPF 草稿、预检、应用和删除
src/topology-layout.ts     拓扑坐标校验、成员过滤和旧布局回退
src/route-protocol-service.ts Static、Pipe、Direct 和 Kernel 共用的候选生成与提交
src/irr-sync.ts            AS-SET 查询合并、快照校验和应用
src/irr-scheduler.ts       AS-SET 到期调度、互斥和停机取消
src/store.ts               库存升级、CAS 和旧文件导入
src/database.ts            连接池、锁、状态读写、事务与内存数据库
src/mysql-schema.ts        迁移、表结构和索引校验
src/mysql-settings.ts      数据库连接参数、IPv6 主机和 Unix 套接字
src/auth.ts                密码和多登录会话领域逻辑
src/controller-settings.ts 启动配置解析和校验
src/controller.ts          控制器依赖组装、初始化、监听和有序关闭
src/server.ts              进程入口、环境变量、退出信号和关闭时限
src/observability.ts       有界 Prometheus 指标与异步持久审计写入
test/                      领域、API、数据库、历史升级和浏览器回归
```

`public/index.html` 只负责加载主题初始化、样式和 Vite 产物。不得重新加入业务脚本或在
`public/` 中维护第二套表单、Dialog 和状态。

## 依赖方向

```text
Vue components -> dashboard/session stores -> shared HTTP client -> Fastify routes
                                                           |
Fastify routes -> application use cases -> DeploymentService / domain -> database and BIRD
```

- Vue 组件不得导入服务端模块。
- HTTP 路由只负责认证、参数边界、调用用例和响应状态，不拼接 BIRD 配置。
- `server.ts` 不得新增资源查找、库存变更、预检、远端 SSH 或 Dashboard 组装逻辑；新用例应进入对应的应用服务。
- BIRD 规范化与渲染模块不得导入 Fastify、Vue 或 DOM。
- `DeploymentService` 是远端变更事务的唯一实现，不得在路由中复制预检、日志或回滚流程。跨节点变更应获取排序后的节点级联合锁；只读预检不得持有全局部署锁。
- Agent Broker 对同一节点的变更任务串行、只读状态查询可并行，并支持控制器取消；任何任务超时都必须移除 pending 记录，禁止迟到结果被当作新任务。
- 资源预检和应用应共用同一原则：比较完整节点 bundle 的当前文本与目标文本。完整文本一致时既跳过远端 `bird.stage`，也不进入应用节点集合；新增、删除、启停探针和 scope 变化导致目标 bundle 变化时仍须预检和应用对应节点。
- MySQL 与远端 BIRD 都不是 Vue 状态的附属缓存；成功写入后必须重新读取权威状态。

### 可观测性与审计

- `GET /metrics` 返回进程内 HTTP 请求计数和耗时指标；设置 `BIRDBOX_METRICS_TOKEN` 后必须使用
  `Authorization: Bearer <token>` 抓取，Prometheus 端点不返回库存、配置或凭据。
- 人工变更请求（包括单节点及批量 Agent 升级）写入 `birdbox_audit_events`（内存测试库同样有 50,000 条上限），
  登录管理员可通过 `GET /api/audit/events?limit=100` 查看最近记录。记录只包含请求元数据和有限错误摘要，
  不写入密码、Token、SSH 命令或完整 BIRD 配置。
- Agent 注册、心跳、长轮询、结果回传和 OSPF 草稿渲染只计入 HTTP 指标。审计沿用请求的认证
  决定，注销或换密码后仍能辨认发起人。管理接口由 `admin-json.ts` 统一脱敏并禁止缓存。

### 部署副本约束

Agent Broker 的连接状态、任务队列、长轮询 waiter、部署锁、一次性脚本分发令牌和变更
事件目前都在单个 Node.js 进程内存中。生产环境必须运行单个 Birdbox 控制器副本，不能
在负载均衡器后配置多个 `birdbox` 实例；MySQL 锁不能替代共享任务队列。多副本需要先
完成共享 Broker、会话粘性和持久化脚本令牌的独立架构改造。

## 前端状态

`apps/web/src/app/AppRoot.vue` 是唯一 Vue 根应用，负责：

- 认证态与应用显示切换；
- 深浅色主题；
- 工作区切换；
- Toast、置顶变更等待框和账户设置；
- Dashboard 选择和刷新入口。

`dashboard-store.ts` 保存唯一 Dashboard 快照。资源表、会话编辑器和运行详情只消费该快照；
成功变更后通过 `loadDashboard` 刷新。会话草稿由 `session-store.ts` 单独持有，不能直接修改
Dashboard 中的持久化对象。

运行态轮询只刷新可见的工作区。路由域按需加载，超时、切换资源或退出时撤销过时的只读
请求。浏览器退出后卸载工作区，清空当前会话的表单和凭据。Static 和 Pipe 编辑器从打开
时的库存快照取得版本，遇到冲突保留原草稿，用户可对比最新配置后重新预检。

eBGP、iBGP 和 OSPF 共用 `shared/reconcile-write.ts` 处理部署回执丢失。浏览器用
`previewId` 发起只读核对，控制器在脱敏前对比已保存配置和预检候选。只有库存版本
前进且配置一致时才返回 `matchesPreview: true`。凭证过期或控制器重启后返回 `null`。
这个结果只描述库存。节点当前的协议状态仍取自运行态接口。

`birdbox:*` 浏览器事件只承载跨功能意图，例如“打开资源 Tab”“编辑资源”“认证失效”和
“显示 Toast”。事件类型必须声明在 `shared/events.ts`，不得通过事件复制库存或表单状态。

## 后端边界

- `auth-routes.ts`：首次设置、登录、退出、修改密码和多会话注销。
- `dashboard-routes.ts`：健康检查和 Dashboard 查询。
- `session-runtime-routes.ts`：路由明细及 BGP 协议启停。
- `mutation-routes.ts`：节点、Peer、策略、Static、RPKI 和会话写接口。

公开页面由 `static-files.ts` 提供。入口页按文件内容生成版本参数，缓存长期有效的前提是
请求参数与当前构建版本和文件摘要均匹配。`static-encoding.ts` 为公开的 JS 和 CSS 协商
gzip 或 Brotli，不处理管理接口。更换文件时，压缩副本和原始内容一起失效。

### 配置事务

只读预检不占用全局部署锁。每个请求最多并发检查八个节点，按节点取得操作锁，检查结束时
再次核对库存版本。成功的审核凭证最多保留五分钟。浏览器断开可停止读取和预检，已开始的
应用与回滚由服务端负责完成。

正式提交先取得全局部署锁，再按节点 ID 排序获取本次变更的节点锁。每个部署只有一份
新旧快照及部署 ID，BIRD 主配置、独立 IRR 文件和系统源路由规则分别比较。仅源网段
发生变化时仍须更新系统规则。只修改备注时可以直接提交库存。

更新资源时按 ID 原位替换已有声明，新资源追加到末尾。iBGP 按域分别合并 Peer 和会话，
保留未删除条目在库存中的位置，避免编辑一个域引起同节点其他协议重排。显式调整策略
顺序仍会进入预检和部署比较。

```text
生成并校验候选库存 -> 检查受影响节点 -> 持久化回滚日志
-> 应用配置和系统规则 -> 同一事务内 CAS 提交库存与正向日志
-> 撤销已移除节点的凭据 -> 清理日志
```

提交前失败时，已尝试应用的节点按逆序回滚。数据库应答丢失时，先等待写事务结束再回读
库存与日志。结果仍未知时交给恢复流程决定方向。库存已提交而清理失败时只重试清理。
启动和在线失败共用一个恢复循环。恢复期间允许 Agent 回连，拒绝新的部署。两份快照
均不匹配实际库存时保留日志和现场。

有部署 ID 的预检会先写入“尚未切换”标记，普通预览保留原标记。全部文件备份完成后，
节点以原子方式替换标记并开始切换。恢复时按部署 ID 和原始下发目标找到对应备份。新版标记还会核对
备份的文件类型、路径和内容摘要，验证通过后才恢复。仅通过预检的节点无需回滚。新接入节点尚无旧库存文件时，不能用空文件代替丢失的备份。
回滚期间，单个离线节点不阻止其他节点恢复。部分失败时，将仍待处理的节点 ID 写回日志。
控制器重启后继续处理这些节点。若进度未能写入，原日志仍可用于重试。

Include 模式在接入和部署时检查受管路径。主配置和 Socket 不能占用候选文件、备份、
事务记录或受管资源的路径。Agent 和 SSH 在覆盖备份前重新检查主配置中的活动 Include
和 device 声明。预检后移除声明会使应用在切换前停止。读取旧库存时保留原记录。

SSH 操作按主机、端口和实际写入的文件路径加锁。同一主机上的节点可以使用不同的生成配置，
但不能覆盖其他节点的主配置、Socket、备份或 IRR 资源。配置与资源移除同时检查新旧库存，
未保存的接入测试也会占用候选文件对应的锁。

## 控制器生命周期

控制器初始化时校验数据库、库存、部署记录和 SSH 身份。每个控制器的 HTTP 请求和后台任务
使用各自的 Agent 队列及 SSH 身份。监听失败时释放数据库连接。监听成功后再开始恢复部署，
以便需要恢复的 Agent 先向主控注册。

关闭时先停止新增部署和定时同步，允许进行中的部署与回滚继续收发 Agent 任务。等写入结束后，
结束空闲长轮询及未完成的读取，关闭 HTTP 服务，等待审计写入，最后关闭数据库。重复调用
关闭方法会等待同一个结果。进程级的强制退出时限由入口维护。

## 数据所有权

MySQL 启动迁移在持有 `schema-migrations` 锁的连接上建表、检查结构并登记版本。表结构检查失败时不会写入该版本的完成记录。数据库已有更高版本时拒绝启动。

- MySQL `birdbox_state` 保存库存、认证、Agent 凭据、部署恢复日志、OSPF 草稿与独立拓扑坐标。
- `/var/lib/birdbox`：控制器 SSH 私钥、公钥、`known_hosts` 和一次性旧 JSON 导入源。
- 远端主配置：归用户所有。Include 模式只管理生成文件和主配置中的明确 include 行。
- Vue store：可丢弃的客户端快照，不是持久化来源。

接口和数据格式约束见 [数据兼容与迁移](data-compatibility.md)。
