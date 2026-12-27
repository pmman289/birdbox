# IRR AS-SET 动态 Define

IPv4 和 IPv6 CIDR Define 可从 IRR AS-SET 获取前缀。节点使用控制器已提交的快照。手工来源、动态来源沿用相同的 BIRD 名称、节点作用域和依赖检查。表达式 Define 不支持 AS-SET。IRR 声明无法替代 RPKI 来源验证。

## 选择操作

| 操作 | 查询和提交行为 |
| --- | --- |
| 测试展开 | 按当前输入查询，只展示结果。不会写库存、下发配置或生成可用于提交的预检票据 |
| 预检并查看变更 | 新建动态 Define、修改地址族或展开参数时重新查询。仅修改名称、作用域或刷新间隔时复用已保存快照。修改间隔会重新安排下次刷新 |
| 立即同步并应用 | 在没有未保存修改的编辑器中按已保存来源重新查询，先预检并展示前缀增删。核对后还需选择“确认应用” |
| 确认应用 | 提交预检时看到的快照。确认阶段不重新查询 IRR。库存已变化或票据失效时重新预检 |
| 后台刷新 | 定时检查已启用且到期的动态 Define。获取新快照、核验并按需部署，无需交互确认 |

界面分别显示测试展开、待确认的候选和已保存的快照。可以查看最近成功时间、下次刷新时间和失败原因。前缀列表只读，搜索时最多显示前 200 条匹配记录，可导出完整列表。测试或预检失败时，先读已保存的时间和条数，再处理来源问题。来源恢复后重新预检，检查去重后的增删项和逐台差异。

## 数据模型

缺少 `entrySource` 的旧 CIDR Define 按 `{ "kind": "manual" }` 读取。动态 Define 的 `type` 为 `cidr4` 或 `cidr6`。下列 `entrySource` 使用示例集合名，部署时请填写已核实的实际来源。

```json
{
  "kind": "irr-as-set",
  "asSet": "AS64512:AS-CUSTOMERS",
  "server": "rr.ntt.net",
  "databases": [],
  "refreshIntervalSeconds": 86400,
  "prefixLimit": 10000,
  "allowMoreSpecific": false
}
```

| 字段 | 约束 |
| --- | --- |
| `asSet` | 转为大写，总长最多 127 个字符。可用 `AS-CUSTOMERS`、`AS64512:AS-CUSTOMERS` 或分层集合名 |
| `server` | 默认 `rr.ntt.net`。支持主机名、IPv4 或带方括号的 IPv6，可附 1 至 65535 的端口。只填写服务器地址，不带 URL 协议和路径 |
| `databases` | 留空使用服务器默认来源。可用数组或逗号分隔的名称。最多 32 项，单项最多 32 个字母、数字、下划线或连字符，转为大写 |
| `refreshIntervalSeconds` | 默认 86400 秒。生产范围 900 至 2592000 秒。缩短最小间隔的环境变量只对测试环境生效 |
| `prefixLimit` | 去重后的条数上限。默认 10000，可设为 1 至 100000 |
| `allowMoreSpecific` | 默认 `false`，仅匹配精确前缀。显式启用后为每个条目追加 BIRD 的 `+`，扩大匹配范围 |

`entries` 是前缀快照。`sync` 记录 `status`（`never`、`ready` 或 `error`）、`lastAttemptAt`、`lastSuccessAt`、`nextRefreshAt`、`error` 和 `contentHash`。快照由控制器生成。预检时提交自填的 `entries` 或 `sync` 不能代替查询结果。

## 展开规则

查询在控制器上执行。仓库的 [Dockerfile](../Dockerfile) 构建并安装 `bgpq4`。从源码运行时让控制器进程能通过 `PATH` 找到该工具，并能访问所选 IRR 服务。受管节点无需安装。

控制器通过参数数组启动进程，使用 `-h` 指定服务器、`-4` 或 `-6` 选择地址族、`-j -l birdbox_prefixes` 请求结构化前缀。只有指定数据库时才传 `-S`。解析流程如下。

1. 读取 JSON 对象中的 `birdbox_prefixes` 数组。兼容只有一个属性且该属性是数组的旧输出。缺少指定名称时不从多个属性中猜选列表。
2. 要求每项的 `exact` 为布尔值 `true`，`prefix` 为对应地址族的 CIDR。拒绝非精确模式、无效前缀长度和空结果。
3. 按配置添加更具体匹配符，按条目文本去重并检查上限。结果按数字感知的文本顺序排序，不自动聚合。`contentHash` 是已排序条目用换行符连接后的 SHA-256。

每个控制器同时最多执行 4 次展开。单次默认超时 45 秒，标准输出和错误输出合计最多 16 MiB。取消预览会终止相关查询。失败诊断只保留有限且经过脱敏的错误信息。

## API 和调度

以下接口使用管理员会话。对已有资源操作时应提交编辑器读到的 `inventoryRevision`。

