# Birdbox 开发与验证

先阅读[开发架构](architecture.md)确认变更涉及的工作区、应用服务和持久化记录。下文列出各阶段的入口与适用环境，实际结果需结合测试输出判断。部署和升级使用[部署手册](docker-deployment.md)。

## 准备独立开发环境

从仓库根目录使用 Node.js 24 和 npm，按 `package-lock.json` 安装依赖。构建服务端和浏览器产物不需要连接数据库或设备。

```bash
npm ci
npm run typecheck
npm run build
```

`typecheck` 依次检查服务端、Vue、演示代码、Playwright 配置及用例。单项入口为 `typecheck:server`、`typecheck:web`、`typecheck:demos`、`typecheck:e2e`。`build` 将服务端编译到 `dist/`，检查前端类型，通过 Vite 重建 `public/migrated/`。只改了控制台时可用 `npm run build:web`。

| 工作 | 额外依赖与约束 |
| --- | --- |
| 浏览器 | 按项目锁定版本安装 Chromium。Linux CI 使用 `npx playwright install --with-deps chromium`，另安装中文字体。布局截图受系统字体影响 |
| BIRD 解析 | 让测试环境的 `PATH` 能找到 BIRD 2。CI 使用 2.17.5，真实守护进程相关测试还需要相应的 `birdc` 与独立 Socket |
| 数据库集成 | 使用一次性 MySQL 8.4 库和独立账户。测试会写入状态、执行迁移并争用锁，禁止连接业务库 |
| Agent | `agent/go.mod` 声明 Go 1.22，当前 CI 使用 Go 1.26.x。竞态检测需要支持的系统、架构和 C 工具链 |

### 选择运行入口

- **演示环境**通过 `npm run demo:ospf` 或 `npm run demo:static` 启动。两个入口都先构建前端，再启动临时内存控制器。默认监听 `127.0.0.1:31000`，可设置 `BIRDBOX_DEMO_PORT`。两个入口共用模拟 Agent，禁用外部 IRR 解析以及本机、SSH 节点命令。静态路由演示支持从 `BIRDBOX_DEMO_INVENTORY` 加载脱敏快照。
- **设置演示密码**时，通过受保护的环境变量注入 `BIRDBOX_DEMO_PASSWORD`。使用自定义密码时控制台只打印提示。监听地址或公开 URL 指向非回环地址时，演示程序要求显式设置密码。演示服务关闭后临时库存失效。
- **联调控制器**时，`npm run dev` 使用 `tsx` 加载 `src/server.ts`，`npm start` 加载已编译服务端。两者都读取当前进程环境，默认监听 `0.0.0.0:3000`。先显式绑定 `BIRDBOX_HOST=127.0.0.1`，按[部署设置](docker-deployment.md)配置独立数据库、数据目录、节点和初始化令牌。正式控制器可自动执行旧库迁移和恢复，开发环境必须隔离生产卷、凭据与网络。

### 操作真实设备的边界

`run-add-node.mjs` 是单独的批量接入辅助程序。它会登录本地已初始化的控制器，通过 SSH 发送安装脚本，实际变更目标设备并提交库存。仅在授权实验网络使用，运行前核对脚本中的控制器地址、节点 SSH 别名及主控回连地址。`BIRDBOX_ADD_NODE_TARGETS` 接受由 SSH 别名和 Router ID 组成的二元数组列表。凭据由进程环境中的 `BIRDBOX_ADD_NODE_PASSWORD` 传入。遇到失败时先核对已安装程序、Agent 注册和库存，再决定哪些目标还需处理。

## 变更约定

### 共享契约与服务端

