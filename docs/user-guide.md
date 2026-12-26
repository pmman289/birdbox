# Birdbox 用户操作手册

本文面向使用 Birdbox 管理 BIRD 2 路由节点的网络管理员。文中的地址、ASN 和节点名称为示例，请替换为实际环境值。所有会改变节点配置的操作都应先执行“预检配置”，确认无误后再“保存并应用”。

## 1. 登录与界面

浏览器打开控制器地址，使用管理员密码登录。首次启动会进入初始化页面。若部署时设置了 `BIRDBOX_SETUP_TOKEN`，还需输入对应的初始化令牌。初始化完成后不再显示初始化入口。

主界面分为四个工作区：

- **eBGP 管理**：管理外部 Peer、eBGP 会话、路由策略和运行状态。
- **iBGP 管理**：按域管理内部 BGP，画布用于布局和选择邻接，配置同时编辑连接两端。
- **OSPF 管理**：创建 OSPFv2/OSPFv3 域、编辑链路和查看邻居及路由。
- **资源管理**：集中管理节点、Peer、Define、Static、Direct、Kernel、Function、Filter、RPKI 和源地址出口。

点击顶部的放大镜或按 `Ctrl + K`（macOS 上按 `⌘ + K`）打开“快速跳转”。输入工作区、资源类型、节点名或 eBGP Peer 的名称、地址、ASN，可以用方向键选择，按回车进入，按 `Esc` 关闭。

点击右上角状态灯可查看不可达节点、BIRD 未运行或会话异常的原因。月牙或太阳按钮可切换浅色与深色主题，选择保存在当前浏览器中。

点击右上角“设置”可以查看当前有效的登录会话，包括登录时间、最近活动时间、来源地址和浏览器信息。可以单独撤销某个会话，也可以一键撤销其它会话；多会话模式允许多人同时管理，不会因为另一台浏览器登录而把正在编辑的用户踢下线。

![eBGP 管理总览](images/ebgp-overview.png)

## 2. 部署控制器

### 2.1 Docker Compose

准备 Docker Engine 24+、Docker Compose v2 和一个 MySQL 实例。下载仓库后执行：

```bash
git clone https://github.com/pmman289/birdbox.git
cd birdbox
cp .env.example .env
```

编辑 `.env`，至少设置数据库密码和对 Agent 可访问的控制器地址：

```dotenv
BIRDBOX_IMAGE_TAG=latest
MYSQL_DATABASE=birdbox
MYSQL_USER=birdbox
MYSQL_PASSWORD=替换为随机密码
MYSQL_ROOT_PASSWORD=替换为另一组随机密码
BIRDBOX_BIND_ADDRESS=0.0.0.0
BIRDBOX_PORT=3000
BIRDBOX_PUBLIC_URL=https://birdbox.example.com
BIRDBOX_SECURE_COOKIE=true
```

检查并启动：

```bash
docker compose config
docker compose pull
docker compose up -d
docker compose ps
curl -fsS https://birdbox.example.com/api/health
```

`BIRDBOX_IMAGE_TAG=latest` 适合首次安装和验收。生产环境验收完成后建议固定到版本 tag 或镜像 digest，避免后续自动拉取未经验证的镜像。反向代理必须把 `BIRDBOX_PUBLIC_URL` 指向用户和 Agent 实际能够访问的地址；不能填写 `0.0.0.0` 或容器内部地址。

### 2.2 反向代理与 Agent 端口

Agent 采用节点主动回连，不需要开放节点入站端口。Compose 容器内部固定监听 `3000`，宿主机可以映射到其它端口：

```yaml
services:
  birdbox:
    ports:
      - "0.0.0.0:3500:3000"
```

此时 `.env` 应使用 `BIRDBOX_PORT=3500`、`BIRDBOX_PUBLIC_URL=https://birdbox.example.com`，并让反向代理转发到宿主机 `3500`。完整构建、发布和升级说明见 [Docker 发布与部署](docker-release.md) 和 [Agent 主动连接与升级](agent.md)。

