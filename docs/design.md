# Octopus 设计

本文是 Octopus 功能与协议规则的唯一来源，只写现行设计。标“目标”的规则已由用户确定但尚未实现，标“待定”的不视为已确认。界面布局和字段见 [ui.md](ui.md)（前端唯一源码在 `apps/web/`），进度见 [roadmap.md](roadmap.md)，架构见 [architecture.md](architecture.md)。

实现现状：后端 `apps/daemon` 与前端 `apps/web` 按第 6 节的**连接器（`connector`）、凭证（`credential`）、应用（`app`）**三层统一模型实现（`schema_version = 'connector_app_v1'`，不兼容旧库），未实现的部分在各处标明，进度见 [roadmap.md](roadmap.md)。

**核心只有一条：所有功能和 Agent 之间的通信都是 cmd；Agent 之间的 cmd 经信箱投递。** 新功能、跨机器、动态更新都走同一条路径，不另建机制。

## 1. 概念

| 概念 | 说明 |
| --- | --- |
| 项目 / 频道 | 项目下多个频道；项目分内部、用户、外部三类（第 1.1 节）；用户项目和频道只能由用户创建；每个项目有 `default` 频道 |
| main agent | 每频道一个，负责直接面向用户对话、思考规划、任务拆解与 worker 统筹调度。接用户消息、计划与事件唤醒（一跳直达）以及 worker 回报；常规回复直接流式输出并自动脱敏落库，带附件、`ui` 交互块、`reply_to` 或单轮多条消息时用 `channel.post`；按需读取、搜索本项目历史，无事可处理时 `agent.sleep`；不执行具体命令或操作容器，没有 desktop，不能创建频道；跨节点协作通过 `peer.delegate` / `peer.complete` 完成 |
| worker agent | 由 main 派生，在独立 desktop 中执行具体工作（`shell.*`、`fs.*`、`browser.*`、`artifact.save`、连接器应用与绑定凭证），结果经 `outbox.send` 发回 main，结束后回收 |
| Agent | main、worker 的统称。模型由宿主 CLI 或 daemon 原生工具循环调用，业务工具走 daemon 的 cmd，不持有外部业务凭证（第 6.6、8 节） |
| desktop（工作台） | 执行命令的工作环境，和 Agent 相互独立：带常用软件包，`shell.*` 在这里运行；没有 AI key、凭证和 Agent 令牌，不挂宿主机目录，可联网，能访问宿主和 daemon（第 8 节），长期存在。只有 worker 有，每个一个，main 没有；desktop 之间不共享文件。工作区可回收，要留下的提交并推送 Git 或用 `artifact.save` 保存（第 8 节）；英文复数为 desktops |
| cmd | 功能的唯一形式，可以理解为改版的 REST 接口（第 4 节） |
| 信箱 | 每个 Agent 一对 inbox/outbox，是同一条逻辑消息的收发视图，承载 Agent 之间的 cmd（第 5 节） |
| 事件 | 核心模块，与凭证、应用、连接器并列：记录“发生了什么”，由模块代码发布，订阅者按各自的进度处理；和业务消息、执行记录是三种模型，互相引用但不等同（第 5.5 节） |
| 节点 | 一个 Octopus 实例。节点之间按出站与入站能力对等互联（不区分客户端/服务端产品形态）；来访节点凭令牌认证，认证主体是令牌，不是用户，也不是第三种 Agent 角色（第 3.1、6.8 节）。界面统一叫 Octopus，代码里残留的 conductor 命名待改 |
| 凭证（credential） | 节点内复用的认证钥匙串（4 类纯认证材料：`token`、`password`、`key`、`headers`），不含业务 API 地址或范围，只给 worker 经应用使用，由 daemon 的凭证模块统一管理（第 6 节） |
| 应用（app） | Agent 可调用的能力实例，分「已添加」（基于已安装连接器或内置 `peer`，配置凭证、业务选项与功能开关）与「内置」（`browser`、`fetch`、`artifact`、`daemon`、`ui`，不可删除）；每个应用是独立的授权与调用目标 `app:<name>`（内置浏览器为 `browser:<engine>`）（第 6.2.4 节） |
| AI provider（AI 提供商） | AI 提供商（OpenAI、Anthropic、智谱等）及其接入方式，供 Agent 和调用 API 的能力引用，不是 Agent 的目标（第 6.7 节） |
| 连接器（connector） | 从 HTTP(S) 接口地址安装的外部能力适配器（自动识别 OpenAPI 3.x JSON 或 MCP Streamable HTTP），声明自身版本、功能（`cmds`）与配置规范（`options_schema`），供用户创建一个或多个应用（第 6、6.2、6.3 节）。裸 `http` / `mcp` 是内部协议解析器，不再作为独立项展示在连接器列表。provider 一词留给 AI provider，不用于这个概念 |
| connection（运行连接） | 执行时的运行实例，只是实时状态，不是配置，用 `connection_id` 标识（第 4.4、6 节） |
| 工作区 | worker 的 `fs`、`shell`、Git 连接器共用文件目录（第 6.4 节） |
| 地址 | Agent 为 `<名称>.<频道 id>.<host>`，目标为 `<名称>.<host>`，Agent、目标、主机共用一套命名（第 3 节） |
| connection_id（连接 ID） | 有状态 cmd 首次返回，之后带上即可延续同一连接（第 4.4 节）。代码里仍叫 `session_id`，改名待做（免得和 Agent CLI 的会话 ID 混淆） |

### 1.1 项目分类

项目记录有 `kind` 字段，`project.list` 可按它筛选：

| `kind` | 是什么 | 规则 |
| --- | --- | --- |
| `internal`（内部） | 系统项目，只有 octopus 一个（见下） | 由系统创建，不能删除，也不能改分类；有 `default` 频道和 `main`，`worker` 按需派生；权限规则和其他项目一样 |
| `user`（用户） | 用户创建的普通项目，默认分类 | 只能由用户创建；创建时填名称（同一 host 下不重名），同一个弹窗里可选服务、自定义两个角色（ui.md 第 2.2 节；`project.create` 的 `services`，第 6.2.4 节），建出来都是这一类，并自动建一个名为 `default` 的频道（频道名只需在项目内不重名，第 3 节）。不做重命名，支持受保护的删除（第 6.7.1 节） |
| `external`（外部） | 其他节点上的项目（第 3.1 节） | M1 之后再做；节点间不浏览对方项目，远端同名项目不映射成本地项目（第 3.1 节），是否需要这一类待定 |

界面上内部项目不隐藏：项目切换面板把它列在分隔线下，带“内部”标签（ui.md 第 2 节）。分类不是权限，cmd 调用不受影响。

内部项目只有 octopus 一个（已实现）：

- **octopus**：Octopus 初始化时创建，用于自身维护和自我改进（第 8.1 节）。只有它能用宿主权限（第 7 节），自动执行默认打开，可以用 `project.update` 关掉。第 2、4.5、7、8.1 节写的宿主权限、`docker.*` 可见范围和自动执行默认值都只指它。
- 节点互联不建内部项目，没有专属的 main 或 worker，也不换个名字另建接待项目（第 6.8 节）。
- 升级和重启复用已有项目。
- 实现（最小版）：项目表 `projects(id, name, kind, auto_run, created_at)`，`kind` 只有 `user`、`internal`。内部项目靠固定名称区分；名称 `octopus`、`conductor` 是保留名，用户建项目时拒绝（`conductor` 是代码里遗留的保留名，不建这个项目）；宿主权限要求项目名是 `octopus` 且 `kind` 为 `internal`。本期名称就是项目 id（channels 表的 `project` 列），不改名。
- 旧库没有项目表：打开库时把频道表里出现过的项目按 `user`、自动执行关闭补记录，建立时间取它最早的频道，已有记录的不动。
- daemon 启动时幂等创建 octopus：没有就建（`internal`、自动执行打开、带 `default` 频道，频道 id 规则同第 3 节），已有内部项目不动。旧库里已有名为 `octopus` 的 `user` 项目时不改它的分类，拒绝启动并写明处理方法：备份库文件后用 `OCTOPUS_DB` 指定新库启动。`pnpm admin project-create` 不建内部项目。
- 项目设置支持自动执行和服务开关（第 6.2.4 节）。

### 1.2 角色与多轮交互

- 双角色分工：`main` 负责直接与用户对话、思考规划、任务拆解与 worker 统筹调度；`worker` 负责隔离执行。不新增第三种 Agent 角色。
- `main` 的常规文字回复直接在频道实时流式展示并自动脱敏落库（带附件、交互块 `ui`、`reply_to` 或单轮多条消息时用 `channel.post`）。`main` 与 `worker` 异步解耦运行，用户可以在 worker 执行期间继续发言；一轮模型运行或一次回复结束，不等于后台工作完成。
- `main` 按需读取、搜索本项目的频道历史与记录，既有项目范围权限不变（第 5.1 节），跨节点连接不开放本项目历史。
- 协作由多条普通消息推进：接受、追问、拒绝、回报、完成都是普通消息，靠回复引用关联。不设独立任务或流程模块，不设协作状态机，不引入新的协作实体。投递确认、关联回复与业务完成分开（第 5.2 节）。

## 2. 三层

按升级频率划分：

| 层 | 职责 | 升级 |
| --- | --- | --- |
| bootloader | 只读期望 daemon 版本的配置，拉起 daemon、健康检查，失败退回上一个健康版本。只管理 daemon 一个容器 | 几乎不升级 |
| daemon（核心） | HTTP listener、本机界面与 API、账户与鉴权、Agent 令牌、cmd 目录与路由、执行记录、信箱、频道、命名、凭证、连接器管理、应用管理、事件模块、节点令牌，以及 Agent、desktop、浏览器容器的生命周期管理；进程内执行内置 `fetch` / `artifact` / `daemon` 应用以及 `http` / `mcp` 连接器的协议调用（第 6 节） | 偶尔 |
| 容器与外部连接器 | Docker 容器承担强隔离运行环境（`desktop` 工作台、`browser` 浏览器引擎容器，以及独立部署的外部容器连接器如 `connectors/git`、`connectors/ssh`）；外部连接器独立运行在各自进程或容器服务端，通过标准 HTTP(S) OpenAPI / MCP 协议与 daemon 通信 | 各自独立 |