1. 新增业务代码使用严格 TypeScript 或 Vue 单文件组件。保持 `noUncheckedIndexedAccess` 和未使用符号检查。外部值以 `unknown` 接收并收窄，避免用 `any`、非空断言或关闭类型检查掩盖未验证字段。
2. 同步修改 `packages/contracts/src` 中的请求、响应及持久化类型。Fastify 路由校验参数、请求体大小和认证状态，将业务操作交给应用服务。错误提供稳定 `code`，调用方按代码决定是否重读、要求重新预检或保留草稿。
3. 预检与提交复用候选生成，按 ID 更新原声明位置。比较旧范围与新范围、主配置与独立片段，并单独比较系统规则。只读取消信号只传给可取消流程。增加部署步骤时同步补全日志、回滚、中断恢复和提交应答丢失的测试。
4. 控制器对 Agent 使用约定的结构化方法。SSH 通过参数数组或标准输入传递数据。控制并发、超时及输出长度，单节点失败需要保留可归属的错误。敏感配置、Cookie、安装链接、TCP-MD5 和 TCP-AO 凭据不得进入日志、审计、浏览器追踪或测试制品。
5. 变更库存格式时补旧版本夹具、幂等迁移、未来版本拒绝和并发提交测试。旧字段只作兼容输入，避免自动新增或启用 Direct、Kernel 等资源。历史库迁移及恢复约束见[数据兼容与迁移](data-compatibility.md)和[存储说明](storage.md)。

### Vue 与 HTTP

- 以 `AppRoot.vue` 为唯一应用入口，工作区由 `ConsoleShell.vue` 协调。跨模块事件在 `shared/events.ts` 声明。保留懒加载场景，验证登录前后、首次打开、离开再返回和注销时的清理。
- 将工作区专用样式放在对应模块。共用的表单和画布样式由控制台加载。首次打开、交替切换和样式加载重试后，检查表单在实际容器宽度下的列数。修改加载逻辑后，连同 Vite 构建产物一起验证。
- CSS 动效使用主题变量，滚动和视图过渡通过 `shared/motion.ts` 读取偏好。减弱动态效果时仍要能读出状态与操作结果。拖拽期间保持节点位置和点击范围一致。
- 采用统一的 `shared/api-client.ts`。默认读取时限为 20 秒，只读预检 120 秒，普通写入 60 秒，部署 30 分 10 秒。选择变化或组件卸载后取消无关读取，迟到响应还须核对当前请求、选择和草稿。
- 表单草稿与库存分离。预检绑定当前输入和版本，校验对象、节点范围、差异、验证结果与确认凭据。编辑发生变化后旧预检失效。模拟 `POST /api/…/preview` 成功响应时，用 `test/e2e/review-fixtures.ts` 的 `reviewHeaders(route)` 回传请求关联标识。
- 收到成功状态码后继续检查回执中的实体、版本和部署报告。`STATE_CONFLICT` 保留草稿并对比最新配置。`COMMIT_OUTCOME_UNKNOWN` 或丢回执时先只读核对。`DEPLOYMENT_CLEANUP_PENDING` 表示库存已提交，等待服务端恢复收尾。禁止自动重发可能已经执行的写请求。
- 为加载、空列表、局部失败、无权限和等待部署提供独立反馈。表单失败时展开对应区域、滚动并聚焦错误字段。保留输入光标与移动端键盘。对话框关闭或认证失效后检查焦点、`inert` 和遮罩是否复原。
- 列表使用稳定业务 ID，主题使用共享 CSS 变量。按内容区域宽度检查布局，覆盖长 IPv6、手写配置、横屏、触控和键盘操作。服务端文本通过 Vue 文本插值展示。

## 分阶段验证

选择与改动相符的阶段，记录源码版本、构建、环境、夹具、执行范围、失败和跳过原因。测试前核对所在环境的执行授权。涉及安装、应用运行、脚本执行或设备变更时，遵守现场的虚拟机和网络隔离要求。子进程守卫仅限制部分工具调用，仍需隔离系统和数据。

### 1. 类型、构建和受控单测

`npm run typecheck` 与 `npm run build` 覆盖编译边界。在允许的测试环境中，`npm run test:isolated` 预加载 `test/helpers/isolated.js`，为 Node 测试工作进程设置独立临时路径，过滤需要外部子进程的指定用例。进程守卫只放行受限的 BIRD 版本、语法和 Shell 语法检查。不要继承真实数据库 URL 或生产节点配置。

只回归某个前端状态模块时，可从仓库根目录直接指向纯单测。

```bash
node --import tsx --import ./test/helpers/isolated.js --test --test-concurrency=1 --test-reporter=tap test/ibgp-review-state.test.js
```

### 2. 浏览器与交互

