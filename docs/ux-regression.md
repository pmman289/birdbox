# 控制台体验与原始场景回归

这张表沿用 `ad7e87f` 两轮评测的编号。第一轮覆盖 14 个操作体验问题，第二轮覆盖 21 个业务场景。其中 6 个场景原本符合预期，继续检查其行为是否保持。两轮有交叉，例如 UX-03 和 S14 都涉及批量升级。

## 先验收高风险操作

1. **S11 策略顺序**。把无条件放行放在拒绝无效来源的 Function 前面。编辑器应指出哪一步使后续规则失效，预检也要拒绝。手动调整顺序，确认生成的过滤器先判断来源再放行。取消确认，库存版本保持不变。
2. **UX-02、S18 接口范围**。在只学习 `eth1` 的 Direct 中清空勾选。指定模式须阻止预检。显式选择全部后核对通配规则，取消操作，再次打开仍为 `eth1`。
3. **UX-03、S14 升级恢复**。在 15 台示例中，8 台原已达标，MiniRouter 重新注册时版本不符，另 6 台尚未启动。待 MiniRouter 恢复后执行只读核对，再看确认名单。下一次提交应只包含未启动的 6 台，历史失败记录继续可查。
4. **S07、S08 失败与并发**。让 B 在 A 成功后拒绝写入，查看每台设备的处置结果。再用两个窗口独立新增不同前缀，预期合并后比最新版本增加 1 条、删除 0 条。两个场景都要检查请求、修订号和实际候选内容。

## 第一轮 · 操作体验

复测入口指向仓库中的测试文件。浏览器用例文件位于 [test/e2e](../test/e2e)，临时示例控制器用例位于 [test/live](../test/live)。

| 编号 | 复测动作与判定 | 主要覆盖 |
| --- | --- | --- |
| UX-01 | 分别把本地端口 179 改为 181、把 IPv4 导出从禁止改为全部。确认层显示对象、方向和前后值。只改端口不提示扩大导出，未测量的路由数不作推算。编辑后旧预检失效，取消不写入。 | [会话确认](../test/e2e/ebgp-management.spec.ts) · [变更摘要](../test/session-draft.test.js) |
| UX-02 | 切换 Direct 指定与全部模式，指定模式为空时不能确认。返回指定模式时可找回此前规则。停用有独立开关。 | [系统协议](../test/e2e/system-protocol-management.spec.ts) · [接口约束](../test/system-protocol-api.test.js) |
| UX-03 | 升级报告分开显示原批次与当前版本。核对不启动升级。离线、未知、已达标节点不进入续升名单，确认前变更版本会要求重选。 | [批量升级](../test/e2e/resource-design.spec.ts) |
| UX-04 | 在 320、390 等宽度连续触发通知，立刻点刷新。顶部按钮可点，预检状态靠近操作区，草稿保留，错误可关闭。 | [手机通知](../test/e2e/ebgp-management.spec.ts) |
| UX-05 | 将双栈示例链路 Cost 从 25 改到 35。检查 3 台、更新 2 台。A 不更新，B 有两处变化，C 有一处。展开未变行，取消并还原 25，执行范围归零。 | [OSPF 示例](../test/live/ospf-live.spec.ts) · [分段差异](../test/config-diff.test.js) |
| UX-06 | 分别构造仅 eBGP、仅 iBGP、两者同时异常。健康菜单可展开到会话，定位域、连接和异常端。读取前或失败时显示未知，跳转不丢当前草稿。 | [健康定位](../test/e2e/console-design.spec.ts) |
| UX-07 | 分别测试未输入、错误地址、查询中、有效空结果、特殊动作、无法解析及请求失败。成功时核对表名、协议、检查时间和原始行。多候选逐条显示。 | [路径查询](../test/e2e/dashboard-inspection.spec.ts) · [路由解析](../test/ospf-route-path.test.js) |
| UX-08 | 使 RTR 断开并保留 ROA 记录。节点标题及表头要能看到异常。本次检查时间独立显示，未知的成功同步时间保持未知。恢复后刷新告警消失。 | [RPKI 运行态](../test/e2e/rpki-management.spec.ts) |
| UX-09 | 用 Ctrl K 搜 Static 名称和完整前缀。无结果时沿用原词继续查。刷新后按当前库存恢复只读对象，丢失时回退并说明。定位记录不存关键词、草稿或配置。 | [资源定位](../test/e2e/resource-lists.spec.ts) |
| UX-10 | 同一时段搜索「预检 eBGP 会话」与 `sessions/preview`，对照请求编号。用 `demo_ebgp_0` 查协议名，按节点或对象 ID 精确收窄。相邻同候选预检只在页面折叠，展开后可逐条复制编号。 | [审计页面](../test/e2e/audit-design.spec.ts) · [审计查询](../test/database-audit.test.js) |
| UX-11 | 修改后恢复原值，分别核对表单、生成文本和运行态。无变化不重复保存，仅元数据变化不下发，需主动同步时显示重新下发及范围。 | [iBGP 意图](../test/e2e/ibgp-management.spec.ts) · [eBGP 意图](../test/e2e/ebgp-management.spec.ts) |
| UX-12 | 手机打开 iBGP 双端，对照端口、角色及导出策略。选择仅看不同，从字段定位到端点再返回。切换端点保留输入，错误字段可见。 | [双端交互](../test/e2e/ibgp-management.spec.ts) |
| UX-13 | 在 Define 修改未保存内容，连续查看两项下游引用，再进入编辑并取消。回到原引用列表时保留位置和草稿，不能触发自动保存。 | [引用往返](../test/e2e/define-management.spec.ts) |
| UX-14 | 390 × 844 首屏完整查看三台节点。搜索、异常数和筛选入口常驻，选中后出现批量操作。展开可见已选与筛选条件。检查减少动态效果偏好。 | [受管节点](../test/e2e/resource-lists.spec.ts) · [动效](../test/visual/motion.spec.ts) |


