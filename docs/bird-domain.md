# 从库存生成 BIRD 配置

控制器将请求转换成 v31 库存，检查引用和节点约束，再按原始声明顺序生成每个节点的配置。预览、部署和恢复读取同一份库存。存储版本和回滚方式见[库存、审计与部署恢复](storage.md)。

## 配置生成流程

| 入口 | 职责 |
| --- | --- |
| [库存校验](../src/bird-inventory.ts) | 将兼容输入转换为协议记录，校验 ID、节点、iBGP 邻接、OSPF 端点和显式协议资源 |
| [策略选择与 BGP 端点](../src/bird-bindings.ts) | 按 ID 查找可用策略，检查地址族、ASN、IPv6 接口和扩展下一跳。库存与独立预览复用相同的会话校验 |
| [资源依赖](../src/bird-resource-dependencies.ts) | 分别解析持久化 ID 和手写标识符。用显式栈先检查环，再检查作用域、启用状态和声明顺序。出错时返回从使用者到错误声明的完整路径 |
| [节点资源](../src/bird-node-validation.ts) | 将全局资源与指定节点的资源分别索引。校验同一节点的协议、过滤器、表、ROA、生成标识符及 Linux 表号 |
| [路由表](../src/bird-routing-tables.ts) | 统一处理 Pipe 两侧、Static、Kernel、BGP 和源策略表。停用的托管资源保留表声明，同名同族的托管表只生成一次 |
| [逐节点渲染](../src/bird-render.ts) | 保留位置参数 API。将资源、系统协议、OSPF、Static、BGP 按顺序组合，同时收集所需 IRR 文件和 BFD 实例 |

资源 ID 绑定原始记录。即使另一节点存在同名 Define，它也不能替代所选 ID。手写 BIRD 源码中的名称则根据资源作用域解析。注释和双引号字符串不构成引用。未在库存登记的外部表及自定义源码需要目标节点预检。OSPF 的未启用节点草稿和当前未选策略模式的旧值可以保留，启用时重新校验。

在 include 模式下，系统配置负责 Router ID 和 Device，Birdbox 生成主片段与其引用的文件。legacy 模式下生成完整配置。旧节点字段不会自动创建 Direct 或 Kernel。单个节点仅在存在实际需求时生成一个共享 BFD 实例。

## 表与源地址出口

BIRD 的 IPv4 和 IPv6 主表分别是 `master4` 和 `master6`。同一节点的通道路由表只能属于一个地址族。BGP 的 IGP 表可指向另一地址族，用来解析下一跳。双栈 Kernel 可以在两个地址族中复用同一个 Linux 表号，每个地址族内只允许一个活动同步协议。

这些规则核对了 BIRD [v2.17.5 对应的上游提交](https://github.com/CZ-NIC/bird/commit/4883ba8654f1bd2b948fd841528ef42182002301)。主表在 [rt_preconfig](https://github.com/CZ-NIC/bird/blob/4883ba8654f1bd2b948fd841528ef42182002301/nest/rt-table.c#L2387-L2393) 中创建，配置提交经 [rt_commit](https://github.com/CZ-NIC/bird/blob/4883ba8654f1bd2b948fd841528ef42182002301/nest/rt-table.c#L2877-L2909) 按名称查找和重配。通道地址族约束来自[核心语法](https://github.com/CZ-NIC/bird/blob/4883ba8654f1bd2b948fd841528ef42182002301/nest/config.Y#L292-L297)，IGP 表有[单独的 BGP 语法](https://github.com/CZ-NIC/bird/blob/4883ba8654f1bd2b948fd841528ef42182002301/proto/bgp/config.Y#L432-L440)。

[源地址出口](../src/bird-source-policy.ts)在新增组前先保留现有槽位、显式申请和作用域相交的 IPv4 Kernel 表号。每条策略保留 1,024 个优先级，分为 16 个组，每组最多 64 条。默认按资源 ID 选择起始块，避开手工偏移的完整区间。对齐位置用尽后再检索其他连续空隙。库存读取不重分配表号或优先级。变更组顺序时保留各组槽位，同组源 CIDR 的顺序决定组内优先级。

[源地址范围校验](../src/bird-source-selectors.ts)使用半开区间，正确表示 /0 和 IPv4 最大地址。排序仅作用于校验副本，避免修改实际规则顺序。网关冲突按地址二分查找，再按原有组顺序报告匹配。

## 本地复现

在装有项目依赖和 BIRD 2 解析器的隔离测试环境中执行下列单元测试。

```sh
NODE_ENV=test BIRDBOX_DOMAIN_BENCH=1 node --import=tsx --test --test-concurrency=1 test/bird-domain-performance.test.js
NODE_ENV=test node --import=tsx --test --test-concurrency=1 test/bird-domain.test.js
```

使用 Node 24.24.0 同机、同一批合成数据，预热 1 次后取 5 次中位数。耗时仅用于趋势比较，单元测试不依赖绝对时限。

| 输入 | 改造前 | 改造后 |
| --- | ---: | ---: |
| 300 个串联函数的依赖图 | 153.91 ms | 0.51 ms |
| 8,192 条 IPv4 源 CIDR 的完整库存校验 | 212.22 ms | 8.07 ms |

另有 12,000 层依赖链的正常和成环测试。混合协议用例以临时目录生成两节点的 include 和 legacy 配置，检查重载一致性，再由 Debian BIRD 2.17.5 的 `bird -p -c` 读取主文件和关联的 IRR、ROA 文件。此项验证覆盖语法和引用，未启动守护进程、连接邻居或修改内核路由。BIRD 3、其他版本及特定发行版编译选项仍需各自验证。