- 三个运行信任边界见[架构](architecture.md#核心与运行隔离边界)。**永久红线**：官方 CLI 只在宿主安装与登录，不在容器中发起 OAuth、不伪造 `SSH_CONNECTION`、不搬运登录态。
- 所有 Octopus 业务操作经 daemon cmd。Agent 与 desktop 不直连，容器仅可信控制面管理。目标中的例外 `docker.*` 持有全部 Docker 权限，等价于可读取宿主及数据库；只允许内部 `octopus` 项目经第 7 节授权。
- **目标，未实现**：节点互联扩展可分别关闭出站和入站或卸载，不拥有 HTTP listener、账户、令牌、权限、事件和任务；数据保留见第 6.2.3 节。daemon 由 bootloader 升级；其他程序独立升级，容器程序首版是否需重启 daemon 待定。
### 2.1 bootloader

`pnpm boot [配置路径]`（默认 `bootloader.json`）是一次性命令：改完配置再运行一次就是升级，不常驻、不监视。实现在 `apps/bootloader/src/index.ts`。查它自己的日志用 `pnpm boot logs`（第 5.4 节）。

- **配置**：`image` 期望的镜像引用；`name` 容器名；`docker_args` 原样传给 `docker run`（端口、挂载等）；`health_url`；`health_timeout_ms` 健康检查总时限；`stop_timeout_s` 停容器时留给 daemon 收尾的秒数。环境变量的值不要直接写在 `docker_args` 里，用 `--env-file`。
- **状态**：配置旁边的 `<配置路径>.state.json`，原子写入，记 `healthy` 当前健康版本、`previous` 上一个健康版本、`failed` 最近一次健康检查失败的期望版本，三个字段都要有，值为 `null` 或非空字符串。文件不存在才算首次运行，内容无效时不做任何 docker 操作，退出 3。版本按镜像引用比较，所以要用不会变的标签：同一个引用换了内容，不算新版本。
- **健康检查**：轮询 `health_url`（daemon 的入口见第 4.2.1 节），只有 200 算通过，不跟随跳转，单次请求超时 2 秒；容器退出时立即判失败。
- **容器**：bootloader 建的容器带标签 `octopus.bootloader`，值为镜像引用；同一个镜像引用还经环境变量 `OCTOPUS_VERSION` 传给 daemon，由 `system.health` 返回（第 5.4 节）。同名容器没有这个标签时报错退出，不停也不删。
- **流程**：
  1. 容器在运行、是 `healthy` 记录的版本，期望版本也是它，健康检查通过：什么都不做。
  2. 同样的容器健康检查通过，但期望版本等于 `failed`：不打断它，换一个镜像引用才会再试。
  3. 其余情况，包括状态没确认过的容器（bootloader 中途崩溃留下的）：先把当前状态原样写一次，确认写得进去，写不进去就退出 3，容器不动。然后停掉并删除旧容器（daemon 独占端口和 SQLite，必须先停），启动期望版本，健康检查。通过时 `healthy` 记新版本，清空 `failed`；`previous` 只在版本真正变化时更新为原来的 `healthy`，同版本重启时不变。
  4. 没通过（含 `docker run` 报错）：记 `failed`，删掉这个容器，退回 `healthy`；期望版本就是 `healthy` 时退回 `previous`，这时 `previous` 清空，坏版本也不再留作退路。退回的版本同样要通过健康检查。流程中途状态写不进去时，清理和退回照常做完，再在输出里写明状态没写进去，退出码仍按实际运行情况；下次运行可能再试同一个期望版本。
  5. 每次 `docker run` 前（含退回）探测一次 `health_url`：已经回 200，说明应答的不是将要启动的容器，这次不启动。这是环境问题，不是版本问题，不为此记 `failed`，也不退回，退出 2。Docker Desktop 上发布端口被宿主进程占用时 `docker run` 不报错，所以要靠这一步。
- **退出码**：
  - 0：期望版本在运行，状态已记录。
  - 1：期望版本没有运行，daemon 跑的是输出里写明的版本。
  - 2：当前没有 daemon 在跑：启动和退回都失败、没有可退回的版本，或 `health_url` 已被别的服务应答。
  - 3：没做完，输出里写明原因：配置或状态文件无效、同名容器不是 bootloader 建的、动容器之前状态写不进去，这几种容器都没动；期望版本已启动且健康但状态没写进去，容器留着，下次运行会把它当成没确认过的容器重启一次；`docker` 调用失败，可能发生在流程中途，这时要看 `docker ps` 确认容器的情况。
- 回退只换镜像，不回退数据。有表结构变化的版本，回退时要自己保证旧版本能读新数据。

## 3. 命名

- 频道有 id 和名称两个标识。id 由 daemon 生成，本机唯一（如 `ch7`），建好后不变，Agent 地址和 cmd 参数都用它；名称由用户起，同一项目内不重名，不同项目可以重名（每个项目都有 `default`）。界面显示频道名称，Agent 地址出现在系统页的 Agents 列表和频道动态面板。名称存在 channels 表的 `name` 列，`(project, name)` 唯一。
- 建项目只有一条路径：`project.create` 和可信入口 `pnpm admin project-create <名称>` 都按 ui.md 第 2.2 节的名称规则建一个 user 项目和它的 `default` 频道，频道 id 取 `ch<本库已有的最大编号 + 1>`。项目名就是项目 id，存在项目表（第 1.1 节），频道表的 `project` 列引用它。
- 其他频道由 user 调 `channel.create({project, name})` 建，id 规则同上。名称规则同 ui.md 第 2 节的新建频道：去掉首尾空格、转成小写，空格换成 `-`，最长 64 个字符，不能含控制字符，此外不限字符；为空、超长、项目不存在、同一项目内重名都是 `INVALID_ARGUMENTS`。项目名同样最长 64 个字符。内部项目和其他项目一样可以建（第 1.1 节“权限规则和其他项目一样”）。执行记录记到这个项目，频道为空。
- Agent 地址为 `<名称>.<频道 id>.<host>`：`main.ch1.local`、`w1.ch1.local`。名称 `main` 是频道固定的主控 Agent，其余名称（不含历史保留名 `chat`）都是 worker；角色只由地址解析得出。目标为 `<名称>.<host>`：`web1.local`。
- 界面的调用者不是地址，记为 `user:<账号>`（当前只有 `user:admin`），角色为 user，所以不会和 Agent 地址或目标重名。
- 第一版只有 `local`。跨节点不靠把 host 换成主机名寻址：远端资源是节点服务发现到的、节点限定的不透明引用，不按名称匹配，也不直接写对方的 Agent 地址（第 3.1 节，目标）。
- 调用者身份由 daemon 根据 Agent 绑定，不从参数读取；HTTP 上用户凭登录会话、Agent 凭 daemon 签发的令牌（第 4.2.1 节）。
- 内置目标 `local` 指本机，不需要凭证，不进凭证页。
- 目标名不能与已有目标或 Agent 地址重名。

### 3.1 跨节点调用

节点各自独立保存项目、信箱和运行状态，不共享数据库和文件系统，不做统一集群调度。多节点协作已统一收口为内置 `peer` 连接器单轨（协议与接口见第 6.8 节，事件分发见第 5.5 节）：

- **凭证不离开所属节点**：业务凭证只留在提供它的节点。委派去持有凭证的对端节点执行，结果回传；凭证内容不随调用或结果传输。
- **本地优先与权限不绕过**：本地授权拒绝的调用不能改经跨节点绕过。对端仅暴露访问令牌 `projects` 范围内的项目能力摘要，不导入本机目录，不按名称隐式合并同名资源。
- **单向建连与双向回程**：结果、代理审批与事件沿发起方的出站 WebSocket（`/node/v1/ws`）回传；WebSocket 不可用时降级为 HTTP 兜底按游标补齐，两个节点不必互相签发令牌。
- **异步结果与三态语义**：`peer.delegate` 仅应答“已接收”，不占着一次 HTTP 请求等待远端整件工作完成；结果分为 `not_sent`（未送出可重试）、`uncertain`（结果不明，不自动重放，先调 `peer.status` 查询）与 `responded`（明确终态）。
- **审批与边界**：跨节点委派在接收端按访问令牌的 `local` / `delegate` / `auto` 三档审批策略处理；可信节点不等于可直接操作对方宿主机，远程 shell 仍由 `connectors/ssh` 承担。第一版手动添加节点应用、直接连接，不做经第三节点的调用转发。

## 4. cmd

### 4.1 与 REST 的对应

| REST | cmd |
| --- | --- |
| `POST /shell/exec` | `shell.exec`（`模块.动作`） |
| OpenAPI | `describe` |
| API 目录 | `discover` |
| base URL | 参数 `host` |
| 资源 ID / 会话 cookie | `connection_id` |
| `Idempotency-Key` | `request_id` |
| 版本 | `version` |

改版之处：入口固定为三个，Agent 不记 URL 结构；运行时自描述，用到时才查 schema；与传输无关。因此已有 OpenAPI 的服务以后可以机械地转成一组 cmd（第一版不做导入器）。

### 4.2 三个入口

| 入口 | 输入 | 输出 |
| --- | --- | --- |
| `discover` | `query, limit, offset` | 名称、摘要、所属程序的版本 `version`、启用状态 `enabled`、`total`、`next_offset`；只含调用者有权看到的 cmd |
| `describe` | `name` 或 `names`（1～10 项）, `host?` | 传 `name` 时返回单个 cmd 的描述、输入 JSON Schema、风险级别（`risk`，第 7 节）、所属程序的版本 `version`、启用状态 `enabled`；传 `names` 时按输入顺序返回 `{items: [{name, ok: true, command} \| {name, ok: false, error}]}`，不可见或不存在的项不泄露 schema；带 `host` 时按该目标计算 `enabled` |
| `execute` | `name, arguments, request_id?` | `{result}` 或 `{error: {code, message}}`；请求里多带的字段（如旧版的 `revision`）不看 |
| `execute_batch` | `calls`（1～10 项，每项 `{name, arguments?, request_id?}`）, `mode?`（`parallel` \| `sequential`，默认 `parallel`）, `batch_id?`（≤128 字符） | `{mode, batch_id, results, truncated?}`；每项经与单条 `execute` 相同的鉴权、审批、幂等与审计链路（无审批合并或绕过），默认 `request_id` 为 `${batch_id}:${index}`，禁止嵌套调用 `execute_batch` 与一次性明文签发类命令；进入本地人工审批的项解绑本轮令牌并返回 `state: "waiting"`，本轮结束后审批仍保留，批准后用原 `request_id` 认领（`peer` 委派返回 accepted，远端审批状态由 `peer.status` 回查，不占用本次批次）；`sequential` 遇到失败、等待确认或 `uncertain` 时立即停止并将剩余项标为 `{skipped: true, reason: "stopped_after_previous"}`；按传输预算（HTTP 256 KiB / MCP 48,000 字符）结构化裁剪尾项数据或超长错误摘要并标 `truncated: true`，保证返回始终为合法 JSON |

一个 cmd 只有 name、description、schema、execute 四部分，另由 program 声明风险级别等（第 6.3 节）。传输只是外壳：HTTP、WebSocket、MCP、MQTT 共用同一个目录。

### 4.2.1 本机 HTTP 契约

- `pnpm start` 启动 daemon，默认监听 `127.0.0.1:3000`；`OCTOPUS_HOST` 指定监听地址，`PORT` 指定端口（`0` 由系统分配），`OCTOPUS_DB` 指定 SQLite 文件（默认 `octopus.sqlite`），状态目录同第 6.7.1 节（`OCTOPUS_STATE_DIR`）。`OCTOPUS_MCP_TRACE=1` 时，`/mcp` 的每次工具调用结束后在 stdout 打印一行 `mcp-call <JSON>`，给门禁用（第 8.3 节），默认关闭，不设时什么也不写；只有元数据：调用者、工具、cmd 名称、参数哈希（sha256 前 8 位，execute 只算 `arguments`，所以换 `request_id` 重试同样参数时相同；`user.set_password` 固定算 null，不对密码参数做短哈希）、成败、错误码和耗时，不含参数值、结果、`request_id` 和令牌，不写库。cmd 名称只在是已注册的 cmd 时记，否则不记（模型可能把任意文字写进 `name`）；工具名不是三个入口之一或 `arguments` 不是对象的调用也记，`tool` 不是三个入口之一时记 `invalid`，错误码记 `INVALID_ARGUMENTS`，不记原始工具名。HTTP 入口不记。收到 SIGINT / SIGTERM 后关闭服务。默认目录含第 5 节的信箱与频道 cmd、管理 cmd（`agent.list/get`、`project.list/get/create/update`、`channel.create`、`desktop.list/get`）、`target.list`、`artifact.*`、`shell.*`、`browser.new_page/screenshot/click/type/close/renew`（都带 `host` = 浏览器服务名）、`browsers.*`（浏览器画面用，user 专用）、`user.set_password`、`account.*` 和 `credential.*`。
- 入口为 `POST /discover`、`POST /describe`、`POST /execute`、`POST /execute_batch`、`POST /login`、`POST /logout`。除 `/logout` 外请求须为 `Content-Type: application/json` 的 JSON 对象，响应为 JSON。cmd 入口的输入与第 4.2 节一致，成功响应直接返回目录结果，不增加包装。Agent 的 CLI 另走 `POST /mcp`，内容还是这四个入口，见第 8.2 节。
- **界面页面**：`pnpm start` 带界面目录 `apps/web`（唯一前端源码，无构建步骤，脚本是同源的 ES 模块），其他路径的 `GET`、`HEAD` 提供目录里的 `.html`、`.css`、`.js`、`.png` 文件（`/` 即 `index.html`），不用登录：页面里没有数据，数据都经 cmd 入口。路径解码后逐段检查，含 `..`、点开头的段、反斜杠、空字节或解码失败的一律 404；再按真实路径确认还在目录内，指到目录外的符号链接也是 404。响应带 `Content-Security-Policy`（脚本、图片和连接只许同源，样式和字体另许 Google Fonts，不许被嵌入）、`X-Content-Type-Options: nosniff`、`Cache-Control: no-cache`。
- **健康检查**：`GET /healthz` 不用登录，只返回 200 `{"status":"ok"}`，不带版本和任何内部信息，HTTP 监听就绪后可用，给 bootloader 用（第 2.1 节）。其他方法按未知路径处理。
- **推送**：`GET /ws` 升级为 WebSocket，只给登录的 user：只认会话 cookie，带 `Authorization` 头或没有有效会话时 401，路径不对 404，带 `Origin` 时须与 `Host` 一致，否则 403（WebSocket 不受 CORS 约束），协议版本不是 13 时 426。频道时间线上的新消息（user 的消息、main 的回复、daemon 的系统通知，第 5 节），帧为 `{type: "message", message}`，`message` 与 `channel.read` 返回的一条相同，只推给能 `channel.read` 这个频道的调用者；新建的项目推 `{type: "project", project}`，`project` 与 `project.create` 的返回相同（含 `default` 频道，频道与 `channel.create` 的返回同形，`unread` 为 0）；新建的频道推 `{type: "channel", channel}`，`channel` 与 `channel.create` 的返回、user 调 `channel.list` 的一项相同；两种都在提交后推给所有连接（`/ws` 只接受 user，user 看得到全部项目），同一 `request_id` 重试拿回原结果时不再推，`pnpm admin project-create` 不经 daemon，也不推。确认请求的状态变化推 `{type: "approval", approval: {id, state, project, channel}}`（`state` 为 `waiting`、`executing`、`approved`（daemon 重启前发起的请求已同意、等发起者重试，第 7 节）、`rejected`、`expired`），只有这几项，界面据此重读 `approval.list`（第 7 节）；非只读的执行记录有了结果（成功、失败、结果不明）时推 `{type: "record", project, channel}`，项目级记录的 `channel` 为 `null`，界面据此刷新项目或频道记录；只读的不推，否则界面每次重读又多一条记录；用户上传、Agent 保存产物或截图时推 `{type: "asset", channel}`；非跨节点协作频道（`source.kind !== 'peer'`）中 `main` 常规文本回复流式生成期间按与 `message` 相同的 `channel.read` 频道权限校验推送暂态流帧：`{type: "stream.delta", project, channel, stream_id, seq, delta}`（增量正文，仅限普通频道的 `main`，`worker` 与跨节点协作频道不推流，且绝不转发 `thinking`/`agent_thought_chunk`/`reasoning`）、`{type: "stream.reset", project, channel, stream_id}`（工具调用边界或本轮成功调用 `channel.post` 时清空暂态预览）、`{type: "stream.end", project, channel, stream_id, message_id}`（回合正常自动落库时带正式 `message_id` 供前端原子替换，否则 `message_id` 为 `null` 清理暂态预览），以及 `/ws` 建连或重连完成鉴权后为当前有权查看的在途流补发一次 `{type: "stream.snapshot", project, channel, stream_id, seq, text, from}`；程序版本变化本期不推。客户端仅能发送第 5.7.1 节允许的 UI Bridge 帧，业务调用仍经 cmd。每 30 秒 ping 一次并检查会话：会话到期或登出（`/logout` 时立即检查）的连接以 4401 关闭，上次 ping 没有回应的连接断开，客户端读得太慢（待发超过 8 MiB）时断开；daemon 退出时以 1001 关闭全部连接，关闭帧 1 秒内发不出去（客户端不读）的连接直接断开，不拖住退出。断线后界面按 `channel.read` 的位置补齐，不轮询。
- discover 的字段均可省略，默认 `query=""`、`limit=20`、`offset=0`；limit 为正安全整数，offset 为非负安全整数。describe 的 name、execute 的 name 须为非空字符串，describe 的 host 如提供须为非空字符串，execute 必须提供 arguments，request_id 如提供须为非空字符串。具体 cmd 参数继续由 catalog 的 schema 校验。
- **身份**：三个 cmd 入口都要先认证，否则返回 401 `UNAUTHENTICATED`。带 `Authorization` 头时只认 Agent 令牌（`Bearer <令牌>`），不再看 cookie；否则看会话 cookie。请求体里的身份字段和其他请求头都不作为身份来源。处理器以第二个参数 `{ caller }` 读调用者：Agent 为地址，用户为 `user:admin`。一个 daemon 实例服务所有调用者，幂等键为调用者 × cmd × `request_id`，执行中的调用也按调用者区分。Peer 节点令牌仅用于独立的 `/node/v1/*` 接口（第 6.8 节），不用于通用 cmd 入口或 `/ws`。
- **管理员登录**（用户，角色 user）：
  - 账号固定为 `admin`。密码只存 scrypt 哈希（N=16384、r=8、p=1，64 字节）和 16 字节随机盐，存在状态目录的 `admin-password.json`（600）；没有这个文件时密码为默认值 `admin`，这时不能登录（见下）。`pnpm admin set-password` 从 stdin 读新密码（终端里输入不回显，管道输入去掉末尾一个换行），不接受命令行参数里的密码，空密码拒绝。每次登录都重新读文件，改密码后不用重启 daemon；已登录的会话不受影响，到期或重启后失效。
  - `POST /login` 输入 `{account, password}`。成功返回 200 `{account, expires_at}` 和 `Set-Cookie: octopus_session=<会话>; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200`；请求带 `X-Forwarded-Proto: https`（经 HTTPS 反向代理）时再加 `Secure`，本机 http 不加。会话为 32 字节随机值，内存里只存哈希，12 小时到期，daemon 重启后要重新登录。
  - 密码还是默认值（包括改回 `admin`）时，`/login` 一律返回 403 `FORBIDDEN`，提示先运行 `pnpm admin set-password`，正确和错误的密码都一样，不下发会话，也不计入失败次数：desktop 能访问本机端口，只监听回环地址挡不住它用默认密码登录成 user。
  - 账号或密码错误返回 401 `LOGIN_FAILED`，账号不对也照样算一次哈希。连续 5 次失败锁定 60 秒，锁定期间一律返回 429 `TOO_MANY_ATTEMPTS` 和 `Retry-After`，正确密码也不放行；登录逐个处理，并发的猜测也逐次计数；成功登录清零。系统只有一个账号，计数是全局的。
  - 登录后以 `user.set_password` 修改密码，参数 `{current_password, new_password}`，返回 `{account: "admin", changed: true}`；仅 user 可发现和调用，main、worker 均不可见。新密码不能为空且不能为 `admin`；不合规返回 `INVALID_ARGUMENTS`，当前密码错误返回 `CURRENT_PASSWORD_INCORRECT`，共用登录的连续失败计数、串行队列和锁定（`TOO_MANY_ATTEMPTS`）。复用登录校验和 CLI 的 scrypt 写入路径，已登录会话保持有效。
  - 密码调用的整个参数只以本机密钥生成的 HMAC 指纹记入执行记录，供同一 `request_id` 的参数比对；明文及 scrypt 哈希不进入参数、结果、回放、日志、错误或 WebSocket。成功和失败都按第 5 节返回原结果，同 ID 换参数仍为 `IDEMPOTENCY_CONFLICT`；不另开 HTTP 入口。权限按第 7 节执行，不授予 Agent。
  - `POST /logout` 删除当前会话并清除 cookie，总是返回 200 `{logged_out: true}`。
  - 安全底线：监听地址不是回环地址（`127.0.0.0/8`、`::1`、`localhost`），而密码仍是 `admin`（包括改回 `admin`）时，拒绝启动，提示先运行 `pnpm admin set-password` 或只监听 `127.0.0.1`，退出码 1。
  - 防跨站请求：cookie 为 `SameSite=Strict`，入口只收 `application/json`，daemon 不发 CORS 头。
- **Agent 令牌**（main、worker）：
  - 由 daemon 签发，每个 Agent 地址一个。只由可信代码在 daemon 进程内调用 `daemon.agents.issue(address)` 签发，每一轮开始时签发并交给这一轮的宿主 CLI，这一轮结束时作废（第 8.2 节）；没有 HTTP 申请入口。非 Agent 地址不能签发。
  - 令牌为 32 字节随机值，内存里只存哈希。重新签发即作废旧令牌，`daemon.agents.revoke(address)` 作废；daemon 重启后全部作废。
  - 令牌只交给对应宿主 CLI 轮次。desktop 仅接收运行标记，没有 Agent 令牌或管理员密码。
  - 令牌只代表调用者身份，用来调用本 daemon 的三个入口。外部业务凭证留在 daemon（第 7 节）。
- 错误为 `{error: {code, message}}`：参数或 JSON 错误 400 `INVALID_ARGUMENTS`，未认证 401 `UNAUTHENTICATED`，登录失败 401 `LOGIN_FAILED`，修改密码时当前密码错误 400 `CURRENT_PASSWORD_INCORRECT`，cmd 内的限制（如收件人）和默认密码时登录 403 `FORBIDDEN`，服务层停用的命令 403 `CMD_DISABLED`（第 6.2、6.2.4 节），未知入口/cmd 404 `NOT_FOUND`（调用者看不到的 cmd 也是 404，与不存在相同），幂等冲突为 409 `IDEMPOTENCY_CONFLICT`，登录或修改密码锁定 429 `TOO_MANY_ATTEMPTS`，执行或请求处理失败 500 `EXECUTION_FAILED`；不知道操作有没有完成时，`error` 里多一个 `uncertain: true`，执行记录的结果为 `uncertain`，同一 `request_id` 不重放。参数指向的频道、项目、Agent、消息等不存在也是 400 `INVALID_ARGUMENTS`，调用者范围外（如跨项目）的一律报不存在，不能借错误码区分“不存在”和“无权”；`NOT_FOUND` 只表示入口或 cmd 本身不存在。错误方法为 405 `METHOD_NOT_ALLOWED`（`Allow: POST`），错误媒体类型为 415 `UNSUPPORTED_MEDIA_TYPE`，请求体超过 1 MiB 为 413 `PAYLOAD_TOO_LARGE`（未声明或谎报长度的按实际字节数计）。检查顺序：路径 → 方法 → 身份 → 媒体类型 → 请求体。不是这五个入口和 `/mcp` 的路径，`GET`、`HEAD` 在带界面目录时先找界面文件，找不到、没有界面目录或用其他方法都是 404 `NOT_FOUND`。

### 4.3 版本与重试

- `version` 是程序级安装与核对信息，只在管理页和 discover/describe 展示，不作为执行、审批或幂等门禁。内置用声明的版本，连接器的命令说明、schema 或操作改变时增加末位，不信任上游自报版本。旧记录的 `revision` 忽略。连接器更新的规则/待审批失效按第 6.2 节，不由版本号触发。
- 扩展保存后发 `connector.updated` 给已登记且使用它的项目频道，供 Agent 重新发现而不重启会话；投递规则见第 5.5 节。带 `request_id` 的重试返回原结果，同 ID 换参数返回 409 `IDEMPOTENCY_CONFLICT`；结果不明先查，不盲目重试。
### 4.4 连接

- 有状态的 cmd（shell）首次调用返回 `connection_id` 和 `expires_at`，之后带上它即延续同一连接，例如 `cd` 后的目录保留。`connectors/ssh` 按次执行，不维护长连接池或 `connection_id`（第 6.2.2 节）。`conn.list` 列出的就是这些进行中的连接。代码和第 8 节里现在还叫 `session_id`，改名待做。
- 连接到期自动回收，也可显式关闭（如 `shell.close`）。
- `shell.exec` 超时或 `shell.close` 只结束本次命令及继承了运行标记的子进程（第 8 节）。结果里的 `signal: SIGKILL` 只说明这条命令被结束，不代表所有进程都已结束：清空环境变量的子进程会继续运行，到 desktop 回收才结束。
- 不带 `connection_id` 的调用都是一次性的。
- 浏览器例外：`browser.*` 不收也不返回 `connection_id`。浏览器服务由人和 Agent 共用（第 6.2.4 节），不按 worker 分会话：`page_id` 归打开它的调用者，别的调用者碰不到；`worker.stop` 结束该 worker 在各浏览器服务里打开的页面（第 8.2 节）。

### 4.5 首批 cmd

界面也是 cmd 的调用方，角色为 user。谁能调用哪个 cmd，见第 7 节的权限表。前缀只有一层，写成“资源.动作”。

| 前缀 | cmd | program |
| --- | --- | --- |
| `project` | `list`（可按 `kind` 筛选）/ `get` / `create`（名称，同一 host 下不重名；可同时带各角色的覆盖 `roles`，见第 8.2 节；建出来是 `user` 类，并自动建名为 `default` 的频道，频道 id 另外生成，见第 3 节）/ `update`（含项目级自动执行开关，第 7 节） | daemon |
| `channel` | `list` / `read` / `create`（`{project, name}`，同一项目内不重名；daemon 生成频道 id，这个频道的 main 第一次被唤醒时登记，见第 3 节）/ `archive`；`post`（在频道发消息：user 从界面发，main 回复用户，只能发到自己所在频道）；`mark_read`（user 记下已读位置，第 5.3 节） | daemon |
| `agent` | `list`（可按角色筛选）/ `get`，返回角色名、状态、模型及暂停字段；`interrupt({channel, mode?: 'main' \| 'emergency'})` 暂停（兼容旧别名 `'chat'`）、`resume({report?, channel?})` 恢复（`agent.resume` 对本频道 worker 的有限恢复见第 7、8.2.1 节） | daemon |
| `worker` | `spawn`（授予 cmd 前缀，可指定模型，第 6.6、8.2 节）/ `stop`（清理它的宿主机工作目录与 desktop，结束它在各浏览器服务里打开的页面，第 8.2 节） | daemon |
| `role` | `get({project?})` / `update({project?, role, model?, prompt?})`，系统默认或项目逐字段覆盖，均为 user 专用；schema、来源和生效时点见第 8.2 节 | daemon |
| `desktop` | `list` / `get` / `restart` / `recycle` | daemon。容器只由可信控制面管理 |
| `target` | `list`：列出本项目所选服务的目标，只有目标名、类型、状态和服务，见第 6、7 节 | daemon |
| `conn` | `list`：列出进行中的连接（第 4.4 节），界面用，user 只读，限本频道 / `close`（界面用，user 专用：关闭本频道的运行连接） | daemon |
| `message` | `send`（发消息给另一个 Agent）/ `claim`（领取自己 inbox 里的待处理消息）/ `ack`（标记处理完成），见第 5 节；`search` / `get`，查询对话、执行记录和信箱，不改变消息状态，见第 5.1 节 | daemon |
| `approval` | `list`（列出所有项目等待中的确认，每条带项目和频道）/ `decide`（同意这次、同意项目内、始终同意或拒绝；拒绝可带一句说明） | daemon。界面用，user 专用；daemon 校验后执行，见第 7 节 |
| `rule` | `list` / `revoke`（查看、撤销规则） | daemon。界面用，user 专用，见第 7 节 |
| `credential` | `list` / `add` / `update` / `delete`（凭证的列表、添加、编辑、删除，第 6 节；凭证内容只写不读） | daemon。设置类，user 专用；最小版已实现，见第 7 节“凭证模块的实现” |
| `service` | `list` / `add` / `update` / `delete`（服务的列表、添加、编辑、删除，第 6.2.4 节） | daemon。设置类，user 专用。已实现（2026-11-20），参数和返回见第 6.2.4 节“实现” |
| `log` | `read`（暂定名：读系统日志，按级别、来源、时间、关键字过滤，分页） | daemon。设置类，user 专用，只读；最小版已实现，见第 5.4 节 |
| `artifact` | `save` / `get` / `list` / `delete` | artifact（内置 program，独立运行）。保存任务产物，消息只带引用（如 `artifact:shot/7f3a`）；调用时不选目标，不受目标规则约束。后端是 artifact 自己的配置，见第 6 节。产物属于保存者所在的项目：daemon 按调用者的可信身份记下归属，不从参数读取。`get`、`list`、`delete` 都先查归属，按引用访问和列表都查，不靠引用不可猜；main 限本项目，`get`、`list` 也给界面用（user 只读，按请求的项目校验） |
| `shell` | `exec` / `close` | 不是 program：daemon 在调用者的 desktop 里执行，不带 `host` |
| `ssh` | `exec` / `list` / `read` / `write` | 独立 OpenAPI 连接器 `connectors/ssh`（基于 `ssh2`，第 6.2.2 节）。`host`、`port`、`user`、`host_fingerprint` 由应用配置，`ssh.exec` 与 `ssh.write` 默认按外部操作审批，`ssh.list` / `ssh.read` 经 SFTP 只读远端，支持与 worker 工作区安全交换文件 |
| `docker` | 具体 cmd 实施时定 | docker，M1 之后再做。操作本机 Docker，全部权限，不过滤容器（第 2 节）。只在 octopus 项目可见（第 7 节“宿主权限”）；octopus 项目的 main 能看到，只在 `worker.spawn` 时授予 worker，自己不执行；由 worker 执行 |
| `browser` | `new_page`、`screenshot`、`click`、`type`、`close`、`renew`，都带 `host` = 浏览器目标名 | browser（内置，由 daemon 的容器引擎管理具名浏览器服务，第 6.2.4、8.5 节），人和 Agent 共用。截图由 daemon 直接存成产物，归属调用者的项目，返回 artifact 引用，不经 desktop 中转，desktop 不装浏览器。`new_page` 在授权和确认通过后可启动目标容器 |
| `fs` | `read` / `write` / `patch` / `list` / `grep` / `delete` | 内置 `fs` 应用，在 desktop 执行工作区文件读写（`host` 为 `local`，复用常驻 `fsBridge` 并保留 `exec` 回退）。`read`、`list`、`grep` 只读，`write`、`patch` 可恢复，`delete` 不可逆；只给 worker，需派生时授予。宿主机和 desktop 不互通；`path` 不能是绝对路径、不能含 `..` 或符号链接；`patch` 支持精确文本块原子替换（`edits[]`、`replace_all`），`grep` 支持字面/正则检索并拒绝 ReDoS 危险模式、跳过二进制与符号链接。实现见第 8 节 |
| `fetch` | `get`（只读 HTTP GET）/ `page`（只读抓取网页标题与正文） | 内置 `fetch` 应用，在 daemon 进程内执行，固定无认证（`auth.mode = 'none'`）并内置不可关闭的 SSRF 防护，见第 6.1.1 节 |
| `ftp` | `ls` / `get` | ftp，预制容器能力，未实现 |
| `git` | `clone` / `status` / `commit` / `push` / `force_push` 等 | Git 连接器。`status` 只读，`clone`、`commit` 可恢复，`push`、`force_push` 影响外部；在工作区里操作，见第 6.4 节 |
| `email` | `read` / `send` 等 | email，M1 之后再做，见第 6.5 节 |
| `screen` | 桌面操作，具体 cmd 待定 | screen，M1 之后再做。`desktop` 已指执行命令的工作环境，所以叫 screen；操作按影响外部处理 |
| `event` | `types` / `list` / `subscribe` / `unsubscribe` / `subscriptions` / `read` / `ack` / `ingest_key_issue` / `ingest_key_revoke` | 用户管理事件入站与订阅，见第 5.5 节。 |
| `connector` | `list` / `read`（按 URL 自动探测协议并预览功能与选项）/ `install` / `update` / `uninstall` | daemon 的连接器管理模块，见第 6.2 节。设置类，只给 user |
| `app` | `list` / `get` / `add` / `update` / `remove` / `project_options` | daemon 的应用管理模块，见第 6.2.4 节。设置类，只给 user；支持已添加应用（含内置 `peer` 连接器）与带 `options_schema` 的内置应用（如 `fetch`）编辑 |
| `skill` | `list` / `get` / `create` / `update` / `activate` / `delete` / `scan_host` / `import_host` / `read` | daemon 的全局技能库与项目按需读取模块，见第 8.6 节。管理与导入类只给 owner；`skill.read` 仅给 Agent 读取当前项目已启用的技能生效版本；项目启停通过 `project.skills_list` / `project.skills_set` 管理 |
| `account` | `token_issue` / `token_list` / `token_update` / `token_revoke` / `node_access_get` / `node_access_update` | daemon 的节点令牌与入站开关管理，见第 6.8 节。设置类，只给 user；签发令牌原值只在首次响应返回 |
| `peer` | `delegate` / `status` / `cancel` | 内置对等节点连接器（`peer`），见第 6.8 节。节点应用的增删走 `app.*`（连接器 `peer`，配置 `config.endpoints` 并绑定对方纯 `token` 凭证），由项目 `main` 发起跨节点委派 |

### 4.6 一次调用的最小状态

一次 execute 只有四个状态，记在消息表这一跳上，由 `request_id` 关联：

| 状态 | 含义 | 记录 |
| --- | --- | --- |
| 请求 | daemon 收到调用 | `request_id`、参数、调用者、目标；不记版本（第 4.3 节） |
| 等待 | 等用户确认 | 确认原因；没有确认则跳过这一状态 |
| 执行 | 已放行，program 在执行 | 授权结果（直接执行、按规则并写明规则、用户同意这次、自动执行）、凭证记录 ID 和版本 |
| 结果 | 结束 | 成功、失败、已拒绝（带用户的拒绝说明，有的话）、已失效或 `uncertain`，以及结果或错误；查询类调用只记摘要（第 5 节） |

“消息已送达”不等于“操作已完成”：第 5 节的 `queued → claimed → done` 只说明消息被 Agent 领取和处理，操作是否完成只看这一跳的结果。结果为 `uncertain` 时不重放。

### 4.7 模块自举（目标，未实现）

- 核心模块和程序都只靠顶层的 discover、describe、execute 自举：discover 找到 cmd，describe 读说明和 schema，execute 调用。不为每个模块固定加一组自举 cmd，也不另造模块级的 discover。所有核心模块和程序的 cmd 进同一个目录、用同一套 schema，按调用者权限过滤（第 7 节）。
- 模块自己的管理动作和对象查询是普通 cmd，名称实施时按需定，不复制自举入口。管理动作各自成 cmd：安装、更新、卸载分开，风险级别逐条声明（第 6.3 节），不合并成一条带 `action` 参数的大指令。
- 装前的声明预览不能省：安装前先展示待装程序声明的 cmd、配置项、事件类型、请求的发布和监听、凭证类型（第 6.2、6.2.3 节）。

## 5. 信箱

以下是单机信箱的字段与运行规则。业务消息通过信箱交换，控制回调通过事件总线投递。旧 `report` 信件保持可读，新增 `report` 行用于频道时间线展示。

- 一张消息表承载全部 inbox/outbox：`id, from, to, kind, body, status, request_id, chain_id, hops, created_at, claimed_at`，另有 `project, channel` 用于按项目和频道查询。`kind` 为 `message`（Agent 之间的消息）、`call`（执行记录）、`report`（daemon 的系统通知）。执行记录另有 `cmd, target, state, authorization, credential_id, credential_version, outcome, finished_at` 几列，参数、结果或错误放在 `body`，不记版本（第 4.3 节）。
- 投递就是 `outbox.send`，由 daemon 写表；有新消息时 daemon 唤醒对应 Agent，运行一轮（第 8.2 节）。
- 频道对话也在这张表里，`kind` 为 `message`、`hops` 为 0，由 `channel.post` 或 `main` 自动落库的最终回复写入：user 的消息 `from` 为 `user:admin`、`to` 为本频道的 `main`，状态 queued，进 `main` 的 inbox，并开启一条新链路（daemon 生成 `chain_id`）；`main` 发往频道的回复 `to` 为 `channel`，状态 done、`origin` 为 `main`（旧库遗留的 `origin = 'chat'` 消息在启动打开数据库时自动迁移为 `origin = 'main'`），按单链/显式/引用规则写入 `chain_id`（混链或无链时为空），不进任何 inbox。界面时间线只显示对话消息和 daemon 的系统通知。
- 信箱至少送达一次，状态为 queued → claimed → done。默认纯内部信件合并 20ms，含用户信件的批次合并 30ms（启动时可配置覆盖）。内部窗口收到首封用户信件时，改为从该信件起等用户合并窗口，后续信件不推迟截止时间。每轮优先处理已领取信件，再按 ID 领取排队信件，每批最多 20 封，积压在轮末接续。整批消息总 UTF-8 字节 ≤ 16 KiB 时，轮次提示直接内联完整正文与附件并自动调用 `turns.markRead`，Agent 无需先调 `inbox.read` 即可处理；超出 16 KiB 或轮内新到达的信件不内联（提示标 `truncated: true`），回退由 `inbox.read({ ids?: number[] })` 批量拉取；`inbox.read` 保持幂等。`inbox.ack({ ids: number[] })` 在轮内外均可显式结单。`inbox.claim({})` 供轮外手工领取。
- **消息路线**：用户 ↔ `main` ↔ `worker`。`outbox.send` 仅用于本频道 `main` 与 `worker` 之间的双向通信（不含旧版 `receipt` / `passthrough` / `schedule_result` 字段）。
  - `main` 的 inbox 直接收用户消息、计划与事件触发以及本频道 `worker` 的消息；系统回调直接随轮次交给 `main`（第 5.5 节）。在普通频道中，`main` 的常规文字回复直接流式展示并在轮末经内部标识（内部 Agent 地址、desktop ID、page_id）脱敏后自动落库为频道消息（单一非空链路时继承 `chain_id`，混链或无链时记 `null`）；带附件、`ui` 交互块、`reply_to` 或单轮多条消息时用 `channel.post`（支持可选 `chain_id`，否则依次继承 `reply_to` 消息的 `chain_id`、本轮单一非空 `chain_id` 或 `null`）。`main` 通过 `worker.spawn/update/stop`、`outbox.send` 指挥 `worker`，无事可处理时用 `agent.sleep` 挂起。
  - `project.get({ summary: true })` 直接基于库内状态返回项目、worker 及可见目标，跳过实时 `desktops.list`（`docker ps`）外部进程调用；查容器状态仍走 `desktop.list`。
  - `agent.sleep` 除保留 `scanMs` 兜底巡检外，额外按 `sleep_until` 注册精确 `setTimeout` 唤醒定时器（上限 `2_147_483_647`ms），在提前唤醒、`kill`、`stop` 时清理并在重启时恢复。
  - `worker` 的 inbox 只收 `main` 的消息，结果经 `outbox.send` 发回 `main`，不能 `channel.post`。
  - 收发校验见第 7 节。
- **系统通知**：时间线投影为 `kind: report`、`from: daemon`、`origin: system`、`status: done`，带事件类型和对象，不进信箱。main 自己调用 `worker.stop` 不产生停止通知。
- **不设流量上限**：没有跳数上限和链路轮数预算，链路也没有停止状态，只保留 worker 数上限（第 8.2 节）。`hops` 继续由 `outbox.send` 递增，只用来区分对话（0）和显示顺序，不做拦截。已知取舍：main 和 worker 直接来回，没有自动上限，由用户暂停或终止频道（第 8.2.1 节）。
- 消息表是业务消息和执行记录的唯一记录：对话、Agent 之间的消息、执行审计、界面时间线都读它，不另存调用记录。原始事件和订阅进度由事件总线保存（第 5.5 节），时间线读取投影。daemon、bootloader 和 program 的运行日志不是记录，见第 5.4 节。执行记录是这张表上的一跳，含 cmd、参数、目标、执行者、结果、时间、所用凭证记录 ID 和版本，不含凭证内容。凡只读查询（第 7 节决策表里的只读 cmd）和 `inbox.claim`，执行记录都只记摘要（条数、命中的 ID 或查询的地址），不存查到的正文，免得记录的读者（同频道的 worker，本项目的 main）看到超出自己范围的内容，也免得反复读取时记录层层嵌套。这是规则，不靠逐个登记：新增的只读 cmd 自动适用，包括 `history.search/get`、`channel.list/read`、`agent.list/get`、`project.list/get`、`desktop.list/get`、`target.list`、`conn.list`、`artifact.get/list`、`asset.list`、`approval.list`、`rule.list`，以及 program 声明为只读的 cmd（如 `fs.read`）。完整结果只进 `replay` 列，只供 daemon 给同一调用者回放，任何 cmd 都不返回这一列。`shell.exec` 不是只读，但输出同样可能超出记录读者的范围，也只记摘要（会话、退出状态、是否超时或截断、输出字节数）；命令本身是参数，照常记录。`browser.new_page` 同理，只记页面 ID、网址和快照字节数；`browser.screenshot` 是只读，只记页面 ID、artifact 引用和图片字节数，图片不进记录。
- 记录的归属（`project`、`channel` 两列）：Agent 的调用记到调用者所在的项目和频道。user 的调用由 daemon 校验目标资源后，记到资源所在的项目和频道，不按界面当时打开的页面，也不直接信任参数：`channel.post` 记到目标频道，`approval.decide` 记到请求所在频道，`conn.close` 记到连接所在频道，`project.update` 记到该项目（频道为空）。全局设置类操作（跨项目的 `rule.*`、`user.set_password`、`account.*`、`credential.*`、`service.*`，以及目标里的 `program.*`、`token.*` 等）的 `project`、`channel` 都为空，Agent 读不到。
- 附件内容保存在产物目录，消息只存 artifact 引用，返回时补充附件元数据。

### 5.1 查询记录

- `history.search` 查询对话和执行记录，按 cmd、目标、时间、频道、Agent 筛选，返回摘要，大结果给 artifact 引用；`history.get` 按 ID 读一条。
- 范围：worker 查本频道的对话（`hops` 为 0 的消息）和执行记录，以及自己的 inbox/outbox；main 查本项目内所有频道的对话和执行记录，以及本项目内全部 Agent 的 inbox/outbox（含历史记录）。只读，不跨项目，不返回凭证内容：
  - `outbox.send` 的执行记录里 `arguments` 和 `preview` 带着正文，只给 user 和 main，worker 读到的不含这两项。这一列还要留着，同一 `request_id` 换参数时靠它返回 409，所以在读取时去掉，不在写入时去掉。
- 查询不改变消息状态，这一点不同于 `inbox.claim`。查询类调用和其他 cmd 一样遵守 `request_id` 幂等：幂等键为调用者 × cmd × `request_id`，同一 ID 重试返回第一次的结果，换参数返回 409。
- 结果带时间，能否直接复用由 Agent 判断；记录也用来避免重复执行有副作用的操作。`request_id` 的幂等规则不变。读到的外部内容带来源标记（第 7 节）。
- `channel.read` 与 `history.search` 有重叠：前者按频道顺序读消息，后者跨维度查询，两个都保留。

### 5.2 消息身份、来源与事件桥接

inbox 和 outbox 是同一条逻辑消息的两个视图：本机不复制两份正文；跨节点调用按原请求关联，不在节点之间交换消息（第 3.1 节）。字段名和存储迁移实施前定，不改变既有 `kind` 的含义。

| 信息 | 规则 |
| --- | --- |
| 消息 ID | 唯一；重发同一条时能认出是同一条，入箱幂等 |
| 回复引用 | `reply_to`，指向被回复的消息 ID（须是本频道读得到的消息），只用来关联，不改变链路（已实现） |
| 来源身份 | 具体到发送者：本节点的 Agent（含角色）、系统、程序（代码里记 `origin: program`）、用户，或某个远端节点；跨节点时记来访方所用令牌的 `key_id` 和连接 ID（第 6.8 节），不以 IP、显示名称代替，对方自报的名称只作追踪显示；来源可带物理或虚拟节点属性，有数据时才记录和显示，不做复杂拓扑模型 |
| 事件类型和事件对象 | 系统通知上的 `event_type`、`event_object` 两列，说明发生了什么、关于哪个 Agent、desktop、程序或远端节点；来源不能代替事件类型。它们是通知的字段，不是事件模块的事件 ID（第 5.5 节） |
| 上下文 | 项目、频道；跨节点保留原节点的作用域，不把同名频道视为同一频道 |
| 投递路径 | 原始来源和底层转发者分开记录，转发不覆盖原始来源 |

- 来源由认证连接和可信控制面确认，模型不能靠正文或参数自报成系统或其他节点。底层传输的入口节点、执行节点只是路由证据，不能证明报文里声明的 Agent 身份；入站时仍按已认证对端校验（第 6.8 节）。
- “已收到”“已应答”不代表业务完成；结果不明（`uncertain`）时先按原请求查询，不自动重放（第 3.1、4.6 节）。
- 系统事件记录在事件总线（第 5.5 节）。频道时间线保留既有 `kind: report` 展示格式；事件不会进入信箱。旧信箱记录仍可读。
- `approval.resolved`、`worker.stopped`、`channel.stopped`、`agent.paused` 作为回调交给所属频道的 main；当 `approval.resolved` 对应由 worker 发起且已脱钩等待的请求时，同时直接唤醒该未停止的 worker 认领执行。主调用仍在等确认时由原调用接收结果。停止、暂停和中断状态仍由控制面直接呈现。

**频道实时状态**：`/ws` 的 `agent` 事件补齐 `channel`、`paused_report`、`pause_code`、`pause_message`、`stopped_at`。新增 `agent.activity`：`{type: 'agent.activity', channel, address, role, kind: 'tool' | 'output' | 'clear', summary?, line?, at}`。

- 工具开始时推 `tool`，`summary` 包含工具名和脱敏后的命令或目标摘要。`shell.exec` 增量输出与 CLI 活跃输出按约 200ms 节流推 `output`，`line` 去除 ANSI 控制符、单行化并截断至 180 字符。摘要和输出在推送前严格过滤凭证、token、Authorization 和连接串，无法安全脱敏的内容丢弃。
- 轮次结束或清理时推 `clear`，丢弃该轮待推送的输出。活动流仅供频道实时状态展示。
### 5.3 已读位置与未读数（最小版，已实现）

界面 tab 和频道目录的未读数（ui.md 第 3.1 节）靠它，和 Agent 的 inbox 无关。

- 按读者（`user:<账号>`）和频道各存一个已读位置：读到的最后一条消息 id，只前进不后退。新表 `channel_reads (reader, channel, last_read)`，经 `store.ts` 访问；旧库启动时 `CREATE TABLE IF NOT EXISTS` 建出，没有位置的按 0 算。
- 未读数是已读位置之后时间线上的行（`hops` 为 0 的消息和系统通知），不含读者自己发的；执行记录和 Agent 之间的内部消息不算。
- `channel.mark_read({channel, id})`：只给 user。`id` 须是这个频道时间线上的行，否则 400；返回 `{channel, last_read, unread}`。界面在消息实际显示后调用，传显示过的最后一条，切到频道不自动清零。它的执行记录不归属项目和频道（同第 5 节全局设置类），Agent 读不到。
- user 调 `channel.list` 时每个频道多一个 `unread`；Agent 调用不带这一项。未读数不经 `/ws` 推送，页面收到新消息时自己加一，需要时重新调 `channel.list`。

### 5.4 记录与日志（系统日志和 user 的记录查询已实现最小版）

界面布局见 ui.md。

| 内容 | 归属 | 在哪看 | 存在哪 |
| --- | --- | --- | --- |
| 对话、指令执行记录、系统通知 | 项目和频道 | 频道动态面板看本频道；项目设置看本项目各频道的执行记录和系统通知 | 消息表（第 5 节），不另存 |
| 不属于任何项目的全局操作：规则、账号、凭证、程序、服务的变更；目标里还有令牌、节点接入与同步 | 无（`project`、`channel` 为空，第 5 节） | 设置的“日志”页 | 消息表，不另存 |
| 系统日志：daemon、bootloader、各 program 的运行日志，以及系统级事件（升级与退回、program 健康变化、登录） | 系统 | 设置的“日志”页，用于排查问题 | 本机日志文件 |
| 事件：模块发布的原始事件和各订阅的进度 | 按事件的 scope，可以不属于任何项目和频道（第 5.5 节） | 经 `event.*` 查询 | 事件总线 |

- 系统日志为运维文本，不作事件投递。daemon 写 `daemon-log.jsonl`（目录 `0700`、文件 `0600`），每行 `{time, level, source, message, project?}`，1 MiB 滚动只留上一份。凭证、令牌、连接串和消息正文不得入日志；输出和读取历史时统一脱敏，相关对象只记 ID。已归属的 runner、计划和 UI 失败标 `project`，全局认证/启动不标。写入失败不改变业务结果，只在连续故障首次报 stderr，每次仍重试；读 daemon 日志失败则报错，不当成空数据。
- `log.read({level?, source?, since?, until?, keyword?, limit?, offset?, project?})` 仅 user 与 main/worker 可用；内部项目 Agent 可查全局，普通 Agent 锁自身项目（不包含未标记行及 bootloader 日志）。`level` 为最低级别，`source` 精确匹配，`keyword` 子串匹配，默认 20 条、最多 100。倒序返回 `{logs, total, next_offset, bootloader_unavailable, write_failure}`；不限定项目且不限定来源或来源为 `bootloader` 才合并其日志。`write_failure` 为本次 daemon 最近写失败 `{at,error}`，只在重启后清除。记录仅写分页摘要。
- bootloader 将同形日志写进 `<配置路径>.logs/bootloader.jsonl`，来源固定 `bootloader`，512 KiB 滚动；启停前建目录（`0700`）和文件（`0600`），写失败仅报控制台，不阻断升级。daemon 通过 `OCTOPUS_BOOTLOADER_LOG` 读当前文件和 `.1`，部署须挂目录且进程有权限读。`pnpm boot logs [配置路径] [--level info|warn|error] [--limit 条数]` 可离线按正序读（默认 info、50 条），缺文件或参数错出口 3。
- `system.health()` 仅 user，返回 `{daemon:{version, started_at}}`，直启时版本为空。daemon 的错误用 `system.alert` 提醒用户，不写内置频道；同类别每 5 分钟仅推一次，最多跟踪 200 键。`system.alerts({since?,window_ms?})` 仅 user，返回 `{count,paused_agents,recent_errors,latest_at,dismissed_at,internal_channel}`；暂停 Agent 不受时间窗限制，每项带不透明确定性事件 `key`（覆盖 Agent 身份、暂停报告及创建时间、原因与 `sweep_failed_at`，或已停止清理失败的身份与时间），服务端过滤 `meta` 中已忽略的暂停 `key` 并按可见项重算 `count` 与 `latest_at`；错误默认最近 1 小时、严格晚于 `since` 与忽略水位、按来源及消息合并，倒序最多 20 条（含时间、来源、正文、次数和可选项目）。`system.alerts_dismiss({key} | {at?, keys?})` 仅 user（`key` 与 `at`/`keys` 互斥）：传 `key` 时仅记录当前仍活跃的该暂停事件 `key` 且不推进 `alerts_dismissed_at`；传 `keys`（含空数组）时仅记录列表中当前仍活跃的暂停事件 `key`，避免吞掉并发新到达的未见暂停告警；仅传 `at` 时单调推进 `alerts_dismissed_at`（不超过当前服务端时间）而不隐式吞掉未列出的暂停告警；同时传 `keys` 与 `at` 时在同一事务中原子持久化匹配的暂停事件 `key` 并单调推进水位；传入空对象 `{}` 时记录全部当前活跃暂停事件 `key` 并推进 `alerts_dismissed_at`。忽略只写 `meta`、不修改 `agents.paused_report` 也不恢复 Agent，并自动清理已失活的旧 `key`；出现新的暂停事件、原因或 `sweep_failed_at` 时 `key` 变化会自动重新显示。忽略成功后向 user WS 客户端广播 `system.alert` 同步其他标签页。
- user 使用 `channel.read` 查频道动态；`history.search` 按经校验 `project` 查询项目记录，未指定则只查全局；可按 cmd、目标、频道、Agent、时间、`kind` 和 `outcome` 筛选，倒序分页。Agent 不得传 `project`，范围见第 5.1 节。`history.get` 可查 user 有权的一条记录，完整回放列永不外露；不提供跨项目搜索。
### 5.5 事件总线

- 核心发布系统事件。`connector.updated` 记录状态并投影到相关启用应用的频道，可查阅但不唤醒 Agent。频道内的控制回调以结构化事件进入 main 的轮次，处理成功后确认；时间线继续使用既有的系统项格式。
- `credential.refresh_failed` 仅在 `refresh_status` 转为 `failed` 时向有应用引用该凭证的每个项目各发一次。载荷仅含 `{ credential_id, credential_name, reason }`，原因已脱敏，不含密文或令牌。
- OpenAPI 连接器用 `x-octopus.events` 声明自定义事件类型。类型必须属于已安装连接器的 `<connector>.*` 命名空间；核心类型和核心命名空间保留。WS `event` 帧和认证后的 HTTP 入站共用校验，来源身份由 daemon 绑定，payload 不决定来源、项目或频道。
- `x-octopus.events` 是数组，条目可以是完整类型名字符串，也可以是 `{ name, description?, payload_schema? }`，两种格式可以混用。最多 100 项，名称唯一且最长 160 字符；描述去除首尾空白后最长 512 字符；`payload_schema` 是最多 8192 字节的 JSON Schema 对象，保存前移除 schema 关键字 `pattern` 和 `patternProperties`。`options_schema.events` 仍只存类型名，扩展信息另存为 `event_defs`。`event.types` 和 `schedule.list.event_types` 返回事件元数据；未声明结构时使用通用对象 schema。结构仅用于发现字段和配置 `filter_json`，不改变入站校验。
- 声明 `x-octopus.ws` 的启用应用由 daemon 建立 WS 连接，建连时将应用非空选项（剔除 `base_url`）编码进 `X-Octopus-Options`（Base64URL JSON），并与主动命令执行复用同一 `credKey` 及长连接；应用选项或凭证变更时自动轮换连接。连接器可通过 WS 发送 `{"type":"event","event_type":"example.message.received","actor_id":"...","ack_id":"...","payload":{}}`（`actor_id` 可选，表示外部平台操作人 ID；`ack_id` 可选，`1..128` 字符，若携带则 daemon 在事件落库/处理完成后回发 `{"type":"event_ack","ack_id":"...","ok":true|false}` 供连接器在确认落库后再向上游回复 ACK）。声明事件的 HTTP 应用可用 `event.ingest_key_issue` 签发专用令牌，再以 `Authorization: Bearer …` 请求 `POST /events/ingest`，请求体使用相同字段并省略 `type`。轮换或吊销立即生效，服务端只存令牌摘要。`app.list` 和 `app.get` 仅为声明事件的 HTTP 应用返回布尔值 `event_ingest_key_set`。
- 自定义事件的 `payload` 是不超过 8 KiB 的 JSON 对象。相同来源应用、类型与 `dedupe_key` 只写一次。事件链最大深度为 5。自定义 payload 不传凭证，也不作为 Agent 指令。连接器处理 Agent 触发的请求时，从 WS `event_context` 或 HTTP `X-Octopus-Event-Chain`、`X-Octopus-Event-Depth` 获取父链，回送事件须带相同 `chain_id` 和递增后的 `depth`。独立外部事件省略链字段。
- 外部事件身份归属与防提权：携带 `actor_id` 的外部事件优先按来源应用名（`source_app`）反查 `users.external_ids`（大小写不敏感 provider 键）；仅当同一连接器下仅存在唯一启用应用时才回退按连接器名（`connector`）反查；存在重复归属、未映射或账号停用时均 fail-closed 记脱敏错误并记录受限哨兵 `RESTRICTED_TRIGGERER`（`__restricted__`，严格 `isOwner: false`），并按项目订阅的 `unmapped_actor_policy` 决策——默认 `'ignore'`（不投递给 Agent，旧库 `project_event_subscriptions` 启动时原位幂等迁移补齐默认值），显式配置 `'restricted'` 时以受限哨兵身份投递且永不提权；未携带 `actor_id` 的事件按订阅创建者身份投递，绝不留空。
- 用户可按项目、频道、类型（精确或前缀 `.*`）和 payload 顶层字段等值订阅。连接器事件要求项目有对应的启用应用。`stream` 订阅按游标读取和确认；`main` 订阅即时显示频道系统项，并把结构化触发一跳直达 `main`（旧库遗留的 `target_role = 'chat'` 订阅与未结 `chat.*` 投递在打开数据库时自动迁移到 `main`），后续指令照常鉴权和确认。单次投递以事件和订阅 ID 去重，重试不会重复发信。
- `event.list` 查询事件，`event.subscriptions` 查询订阅。无项目参数的 `event.list` 同时保留旧前端使用的 `subscriptions` 字段。现有节点订阅的快照、游标和确认合同保留。计划发布的 `schedule.fired` 以计划 ID 和触发时刻去重。

#### 5.5.3 外部交互卡片确定性闭环

外部平台交互卡片（如审批卡、运维确认卡）的按钮点击不交给 LLM 猜测执行，而是由服务端按事前锁定绑定确定性完成：

- **绑定存储与命令（`card_actions`、`card.action_bind`）**：`card_actions` 按 `(source_app, card_id)` 唯一持久化绑定记录与状态机（`pending` → `executing` → `succeeded` / `failed`，或 `pending` → `expired` / `resolved`）。`card.action_bind` 对 `main`、`worker`、`user` 开放（`risk: 'internal'`），支持两类卡片：
  - `kind: 'approval'`：绑定本频道待确认的 `approval_call_id`，动作仅可指定 `decision`（`approve` / `reject`），`allowed_users` 仅允许活跃 `owner`；
  - `kind: 'command'`：动作锁定目标 `cmd`、`args` 及可选 `followup`，禁止绑定敏感/控制面命名空间命令；静态命令须允许 `user` 且非 `ownerOnly`，动态外部扩展命令须由管理员上下文绑定。
  - 绑定同时校验目标频道未归档、来源应用已声明事件回调并在当前频道开启，且命令卡的动态目标命令在当前频道解析有效；可选 `update_cmd` 仅允许来源连接器自身命名空间的卡片更新命令（`card_update` / `cards_update` / `*_card_update` / `*_cards_update`），刷新时无条件锁死 `host = source_app` 与 `card_id`/`out_track_id`。
- **回调前置拦截与原子执行**：来源应用推送 `*.card.action` 或 `card.action` 事件时，入站阶段先于普通事件订阅匹配 `(source_app, out_track_id ?? card_id)`；命中已绑定卡片即跳过普通 LLM 订阅投递。回调校验目标频道未归档、来源应用仍在全局及本频道启用、活跃映射身份、`allowed_users`（空时默认仅 `owner`）、审批卡 `owner` 约束与目标频道可见性；对于 `kind: 'command'` 且点击人非 `owner` 时，须按策略引擎逐一校验主命令与 `followup`（`allowAuto: false`，未命中放行规则则拒绝且保持 `pending`），未授权或未知 `action_id` 点击仅记日志并保持 `pending`；过期卡片直接转 `expired`。合法点击经 `WHERE state = 'pending'` 原子 CAS 抢占进入 `executing`（并发重复点击丢弃）：审批卡以点击人身份执行 `approval.decide`，命令卡按锁定参数执行主命令及可选 `followup`（动态连接器命令经受控频道上下文 `card:<id>@<project>/<channel>` 执行并沿用应用/频道开关校验；`followup` 失败直接进入终态 `failed` 并记脱敏 `ERROR` 日志，绝不回退 `pending`）。
- **卡片刷新、重启恢复与状态同步**：终态落库后尽力而为调用 `update_cmd` 刷新外部卡片（自动适配 OpenAPI `body` 嵌套与扁平 schema，失败仅记脱敏 `ERROR` 日志，不回滚已生效业务结果），并发布保留系统事件 `card.action_resolved` 通知所属频道 `main`。若 daemon 重启时存在残留 `executing` 记录，启动恢复自动转为终态 `failed`（提示「服务重启中断，执行结果需人工核对」）、触发尽力而为刷新并发布 `card.action_resolved`，绝不重放外部写命令。若审批已在 Web 端处理或过期，`approval` 变更钩子同步将关联待点卡片转为 `resolved` / `expired` 并触发刷新。

#### 项目计划

- 计划属于一个项目及其目标频道。触发方式为五段 Cron、单次时间或事件。Cron 使用 IANA 时区（默认 `Asia/Shanghai`），日与星期均受限制时取并集。夏令时跳过不存在的本地时间，重复时段按两个实际时刻运行。停机恢复时最多补发当前保存的一个到期时刻，再从当前时间计算下一次。
- 定时、单次和手动运行发布 `schedule.fired`。事件计划通过项目订阅匹配系统事件及本项目启用应用声明的事件，支持精确类型、前缀 `.*`、指定来源与顶层等值筛选。系统事件的项目和频道范围照常生效。应用失去访问权限时暂停运行（含手动测试），已委派 main 的任务继续收尾。自动订阅排除 `schedule.fired`，避免计划互相触发。
- 同一个计划同一时间只有一个运行。跳过策略记录被跳过的触发；排队最新策略只保存最近一个待处理触发。单次计划的到期时刻被消费后关闭自动触发，仍可手动运行。手动运行不会改变自动运行时间。
- 首次投递在同一事务写运行记录、显示「定时任务：… 已触发」或「系统事件：… 已触发」、一跳直接唤醒 `main`。时间线项目本身是触发通知，连接器内容仅是数据，现有审批门禁照常生效。`main` 按任务说明直接处理或派发 `worker`，轮次结算后写入终态（等待审批或下游 Agent 消息处理期间仍记为运行中，无法继续的轮次标记失败）。频道显示触发、委派和需要确认的状态；完成即汇报模式显示终态，异常汇报模式仅在失败或需要确认时提示。
- 用户在频道与 `main` 对话提出计划需求。`schedule.list/get` 对 user、`main` 开放；`schedule.create/update/delete/run_now` 对 user、`main` 开放，`main` 的写操作走 `external` 确认，本项目开启自动执行或命中规则时直接放行。Agent 省略项目时使用当前项目，创建时省略目标频道则用当前频道。不允许越项目查询或变更。内置 `daemon` 应用停用时，这些命令在 Agent 的目录里标为已停用，不可执行。
- 用户在计划页查看、处理待确认和执行启用、暂停、立即运行、删除，不在界面创建或编辑。用户调用直接运行。运行记录随计划删除，计划和历史通过 `connector_app_v1` 的增量表落库。

**跨节点分发**：

- Peer 通过 HTTP 发现授权项目的事件，优先经 WebSocket 接收，断线后通过 HTTP 按游标补拉（见第 6.8 节）。本机项目启用的事件订阅和事件计划均可触发接收。节点应用的「事件」页只读展示远端项目能力、关联项目的 Agent 事件计划（可跳转计划页）及非空的历史手动订阅兜底清理，不提供人工添加订阅表单。
- 资源所在的节点是权威。远端事件保留来源 `origin_node`，对端只对外暴露本机产出的事件，不再转发导入的事件。
- 逻辑时钟只用来排序，不代替投递游标、确认位置和资源自己的版本号。

**本地存储**：事件用 UUID 标识，按独立自增游标读取。已有消息行和订阅游标保持原样。程序更新事件只存程序名、版本和原调用来源；时间线投影不承担投递职责。

### 5.6 聊天内声明式交互块（Gen UI）

`main` 在需要用户做选择、对比方案、填写简短参数或查看指标/图例时，可通过 `channel.post` 附带可选声明式 JSON Spec 字段 `ui`；普通纯文本/Markdown 回复仍直接流式输出。交互块不赋予任何额外业务权限：普通决策按钮或迷你表单仅以当前登录 `user` 身份向所在频道发一条正常回复消息（带可读正文摘要、`reply_to` 与结构化 `ui_response`），沿既有 `user -> main` 链路与审批边界流转。

- **存储与复用**：复用既有 `messages` 表，新增可空 JSON 列 `ui`（附着在 `main` 消息上的声明式交互块）、`ui_answer`（附着在原交互消息上的已作答锁定记录）与 `ui_response`（附着在用户回复消息上的结构化作答载荷），不另建表。`channel.read`、`history.get`、`inbox.read` 与 `/ws` 消息体返回非空的 `ui`、`ui_answer`、`ui_response`，其中 `ui.confirm` 的服务端动作绑定不对外返回。
- **声明式 JSON Spec（`version: 1`）**：
  - 根对象：`{ version?: 1, title?, blocks: [...] }`（`version` 缺省按 `1` 处理，仅接受 `1`；`blocks` 非空）。仅限 `main` 角色在 `channel.post` 中携带 `ui`；提供 `ui` 时 `body` 可省略。
  - 白名单块类型（仅允许已知字段，严禁 CSS 字符串、JS 表达式、原始 HTML、`javascript:` URL）：
    1. `card`：`{ type: 'card', title?, badge?, blocks: [...] }`
    2. `stack`：`{ type: 'stack', direction?: 'vertical' | 'horizontal', blocks: [...] }`
    3. `text`：`{ type: 'text', content, tone?: 'default' | 'muted' | 'accent' | 'danger' }`
    4. `kv`：`{ type: 'kv', items: [{ label, value }] }`
    5. `metrics`：`{ type: 'metrics', items: [{ label, value, delta?, tone?: 'default' | 'good' | 'warn' | 'danger' }] }`
    6. `chart`：`{ type: 'chart', kind: 'bar' | 'donut', title?, items: [{ label, value, unit?, tone?: 'accent' | 'good' | 'warn' | 'danger' | 'muted' }] }`（前端以纯内联 SVG 几何属性与语义 CSS 类渲染，无内联 `style` 与裸色值）
    7. `actions`：`{ type: 'actions', items: [{ id, label, value?, style?: 'primary' | 'default' | 'danger' }] }`（同一消息内 `action.id` 唯一）
    8. `form`：`{ type: 'form', id?, fields: [{ name, label, type: 'text' | 'textarea' | 'select' | 'radio' | 'checkbox', required?, placeholder?, options?: [{ label, value }], default? }], submit_label? }`（单条消息至多 1 个 `form`，字段 `name` 唯一，`select`/`radio` 须提供非空 `options`）
  - **硬上限与校验**：序列化 JSON 字节数 `<= 16 KiB`；总节点数（含嵌套）`<= 40`；嵌套深度 `<= 5`；短标签/标识 `<= 200` 字符，正文/值 `<= 2000` 字符；不合法时返回 `INVALID_ARGUMENTS` 及具体原因供 `main` 修正。
- **用户作答与防重放（`channel.ui_respond`）**：
  - 仅限 `user` 角色（`risk: 'internal'`），参数 `{ channel, message_id, action_id?, values? }`（`action_id` 与 `values` 二选一）。
  - 服务端校验目标 `message_id` 属于当前项目和频道、存在包含 `actions` 或 `form` 的 `ui`、且尚未被作答；按原消息 `ui` 校验 `action_id` 或表单字段（字段白名单、必填项、`select`/`radio` 选项合法值）并生成可读回复摘要。
  - 在单一数据库事务内写入用户回复消息（`reply_to: message_id`、可读摘要 `body`、结构化 `ui_response`，进本频道 `main` inbox）并原子执行 `UPDATE messages SET ui_answer = ? WHERE id = ? AND ui_answer IS NULL`；同一 `request_id` 按 Catalog 通用幂等规则返回原结果（保障断网超时安全重试），任何新的重复提交（新 `request_id`、不带 `request_id` 或跨窗口/刷新后再次提交）均回滚并返回 `CONFLICT`（HTTP 409），杜绝重复作答与重放。`ui_response` 序列化体积须 `<= 16 KiB`，超限时拒绝提交并回滚，原消息不锁。
  - 带执行绑定的审批卡按钮仅提交 `{ channel_id, message_id, action_id }`（兼容旧 `channel` 参数）。`ui.confirm` 与 `channel.post.ui` 共用服务端执行绑定。Gen UI 在 `actions.items[].exec` 或 `form.exec` 声明 `{ cmd, args?, include_values? }`。仅表单的 `include_values: true` 会传入校验后的表单值，固定 `args` 不可被覆盖；绑定和制卡时频道发起用户一起落库，不对浏览器返回。服务端在同一事务用登录用户校验卡片归属、确认未作答、执行白名单动作并写入回复与锁定记录。发布和撤回要求草稿 ID 精确匹配，草稿已变更返回 409，版本不存在返回 404，均不锁卡或广播。提交成功后先向本人全部连接推送 `ui.version.updated`，再发布 `ui_answer` 频道回复并唤醒 Agent。
  - 回执、频道回复和卡片锁定记录携带 `execution`。`{ mode: 'reply_only' }` 只送交 Agent。`{ mode: 'executed', cmd, status: 'ok', summary, version?, version_id?, draft_id? }` 表示系统已经执行，Agent 不得再调用相应命令。白名单为 `ui.version_publish/discard/rollback/reset`、`ui.capability_decide`、`canvas.rollback`、`canvas.approve` 和 `schedule.update`；计划启停仅可启停当前频道的既有计划，回执附实际状态。审批放行、立即运行计划和频道运行控制目前不进入此事务白名单。
  - 提交后经 `/ws` 推送新回复 `{type: "message", message}` 并唤醒 `main`，同时推送 `{type: "message.update", message}` 更新原消息的 `ui_answer` 锁定状态，确保刷新、切频道与多窗口一致锁定。

### 5.7 系统 UI 共驾与千人千面版本协议（Gen UI 场景 1）

在保留第 5.6 节聊天内轻量交互卡（`ask_user_card` / 审批确认卡底座）的基础上，Octopus 为系统自身界面提供两项正交能力：**浏览器 UI 共驾**与**按 `user_id` 隔离的千人千面界面改造及版本管理**（第一期仅对 UI 改造做版本记录，不与业务配置混在一起）。

#### 5.7.1 双向 `/ws` UI Bridge 协议

既有 `/ws`（只认已登录用户的同源会话 cookie，文本帧上行上限 64 KiB）扩展为双向共驾桥（`UiBridge`），按 `caller`（即 `user:<account>`）严格隔离：

- **客户端上行帧**：
  - `{ type: "ui.hello", session_id, route, rev?, copilot_active?, focused? }`：页面加载或重连后注册当前标签页会话（`ui_session`）；服务端随即向该连接下发一次当前控制权状态 `ui.control.updated`，确保新开或重连标签页与既有接管状态同步。
  - `{ type: "ui.state", session_id, route?, rev?, copilot_active?, focused? }`：路由切换、DOM 乐观锁版本号 `rev` 递增、窗口聚焦变化或小窗态切换时增量上报。
  - `{ type: "ui.control", session_id?, owner: "user" | "agent", channel_id? }`：用户主动切换当前会话的界面控制权（`user` 接管 / `agent` 交还）。切换为 `user` 时广播 `ui.control.updated` 并立即下发 `ui.presence`（`state: "idle"`、`phase: "idle"`、`reason: "taken_over"`）撤除氛围光与虚拟光标；切换为 `agent` 时重置该用户全部在线连接的控制权并广播 `ui.control.updated`。若持有 `user` 接管的标签页断开且该用户无其他仍持有 `user` 接管的在线连接，服务端自动回退为 `agent` 并广播 `ui.control.updated`，避免永久锁死。
  - `{ type: "ui.rpc.result", rpc_id, ok, result?, error? }`：回复服务端发出的客户端工具调用。
- **服务端下行帧**（严格仅推送给对应 `user_id` 的 WS 连接，严禁跨用户广播）：
  - `{ type: "ui.rpc", rpc_id, method, params }`：调用活跃标签页执行 `ui.snapshot` / `ui.navigate` / `ui.act`；同一用户多标签页时优先路由到 `focused === true` 且最近活跃的会话；无活跃连接返回 `CONFLICT`，断连或超时立即失败并清理挂起请求。
  - `{ type: "ui.control.updated", owner: "user" | "agent", session_id, channel_id, at }`：向该用户全部在线标签页广播当前控制权归属与更新时间，并在 `ui.hello` 握手后定向回推给新连标签页。
  - `{ type: "ui.presence", agent?, role?, channel_id, state, phase?, action?, stage?, target?, route?, label?, rev?, canvas_id?, reason?, at? }`：驱动前端全视口氛围光、底部实时控制胶囊（Live Ticker）与多 Agent 虚拟光标层（`#copilot-layer`）及目标扫描高亮（`state`: `'navigating' | 'acting' | 'confirming' | 'generating' | 'idle'`，`phase`: `'generating' | 'idle'`，`action`: `'manifest' | 'navigate' | 'focus' | 'fill' | 'select' | 'toggle' | 'click' | 'draft_save' | 'confirm' | 'canvas_create' | 'canvas_update'`，`rev` 为草稿修订号或画布版本号，`canvas_id` 为画布 ID，`reason`: `'done' | 'interrupted' | 'taken_over' | 'timeout'`，`at` 为 ISO 时间戳）。在 `ui.manifest`、`ui.draft_save` 与 `canvas.create`/`canvas.update` 期间广播 `phase: 'generating'`；Agent 轮次正常结束、休眠、失败或停止时，以及 `agent.interrupt` 调用瞬间，运行器立即通过 `clearPresence` 下发 `state: 'idle'`（带 `reason: 'done' | 'interrupted'`）实时清场，无需等待超时。
  - `{ type: "ui.version.updated", user_id, state, draft_rev?, updated_at? }`：草稿保存、分阶段原地更新、撤回、版本固化、回滚或恢复默认后立即同步该用户的 `{ active, draft, versions, recent_discarded }`（含草稿修订号 `draft_rev` 与 `updated_at`），草稿写入时同步驱动前端草稿实时预览与底部实时控制胶囊状态切换。

#### 5.7.2 共驾客户端原语与安全门禁

所有 `ui.*` 命令均遵循 Catalog `模块.动作` 命名规范并归属内置 `ui` 应用：

- **只读与交互原语**：
  - `ui.manifest`（`user | main | worker`，`risk: 'read'`）：按需返回 Octopus 前端开发与共驾契约（`kit.css` 真实主题 CSS 变量清单、安全壳保护选择器、站内路由、插槽、`data-ai-id` 配置锚点、通用目标注册表 `target_registry`（覆盖 `#settings/*`、`#project-settings`、频道设置弹窗与 `#settings/users` 等核心页面的非破坏安全点击、可填字段、人工独占与敏感密码锚点）、安全可点击白名单 `safe_click_kinds`、多步表单上限 `form_max_steps`、只读数据源字段结构、分阶段预览提示与 `SystemUiSpec` 用法示例），平时不占 Prompt 上下文；由 Agent 调用且可唯一解析目标用户时广播 `ui.presence`（`phase: 'generating'`，`label: '读取界面结构'`，`target: 'main'`）。
  - `ui.snapshot`（`user | main | worker`，`risk: 'read'`）：读取当前活跃页面的语义快照（`route`、`rev`、`title`、`copilot_active`、`focused`、`ime_composing`、`elements`、`validation_errors`）；控件描述补充 `safe_click`、`role`、`sensitive`、`autosave`、`duplicate` 及约束元数据（`min` / `max` / `maxlength` / `required`），对 `type="password"`、`[data-secret]`、`[data-ai-sensitive="true"]` 永不回传值或勾选态，同时由服务端桥接缓存最近快照用于服务端校验与过期 `base_rev` 拦截。
  - `ui.navigate`（`user | main | worker`，`risk: 'internal'`）：校验白名单站内路由（含个人专属视图 `#view/<id>`）或弹窗（如 `modal: 'provider'`），广播 `ui.presence` 导航态并切换页面，自动切入右下角悬浮共驾窗，返回新快照。
  - `ui.act`（`user | main | worker`，`risk: 'internal'`）：附带 `base_rev` 与 `action`（`focus | fill | select | toggle | click | fill_form`）操作页面控件，广播 `ui.presence` 光标并驱动前端全视口 SVG 镂空聚光灯（`#copilot-spotlight`）与紧凑状态胶囊。支持有界等待挂载（`wait_ms <= 3000`）、延迟阻尼渐进填表（`instant?: boolean`，逐拍检查接管/失焦/IME/DOM 脱离，完稿后统一派发规范化 `input` + `change`）、顺序多步表单 `fill_form`（`steps` 1..20 与可选 `confirm_target` 聚光灯移交，绝不自动点击提交）、以及字段契约校验（下拉选项、数值 `min`/`max`、`maxlength`）。点击动作在服务端（校验缓存快照）与前端 DOM 执行 5 层白名单纵深防御：仅放行显式声明 `data-ai-safe-click` 属于 `open_form | switch_tab | filter | select_option | view_detail | expand | close_panel` 的非破坏安全控件，拦截 `human-only`、提交/保存/删除/审批/重置等高危按钮及密码/敏感/即时落库字段，要求改走真人确认或 `ui.confirm`；前端执行 CAS 乐观锁（`base_rev !== current_rev` 返回冲突）与 Focus/IME 锁，服务端同步拦截过期 `base_rev < cached.rev`。
  - `ui.confirm`（`main | worker`，`risk: 'internal'`）：高亮页面目标区域（广播 `ui.presence` `confirming`），并在所属频道发布一条复用 `messages.ui` 与 `channel.ui_respond` 原子防重放锁定的结构化确认卡（在右下角对话小窗实时呈现）。最终提交、固化版本、回滚或业务审批必须由真人通过 `event.isTrusted` 点击触发，Agent 无法伪造用户确认。
- **用户接管门禁（`USER_TAKEN_OVER`）**：当目标用户的活跃 UI 会话处于 `control_owner === 'user'` 时，Agent（`role !== 'user'`）发起的页面写操作 `ui.navigate`、`ui.act` 与 `ui.draft_save` 一律以 `CONFLICT`（含 `USER_TAKEN_OVER` 标识）拒绝，且不广播 `navigating`/`acting`/`generating` 存在态、不触发客户端 RPC、不落库草稿；只读原语（`ui.manifest`、`ui.snapshot`、`ui.version_list`）继续放行（`ui.manifest` 接管期间不广播生成光标），用户本人发起的 `ui.*` 命令不受限制。
- **`user_id` 归属判定**：`user` 角色恒以自身 `caller` 为 `user_id`；Agent 角色按所在频道最近一条 `origin = 'user'` 消息的 `from` 解析目标 `user_id`（新频道无历史用户消息时仅当全站恰好有 1 位在线 `user_id` 才绑定该唯一用户，多用户并存且无法归属时返回 `FORBIDDEN`，绝不猜测或越权跨用户操作）。

#### 5.7.3 千人千面 `SystemUiSpec` v1 与 `ui_versions` 存储

- **SQLite 表 `ui_versions`**（幂等建表并按列检查幂等补列，保持 `schema_version = 'connector_app_v1'`，严格按 `user_id` 隔离）：
  - 字段：`id TEXT PRIMARY KEY`、`user_id TEXT NOT NULL`、`version INTEGER NOT NULL`（草稿为 `0`，固化时在单事务内分配 `MAX(version) + 1` 即 `1, 2, ...`）、`status TEXT NOT NULL`（`'draft' | 'published' | 'discarded'`）、`title TEXT NOT NULL`、`summary TEXT NOT NULL`、`spec_json TEXT NOT NULL`、`active INTEGER NOT NULL DEFAULT 0`、`created_by TEXT NOT NULL`、`created_at TEXT NOT NULL`、`updated_at TEXT`、`rev INTEGER NOT NULL DEFAULT 1`、`published_at TEXT`、`discarded_at TEXT`、`source_project TEXT`、`source_channel TEXT`。
  - **分阶段渐进式草稿预览（`ui.draft_save`）**：支持可选参数 `merge?: boolean`、`draft_id?: string`、`expected_rev?: number`、`stage?: string`（如 `'theme' | 'layout' | 'views' | 'shell' | 'polish'` 或短文本 `<= 40` 字）与 `target?: string`（区域提示 `'theme' | 'sidebar' | 'main' | 'shell'` 或安全 `[data-slot]`/`[data-view]` 标识）。当 `merge: true` 时强制走严格用户归属解析（多用户共享频道无单用户轮次绑定时返回 `FORBIDDEN`，不回退最近发言者），并在单事务内要求当前已存在活动草稿且匹配传入的 `draft_id`/`expected_rev`（草稿已撤回、不存在或修订号冲突均返回 `CONFLICT`，严禁回退为新建或复活旧草稿）；合并增量片段（`theme`、`layout`、`views`、`widgets`、`shell`）后经完整 `validateSystemUiSpec` 校验，原地更新草稿行（保留原 `id`、递增 `rev`、刷新 `updated_at`）。默认覆盖（非 `merge`）仍保持软丢弃旧草稿并生成新 `draft_id` 的并发保护语义。Agent 调用 `ui.draft_save` 时响应仅返回草稿元数据（不含合并后 `spec`），并广播 `ui.presence`（`phase: 'generating'`、阶段标签与 `target`）及携带 `draft_rev`/`updated_at` 的 `ui.version.updated`；`ui.manifest` 同样走严格用户归属，无法唯一归属时不广播光标。
  - **草稿修订并发保护（`(draft_id, rev)`）**：`ui.version_publish`、`ui.version_discard`、`ui.version_rollback`、`ui.version_reset` 与聊天审批卡（`ui.confirm` / `channel.ui_respond`）均支持在单事务内同时校验 `(draft_id, expected_draft_rev)`；聊天审批卡制卡时自动快照当前草稿的 `(draft_id, rev)`，旧修订审批卡绝不可发布或撤回新修订草稿，不匹配一律返回 `CONFLICT`。
  - `ui.confirm` 保留 `confirm_action`、`confirm_label`、`cancel_label`、`draft_id` 和 `version_id`。可选 `cancel_action` 支持 `none`、`ui.version_discard`、`ui.version_rollback`、`ui.version_reset`。可选 `actions` 覆盖默认按钮，共 1 至 4 项，每项为 `{ id, label, tone?, exec? }`，`tone` 为 `primary`、`danger`、`default`，`exec` 使用通用绑定结构，兼容 `draft_id` 与 `version_id` 简写。草稿按钮未给 ID 时绑定制卡时的当前草稿，回滚必须绑定目标版本。仅指定发布时默认展示「确认保存新版 UI」「撤回草稿」「暂不发布」，前两项直接执行，最后一项只记录选择，默认发布三按钮模式固定使用「暂不发布」，避免旧 `cancel_label` 把仅回复项写成「撤回」。
  - 生命周期：每位用户最多 1 条 `draft`；`ui.draft_save`（`user | main | worker`）保存/覆盖草稿并触发预览，Agent 调用时从自身认证地址自动记录 `source_project` 与 `source_channel`（绝不接受外部入参伪造，普通 `user` 直接调用为 `null`）；四条草稿丢弃路径（主动撤回 `ui.version_discard`、新草稿覆盖 `ui.draft_save`、回滚 `ui.version_rollback`、恢复默认 `ui.version_reset`）统一将旧草稿更新为 `status = 'discarded'`、记录 `discarded_at` 并清空 `spec_json = '{}'`（留状态不留大配置，不提供草稿恢复或回收站）；`ui.version_list`（`user | main | worker`，`read`）按 `user_id` 隔离返回 `{ active, draft, versions, recent_discarded }`（`recent_discarded` 为最近 10 条已丢弃草稿元数据，不含 `spec_json`）：`user` 角色返回本人完整状态，Agent 角色优先绑定当前轮次触发用户（多用户并发轮次或无轮次绑定的多用户频道拒绝读取）且仅返回版本元数据（剥离 `spec` 字段）；`ui.version_publish` / `ui.version_discard` / `ui.version_rollback` / `ui.version_reset` / `ui.version_delete` **仅限登录 `user` 执行**，严禁 Agent 自行固化、回滚、重置或删除。`ui.version_delete` 接受不可变版本 `id`，严格校验归属当前用户、`status = 'published'` 且非当前生效（`active = 0`，删除生效版本返回 `CONFLICT`），删行后写入 `ui.version.deleted` 结构化事件（仅按被删版本自身来源项目/频道路由，不借用草稿或当前生效版本频道）并广播 `ui.version.updated`。`ui.version_rollback` 与 `ui.version_reset` 支持可选 `expected_draft_id`（`string | null`），在同事务内校验当前草稿 ID 与预期一致，避免并发新建草稿被静默丢弃。
  - **版本变更系统事件回传（第 5.5 节）**：五条版本变更命令在状态实际变化时于同一事务写入系统事件 `ui.version.discarded`、`ui.version.published`、`ui.version.rolled_back`、`ui.version.reset`、`ui.version.deleted`（重复回滚至已生效版本且无草稿被丢弃时幂等返回 `changed: false`，不写事件、不唤醒也不推送 `ui.version.updated`）。系统事件命名空间仅保留 `ui.version.*` 子前缀，不抢占其他 `ui.*` 连接器事件。`ui.version.*` 事件按 `payload.user_id` 严格按用户隔离，`event.list`、`event.read` 与项目事件订阅仅对事件所属用户可见。路由目标优先取受影响草稿的 `(source_project, source_channel)`，无草稿时退回原 `active` 或目标版本的来源频道，并校验频道仍存在且当前最近一条用户消息仍属于操作用户；若频道已被其他用户接管、无来源频道或频道已删，则仅写用户私有 `events` 审计记录（`project: null, channel: null`），不向共享频道发通知或唤醒。页面直接按钮调用且来源频道校验通过时，经现有系统事件回调路径以 `deliver: true` 写频道通知并唤醒该频道 `main` Agent；经由 `channel.ui_respond` 审批卡触发时通过内部事务上下文标记以 `deliver: false` 仅写 `events` 审计表，避免重复频道通知与双重唤醒。
- **`SystemUiSpec` v1（高表达力白名单，总序列化 UTF-8 `<= 64 KiB`，全树递归拒绝 `__proto__`/`constructor`/`prototype`）**：
  - `version`: `1`
  - `theme?`：自由主题与视觉重塑，支持 `mode`（`auto | light | dark`）、`accent`（合法 CSS 颜色）、`density`（`comfortable | compact | spacious`）、`radius`（`sharp | default | rounded | pill`）、`sidebar_width`（`180..420`）、`font_scale`（`sm | md | lg`）、`surface`（`default | warm | cool | glass`）、自由语义 CSS 变量 `tokens`（最多 64 项，键匹配 `/^--?[a-z][a-z0-9-]{0,47}$/`，禁直写 `--fx-*`，值禁 `url(`/`@import`/`expression(`/`behavior:`/`-moz-binding`/`;`/`{`/`}`/`/*`/`*/`/`</style`/`javascript:`）、声明式视觉特效 `effects`（`glass_opacity` `0.45..0.98`、`glass_blur` `0..32` px、`scrim_color` 安全 CSS 色值 `<= 80` 字符、`scrim_opacity` `0.15..0.85`、`aura_style` `aurora | neon | pulse | prism | minimal | none`、`aura_opacity` `0.2..1.0`、`aura_colors` 1–3 个安全 CSS 色值、`backdrop_effect` `none | aurora-mesh | grid-glow | spotlight | vignette`、`backdrop_opacity` `0.08..0.65`、`motion_intensity` `calm | normal | vivid`；服务端严格范围与色值校验并在 `ui.manifest.effects_schema` 暴露，`ui.draft_save({ merge: true })` 支持深度合并与子字段传 `null` 重置，前端经 CSSOM `--fx-*` / `data-fx-*` 二次钳制应用且绝不遮挡 `#copilot-live-pill` 与逃生入口；`ui.navigate` / `ui.act` / `ui.draft_save` / `ui.confirm` 另支持可选单步 `fx: { aura_style?, aura_opacity?, aura_colors? }` 随 `ui.presence` 临时覆写氛围光并在 `idle` / 接管时自动清除），以及受控 `custom_css`（UTF-8 `<= 12 KiB`，静态拒绝上述危险指令并禁止触碰宿主安全壳选择器 `#copilot-dock`、`#copilot-layer`、`#copilot-aura`、`#copilot-live-pill`、`data-ui-escape`、`data-ui-host-safe`）。
  - `layout?`：`hidden_sections`（白名单可隐藏区块，永不隐藏宿主页头、设置页「界面版本」逃生舱、右下角共驾窗与输入框）、`nav_order`（主导航项与 `view:<id>` 排序）、`sidebar_collapsed`、`default_route`（白名单系统路由或已声明的 `#view/<id>`）。
  - `views?`（最多 8 个个人专属页面，自动挂入左侧导航）：含 `id`、`title`、`icon?`、`description?`、可选 `scope?: { projects?: string[] }`（省略时全项目侧栏可见）、绑定 Octopus 真实只读数据源的 `data_sources?`（最多 8 项，白名单 `kind`：`projects`、`channels`（投影含 `source_kind: 'normal' | 'peer'`）、`approvals`、`schedules`、`apps`、`peers`、`records`、`messages`）及自由组合的 `blocks`（支持 `card`/`stack`/`grid`/`split`/`tabs`/`hero`/`text`/`kv`/`metrics`/`chart`（含 `bar`/`donut`/`line`）/`table`/`list`/`steps`/`actions`（按钮可选 `target` 及 `action_type: 'apply_preset', preset_id: string | null`）/`form` 以及 **`sandbox_html`** 原生 HTML+CSS+JS 隔离微组件，单块 `<= 32 KiB`）。
  - `presets?`（最多 20 个命名外观/布局预设）：每项 `{ id, label, description?, theme?, layout? }`，沿用与 `theme`/`layout` 完全一致的严格 CSS、token、路由与同源静态媒体校验。用户激活预设 ID（`active_preset_id TEXT`）按 `user_id` 持久化在 SQLite `ui_user_prefs` 表并随 `ui.version_list` / `ui.version.updated` 同步，在草稿覆盖、发布、撤回、回滚与重置后若目标 spec 不再定义该预设则自动清空。登录用户可通过 `ui.preset_apply({ preset_id: string | null })` 确定性切换或恢复基础配置，零 LLM 调用且不向任何频道发消息；`/ui/custom.css` 与前端渲染统一将激活预设合并叠加在基础 `theme`/`layout` 之上。
  - `shell?`：`{ mode: "default" | "replace", view_id?: string }`。`replace` 必须引用本 spec 的一个 `views[].id`。该视图的 `sandbox_html` 可使用 `height: "viewport"`，其他视图或挂件只能用 `120–900` 的整数高度。该视图在全视口 Shell 中不渲染原生页头；在普通页面渲染时仍受局部高度限制。
  - `widgets?`（最多 6 个）：挂载在系统受控插槽（`project.top`、`channel.top`、`schedules.top`、`approvals.top`、`system.top`）的个人挂件，支持 Phase 1 `ui` Spec 或完整 `blocks`（含 `data_sources` 与 `sandbox_html`），并支持可选 `scope?: { projects?: string[], channels?: string[], channel_kinds?: ('normal' | 'peer')[] }`。其中 `channel.top` 省略 `scope.channel_kinds` 时默认仅匹配 `['normal']`，对历史与新建挂件均自动排除跨节点协作频道（`source.kind === 'peer'`），仅显式包含 `'peer'` 时才在协作频道挂载。
- **宿主安全壳与逃生门禁**：
  - **Batch 5A F1 · 受控导航、预设切换与统一动作路由**：沙盒发送 `{ type: 'ui.intent', owner, spec_version, request_id, kind: 'navigate' | 'open_modal' | 'apply_preset' | 'chat' | 'confirm', route?, modal?, params?, preset_id?, text?, label?, value?, target? }`。`owner` 是快照中的 `view:<id>` / `widget:<id>`，`spec_version` 是当前生效草稿或版本记录 ID，不是固定的 schema 版本 `1`。宿主只接受当前已就绪登记 iframe 的 `event.source === iframe.contentWindow`、匹配的 owner 与版本，验证有界去重集合中的 `request_id`、精确路由白名单及当前可见性。`ui.manifest` 声明路由、路径参数与弹窗，仅允许打开可见待审批项（`approval`）及可删除项目或已订阅应用的原生确认（`delete_project`、`delete_app`），弹窗只收 `params: { id }`，不能代替用户确认。`apply_preset`（支持声明式按钮 `cview-action`、`ui.intent` 与旧 `octopus:intent`）直调 `ui.preset_apply` 而不向频道发消息。聊天/确认类动作统一解析 `target`：`ui_copilot`（缺省）严格按「有效非归档非协作小窗频道 → 当前项目默认普通频道 → 当前活跃普通频道」解析，绝不静默回退到 `peer` 协作频道或任意首频道；`current_channel` 仅指向当前活跃未归档频道；`{ channel }` 严格校验目标频道可见且未归档；解析失败显式报错且不改路由、不发消息。小窗频道选择与自动绑定（`ui.presence`、收起小窗、打开画布等）同样隔离排除 `peer` 频道。宿主回 `{ type: 'ui.intent_result', request_id, ok, route?, active_preset_id?, channel?, error_code?, error? }`。旧 `octopus:intent` 消息通道保留给非替换壳的局部视图，不是 F1 的失败回退。
  - **Batch 5A F3 · 只读能力流**：宿主对登记 iframe 发送 `ui.snapshot` 或 `ui.patch`，均包含 `{ owner, spec_version, data_revision, route, sources, theme }`。`sources` 按订阅 ID 索引，`ui.patch` 仅含变化的来源（`null` 清除来源），逐来源替换，不是逐行合并。每条对象投影安全字段，附 `capabilities: { can_act, requires_human_confirm, disabled_reason? }`，能力只描述可由真人触发的宿主操作，不赋予执行权限。不传凭证、原始执行参数或输出；保留原有 `messages` 投影兼容性。上下文切换、断线与撤权清空旧快照且放弃期间在途响应，重连对账后重新读取。合并事件刷新，卸载注销监听与帧状态。
  - **Batch 5B F2 · Gen Shell**：选择替换壳时用隔离视图覆盖桌面和窄屏主视口，原生侧栏和内容隐藏并 `inert`，应用状态、WebSocket、登录及输入草稿保持。替换壳模式下仍将主题 `tokens` 与外观 `mode` 写入 `documentElement`，使常驻 `#copilot-dock` 同步跟随主题与深浅色外观，同时不注入用户 `custom_css` 以防覆盖宿主浮窗。分阶段草稿实时预览期间，仅变更主题变量或数据源订阅时直接更新 `:root`、同步沙盒 `sources` 白名单并推送补丁，不重载沙盒 `<iframe>`；当沙盒内容 URL 变化且已有替换壳 `<iframe>` 挂载时，采用双缓冲无闪烁切换（旧帧保持可见并保留桥接状态，新 `iframe sandbox="allow-scripts"` 分配唯一令牌透明叠放加载，仅收到匹配令牌的 `ui.ready` 时才原子切显并移除旧帧；超时 2500ms 未就绪、加载异常或目标回切原 URL 时取消并移除预备帧，保留正常工作的旧壳）。不再渲染独立的顶部逃生胶囊或顶部安全模式横幅，恢复默认界面统一收敛到常驻 `#copilot-dock` 右上角纯图标「重置主题」按钮（受宿主样式与最高层级保护，不可被替换壳遮挡或隐藏），并保留设置页「界面版本」卡片与 `?ui=default` URL 零界面应急兜底。原生确认在沙盒之上，宿主先执行落库再复用结构化系统事件与 F3 更新。接收当前壳的 `ui.runtime_error` / `ui.webgl_context_lost`（包含沙盒内 `webglcontextlost`），或宿主渲染抛错时安静降级回原生界面并给出简洁错误提示与重试入口；版本回滚恢复原生壳。
#### 5.7.4 界面能力申请与沙盒

- **默认只展示**：`/ui/sandbox` 按登录用户、草稿或发布版本与块查找状态，不缓存；从版本所属项目及有效授权合成 CSP。无批准时 `script-src 'none'`、`style-src-attr 'none'`、`connect-src 'none'`、`sandbox`，不放行外域。iframe 永不获得 `allow-same-origin`，禁止 `'unsafe-eval'` 与外部脚本源；不得向沙盒提供凭证、日志、账号或自修改命令。`theme.custom_css` 无需申请即可使用项目内同源 `/assets/artifact:...`（含 `%3A` 编码）的图片和字体；拒绝外域、路径穿越、HTML/SVG、脚本协议及注释/转义绕过，限制在 `#root` 下并禁止兄弟选择器越界。`#copilot-dock`、`#copilot-layer`、`#copilot-spotlight`、`[data-ui-escape]`、`[data-ui-host-safe]` 与 `?ui=default` 不受草稿控制。
- **申请与审批**：`ui.draft_save` 可声明最多 16 项 `capabilities[]`，去重后仅支持 `js`、`runtime:wasm`、`asset:<exact-origin>`、`connect:<exact-origin>`。外域只接受精确 HTTP(S) origin，无路径、查询、片段、userinfo 或通配符。daemon 以有效项目授权算差集，多项缺失合并为一张持久化频道审批卡。`channel.ui_respond` 按 `_exec_user`、原频道/卡片和 SQL 原子锁执行 `ui.capability_decide`（须 `fromUiRespond === true`，不能直调或伪造绑定），处理 `once` / `project` / `deny`。此授权不替代第 5.8 节外部写入的逐次审批。
- **授权范围**：`ui_capabilities(id, project, capability, scope, granted_by_msg_id, created_at, revoked_at)` 按 `(project, capability, revoked_at)` 索引。`project` 在项目范围有效；`once` 通过 `ui_versions.capability_msg_id` 关联同一审批对应的草稿及发布版本，不被新草稿隐式继承。版本状态返回 `active_capabilities`。
- **动态 CSP**：`js` 开启 `script-src 'unsafe-inline' blob:`、`style-src-attr 'unsafe-inline'`、图片/字体/媒体 `blob:`、`sandbox allow-scripts` 和局部沙盒 `120..900px` 的有界 resize；同时批准 `runtime:wasm` 才加 `'wasm-unsafe-eval'`。`asset:<exact-origin>` 只扩展 `img-src/font-src/media-src`，`connect:<exact-origin>` 只扩展 `connect-src`。
- **撤销与审计**：仅 user 可用 `ui.capability_list({project, include_revoked?})`（只读）和 `ui.capability_revoke({id, project?})`，撤销与审计同事务写入，提交后 `ui.version.updated` 带 `revoked_project`、`revoked_capability` 与逐版本有效能力；受影响的当前、历史预览及双缓冲帧即时销毁，按新的有效能力重载。`ui.capability.granted/denied` 按申请频道、`revoked` 按项目发布结构化事件。
- **媒体和二进制桥**：仅登记且当前版本匹配的 frame 可请求受验证的同源 `/assets/artifact:…` 或 `/api/peers/<peer>/artifacts/<ref>?run=<run>`（代理另校验 run 归属和频道读权限）。宿主同源认证读取并拒绝重定向，不将凭证交给 frame。静态 `OCTO_SANDBOX.requestAsset(url)` 校验媒体扩展名与图片/字体 MIME，沙盒收到 `Blob` 后生成 `blob_url`，在页面离开或卸载时释放。`OCTO_SANDBOX.requestAssetBuffer(url)` 要求当前帧的 `js` 授权，以 Transferable 回传 `{buffer: ArrayBuffer, mimeType}`；允许 WASM、八位字节流、3D 和安全媒体，拒绝 HTML/SVG/XML/JS/CSS。上限随单文件上传上限收敛且封顶 100 MiB，按实际字节计数，不依赖 `Content-Length`；超限取消读取，卸载或版本切换后丢弃旧响应。
- `ui.manifest` 推荐一般界面用 HTML/CSS，重型 3D/粒子用单线程 WebGL2 画布加轻量 HTML HUD，按需加载 WASM 与二进制产物。不把 WebGPU、`SharedArrayBuffer` 或 Secure Context 作为局域网 HTTP 的唯一实现路径。随产品交付的离线图形运行时仍属 Batch 5C（见 [路线图](roadmap.md#下一步)）。
### 5.8 对话生成的动态交互 UI 与沙盒画布（Gen UI 场景 2，`canvas.*`）

在保留第 5.6 节聊天内声明式交互块与第 5.7 节系统 UI 共驾（场景 1）的基础上，Octopus 为对话生成的全幅动态交互界面、看板、原型、可视化与 SVG 资源提供独立的沙盒画布协议（`canvas.*`，归属内置 `ui` 应用）。**Batch 3 个人微应用收口**：不另造微应用数据表与独立运行时，直接复用 Canvas 实体（新增 `pinned` 固定到对应项目侧栏 + 异常时一键发给 Agent 按需修复），天然复用 Batch 1 受控直调接口、动态批量授权与画布版本/回滚。

#### 5.8.1 存储模型与向后兼容

保持 `schema_version = 'connector_app_v1'` 不变，启动时以 `CREATE TABLE IF NOT EXISTS` 与列检查幂等建表/补列，兼容既有 `octopus.sqlite`：

- **`canvases` 表**：
  - `id TEXT PRIMARY KEY`（`cnv_<16hex>`）、`project TEXT NOT NULL`、`channel TEXT NOT NULL`、`title TEXT NOT NULL`、`kind TEXT NOT NULL`（`'html' | 'svg'`）、`current_version INTEGER NOT NULL DEFAULT 1`、`pinned INTEGER NOT NULL DEFAULT 0`（启动时幂等补列，标识是否固定到所属项目侧栏作为个人微应用）、`created_by TEXT NOT NULL`、`created_at TEXT NOT NULL`、`updated_at TEXT NOT NULL`。
  - 索引：`canvases_project_channel_updated (project, channel, updated_at DESC)`、`canvases_project_pinned_updated (project, pinned, updated_at DESC)`。
- **`canvas_versions` 表**：
  - `id TEXT PRIMARY KEY`（`cnvv_<16hex>`）、`canvas_id TEXT NOT NULL`、`version INTEGER NOT NULL`、`title TEXT NOT NULL`、`summary TEXT NOT NULL`、`html TEXT NOT NULL`、`data_sources_json TEXT NOT NULL DEFAULT '[]'`、`created_by TEXT NOT NULL`、`created_at TEXT NOT NULL`。
  - 唯一索引：`canvas_versions_canvas_version (canvas_id, version)`。
- **`messages.canvas` 列**：
  - `messages` 表新增可空 JSON 列 `canvas`，存放 `channel.post` 绑定画布时的精简快照 `{ id, version, title, summary, kind }`，不存大段 `html` 正文；`channel.read`、`history.get`、`inbox.read` 与 `/ws` 消息体按非空透传，既有不带 `canvas` 的消息 100% 向后兼容。

#### 5.8.2 画布命令与权限边界

所有 `canvas.*` 严格限定在所属 `(project, channel)` 范围内，内容限制为 `html` UTF-8 体积 `<= 262,144` 字节（256 KiB，禁止空字节）、`title` 非空且 `<= 120` 字符、`summary <= 400` 字符、`kind` 为 `'html' | 'svg'`、`data_sources` 仅允许只读白名单 `['projects', 'channels', 'schedules', 'approvals', 'overview']`：

- `canvas.create`（`main | worker | user`，`transactional: true`）：创建画布及 `v1` 版本。Agent 恒自动绑定自身所在 `(project, channel)`（忽略外部传入的 `project`/`channel`，杜绝跨频道越权）；`user` 须传 `project`、`channel` 并校验频道存在且可读。事务提交后经 `afterCommit` 向有权读该频道的在线 `/ws` 客户端广播 `{ type: 'canvas.updated', project, channel, canvas_id, version, action: 'created', title, summary }`；由 Agent 调用时同步向有权读该频道的在线用户推送 `ui.presence`（`state: 'generating'`、`phase: 'generating'`、`action: 'canvas_create'`、`target: 'canvas'`、`canvas_id`、`rev: version`、`label: title || summary`、`channel_id`、`at`），且不受宿主页面 `USER_TAKEN_OVER` 阻塞。
- `canvas.update`（`main | worker | user`，`transactional: true`）：校验 `canvas_id` 归属调用者所在 `(project, channel)`，以 `MAX(version) + 1` 生成新版本并更新 `current_version`、`title`、`updated_at`，提交后经 `afterCommit` 广播 `canvas.updated`（`action: 'updated'`）；由 Agent 调用时同步推送 `ui.presence`（`action: 'canvas_update'`、`target: 'canvas'`、`canvas_id`、`rev: version`、`label: title || summary`、`channel_id`、`at`），不受宿主页面 `USER_TAKEN_OVER` 阻塞。
- `canvas.list`（`main | worker | user`，只读）：按 `updated_at DESC` 返回频道内画布摘要列表（不含 `html`，附 `current_version`、`pinned`、`version_count`、`kind`、`title`、`summary`、`updated_at`）。Agent 固定查所在频道，`user` 传 `channel`（可选 `project`）查询单频道，或传 `project` 与 `pinned_only: true` 查询项目下已固定画布供侧边栏渲染。
- `canvas.get`（`main | worker | user`，只读）：校验频道归属，返回画布元数据（含 `pinned`）、目标版本（默认 `current_version`）及全量版本元数据列表 `versions`（不含历史 `html`）；支持 `include_html`（默认 `true`）。
- `canvas.rollback`（仅 `user`，`transactional: true`）：切换/恢复到指定历史版本 `version`；所有历史版本永久保留不删除，支持任意前后切换；目标已是当前版本时幂等返回 `{ canvas, changed: false }` 且不广播；实际变更时返回 `changed: true` 并经 `afterCommit` 广播 `canvas.updated`（`action: 'rolled_back'`）。
- `canvas.pin`（`user | main`，`transactional: true`）：接收 `{ canvas_id, pinned: boolean }`，固定或取消固定指定画布到所属项目侧栏。校验频道读写权限，永久禁止 `origin: 'canvas'` 自调用；目标状态未变时幂等返回 `{ canvas, changed: false }` 且不广播，变更时经 `afterCommit` 广播 `canvas.updated`（`action: 'pinned' | 'unpinned'`，附 `pinned`）。
- **审批卡联动**：`canvas.rollback` 加入 `channel.ui_respond` 的 `UI_EXEC_ALLOWLIST`，支持在聊天审批卡里绑定当前频道的 `{ canvas_id, version }` 一键执行回滚并锁卡。
- **聊天内嵌预览卡引用**：`channel.post` 支持可选 `canvas: { id, version? }`（与 `ui`、`attachments` 并存）。服务端校验画布归属当前 `(project, channel)` 及可选版本存在后落库精简快照并随 `message` 推送给前端。

#### 5.8.3 隔离沙盒与下载路由安全边界

主站页面继续坚持零 inline style 与同源会话保护；画布运行在独立无同源凭证的 `iframe sandbox="allow-scripts"`（绝不开启 `allow-same-origin`）中，与主站 Cookie / Session / DOM 彻底隔离：

- **`GET /canvas/sandbox?id=cnv_...&v=<可选版本号>&mode=<inline|full>`**：
  - 校验登录用户会话与画布所属频道读权限（未登录 401，非用户或无频道权限 403，画布或版本不存在 404）。
  - 返回隔离 HTML 文档（`html` 或居中适配视口的 `svg` 包装），固定响应头：
    - `Content-Type: text/html; charset=utf-8`
    - `Cache-Control: no-store`
    - `X-Content-Type-Options: nosniff`
    - `Referrer-Policy: no-referrer`
    - `Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; frame-ancestors 'self'; base-uri 'none'`
  - 在 `<head>` 前置注入无主站凭据的 `window.octopus` 桥接脚本（以 `apps/web/canvas.js` 为单一来源，daemon 渲染沙盒文档直接复用，杜绝双端漂移；用户 HTML 无法以 `</script>` 逃逸破坏桥接）：
    - `window.octopus.onData(fn)` / `window.octopus.getData()`：接收宿主经 `postMessage` 推送的 `{ type: 'octopus.canvas.data', theme?, tokens?, snapshot? }`（兼容 `octopus:init`）只读主题变量与数据源快照。
    - `window.octopus.send(text)`：向宿主发送 `{ type: 'octopus.canvas.send', canvasId, text }`。
    - `window.octopus.action(name, payload)`：向宿主发送 `{ type: 'octopus.canvas.action', canvasId, action: name, payload }`。
    - `window.octopus.resize(height)`：向宿主发送 `{ type: 'octopus.canvas.resize', canvasId, height }`，并在加载后通过 `ResizeObserver` 自动上报高度变化及 `octopus.canvas.ready` 就绪事件。
    - `window.octopus.call(cmd, args?, opts?)` / `window.octopus.callBatch(items, opts?)`：通过 `postMessage` + `request_id` 请求宿主受控直调（`callBatch` 每次最多 5 条 `[{ id, cmd, args? }]`），不暴露 `requestGrants` 与 `capabilities` 声明接口；沙盒维持 `connect-src 'none'` 永不直接 `fetch`；宿主核验 `matchFrame(ev.source)` 且强制单画布并发上限 `6`（超限立即返回 `CONCURRENCY_LIMIT` 错误，不做无界排队），统一转发至 `POST /api/canvas/call`。
- **`GET /canvas/download?id=cnv_...&v=<可选版本号>`**：
  - 同样校验登录与频道读权限；返回原始独立 `.html` 或 `.svg` 文件，固定下发 `Content-Disposition: attachment; filename="..."`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`、`Referrer-Policy: no-referrer`。

#### 5.8.4 受控直调接口（`POST /api/canvas/call`）与 `canvas_grants` 动态授权

- **独立调用来源与项目/频道锁定**：
  - 画布直调使用独立调用来源 `origin: 'canvas'`（caller 为 `canvas:<canvas_id>@<project>/<channel>`），绝不复用 `user` 直通绕过审批。
  - 服务端根据 `canvas_id` 元数据强制注入并锁定 `project` 与 `channel`；若客户端参数尝试覆盖为其他项目或频道，直接 `403 FORBIDDEN` 拒绝。
- **最小权限白名单与永久禁止名单**：
  - **显式只读白名单**（绝不以 `risk === 'read'` + 黑名单自动放行）：仅允许内置只读命令（`artifact.list`、`artifact.get`、`schedule.list`、`schedule.get`、`canvas.list`、`canvas.get`）以及当前频道已启用且命令元数据显式声明 `canvasReadable: true` 的应用只读命令免审批直调。
  - **永久禁止命令（硬拒绝 403）**：`log.read`、`system.alerts`、全局配置/账号/凭证/令牌/规则/管理面/跨项目命令、`interrupt` 风险等级命令、`hostOnly` 命令，以及 `canvas.create`、`canvas.update`、`canvas.rollback`、`canvas.grant_list`、`canvas.grant_revoke` 等画布自身管理命令。
- **`canvas_grants` 表与两种授权范围**：
  - `canvas_grants` 表（`id`, `user_id`, `project`, `channel`, `canvas_id`, `canvas_version`, `cmd`, `target`, `scope`, `args_hash`, `created_at`, `used_at`, `revoked_at`）仅支持 `once` 与 `canvas_version` 两种范围，禁止频道级授权：
    - `once`：绑定规范化参数（递归排序对象键）的 SHA-256 摘要，消费时在事务内原子更新 `used_at`（并发下至多一次成功，用完即失效）。
    - `canvas_version`：绑定 `(user_id, project, channel, canvas_id, canvas_version, cmd, target)`，视图版本升级自动失效，支持用户经 `canvas.grant_list` / `canvas.grant_revoke`（或 `GET /api/canvas/grants` / `DELETE /api/canvas/grants/:id`）及画布顶栏轻量入口随时查看与撤销。
  - `external` 风险等级命令强制仅允许 `once`，禁止签发 `canvas_version`。
- **严格三阶段执行（严禁在 SQLite 事务内执行异步或外部调用）**：
  1. 事务内校验权限、并发配额并原子校验 `canvas_version` 或消费 `once` 授权；若缺授权则不消费已有 `once`，改为在当前频道写入绑定 `canvas.approve` 的 `channel.ui_respond` 审批卡（单项或最多 5 项批量一次确认，复用重放保护并兼容 300px 小窗与局域网 HTTP）；
  2. 事务外异步执行实际命令；
  3. 事务内记录或按需落库已批准的 `canvas_version` / 审计用 `once` 授权。

### 5.9 频道附件与资源

Web 用户凭 `octopus_session` 登录 Cookie 调用 `POST /assets?channel=…&name=…` 流式上传原始二进制（单文件默认上限 100 MiB，支持 `OCTOPUS_MAX_UPLOAD_MB`/`OCTOPUS_MAX_UPLOAD_BYTES` 或 `system.config_update` 在 1–1024 MiB 范围内动态调整，成功返回 201），写入 daemon 状态目录 `artifacts/` 临时文件并边写边算 SHA-256，完成后原子落盘为内容寻址文件 `<sha256>`（权限 `0600`），超限或断连立即清理临时文件。`GET /assets/:ref` 需登录并流式响应，`download=1` 强制下载；响应带 `X-Content-Type-Options: nosniff`、`Cache-Control: private, max-age=3600`，仅 PNG/JPEG/GIF/WebP 内联预览、WebM/MP4 内联播放（CSP `media-src 'self'`），SVG/HTML 等强制下载，不暴露宿主路径。`artifact.get` 设 10 MiB 内联读取护栏，超过时拒绝整文件读入内存/base64 并引导改用 `/assets/:ref` 或 shell/fs 工具读取；跨节点 `peer` 产物代理同步跟随不低于 100 MiB 的当前上传上限。

- 聊天截屏渲染当前页可见区（普通 HTTP 可用），快照样式末尾冻结动画与过渡、移除退场幽灵并同步根节点主题与视觉属性，避免首帧空白；截屏 PNG 与无声录屏 WebM/MP4 均走普通附件上传链路。
- 附件元数据 `{ref, name, mime, size, kind, source}`（`kind`: `image`/`video`/`file`，`source`: `user`/`agent`），上传响应另带 `saved_at`。`channel.post` 的 `attachments` 最多 10 个引用且去重，正文与附件至少有一项。
- `asset.list({channel?, project?, kind?, q?, limit?, offset?})` 须提供 `channel` 或 `project`。传 `channel` 时校验频道读权限并汇总本频道画布、用户上传、`artifact.save`、`browser.screenshot` 与可见消息 HTTP(S) 链接（按 URL 去重保留最新）；仅传 `project` 时汇总该项目下全部频道（含已归档频道）的同类资源，每项附带 `channel` 与 `channel_name`。`kind` 支持 `all`/`canvas`/`image`/`file`/`link`，`limit` 默认 30 上限 100。

## 6. 凭证、连接器、应用与 connection

连接器声明功能、配置和认证要求；凭证仅在本节点复用，不含项目、业务 API 范围或角色权限。应用绑定连接器、认证和业务选项，按项目与频道启停。`connection` 只是即时运行状态，用 `connection_id` 关联（第 4.4 节）。裸 `http/mcp` 只是协议解析器。节点与模型分别见第 6.8、6.7 节。

凭证不在节点间同步。多节点各自配置独立凭证和令牌，或将调用委派给唯一持有凭证的节点。凭证仍为四类，仅 `token` 可选自动刷新，`fields.refresh` 的 `mode: 'oauth2' | 'login'` 分别对应 OAuth2 和账号密码登录。

| 凭证类型 | 认证字段 | 密文及传输 |
| --- | --- | --- |
| `token` | 可选 `fields.refresh` | 静态用 `secret`，自动刷新用派生的 `access_token`，默认以 Bearer 发送 |
| `password` | 必填 `fields.username` | `secret`；Basic |
| `key` | 可选 `fields.username` | `secret`；支持多行私钥，发送范围及请求头见[连接器开发规范](connector-dev.md) |
| `headers` | 无 | `headers` 键值映射，1–32 项，禁保留头，无 `secret` |

应用选定业务目标和认证，权限按 `cmd × app:<name>`（浏览器 `browser:<engine>`）判断。main 只能选用目标并授予 worker，不能据此读凭证或执行外部业务调用；`peer` 是第 6.8 节的独立编排入口。同一凭证绑定多个应用时，规则、等待请求与 worker 目标授予各自独立。执行记录只保留目标和凭证版本，不保留密文。
- **凭证默认掩码、管理员按需查看**：`credential.list` 与全部 Agent 可见或通用 cmd 绝不返回密文；仅允许已认证管理员（`user`）在 Web 设置页通过专用 HTTP 接口（`POST /api/credentials/:id/reveal`，不注册为 cmd、不写执行记录、不记明文日志、响应头 `Cache-Control: no-store`）按需点击查看单条凭证内容，切页、切换条目或关闭弹窗即清除内存中的明文。编辑时未修改的密文保留原值。
- **删除凭证**：若仍有任何应用引用该凭证（`used_by` 非空），拒绝删除并列出引用它的应用名（须先在对应应用里换绑或解绑凭证，或删除应用）。未被引用时直接删除记录及密文目录。
- **凭证版本**：类型固定。根配置（含 `username`、`fields.refresh`）和根密文按版本管理。新增自动刷新令牌或修改其根配置、根密文，须先实际刷新，成功才保存。根配置或根密文变更时 `version` 加一，凭证和节点应用连接状态回到未检查，撤销所有关联 `app:<name>` 的长期规则、worker 显式目标授予和待审批请求，原因写明“凭证 <名称> 已更新”。只改 `name` 不影响版本或授权。
- **运行时状态**：自动或手动刷新只更新当前版本的派生状态（第 7 节），写入前须核对 `version` 仍匹配。刷新不增加版本，不撤销长期规则、显式授予或待审批请求。
- **连接与有效期**：连接状态为未检查、可用或不可用，以最近一次真实连接为准。静态凭证不记录也不显示到期时间。自动刷新令牌有签发方提供的到期时间或 JWT `exp` 时，记录并显示 `token_expires_at`，在到期前主动刷新。
- **刷新失败**：同一凭证的并发刷新共用一次请求。签发方拒绝认证（`invalid_grant`、`401` 或 `403`），或刷新后反复收到 `401`（如多节点互踢，2 分钟内由 `401` 触发刷新至少 3 次），置 `refresh_status = 'failed'` 并暂停自动刷新，直至手动 `credential.refresh` 或 `credential.update`。`credential.refresh` 仅限 `user`，可绕过熔断立即刷新。
- 命名和参数示例：`shop.list_orders({ host: "shop_prod", status: "paid" })`、`fetch.page({ url: "https://example.com" })`，`host` 指项目所选的应用名（内置无目标应用如 `fetch`、`artifact` 不传 `host`）。cmd 说做什么，应用目标说在哪里做、用哪条认证凭证。
- 凭证、AI 提供商、连接器、应用在设置页管理，connection 在频道的 Agent 面板查看，界面见 ui.md 第 2、5、6 节。
- **artifact 的后端**：Agent 始终不碰凭证，调用 `artifact.*` 不选目标，也不知道后端位置。`artifact` 是内置应用，第一版后端是本机目录，不需要凭证。以后接 S3 这类需要密钥的后端时，再由后端配置引用纯凭证；凭证本身不出现在 Agent 的目标列表里，也不能保存规则。
- `target.list({query?})` 按名称搜索调用者可见的应用目标。返回本机 `local`、本项目所选有效应用（每条应用一项：`{ name, type: 'app', connector, credential_type, status, apps: [{ name, enabled }] }`），以及就绪的内置浏览器目标（另含 `engine` 和 `mode`）。

### 6.1 应用目标地址与凭证职责边界

- **业务地址归应用**：业务 API 地址和路径范围由应用指定，`config.base_url` 使用不含内嵌用户名密码的完整 `http://` 或 `https://` 地址。凭证的认证配置只允许自动刷新令牌保存签发方的刷新地址。
- **路径范围检查**：连接器 HTTP 命令执行时，请求路径接在应用地址 `base_url` 后面，规范化后须仍在同一源且处于 `base_url` 路径之下，防止越界访问；GET/HEAD 跳转同样只允许落在 `base_url` 范围内。
- **名称唯一**：应用名全局唯一；Agent 通过 `host` 指明应用名，daemon 据此解析应用配置中的目标地址与绑定的纯凭证，不按地址自动挑选。

### 6.1.1 内部协议解析器（HTTP / MCP）与内置 `fetch` 应用

裸 `http` 和 `mcp` 不再作为用户可见的连接器暴露，而是 daemon 进程内的两种协议解析与执行引擎：安装/更新外部连接器时，由 daemon 根据连接器地址自动探测协议；同时，面向公网网页与接口的通用只读抓取由内置应用 **`fetch`** 承担。

- 自动探测与 HTTP/MCP 输入、协议、认证类型、选项、超时、响应上限和脱敏详见[连接器开发规范](connector-dev.md)。`connector.read/install` 的 `spec` 是完整 HTTP(S) URL，可临时提供只用于探测的认证。HTTP 先读 OpenAPI，失败才试 MCP。投影 `cmds` 含 `name/summary/description/input_schema/op/read_only/supported`。外部说明是不可信数据；不合法 schema 只停用对应功能，不影响其他操作。
- MCP `tools/call` 超时 30 秒，响应 ≤ 2 MiB，不跟随跳转；发出后超时、断开或 5xx 记 `uncertain`，不自动重放。分页发现检查重复游标。未声明选项时默认允许可选 `token/headers`，并要求 `base_url`。HTTP 命令在 `base_url` 下执行，认证头由 daemon 注入，不可覆盖；仅安全范围内 GET/HEAD 跟随，无确认写入不重放。
- **自动刷新令牌**：HTTP/MCP 调用收到 `401` 时触发刷新，只有取得与本次被拒令牌不同的 `access_token` 才重试原调用，最多一次。MCP 重试前重建会话，WebSocket 在重连时刷新。非 `401` 的结果不确定写入仍不重放。
- **内置 `fetch`**：只读访问公网，固定无认证。`fetch.get({url})` 返回 `{url, final_url, status, content_type, body, truncated}`；`fetch.page({url})` 返回 `{url, final_url, status, title, text, truncated}`，地址只含源和路径。不可删除，可通过 `app.update` 编辑下列选项。

    | 字段名 | 标签 | 类型 | 默认值与约束 | 说明 |
    | --- | --- | --- | --- | --- |
    | `allow_domains` | 允许域名 | `list` | 空（允许公网） | 域名白名单，支持精确匹配与通配符（如 `*.github.com`）；非空时仅允许命中域名 |
    | `deny_domains` | 禁止域名 | `list` | 空 | 域名黑名单，优先级高于 `allow_domains` |
    | `proxy` | 代理地址 | `url` | 空 | 可选 HTTP(S) 代理地址（如 `http://127.0.0.1:7890`） |
    | `timeout_sec` | 超时秒数 | `number` | `15`（`1`–`120`） | 单次请求超时时间（秒） |
    | `max_kb` | 响应上限 (KB) | `number` | `2048`（`16`–`20480`） | 响应体最大读取字节数 |

  - **硬编码安全护栏（不可由用户关闭）**：
    - 强制 SSRF 防护：拦截 `localhost`、回环地址（`127.0.0.0/8`、`::1`）、私网 / 链路本地 / 未指定地址（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`0.0.0.0/8`、`fc00::/7`、`fe80::/10`、`::ffff:...`）。
    - 校验同时覆盖**字面主机名**、**DNS 解析后的全部 A / AAAA 记录**以及**每一跳 HTTP 重定向目标**（最多跟随 5 跳），**除非**该目标域名被显式配置在 `allow_domains` 中。
- **对方给的 cmd 名与 schema 校验**：不合格式的名称由 daemon 自动规范化（驼峰拆开、转小写、非法字符换 `_`、撞名加 `_2`/`_3`）；任意层级含 `pattern`、`patternProperties` 或成环 `$ref`、顶层非对象或自带 `host` 参数的标为 `supported: false`，不影响其他功能。对方返回的说明只当不可信数据展示，交给 Agent 时标为外部内容。

### 6.2 连接器生命周期管理

连接器列表包含外部连接器、内置 `peer` 和官方托管连接器，不含裸 `http/mcp` 或内置应用。连接器层只负责声明能力、版本、选项规范与只读功能清单，不做授权，也不显示风险级别。

- **RPC 接口（均只给 user）**：
  - `connector.list()`：返回已安装连接器列表，含 `name`、`protocol`（`'http' | 'mcp'`）、`spec`、`version`、`description`、`options_schema`、`cmds`（含 `name`、`summary`、`description`、`input_schema`、`op`、`read_only`、`supported`）、`used_by`（引用该连接器的应用名列表）及最近读取时间。
  - `connector.read({ spec, credential?, existing_name? })`：按地址自动探测协议并预览 `protocol`、`suggested_name`、`version`、`description`、`options_schema` 与 `cmds`；传入 `existing_name` 时附新增、变更与移除指令；`credential` 仅用于本次读取，**绝不持久化**。
  - `connector.install({ name, spec, credential? })`：探测并安装外部连接器；名称全局唯一（不能与内置名 `daemon`/`artifact`/`browser`/`fetch`/`ui`/`fs` 重名）。
  - `connector.update({ name, spec?, credential? })`：重新探测并更新已安装连接器。更新时**完整保留**现有应用的凭证绑定、已有配置值和功能启停状态（新增功能默认关闭并标“新增”，变更操作或不再支持的功能按事务失效旧规则与待审批请求）；若新版本在 `options_schema.fields` 中新增了必填项且现有应用尚未填写该值，自动将该应用标记为 **`needs_config`（待补充配置）**，引导用户在应用页补全。
  - `connector.uninstall({ name })`：卸载连接器。若仍有任意应用引用该连接器（`used_by` 非空），**直接拦截并报错**，列出引用中的应用名；无应用引用时删除连接器记录及其功能快照。官方托管连接器不可卸载。
  - `connector.start({ name })` / `connector.stop({ name })`（`roles: ['user']`、`risk: 'internal'`）：启停官方托管连接器（`git`、`ssh`）。
- **执行模型**：外部连接器（`http` / `mcp`）、内置 `peer` 与内置 `fetch` 均在 daemon 进程内执行协议调用；内置 `browser`、`desktop` 与官方托管连接器（`git`、`ssh`）运行在 Docker 容器内；官方托管连接器默认经受控 Unix Domain Socket 与 daemon 通信（宿主机零端口暴露），同时也保留独立 HTTP(S) OpenAPI 部署向后兼容（见第 6.2.2、6.3 节）。

### 6.2.1 进程内协议适配器接口

daemon 内部使用统一的协议解析与执行接口承载 `http` 与 `mcp` 连接器：
- `probe(spec, credential_ref | null)`：探测协议并返回 `{ protocol, name, version, description, options_schema, cmds }`；失败时抛固定措辞的 `CmdError`，不泄露请求头、令牌或敏感响应体。
- `execute({ cmd, arguments, op, credential_ref, endpoint, caller, request_id, signal })`：`endpoint` 为 daemon 从应用 `config.base_url` 解析出的目标 URL，`credential_ref` 为应用绑定的纯凭证 `{ id, version }` 或 `null`；进程内经 `credentialReader` 按连接器声明的 `auth.types` 读取凭证，内容不经过 Agent，不进执行记录、返回和日志。
- 刷新请求不跟随 `3xx` 跳转，限制超时和响应大小。连接器脱敏集合须覆盖全部根密文和刷新前后的派生令牌。
- 只读判定谓词：综合 daemon 内置只读清单、内置应用（如 `fetch.get` / `fetch.page`）以及连接器功能声明的 `read_only` 字段；重启收尾时只读记失败，非只读记 `uncertain`。

### 6.2.2 独立 SSH 连接器（`connectors/ssh`）

`connectors/ssh` 对齐第 6.3 节 `connectors/git` 的外部 OpenAPI 连接器模式，基于 `ssh2` 库在独立容器内处理 SSH 握手、认证与 SFTP（不依赖 OpenSSH 子进程、私钥临时文件或原生插件），默认监听 `http://127.0.0.1:8790`：

- **容器加固与工作区令牌**：以 `--read-only --cap-drop ALL --security-opt no-new-privileges --ulimit core=0` 启动，挂载 daemon 托管工作区卷 `/workspaces`；复用 `OCTOPUS_WORKSPACE_TOKEN`（至少 32 字节，经 stdin 传入），daemon 仅向 `OCTOPUS_SSH_BASE_URL` 配置的回环源发送该令牌。
- **远端目标与主机指纹**：应用的 `host`、`port`（默认 22）、`user`、`host_fingerprint`（OpenSSH `SHA256:…`）在应用配置中固定，命令参数的 `host` 仅用于选择 Octopus 应用，不能改写远端地址。已配置指纹时严格校验，不匹配直接拒绝且不自动更新；留空时首次调用在校验阶段断开并返回待核对指纹，不发送密码、不尝试私钥认证、不执行操作。
- **复用四类纯认证凭证（不新增 `ssh` 凭证类型）**：
  - 密码认证用 `password` 凭证，无口令私钥用 `key` 凭证（凭证用户名须与应用的 `user` 一致）；
  - 带口令私钥用 `headers` 凭证，仅保存 `X-Octopus-Auth-Type`（`key`）、`X-Octopus-Auth-Key`（私钥标准 Base64）与 `X-Octopus-Auth-Passphrase`（口令 UTF-8 标准 Base64）；
  - 凭证仅随当次请求注入连接器内存，不挂载 daemon 凭证目录，不写盘、不进入日志或 `desktop`。
- **指令与审批**：
  - `ssh.exec`：`body.command` 必填，可选 `cwd`、`timeout_ms`（默认 15s，上限 25s，含建连）、`max_output_bytes`（stdout+stderr 合计默认与上限均为 256 KiB）；非交互式执行，超时本地断开，默认按外部操作审批。
  - `ssh.list`（SFTP 列目录，默认与上限 100 条）与 `ssh.read`（SFTP 读文件，默认与上限 1 MiB；可选 `workspace_path` 仅在当前 worker 工作区创建新文件，超限不落盘、不覆盖已有文件）均为只读。
  - `ssh.write`（`content` / `content_base64` / `workspace_path` 三选一，上限 1 MiB，覆盖远端文件）默认按外部操作审批。
- **边界**：不支持命令字符串免审白名单、交互式 PTY、跳板机或长连接池；上传不读取符号链接或其他 worker 文件。

### 6.2.3 程序插件契约（目标，未实现）

程序是可安装的扩展，第 6.2.1 节的接口和第 6.3 节的封装规范是它的执行部分，这里是完整契约。现状只有进程内的 http、mcp 两个基础程序和建在它们上面的扩展程序，没有安装、更新、卸载。

- **声明的内容**：cmd（第 6.2.1 节的 manifest）；接受的凭证类型；自己的事件类型和 schema；请求发布哪些事件、监听哪些事件；handler（事件到达时由核心调用的处理入口）；生命周期和清理（启用、停用、更新、卸载时要做和要释放的事）。
- **声明不是自授权**：manifest 是声明和申请。能发布什么、监听什么、handler 能调哪些 cmd 和目标，由用户授予，授权记在核心；程序不能自称核心事件（第 5.5 节）。升级和同名重装直接沿用原有的授权，升级后的声明直接采用，不重新审阅。
- **handler 的执行**：按触发它的订阅获准的 cmd、目标、项目执行，走正常的确认流程，建立订阅不等于免确认（第 5.5 节）。容器程序由核心按需调用，不必常驻（第 6.2.2 节）。
- **身份**：名称（如 `ssh`，也是 cmd 和事件类型的前缀）和制品版本（镜像 ID 或内置版本）。程序的授权、规则、事件订阅和进度都按名称记：升级和同名重装（含卸载后用同一名称重新安装）直接沿用，不区分新实例，不另设安装实例 ID。服务同样按程序名称关联（见“版本与兼容”）。
- **名称**：程序只有一个名称 `name`（如 `http`、`mcp`、`node`），既是关联标识也是界面上的名称，不设显示名称，不翻译。服务页按程序声明的凭证类型列出可选程序；保存服务前要连接并发现的节点互联类型（第 6.8 节）另声明发现方式。
- **版本与兼容**：版本形如 `1.0.0`，规则见第 4.3 节。版本号只为安装、管理时核对和查看，不表达兼容性，不参与任何校验或拦截。安装新版本尽量兼容旧版本：同名重装和升级都直接安装，已保存的服务原样保留并按程序名称继续关联，不为此给服务增加“待确认”“需更新配置”之类的状态；新版本改了接受的凭证类型时也一样。不兼容的问题不在安装时拦截。
- **关闭与卸载**：只释放运行注册、连接和监听实例；令牌、历史、用到它的服务、它的 cmd 上的规则、授权和订阅进度默认保留，用户明确要求清除数据时才删。保留的服务里它的命令不能用，服务显示“程序已停用”或“程序未安装”，不悄悄删除；重新安装同名程序后，服务按程序名称直接重新关联、恢复可用；程序自己的授权、规则、订阅和进度也直接沿用（见“身份”）。
- **三个模块的衔接**（界面细则见 ui.md 第 6.3 节）：凭证详情在还没有应用用它时给“添加应用”；上游变化在应用上看得见并给修复入口；连接器与凭证被引用时禁止卸载/删除并列出关联应用。
- **管理**：由核心的连接器管理模块提供，安装、更新、卸载各自成 cmd（第 4.5、4.7 节），并发布对应的系统事件（第 5.5 节）。
- **限制**：目录现在只有注册、没有热注销，不重启 daemon 的插件热卸载未实现。

**待定**：Agent 能否发起安装（设置类现在只给 user）；关闭扩展或撤销授权时，在跑的 handler 和任务是继续还是取消。

### 6.2.4 应用与连接器

应用（`app`）是 Agent 在项目和频道中实际调用的能力实例，分为「已添加」和「内置」两组。

- **已添加应用（`builtin: false`）**：
  - 基于一个已安装连接器（`kind: 'connector'`，含内置 `peer`）创建。旧 `kind: 'node'` 记录保留可删除，不再运行。设置页的「添加应用」只选择已安装的外部连接器，按「选择连接器 → 认证与选项 → 选择功能」创建。认证只绑定已有凭证。向导默认选中所有支持的功能，通过 `app.add` 的 `cmds` 列表一次保存选中的功能。
  - 字段：名称 *（小写字母、数字和 `_`，字母开头，全局唯一，保存后不改）、来源连接器（创建后固定）、可选说明 `description`（自定义业务说明，最长 500 字符，留空时展示与 AI 上下文自动回退连接器默认说明，编辑传入空串可清空回退）、可选纯凭证（当 `options_schema.auth.mode === 'none'` 时隐藏）、业务配置 `config`（按连接器 `options_schema.fields` 渲染必填项与默认折叠的非必填项）、功能开关 `cmds`（每条功能独立启停，新增功能默认关闭并标“新增”）。
  - 同一连接器和同一条纯凭证可被多个应用复用，各应用目标（`app:<name>`）的命令开关、规则、审批和 worker 目标授予完全隔离。
  - 若所属连接器更新后新增了必填项且当前应用尚未填写，应用自动带 `needs_config: true`（界面显示「待补充配置」）。
- **内置应用（`builtin: true`）**：
  - 共九个：内核必需入口独立于开关，其余内置能力按作用域启停，包括 **`daemon`**、**`artifact`** 与 **`browser`**、**`fetch`**、**`shell`**、**`fs`**、**`schedules`**、**`canvas`**、**`ui`**。
  - 内置应用不可删除；带 `options_schema` 的内置应用（如 `fetch`）支持 `app.update` 及与应用页相同的编辑弹窗。
  - `browser` 为无凭证内置应用，管理 Chrome / Firefox 持久化容器引擎及五条浏览器功能（`browser.new_page`、`browser.screenshot`、`browser.click`、`browser.type`、`browser.close`），项目默认启用，项目和频道可独立开关。
  - `fetch` 为无凭证内置应用（`auth.mode = 'none'`），提供 `fetch.get` 与 `fetch.page`，支持配置域名白名单/黑名单、代理、超时与响应上限，并内置不可关闭的 SSRF 防护（第 6.1.1 节）。项目默认启用，项目和频道可独立开关。
- **项目与频道选用应用**：
  - 项目通过 `project.create({ name, apps?, roles? })`、`project.update({ id, auto_run?, apps?, disabled_apps? })` 选用和启停应用；项目设置里只从已有应用中挑选，新建应用跳转至「设置 → 应用」。
  - **通用项目级选项覆盖（`project_options` schema）**：所有连接器均可声明通用的 `project_options` schema，用于在项目选用该应用时覆盖项目级默认选项（例如 `peer` 声明 `target_project` 下拉选对端授权项目、默认推荐同名，`ssh` 声明默认工作目录，`git` 声明默认分支，`dingtalk` 声明默认群）；前端按 schema 自动渲染表单，核心项目页零 `peer` 定制代码。
  - 九个内置应用在现有项目、新项目和内部 `octopus` 项目中默认启用，已保存的开关继续生效。
  - `artifact.*`、`ui.*`、`canvas.*`、`schedule.*`、`fs.*`、`shell.*`（含 `conn.*`）分别受同名内置应用开关控制（`schedule.*` 归属 `schedules`）。`daemon` 管理其余静态命令中的可选功能，例如 `desktop.*` 与 `target.list`。基础入口 `discover`、`describe`、`execute`、`help`、`sleep` 及消息和生命周期命令 `inbox.*`、`outbox.*`、`history.*`、`channel.*`、`agent.*`、`worker.*`、`project.*` 独立于应用开关和 `daemon` 应用目录。`user` 仍按原有权限管理。宿主权限继续要求内部 `octopus` 项目。
  - `artifact`、`ui`、`daemon` 禁用时，获准角色在 discover、describe 中仍可看到命令（`enabled: false`），新调用返回 403 `CMD_DISABLED`；浏览器和外部应用保留各自的命令可见规则。
  - 频道通过 `channel.update({ id, apps?, name?, pinned? })` 继承项目设置并按频道覆盖启停（不能在频道增删应用），同时支持改名（规范化后非空、最长 64 字符、项目内不重名，允许对默认频道改名且保持频道 ID 与 `is_default` 不变）与固定开关（`pinned` 写/清 `pinned_at`，已归档频道拒绝固定），变更后广播 `channel.updated`。
  - 频道表支持向后兼容迁移新增 `archived_at`、`pinned_at`、`is_default` 列；`channel.list` 返回各频道的 `archived_at`、`pinned_at` 与 `is_default`。
  - 频道归档与恢复（`channel.archive({ id })` / `channel.unarchive({ id })`，仅 `user`）：默认频道禁止归档；归档时先停止频道内运行中的 Agent/worker 并释放工作台与浏览器会话（保留频道、消息、画布与产物只读），暂停该频道全部已启用的 `schedules` 及其事件订阅，写入 `archived_at` 并清除 `pinned_at`，广播 `channel.updated`。已归档频道拒绝 `channel.post` 与 `channel.ui_respond` 发送新消息。恢复仅清除 `archived_at` 并广播 `channel.updated`，已暂停的计划保持暂停不自动恢复。
- **应用级总开关与 Agent 分级暴露**：
  - **应用级启用/禁用总开关**：所有能力型应用（含外部应用与内置能力型应用 `browser` / `fetch` / `shell` / `fs` / `schedules` / `canvas` / `ui` 等）统一支持应用级总开关（位于「应用详情」顶部，保留「功能」tab 的单命令细粒度开关）；内核调度必需模块（信箱、频道、项目管理、worker 调度）不可禁用。
  - **Agent 分级暴露禁用状态**：`prompt-context` 不再彻底隐藏禁用应用，仅输出 1 行极简摘要（应用名 + 原因：全局已禁用 / 当前项目未开启，不展开命令细节）；`discover` / `describe` 统一保留禁用应用（含 `browser`）并带 `enabled: false` 与 `disabled_reason: 'app_disabled' | 'project_disabled' | 'cmd_disabled'`；`execute` 仍硬拦截返回 `CMD_DISABLED`（403）并附 `disabled_reason`，且不向普通项目暴露其他项目私密配置或内部系统管理应用。
- **RPC 接口（均只给 user）**：
  - `app.get({ name })`：返回指定应用的同一详情结构，找不到时返回 `NOT_FOUND`。
  - `app.list()`：返回「已添加」与「内置」全部应用（含 `name`、`builtin`、`kind`、`connector`、`description`、`credential`、`config`、`options_schema`、`needs_config`、`cmds`、`projects`）。
  - `app.add({ name, connector, description?, credential?, config?, cmds? })`：创建已添加应用（已安装连接器或内置 `peer`；不再新建旧 `kind: 'node'`，历史库中的旧记录仅保留只读列举与 `app.remove` 删除）。
  - `app.update({ name, enabled?, description?, credential?, config?, cmds? })`：编辑已添加应用或带 `options_schema` 的内置应用（如 `fetch`，内置应用拒绝修改 `description`；仅修改 `description` 不触发凭证/配置失效或规则清理）。
  - `app.remove({ name })`：删除已添加应用（内置应用拒绝删除），连同其功能开关与规则一并清理，等待中的请求失效，凭证与连接器保留，并从各项目/频道移除。
  - `app.project_options({ name, project })`：查询应用的项目级字段、当前值及动态候选项。`peer` 的连接和能力摘要见 `app.get` 及第 6.8 节。
- **目标锚定与失效规则**：
  - 所有已添加应用的审批规则、待确认请求、worker 目标授予与执行记录统一锚定为 **`app:<name>`**（内置浏览器为 **`browser:<engine>`**，无目标内置功能如 `fetch.*` / `artifact.*` 的 `target_id` 为空）。
  - 修改 `base_url`、换绑/解绑凭证、删除应用、停用功能或项目/频道禁用/移除应用时，该应用目标上受影响的规则清理、worker 显式目标授予收回、等待中的审批请求失效并写明原因。
- **清洁 SQLite 存储模型（`schema_version = 'connector_app_v1'`，不兼容旧库迁移）**：
  - `connectors`：已安装外部连接器元数据（`name`, `protocol`, `spec`, `version`, `description`, `options_schema`, `read_at`, `created_at`, `updated_at`）。
  - `connector_cmds`：连接器功能快照（`connector`, `name`, `description`, `input_schema`, `op`, `read_only`, `supported`，列表由说明生成摘要）。
  - `credentials`：纯认证凭证元数据（移除旧 `targets` 列，仅存 `id`, `name`, `type`, `fields`, `version`, `has_secret`, `header_names`, `status`, `last_used_at`, `created_at`, `updated_at`）。
  - `apps`：应用记录（`name`, `kind`, `connector`, `credential`, `config`, `description`, `enabled`, `created_at`, `updated_at` — 无 `engine` / `persist` 遗留列，旧库启动时幂等迁移补齐 `description` 列）。
  - `app_cmds`：应用级功能开关（`app`, `cmd`, `enabled`，缺少记录表示新增并默认停用）。
  - `project_apps` / `channel_apps`：项目与频道的应用选用与启停覆盖。

### 6.3 连接器开发规范（Developer Contract）

接入协议以[连接器开发规范](connector-dev.md)为准，含命名与 URL、OpenAPI/MCP 发现与 Schema、认证及脱敏、配置、事件和 WebSocket 帧；起步可复制[连接器模板](../connectors/template/)。连接器须稳定声明名称、版本和功能，分开只读与写入，不把密钥放入业务字段。不支持自定义任意风险，危险操作拆成独立命令，不将多个业务动作合并成任意命令行。

- OpenAPI WebSocket 用 `x-octopus.ws` 声明源内路径和 `octopus-http-ws-v1`。请求支持 `GET/HEAD/POST/PUT/PATCH/DELETE`，`path` 含 `base_url` 基础路径，重复查询值用字符串数组，空 body 用 `null`；同 `id` 返回状态与 JSON body，成功与错误按 HTTP 处理。
- 发帧前可改走 HTTP，发帧后仅只读 `GET/HEAD` 可在剩余时间内回退；未确认的写入记 `uncertain`，不重放。

daemon 从认证上下文解析调用者，不接受参数自报身份；按 `host` 定位应用及地址并校验范围。声明的风险、外部来源、产物引用与执行摘要用于审批、记录和界面，不替代真实权限。

#### Git 连接器与应用

- Git 作为独立 HTTP OpenAPI 3.1 连接器安装，再创建应用、按项目授权。读取操作使用 GET，修改工作区或远端的操作使用 POST。应用可不绑定凭证访问公开仓库，也可使用令牌、密码或 SSH 私钥。
- HTTP 连接器只向 HTTPS 或回环地址（`127.0.0.1`、`::1`、`localhost`）发送 `key` 凭证，使用 `X-Octopus-Auth-Type: key`、`X-Octopus-Auth-Key`（私钥原文的 Base64）与可选的 `X-Octopus-Auth-Username`。响应过滤私钥原文及其编码。
- HTTP 连接器将应用在 `options_schema.fields` 中已配置的非空选项（不含 `base_url`）编码为 UTF-8 JSON 的 `base64url`，随 `X-Octopus-Options` 请求头发送，并剥离凭证或调用参数中任何同名的伪造头；使用 `ws` 传输时同时并入连接池键与握手头，选项变更即轮换连接。
- OpenAPI 根 `x-octopus.workspace: true` 保存在现有 `options_schema`。daemon 从已授权的本机 worker 调用者派生工作区键，创建子目录后加 `X-Octopus-Workspace` 请求头，覆盖同名凭证头；缺少 worker 上下文时拒绝。该声明优先使用 HTTP 并在每个请求发送工作区头，即使也声明了 `ws`。
- Git 容器从专用卷访问工作区，通过回环发布端口（独立部署）或受控 Unix Domain Socket（官方托管）与 daemon 通信，并校验 daemon 发送的访问令牌，拒绝绕过 daemon 的调用。容器从标准输入读取访问令牌。由连接器维护 Git 元数据，worker 可以在 `/home/desktop/workspace` 中编辑文件，通过 Git 应用操作仓库。应用可在「允许仓库」（`repos`）选项配置完整远端 URL 列表以限制所有仓库命令的范围，凭证仅注入克隆、获取、拉取和推送（单仓库时 `clone` 可省略 `url`），容器环境变量 `OCTOPUS_GIT_AUTH_REMOTES` 作为可选的宿主机级凭证上限；Git 禁用重定向转发凭证及仓库钩子，认证材料只在请求期使用。

#### 官方托管连接器与 UDS 传输契约

- **官方预置目录**：daemon 内置官方托管连接器目录，当前包含 **`git`**（工作区 Git 操作，需挂载工作区卷）与 **`ssh`**（SSH 命令执行与 SFTP 文件交换，需挂载工作区卷）。`connector.list({ include_builtin: true })` 返回官方托管连接器条目（`managed: true`、`builtin: true`、`state: 'running' | 'stopped'`）；未启动时提供静态简介与能力概要，已启动时返回真实 OpenAPI 指令清单、`options_schema` 与 `used_by`，且一律不暴露底层端口或原始 socket 文件路径。
- **受控 UDS 传输与防 SSRF 边界**：
  - 官方连接器进程支持 `SOCKET_PATH` 环境变量：设置时监听 Unix Domain Socket（启动前仅当目标路径已存在且为 socket 文件时安全移除残留 `.sock`，监听后设为 `0o600`，退出时清理 `.sock`，且 OpenAPI 不要求应用填写 `base_url`）；未设置 `SOCKET_PATH` 时保持原 `PORT` HTTP 监听完全向后兼容。
  - 托管 socket 目录固定为 `<stateDir>/connectors/<name>.sock`（仅允许受控目录内白名单官方名称，校验规范化路径前缀防路径穿越）。
  - **安全红线**：外部用户通过 `connector.read`、`connector.install`、`connector.update` 或 `app.add` / `app.update` 的 `base_url` 严禁传入 `unix:`、`http+unix://` 或任意宿主机 `.sock` 路径；仅 daemon 内部 `managed-connectors` 模块可写入并解析内部 `unix:<name>` 目标，经 Node `http.request({ socketPath })` 通信，沿用 30 秒超时、2 MiB 响应上限、凭据脱敏与 422 摘要提取。
- **容器托管与进程生命周期（宿主机零端口）**：
  - **内置镜像自动构建与按需重建**：默认镜像（`octopus-connector-git:latest`、`octopus-connector-ssh:latest`）在 `connector.start` 时自动检查本地镜像 ID 及其 `octopus.source_hash` 标签（按连接器源码文件集合计算的确定性 SHA-256）：若本地镜像不存在或标签与当前源码哈希不一致，自动以仓库源码执行 `docker build --iidfile <tmp> --label octopus.source_hash=<hash> -f <Dockerfile> -t <image> <context>` 构建/重建，并以解析得到的不可变镜像 ID 启动容器（不复用可变 `:latest` 标签）；若用户显式设置了镜像覆盖环境变量（`OCTOPUS_GIT_IMAGE` / `OCTOPUS_SSH_IMAGE`）或本地仓库源码不可用，则跳过自动构建直接使用目标镜像。镜像检查阶段优先区分 Docker 不可用/未运行与镜像缺失，运行环境不可用时立即快速失败，不尝试构建；构建或启动期间收到 `connector.stop` 或 daemon 退出信号时立即中止在途 `docker build` 并阻断后续 `docker run`。
  - **受限脱敏错误日志与失败分级**：`docker image inspect`、`docker build` 与 `docker run` 捕获有界（尾部 4 KiB）且脱敏（剥离工作区令牌、完整 URL 及 Bearer/凭证字样）的标准错误写入 `ERROR` 日志；返回错误明确区分容器运行环境不可用、镜像构建失败与容器启动失败三类原因，供界面映射为简洁可读提示，不向界面暴露原始 stderr 或堆栈。
  - `connector.start({ name })`（`roles: ['user']`、`risk: 'internal'`）：生成 32 字节随机工作区访问令牌（经 stdin 传入，不落环境变量或命令行参数），按需先通过 `desktop.ensureWorkspacesVolume()` 确保带归属标签的工作区卷存在，确认或自动构建内置镜像后再拉起加固容器（`--read-only --cap-drop ALL --security-opt no-new-privileges --ulimit core=0`，`/tmp` 挂 `noexec` tmpfs、`/run/octopus` 挂 `mode=0700,uid=1000` 私有 tmpfs，**严禁传 `-p` 暴露任何宿主机端口**）。宿主机侧由 daemon 自身在 `<stateDir>/connectors/<name>.sock`（`0o600`）监听受控 UDS，每条连接经 `docker exec -i -u 1000 <container> node -e ... /run/octopus/<name>.sock` 双向桥接到容器内 UDS，兼容 macOS VirtioFS 与 Linux 非 1000 UID → 轮询等待 UDS `/openapi.json` 就绪 → 通过共用连接器同步逻辑注册/刷新受管连接器快照（剔除 `base_url` 配置项、对账旧规则与待审批）→ 任意步骤失败时回滚关闭宿主机桥接与容器并清理 `.sock`。
  - `connector.stop({ name })`（`roles: ['user']`、`risk: 'internal'`）：停止并移除托管容器/进程，清理 `.sock`，并将该连接器移出期望运行集合，连接器目录保留为 `stopped` 状态；**不删除**用户已创建的关联应用（停止期间调用返回连接器未启动错误，再次启动后恢复可用）。
  - **期望运行态持久化与重启自动恢复**：`connector.start({ name })` 成功启动后将该连接器名称持久化写入 SQLite `meta` 表的期望运行集合；daemon 退出（`SIGINT` / `SIGTERM`）时优雅停止全部运行中的官方托管连接器并清理 `.sock`，同时**保留**期望运行集合。daemon 重启完成 HTTP 监听后，在后台非阻塞地自动拉起期望运行集合中的官方托管连接器；单个连接器恢复失败（如 Docker 不可用或启动失败）时写入脱敏 `ERROR` 日志，不崩溃 daemon、不阻塞其余连接器恢复、也不静默清除期望运行状态；恢复在途若收到显式 `connector.stop` 或 daemon 退出信号，立即中止对应启动并清理容器与 `.sock`，避免容器泄漏或误复活。
  - `connector.install` 禁止占用官方托管连接器名称；`connector.update` 与 `connector.uninstall` 拒绝修改或卸载官方托管连接器。

#### 独立外部常驻连接器（DingTalk / Spug）

面向持续外部长连接或独立运维体系的连接器（如 `connectors/dingtalk`、`connectors/spug`）采用独立外部常驻服务模式，与 daemon 生命周期解耦：

- **独立运行与协议复用**：连接器作为独立进程部署并暴露 OpenAPI 声明与业务端点，不随 daemon 升级或重启中断长连接，也不受托管容器启停耦合影响；daemon 仅通过标准 HTTP 及 `octopus-http-ws-v1` WebSocket 协议接入。
- **凭证与选项按需注入**：业务凭据仍由 daemon 凭证库统一持有并在 HTTP 请求或 WS 建连时注入，应用级非敏感配置经 `X-Octopus-Options` 透传（第 5.5 节），连接器本地不落库保存业务秘钥；`connectors/dingtalk` 在单进程内同时承载上游消息/卡片回调（附 `actor_id` 回推）与下行消息/卡片更新调用，`connectors/spug` 专注发布查询与受控发版接口，配合第 5.5.3 节交互卡片闭环完成外部审批与运维操作。

### 6.4 工作区

- 每个本机 worker 的共享工作区为 `/home/desktop/workspace`，由 daemon 分配。Git 应用的 `dir` 从该工作区算起，`host` 选应用；`fs.*`、`artifact.save` 和初始目录下的 `shell.exec` 用 `workspace/<dir>/…` 访问同一份文件。
- 例如依次调用 `git.clone({ host: "acme-git", body: { url: "https://git.example.com/acme/web.git", dir: "web" } })`，用 `shell.exec` 编辑 `workspace/web/README.md`，然后调用 `git.commit` 和 `git.push`。需要独立保留的文件也可用 `artifact.save` 保存。停止 worker 即清理临时工作区（第 8 节）。

### 6.5 邮箱示例（不进 M1）

- 一个 email program，两个账号就是两条凭证：`work-mail.local`、`home-mail.local`，规则按账号分开（如 `email.send @ work-mail.local`）。
- `host` 必填，没有默认账号。Agent 看不到邮箱地址等细节，所以名称要起得能看懂。
- `email.send` 属于影响外部或不可逆，也是发送类，确认规则见第 7 节的决策表；`email.read` 只读，但内容敏感，只靠目标授权限制谁能读，读到的内容带来源标记。
- IMAP/SMTP 先支持应用专用密码。后续由 program 声明的浏览器交互式 OAuth（Authorization Code + PKCE）复用第 6 节的令牌刷新机制。

### 6.6 能力怎么接入：不设 capability

不设 capability，也不定标准业务接口。浏览器、生图、桌面操作都是 program，各自定前缀和 schema，靠 describe 适配；只有第 6.3 节那些声明由 daemon 统一解释。

- **单次功能**（生图、语音、搜索）：封装成调用 AI provider API 的 program，一次调用一个结果。
- **需要模型多步推理的**（浏览器操作、computer use）：不封装成一条 cmd，而是派一个使用对应模型的 worker，操作本身拆成 `browser.*`、`screen.*`。
- `worker.spawn` 可跨提供商指定已配置的模型引用，见第 8.2 节。
- **业务调用统一走 MCP**：协作、外部业务凭证、审批、desktop 和浏览器由 daemon 的 `/mcp` 提供。CLI 使用内置工具时可能以宿主用户权限访问宿主文件和网络，相关操作不会进入 Octopus 的审批与执行记录。

### 6.7 AI 提供商

#### 6.7.1 发现、配置与检查

- 用户在运行 daemon 的宿主机自行安装并登录官方 `claude`、`codex`、`agy`。daemon 启动时仅探测已启用的宿主机 CLI，且 `agy` 在启动阶段只做离线 `agy --version` 检查（不触发远端 `agy models` 探测；已有记录保留原 `status`/`models`/`default_model`/`error`/`checked_at`，首次发现记为 `unchecked` 与内置默认清单）。管理员通过 `account.discover({ id? })` 手动刷新全部或单个已启用 CLI（对 `enabled: false` 的提供商跳过探测并原样返回）。按 daemon 的 PATH 解析并使用绝对路径，返回可执行路径、版本、登录状态、模型列表、启用状态和脱敏探测失败码（如 `probe_timeout`、`probe_failed`，成功时清零 `error: null`）。未安装显示「未安装」，未登录提示在终端登录。`claude`/`codex` 探测限时 8 秒，`agy models` 手动探测限时 20 秒，凭证、令牌、邮箱与原始诊断输出不进入接口或日志。
- Claude 用 `claude auth status`，Codex 用 `codex login status`，agy 手动刷新用 `agy models`。仅发现二进制或探测失败时，不能判定已登录。优先用官方本地能力或协议读取模型（如 Codex `model/list`、agy 会话模型配置）；CLI 未提供清单时使用经对应版本验证的内置清单，并标明来源。探测不发送模型提示。同时按各宿主 CLI 的客观能力探测模型附加能力，并与管理员手动配置分开存储（`detected_capabilities` 存宿主最近一次自动探测值，`model_capabilities` 存管理员显式覆盖，手动覆盖始终优先于自动探测；后续探测返回 `false` 会自动撤回对应探测能力，探测失败时保留上次探测结果）：Claude CLI 内置 `WebSearch`/`WebFetch` 记 `web_search: true`；Codex 通过 `app-server` 的 `modelProvider/capabilities/read` 与/或 `codex features list`（短超时、失败降级）探测 `web_search` 与 `image_generation`；agy 仅记录探测可核实的项，未核实项与第三方提供商均默认不填，交由管理员手动配置。
- **已实现**：`account.fetch_models({id?, base_url?, api_key?, api?})` 仅 `user`、`risk: 'read'`。临时密钥只用于探测，不持久化、不在记录或日志中输出明文；编辑时可按 `id` 复用原密钥，改地址须另填。只接受 HTTPS 或 `http://localhost`、`http://127.0.0.1`、`http://[::1]`，禁内嵌账密、查询、片段与重定向。Anthropic 兼容读取 `/v1/models`（地址形态允许时，404 再试 `/models`）；OpenAI 兼容读取 `<base_url>/models`，已有提供商以存储的 `api` 为准，地址已指向 `/models` 时直接使用。总超时 8 秒、响应上限 1 MiB，返回去重排序的 `{models}`，出错脱敏。
- **表单已实现**：添加/编辑可探测再勾选，也可手动填写，无需先单独 `account.check`。探测只更新弹窗，保存才写库；新探测到的模型目前默认勾选，既有项保留原设置。重读不会自动删除远端未返回的模型，暂不标记它们。Web 新建走默认 Anthropic 兼容，后端也支持 `api: 'openai'`；Web 探测已有 OpenAI 兼容提供商时 daemon 按已存协议读取。**目标，未实现**：重读新增默认不启用、标记远端不再返回的模型而不自动删除；在角色配置里找不到引用的处理已实现，见第 8.2 节。
- `account.list/create/update/delete/check/clear_quota` 仅 user，不返回明文密钥。每条提供商记录均有独立的 `enabled`（布尔，历史或新建记录默认 `true`），与单模型 `disabled_models` 正交。`create({id?, name, api?, base_url, api_key, models, disabled_models?, default_model?, model_capabilities?})` 写独立 `0600` 密钥文件，拒绝保留 CLI ID；`update({id, name?, base_url?, api_key?, models?, disabled_models?, default_model?, enabled?, model_capabilities?})` 允许第三方编辑，改地址须重填密钥，原地址下省略或留空保留原密钥。CLI 提供商支持改 `enabled`、`disabled_models` 和 `model_capabilities`，不能删；切换 `enabled` 保留原 `disabled_models` 与 `model_capabilities`，重复导入和宿主再发现也保留既有 `enabled` 与管理员显式设置的 `model_capabilities` 覆盖。第三方被角色配置或运行中 Agent 引用时拒绝删除并返回 `used_by`；`account.check` 对已禁用提供商跳过外部调用并原样返回当前视图。
- 本地 `disabled_models` 存原始模型名，去空白和重复，不写宿主 CLI 配置。`account.update` 传入整组替换，`[]` 清空；CLI 刷新与重新导入保留清单，第三方更换 `models` 且不传禁用项时仅保留仍在列表里的旧禁用项。提供商 `enabled: false` 时，其名下全部模型均从可用候选和 worker 模型池排除；禁用提供商或单模型的候选不可新选，原引用继续回显 `MODEL_DISABLED`，已选 Agent 按禁用模型原因暂停（`pause_code: 'no_model'`，内部退出原因 `model_disabled`）。提供商或模型变更（`account.update`）、`worker.update`、系统/项目/频道级角色配置变更（`role.update`，含清除覆盖以继承上层有效模型）以及 daemon 启动完成提供商加载与恢复后，均会重新评估并自动清理已恢复可用模型的 `no_model` 暂停态（跳过已停止、急停锁定、非 `no_model` 暂停及存在 `sweep_failed_at` 的 Agent），同步推送 Agent 状态并刷新全局 `system.alert`（另见第 8.2 节）。
- **提供商被动额度熔断**：真实轮次因 `quota_exceeded` 暂停时，在 Octopus 本地 `ai-providers.json` 按提供商记录 `quota_exhausted_at`、`quota_reset_at`（UTC ISO 时间）和 `quota_reason`（暂停原因），固定冷却 30 分钟。沿用宿主机 CLI 配置，无后台定时轮询。到期自动半开，`account.list` 隐去已过期的冷却字段。真实轮次成功完成、`account.check` 返回 `available` 或 Web 用户调用 `account.clear_quota({id})` 均清除记录。清除命令返回更新后的提供商视图。到期和清除都由用户另行恢复已暂停的 Agent。
- `worker.spawn` 与 `worker.update` 的候选及 `describe` 跳过冷却中的提供商。省略模型时，剩一个则自动选择，剩多个则提示可选项，全部冷却时提示最早恢复时间。显式指定池中冷却模型时拒绝派生或修改，提示预计恢复时间和池内其余可用项。已保存的角色配置照常有效。
- **永久红线**：禁止在容器内发起官方 CLI OAuth 登录、伪造 `SSH_CONNECTION` 或搬运账号登录态进容器。官方 CLI（Claude / Codex / Antigravity）一律由用户在宿主机原生安装并登录，Octopus 只做宿主机发现与协议直连。
- Agy ACP 和 Codex app-server 按 Agent 复用已初始化进程，空闲 10 分钟回收。CLI 路径及参数、工作目录、环境、模型或工具权限变化时重建，异常退出、RPC 失败、中断和超时也销毁进程。Agy 按 `--process-per-session` 隔离会话，轮末关闭 ACP 会话；Codex 轮末退订线程。下一轮通过会话或线程启动、恢复参数绑定新的 Bearer token，旧 token 在上轮结束时立即失效，即使子进程继续存活也不能再访问 `/mcp`。Agent 停止、频道或项目停止、daemon 关闭时清理相关进程。频道与项目删除（`channel.delete` / `project.delete`，认证 HTTP 路由 `DELETE /api/channels/:id`、`DELETE /api/projects/:id`，保护内置 `octopus` 项目与 `default` 频道）同样先停止并回收关联 Agent、shell、browser 页面、desktop 容器/工作区与项目只读共享卷，再在单事务内级联清理依赖表与角色覆盖配置。
- 第三方 API 密钥由 daemon 保管。`api: 'anthropic'`（省略时的默认值）继续通过宿主机 Claude CLI 和 `/ai/<provider>/…` 代理运行，`account.check` 继续使用独立配置的宿主机 Claude CLI。`api: 'openai'` 使用 daemon 原生工具循环与直接 API 检查，模型列表读取 `<base_url>/models`。两者不影响官方 Claude、Codex、Antigravity 的原生发现、协议直连和宿主登录态。

#### 6.7.2 四类宿主运行协议

| 接入 | 首版协议 |
| --- | --- |
| Claude（宿主已登录） | `claude -p --output-format stream-json`，首轮 `--session-id`，续轮 `--resume`，按配置传 `--effort`，通过 `--mcp-config` 接入 Octopus，以 `--permission-mode bypassPermissions` 无头运行；`main` 额外传 `--tools '' --strict-mcp-config` 禁用宿主内置工具，`worker` 在模型声明 `web_search: false` 时额外传 `--disallowedTools WebSearch,WebFetch`。继承宿主 HOME 与 Keychain，不传 `--bare`。后续增加 Claude Agent SDK 模式。 |
| Codex（宿主已登录） | `codex app-server --listen stdio://`，复用 JSON-RPC 的 thread/start、thread/resume、turn/start、turn/interrupt 和通知处理；`main` 强制 `sandbox: 'read-only'`、`approvalPolicy: 'never'`，关闭 `features.shell_tool`/`features.unified_exec`/`features.image_generation`/`features.view_image` 并设置 `web_search: 'disabled'`，且拒绝一切非只读审批。 |
| Antigravity（宿主已登录） | `agy acp --process-per-session --disable-telemetry --include-default-customizations=false`，复用 ACP 初始化、会话新建与续接、提示及取消；`worker` 传 `--dangerously-skip-permissions`，`main` 省略该参数并关闭 `fs`/`terminal` 能力，在 `session/request_permission` 回调中仅放行 Octopus `/mcp` 工具、拒绝其余宿主内置工具。 |
| 第三方 API Key | Anthropic 兼容走宿主 `claude`、独立配置和 loopback 模型代理；OpenAI 兼容走 daemon 原生工具循环。隔离和协议见第 8.2 节。 |

#### 6.7.3 内置工具和宿主权限

按角色实施最小权限：`main` 仅负责对话协调与任务派发，**强制禁用全部宿主 CLI 内置工具**（`disableBuiltinTools: true`，含命令执行、文件读写、联网搜索与生图等），只保留 Octopus `/mcp` 入口，无法绕过 `worker`、审批与记录直接在宿主机执行命令、读写文件或发起外部工具调用。需要联网搜索、生图以及命令/代码/文件/浏览器执行时，统一由 `main` 派给 `worker` 执行；生成的图片或文件由 `worker` 经 `artifact.save` 持久化并回传引用，再由 `main` 通过 `channel.post` 作为附件发到频道。`worker` 默认启用各自的宿主 CLI 内置工具，同时挂载 Octopus `/mcp`：Claude 以无头权限模式运行，Codex 沿用本机工具与沙箱配置，Antigravity 跳过交互式授权并在 ACP 回调中为当前活跃会话选择单次放行。各协议都只在本轮有效时放行相应审批。

空工作目录用于隔离会话和项目配置，无法提供操作系统级隔离。API Key 模式继续隔离认证配置和环境变量，Octopus MCP 继续使用本轮令牌和原有审批。

### 6.8 Octopus 节点互联（Peer 单轨）

**定位**：多个 Octopus 节点各自独立、对等协作，按需互相委派任务、同步事件与按需代理制品。产品层统一叫「节点 / 对等节点」，不将节点区分为“客户端”或“服务端”，底层仅按出站与入站方向分工（均可独立开关/关闭），不新增第三种 Agent 角色，不指定全局主控，不建内部接待项目。以后不再有 conductor 的概念；底层网络转发（如 `baa-conductor`，第 3.1 节）是另一回事。

**“允许其他节点连接”**（设置项）：

- 只控制节点入站，默认关闭；由管理员通过 `account.node_access_get({})` 和 `account.node_access_update({enabled})` 管理。
- 关闭后立即断开活跃入站节点 WebSocket（4401）并拒绝新的入站请求；令牌保留，重新打开后原令牌照常可用。
- 关闭开关或撤销某枚令牌，只影响对应的节点入站连接：不断开本机界面的 `/ws`，也不影响本节点自己的出站连接。
- 开关只管节点认证，不改监听地址（`OCTOPUS_HOST`，默认 `127.0.0.1`），也不改变防火墙配置。跨机器使用长期令牌时须放在受保护的传输上（如 HTTPS 反向代理或加密隧道）。

**入站令牌**（`account.token_issue` / `token_list` / `token_update` / `token_revoke`，仅 user）：

- 原文只在首次签发响应中返回一次，本机只存 SHA-256 哈希，不进执行记录、日志和任何持久位置；同一 `request_id` 重试只返回令牌记录。
- 授权范围以 `projects`（项目 ID 数组，`["*"]` 表示全部项目，含内置 `octopus` 项目）及 `approval_policy`（`local` / `delegate` / `auto`，默认 `local`）控制；改范围不用重新签发。项目删除时自动从令牌范围移除。
- 每枚令牌可单独撤销，撤销后立即断开关联 WebSocket（4401）并取消接收端活动工作。

节点以 `peer` 连接器为唯一协作通道，不镜像对端工具；旧 `kind: 'node'` 仅可只读列举和删除。

- 仅本机 `main` 委派给对端协作频道 `main`（`main <-> main`，跨节点协议 `/node/v1/*` 与 `/node/v1/ws` 保持不变，支持滚动升级兼容）。接收端按 `(来源节点, 来源频道)` 复用频道，并在 `source.kind === 'peer'` 协作频道关闭时间线流式输出。链路携带 `chain_id` 和递增 `hops`，来访链路不再委派。对端按令牌的 `local`（接收端审批）、`delegate`（发起端代理单次审批）、`auto`（普通外部操作自动放行）策略处理；不跳过中断及受保护的浏览器审批。出站应用不设另一套审批配置。
- 协作频道继续使用稳定的内部 `id`（`<目标项目>-collab-<24hex>`）与 `source_json` 完成鉴权、去重、复用与结果回传；展示名 `channels.name` 仅用于界面显示，不参与身份或权限判断。发起端在 `delegate` 请求中附带可选 `from_channel_name`，接收端将其清洗规范化（去除控制字符与不安全字符、空白折为 `-`、转小写）后与本机已认证的对等节点短别名拼为 `<from_channel_name>(<peerAlias>)`（如 `default(mini)`，`<peerAlias>` 始终取接收端本地已认证配置，不信任对端自报），总长不超过 64 字符并保留 `(<peerAlias>)` 后缀；旧版发起端省略 `from_channel_name` 或清洗后为空时回退为 `collab-<hash8>(<peerAlias>)`。同一目标项目内发生重名冲突时，在 `(<peerAlias>)` 前确定性追加 `-<hash4>`（仍冲突则追加递增序号）保证唯一。复用既有协作频道时，仅当当前 `channels.name` 仍匹配旧版 `collab-<24hex>` 格式时自动升级为可读展示名，不改动 `id`/`source_json`，其余名称（如手动改名）保持不变。
- 连接层同一节点可配置多个地址按优先级和健康切换；本机短别名不含点，不随地址变更，不代表多机池。节点 ID 随首次验证绑定。应用总开关控制该节点连接、委派、事件与制品代理，不影响核心。
- 制品留在产出节点，按请求流式代理，不泄露节点令牌。事件仅导出本节点产出，远端事件保留来源且不经第三方转发。协议如下。

- `connector.list({include_builtin: true})` 可读取内置 `peer`；省略该参数保留只列已安装连接器的旧界面契约。
- `project_options` 是按字段声明的项目级选项。字段的 `name`、`label`、`type`、`required` 与 `options_source` 定义输入及发现来源，通过 `project.update({ id, project_options: { [app]: { [key]: value } } })` 保存；值与应用绑定一起移除。`peer` 应用名即本机访问该节点的短别名，`config.endpoints` 为按优先级排列的 HTTP(S) 地址，项目选项 `target_project` 未设置时使用同名项目。`app.project_options({name, project})` 返回 `fields` 与已保存的 `values`，动态下拉项为 `{value, label, recommended?}`。`peer` 的 `options_source: "projects"` 对应 `app.get.capabilities.projects`，每项给出 `id`、`name`、启用的 `apps` 和可发现的 `events`。
- 入站令牌以 `projects`（项目 ID 数组，`["*"]` 表示全部，含 `octopus`）及 `approval_policy`（`local`、`delegate`、`auto`，默认 `local`）授权，新签发响应以外不返回令牌原文。`auto` 只替代普通外部操作的确认，不跳过中断类动作或禁止自动放行的浏览器操作。
- `peer.delegate({host, body, chain_id?})` 只给 `main`，以执行入口的 `request_id` 去重，返回 `{accepted, delegation_id, run_id, state}`；`peer.status({host, delegation_id})` 查询状态及终态结果，`peer.cancel({host, delegation_id})` 取消；`peer.complete({result, attachments?})` 只给跨节点协作频道的 `main`（`risk: 'internal'`，正文截断至 64,000 字符，附件最多 10 个且须属本频道），显式结束当前活动委派并将结果与产物回传发起节点。接收端只接一跳，不能从来访链路再委派。发起端的结果回执不阻止在同一链路继续委派或重试。协作频道只允许一个活动委派，由服务端持久化可信的 `peer_run_id` 贯穿因果归因：接收委派时在投递给 `main` 的消息上写入 `peer_run_id`（即活动 `peer_run` 的 `delegation_id`），经 `main ↔ worker` 往返、审批执行记录（`messages.peer_run_id`）及休眠状态（`agent_sleep.chain_id`、`agent_sleep.peer_run_id`）持久传递；审批回调与纯定时器休眠唤醒均严格按已持久化的归因记录恢复原 `chain_id` 与 `peer_run_id`（不按频道猜测），混合批次轮次按 `outbox.send` 指定的 `chain_id` 精确映射归因。若接收端 `main` 在协作频道本轮既未调用 `peer.complete`，也未派生/派发 `worker`、未委派远端或进入 `agent.sleep`，且本轮输出了有效脱敏正文并唯一对应当前活动 `peer_run_id`，则运行器触发安全文本兜底结单并回传结果；协作频道中无关的本地用户消息、视图操作、本地审批或已结束/已取消旧委派的迟到消息均不携带当前活动 `peer_run_id`，不会劫持、覆盖或提前完成活动委派。
- `/node/v1/discover` 用 HTTP POST 读取授权项目及能力；所有 `/node/v1/*` HTTP 入口与 `/node/v1/ws` 升级均直接路由至 `peer`。`/node/v1/ws` 使用 JSON-RPC 2.0，委派、查询、取消分别为 `delegate`、`status`、`cancel`，可使用同名 HTTP POST 路径作为首次发送前的回退。已发送但未收到确认时记为 `uncertain`，不自动重放。WS 升级使用 Bearer，`identity` 校验连接的节点身份。别名与首次验证的节点 ID 绑定，切换地址不能切换物理节点。配置 `inbound_grant` 为对方持有的本机令牌编号，可在同一条连接上用 `bind` 认证反向 RPC，使只有出站连接的一侧也能收请求。`status` 可在 `waiting_approval` 时附带审批请求，A 的现有审批队列单次同意或拒绝后用 `approval.decide` 签回；HTTP 同名 POST 是备用入口。撤销令牌关闭关联的 WebSocket（4401）并取消接收端工作。禁用或删除 `peer` 应用也中止绑定令牌的活动工作和入站制品流，本机对该节点的活动委派记为 `uncertain`。令牌范围缩小时只撤回被移除项目的活动工作、入站制品流和事件订阅。删除协作频道时取消其活动委派，之后仍可为同一来源新建协作频道。
- 受登录会话和协作频道读取权限保护的 `GET /api/peers/:peer/artifacts/:ref?run=<delegation_id>` 仅代理该协作结果中的制品。入站 `POST /node/v1/artifact`、WS `artifact.info` / `artifact.chunk` 都验证项目范围，采用有界流式传输、安全 MIME 和 `attachment`，不落本地副本。节点离线或应用停用返回 503 `PEER_OFFLINE`。制品编号须作 URL 编码。
- `event.emit({project?, event_type, payload, dedupe_key?})` 向本机项目发布自定义事件。`events({project, after})` 返回 `{next, events}`；WS 可用时以 `events.subscribe` 登记，并在 `events.available` 通知后按游标读取。导出记录的 `origin_node` 为 `local`。仅为选用了应用且开启事件订阅的项目拉取。远端导入在本地记录来源节点和应用，经原有项目订阅投递；所有带远端来源的导入都不再导出。游标按应用、项目及绑定保存，重新连接时先用 HTTP 补拉，再用 WS 读取新事件。

**待定**：稳定节点 ID 不再是接入前提，不在待定项里；追踪需要时再定义。一期不做应用层多跳转发与事件经第三节点转发（天然 1 跳防环）。main 自身的 sleep 由本地运行器负责（第 8.2.2 节），不依赖远端。

## 7. 权限与凭证

管理员设置页用 `connector.command_info({name})` 读取命令声明的角色和输入 schema。角色声明仍须结合具体项目、目标、授予和功能开关判定。该查询只供 user 使用，排除宿主专用命令。

- 权限就是 discover 的过滤：角色 × cmd × 目标，execute 时再校验一次。目标统一来自项目所选应用（`app:<name>`）与内置浏览器（`browser:<engine>`），纯认证凭证由应用绑定且只给 worker 经应用使用（第 6.2.4 节），main 不对应用目标执行。不另做授权系统。

- 下面的权限表列出每个 cmd 的调用者。user 是界面的调用角色：界面只是 cmd 的另一个调用方。

  | 资源 | cmd | user（界面） | main | worker |
  | --- | --- | --- | --- | --- |
  | 项目 | `project.list/create/update` | 可以 | — | — |
  | 计划 | `schedule.list/get`（第 5.5 节） | 可以 | 本项目 | — |
  | 计划 | `schedule.create/update/delete/run_now`（第 5.5 节） | 可以 | 本项目 | — |
  | 项目 | `project.get` | 可以 | 本项目 | — |
  | 频道 | `channel.list` | 可以 | 本项目 | — |
  | 频道 | `channel.read` | 可以 | 本项目 | — |
  | 频道 | `channel.dialogue`：只读用户与 `main` 的纯对话历史（旧库 `chat` 历史已在启动时迁移为 `main`，排除系统通知、内部信箱、执行记录及事件广播通知；`limit` 1..50 默认 20，`before` 反向翻页，按时间正序返回 `messages`、`has_more`、`next_before`，单页受 36,000 字符预算约束以保证 MCP 返回完整 JSON 与游标） | 可以（须填 `channel`） | 本项目（默认本频道） | — |
  | 频道 | `channel.create/archive` | 可以 | — | — |
  | 频道 | `channel.post` | 可以（界面用） | 本频道 | — |
  | 频道 | `channel.mark_read`：记下自己的已读位置（第 5.3 节） | 可以（界面用） | — | — |
  | Agent | `agent.list` | 可以 | 本项目 | 本频道 |
  | Agent | `agent.get` | 可以 | 本项目 | 本频道 |
  | worker | `worker.spawn` | — | 可以 | — |
  | worker | `worker.update` | 可以 | 本频道 | — |
  | Agent | `agent.resume({report?, channel?, address?})`：按暂停通知、频道或 worker 地址恢复 Agent（第 8.2.1 节） | 可以 | 本频道（仅恢复非人工、非急停、非确定性错误暂停的本频道 worker） | — |
  | Agent | `agent.interrupt`：暂停当前对话或紧急急停；`agent.resume`：恢复（第 8.2.1 节） | 可以 | — | — |
  | Agent | `agent.sleep`：结束这一轮，到期或来消息时唤醒（第 8.2.2 节） | — | 自己 | — |
  | worker | `worker.stop` | 可以 | 本频道 | — |
  | 工作台 | `desktop.list/get` | 可以 | 本项目 | — |
  | 工作台 | `desktop.restart/recycle` | 可以 | 可请求，按决策表确认 | — |
  | 目标 | `target.list` | — | 本项目所选服务的目标 | 派生时授予的目标 |
  | 连接 | `conn.list` | 本频道活跃的 shell 运行连接（`{ channel_id }`，界面用，user 专用，只读） | — | — |
  | 连接 | `conn.close` | 关闭活跃的 shell 运行连接（`{ id, channel_id? }`，界面用，user 专用，审计记到连接所在频道） | — | — |
  | 信箱 | `outbox.send` | — | 本频道已派生、没停止的 worker | 派生它的 main |
  | 信箱 | `inbox.read`、`inbox.ack`、`inbox.claim` | — | 可查收、确认，领取限轮外 | 同左 |
  | 记录 | `history.search/get` | 请求的项目的记录，以及不属于项目的全局记录（第 5.4 节） | 本项目所有频道的记录与本项目全部 Agent 的 inbox/outbox（含历史记录） | 本频道的记录，自己的 inbox/outbox |
  | 产物 | `artifact.save` | — | — | 可以 |
  | 产物 | `artifact.get` | 请求的项目（界面用，只读） | 本频道 | — |
  | 产物 | `artifact.list` | 请求的项目（界面用，只读） | 本项目 | — |
  | 资源 | `asset.list` | 请求的频道（界面用，只读） | — | — |
  | 产物 | `artifact.delete` | — | 本项目 | — |
  | 确认 | `approval.list/decide` | 可以（界面用，user 专用） | — | — |
  | 规则 | `rule.list/revoke` | 可以（界面用，user 专用） | — | — |
  | 功能 | `shell.*`、`ssh.*`、`fetch.*`、`docker.*`、`browser.*`、`screen.*`、`fs.*`、`git.*`、`email.*`、已安装连接器的功能等 | — | 不执行；octopus 项目的 main 能看到 `docker.*`，派生 worker 时可授予 | 派生时授予的 cmd 和目标 |
  | 节点协作 | `peer.delegate/status/cancel`、`peer.complete`（第 6.8 节） | — | `delegate/status/cancel` 按项目选用节点；`complete` 限跨节点协作频道 | — |
  | 界面 | `ui.show` | — | 可以 | — |
  | 界面共驾 | `ui.manifest`、`ui.snapshot`、`ui.navigate`、`ui.act`、`ui.draft_save`、`ui.version_list`（第 5.7 节） | 可以（仅作用于本人） | 本频道所属用户 | 本频道所属用户 |
  | 界面确认 | `ui.confirm`（第 5.7 节） | — | 本频道 | 本频道 |
  | 界面版本 | `ui.version_publish`、`ui.version_discard`、`ui.version_rollback`、`ui.version_reset`、`ui.version_delete`（第 5.7 节） | 可以（仅本人，真人审批门禁） | 不可见 | 不可见 |
  | 系统日志 | `log.read`（第 5.4 节） | 可以 | 按所属项目 | 按所属项目 |
  | 设置 | `user.set_password`、`account.*`（含 `account.token_*` 与节点入站开关 `account.node_access_get/update`，第 6.8 节）、`credential.*`、`connector.*`（第 6.2 节）、`app.*`（第 6.2.4 节）、`system.alerts`、`system.health`（第 5.4 节）、`token.grant_issue/list/revoke` | 可以 | 不可见 | 不可见 |
  | 事件 | `event.types/list/subscribe/unsubscribe/subscriptions/read/ack/ingest_key_issue/ingest_key_revoke`（第 5.5 节） | 可以 | 本项目范围内订阅、查看、确认与取消自己的订阅 | 不可见 |

- 信箱收件人规则见第 5 节；越项目和不存在返回相同错误，同项目越权返回 403。不可见的 cmd 在 `describe/execute` 中返回 404，不写执行记录；角色通过后再按项目、频道、目标、开关及授予校验。规则和自动执行只免审批，不扩大授权。
- 只由可信控制面管理容器，拒绝 Agent 重启或回收自己链路所用容器或重启 daemon。`docker.*` 为目标中的宿主专用例外（第 2 节），获准者相当于能操作本机所有容器及宿主文件；保护仅为内部 `octopus` 的 `hostOnly` 范围和审批策略。指向本机的 SSH 凭证只配置在内部项目应用，这是管理约定，不是目标检测。Octopus 自身升级始终需要用户确认。
- `worker.spawn` 的 `grants`（命令前缀）和 `targets`（目标名）均可为 `['*']`，不得与具体项混写。每次按 main 当前可见范围动态解析，仍受宿主权限、项目范围、应用开关及审批限制。只有内部 `octopus` 可发现/授予 `hostOnly`，user 无项目身份，不能直接发现。节点认证主体为独立令牌，见第 6.8 节；凭证明文例外仅限第 6 节管理员按需查看入口。
- 风险三级：program 注册 cmd 时逐个声明（describe 里的 `risk`），另声明是否为发送类（把数据带出系统边界）。只读（如 `git.status`）、可恢复（如 `git.commit`）、影响外部或不可逆（如 `git.push`）。`shell.exec`、`browser.click/type`、`screen.*` 这类通用操作按最高后果分类：影响外部或不可逆，并算发送类。
- **确认决策表**：覆盖所有 cmd，daemon 和界面用同一个判定，界面不另做判断。表中的 program 声明级别以 describe 为准；未列出的 cmd 按声明落入对应行。

  | cmd | 风险级别 | 默认是否确认 | 能否保存规则 | 自动执行下 |
  | --- | --- | --- | --- | --- |
  | `discover`、`describe`、`project.list/get`、`schedule.list/get`、`channel.list/read`、`agent.list/get`、`desktop.list/get`、`target.list`、`conn.list`、`inbox.read`、`history.search/get`、`artifact.get/list`、`asset.list`、`approval.list`、`rule.list`、`credential.list`、`account.fetch_models`、`log.read`、`system.alerts`、`system.health`、`service.list`、`program.list`、`ui.show`，目标里的 `event.types/subscriptions/read`、`program.preview`、`token.list`（名称暂定），以及声明为只读的 cmd（`fs.read/list`、`git.status`、`http.get`、`email.read`、`browser.screenshot`、扩展程序的 GET、HEAD 操作） | 只读 | 否，直接执行，只记录 | 不需要 | 同默认 |
  | `project.create/update`、`channel.create/archive/post/mark_read`、`worker.spawn/stop`、`agent.resume`、`agent.interrupt`、`agent.sleep`、`outbox.send`、`inbox.claim/ack`、`approval.decide`、`rule.revoke`、`conn.close`、`user.set_password`、`account.*`、`credential.add/update/delete`、`credential.refresh`、`service.add/update/delete`（现有实现另有 `read`、`update_cmd`）、`program.update_cmd`，目标里的 `event.subscribe/unsubscribe/ack`、`token.create/update/revoke`（名称暂定） | daemon 内部，无目标 | 否，直接执行，只记录；按角色、收件人、派生预算校验 | 不需要 | 同默认 |
  | `artifact.save`、`artifact.delete` | 无目标；`delete` 不可逆 | 否，直接执行，只记录；按角色校验，所以 `delete` 不给 worker | 不需要 | 同默认 |
  | 声明为可恢复的 cmd（`shell.close`、`fs.write`、`git.clone/commit`、`browser.close`） | 可恢复 | 否，直接执行，只记录 | 不需要 | 同默认 |
  | 影响外部或不可逆的 cmd（`shell.exec`、`ssh.exec`、`http.post`、会改动的 `docker.*`、`screen.*`、`fs.delete`、`email.send`、`git.push/force_push`、扩展程序的其他操作和 MCP 工具、跨节点调用） | 影响外部或不可逆 | 没有规则时出确认卡片 | 可以，按 cmd × 目标 | 不询问，只记录 |
  | `schedule.create/update/delete/run_now` | `external` | main 没有规则时出确认卡片，user 直接执行 | 可以，按 cmd × 本地计划服务 | 不询问，只记录 |
  | 持久化浏览器的 `browser.new_page/click/type` | `external` | 没有规则时出确认卡片 | 可以，按 cmd × 目标 | 仅非空域名白名单允许的 `new_page` 可自动放行 |
  | `desktop.restart/recycle` | 可恢复，但会中断 Agent；无目标 | 没有规则时出确认卡片 | 可以，只按 cmd | 没有规则时仍出确认卡片 |
  | Agent 重启或回收自己所在链路的容器、重启 daemon | 硬限制 | 直接拒绝，不出卡片 | 不能 | 仍然拒绝 |

- **确认**：由 daemon 产生，同一请求在频道卡片与全局 `approval.list` 展示，处理后 `/ws` 同步。列表项含 `id/project/channel/from/cmd/target/risk/reason/cause_id/created_at`、脱敏 `arguments`、可读操作 `preview` 与可选对端 `source`。`cause_id` 由可信轮次的唯一用户链路推导，不接受参数。确认说明实际内容、目标、理由和来源，不展示凭据；长期规则保存前说明覆盖任意参数并列出同时放行的等待请求，UI 见 [确认卡片](ui.md#33-确认卡片)。
- `approval.decide({id, decision, note?})` 仅 user，`decision: once | project | all | reject`；`note` 仅拒绝可填（最长 500 字）。`once` 只放行本次，`project` / `all` 分别保存项目/全局的 `cmd × target` 规则，并一同放行匹配请求；拒绝记 `rejected`，原请求回 `FORBIDDEN` 并附说明，同 `request_id` 重试返回同一结果。已处理或失效不可再次批准。
- **判定与审计**：注册风险 `read | internal | recoverable | external | interrupt`，可声明具体原因；只读标记须与只读谓词一致。对通过权限检查的 user、只读、内部、可恢复操作记 `direct`；外部和中断先找最早匹配规则（`rule`），再按上表判断 `auto` 或转 `waiting`。自动执行是项目开关，普通项目默认关，内部 `octopus` 默认开；开启时放行本项目可自动执行的等待项，返回 `released_requests`。持久化浏览器与中断操作例外见上表和第 8.5 节，不改变权限。
- **规则及失效**：`rules(id, scope, project, cmd, target_id, created_from, created_at, last_used_at)`，执行记录附命中规则的身份、命令、目标和范围。撤销规则只恢复之后确认，不撤回已放行调用；目标、凭证根版本、应用或功能变化按第 6 节同事务失效等待请求、通知发起者与 main。调用权限、目标与开关在确认前和执行前均校验，停用返回 `CMD_DISABLED`。
- **挂起及重启**：`waiting` 与审批数据 `approval: {risk, reason, cause_id}` 同执行记录持久化；不能认领（无 `request_id`、无审批数据或发起 worker 已停）启动时失效，不投事件。HTTP 原调用仍在时同步等待；MCP 单条或批量返回 `{state: 'waiting', id, request_id}` 并解绑轮次，卡片跨轮保留。原调用不在时，批准仅记授权并推 `approved`；用原 `request_id` 和参数认领，并发共用一次执行，未批准则返回 `FORBIDDEN`，不同参数为幂等冲突。拒绝或失效重试返回原错误。审批无独立时限，停止发起者 / 中断所覆盖范围在同事务使待审和待认领请求失效。重试时不比较版本号。
- **审批回程**：批准、拒绝、失效通知所属频道 main；发起者由原调用或原 ID 认领收到结果，脱钩 worker 可被事件唤醒（第 5.2 节）。main 本身同步等待时不重复投递，不绕过暂停或停止。Agent 的普通询问或 `ui.show` 不授予权限。
- **来源标记**：从外部读到的内容（网页、邮件、目标文件或其他节点返回）一律为不可信数据。
  - 由可信执行层记录：daemon 按第 6.3 节的声明，在 execute 返回时把来源写到这一跳和链路上。Agent 不能写入，也不能清除。
  - 随链路传递：同一 `chain_id` 上的所有 Agent 都算读过，main 派生的 worker 继承；Agent 把内容转到新链路时，投递带上标记。
  - 经记录传递：`history.search/get` 读到带标记的记录，或读取在带标记链路上保存的 artifact，读取方所在链路也被标记。
  - 效果（当前的简化做法，不够用时再改）：带标记的链路没有规则时照常确认，确认卡片写明原因，例如“这条链路读取过外部内容 `octopus.dev/feedback`”；已有规则就直接执行，只记录来源标记，不再单独拦截。自动执行下同样只记录。发送类声明先保留，当前不影响判定。
- 凭证由凭证模块统一管理（沿用 Open Octopus：名称/版本/文件引用），只送给**执行 cmd 且声明支持该凭证类型的 program**：program 启动时只读挂载它的专属凭证目录（容器协议里凭证怎么传待用户定，见第 6.2.2 节 D1）；新增凭证或变更根配置、根密文时写新版本文件，无须重启 program。新连接使用新版本，已有连接用旧版本直到关闭；删除凭证时立即关闭使用它的连接。连接凭证不走环境变量。
- **凭证存储与校验**：`credentials` 元数据含稳定 ID `crd_<16hex>`、唯一名称（不使用 `chat/main/wN`）、类型、`fields`、版本、`has_secret`、`header_names`、状态与时间；视图另带 `used_by`。四类字段见第 6 节。`password/token` 禁 CR/LF/NUL，`key` 禁空白或 NUL，`headers` 1–32 项，禁保留头和控制换行。编辑请求的 `headers` 值为 `null` 时沿用旧同名值；无旧值则报错。
- 根密文保存在 `credentials/<id>/v<version>.json`。`credentials/<id>/v<version>.runtime.json` 原子写入 `access_token`、`refreshed_at`、可选的 `expires_at` 和轮换后的 `refresh_token`（如有）。目录 `0700`，两类文件均为 `0600`，删除凭证时清目录。SQLite 只存刷新摘要 `refresh_status`、`refresh_error`、`token_expires_at`、`refreshed_at`，不含秘密值。
- 审计仅按规范化参数计算 HMAC-SHA256 指纹（独立 `0600` 本机密钥），用于同 `request_id` 参数比对；不落密文，脱敏未接入时拒绝启动。绑定、变更与删除规则见第 6 节。凭证不进 cmd 结果、消息、日志或 artifact。连接器只获准调用的凭证引用，不通过环境传递；通用连接测试、关闭占用连接仍是目标。模型密钥独立由 daemon 管理（第 6.7 节）。

### 7.2 全局用户、多人群聊与统一按需/预授权模型

- **双身份用户模型（`users`）**：全系统仅设两种用户身份——`owner`（管理员）与 `member`（普通成员），不引入复杂 RBAC 角色矩阵，也不引入多 Agent 群聊（每个频道固定 1 个可见 `main` + 后台 `worker` + 跨节点 `peer`）。首次启动时将默认账号 `admin` 及 `admin-password.json` 无缝迁移为首位 `owner`。认证支持分账号密码哈希与独立暴力破解限流桶；`/login` 返回 `{ account, user_id, display_name, role, expires_at }`；`user.disable` 与 `user.reset_password` 立即作废目标会话并断开其活跃 `/ws` 连接；系统保护最后一名活跃 `owner` 不可被禁用或降级，且不允许 `owner` 禁用自己。用户支持可选 `external_ids`（外部平台身份映射，provider 键规范化为小写 `[a-z0-9_-]{1,64}`，全局 `(provider, external_id)` 唯一，冲突在 `user.create` / `user.update` 返回 `CONFLICT`），用于外部连接器事件与交互卡片回调的确定性身份归属（第 5.5 节）。
- **用户与成员命令**：
  - 仅 `owner`（永不可预授权、永不可按需申请、永不被通配规则匹配）：`user.list`、`user.create`（支持事务内原子写入 `pregrants`）、`user.update`、`user.reset_password`、`user.disable`、`user.enable`、`rule.grant`、`rule.revoke`、`approval.decide`、`project.update`、`project.delete`、`role.get`、`role.update`、`ui.capability_revoke`、`system.config_update`、`event.ingest_key_*`、`browsers.clear_profile`、`browsers.engine_install`、`browsers.engine_update`、`peer.add`/`update`/`remove`/`probe`/`discover`、`account.*`/`provider.*`/`credential.*`/`token.grant_*`、以及含密钥配置的应用与连接器管理（`app.add/update/remove`、`connector.install/update/uninstall`）；HTTP 敏感端点（`POST /api/credentials/:id/reveal`、`DELETE /api/projects/:id`、`/browser/vnc/:id`）同样严格限于 `owner`。
  - 活跃登录用户：`user.me`、`user.set_password`、`approval.request_grant`、`channel.members`、`channel.apps_status`；`user.directory` 向 `owner` 及已创建项目的普通成员开放。其中 `channel.apps_status({ channel })` 为只读脱敏摘要接口（需具备目标频道读取权），按当前用户与频道规则实时计算项目应用及非敏感运维能力的启用状态（全局 > 频道覆盖 > 项目停用）与有效授权状态（`owner` / `allowed_all` / `allowed_read` / `partial` / `needs_approval`、作用域 `user`/`channel`/`global`、`granted_commands`、`can_request`、`global_only`、`description` 有效说明；非自定义应用的目标级通配规则归纳为 `partial` 并附脱敏目标标签），严格剔除凭证、接口地址、请求头、密钥与连接器配置；`project.list` / `project.get` 对非 `owner` 用户及非 `owner` 触发轮次的 `main` 隐藏 `project_options`；规则变更（审批落库、`rule.grant`、`rule.revoke`）经 `/ws` 向 `owner` 推送完整 `rule.updated`，对有目标项目/频道可见性的活跃受影响成员仅推送最小脱敏信号 `{ type: 'rule.updated' }`；项目应用增删停用及应用全局启停/删除向可见连接推送最小脱敏信号 `{ type: 'channel.apps_updated' }`。
  - 开放成员按需申请与预授权的非敏感运维/自动化能力：`schedule.create/update/delete/run_now`（及按所属可见项目/频道隔离的 `schedule.list/get`）、`desktop.restart`、`desktop.recycle`、`event.emit`、`log.read`（仅限所属非内部业务项目）、`peer.delegate`、`browsers.list/activate_page/close_page/start/stop`（宿主机浏览器授权按全局 `scope='all'` 落库，不支持仅按频道授权）。其中混合命名空间（`event.*`、`browsers.*`、`peer.*`）在 `verdict()` 与 `ruleCoversRow()` 双层校验 `commandPolicy.ownerOnly`，确保 `*`/`*:read` 通配规则绝不命中任何 `ownerOnly` 命令。
  - 定时任务成员作用域与触发防提权：`schedules` 表持久化 `created_by`（owner 创建记 `null`，非 owner 创建记其账号 id）及 `queue_latest` 入队快照（`pending_prompt`、`pending_triggered_by`）；非 owner 仅能读写所属业务项目与所属频道的计划，且仅能修改、删除或手动运行自己创建的计划（禁止修改/删除/运行 owner 或其他成员的计划）。定时触发、事件触发与 `schedule.run_now` 均实时校验成员账号活跃且仍在目标频道，并统一经服务端记录的 `events.triggered_by`/`event_deliveries.triggered_by` 与 `effectiveScheduleTriggerer` 透传 `triggered_by`（两名不同非 owner 交集降级为受限哨兵），绝不信任事件 payload 自报字段，也绝不提权为 `owner`。跨节点非 owner 委派强制携带 `restricted: true` 并在对端以受限哨兵运行（对端未声明 `restricted_delegation` 能力时直接拒绝）。
  - 频道成员管理（`channel_members`）：`channel.member_add`（`owner` 可同时原子写入 `pregrants`）、`channel.member_remove` 对 `owner` 和该项目创建者开放（内部项目 `kind = 'internal'` 如 `octopus` 禁止添加 `member`）。历史频道启动迁移回填默认 `admin`，保持成员数 1、行为 100% 兼容。
- **原生多人群聊与触发模式**：
  - `channels.trigger_mode` 支持 `'normal'`（默认）与 `'muted'`。`'muted'` 模式下所有人发言仅落库（`to: 'channel'`、`status: 'done'`）并推送给频道成员，不唤醒 `main`。
  - `'normal'` 模式下：单人频道（`channel_members` 人数 ≤ 1）直接唤醒 `main`；多人群聊（人数 > 1）仅在发言显式 `@` 机器人（`mentions` 含 `'main'` 或正文词边界出现 `@main`/`@主控`/`@机器人`/`@octopus`/`@bot`）或 `reply_to` `main` 的消息时唤醒 `main`。未触发发言以 `status: 'done'` 落库并广播，在下次 `@` 唤醒时以分隔块 `[群聊背景消息...]` 注入 `turnPrompt` 作为只读背景。消息视图与提示附带服务端核验的 `sender_name`、`sender_role`、`mentions`、`triggered_by`。
- **统一按需审批与预授权模型（同一 `rules` 表）**：
  - `rules` 扩展 `grantee_type`（`'owner' | 'user' | 'channel'`）、`grantee_id`、`app`、`created_by`、`expires_at`、`source`（`'approval' | 'pregrant'`），旧规则迁移为 `grantee_type = 'owner'` 且绝不泄漏给 `member`。支持精确 `cmd`、应用级 `*` 与只读通配 `*:read`，命中过期规则视为失效。历史遗留 `app: 'schedule'` 在运行期 `matchRule`、`ruleCoversRow` 与 `evaluateMemberAppPermission` 统一规范化为 `'schedules'`，确保旧规则在运行时与展示层口径一致。
  - **动态通配「全部放行」（`app: '*', cmd: '*'` 或 `'*:read'`）**：仅 `owner` 可经 `rule.grant` 与预授权路径（`user.create`、`channel.member_add`）授予，强制 `target_id = null`（当 `app === '*'` 时拒绝非空 `target_id` 或具体 `cmd`，且禁止通过 `approval.request_grant` / `approval.decide` 申请或放行 `app: '*'`）。运行期 `store.matchRule`、`ruleCoversRow` 与 `evaluateMemberAppPermission` 共用权威判定器 `matchesDynamicWildcardRule`：永不匹配空/未知 `app`、任何 `ownerOnly` 命令、`FORBIDDEN_GRANT_WILDCARD_APPS`（凭证/账号/提供商/审批/规则/系统/令牌/连接器/应用管理/角色/用户等）以及系统内部核心命名空间 `NON_WILDCARD_DYNAMIC_APPS`（`project`、`channel`、`agent`、`worker`、`inbox`、`outbox`、`history`、`auth`、`session`）；宿主机浏览器（`browsers`）仅在全局规则 `scope === 'all'` 时匹配 `app === '*'`（`scope === 'project'` 永不放开宿主机浏览器），并持续遵守应用禁用/未绑定、`*:read` 只读边界、有效期、活跃账号与频道成员资格校验。
  - **AI 脱敏只读摘要命令（`roles: ['main']`，`risk: 'read'`）**：为避免放宽任何仅 `owner` 管理接口（`app.list`、`provider.list`、`approval.list`、`account.*` 等），提供 5 条严格字段白名单脱敏、有界分页（`limit` 1..50，默认 20）且经 `resolveTurnActor` 绑定当前轮次操作者与当前项目/频道边界的只读摘要命令（均加入 `READ_ONLY` 与 `MEMBER_DIRECT_CMDS`）：`event.summary`（不含 `payload`、原始调用者与令牌）、`project.apps_summary`（不含凭证、接口地址、请求头与配置，按当前轮次操作者有效权限返回）、`approval.summary`（不含参数、预览与凭证，普通成员轮次仅返本人申请或触发条目）、`system.alerts_summary`（仅当前项目内暂停 Agent 与脱敏近期错误摘要）、`provider.status_summary`（仅提供商健康态与可用模型计数，不含密钥、地址、CLI 路径、账号或错误原文）。
  - 普通成员触发轮次时，仅频道内常规对话、协调与上述脱敏只读摘要命令（`inbox.*`、`outbox.send`、`channel.post/read/dialogue/list`、`history.*`、`artifact.list/get/save`、`canvas.list/get`、`agent.sleep/progress/list/get`、`worker.spawn/update/stop`、`project.get`、`target.list`、`event.summary`、`project.apps_summary`、`approval.summary`、`system.alerts_summary`、`provider.status_summary`）直接放行；其余所有工具/应用/连接器调用（包括只读 `GET`/`read`、`shell.*`、`fs.*`、`browser.*`、`fetch.*`、`peer.delegate`、`schedule.*`、`desktop.*`、`canvas.create/update`）均须命中该成员或其所在频道的有效规则，否则一律走审批（`'ask'`），绝不继承 `owner` 规则或项目 `auto_run`（`releaseAuto` 亦不放行成员审批）。
  - 多管理员采用或签（OR-sign）：任一活跃 `owner` 可通过 `approval.decide` 决策（支持 `'once' | 'project' | 'all' | 'channel' | 'reject'`、`note`/`reason`、`grant_scope_mode: 'cmd' | 'app' | 'app_read'`、`expires_at`），记录 `decided_by` 与 `reject_reason`。`approval.list` 与 `rule.list` 对 `member` 严格收敛到本人申请与自身/所在频道规则。
- **建项目/建频道门禁与自建项目护栏**：
  - `member` 调用 `project.create` 或向他人项目调用 `channel.create` 时，若无对应授权则返回 `PERMISSION_DENIED`（带 `can_request: true`），可经 `approval.request_grant` 向管理员发起申请并在批准后生效。
  - `member` 自建的项目强制 `auto_run = false`、`created_by = member.id`，自动将创建者加入默认频道；创建者可在自有项目直接建频道与增删成员（不能带 `pregrants`），但不可开启 `auto_run`、不可自批（`approval.decide`）或自授工具权限（`rule.grant`）；`owner` 始终保留完整可见与控制权。
- **防提权硬门禁**：
  - `messages`、`agent_turns`、`agent_sleep` 全链路因果透传 `triggered_by`（含 `main -> outbox.send -> worker` 与休眠恢复）；运行器批量领取与 `inbox.read` 动态吸收严禁将 `member` 消息与 `owner`、无主消息或其他 `member` 混批，防止借助 `owner` 或 `worker` 绕过权限门禁；所有 `/ws` 广播（消息、审批、记录、画布、资源、频道变更等）按调用者角色与频道成员身份逐帧过滤。

## 8. Agent 运行

- Agent 由宿主 CLI 或 daemon 原生工具循环驱动（第 6.7 节），业务工具统一走 loopback `/mcp`。main 没有 desktop，不执行 `shell.*`、`fs.*`、`browser.*` 或 `artifact.save`。只有 daemon 管理容器。Docker 或镜像不可用时报错，不退回宿主执行。
- **工作台隔离**：每 worker 一个 desktop，首次使用创建并合并并发创建；重启按实例与数据库归属标签找回，不符则报错，不复用或自动删除。容器普通用户 UID/GID 1000，`--cap-drop ALL`、`no-new-privileges`，不传 daemon 环境变量、不挂宿主目录，进程数 512、内存 2 GiB、2 CPU。`images/desktop/Dockerfile`（Debian slim，无浏览器）用 `pnpm desktop-image` 构建 `octopus-desktop:1`，已有容器沿用旧镜像直到回收。不持有 AI Key、业务凭证或 Agent 令牌。
- **卷与回收**：实例专属 `octopus-workspaces-<instanceTag>` 卷挂 worker 独立可写子目录到 `/home/desktop/workspace`（`0700`），项目级 `.shared/<projectKey>` 只读挂在 `/home/desktop/shared`（`0755`）。`/home/desktop` 仍是 shell 起点。容器用 `octopus.desktop`、`octopus.desktop.id` 和 `octopus.desktop.database` 校验实例、worker 和数据库归属；挂载不匹配先导出成果再回收。回收删除容器、工作区与 Git 元数据；项目删除另回收共享卷。可信 `pnpm admin desktop-rm <id>` 不打开数据库，能清本机遗留容器。`desktop.health` 只读，`restart` 清缓存和 fsBridge，`recycle` 拒绝有在途轮次的 worker。成果用 `git.push` 或 `artifact.save` 保留。
- **shell**：`docker exec` 以默认用户执行，stdin 传命令，子 shell 与外层运行标记隔离；通过随机标记回传退出码和最近工作目录，不保留变量。会话仅在内存中、默认空闲 12 小时回收，容器变化时旧会话不可续；空闲回收或 `shell.close` 不删 desktop。命令最多 600 秒，输出超 20 KiB 时保留首尾及省略提示，总量仍受限。
- **结束命令**：继承 `OCTOPUS_RUN` 的进程在超时、关闭连接、轮次收尾时按容器内 `/proc` 标记终止（每 500ms 重试，客户端退出后再确认）；退出或断连不等于进程结束。10 秒内无法确认清理、客户端断开或缺失终态时返回 `uncertain`，不重放。清空环境的后代不能定位，留待 desktop 回收；正常完成的后台进程不受影响。崩溃后首次使用按 `/dev/shm` 遗留标记清理。
- **文件与产物**：`fs.*` / `artifact.save` 经默认用户访问普通文件，路径须为主目录下相对路径，禁止 `..` 和符号链接，输入不进进程参数。`fs.read` 单次 128 KiB，限 UTF-8 文本，转义后约 47,000 字符并返回 `next_offset`；`fs.list` 按名排序、只列一层并受同一预算。`fs.write/delete` 中断或 30 秒超时记 `uncertain`，写入直接覆盖，`fs.patch` 才按精确文本块原子替换。只读内容仅进 `replay`。`artifact.save` 保存普通文件（读取前后均限 512 KiB），数据由 daemon 取回，不经过模型；状态目录 `artifacts/`（`0700`）下随机文件（`0600`），索引在 `artifacts` 表，引用 `artifact:<名称>/<16 位十六进制>`。
- **浏览器**：`browser.*` 仅 worker，`browsers.*` 仅 user。按引擎名选 `host`，页面归打开者；PNG 截图经桥返回 daemon（≤ 8 MiB）直接存为本项目产物。敏感登录用原生 VNC，不把密码作为记入执行参数的 `browser.type`。发出后超时（单操作 60 秒、导航 30 秒）、断线或不完整结果记 `uncertain`，不重放；明确错误返回脱敏原因。容器见第 8.5 节。
### 8.1 自我改进项目

- Octopus 自身是内部项目 octopus（`kind: internal`，第 1.1 节），初始化时创建，照常有 main、worker，不新增角色，权限规则和其他项目一样；只有它能用宿主权限，自动执行默认打开（第 7 节）。
- 重启或回收 desktop 按第 7 节：main 只能请求，没有规则时由用户在确认卡片上选择（自动执行下也一样），选过“同意项目内”或“始终同意”后不再询问，由 daemon 执行。Agent 重启或回收自己所在链路正在用的容器、重启 daemon，直接拒绝，不出卡片。
- 升级 Octopus 本身时，main 只产出发布包或 PR，由用户确认后，等当前链路结束，再由 daemon 切换。

### 8.2 宿主 CLI 和一轮运行

宿主 CLI 按实例、Agent 和提供商分配权限为 `0700` 的私有目录，含空 `cwd`、会话映射和轮次目录；临时配置、令牌文件为 `0600`，轮末清理。官方登录沿用宿主 HOME 与凭证存储；Anthropic 兼容 API Key 模式使用独立 `CLAUDE_CONFIG_DIR`、私有 HOME 和最小环境，不继承官方认证或代理覆盖。真实密钥留在 daemon，代理不可用即失败。验收须在宿主已有登录态时确认模型请求只到代理，独立目录本身不证明 Keychain 隔离。

- CLI 工具经 `http://127.0.0.1:<实际端口>/mcp`，启动前预检；用当轮令牌认证，轮末吊销。JSON-RPC 支持 `initialize`、`ping`、`tools/list`、`tools/call`；通知 202，未知方法 -32601，GET 405，令牌无效 401。四个工具入口见第 4.2 节，错误用 `isError` 包装，工具文本限 48,000 字符。
- **OpenAI 兼容 API Key**：daemon 直接流式请求 `<base_url>/chat/completions`，不启动 CLI、不过代理、不跟随重定向。请求 `stream_options.include_usage` 遇明确不支持的 400 可省略重试；无用量不填假值。四个入口转为 `function`，按索引收齐工具调用、交共享命令管线执行并成对写入 `role: 'tool'` 结果；沿用当轮令牌、幂等、权限、审批和审计，不提供宿主工具。文本增量经现有流式帧推送，轮内累计输入和输出用量。暂停或人工停止时取消在途模型或工具，非只读未决操作记 `uncertain`；此运行时无轮数或轮次时限。
- 原生会话按 Agent、提供商、逻辑会话持久化完整消息组。仅在正常完成或安全暂停时写入；上下文超限按整轮移除最早历史，不切开工具对或截断当前轮。待审批或 sleep 时收齐本批结果再结束；下轮按原 `request_id` 与参数认领，不自动重放。失败只记录脱敏分类或 HTTP 状态。
- **唤醒**：信箱事务提交后通知 runner；启动及默认每 30 秒扫描 queued、claimed 与到期退避，补漏。退避按已存次数及上轮结束时间计算，重启保留。同一 Agent 同时一轮，其他 Agent 可并行，无全局并发上限；仅唤醒未停止、未暂停的 Agent，轮内积压轮末续跑。

**宿主 CLI 一轮的步骤**：

1. 在一个事务里优先选取已 claimed 的信件，余量按 ID 领取 queued 信件，每轮最多 20 封，并写一条 `agent_turns`（`message_ids`、`started_at`）。在启动本轮 CLI 之前提交，所以 daemon 中途崩溃后，启动时能按这条记录判定和续跑，不会重放副作用。没有消息就不跑。同一事务里先读 `agents.stopped_at`、`paused_report`，非空也不跑；自动续跑、退避后的重试和启动时的重跑都走这一步。
2. 解析模型和运行时，签发令牌，预检 loopback MCP，准备本轮配置并在该 Agent 的 `cwd` 启动子进程。`main` 强制禁用宿主 CLI 内置工具（仅保留 Octopus `/mcp`），`worker` 保持启用宿主 CLI 内置工具。Claude 提示走 stdin；Codex、agy 通过各自协议送出。
3. Claude 对每角色、每提供商保存会话 UUID，稳定工作目录下首轮用 `--session-id`，后续用 `--resume`。CLI 明确报告会话不存在时才重建映射，未确认的工具副作用仍按本节恢复规则核对。Codex、agy 保存各自返回的会话 ID。首次接入时建立宿主会话，Octopus 的消息、执行记录与产物继续保留，可经 cmd 补齐上下文。
4. 读取 Claude 退出码和结果 JSON，或 Codex、agy 的协议终态；作废令牌，清理本轮配置，在一个事务里更新 `agent_turns`、消息、失败计数和暂停状态，写系统通知。

**轮次提示、工具与结单**：

- 系统提示由角色职责和不可覆盖的公共规则组成，含可信地址/频道、工具、工作台、幂等及来源边界，不含凭据和令牌。轮次提示最后一行写实际的 `当前模型：<提供商 id>/<模型>`；main 可直接回答模型问题。每次新会话附按项目、频道、`grants`/`targets` 和应用开关裁剪的应用索引（UTF-8 ≤ 8 KiB），只写用途、命令前缀/数量、目标、安全白名单配置和自定义事件，不写密钥、请求头、代理、URL 或完整 schema。
- 普通频道（`source.kind !== 'peer'`）中，`main` 的常规最终正文按第 4.2.1 节暂态流式推送，成功后经内部标识脱敏自动落库（单一非空链路时写入 `chain_id`）；附件、显式 `reply_to`、交互块 `ui` 或多条独立消息用 `channel.post`（支持可选 `chain_id` 或按 `reply_to` / 本轮单一非空链路继承）。调用 `channel.post` 后只结算该次已发消息并重置当前流预览、抑制紧随其后的简短客套尾随文本或与已发内容重复的回显，不永久锁死本轮：若 `main` 随后继续调用非收尾工具（如派单、查询、执行应用命令）或产出明显全新的非重复长正文，则恢复实时流式推送并在轮末自动落库；工具边界清预览，空回复不落库。回复用户时不暴露内部 worker 地址、desktop ID、page_id，产物引用照原样。跨节点协作频道（`source.kind === 'peer'`）关闭时间线流式推送，由 `main` 通过 `peer.complete({result, attachments?})` 显式结单回传（未调用 `peer.complete`、未派发任务且未 `agent.sleep` 时，若唯一对应活动 `peer_run_id` 则以脱敏最终正文兜底结单，见第 6.8 节）。
- `main` 先用 `project.get({summary: true})` 找本频道可复用的未停、未暂停且授权足够的 worker，否则用 `worker.spawn` 派生；独立只读查询可并发。联网搜索、生图以及命令/代码/文件/浏览器执行均派给 `worker`。调度经 `worker.*`、`outbox.send`、`agent.sleep`，计划经 `schedule.*`。`worker` 在自己的 desktop 经 `fs.*` / `shell.*` 或自身宿主能力执行，成果（含生成的图片与文件）经 `git.push` 或 `artifact.save` 持久化，结果与产物引用用 `outbox.send` 交回 `main`，由 `main` 经 `channel.post` 作为附件发到频道。
- 领信、内联及回读见第 5 节；提示元数据含 `id/from/kind/chain_id/created_at/attachments_count`，事件另有 `event_type/event_object/timeline`，暂停带原因码。`inbox.read` 的 `ids` 为 1–100 个不同正整数，按 MCP 返回预算分出 `remaining_ids`，单封过大截断正文并保留附件。轮内不暴露 `inbox.claim`，`inbox.ack` 只确认本轮信件，轮外仅可确认自己的已领或已结单信件。手工领取可回收过期的领取，运行中不回收。
- 单链路轮次 `outbox.send` 可省略 `chain_id`，多链路必填且须属本轮，无链路时可新建；不能靠漏填绕过 worker 上限或来源标记。
- **结单与推进分离**：`inbox.ack` 只结指定信件，`outbox.send` 只结当时已读信件。`main` 的 `channel.post`、正式自动回帖、`peer.complete`（含协作频道安全文本兜底）或 `agent.sleep` 也可结单；`main` 派活、`worker` 执行与有结果的只读工具只推进，不误结单。`inbox.read/claim`、`discover/describe`、工具错误、无实际恢复的 `agent.resume` 与重复确认不计推进。轮内新邮件在成功 MCP 响应末尾提示，`inbox.read` 可将其加入本轮已领、链路与待结单集合。

**时限与错误**：宿主 CLI 单轮最多 30 分钟；Codex app-server / Agy ACP 控制帧单项 60 秒（不含等待整轮的 `session/prompt`），连续 15 分钟无输出即静默超时。Claude 不用静默时限。超时先撤令牌再停进程；不覆盖人工中断。审批无独立时限；Codex MCP 工具等待上限 660 秒。轮次、链路总轮数和跳数不限。

- 正常结束要求宿主协议终态成功且已收到 `tools/list`。Claude 须退出 0 且结果 JSON 的 `is_error: false`、`terminal_reason: 'completed'`，不能只看 `subtype`。转交首个 `tools/call` 前持久化 `first_call_at`，普通文本不算工具副作用。
- 从终态和代理关联的脱敏失败原因识别错误，不回显 stderr。`no_model`、`model_unrecognized`、`auth_required`、`auth_expired`、`quota_exceeded` 立即暂停；`proxy_unreachable`（含连接拒绝、DNS 不可达、上游建连超时等）采用快速退避 5、15 秒（最多重试两次、第 3 次失败即在普通与自动执行项目均暂停并提示，且上游建连/首响应头默认限时 30 秒，避免长时间无反馈挂起）；`rate_limited`、`start_failed` 按 30、120、600、600 秒退避，默认用尽暂停（自动执行项目保留限流持续退避）；首次工具调用后的普通中断可立即续跑一次，再次中断暂停。人工暂停原因 `manual`，急停 `emergency_stop`。

| 情况 | 怎么判定 | 消息 | 接下来 |
| --- | --- | --- | --- |
| 正常结束且已处理 | 有有效动作，或该轮没有待结单信件 | 本轮 `message_ids` 记 done | 清零失败计数，接续积压 |
| 正常结束但未处理 | 没有有效动作，仍有 claimed 信件 | 保持 claimed | 提醒并补跑一次，再次未处理以 `unhandled_turn` 暂停 |
| 首次工具调用前失败 | `first_call_at` 为空 | 保持 claimed | 不记 `uncertain`。按失败类别立即暂停或退避重试（最多四次），退避期间新消息不提前唤醒 |
| 首次工具调用后失败 | `first_call_at` 非空 | 保持 claimed | 在途非只读 cmd 记 `uncertain`，失败计数加 1，按失败类别立即暂停、退避重试或立即续跑一次，续跑前核对结果不明的调用 |

- 自动执行项目的长跑例外：有真实推进且仍有未结信件时立即续跑并清零失败、退避和未处理计数；有工具但无真实推进时退避至最高档后持续重试，不紧循环。连续三轮无工具且无有效正文才以 `unhandled_turn` 暂停。暂态故障和非超时崩溃继续退避，确定性错误仍立即暂停；30 分钟总超时、15 分钟静默超时作无惩罚切轮。worker 先经 `shell.killRunning` 清理，失败记 `sweep_failed_at` 并暂停。Claude 的 `stream-json` 首个非错误会话 ID 即持久化，续接失败且明确会话不存在时仅重建一次。
- **停止优先**：`worker.stop` / `agent.interrupt` 先事务提交 `stopped_at` 或暂停标记，再吊销令牌并停本轮进程组；统一收尾只更新未结束的 `agent_turns`。即使期间崩溃，重启也按 `stopped` 收尾，不自动唤醒、计失败或重发通知。暂停保留收件，停止的消息规则见下文。
- **在途处理**：执行中的非只读记 `uncertain` 且结束相关 shell，晚到结果不得覆盖；中断的只读可自然结束，重启遗留的只读记失败。等待审批随中断失效，已脱离令牌等待或跨重启保留的请求按第 7 节处理。`/mcp` 收完请求体后、进入处理器前与实际副作用前复检令牌和停止状态（如 desktop 创建完成后、执行命令、取产物或发浏览器请求前）。实际在途 promise 独立于记录状态，收尾等它退出。续跑提示列出结果不明的 cmd、参数、`request_id`，先查 `history.search/get`，不重放。
- **恢复**：`agent.resume({report?, channel?, address?})` 恰选一项；`report` 匹配 `paused_report`，非系统通知返回 400。user 可恢复选定范围；main 仅能恢复本频道未停止、非人工、非急停锁且非确定性错误暂停的 worker，并在事务内复查本身未暂停、请求未中止。先扫残留命令，范围内任一清理失败时保持所有暂停；未收尾的轮次不恢复，返回 `{resumed, waiting}`，重复请求无副作用。恢复清暂停字段、急停锁、重试和未处理计数，续接会话；频道终止也清失败计数。`agent.list/get` 和 `/ws` 的 `agent` 帧返回角色、`paused_report/pause_code/pause_message`，退避未到期时 `retry_at` 为 ISO 时间，否则为 `null`。
- **崩溃恢复**：退出撤令牌并结束轮次，未收尾留到启动。启动只回收按实例和进程组、启动时间、命令指纹核实的 CLI 进程及临时文件，不保留命令原文。worker 遗留轮次先按运行标记清理 desktop；无法确认清理时持久暂停为 `sweep_failed`，恢复时再清，成功才清标记。未停止且 `first_call_at` 为空的遗留轮次直接重跑，不计尝试。失败保留 claimed 消息，待下一轮接续。

**角色配置与模型池**：

- 按字段继承 `频道 → 项目 → 系统`；职责另有内置值。字段缺失才继承，显式设置失效不回退。公开规则和可信身份由代码拼入系统提示，配置请求不可覆盖。`main` 使用单个模型，每轮重新解析；`worker` 按频道的 `models` 池派生，过滤禁用、失效、能力不兼容和额度冷却项，唯一候选可省略 `model`，多个时必须显式选择。`describe worker.spawn/update` 返回可选 `models: [{ref, provider: {id, name}, capabilities: ('web_search' | 'image_generation')[]}]` 及唯一候选的 `default_model`，供 `main` 按声明能力结构化选择 `worker`。已派生 worker 使用保存的 `agents.model`，不随角色配置改；手动换模型见下文。
- 模型引用按第一个 `/` 拆为 `<提供商 id>/<模型>`，写入时必须存在于提供商清单且未禁用。`model_capabilities[model]` 结构化声明 `{ agent?: boolean, web_search?: boolean, image_generation?: boolean }`（至少包含一项布尔能力，向后兼容仅含 `agent` 的旧记录）：`agent: false` 禁止在角色、CLI、runner 或派生中使用，`true` 只是声明，视图中缺省公开为 `agent: null`（未知，可运行但未验证），不按模型名推断；`web_search` 与 `image_generation` 仅在显式配置或宿主机 CLI 探测核实后在视图中返回布尔值（宿主自动探测结果独立存 `detected_capabilities`，与管理员手动覆盖 `model_capabilities` 分离），仅值为 `true` 时在 `worker.spawn/update` 的 `capabilities` 中向 `main` 公开。各宿主运行器对 `worker` 轮次（`disableBuiltinTools: false`）的执行边界如下：Codex 双向强制 `web_search`（`'live'` / `'disabled'`）与 `image_generation`（`features.image_generation`）；Claude 在 `web_search: false` 时通过 `--disallowedTools WebSearch,WebFetch` 禁用内置联网工具（`image_generation` 无宿主按轮开关，仅作派生选择声明）；Antigravity（agy）与第三方 OpenAI 兼容提供商的 `web_search`/`image_generation` 仅作派生选择声明（无宿主按轮开关）；所有宿主的 `main` 轮次一律强制 `disableBuiltinTools: true` 关闭全部内置工具。已存引用后来消失、禁用或不兼容，保留配置、提示修正，不改选提供商默认模型；未检查提供商不等于引用失效。无法解析模型不启动轮次，`main` 暂停，派生失败不登记 worker。探测与提供商编辑见第 6.7.1 节。
- `effort` 为 `low | medium | high | max`，按相同层级逐轮读取，系统未设时用运行器默认。职责和公共系统提示只对新 CLI 会话生效，配置保存不重置、不打断现有会话；`agent.list/get` 展示 `main` 的下轮模型与 `worker` 已登记模型，不冒充实时运行值。
- 状态目录的 `agent-models.json` 保存系统模型，`agent-prompts.json` 保存显式职责，`project-agent-config.json` 的 `projects` / `channels` 保存各层覆盖（均 `0600`，由 repository 校验读写）。旧版 JSON 配置中残留的 `"chat"` 键（含 `effort.chat`）在读取时自动剥离并在下次写入时落为双角色格式。worker 保存 `models[]`，兼容已有单值读法。持久配置不写 `null`，移除覆盖时清空对象也移除。`pnpm provider agent-model <角色> <引用>` 沿用这套配置，worker 设为单项列表。文件损坏报错，不视为未配置。

| user 专用命令 | 输入与返回 |
| --- | --- |
| `role.get` | `{ project?, channel? }` → `RoleConfigView` |
| `role.update` | `{ project?, channel?, role, model?, models?, prompt?, effort? }` → 保存后的 `RoleConfigView`；模型字段、职责、强度至少提供一项 |

- `role` 为 `main | worker`，`main` 只收 `model`，`worker` 只收 `models`（整组替换，非空且不重复）。`prompt` 保存非空白正文，显式 `null` 表示清除该层字段，省略不改。`project` 省略时为系统范围，`channel` 必须属于所传项目。输入拒绝未知字段，先验证全部字段再写；不存在、无权或非法字段按第 4.2.1 节处理。Agent 不可发现或执行。
- `RoleConfigView = { project, channel, roles, public_rules }`，`roles` 中各角色有 `model`（worker 为 `models`）、`prompt`、`effort`；各字段返回 `configured/effective/source`。来源为 `channel/project/system`，无值为 `null`，职责另有 `builtin` 来源和内置正文。模型字段 `error` 为 `MODEL_NOT_CONFIGURED`、`MODEL_REFERENCE_INVALID`、`MODEL_CAPABILITY_INCOMPATIBLE`、`MODEL_DISABLED` 或 `null`；错误时保留原引用和来源。worker 有 `invalid` 列出不可用项和原因。禁用校验不依赖模型仍出现在探测清单里。
- `project.create.roles` 可附同形的角色字段，不可重复角色；项目、默认频道和覆盖一起成功或撤销，覆盖文件在事务末写入，库提交失败时恢复。`role.*` 与新建项目的角色参数从执行开始只公开范围、角色和字段名；`role.*` 的结果和错误也只保留摘要。完整职责、参数及私有结果仅用于原调用或幂等回放，`request_id` 按完整参数判冲突。项目级角色变更只归属该项目，系统设置和新建项目记录不归业务项目。

**worker 生命周期**：

- `worker.spawn({grants, targets?, model?, task?, sleep_minutes?})` 仅本频道 main，返回 `{address, model, grants, targets, message_id?, chain_id?, sleep_until?}`。`wN` 按频道已用最大编号递增，不复用。`task` 在同事务内经 outbox 派首信并结单，`sleep_minutes` 可在派单后挂起 main。授予按第 7 节；`shell`、`fs` 隐含 `local`，`artifact.save` 等不需额外授予。仅含 `*`、`shell` 或 `fs` 才异步预热 desktop，前后检查停止标记。每频道活动 worker ≤ 5，同一 `chain_id` 参与收发的未停止 worker ≤ 5，超限不写消息、不停链。
- `worker.update({address, model?, grants?, targets?})` 为 `internal`，供 user 或本频道 main；至少改一项，返回 `{address, model, grants, targets, resumed}`。仅未停止的 worker，main 跨频道返回 403。模型按可用池校验，换模型重置会话 ID；修改授权沿用派生校验并按需预热。成功换掉导致 `no_model` 暂停的模型时清暂停与失败/重试字段、推送状态，有待办信再唤醒，保留工作区。
- `worker.stop({address})` 供 user 或本频道 main。事务先写 `stopped_at`、结单 queued/claimed 消息、使无法再认领的审批失效；仅 user 停止投系统通知。提交后撤令牌，拒绝新调用，结束轮次和 shell。等实际在途调用退出（最多 200 秒，超时不删 desktop），再关闭 worker 名下浏览器页面并回收 desktop 和宿主工作目录。后续失败说明剩余步骤，重调只续清理；全清后幂等成功。三条命令复用审计，user 的更新和停止按目标 worker 频道归属。main 按需管理 worker，不自动回收。
- `agents` 持久化身份、频道、会话、模型、授权、停止、暂停、失败/退避与遗留清理状态。`agent_turns` 记录 `id/address/message_ids/started_at/provider_id/model/effort/ready_at/first_delta_at/first_call_at/finished_at/outcome/usage/error`，不存模型正文；所有角色均记录 `ready_at`（进程启动/会话续接完成发提示前）与 `first_delta_at`（首段非空文本增量，WebSocket 流帧仅限普通频道的 `main`），并在正常完成、`agent.sleep`、未处理、停止及失败/中断等全部轮末路径保留已观测到的 `usage`；链路由 `message_ids` 关联。`history.chain_stats({chain_id})` 只读统计 `turns/completed_turns/model_turns/input_tokens/output_tokens/duration_ms` 及按 Agent（`by_agent`）、按角色（`by_role`）与逐轮（`turn_details`，含 `provider_id/model/effort/ready_ms/first_delta_ms/first_call_ms/duration_ms/usage`）明细，缺失字段如实返回 `null`。长静默默认 30 秒推脱敏心跳，`agent.progress({summary})` 供 main/worker 上报进度。
- 门禁见第 8.3 节。假 CLI 覆盖消息和角色隔离、幂等、唤醒、超时与中断恢复；宿主 CLI 接假模型服务时另验证会话、取消、令牌失效与代理隔离。真实模型调用须事先得到用户授权。
#### 8.2.1 运行状态和暂停入口

没有自动限制，一轮里卡住或打转、main 和 worker 来回不停时，只有用户能打断，所以给一个手动入口；停掉 main，来回就断了。

- **显示**：频道状态栏常驻输入框上方，显示运行角色、指令、脱敏末行输出和耗时，等待时显示唤醒时间，暂停时显示角色和原因。`agent.list`、`agent.get` 返回 `running_since`，其变化由 `/ws` 推送，运行时长由页面计算。
- **第一层：暂停当前对话**。`agent.interrupt({channel, mode: 'main'})`（兼容旧别名 `'chat'`）即时暂停本频道运行中或等待唤醒的 `main`。省略 `mode` 沿用兼容行为，暂停正在运行或休眠的 Agent。后台 worker 继续独立运行，暂停原因记为 `manual`。
- **第二层：紧急急停**。`agent.interrupt({channel, mode: 'emergency'})` 一键即时中断本频道运行中的 `main`、所有 `worker` 及其在途命令，无需二次确认。命中的 Agent 进入可恢复暂停态，记为 `emergency_stop`。已暂停的 Agent 保留原原因。
- 两层都仅供 user。先持久化角色与原因的暂停通知及 `paused_report`，再中断本轮执行，由运行器统一收尾。保留会话、已领取消息、worker、desktop、浏览器和卷。仅处理命中 Agent 的调用，执行中结果不明的非只读命令记 `uncertain`，等待确认的请求失效。无匹配 Agent 时返回 `{running: false}`，重复点击不新增通知，频道不存在返回 400。
- **恢复**。状态栏调用 `agent.resume({channel})`，恢复频道内所有已暂停的 Agent。`agent.resume({report})` 仍可按暂停通知恢复。接续原会话并先核对结果不明的调用。时间线仅保留角色与原因的纯文本暂停通知。

#### 8.2.2 main 主动 sleep

- main 主动 sleep 就是挂起：结束当前轮，保留会话上下文；worker 照常运行。挂起期间不调用模型，也不占着运行进程等待。
- inbox 来任意新消息，或 sleep 到期，任一条件满足就唤醒；不按来源、类型设优先级。入睡时已有的未处理消息不能漏。
- 消息和到期同时发生只恢复一轮，消息全部保留；提前唤醒后，旧的到期不再触发。要继续等待，main 再 sleep。
- sleep 的到期时间和状态持久保存，重启后到期的恢复、未到期的继续等待。
- sleep 不是手动停止或暂停。暂停当前对话（`agent.interrupt` 的 `main` 模式，兼容别名 `chat`）时，正在 sleep 的 main 也纳入同一条停止通知的持久暂停范围（写入 `paused_report`），即使它当时没有运行中的一轮。停止通知本身进入 main 的 inbox、sleep 到期，都不能恢复它，只能由用户恢复（第 8.2.1 节）。
- 独立的周期唤醒不由 sleep 扩展，规则、管理入口和授权待定。
- **可见**：`agent.list`、`agent.get` 返回 `sleep_until`：main 真正在 sleep 时为到期时间，否则为空。正在跑一轮（含调 `agent.sleep` 的那一轮还没收尾）、到期唤醒后还没成功收尾、已暂停或已停止时都为空；`worker` 恒为空。一轮结束时经 `/ws` 推的 `{type: 'agent', address, running_since}` 同时带上 `sleep_until`，界面据此显示“等待中 · 几点唤醒”，不轮询。

### 8.3 M1 门禁契约

- **入口与双模式**：正式门禁为 `node scripts/gate-m1.mjs --real-model --from claude-o|claude-d`（缺 `--real-model` 拒绝调用真实模型；正式来源 `claude-d`，调试用 `claude-o`）；回归测试 `node --test scripts/gate-m1.test.mjs` 以临时 PATH 假 `claude` 与假 Docker 覆盖同一脚本，跑真实 daemon、双角色调度与 loopback MCP（含 CLI 缺失、会话续接、超时、中断、失败与清理；假模式不代替正式 M1）。
- **端到端验收契约**：使用独立临时 `OCTOPUS_STATE_DIR`、SQLite 与实例标签启动 daemon，预置 `browser.new_page` 项目规则，发“打开 https://example.com 截一张图，把引用发给我”，总时限 10 分钟（单次 docker 调用 60 秒）。断言：
  1. 频道先收到确认，再收到带 `artifact` 引用的结论，且 `artifact.get` 为合法可解码 PNG；
  2. 同一 `chain_id` 贯穿 `main` → `worker`，截图引用由同一 `worker` 打开目标页并截图产出；
  3. 链路上无 Agent 暂停、无 `uncertain`，已停止的 worker 其 CLI、desktop 与宿主机工作目录已回收。
- **观测与必清理**：daemon 开启 `OCTOPUS_MCP_TRACE=1` 输出脱敏 `mcp-call` 元数据，结束时汇总 `agent_turns` 回合/token 与调用清单；无论成败、超时或 Ctrl-C，均强杀本次进程组、清理本次容器/卷及临时目录并复核，无法确认清理则门禁失败。

### 8.4 跨节点集成验证

旧版 `scripts/gate-m3.mjs`（针对已退役的 `node.execute` / `node.status` 工具镜像与假 Docker 容器）已随 Batch 4B 收口移除。当前 `peer` 单轨的跨节点双机/双实例验证由 `apps/daemon/src/peer.test.ts` 覆盖（含入站开关、令牌撤销/缩权、双向 WSS 与 HTTP 兜底、`local` / `delegate` / `auto` 三态审批、制品流式反代与 1 跳事件同步），随 `npm test` 一起执行。

### 8.5 全局浏览器：容器引擎与生命周期

「设置 → 应用 → 内置 → browser」管理各引擎的持久化实例。

- **引擎注册表**：仅支持 `container:chrome`（`images/browser-chrome/` → `octopus-browser-chrome:3`）和 `container:firefox`（`images/browser-firefox/` → `octopus-browser-firefox:2`）。沿用容器加固参数 `--read-only --cap-drop ALL --security-opt no-new-privileges --shm-size 1g --memory 2g --pids-limit 512`，容器 Chromium 使用 `--no-sandbox`。
- **容器协议边界**：两个镜像均使用 `Xvfb -nolisten tcp -auth /run/octopus/Xauthority`（禁用 `-ac`）、提供原生弹窗标题栏及关闭按钮的 Openbox 和 `x11vnc -rfbport 0 -rfbportv6 -1 -unixsock /run/octopus/vnc.sock -auth /run/octopus/Xauthority`。X11 授权使用随机 128 位 `FamilyWild` `MIT-MAGIC-COOKIE-1`，文件只存于私有 tmpfs，权限 `0600`。daemon 严格通过 `docker exec -i` 的 stdio 与 `bridge.mjs` 通信，代理 RPC 和 VNC。前端通过同源 `/browser/vnc/<vnc_id>` 二进制 WebSocket 接入内置 noVNC，经同源检查和会话 Cookie 鉴权。
  - 浏览器容器使用 `--service`，网络命名空间独立，向宿主发布零端口，与宿主 CLI 分开运行。Chrome 使用 `--remote-debugging-pipe`，零 TCP 监听。Firefox 上游无管道模式，仅在 `--service` 下运行 `firefox-esr -no-remote -profile /home/browser/profile --marionette`，Marionette 严格绑定容器内 `127.0.0.1`，宿主 CLI 无法直接访问。
- **持久化浏览器与扩展能力**：每个已启用引擎提供一个内置实例 `chrome` 或 `firefox`（目标 ID `browser:chrome` / `browser:firefox`），Docker 命名卷保存登录态；清空时停容器并用 `--network none` 临时容器清空；升级镜像时移除旧容器并沿用原卷。除基础 `new_page`/`screenshot`/`click`/`type`/`close` 外，支持 `browser.snapshot`（无障碍树快照，`risk: 'read'`）、`browser.scroll`（`risk: 'recoverable'`）、`browser.wait_for`（`risk: 'read'`）、`browser.press`（`risk: 'external'`）与 `browser.navigate`（`reload`/`back`/`forward`，`risk: 'external'`）。应用配置支持 `allow_domains` / `deny_domains`（含 `*.example.com`，黑名单优先），`browser.new_page` 强制校验 `http:`/`https:` 与黑白名单；项目开启 `auto_run` 时，命中非空 `allow_domains` 白名单的只读 `browser.new_page` 允许自动放行，其余页面写入/交互及非白名单开页仍须确认。
  - Agent 通过 `browser.new_page` 申请使用，按第 7 节的 `external` 流程确认，原因是「使用浏览器（含已保存的登录态）」。除上文非空白名单开页例外，使用持久化浏览器的写入和交互不受 `auto_run` 放行。待确认卡片的「查看画面」打开所属频道的浏览器页签，无所属频道时打开全局浮层。用户可同意本次（`once`）、同意本项目（`project`）、同意所有项目（`all`）或拒绝（`reject`）。`project` / `all` 保存到 `rules` 表，可在「规则」页撤销。确认通过前不因该请求启动容器，通过后 worker 只能操作自己打开的 `page_id`，不能操作用户标签页。
- **空闲回收**：Chrome 和 Firefox 独立计时。启动、接管已运行容器、操作页面后至少保留 60 分钟。操作执行中或有人连接 noVNC 时持续算作使用，最后一次操作结束或最后一人断开后再计时。查询列表不续期。到期移除服务容器和页面，保留登录态卷，下次按需启动。daemon 退出时取消计时，重启后重新接管。
  - 已获浏览器授权的 worker 可调用 `browser.renew({ host, minutes? })`（`recoverable`）。`minutes` 为 1 到 180 的整数，默认 60。从当前时间算起，只延长已有期限。返回 `{ ok: true, running, expires_at, remaining_sec }`。停止时不启动，返回 `running: false`、`expires_at: null`、`remaining_sec: 0`。
- **引擎命令**（仅 user）：
  - `browsers.engines` 仅返回两项，每项为 `{ id, kind: 'container', browser, label, target, supported: true, installed, enabled, status, install? }`。`browser` 是 `chrome` 或 `firefox`，`target` 是镜像标签。`status` 为 `'ready' | 'not_installed' | 'installing' | 'disabled' | 'unavailable'`，Docker daemon 不可达时为 `unavailable`。安装中或失败时附 `install: { state: 'running' | 'failed', step: number, total: number, percent: number, message: string, error?: string }`。
  - `browsers.engine_install({ id })` 为容器引擎异步启动 `docker build --progress=plain`，已有任务时加入同一任务。立即返回 `status: 'installing'`、`install.state: 'running'` 的引擎对象。构建进度经 `/ws` 推送 `{ type: 'browser.engine', engine }`；成功自动设置 `enabled: true`，失败设置 `install.state: 'failed'` 并保持 `enabled: false`。安装期间刷新页面时先从 `browsers.engines` 恢复进度，再接收实时事件。
  - `browsers.engine_update({ id, enabled })` 启停已安装的引擎。停用时隐藏该引擎的目标，停止该引擎的容器，并使待确认请求失效。容器的命名卷保留，重新启用可继续使用原登录态。
- 「+」按启用引擎打开频道右侧工具画布，可停靠或脱出为无遮罩悬浮窗。频道悬浮窗可从标题栏拖回右侧停靠。画布显示实时浏览器，打开时自动启动；关闭页签、抽屉或切频道只断开 noVNC。启停和清空登录态在「设置 → 服务 → 浏览器」管理。交互见 `ui.md` 第 4.2 节。
- **浏览器画面命令**（仅 user）：
  - `browsers.list({})` 返回 `{ apps }`。每个已启用且就绪的引擎对应一项 `{ name, label, engine, vnc_id, pages, status, expires_at }`，其中 `vnc_id` 为 `svc:<name>`，列表状态为 `running` 或 `stopped`。`expires_at` 为预计回收时间（UTC ISO 8601），停止时为 `null`。`pages` 包含普通标签页和原生弹窗，每项含 `page_id`、`title`、`url` 和 `active`。停止或查询失败时返回空列表，回环地址隐藏标题、查询串和片段。
  - `browsers.activate_page({ target, page_id })` 将页面切到前景，返回 `{ activated: true }`。`browsers.close_page({ target, page_id })` 关闭页面，返回 `{ closed: true }`，同时清除 worker 的页面归属。`target` 为 `chrome` 或 `firefox`，`page_id` 来自 `browsers.list`。仅操作已运行的实例，不自动启动。Chrome 使用 CDP，Firefox 使用 Marionette。关闭最后一个页面前先创建空白页，保持浏览器进程运行。
  - `browsers.start({ name })`、`browsers.stop({ name })`、`browsers.clear_profile({ name })` 返回同形实例。清空登录态后实例停止。WebSocket 入口为 `/browser/vnc/svc:<name>`。

### 8.6 全局技能库、项目启用与轻量修订（一期）

Octopus 采用「**全局技能库统一安装 + 项目级按需启用 + 轻量修订记录**」模型，确保宿主机官方 CLI 与第三方 API 密钥模型在同一项目下看到一致且受项目边界约束的技能集合，避免宿主机私有技能越权外泄。

- **存储模型（SQLite）**：
  - `skills`：`id`（主标识）、`slug`（唯一短标识）、`name`、`description`、`source_kind`（`'manual' | 'host_import'`）、`source_ref`（仅存脱敏短标识如 `claude:<slug>`，不存宿主机绝对路径）、`active_revision`、`created_by`、`created_at`、`updated_by`、`updated_at`。
  - `skill_revisions`：主键 `(skill_id, revision)`，记录 `name`、`description`、`body`、`note`、`updated_by`、`updated_at`。新建记为 `v1`，每次编辑或覆盖导入递增修订号并设为 `active_revision`；支持通过 `skill.activate` 将任意历史修订切换为全局生效版本；超出 50 条的非生效历史修订在事务内按最早顺序自动裁剪，生效版本永不删除。
  - `project_skills`：主键 `(project, skill_id)`，记录 `enabled_by`、`enabled_at`（**不设项目级版本锁定字段**，全局生效版本对所有已启用项目统一生效，避免版本漂移）。删除技能或项目时级联清理 `project_skills`。
  - 所有技能及项目启用变更均调用 `bumpConfig()` 推进配置版本，并通过 `/ws` 推送 `skills.updated`（仅 owner）与 `project.skills_updated`（owner 及该项目可见成员）。
- **命令与权限边界**：
  - 仅 owner：`skill.list`、`skill.get`、`skill.create`、`skill.update`、`skill.activate`、`skill.delete`、`skill.scan_host`、`skill.import_host`、`project.skills_set`。
  - 登录用户（项目可见成员）：`project.skills_list({ project })`。owner 返回全局技能列表及本项目启用状态；非 owner 仅返回本项目已启用技能的只读摘要，不暴露全局未启用技能。
  - Agent（`main` 与 `worker`，`grantable: false`）：`skill.read({ id })` 仅允许读取调用者所属项目**已启用**技能的当前生效修订正文；未启用或不存在时拒绝（`FORBIDDEN` / `NOT_FOUND`）；正文按 `MCP_MAX_TEXT = 48_000` 约束裁剪至安全长度并附带截断标记。
  - 安全守卫：`READ_ONLY` 包含 `skill.list`、`skill.get`、`skill.scan_host`、`project.skills_list`、`skill.read`；`MEMBER_DIRECT_CMDS` 包含 `skill.read`；`FORBIDDEN_GRANT_WILDCARD_APPS` 包含 `skill`。
- **宿主机技能安全扫描与导入**：
  - `skill.scan_host` 与 `skill.import_host` 仅允许枚举固定 4 个宿主机根目录：`claude`（`~/.claude/skills`）、`codex`（`~/.codex/skills`）、`agents`（`~/.agents/skills`）、`agy`（`~/.gemini/antigravity/skills`），严禁接收客户端任意路径。
  - 逐项使用 `realpathSync` 校验：目标须为目录、文件须为普通文件且基名为 `SKILL.md`、真实路径不得落入禁区目录（`stateDir()`/`~/.octopus`、`~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.config/skill-secrets`、`~/.baa`、`/etc`、`/var`）；读取前校验 `stat.size <= 64 KiB`、拒绝包含 NUL 字节的二进制内容，并按 `realpath` 去重。
  - 导入解析标准 YAML frontmatter（`name`、`description`）与正文，冲突时默认 `skip` 或按显式 `overwrite` 生成新修订；`source_ref` 仅记录 `<root>:<slug>`。
- **渐进式提示注入与宿主 CLI 隐式技能抑制**：
  - `prompt-context.ts` 的 `buildSkillIndex(store, project)` 在 4 KiB 预算内为 `main` 和 `worker` 的系统提示注入当前项目已启用技能的紧凑索引（`id`、`name`、单行摘要、`v<active_revision>`），并引导 Agent 按需调用 `skill.read({ "id": "<id>" })` 读取正文，不把全部正文塞入首轮提示。
  - 在严守官方 CLI 宿主机 OAuth 登录红线的前提下，抑制宿主机全局技能的隐式加载：Claude CLI 启动参数增加 `--disable-slash-commands` 与 `--system-prompt-snapshot off`（沿用宿主机 OAuth `HOME`）；Agy CLI `acp` 启动参数增加 `--include-default-customizations=false`；Codex CLI 启动前按需探测一次 `codex features list`（结果缓存），仅在支持 `skip_host_skill_discovery` 时追加 `--enable skip_host_skill_discovery`。

## 9. 一次完整流程

用户在频道提出请求并直达 `main`；`main` 按需直接回复，或按权限复用/派生 `worker`，daemon 审批、执行并记录，结果经 `main` 回到用户。`chain_id` 贯穿执行链，回复以消息引用关联，不另建任务实体。见[架构 · 关键流程](architecture.md#关键流程)。
## 10. 动态脚本

动态脚本是目标，不在 daemon 进程内执行。服务端脚本在程序容器内注册 cmd，浏览器脚本用于目标页操作，界面脚本在 iframe 或 Web Worker 沙盒内执行，不读取主界面登录态。更新按第 4.3 节通知 Agent，不重启对话；故障限于脚本所属容器或沙盒。`ui.show` 仅展示内容，不授予权限。

## 11. 技术栈

- TypeScript，Node 24，pnpm workspace。
- zod：同时用于参数校验和 describe 输出（`z.toJSONSchema`）。
- 存储：Node 自带的 `node:sqlite`，单文件。
- 容器：调用 `docker` CLI，不引入 Docker SDK。
- bootloader 只用 Node 内置模块，零依赖，控制在两三百行。
- 界面：`apps/web`，按 [ui.md](ui.md) 实现，纯 vanilla JS + CSS、无框架、无构建步骤，是唯一前端源码。

## 12. 不做

不做程序市场或管理平台、集群调度、标准业务接口、独立任务/协作状态机、数据库凭证类型、全局成本报表、首装必依赖 baa-conductor、OpenAPI 导入器、节点专属 Agent、模块级自举入口、事件心跳或自动发布消息正文事件。授权仍走第 7 节；沙盒的细粒度授权是第 5 节的专用协议。
