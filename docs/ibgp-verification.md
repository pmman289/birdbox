# iBGP 工作区与部署验收

## 已完善

- 域及双端会话仍独立编辑；新增连接启停开关，停用状态直接解释为“已停用”。
- 两个域共用节点时，更新前一个域不会改变后一个域的协议声明顺序。只改另一端时，
  共用节点即使离线也不阻塞操作。
- 反向提交同一条邻接且省略会话 ID 时，按节点沿用原有会话。显式提交的已有会话 ID
  必须属于对应节点和邻接，以免地址、策略和认证设置被带到另一端。
- 完整节点候选包含动态 IRR Include；预检只比较本次域变更可能涉及的旧、新成员，移除成员也能查看旧节点上的清理差异。节点检查并发执行，各节点异常分别返回。
- 增量预检会比较每个节点实际将下发 bundle 与当前 bundle 的完整文本；只有变化的节点进入受影响集合、获取节点锁并执行远端 `bird.stage`/`bird.apply`，域内未变化成员不会连接或下发。新增、删除、启停或 scope 移动导致配置变化时仍会检查对应节点。
- 预检是只读操作，不再占用全局部署锁；它使用请求取消信号，草稿快速切换或浏览器断开时会立即撤销待执行/等待中的 Agent 任务，避免慢节点形成幽灵任务。
- 应用只对涉及的节点获取按 ID 排序的节点级联合锁，不再用单个失败节点阻塞全站；恢复日志记录锁定的节点集合，进程重启后按同一顺序恢复。
- Agent 变更任务按节点串行，后台状态查询可继续执行；`bird`/`birdc` 只读查询有 20 秒硬上限，超时返回 `AGENT_TIMEOUT`，不会无限占住 Agent 执行循环。
- 预检只读，不覆盖输入的密码、端口、策略或已保存快照。响应必须同时匹配域、草稿签名和库存版本；过期成功和失败均被丢弃。每次修改立即使旧预检失效，空域也可预检保存。
- 编辑时不再自动预检。点击“保存域”后弹出“保存前预检”，显示实际受影响节点及逐节点差异；确认后才应用这些节点。候选绑定库存 revision、哈希及五分钟凭证，应用仍完整预检，沿用 CAS、部署 journal 和回滚。
- 域切换、新建、离开工作区和关闭页面保护草稿；应用期间锁定编辑。切换取消后域选择器恢复原值。
- 冲突保留本地双端内容，可读取最新配置，选择采用远端或保留本地后重新预检。服务端域已删除时可将草稿作为新域；无法恢复的密码占位符清空，必须重新输入。
- 返回 iBGP 工作区时，未修改的域会重新载入最新库存。未保存的草稿保留原版本，对比后可将新增节点补入拓扑。运行状态只轮询当前邻接两端。
- 点击节点只改变选择。拖动结束后只提交该节点坐标，取消拖动恢复原位置。画布与连线共享位置计算，移动端拖动会从显示坐标转换回域坐标。布局写入独立记录，不占用部署锁、不改变库存版本。路由配置变化仍会使已预检候选失效。
- 修复移除连接按钮继承全行网格样式而掉到下一行的问题，逐节点成功结果使用节点名称和中文状态。

## 接口

- GET `/api/ibgp-domains` 返回 `inventoryRevision`。`domains` 包含画布可选节点和最新布局，`inventory.ibgpDomains` 保留已存成员。提交时仅加入选中的邻接端点，保留原有独立成员。空域不联系节点。
- POST `/api/ibgp-domains/preview` 接受可选 `inventoryRevision`；返回规范化域与会话、`affectedNodeIds`、受影响节点配置与差异、各端预览、检查结果、`previewId` 及 `candidateHash`。`configs` 只包含完整生成配置实际变化的节点。
- POST/PUT 原域接口支持 `mode: "apply"`、`previewId`、`candidateHash`、`inventoryRevision`。缺失或篡改已审核候选返回 `IBGP_PREVIEW_STALE`；库存变更返回 `STATE_CONFLICT`。原 API 客户端仍执行完整服务端事务预检。
- DELETE 支持可选库存 revision。布局 PATCH 合并提交的节点坐标，返回读取域时的库存 revision。
- 凭据、候选配置及差异统一脱敏，服务端从绑定快照恢复新输入的凭据。

