# Octopus 架构

本文说明进程与容器的信任边界、主要数据流和关键流程。完整功能与协议以 [设计文档](design.md) 为准，进度见 [路线图](roadmap.md)。

## 系统总览

`daemon` 是唯一可信控制面。它在同一端口提供 Web 界面和 API，管理身份、权限、审批、执行记录、信箱与事件总线，并创建和回收 Agent 会话与容器。

项目与频道组织协作，`main` 负责用户对话、计划与统筹调度，`worker` 负责隔离执行；信箱传递消息，事件总线连接系统与外部事件，连接器声明能力、应用配置目标、凭证只存认证信息，`peer` 复用应用模型。详见 [概念与规则](design.md#1-概念)。

```mermaid
flowchart LR
  user["用户 / apps/web"]
  boot["bootloader"]
  daemon["daemon<br/>命令路由、鉴权、审批、信箱与事件<br/>持有业务凭证与第三方 AI 密钥"]
  ai["AI 提供商"]
  agent["宿主机官方 CLI<br/>main / worker 独立会话"]
  desktop["desktop 容器<br/>每个 worker 独立工作区"]
  browser["browser 容器<br/>每个启用的浏览器引擎独立运行"]
  connector["外部连接器服务<br/>OpenAPI / MCP Streamable HTTP"]
  remote["其他 Octopus 节点"]
  net["外部网络"]

  boot -->|拉起| daemon
  user <-->|命令、审批与实时更新| daemon
  agent <-->|本机 MCP 与信箱| daemon
  agent <-->|官方 CLI 原生直连| ai
  daemon <-->|第三方模型 API| ai
  daemon <-->|shell / fs| desktop
  daemon <-->|浏览器 RPC 与画面代理| browser
  daemon <-->|OpenAPI / MCP| connector
  daemon <-->|peer WebSocket 与 HTTP 兜底| remote
  daemon -->|内置 fetch| net
  desktop --> net
  browser --> net
```

用户与 Agent 复用命令管线，但身份和来源由 daemon 认证，不接受调用参数自报。

- Web 界面以 `user` 身份调用命令，并经 `/ws` 接收更新。
- 宿主 Agent 经回环 MCP 使用 Octopus 工具。每轮绑定新的 `/mcp` 令牌，轮末吊销。
- 用户触发的确定性操作由服务端先执行并写入状态，再投递结构化事件。审批和审计都留在 daemon，不依赖 Agent 转述。

## 核心与运行隔离边界

| 位置 | 运行内容 | 信任边界 |
| --- | --- | --- |
| 宿主机 · daemon 进程 | Web/API、命令管线、存储与生命周期；进程内执行 `http` / `mcp` / `peer` 与 `fetch` | 负责注入凭证、输出脱敏与网络访问约束；Agent 不持有外部业务凭证或第三方 AI 密钥 |
| 宿主机 · 官方 CLI | Claude、Codex、Antigravity 的原生运行与独立会话 | 用户在宿主机安装并登录，Octopus 只做宿主发现和协议直连 |
| Docker · `desktop` | 每个 `worker` 一个工作台，执行 `shell.*` / `fs.*` | 不挂载宿主机目录、不持有 AI 密钥或业务凭证，只挂载 worker 独立可写工作区和项目级只读共享卷 |
| Docker · `browser` | 每个启用的 Chrome / Firefox 引擎一个持久化容器 | 不发布宿主端口；浏览器登录态仅留在浏览器命名卷，worker 只能操作自己打开的页面 |
| 外部连接器服务 | 标准 OpenAPI 或 MCP 接口；Git 与 SSH 也可由 daemon 托管 | daemon 按应用向目标注入必要认证，官方托管连接器走受控 Unix Domain Socket，独立部署仍走标准 HTTP(S) 协议 |

**永久红线**：禁止在容器内发起官方 CLI OAuth 登录、伪造 `SSH_CONNECTION` 或搬运账号登录态进容器。第三方 API 密钥由 daemon 保管，按提供商协议走宿主 CLI 专用模型代理或由 daemon 直接调用，不借用官方 CLI 的登录态。

跨越边界时，身份和资源归属不随数据改变。

- 调用者身份由 daemon 的认证上下文确定；调用参数、连接器响应与事件载荷不能指定来源身份。
- 凭证留在所属节点，业务产出也由生成它的节点保存。跨节点传输结果和资源引用，不转移凭证或账号登录态。

### 会话、工作区与浏览器生命周期

- **宿主会话**：Agy ACP 与 Codex app-server 按 Agent 复用 stdio 父进程，空闲 10 分钟回收。每轮独立建立或恢复协议会话，协议细节见 [Agent 运行](design.md#8-agent-运行)。
- **容器隔离**：`desktop` 与 `browser` 使用独立网络命名空间和只读根文件系统。`main` 不创建 `desktop`；`worker` 的可写工作区在 `/home/desktop/workspace`，项目共享卷 `/home/desktop/shared` 只读。
- **产出留存**：工作区随 `worker` / `desktop` 回收而清理。需交付或留存的产出通过 `artifact.save` 或授权的 Git 操作保存，不依赖容器存续。
- **浏览器通道**：Chrome 使用 CDP 管道，Firefox 的 Marionette 仅监听容器回环地址。daemon 通过 stdio 桥接 RPC 与 VNC；用户从频道内画布或浮窗操作，不直连容器。

## 项目、频道与信箱

一个项目包含多个频道；每个频道固定一个 `main`，由 `main` 按需复用或派生 `worker`。

- 用户直接与 `main` 交互，常规回复实时流式展示并自动脱敏落库（带附件、`ui` 交互块、`reply_to` 或单轮多条消息时用 `channel.post`）。`outbox.send` 仅用于频道内 `main` 与 `worker` 双向通信，`worker` 只与派单的 `main` 互发，不直接面向用户发言。运行记录和系统通知仍归所属频道。
- `outbox` 和 `inbox` 是同一逻辑消息的收发视图。运行器合并来信后发起一轮，短消息可直接内联，其余通过 `inbox.read` 获取，再由 `inbox.ack` 确认处理。计划与事件经订阅路由一跳直达 `main` 的信箱，不经过中间转发，也不直接启动模型。
- 两层暂停：`mode: 'main'`（兼容旧别名 `'chat'`）仅暂停 `main`、保持 `worker` 照常运行；紧急停止（`mode: 'emergency'`）中断频道全部 Agent 和在途命令。恢复时保留会话和容器，协议见 [Agent 运行](design.md#8-agent-运行)。

## 关键流程

1. **接入应用（按需）**。安装外部连接器或选用内置 `peer`，添加应用并配置目标、选项、功能与可选纯凭证，再按项目启用。外部接入见 [连接器开发规范](connector-dev.md)。

2. **收信与派单**。`main` 直接接收频道用户消息、计划与事件唤醒，按需直接流式回复，或拆解任务向 `worker` 派单、经 `peer.delegate` 委派对端 `main`。

3. **校验与审批**。daemon 校验身份、权限和启用状态。需要审批时，频道卡片和全局审批页展示同一请求，只有通过才执行，拒绝或失效均记录。规则见 [权限与凭证](design.md#7-权限与凭证)。

4. **执行与记录**。按目标选择执行路径。

   - 本地命令由对应内置模块或容器执行；外部应用由 daemon 注入认证并调用其连接器。
   - 对端节点按入站开关、访问令牌的项目范围与 `local` / `delegate` / `auto` 策略处理委派。跨节点协议 `/node/v1/*` 与 `/node/v1/ws` 保持不变（`main <-> main`）；结果、代理审批与事件沿发起方的出站 WebSocket 回传，断线按游标用 HTTP 补齐。
   - 对端制品留在产出节点，按需流式代理。远端状态不明先查 `peer.status`，不自动重放。详见 [节点互联](design.md#68-octopus-节点互联peer-单轨)。

5. **交付结果**。daemon 记录执行结果和产物引用，`main` 汇总结果并直接在频道回复用户；跨节点协作频道（`source.kind === 'peer'`）关闭流式输出，由对端 `main` 调用 `peer.complete` 显式回传结果与附件（未派单且未 `agent.sleep` 时具备安全文本兜底）。执行链通过 `chain_id` 串联，不另建任务实体。