### 2.3 备份、升级和回滚

同时备份 MySQL 数据和 Birdbox 数据卷。MySQL 保存库存、认证、Agent 凭据摘要和部署恢复记录，数据卷保存控制器密钥和 `known_hosts`。升级时执行：

```bash
docker compose pull birdbox
docker compose up -d --no-deps birdbox
docker compose ps
```

不要使用 `docker compose down -v`，除非确认要删除数据库和控制器数据。

## 3. 接入受管节点

### 3.1 新节点使用 Agent 模式

1. 进入“资源管理 → 受管节点 → 添加节点”。
2. 填写节点名称和 Router ID，确认默认会话端口。填写 IGP 地址后，新建 iBGP 和 eBGP 会话时可以自动带入本地地址。
3. 先选择 Linux 或 OpenWrt 系统预设。OpenWrt 和 iStoreOS 使用 OpenWrt 预设。展开“系统 BIRD 路径”可核对主配置、生成配置和控制 Socket。切换预设会重填这些路径。
4. 点击“生成准备脚本”。复制页面上的一键命令或完整脚本，在目标节点的 root Shell 中执行。节点须能从主控下载 Agent 并注册。
5. 脚本检查主配置、Socket 和全局 RPKI 文件，校验 Agent 下载，按需补上 include，再通过 `birdc` 检查并重载配置。已有生成配置会保留。环境文件位置和私有 CA 设置见 [Agent 接入说明](agent.md)。
6. 返回 Birdbox 点击“测试连接”。通过检查后，在 5 分钟内保存节点。修改参数、Agent 重新注册或库存发生变化后，要重新测试。

通过测试后保存时，系统会下发适用于该节点的全局配置和系统规则。如果没有需要下发的配置，则保留已安装的受管文件。

Agent 节点由主控通过 RPC 执行配置检查、预检和应用任务；节点无需公网入站 SSH。升级旧节点时，在原节点编辑对话框生成 Agent 升级脚本，确认 Agent 已注册后再切换连接方式。

编辑已有节点时，直接保存只会下发实际变化的配置。迁移 SSH 地址或端口时会检查新目标。重装后先测试连接，再点击“保存节点”，可将当前配置和 Agent 系统规则重新同步到该节点。

编辑节点或 Peer 时若有其他人改过库存，点击“加载最新版本并对比”。可采用最新版本，或保留草稿继续编辑。选择后需要再次保存才能提交。

### 3.2 OpenWrt 注意事项

OpenWrt 的一键命令兼容 `/bin/ash`，Agent 由 procd 管理。选择 OpenWrt 预设后会填入以下路径。

```text
主配置：/etc/bird.conf
生成配置：/etc/birdbox/generated.conf
控制 Socket：/var/run/bird.ctl
```

将生成配置放到持久存储中。OpenWrt 脚本会拒绝 `/tmp` 和 `/var` 下的生成配置路径。执行完成后运行以下检查。

```sh
logread | grep -i birdbox
birdc show status
```

### 3.3 旧 SSH 节点

旧 SSH 节点仍可修改公网 SSH 地址和端口，IGP 地址保持独立，避免把公网管理地址误用于 BGP 邻居。旧模式只用于兼容和升级，不建议新增。节点删除前，在线节点会先下发空的 Birdbox Include；永久离线节点需使用“强制删除”并按页面提示人工清理 Include 和公钥。

如果提示 SSH 部署目标已被占用，请检查主机、端口和实际写入的配置路径。主机名大小写、末尾的点、登录用户名和 IPv6 的等价写法不会区分目标。控制器不解析 DNS 别名。同一台服务器运行多个实例且使用相同的 IRR 资源时，请把各实例的生成配置放到不同目录。只改文件名仍会共用相邻的 `resources/` 文件和备份。旧库存里的重复记录仍可查看。若确认两条记录共用同一文件，请先核对引用关系，修正错误的目标地址或只从库存移除多余记录。保留仍在使用的配置和公钥。