先用 `npm run build:web` 生成与本次代码匹配的静态资源。浏览器在独立回环服务上运行。常规端到端测试默认占用 `31000`，与默认演示端口相同。端口冲突时设置 `BIRDBOX_E2E_PORT`，视觉测试使用 `BIRDBOX_VISUAL_PORT`。比较独立构建时，`BIRDBOX_E2E_PUBLIC_DIR` 指向含 `index.html`、`styles.css`、`birdbox.svg` 和 `migrated/` 的完整静态目录。

| 入口 | 覆盖范围 |
| --- | --- |
| `npm run test:e2e` | `test/e2e` 在 Desktop Chrome 和 Pixel 7 参数下跑 Chromium。含模拟响应和内存控制器。测试节点适配器可把候选配置交给真实 `bird -p`，不重载宿主守护进程 |
| `npm run test:demo` | `test/live` 中由 `playwright.demo.config.ts` 选择的流程。每例独立控制器和临时库存，使用模拟设备。外部站点和需要现场 Agent 的 `static.spec.ts` 不在此组 |
| `npm run test:visual` | `test/visual` 在八组窗口与主题组合检查布局并保留截图，包含窄屏、横屏和平板。用完整 IPv6 地址和十位数路由计数检查表格中的截断与换行。另验证动效播放、减弱动态效果、首次登录及切换工作区时样式加载失败后的恢复。输出到 `output/playwright/screens` |

[BIRD 运维](bird-operations.md)的演示用例由临时控制器和模拟节点提供，覆盖导出排查、协议处置、定时重载、停机修复、过期重新预检、发布和历史恢复。模拟导出使用静态候选和表单策略，无法代替实际 BGP 收敛或自定义过滤器验证。前端构建后可用 `npm run test:demo -- --grep 'BIRD 运维'` 单独运行。修改操作目录时，请同步更新 TypeScript、Go 和[两端共享的命令样本](../agent/testdata/bird_operations.json)。

视觉测试默认使用 Chromium。安装相应的 Playwright 浏览器后，可分别执行 `BIRDBOX_VISUAL_BROWSER=firefox npm run test:visual` 和 `BIRDBOX_VISUAL_BROWSER=webkit npm run test:visual`。结果保存在 `output/playwright/screens-firefox` 和 `output/playwright/screens-webkit`。Firefox 使用相同窗口尺寸和触摸事件，关闭其不支持的 `isMobile` 选项。

更新用户手册截图时使用下列两个命令。第二步会替换 `docs/images` 中的手册图片，提交前逐张检查标签、主题、裁切和敏感内容。

```bash
npm run build:web
npm run docs:screenshots
```

### 3. 长测和性能

- `npm run test:soak` 单独运行 OSPF 拓扑长测。常规套件用 20 个节点、100 条链路循环六轮。长测在每个设备项目运行 360 轮，单项目约一小时。可用 `npm run test:soak -- --project=mobile` 只测手机。记录实际完成的项目和轮数。
- `npm run bench:server` 使用独立单测测量领域计算和运行态分页。`npm run bench:browser` 通过 Chromium 采集登录、就绪时间和资源大小。保留环境和样本，按[性能对比说明](performance.md)对齐输入与统计口径。

### 4. 集成与发布

[CI 工作流](../.github/workflows/ci.yml) 在 Linux 构建环境准备独立 MySQL、原生 BIRD 解析器、ShellCheck、Go 与 Chromium。完整控制器测试入口是 `npm test`，会加载 `test/*.test.js`。MySQL 用例依赖 `BIRDBOX_TEST_MYSQL_URL`，缺少数据库或原生工具时必须核对跳过项。完整套件包含需要子进程和网络能力的用例，限符合条件的独立环境执行。

Agent 在 `agent/` 下执行格式检查、`go vet ./...` 与 `go test -race -count=1 -shuffle=on -cover ./...`。维护脚本另做 Bash 语法和 ShellCheck 检查。CI 还检查依赖审计、两种 Compose 配置、本地镜像构建及运行用户。

发布前对照[生产准入检查清单](production-readiness-checklist.md)单独核实数据库迁移、还原、镜像启动、安装升级、真实路由收敛和设备回滚。审查优先看数据与设备安全、身份和凭据、并发与恢复、向后兼容，再检查键盘与移动端操作、代码边界和维护成本。可用 `git diff --check` 检查补丁格式。
