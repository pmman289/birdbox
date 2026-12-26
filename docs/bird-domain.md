# 从库存生成 BIRD 配置

控制器将请求转换成 v31 库存，检查引用和节点约束，再按声明顺序生成各节点的配置。正式预检和提交都从请求构造候选库存。恢复时使用日志记录的变更前后快照和节点配置，先核对当前库存及其版本。存储版本和回退方式见[库存、审计与部署恢复](storage.md)。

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

## 协议与节点范围

- [iBGP](../src/ibgp-domain.ts) 按邻接生成双向会话。每端的邻居地址和端口优先取对端显式设置的本地地址和端口，缺省时使用对端成员地址和节点监听端口。IPv6 链路本地地址使用本端接口作用域。
- [OSPF](../src/ospf-model.ts) 同时支持旧的节点配置和链路、编辑器使用的成员和区域。旧链路推导出的区域只供编辑器展示。未修改的区域保留各节点原来的参数，单独加入域且没有该链路的节点不会因此获得区域配置。
- [Static](../src/bird-static.ts) 将启用的 CIDR Define 中的精确前缀绑定到节点，逐条使用覆盖动作或默认动作。超过 256 个前缀时只保存差异，渲染仍遍历全部精确前缀。停用的条目不会生成路由。覆盖数量和升级规则见[数据兼容与迁移](data-compatibility.md#静态前缀与策略)。
- Pipe 等多节点资源变更范围时，预检和提交都要考虑移出的节点与新加入的节点。删除使用已保存的节点范围。仅比较表单中当前勾选的节点会漏掉需要清理旧配置的目标。

## 表与源地址出口

BIRD 的 IPv4 和 IPv6 主表分别是 `master4` 和 `master6`。同一节点的通道路由表只能属于一个地址族。BGP 的 IGP 表可指向另一地址族，用来解析下一跳。双栈 Kernel 可以在两个地址族中复用同一个 Linux 表号，每个地址族内只允许一个活动同步协议。

这些规则核对了 BIRD [v2.17.5 对应的上游提交](https://github.com/CZ-NIC/bird/commit/4883ba8654f1bd2b948fd841528ef42182002301)。主表在 [rt_preconfig](https://github.com/CZ-NIC/bird/blob/4883ba8654f1bd2b948fd841528ef42182002301/nest/rt-table.c#L2387-L2393) 中创建，配置提交经 [rt_commit](https://github.com/CZ-NIC/bird/blob/4883ba8654f1bd2b948fd841528ef42182002301/nest/rt-table.c#L2877-L2909) 按名称查找和重配。通道地址族约束来自[核心语法](https://github.com/CZ-NIC/bird/blob/4883ba8654f1bd2b948fd841528ef42182002301/nest/config.Y#L292-L297)，IGP 表有[单独的 BGP 语法](https://github.com/CZ-NIC/bird/blob/4883ba8654f1bd2b948fd841528ef42182002301/proto/bgp/config.Y#L432-L440)。

[源地址出口](../src/bird-source-policy.ts)在新增组前先保留现有槽位、显式申请和作用域相交的 IPv4 Kernel 表号。每条策略保留 1,024 个优先级，分为 16 个组，每组最多 64 条。默认按资源 ID 选择起始块，避开手工偏移的完整区间。对齐位置用尽后再检索其他连续空隙。库存读取不重分配表号或优先级。变更组顺序时保留各组槽位，同组源 CIDR 的顺序决定组内优先级。

[源地址范围校验](../src/bird-source-selectors.ts)使用半开区间，正确表示 /0 和 IPv4 最大地址。排序仅作用于校验副本，避免修改实际规则顺序。网关冲突按地址二分查找，再按原有组顺序报告匹配。

[源地址出口服务](../src/source-policy-service.ts)在规则变化时按 Agent 节点汇总有效选择器。节点的 IPv4 IGP 地址与出口地址相同时跳过该组，同一网关地址只计一条目的地址例外。每个 Agent 最多接收 4,096 条规则。历史超额库存保留读取能力，本机和旧 SSH 的手工计划不受这项 RPC 限制。安装脚本、共享网关和旧服务更新见[源地址出口映射](source-policy-routing.md)。

## 首轮纯内存基准

以下记录用于追溯 Static 后续优化的原因。最终复测与其他性能指标见[性能验证](performance.md)。

使用同一份[单元测试](../test/bird-domain-performance.test.js)比较 `fbcdd8d` 和 `97b5e17` 的领域代码。测试环境为 Node 24.24.0、V8 13.6.233.17-node.66、Linux 5.15.167.4 WSL2 x64、AMD Ryzen 7 9700X，固定在逻辑 CPU 0。两版轮流先跑，共 5 轮。每版每轮启动一个新测试进程，每个场景预热 1 次、计时 5 次。下表取全部 25 个计时值的中位数，单位为毫秒。

| 场景 | `fbcdd8d` | `97b5e17` |
| --- | ---: | ---: |
| 300 个串联函数和一个引用末端函数的 Filter，检查依赖图 | 153.415 | 1.932 |
| 一个 local 节点，8 个映射集 × 16 个组 × 64 个 IPv4 /32，校验完整库存 | 198.097 | 9.561 |
| 一个 local 节点，32 个 Static 各绑定 256 个 /32，带旧式完整动作和空属性记录，校验完整库存 | 27.068 | 30.069 |

前两项的耗时明显下降。首轮 Static 样本中位数增加 3.001 毫秒，约 11.1%，各轮有波动。这组样本覆盖旧格式的 256 条边界。随后针对重复解析相同 CIDR 和重复构建未变化的映射进行了优化。

以上测量不含数据库读写、IRR 查询、BIRD 解析、Agent 通信或实际部署。耗时不能推算端到端延迟，local 节点上的大样本也不能用于判断 Agent 容量。测试断言只检查正确性。

<details>
<summary>每轮原始耗时，按采样顺序列出，单位为毫秒</summary>

| 场景与轮次 | `fbcdd8d` | `97b5e17` |
| --- | --- | --- |
| 函数 1 | 149.467 151.952 151.757 144.588 165.995 | 7.226 2.358 1.880 0.455 0.367 |
| 函数 2 | 182.907 153.415 166.691 153.023 161.099 | 7.567 2.367 1.889 0.487 0.387 |
| 函数 3 | 150.883 151.542 155.437 151.852 153.074 | 7.708 2.559 1.932 0.525 0.403 |
| 函数 4 | 158.719 172.457 164.271 158.972 154.317 | 7.811 2.828 2.101 0.641 0.604 |
| 函数 5 | 149.766 156.226 162.137 153.404 152.019 | 8.813 3.279 2.438 0.836 0.529 |
| 源地址 1 | 256.341 188.773 171.636 183.159 198.188 | 12.854 9.968 9.561 7.576 7.027 |
| 源地址 2 | 253.164 180.782 174.291 218.395 205.406 | 14.991 10.728 9.973 7.699 7.074 |
| 源地址 3 | 256.561 188.506 184.857 182.970 198.097 | 13.272 10.219 10.009 7.742 7.872 |
| 源地址 4 | 312.005 207.644 178.656 184.954 195.402 | 13.521 9.275 9.090 7.023 6.612 |
| 源地址 5 | 282.426 214.032 173.121 210.826 226.595 | 16.079 10.718 12.090 8.399 7.084 |
| Static 1 | 44.231 27.424 33.269 22.681 12.717 | 31.138 33.483 32.899 17.448 15.229 |
| Static 2 | 42.860 25.939 27.068 22.855 12.690 | 35.636 36.481 30.069 17.807 16.039 |
| Static 3 | 39.448 45.457 28.622 26.921 25.887 | 34.223 33.311 26.477 17.473 16.123 |
| Static 4 | 38.349 40.098 25.264 29.512 12.138 | 31.662 32.589 25.327 15.843 14.914 |
| Static 5 | 42.763 39.131 24.094 24.203 23.814 | 35.849 36.916 38.980 20.145 17.931 |

</details>

### 复验方法

在安装好项目依赖的 Linux 测试环境中，从含上述单元测试的项目根目录执行。下例使用两份只读源码，`BASELINE` 指向 `fbcdd8d` 的绝对根目录，`CURRENT` 指向待测版本的绝对根目录，默认为当前目录。两份源码均需能解析项目依赖。仅在临时目录中复制同一份测试文件并链接源码，输出的 TAP 文件包含环境和采样值。

```sh
work=$(mktemp -d) || exit 1
mkdir -p "$work/baseline/test" "$work/current/test"
printf '%s\n' '{"type":"module"}' > "$work/package.json"
ln -s "${BASELINE:?}/src" "$work/baseline/src"
ln -s "${CURRENT:-$PWD}/src" "$work/current/src"
cp test/bird-domain-performance.test.js "$work/baseline/test/"
cp test/bird-domain-performance.test.js "$work/current/test/"
for round in 1 2 3 4 5
do
  case "$round" in
    2|4) order="current baseline" ;;
    *) order="baseline current" ;;
  esac
  for side in $order
  do
    env -u BIRDBOX_TEST_MYSQL_URL NODE_ENV=test BIRDBOX_DATABASE_URL=memory: BIRDBOX_DOMAIN_BENCH=1 \
      taskset --cpu-list 0 node --import tsx --import "$PWD/test/helpers/isolated.js" \
      --test --test-concurrency=1 --test-reporter=tap --test-name-pattern='^BIRD domain performance' \
      "$work/$side/test/bird-domain-performance.test.js" > "$work/$side-$round.tap" || exit 1
  done
done
grep -H 'samples (ms)' "$work"/*.tap
```

首轮还对 `97b5e17` 的领域代码运行了该测试文件的全部两项测试，包含 12,000 层依赖链正常和成环检查，均通过。跨版本基准只选择了三个计时场景。

[混合协议语法用例](../test/bird-domain.test.js)另外生成两个节点的 include 和 legacy 配置，校验重新读取后的一致性并交给 `bird -p -c` 解析。此次纯内存复测未执行该用例。实际邻接、路由收敛及不同 BIRD 构建版本需要各自验证。