## 4. 创建 eBGP 会话

eBGP 会话由“受管节点 + 外部 Peer + 会话配置”组成。

### 4.1 添加远端 Peer

1. 进入“资源管理 → eBGP 远端 → 添加 Peer”。
2. 选择所属节点，填写 Peer 名称、邻居地址、远端 ASN 和远端端口。
3. IPv6 Link-Local 地址必须带 `%接口`，例如 `fe80::1%eth0`；如果使用直连模式，也可以在会话高级配置中填写接口。
4. 保存 Peer。Peer 只描述远端，不会自动建立会话。

### 4.2 编辑会话

1. 返回“eBGP 管理”，选择受管节点。在 Peer 列表按名称、地址、ASN 或协议名搜索，选中 Peer 后点击“编辑配置”。
2. 填写 BIRD 协议名称、本地地址、本地 ASN、本地端口。地址留空时由系统按节点接口自动选择；默认本地端口为 `179`。
3. 在 IPv4/IPv6 页签启用需要的 Channel。IPv4 Channel 通过 IPv6 邻居传输时系统会自动启用 Extended Next Hop；IPv6 Channel 通过 IPv4 邻居时反向处理。
4. 在导入、导出策略中选择全部、无、指定 CIDR Define，或切换到自定义 Filter。策略步骤可以插入已作用于当前节点的 Function。
5. 在“常用会话参数”中设置 Multihop、BFD 等连接选项。展开“高级配置”可设置 Graceful Restart、TCP MD5/TCP-AO 和 Route Refresh。Add Paths、下一跳、表和限制在各地址族下分别配置。
6. 点击“预检配置”，在配置预览中核对当前会话的 BIRD 配置。预检期间可以继续编辑，修改后需要重新预检。
7. 点击“应用会话变更”，核对差异后点击“确认应用”。等待节点返回结果，不要在应用过程中刷新或重复点击。成功后运行详情会自动刷新。

![eBGP 会话配置和运行详情](images/ebgp-overview.png)

### 4.3 查看状态和路由

用“已建立”和“待关注”筛选当前节点的 eBGP Peer。在详情中点击“协议详情”查看对应 `birdc show protocols all <protocol>` 信息，点击“查看路由”可按 IPv4/IPv6 和导入/导出方向查看路由。统计中的 `—` 表示没有可用计数，`0` 表示已取得计数且为零。配置预览只显示当前正在编辑或选中的 eBGP 协议。

## 5. 创建 iBGP 域

### 5.1 创建域和布局

1. 进入“iBGP 管理”，点击“新建域”。
2. 填写域名称和内部 ASN。
3. 画布列出所有可选节点。可以先保存空域，未选用的节点无需配置 IGP 地址。已有域仍保留原来的独立成员。
4. 从节点右侧的加号拖到另一张节点卡片，或点一下加号，再点另一张卡片。选好两端后会打开双端会话草稿。反向选择同一对节点会打开已有连接，并定位到起点对应的会话。

#### iBGP 和 OSPF 通用画布操作

- **选点**　点击“添加连接”或“添加链路”，依次选择 A、B。也可以用画布左下角的“选择端点”列表。选错起点时点击 A 重选，按 `Esc` 或点关闭按钮可退出本次选择。
- **编辑**　点击连线，或从左下角的“节点与连接”列表中选中一条连接。手机上可从编辑器直接返回拓扑。
- **移动**　拖卡片只改变节点位置，拖空白处可平移视图。移动已保存域中的节点不会下发协议配置，也不会使预检失效。
- **缩放**　使用右下角的加减按钮，或按住 `Ctrl` / `⌘` 滚动滚轮。点击适应视图按钮可查看全部节点，原有坐标保持不变。需要找某一个节点时，可在左下角按名称定位。

从节点管理返回旧域时，未编辑的画布会刷新成员列表。若正在编辑，系统保留双端草稿。出现库存冲突后，加载最新版本并对比，选择保留本地草稿后即可看到新节点。

