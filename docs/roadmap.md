# Octopus 路线图

功能与协议见 [设计](design.md)，运行边界见 [架构](architecture.md)，交互见 [界面规范](ui.md)。

## 当前状态

- **浏览器容器**：Chrome、Firefox 各自空闲一小时后自动停止并保留登录态。操作中或有人连接 noVNC 时暂缓回收，daemon 重启后接管已运行实例。已授权的 worker 可用 `browser.renew` 续期。
- **Agent 与执行**：`main` + `worker` 双角色信箱协作、独立工作台与浏览器容器、宿主 CLI 和 daemon 原生 OpenAI 兼容工具循环已实现。`main` 直接面向用户流式回复并在本频道管理 worker，计划与订阅直达 `main` 并使用统一事件总线。
- **应用与节点**：连接器、凭证和应用三层模型已统一；官方 Git / SSH 连接器支持 UDS 托管与启停。多节点委派收口到 `peer`，支持按项目授权、代理审批和结果回传。外部接入见 [连接器开发指南](connector-dev.md)。
- **Web 与 Gen UI**：`apps/web/` 是唯一前端源码。聊天交互块、个人小窗、沙盒画布受控直调、全视口 Gen Shell 及原生回退已实现（Batch 5A / 5B）；审批卡片展示脱敏内容和原因；交互块 `text` 块按安全 Markdown 渲染并保留换行，聊天气泡行内代码不破坏相邻粗体与代码配对；GenUI 卡片消息中与卡片标题/内容重复的 `body` 不再重复渲染。`account.fetch_models` 仅供用户只读探测，不改配置；界面追加并默认勾选新模型，保留旧项，不标记远端消失。
- **WASM**：`runtime:wasm`、按授权合成 CSP 与撤销销毁、`requestAssetBuffer` 的 Transferable 二进制桥（上限随单文件上传上限收敛且封顶 100 MiB）已合入当前基线。daemon 两项和 Web VM 一项定向单测通过，未做真实浏览器或 GPU 验收，未重跑全量测试或 M1 门禁。
- **全局用户、多人群聊与统一授权（Batch A + B + 运维能力开放与交互打磨）**：已完成 daemon 与 Web 端双身份用户体系（`owner` / `member`）、原生多人群聊（`@` 补全、撤回与引用回复、发送者展示与 Bot 统一）、统一 `rules` 预授权与按需审批，并扩展开放定时任务（`schedules`）与非敏感运维能力（工作区维护 `desktop`、项目事件 `event`、项目日志 `log`、跨节点委派 `peer.delegate`、宿主机浏览器 `browsers` 非敏感操作）的成员申请与预授权（保持所有凭证/账号/提供商/令牌/治理/清登录态等严格 `ownerOnly`，并在计划创建/修改/定时与事件触发链路防提权）；补齐被拒/失效审批卡「重新申请」闭环、频道成员页「申请权限」入口，以及顶栏「动态」按钮与右侧抽屉联动微动效。
- **全局技能库与项目按需启用（一期）**：已实现 SQLite 持久化技能库（`skills`、`skill_revisions`、`project_skills`）与轻量修订历史（最多 50 条修订（含当前生效版）、支持一键切换生效版本）、宿主机白名单目录安全扫描与导入（`claude`/`codex`/`agents`/`agy`）、Agent 渐进式技能索引注入（`buildSkillIndex`）与按项目校验的 `skill.read`、宿主机 CLI 隐式技能抑制参数（保持官方 CLI 宿主机 OAuth 登录红线），以及「系统设置 → 技能」管理页与「项目管理 → 技能」开关/只读视图。
- **钉钉与 Spug 独立连接器及审批卡确定性闭环（方案 B）**：已完成独立外部常驻连接器 `connectors/dingtalk`（OAuth2 / Stream 长连接 / 单活 409 防护 / 消息、卡片与媒体收发 / 不透明 `session_ref` 映射）与 `connectors/spug`（个人 Token 与 Web 登录态双模式 / 发布预览、提单、审核与执行幂等互斥 / WS 轮询事件回推）；补齐 daemon 侧 `followEvents` 的 `X-Octopus-Options` 连接池复用、`users.external_ids` 全局唯一外部身份映射与默认 `unmapped_actor_policy = ignore` 严格 fail-closed、`card.action_bind` 确定性动作拦截与 `dingtalk.card_update` 终态卡片回刷，并通过真实连接器 + 守护进程跨包端到端集成测试。
- **开源**：已以干净单提交重开公开历史，并采用 [0BSD](../LICENSE)。随附第三方代码的许可见 [第三方声明](../THIRD_PARTY_NOTICES.md)。

## 下一步

**Batch 5C** 包含离线可信 3D/WebGL 运行时与全站 Gen Shell 受控写入。

- **离线运行时**：随产品交付受信任渲染器，依赖按版本和内容哈希固定，拒绝未知引用；约束包体、GPU 与纹理预算，不放宽 CSP、沙盒或网络权限。
- **受控写入**：`ui_capabilities` 授权界面运行能力，`canvas_grants` 授权具体写操作，两者不互代。全站壳层只允许列明的写操作，绑定来源 frame 和视图版本，沿用确认、撤销、防重放与审计；`human_only` 仍走原生界面。服务端先执行并落库，再投递结构化事件。
- **验收**：断开外网，在局域网 HTTP 实测 GPU 字体纹理、点击拾取、桌面与 390px 窄屏布局；验证 WebGL 不可用或上下文丢失时回退到原生界面，以及系统「减少动态效果」设置生效。

## 门禁与 CI

```sh
pnpm run typecheck
node --test scripts/gate-m1.test.mjs
pnpm test
```

[CI](../.github/workflows/ci.yml) 覆盖常规单测与类型检查，排除 M1 门禁及部分容器相关测试和 Web 烟测，不替代本地 M1 门禁和 Docker 验收。涉及 Web 界面改动时按 [界面验收规则](ui.md#0-运行与验收) 执行。

## 待决事项

- **Agent 自诊断**：仅内部项目通过 `hostOnly` 读取版本、运行状态与有界的脱敏日志，不扩大凭证或写入权限。
- **工作区复用**：评估隔离前提下的项目级受控可写缓存，以及按需归档和恢复工作区快照。
- **事件唤醒**：评估订阅选取字段并携带脱敏、限长摘要，减少唤醒后的额外查询。
- **其他候选**：按需扩展独立连接器（`email`、`screen`、`ftp`）；确定插件安装、热卸载与在途任务语义，以及 `/ws` 和 `/node/v1/ws` 并发上限。OpenAPI 导入器、程序面板、限时或按参数授权、动态脚本沙箱暂不排期。排期前先更新 [设计文档](design.md)。

## 待清理项

- **兼容与去重**：清理 `runner.ts` 的 `LEGACY_INBOX_DUTY`，评估移除浏览器的 `cleanupStaleWindows`、简化 `http-connector.ts` 的凭证散列，确认旧数据与调用方迁移后移除旧 `worker.model` 单值兼容读取（未证实仍有旧格式写入）。
- **门禁**：`gate-m1.mjs` 当前用 `--from`，与 `ai-provider-cli.ts` 均硬编码 `claude-o` / `claude-d`；待改为 `--provider <id>`。Web 烟测仍有固定等待，本轮未复现全量并发下的偶发失败。
- **待进一步核实**：同一 CLI 是否产生重复并发探测、`queue_latest` 的轮询延迟是否可避免、计划存储的级联触发器能否合并。
- **权限与命令去重**：合并工作台重启/回收重复目标解析与鉴权、合并计划手动/定时/事件触发的执行身份判定、复用项目日志读取结果裁剪。