## 第二轮 · 从用户目标出发

| 编号 | 用户目标与复测结果判定 | 主要覆盖 |
| --- | --- | --- |
| S01 | 在会话内两次往返新建清单。保留协议名称、ASN、端口、地址族和策略顺序。新资源单独保存，返回后由用户选用，再次预检才能应用。 | [会话与 Define](../test/e2e/ebgp-management.spec.ts) |
| S02 | 解释为何会话已建立却没有导出。分别核对本地表、来源、已保存规则、目标导出和证据完整性。测试清单内、外及空结果。示例仅模拟静态路由，实际接收须另查对端。 | [导出排查](../test/live/ebgp-live.spec.ts) · [空态](../test/e2e/dashboard-inspection.spec.ts) |
| S03 | 清单混合精确、范围和附加匹配符。Static 列出可生成数、仅匹配数、排除项和默认动作。验证精确项生成 blackhole，匹配项仍可供策略使用。 | [Static](../test/e2e/static-management.spec.ts) · [清单投影](../test/static-define-routes.test.js) |
| S04 | 在同一台节点另建 IPv6 邻居。临时停止仅调用目标协议，修订号不变。持久停用后文件与接入前一致，重新开启后本地端口、上限、BFD 和扩展下一跳保持。 | [双栈会话生命周期](../test/ebgp-api.test.js) |
| S05 | 模拟一次提交后丢失回执。只读回查，不重复下发。核对成功后仅保留带修订号的最终反馈，结果不确定时仍有复核入口。 | [会话操作](../test/e2e/ebgp-management.spec.ts) · [回执边界](../test/e2e/receipt-boundaries.spec.ts) |
| S06 | 删除被引用的 Define 前定位会话、Static 和其他间接依赖。按节点、方向或地址族进入使用位置并返回。引用未解除时删除受阻且不下发。 | [引用与影响](../test/e2e/define-management.spec.ts) · [依赖检查](../test/resource-dependencies.test.js) |
| S07 | A 已写入、B 拒绝、C 仅完成预检。失败页需分别显示已回滚、未写入、未执行，并能核对同一请求。回执缺失时保留待核实，禁止把未知显示为恢复成功。 | [逐台反馈](../test/deployment-feedback.test.js) · [部署故障](../test/deployment-failures.test.js) |
| S08 | 两个窗口分别新增 /25 和 /26。冲突后对照最新清单，合并独立新增，确认相对最新版本为 +1 / −0。若拟删他人新增项，逐次要求明确确认。 | [清单冲突](../test/e2e/define-management.spec.ts) · [合并边界](../test/policy-editor-state.test.js) |
| S09 | 检查双栈 OSPF 域的草稿、预检、应用和路径。查询只用已生效拓扑。命中丢弃路由时展示动作、前缀、协议和配置入口。空结果、不可达、多下一跳分别处理。 | [OSPF 路径](../test/ospf-route-path.test.js) · [域操作](../test/live/ospf-live.spec.ts) |
| S10 | 只改 A、B 之间的一条 iBGP 连接，核对两侧本机与对端端口、指定侧的 RR Client 和导出策略。C 不在下发范围，外部 Peer 列表不混入托管邻居。 | [域与双端](../test/live/ibgp-live.spec.ts) · [iBGP 接口](../test/ibgp-api.test.js) |
| S11 | 无条件终止后存在 Function 时阻止启用及提交。明确列出终止步骤与无法执行的步骤，用户主动选择调序。条件匹配和仅执行可继续。旧库存仍可读取，允许停用和移除。 | [顺序校验](../test/policy-order.test.js) · [RPKI 顺序](../test/live/ebgp-live.spec.ts) |
| S12 | 同一来源不能指向两组出口。合法示例分配 200、201 两张表。预检逐台列出新增、保留、移除和跳过自身出口。核对内部匹配与网关例外，三台规则数分别为 4、2、2。 | [三台源地址出口](../test/source-policy-api.test.js) |
| S13 | 把第一组出口由 B 换到 A，B 拒绝时核对配置、系统规则、运行态及修订号。A 规则从 4 变成 2 再恢复原集合。重试后为 2、4、2。停用后均为 0，受管文件与初始一致。 | [迁移和回滚](../test/source-policy-api.test.js) · [运行态复核](../test/e2e/source-policy-management.spec.ts) |
| S14 | 复核恢复节点后只继续未启动的 6 台。确认名单、提交集合和逐台注册一致。模拟批次最终 15 台在线且版本匹配，整批重提为明确的独立选择。 | [升级恢复](../test/e2e/resource-design.spec.ts) |
| S15 | 首次接入选择 OpenWrt，依次核对等待注册、连接测试和保存。改名或更换设备参数后要求重测，纳管成功后清理安装信息。 | [节点接入](../test/node-onboarding.test.js) · [节点编辑](../test/e2e/resource-editors.spec.ts) |
| S16 | 区分测试展开、候选和已保存快照。来源异常时保留旧条数、快照时间及前缀。恢复后显示去重增删。确认时不二次查询来源。 | [AS-SET 页面](../test/e2e/define-management.spec.ts) · [快照接口](../test/define-api.test.js) |
| S17 | 移除会话前核对保留的共享资源。无引用 Peer 可删且不重复部署。有会话时提前说明阻塞原因并提供跳转。移除后对照其余协议的完整文件。 | [Peer 依赖](../test/e2e/resource-editors.spec.ts) · [会话隔离](../test/ebgp-api.test.js) |
| S18 | 清空指定接口不能隐式转成通配符。明确选择全部时提示当前和以后新增的接口，确认层与生成规则一致，旧通配配置仍可读。 | [Direct](../test/e2e/system-protocol-management.spec.ts) |
| S19 | 在同一对配置中增加路由表与 Kernel，差异为 +12 / −0。复核 Pipe 转入前缀与 Kernel 示例统计、明细及不匹配目标。演示数据不证明 Linux 245 表已安装。 | [差异计数](../test/config-diff.test.js) · [示例表集合](../test/demo-isolation.test.js) |
| S20 | 在 A 添加 IPv6 精确 /48 与另一条 /48+。只前者生成 Static。仅更改 IPv6 导出，刷新确认 IPv4 入站 Filter 和两个清单绑定，B、C 未收到写请求。 | [双栈分离](../test/ebgp-api.test.js) |
| S21 | 正常或强制移除后重新登录，按节点 ID 和原请求查找退役事项。可导出不含凭据的交接表。人工核对另记时间，复用节点 ID 不会误核销其他请求。 | [退役记录](../test/http-platform.test.js) · [交接与导出](../test/e2e/audit-design.spec.ts) |

