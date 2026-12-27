# 跨模块契约

- HTTP 基址保持 /api，浏览器使用 HttpOnly 会话，Agent 单独验证。JSON 管理响应统一走 admin-json，脚本交付和 Agent 任务专有契约。错误保持 error、code、可选 events 和 deployment。非 JSON 脚本不进入日志。
- 写操作的 inventoryRevision、previewId 和 candidateHash 按已有用例传递；前端冲突保留草稿，未知回执先只读核对。预检或运行查询传 AbortSignal，提交阶段断开浏览器不取消部署。
- DashboardResponse 保持 inventory、selection、health、runtime、events 和配置字段。eBGP 不纳入 iBGP 托管的 Peer。保持 /api/session 旧别名及独立节点运行读取。
- 新增 GET /api/audit/page，保留 /api/audit/events。参数及返回类型在 packages/contracts/src/audit.ts。按 id 倒序、排他 before 游标、十进制字符串 ID；全文搜索仅限路径与请求号。管理员、匿名和系统类别独立于成功或失败。
- Agent 维持 URL、凭据和 v1 响应语义，新增能力必须双向兼容。部署服务独占远端写入、日志及撤销，数据库层独占版本升级和跨键事务。
- 浏览器工作区保留关键 id、birdbox:* 事件、回执与草稿方法。SessionEditor 接受 active；隐藏工作区停止后台预检。共享颜色、间距、缩放和焦点样式以 CSS 变量统一。
- HTTP 正文默认上限为 128 KiB。会话、Kernel 和 Pipe 的预检与写入取 1 MiB，Static 取 4 MiB，Define、OSPF、iBGP 含布局取 8 MiB，Agent 任务回执取 20 MiB。代理要放行对应大小。安装凭据下载只允许 GET，HEAD 一律返回 405 且不占用次数。
- 新建 Peer 可提供 candidateId，格式为 peer_ 加 24 位小写十六进制字符串。网络中断后先核对该标识下的已保存对象，再决定是否以相同标识重试。轮换凭据必须收到可用的准备脚本才可展示交付完成。
- MySQL 的 BIRDBOX_DB_SSL 仅允许显式 true 或 false。开启时要求 DNS 名称，强制检查 CA 和主机身份。错误配置必须中止启动。

## 同版本资源操作

资源 editor-context 一次性返回库存版本、已保存资源和 scopeNodes（仅 id、name、routerId、transport）。只有原 ID 或显式 null 才能作为重新核对结果。删除使用快照内已保存范围。成功预检以非空票据和候选摘要、当前版本、匹配资源编号、有效的逐节点结果为准。写入凭据和状态回传在缺少必要字段时不得清空草稿。

## 预检与交接

- 浏览器向 POST /api/*/preview 发送 32 位十六进制 x-birdbox-review-id，并核对成功响应原样回传。反代必须透传该请求和响应头。凭证仍由独立的 previewId、candidateHash、版本和领域校验组成。
- OSPF 草稿保存返回 savedAt，并按域核对草稿、版本和生效状态。只删除草稿传 draftOnly，不删除已生效的域。iBGP 返回变更配置与 unchangedNodeIds，两者并集与新旧成员范围一致。
- 重装、升级脚本、切换管理方式均由当前页面携带 inventoryRevision。SSH 迁移凭据绑定 SSH 目标和 BIRD 路径。旧的未绑定凭据不能用来切换。
- 单节点升级替换完成返回 202，等待同一实例 90 秒内重新注册目标版本。批量上限 100。回执未知或新版本不符时停止后续升级。agent_upgrade_status 保存最近一次单项和最近一批的有界摘要。

## 2026-12-27 · BIRD 2 运维

- [运行契约](../packages/contracts/src/bird-operations.ts)定义 30 项查询和 19 项控制。`GET /api/nodes/:nodeId/bird/query` 使用操作标识和字符串参数。控制通过 `/bird/control/preview` 取得有效期 90 秒的单次预检，再向 `/bird/control` 提交原参数、版本、`previewId` 和 `candidateHash`。回读结果分为 `verified`、`accepted` 和 `unverified`。
- [配置契约](../packages/contracts/src/bird-history.ts)涵盖文件核对、原生编辑、重同步、停服修复、历史标记和整版恢复。配置预检 5 分钟内有效。整版恢复还需核对系统规则待办。历史响应和导出配置沿用统一脱敏。
- Agent 协议仍为 v1。`bird.query`、`bird.compare` 用于读，`bird.control`、`bird.repair` 用于独占变更。缺少能力时提示升级。操作请求不接受脚本、命令行或自选服务路径。见[接口清单](../docs/bird-operations.md#接口与验收)。