### 5.2 同时编辑双方配置

建立连接后，点击“同时查看双端”可并排编辑两端的协议名、本地端口、BGP 高级配置、IPv4/IPv6 Channel 和导入导出策略。

连接地址默认使用节点的 IGP 地址。若节点没有配置 IGP 地址，请在对应端手动填写。两端应使用同一地址族。修改地址会同步更新同域内该节点使用原地址的其他会话，保留已单独指定其他源地址的会话。

- Route Reflector Server 端打开“将对端作为 RR Client”。
- RR Client 端不需要勾选 RR Client；两端可以分别填写本端 RR Cluster ID。
- 在高级配置中设置 Graceful Restart、BFD、Capabilities、Next Hop 和策略步骤。
- 点击“保存域”打开“保存前预检”，查看两端生成的 BIRD 配置和受影响节点。确认应用前可以取消并继续编辑。修改配置后需要重新预检。

普通 iBGP 全互联适合节点数量较少的域；RR 架构适合大规模域。一个域可以建立多条邻接，但同一对节点不能复用完全相同的 TCP 五元组；修改本地端口时必须同步规划对端连接端口。

![iBGP 域画布与双端编辑](images/ibgp-domain.png)

## 6. 创建 OSPF 域

### 6.1 建立域和选择协议版本

1. 进入“OSPF 管理”，创建或选择 OSPF 域。
2. 可以直接连线，也可以先点击节点选择协议版本。OSPFv2 使用 IPv4，OSPFv3 使用 IPv6，两者可同时启用。
3. 为每个节点设置 Router ID、是否启用、BFD、Graceful Restart 和是否重分发 Static。

### 6.2 创建链路

1. 从起点的加号拖到另一节点，或点击“添加链路”再选择两端。
2. 在弹窗中选择两端接口，确认 Area 后点击“创建链路”。未发现接口时可直接填写，列表不全时可选择“手动填写接口名”。两个端点会在当前草稿中启用，尚未下发。新加入的节点默认启用 OSPFv2。
3. 默认接口类型为 `ptp`，适合项目默认的点到点 GRE/WireGuard 链路。需要广播、NBMA 或 PTMP 时在高级选项修改。
4. 在“两端共享参数”中设置 Area、Cost、Hello、Dead、被动模式和认证方式。展开“接口高级选项”，按节点名选择 A 或 B，分别填写邻居列表、优先级、重传、BFD 和认证密钥等端点参数。
5. 点击线路或 Cost 标签可编辑链路。两个节点之间有多条物理或隧道连接时，为每条连接分别建链。在“节点与连接”中可按接口区分它们。同一对节点的 Cost 在域内保持一致。

“重新排列”会在确认后覆盖并保存所有节点的位置。只想找回移出屏幕的节点时，请使用画布右下角的适应视图按钮。

![OSPF 三角拓扑和节点配置](images/ospf-domain.png)

### 6.3 Area、高级协议和策略

节点配置下方可以编辑 Area 的 Stub、NSSA、Summary、Default Cost、Translator、Networks、External 和 Stubnets。高级协议选项包括 RFC 1583 兼容、RFC 5838、Instance ID、ECMP、ECMP Limit、Stub Router、Tick、外部合并和 Graceful Restart 参数。

OSPF 的导入/导出策略使用和 BGP 相同的 Function、Filter、CIDR Define 可视化编辑器。重分发 Static 生成的 `if source = RTS_STATIC then accept` 位于用户插入步骤之前的倒数第二个固定步骤，避免跳过自定义 Function。

### 6.4 预检、应用和运行详情

“保存草稿”会保留编辑内容，不会下发配置。另一窗口保存了同一域时，可对比生效配置、已保存草稿和本地修改。保留本地修改之前请核对页面提示的密码来源。没有对应原凭据时，需要重新输入密码。

