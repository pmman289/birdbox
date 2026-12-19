# Birdbox 开发规范

## 本地环境

开发、CI 和生产构建统一使用 Node.js 24。服务默认监听 `0.0.0.0:3000`。

```bash
npm ci
npm run build
npm test
npm run test:e2e
npm run dev
```

Playwright 首次运行前安装与依赖版本一致的 Chromium：

```bash
npx playwright install --with-deps chromium
```

端到端测试默认使用 `public/` 下的构建产物。测试不同的前端构建时，设置 `BIRDBOX_E2E_PUBLIC_DIR` 指向包含 `index.html`、`styles.css`、`vendor/` 和 `migrated/` 的独立目录。此选项仅在测试服务入口生效。

### 演示环境

运行 `npm run demo:ospf` 或 `npm run demo:static` 可启动独立的演示控制器。默认地址为 `http://127.0.0.1:31000/`，用 `BIRDBOX_DEMO_PORT` 可调整端口。启动时先初始化管理员，随后才接受请求。两个入口都支持 `BIRDBOX_DEMO_PASSWORD`，自定义密码不会输出到终端。

静态路由演示支持从 `BIRDBOX_DEMO_INVENTORY` 加载快照。通过 `BIRDBOX_DEMO_HOST` 或 `BIRDBOX_DEMO_PUBLIC_URL` 对外开放时必须显式设置密码。演示服务使用内存数据库和独立的模拟节点，不执行本机或 SSH 节点命令，也不访问外部 IRR。正常关闭会移除本次运行的临时密钥。修改演示代码后执行 `npm run typecheck:demos`。

### 本地批量接入辅助脚本

根目录 `run-add-node.mjs` 用于通过本机 `http://127.0.0.1:3503/` 已初始化的控制器逐个接入测试节点。它通过 SSH 将控制器生成的脚本发送到目标节点，**会安装 Agent、修改节点配置并保存库存**。只用于已授权的测试环境，先确认本地服务、SSH 别名、目标权限和节点可访问的主控地址。

- 从本地凭据管理器为该进程注入 `BIRDBOX_ADD_NODE_PASSWORD`，不要把密码写入文件或命令历史。
- 设置 `BIRDBOX_ADD_NODE_TARGETS` 为 JSON 数组，例如 `[["lab-router-a","192.0.2.1"],["lab-router-b","192.0.2.2"]]`。每行第一项是已能非交互登录的 SSH 别名，也用于节点名称。第二项同时用作 Router ID 和 IGP 地址。
- 运行 `node run-add-node.mjs`。脚本等待 Agent 注册，检查连接后才保存。首个失败会中止后续节点，已完成的安装不会自动撤销。重试前核对节点服务和控制器库存，仅传入尚未接入的目标。

## TypeScript

- 新代码只使用 `.ts` 或 `.vue`，严格模式必须通过。
- 禁止 `any`、`@ts-ignore` 和 `@ts-nocheck`；边界数据使用 `unknown` 并在入口收窄。
- HTTP、认证、库存和持久化结构从 `packages/contracts` 导入，不重复声明同名类型。
- 类型不能替代运行时校验。HTTP、MySQL、JSON、SSH 和 BIRD 输出进入领域层前必须规范化。
- 持久化枚举使用字符串联合，不能依赖 TypeScript 数字 enum。
- 文件使用 `kebab-case`，Vue 组件使用 `PascalCase`，变量和函数使用 `camelCase`。
- 用户可见错误应带稳定 `code`；业务逻辑不得依赖中文文案匹配。

## 后端

- Fastify 路由只做认证、参数解析、调用 service 和映射 HTTP 响应。
- 新接口应声明 Fastify JSON schema，并同步更新共享契约和接口测试。
- 禁止在路由中直接修改库存数组或拼接 BIRD 配置。
- 远端变更必须经过 `DeploymentService`，使用部署锁、恢复日志、预检、CAS 和回滚。
- 预检和提交共用候选生成逻辑，资源更新保持原声明顺序。对比节点完整配置时包含独立片段，
  另行比较系统规则。预检只持节点锁，返回前核对库存 revision。新增远端步骤时同步实现
  正常应用、逆序回滚和中断恢复，并覆盖丢失提交应答的情况。
- 资源迁移必须遵循“显式资源优先、旧字段只读兼容”原则：升级或读取旧库存时，禁止根据节点级历史字段自动创建、覆盖、启用或下发 Direct/Kernel 等资源；只有库存中已经存在的资源，或用户在资源管理中明确创建的资源，才允许参与生成配置。任何自动生成资源的行为都必须先有迁移设计、开关、回滚方案和历史库存回归测试。
- 远端节点操作必须隔离失败影响：单节点预检、应用、状态查询或超时不得阻塞其它节点和控制器 HTTP 响应；健康汇总使用有界超时和逐节点错误降级。涉及单节点的操作只锁定该节点（跨节点变更才获取联合锁），不得用单个节点故障锁死整个控制器。
- SSH 参数使用参数数组或标准输入传递；不得拼接到 shell 命令字符串。
- 日志和错误响应不得输出 Cookie、控制器私钥、TCP-MD5/TCP-AO 密钥或完整敏感配置。
- 核心执行路径使用 `src/logger.ts` 输出 JSON 单行日志；日志至少包含操作、节点、结果和耗时，错误信息必须经过截断和凭据脱敏。
- 不新增 `if (pathname...)` 路径分发；按领域扩展 `src/http` 路由插件。
- 关闭流程必须等待正在执行的部署事务，不能在远端已应用但库存未提交时退出。