| 请求 | 契约 |
| --- | --- |
| `GET /api/defines/editor-context?id=…` | 取得 `resource`、`references` 和 `inventoryRevision`。新建时省略 `id` |
| `POST /api/defines/irr/resolve` | 传 `type` 和 `entrySource`，也支持 `family` 为 4 或 6 的查询参数对象。返回 `entries`、`count`、`contentHash` |
| `POST /api/defines/preview` | 传完整草稿，编辑时附 `id`。需要重新展开原来源时传 `refreshSnapshot: true`。检查 `valid`、`resource`、`references`、`configs` 和 `changes` |
| `POST /api/defines` 或 `PUT /api/defines/:id` | 将预检返回的 `resource` 字段与 `mode: "apply"`、`previewId`、`candidateHash`、`inventoryRevision` 一并提交。新增返回 201，修改返回 200 |
| `POST /api/defines/:id/sync` | 自动化直接刷新已保存来源并按需部署。成功返回 `changed`、`resource`、`inventory`、`inventoryRevision`、`deployment` 和 `events`。此请求会写库存，不经过界面的确认步骤 |

`changes.addedCount` 和 `removedCount` 是完整增删数量，`added` 和 `removed` 各最多展示 200 条。只有 `valid: true` 的有效版本预检可用于确认。`candidateHash` 绑定预检候选，不能用前缀摘要 `contentHash` 替代。Define 预检缓存最多 100 项，最长有效 5 分钟。重启、淘汰、成功提交或候选变化后重新预检。预检、新增和编辑接口的请求体上限为 8 MiB。

调度器启动时扫描一次，之后按 `BIRDBOX_IRR_SCHEDULER_INTERVAL_MS` 扫描，默认每 60 秒。一次扫描逐项处理，到期的资源会在执行前重新检查。扫描不会重叠，控制器正在部署或恢复时暂缓处理。`nextRefreshAt` 表示到期时间，实际执行还受扫描周期和其他任务影响。

同一进程按 Define ID 合并同版本的直接同步请求。在途刷新使用不同版本时，手动请求可能得到 `TASK_BUSY`。调度器跳过正在刷新的资源。控制器关闭时取消仍在等待的调度查询，并等待已开始的写入结束。一份库存只运行一个控制器副本。

## 同步和部署

IRR 查询期间不占用部署锁。直接同步和定时刷新写回前重新核对地址族、启用状态、节点范围、来源、原有条目和同步状态，丢弃过时结果。即使前缀条目不变，成功同步也会更新检查时间和摘要，并可能推进库存版本。`changed: false` 时无需重新加载 BIRD。

启用后，动态 Define 作为独立片段分发。片段名由资源 ID 决定，目录位于节点活动配置旁的 `resources/`。例如，生成配置为 `/var/lib/birdbox/generated.conf`、资源 ID 为 `define_customer` 时，生成配置中包含下列语句。

```bird
include "/var/lib/birdbox/resources/define_define_customer.conf";
```

控制器同时比较主配置和片段内容。即使 Include 行不变，片段变化仍会触发受影响节点的预检和下发。控制器先检查各目标的完整候选，再逐节点切换版本、重载并提交库存。失败时按部署日志恢复。不要手工改写活动链接或删除版本、备份和恢复标记。详见[多节点预检](node-operations.md#多节点预检)与[核对部署恢复](node-operations.md#核对部署恢复)。

## 故障和重试

| 信号 | 处理 |
| --- | --- |
| `IRR_BUSY` | 已有 4 个展开任务。稍后重试，计划刷新不推进到期时间 |
| `IRR_TIMEOUT`、`IRR_LOOKUP_FAILED` | 核对服务器、端口、连接、数据库选择和工具诊断。来源查询异常可返回 HTTP 502，已保存的前缀仍保留 |
| `IRR_TOOL_MISSING`、`IRR_TOOL_FAILED`、`IRR_READ_FAILED` | 检查控制器运行环境中的 `bgpq4`、执行权限和输出读取状态 |
| `IRR_OUTPUT_LIMIT` | 输出合计超过 16 MiB。核对集合规模和错误信息，避免直接提高前缀上限 |
| `IRR_INVALID` 或前缀校验失败 | 检查地址族、集合名、数据库、上限和返回内容。空列表或非法前缀不会覆盖旧快照 |
| `DEFINE_PREVIEW_STALE`、`STATE_CONFLICT` | 重新读取资源和库存版本，对比草稿并重新预检 |
| `COMMIT_OUTCOME_UNKNOWN`、`DEPLOYMENT_CLEANUP_PENDING` | 核对库存和部署恢复状态。前者尚未确认，后者已经提交，均避免重复下发 |

测试展开或预检失败不会改写已保存快照。直接同步或定时刷新失败，在能够安全写回状态时保留旧前缀、上次成功时间和摘要，记录错误并安排下次尝试。查询失败按刷新间隔重试，查询成功后部署失败按刷新间隔与 15 分钟中的较短值重试。版本冲突、任务繁忙和提交结果待恢复时，控制器不会把旧请求的失败状态写入新版本。

## 验证边界

解析、进程限制、同步冲突与预检契约分别见 [IRR 解析测试](../test/irr-as-set.test.js)、[进程测试](../test/irr-process.test.js)、[同步测试](../test/irr-sync.test.js)和 [Define API 测试](../test/define-api.test.js)。[浏览器用例](../test/e2e/define-management.spec.ts)覆盖编辑与确认流程。

[多节点调度验收脚本](../scripts/irr-multinode-e2e.sh)使用模拟的 `bgpq4` 输出和隔离 BIRD 实例，涉及真实 SSH、远端临时账户及文件。只适用于获得授权的独立测试环境，不能据此判断生产注册库的可用性。