点击“预检并查看变更”检查完整 BIRD 配置，再点“查看应用计划”核对需要下发的节点。单独移动拓扑节点不会使已通过的预检失效。点击“应用”也会在需要时先预检。确认应用后等待节点返回。

点击运行详情中的邻居数、OSPF 路由数和 Area 数量可分别查看以下内容。

- 邻居数：查看 Router ID、状态、接口、地址和 Dead Time；
- OSPF 路由：查看前缀、下一跳和 Metric；
- Area：查看 Area 参数和接口归属。

点击“查询路径”，选择起始节点并输入 IPv4 或 IPv6 目标地址。弹窗沿用域内的节点位置，自动适配窗口大小，用箭头标出下一跳方向。可以缩放和平移视口，不能在弹窗内移动节点。

改动起始节点或目标地址会取消前一次查询并清空旧结果。查询最多读取 16 个节点。遇到环路、无法唯一确定下一跳或中途节点读取失败时，页面保留已查到的路由并显示停止原因。此时路径只显示已确认的部分。

![OSPF 运行详情](images/ospf-runtime-details.png)

## 7. 资源管理

系统先检查资源引用和受影响节点的候选配置。需要下发时，节点成功应用后才提交库存。作用域可以选择所有节点或多个指定节点。系统会递归检查 Define、Function、Filter、RPKI、Static 和 Kernel 的引用关系，阻止跨作用域引用、停用资源引用、声明顺序错误和循环依赖。

编辑或删除 Static、Pipe 时，如果库存已变化，界面会保留草稿。读取最新配置后，可采用服务器版本，或选择“保留草稿，重新预检”。创建请求超时后应先核对服务器记录，避免重复创建。

### Define

Define 是可复用的 BIRD 声明。CIDR Define 分为 IPv4 和 IPv6，只接受标准 CIDR，例如 `2a0a::/32`，不会把 `2400:cb00::/32+{}` 这类 BIRD 扩展语法当作 Static 路由。Define 可以被 Static、会话 Channel、Function、Filter 和 OSPF 策略引用。

CIDR Define 支持手工条目或 IRR AS-SET：填写 AS-SET、IRR Server、数据库、刷新周期、前缀上限和是否允许更具体前缀。控制器使用 `bgpq4` 展开，结果以独立版本文件下发，主配置只 Include 文件，避免主配置过大。展开失败时保留最近一次成功快照。

### Static

Static 是节点级路由资源，一个 Static 只属于一个节点。选择 CIDR Define 后，每个合法 CIDR 都会显示为列表项，可分别选择 `blackhole`、`reject`、`via 地址` 等动作，也可以使用统一快捷操作再逐条修改。每条路由可以填写 per-route filter block，例如设置 BGP Community、Local Preference 或 MED。Import 和 Export 默认分别为 `all`、`none`，但可以独立选择 `all` 或 `none`。

同一 CIDR 被多个 Static 使用时，标准路由动作必须保持一致；不同 Static 可以使用不同 Import/Export。修改被引用的 Define 后，引用它的 Static 路由列表会自动重新计算。

### Direct

Direct 用于从节点接口学习直连路由。一个 Direct 资源只对应一个节点，可以选择 IPv4、IPv6 和接口列表；接口列表为空表示匹配所有接口。没有 Direct，BIRD 不会从接口学习直连路由。

### Kernel

Kernel 用于把 BIRD 路由导出到 Linux FIB。Kernel 可以作用于多个节点或所有节点，分别选择 IPv4/IPv6、Import/Export、路由表、扫描周期和 persist，并可使用 Function/Filter 作为策略。没有 Kernel，BIRD 中的路由不会自动进入系统内核路由表。

![资源管理](images/resource-management.png)

![Direct 与 Kernel 资源](images/resource-direct-kernel.png)

### Function

Function 是可复用的路由策略步骤，可以在会话、iBGP、OSPF、Kernel 和 Filter 编辑器中快捷插入。Function 可以只作为源码引用，也可以声明为可调用函数。修改 Function 前应检查引用数量和作用域。