## 复测方式与边界

- `npm run build` 与 `npm run typecheck` 验证服务端、网页、示例和测试工程。
- `npm run test:isolated` 运行隔离测试。MySQL 集成用例需要专用测试数据库。缺少连接时会跳过，内存库通过不能替代 MySQL 验收。
- `npm run test:e2e` 覆盖桌面和移动端浏览器操作。常规运行跳过显式启用的一小时压力测试。
- `npm run test:demo` 使用每例独立的临时控制器、库存和模拟 Agent，覆盖真实 HTTP 请求、预检、确认、回读及取消。部分用例专用于示例环境。不要把示例用例指向生产。
- `npm run test:visual` 验证不同视口、主题、键盘焦点、动态效果、溢出和资源加载失败后的恢复。

### 需要独立环境核实的事项

- **对端接收**。用已授权的独立测试对端，对照本地表、BIRD 导出和对端接收前缀。至少选择一条允许、一条不允许的前缀，核对地址族、长度和来源。
- **内核与下一跳**。按同一时间点比较主表、Pipe 目标表和 Linux 245 表的前缀与下一跳，另外检查一个应被排除的前缀。详见 [Kernel 验证方案](kernel-export-policy-test-plan.md)。
- **节点运维**。设备重启、重新注册、实际服务版本、系统规则持久性和主机清理需用真实设备复核。页面展示的历史结果、当前读数和人工核对各自独立。
- **数据库与恢复**。在单独的 MySQL 测试库验证筛选、退役记录和部署事务，再按[生产准入检查清单](production-readiness-checklist.md)安排现场演练。本文没有执行任何生产环境变更。
