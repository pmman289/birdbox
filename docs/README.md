# Birdbox 文档

从 [用户操作手册](user-guide.md) 了解六个工作区。准备部署时先确认手头的源码或镜像版本。当前源码为 **`0.40.0-alpha.2`**。从工作树部署请按[本地构建](docker-deployment.md#本地构建)使用完整工作树。新环境的 `.env.example` 留空了两项数据库密码，请分别生成并设置。已有环境按升级流程保留原凭据。

## 部署与维护

| 任务 | 从这里开始 |
| --- | --- |
| 首次安装、设置入口、升级或回退 | [Docker Compose 部署](docker-deployment.md) |
| 规划维护窗口、核对数据和恢复未完成的部署 | [库存、审计与部署恢复](storage.md) · [数据兼容与迁移](data-compatibility.md) |
| 接入、检查或移除设备，处理旧 SSH 节点 | [节点接入、预检与恢复](node-operations.md) · [Agent 安装与升级](agent.md) |
| 核对网络、权限与灾难恢复演练 | [生产准入检查清单](production-readiness-checklist.md) |
| 构建和发布正式版本 | [镜像和 Agent 发布流程](docker-release.md) |

## 路由配置

- [BIRD 运维工作区](bird-operations.md) 提供巡检、路由排障、运行控制、停服救援、原生配置与版本恢复指南。
- [资源管理与路由协议操作](protocol-workflows.md) 覆盖策略引用、eBGP 会话、iBGP 双端和 OSPF 域。部署后到运行态确认邻接、路由表和转发路径。
- [动态 Define](irr-as-set-defines.md) 说明如何获取 IRR AS-SET、核对候选前缀并安排同步。
- [源地址出口映射](source-policy-routing.md) 说明如何核对逐节点规则变化、处理自动下发和手工任务，以及在缩小范围或删除映射后清理旧规则。

## 开发与验证

| 目标 | 参考 |
| --- | --- |
| 找到模块、状态所有者和故障恢复入口 | [开发架构](architecture.md) · [开发规范和验证步骤](development.md) |
| 理解配置生成、节点通信及任务投递 | [从库存生成 BIRD 配置](bird-domain.md) · [Agent 通信与故障恢复](agent-protocol.md) |
| 复核启动速度、配置生成和分页性能 | [性能对比说明](performance.md) |
| 按两轮评测复查控制台与实际操作场景 | [体验和场景回归表](ux-regression.md) |
| 设计回归、故障注入和现场演练 | [全流程测试计划](full-flow-test-plan.md) · [OSPF 用例](ospf-test-plan.md) · [Kernel 导出策略测试](kernel-export-policy-test-plan.md) |

目录内带日期的评审、重设计文档及 `*-verification.md` 记录对应版本的测试条件和观察结果。判断某个构建能否上线时，请对照该提交的实际验证记录，逐项核实仍需真实 MySQL、BIRD、容器或设备参与的检查。
