# Octopus 协作约定

- 设计以 `docs/design.md` 为准，进度和下一步看 `docs/roadmap.md`，完成一步就更新它。文档和 commit message 使用中文。
- 文档各只保留一份最新版：功能与协议 `docs/design.md`（规则来源）、架构 `docs/architecture.md`、界面 `docs/ui.md`（前端唯一源码在 `apps/web/`）、进度 `docs/roadmap.md`。改设计先改 `docs/design.md`。
- 任何影响渲染、样式或交互的 `apps/web/*` 改动（不含纯测试文件）须遵循 `.claude/skills/octopus-ui/SKILL.md`（含 `node --test apps/web/*.test.mjs` 静态/单测门禁与 `chrome-acceptance` 真实前端浏览器截图自检）。
- **门禁必跑**：改动 `apps/daemon/*`、执行循环、暂停恢复或命令协议时，合入 `main` 前须跑通 `node --test scripts/gate-m1.test.mjs`（或全量 `npm test`），不以局部单测替代。
- **人机动作闭环**：用户触发的确定性操作（审批、草稿发布/丢弃、版本回滚、计划启停等）由服务端先执行落库，再向频道/Agent 投递结构化系统事件；禁止仅发自然语言让 Agent 猜调工具，也禁止静默改库导致上下文失步。
- **局域网 HTTP 可用性**：Web 功能默认须支持局域网非 `localhost` HTTP 访问，不将仅限 Secure Context（`https:`/`localhost`）的浏览器特权 API 作为唯一实现路径。
- 尽量简化，不过度设计；新增依赖前先说明理由。
- 外部服务凭证、token、连接串绝不写入仓库、日志、提交或对话输出。Agent 不持有外部业务凭证；第三方 Claude API 密钥由 daemon 模型代理持有。
- **永久红线**：禁止在容器内发起官方 CLI OAuth 登录、伪造 `SSH_CONNECTION` 或搬运账号登录态进容器。官方 CLI（Claude / Codex / Antigravity）一律由用户在宿主机原生安装并登录，Octopus 只做宿主机发现与协议直连。
- 测试未运行或失败如实说明，不把本地模拟写成已通过。

## 收尾

- 每个 feature / 批次最多做 1 轮 review，只看 P0 和 P1，并附一份简化清单（可删、可合并、重复的代码和文档）；确认的 P0/P1 当批修并验证，不再多轮复审，其余记进 `docs/roadmap.md` 的待清理项，不另攒大批。
- 评审、验收的临时材料放 `/tmp/octopus-review/<feature>/`；自起的预览服务、浏览器验收容器用完即停。
- 合入 main 后：删除该 feature 的 worktree、本地分支和远程分支；main 工作区不留未跟踪的副本；删除 `/tmp/octopus-review/<feature>/`。
- 只清理自己这批创建的东西。未合入的分支、他人的 worktree、来源不明的进程和容器先列出来问，不直接删。
- 交付报告写明清理了什么、保留了什么及原因。