## Vue

- `AppRoot.vue` 是唯一根应用，不新增嵌套 `createApp` 入口。
- 服务端数据只通过 Dashboard store 和统一 HTTP 客户端读取。
- 表单草稿必须与 Dashboard 快照分离，不可直接修改持久化对象。
- 自动预检使用 debounce、AbortController 和草稿签名；过期响应不能覆盖新草稿。
- 移动端输入期间不得抢焦点、关闭键盘或重建当前输入组件。
- 超过 300 ms 的等待必须显示明确 loading；部署操作使用置顶等待框，局部预检使用区域遮罩。
- 表单失败要标记具体字段、展开所在区域、滚动到输入框并保留继续编辑能力。
- Dialog 关闭、异常和认证失效后必须恢复交互，不得残留 `inert` 或透明遮罩。
- 列表使用稳定业务 ID 作为 `key`；仅临时、不可重排的本地输入项可使用受控索引。
- 主题只通过 CSS 变量和应用壳控制，不在组件中硬编码两套颜色。
- 不使用 `v-html` 或 `innerHTML` 渲染服务端内容。

## HTTP 客户端

- 所有请求使用 `shared/api-client.ts`，默认携带 same-origin Cookie。
- 默认时限为读取 20 秒、只读预检 120 秒、普通写入 60 秒、部署 30 分 10 秒。
  按请求语义区分 POST 预检和部署，预检超时无需调和库存。
- `AUTH_REQUIRED` 统一清理 Dashboard 并返回登录页。
- `COMMIT_OUTCOME_UNKNOWN` 或部署响应丢失时，先刷新库存和节点状态，再由用户确认。
  `DEPLOYMENT_CLEANUP_PENDING` 表示库存已经提交。这两类结果都禁止自动重复提交。
- 组件卸载或选择变化时取消不再需要的 GET/预检请求。

## 数据变更

- 库存 schema 只能逐版本升级，不允许原地改变旧版本含义。
- 升级必须保持幂等，并使用 CAS 写回。
- 不要求用户清空数据库、删除数据卷或重建节点。
- 修改库存或认证格式时，必须增加历史 fixture 和高版本拒绝测试。
- 控制器 SSH 私钥与 `known_hosts` 是同一身份边界，任何一侧缺失都不得静默重建。

## 测试门槛

提交前至少执行：

```bash
npm run typecheck:server
npm run typecheck:web
npm run typecheck:demos
npm run build
npm test
npm run test:e2e
(cd agent && go test -race ./... && go vet ./...)
git diff --check
```

Playwright 使用监听回环地址的内存控制器和独立临时目录。浏览器测试服务在启动前替换
本机及 SSH 的子进程适配器。iBGP 双端用例将两份候选分别交给本机 `bird -p` 检查，
运行测试时需保证 PATH 中有支持的 BIRD。该测试不连接真实节点或重载守护进程。

执行 `npm run build` 后，可用 `npm run test:demo` 在桌面和手机上验收完整 HTTP 写流程。
每个用例启动一个只监听随机回环端口的控制器，使用独立的内存库存、临时 SSH 身份和模拟
Agent，用例结束后释放。这个入口忽略 `BIRDBOX_STATIC_URL`，也不加载需要真实 Agent 和
登录 Cookie 的 `test/live/static.spec.ts`。指定外部验收服务仍使用 `playwright.static.config.ts`。

OSPF 拓扑测试使用 20 个节点和 100 条链路的固定响应，检查编辑器加载、未修改状态、
节点及控件边界、缩放比例、实际平移距离、页面异常和横向溢出。常规套件运行 6 轮。
开启长测后每端再运行 360 轮。两个项目串行约两小时，也可以分别选择
`--project=desktop` 和 `--project=mobile` 并指定不同的 `BIRDBOX_E2E_PORT`。

```bash
BIRDBOX_RUN_LONG_E2E=1 npm run test:e2e -- ospf-topology-pressure.spec.ts
```

发布前还必须执行：

- MySQL 8.4 集成测试，不允许跳过；
- 涉及 BIRD 渲染时使用支持版本的真实 `bird -p`；
- Docker 镜像构建、健康检查、登录和历史库存升级演练；
- `npm audit`；
- 桌面 Chrome 与 Pixel 7 的关键流程和布局检查。

Node Test Runner 只执行 `test/*.test.js`；Playwright 用例放在 `test/e2e`，不能被普通单测命令重复加载。

## Code Review

按以下顺序检查：数据损坏与远端部署、认证与命令注入、并发一致性、秘密泄露、错误恢复、
历史兼容、移动端交互、可维护性和样式。测试结论必须说明实际覆盖范围，不能用窄单测替代
MySQL、BIRD、浏览器或容器级验证。
