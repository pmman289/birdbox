# 功能与验收追踪

各行以基线 fbcdd8d 为参照，具体结果由 TEST_REPORT.md 和 REVIEW.md 记录。每行含兼容目标、主要实现边界和可重复的验证入口。协议生命周期含新建、编辑、预检、保存/应用、取消、引用保护及删除，按原功能适用范围验收。

| ID | 业务与兼容约束 | 模块 | 验证入口 |
|---|---|---|---|
| A1 | 首次设置、可选令牌、登录限流、注销、密码轮换、多会话查看和撤销、过期清理、代理及 Cookie 边界 | auth、http/auth-routes、account-sessions | auth*、controller-settings、e2e/auth-shell |
| A2 | 主题跟随和记忆、键盘跳转、焦点恢复、草稿保护、慢请求和未知结果、明暗色及移动布局 | app、shared、dashboard-store | api-client、interaction-state、frontend-navigation、e2e |
| N1 | Agent 准备/重装/连接测试、一次性凭据交付、SSH 到 Agent、原 SSH 身份保护、普通退役和强制遗忘 | node-onboarding、node-removal、controller-ssh | node-onboarding、node-peer-edits、auth、resource-editors |
| N2 | HTTP v1 注册、心跳、轮询、结果归属、架构和校验、单个和串行批量升级、超时取消和退避 | agent、agent-broker、agent-release、node-executor | Go tests、agent-*、controller-lifecycle |
| B1 | 节点和 Peer 选择、筛选、健康、状态标识、会话运行时启停、路由/协议/路径明细、分页、事件和配置复制 | dashboard、session-runtime-routes | dashboard-*、session-control-state、ebgp-* |
| B2 | eBGP 双栈、链路本地地址、ENH、Channel、策略和高级选项，差异核对及回执丢失恢复 | sessions、bird-session、session-application-service | bird、session-*、ebgp-api、ebgp-management |
| B3 | iBGP 域、成员、双端邻接、反射器和策略、拓扑与布局 | ibgp、ibgp-domain、ibgp-application-service | ibgp*、bgp-ospf-compatibility |
| O1 | OSPF v2/v3 与双栈、区域、接口、口令、虚链路、草稿、只读渲染、应用和布局 | ospf、ospf-model、ospf-application-service | ospf*、topology-*、bgp-ospf-compatibility |
| O2 | 邻居、LSDB、接口、路由路径、环路/不可达、单节点失败隔离、缩放和触控 | ospf-runtime-*、topology、runtime-query | ospf-runtime-*、ospf-route-path、ospf-topology-pressure |
| R1 | 11 类资源目录、节点范围、拼音搜索、排序、过滤、引用/依赖、分页和表单验证 | resources、shared、contracts | resource-*、policy-references、define-references |
| R2 | Define 手工前缀/表达式和 IRR AS-SET、冻结快照、定时更新、排序；Function、Filter 及当前项内联策略 | policy-application-service、irr-*、bird-policy-* | define-*、irr-*、policy-*、current-filter-management |
| R3 | Static 标准/自定义、逐路由动作；Direct、Kernel 各族策略、Pipe 双向表及实时路由 | route-protocol-service、bird-static、bird-system-*、bird-pipe* | static*、pipe*、system-protocol*、route-protocol-review |
| R4 | 本地 ROA、RTR、RPKI 表及引用保护、状态和记录 | bird-rpki*、rpki-application-service | rpki* |
| R5 | 源地址出口组、系统规则计划、校验、撤销、运行/路由抽屉 | source-policy-*、agent/network* | source-policy*、Go tests |
| D1 | 完整 bundle 逐节点比较、原生检查、预检凭证、互斥、原子提交、部分失败回滚、重启恢复 | deployment-*、config-*、bird-file-transaction | deployment-*、config-*、bird-file-transaction、Go tests |
| D2 | 旧文件导入、版本迁移、未来版本拒绝、MySQL 事务与命名锁、数据备份和回退 | store、database、mysql-* | database-*、store、mysql、upgrade-safety |
| S1 | HTTP 权限、错误码、来源校验、日志脱敏、安全头、静态缓存、健康、指标、优雅退出 | http、observability、controller | observability、redaction、static-files、http-*、controller-* |
| S2 | 新增管理审计查询、过滤、稳定游标翻页和请求追踪，不泄漏脚本令牌和配置 | audit、http/audit-routes、database | audit、observability、e2e |
| I1 | 清洁安装、锁定构建、单实例 Compose、本地镜像、CI、演示及发布入口；不得发布或触碰生产 | Dockerfile、Compose、.github、scripts、docs | build、typecheck、配置解析、镜像构建 |
| BO1 | 受管 BIRD 2 全实例、接口、协议、路由表、ROA/ASPA 与导出路径排查，保留设备错误与部分巡检结果 | bird-operation-*、operations、bird_operations.go | bird-console、bird-operations、bird-demo |
| BO2 | 单协议处置、调试和 MRT，服务与日志、定时重载和确认撤销，核对身份、版本、磁盘和回读结果 | bird-operation-service、bird-service-command、bird_maintenance.go | bird-operations、bird-file-transaction、Go 操作测试 |
| BO3 | 三段原生配置、候选预检、受管文件漂移、重新同步与停服修复 | bird-extension、bird-config-service、deployment-*、bird_repair.go | bird-config、bird-demo、Go 修复测试 |
| BO4 | 同事务保存路由历史，命名、比较、取回和整版恢复。阻止跨接入目标重放，保留管理身份和草稿 | bird-history、store、source-policy-tasks | bird-config、bgp-ospf-compatibility、source-policy-tasks |