## 验证与边界

- `test/ibgp-topology.test.js` 覆盖桌面和移动坐标转换、成员筛选及显式源地址的保留。浏览器用例检查拖动、点击、取消、重载位置和空域预检。双端手动填写地址后，校验各自配置中的对端地址。
- `test/ibgp-api.test.js`：真实 HTTP + 库存/事务服务 + 模拟 Agent；覆盖只读预检、独立端口/双栈策略/RR、候选一致性、停用恢复、移除成员清理、无部署布局保存、空域、CAS、凭证校验、新凭据脱敏恢复、完整 IRR Include、慢预检不持全局锁、节点失败隔离、超时/离线阶段化结果、回滚及重试。
- `test/agent-broker.test.js`：覆盖同一节点变更任务串行、后台读任务并发、取消/超时任务不可再次投递、批量升级唤醒后继节点。

### 历史验收记录

- 以下为此前版本的独立验收记录，当时 Node 全量 388 项，385 通过、3 跳过。Go 测试、静态检查和前后端构建通过。
- 生产日志审计：30 天主控 87,348 条记录中，error 10 条、warn 74 条；超时集中在 MoeDove-HK/UK/DE、Hytron-01、Aws-JP、Hytron-HK-04。`mdde` 的 `bird.inspect` 在主控超时前已由 Agent `ok=true` 完成，随后结果上传收到 Cloudflare `520`；确认根因是 Agent 结果回传单次尝试/超时窗口不一致，而非 BIRD 查询无限阻塞。
- `test/e2e/ibgp-management.spec.ts` 与原 `ibgp-workspace.spec.ts`：桌面/移动覆盖独立双端编辑、空域创建删除、失败保留、冲突恢复、过期错误、离开保护、取消域切换及 375/390/430px 几何检查；单独断言移除按钮与连接卡片同行；最终 10 项全部通过。
- `test/live/ibgp-live.spec.ts`：桌面和移动真实 HTTP 两项通过，不拦截域 API；拓扑连接→独立端口→预检不写入→确认应用→重新编辑→停用→等待删除完成后核对库存。使用模拟 Agent。
- `scripts/ibgp-e2e.sh`：Debian 12 隔离 Docker 网络中，两台真实安装的 Go Agent + BIRD 2.17.5 / 2.19.0 分别通过：同 ASN 邻居、1179/2179 独立端口、实际双栈路由、IPv4 Filter 拒绝而 IPv6 恢复、RR、引用保护、逐节点原生预检、CAS、启停恢复、成员范围清理及删除。原生 CLI `show bfd sessions` 在两端分别确认 BFD `Up`，未用 BGP 邻居状态推断 BFD。
- 验收 Demo 增加独立 iBGP 核心互联示例。保留原有验收编辑，运行态与部署为模拟 Agent。

没有修改生产节点、宿主路由或公共邻居。原生验证覆盖 Agent，未实测 SSH 部署、MD5/AO 握手或 BFD 故障收敛时间。长期压力测试不在本轮结果内。

```bash
npm run build
npm test
BIRDBOX_E2E_PORT=31021 npx playwright test test/e2e/ibgp-management.spec.ts test/e2e/ibgp-workspace.spec.ts
BIRDBOX_STATIC_URL=http://127.0.0.1:31011 npx playwright test --config playwright.static.config.ts test/live/ibgp-live.spec.ts
BIRD_VERSION=2.17.5 bash scripts/ibgp-e2e.sh
BIRD_VERSION=2.19.0 bash scripts/ibgp-e2e.sh
```