### Filter

Filter 是完整的 BIRD 路由过滤器。可在 eBGP、iBGP、OSPF 和 Kernel 策略编辑器中选择；Filter 内可以调用 Function、Define 和 RPKI `roa_check()`。保存前系统会检查递归引用和作用域。

### RPKI

RPKI 支持本地 ROA 文件和 RPKI-RTR Server，可分别启用 IPv4/IPv6 ROA Table，选择作用于所有节点或多个指定节点。文件模式要求用户先把 ROA 文件同步到目标路径；Server 模式要求目标节点能够访问 RTR 地址和端口。Filter 中通过 `roa_check()` 使用验证结果。

### 源地址出口映射

源地址出口映射把源 CIDR 按出口地址分组，并选择要下发的节点。每个出口组可自定义 Linux Kernel table，默认值只作为建议，避免与现有策略表冲突。Agent 节点会自动维护 `ip rule`、目的地址例外和 BIRD 出口协议；旧 SSH 节点会生成完整的 shell/systemd/OpenWrt 操作清单，供升级 Agent 或人工执行。

出口地址不能落在同组或其它组的源 CIDR 内，否则会造成策略路由递归；保存时会提示拆分源 CIDR 或更换出口地址。Agent 接管旧配置时会保留兼容规则，并补齐出口地址的 main-table 例外。

## 8. 变更安全和故障处理

预检过程中可以查看工作区或对话框内的进度。确认应用后请等待结果，避免刷新页面或重复提交。

若 eBGP、iBGP 或 OSPF 在应用时连接中断，页面最多用 10 秒核对服务端库存，不会自动重发变更。若已确认库存与预检一致，可继续检查节点运行态。无法确认时，请保留草稿，加载最新版本并对比，再决定是否重新预检。

以下问题可能导致预检失败。

- BIRD 协议名含非法字符或重复；
- IPv4/IPv6 Channel 均未启用；
- IPv6 Link-Local 缺少 `%接口`；
- 自定义策略未选择 Filter；
- Function、Filter 或 Define 作用域不包含目标节点；
- Define、Function、Filter 之间存在递归环；
- 节点上的 BIRD 主配置、Include 路径或 Socket 权限不正确。

应用失败时控制器保留库存并尝试回滚已经完成的节点。先查看事件日志和节点状态，再重新预检。节点离线时不要强制删除仍可能在线的配置；确认节点永久不可达后才使用强制删除。

## 9. 推荐操作规范

1. 先接入节点并确认 Direct、Kernel、BIRD Socket 和 Agent 状态，再创建 BGP/OSPF。
2. 用 Define 管理前缀集合，用 Function 管理可复用动作，用 Filter 组合完整策略；避免把大段重复源码复制到多个会话。
3. 先在单个节点作用域验证资源，再扩展到多个节点或所有节点。
4. OSPF 先建立单链路邻居，再扩展成三角或全网拓扑；每条隧道明确接口、Area、Cost 和认证。
5. iBGP 节点较少时使用全互联，节点较多时使用 RR；RR Server 和 RR Client 的角色按双方配置成对维护。
6. 生产应用前导出库存和数据库备份，记录预检生成的配置，并为关键变更保留事件日志。
7. Agent 使用 HTTPS 回连，限制注册脚本有效期和反向代理访问来源，不在聊天、工单或 Git 中暴露注册密钥。

## 10. 文档截图

手册中的界面图片位于 `docs/images/`。在仓库根目录运行以下命令，用 Playwright 打开本地构建的前端并生成演示截图。

```bash
npm run build:web
node scripts/generate-doc-screenshots.mjs
```

默认模式直接读取 `public/` 下的静态文件，浏览器模拟登录状态、库存和节点运行数据，无需启动控制器或填写密码。也可以用 `BIRDBOX_SCREENSHOT_URL` 指定开发实例的前端地址，API 请求仍使用演示数据。请勿使用生产地址。
