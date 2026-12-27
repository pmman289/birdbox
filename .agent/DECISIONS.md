# 技术决策

1. 沿用 Node 24、严格 TypeScript、Fastify、Vue 3、Go、MySQL 8.4 和 BIRD 2。现有单控制器与节点锁有明确的顺序约束，引入跨实例协调、消息系统或迁移数据库会增加升级风险。保留有回归依据的协议语义，重建控制面、交互、队列和存储边界。
2. 将用户未提交的控制台工作固定为可重现基线；可在单独分支恢复原始内容。没有把旧截图、临时密钥、运行目录和生产配置纳入构建。
3. 全局可查的审计采用主键游标，不跨请求依赖 offset 或浏览器持有全量日志。旧 API 继续兼容。审计元数据与可能包含配置的运行事件分开处理。
4. 桌面采用侧栏和可见健康、节点操作区；窄屏使用紧凑导航。保留中文术语与原交互深度，按真实数据提供故障和空态。所有候选配置来自实际服务。
5. 可执行程序、安装和生产操作的验证遵守用户 Hyper-V 约束。可在本地运行的范围为真实浏览器测试、可信构建和隔离单测。无 broker 时不在宿主回退执行应用或安装器。

6. [Fastify 的 requestTimeout](https://fastify.dev/docs/latest/Reference/Server/#requesttimeout) 限制接收完整请求，独立于处理时限。设置请求/头部上限并继续支持长轮询和分钟级提交。[默认 JSON 解析器](https://fastify.dev/docs/latest/Reference/ContentTypeParser/) 处理非空 JSON，兼容原无正文的注销/删除。审计积压限制在 2048 条，超载或写入失败计入指标并告警。
7. Vite 使用内容寻址的工作区模块、固定入口和样式清单，保留版本化应用地址，消除仓库内独立拼音包。控制台仅在认证后加载，工作区仅在首次访问加载，出错需显式确认整页重载。桌面保留固定导航，移动端让位于内容。
8. 快照可带 healthScope=selected。先读取当前节点，后台读取其余节点并仅合并同版本结果。不同浏览器在同版本内共用未完成的检查。每轮最多并发 12 个节点，每个节点的常规健康检查超时 5 秒，整轮 15 秒，避免不可达节点拖延全部响应。保留旧请求的完整读语义。
9. 本次版本标识 0.39.0-alpha.1 未发布。Compose 保留原部署入口，增加本地源码合并文件，按 [Compose 文件合并规则](https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/) 跟随主文件解析路径。Docker 和控制器的 Agent 版本取同一来源并检查一致。更新到仍在[维护窗口](https://go.dev/doc/devel/release)的 Go 1.26 构建，保留 go.mod 最低兼容要求。
10. 根据 [mysql2 上游公告](https://github.com/advisories/GHSA-f763-mv98-7rv9) 升级驱动到 3.27.0，原有数据库关系、连接和备份仍然兼容。CI 使用隔离的 [MySQL 服务容器](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers) 和 [Chromium](https://playwright.dev/docs/ci)，只在本地构建镜像，CI 不推送。
11. 认证状态、密码操作和事务分层。新记录采用 [OWASP scrypt 建议参数](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt) 的 32 MiB 档，使用 [Node 内置 scrypt](https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptoscryptpassword-salt-keylen-options-callback)。保留旧默认参数及无 params 记录验证，仅在成功登录时更新已知旧默认值。本次变更不重置有效数据库会话。每个控制器最多 2 个并发派生和 16 个等待者，密码派生不持有数据库锁。

## 重装和连接身份

生成 Agent 重装脚本保留现有凭据。新凭据第一次注册才转移接单权，以持久化的发行位置防止重启后旧凭据反向接管。旧凭据可发送兼容心跳、完成已接受的任务和重试回执。新任务、待确认任务、连接在线时间和后续安装链接均核对所属凭据。回迁需再次生成安装脚本。新旧主机使用同一凭据副本仍不可区分，操作员应当为不同主机单独生成凭据。恢复失败时允许在重试间隙完成交接，不得与正在切换或回滚的部署并行。

SSH 默认身份禁用控制套接字复用。托管身份初始化时在私有目录分配新前缀。按 [OpenSSH 配置](https://man.openbsd.org/ssh_config.5#ControlPath)、[连接标识计算](https://github.com/openssh/openssh-portable/blob/master/readconf.c)、[监听临时文件](https://github.com/openssh/openssh-portable/blob/master/mux.c) 和 [Linux 套接字路径限制](https://man7.org/linux/man-pages/man7/unix.7.html) 预留长度，较深目录采用普通 SSH 会话。连接名中的 %C 无法区分登录地址相同的私钥和 known_hosts。

## MySQL 连接身份

依据 [mysql2 的 TLS 连接实现](https://github.com/sidorares/node-mysql2/blob/master/lib/base/connection.js)、[Node 身份检查](https://nodejs.org/api/tls.html#tlscheckserveridentityhostname-cert)，结合所安装 3.27.0 驱动与 Node 24.24.0 的 TLS、net 实现核对。开启 TLS 时显式设置 rejectUnauthorized 与 verifyIdentity。驱动在 IP 字面量路径不传 servername，Node 可能使用 localhost 作为后备身份，因此只接受与证书匹配的主机名，保留原生 IPv4 和 IPv6 解析。拒绝拼写错误和 URL 内未解析的 TLS 设置。单元测试读取真实连接池配置，未验证外部 TLS 握手。

## 合并前的状态核对

OSPF 写入回执只能证明本次请求得到确认。域列表可能已被另一窗口修改。界面以通过版本核验的读回结果更新编辑基线，读回失败时继续保护未保存的修改。每次请求冲突对比均清空旧快照，防止重试失败后误选过时配置。

控制器将自身提供的 Agent 目标版本单独放在状态响应的顶层。最近的升级记录可能来自其他节点或旧版本控制器，不能用它决定当前节点是否需要升级。

## 2026-12-27 控制台视觉与交互重设计

- 在本地 `design/birdbox-console` 上基于 a3af4b1 重做工作区。使用顶部导航释放拓扑和协议表单的宽度，节点状态和快速跳转保留原有草稿保护。主色、键盘焦点和运动偏好由公共样式和主题初始化统一管理。
- 连接动效只表达最近观察到的已建立状态，不表达流量、速率或健康承诺。已知快照过期时停用 eBGP 连线动效，iBGP 只标记已经应用且双端状态都已建立的当前连接。OSPF 反向和折返路径按实际跳转绘制。
- 继续使用服务端协议和原有操作确认。批次结果、当前注册和主控目标分开呈现。审计已受理记录保留核对提醒。界面截图来自隔离浏览器场景，不能用于确认生产节点或批次。
- 将样式随 Vue 工作区分开加载，首屏继续用带版本参数的入口，异步样式采用和脚本相同的内容哈希缓存。拓扑控制条等跨工作区样式由控制台统一加载。Vite 会记住预载过的地址，网络失败后的重试需要等新样式表实际加载成功，再挂载视图。主题过渡按点击位置展开，浏览器不能读取站点存储时也在首帧应用系统偏好。
- 登录页的基础样式保留主题、焦点、表单、加载失败提示和减弱动态效果。将已登录视图规则移到 `apps/web/src`，协议和资源布局跟随各自模块，复用画布和表单放入控制台公共模块。以容器宽度决定 iBGP 字段分栏。拆分前后用相同 DOM 对比浏览器计算样式，避免文件加载次序改变窄栏布局。

## 2026-12-27 控制台换色

浅色和深色共用靛蓝主色，导航选中、可操作控件和键盘焦点与设备健康分开表示。运行正常、告警和失败仍对应绿、橙和红。开关圆点跟随面板底色，深色模式中能与浅紫色轨道区分。登录插画、站点图标和设备图形同步调整，无新增主题选项或存储键。

## 2026-12-27 · 运维覆盖与恢复

- 以 BIRD 2 已接入实例为范围。控制台覆盖设备上的真实运行协议，保留原有 eBGP、iBGP、OSPF 与资源向导。表单未建模的功能由每节点的原生片段承载。系统主文件、服务绑定和软件包仍由节点管理员维护。
- 运行操作明确到节点和协议，批量入口只读。预检后重读关键状态，加载磁盘内容前复核文件，识别 BIRD 数字回执。命令受理、状态核实与未知结果分开呈现。路由导出排查逐步给出证据，仍需对端验证接收情况。
- 系统服务独立于控制通道。停服修复只写入当前受管文件，先证明服务已停止并确认无控制套接字。修复后由管理员另行启动。保留部署方向，以便重启继续回滚或收尾。
- 利用已有状态表轮换 16 个版本，最多命名保留 4 个。仅 IRR 同步时间或状态改变不消耗历史位置。整版恢复经当前目标校验和完整部署产生新版本。设备移除或接入目标变更会永久标记相关旧版本。
