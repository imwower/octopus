---
name: octopus-ui
description: Rules for changing the Octopus web frontend (apps/web/*), shared component library apps/web/kit.css, and UI spec docs/ui.md. Use when editing docs/ui.md or apps/web/*.
---

# Octopus UI 规范

`apps/web/` 是 Octopus 唯一前端源码，采用零构建 vanilla JS + CSS，不引入框架或额外依赖。产品规则以 `docs/design.md` 为准，界面布局与字段以 `docs/ui.md` 为准；改界面先改 `docs/ui.md`，再改 `apps/web/*`。

## 场景 -> 标准模式

| 场景 | 标准模式 |
| --- | --- |
| 活动 / 记录流 | 频道动态与项目动态复用 `.rec` + `.rec-line`（无表头、无 `—` 占位、长文自然折行、右侧状态标记 + `tabular-nums` 时间）。系统日志（`#logs`）使用专用两行窄屏布局，不受此条限制 |
| 筛选 / 视图切换 / 步骤条 | `.seg` 凹槽轨道（`var(--sunken)`）+ 抬起选中项（`var(--raised)`、`var(--seg-lift)`）；禁原生 checkbox 筛选栏或 `content: "→"` 箭头 |
| 并排表单字段 | `align-items: start` + 原地清错；禁 `align-items: end`，禁 `input` 清错触发整页重绘 |
| 数量角标 | 数量为 `0` 时完全省略 |
| 应用 / 连接器详情 | 连接器预览可展示客观元数据（`版本 · 协议`）；应用事件区展示业务事件列表与入站令牌操作，禁以 `WebSocket 实时` 等传输术语替代 |
| 管理 / 审批页 | 保持最小操作与审批按钮，资源创建/编辑交给 Agent（如「计划」页） |

## 防返工核心约束

1. **状态闭环与焦点隔离**：展开/最小化、全屏/小窗、拖出/贴回须具备互逆显式图标入口；隐藏或最小化态设 `inert` 并将焦点移回可见触发器，防止盲发。
2. **DOM 保活与真实过渡**：WS 推送与局部刷新不对聚焦输入（含中文 IME）、运行中 `<iframe>` 与过渡浮层整块重建 `innerHTML` 或直切 `display: none`；浮窗锚点固定，展开按展开态尺寸重算视口钳制；仅由关到开单次挂 `.is-entering`，增量新消息单次挂 `.is-new`，遵守 `prefers-reduced-motion`。
3. **次级视图复用与单一数据源**：小窗/侧栏/弹层复用主视图 `markdown()`、`.runbar`、`.notice`、缩略图与同一未读数据源，不另写缩水替身或私有计数；窗口控制统一纯图标 + `aria-label`，禁出现「共驾」「悬浮模式」文案。
4. **`chrome-acceptance` 必验矩阵**：合入前须用 `chrome-acceptance` 对真实前端（`pnpm start` 提供的 `apps/web/`）完成截图自检：默认态、交互/报错态、窄屏（`<=640px`）；涉浮层/输入/圆角改动加验最小宽度态（如 `300px` 零裁切、下拉零横滚）、`pill` 圆角封顶态与视口边缘态。新页面或大交互改动前先用 3 句话对齐：**谁创建/管理 + 展示什么内容 + 复用哪个现有模板**。
5. **测试红线**：单测只锁模块导出契约、i18n、安全转义、CSP 禁内联样式、禁裸色值与 DOM/几何不变量，禁止新增锁死普通 CSS 像素/边距/圆角字面量的源码正则断言。

## 组件库（`apps/web/kit.css`）与页面约定

- 风格取自 coss ui（MIT），页面复用组件类，不自造按钮或输入框：`.btn`（`primary`/`danger`/`ghost`/`sm`）、`.link`、`.icon`、`.field` + `input.txt`/`.sel`/`textarea.txt.area`/`input.toggle[role="switch"]`、`.seg`/`.seg-tabs`、`.card`/`.card-head`/`.card-empty`、`.scrim` + `.modal`（`.modal-sm` 480 / `.modal-md` 640 / `.modal-lg` 1080 + `.modal-fixed`）、`.tag`、`.pill`（`.s-ok`/`.s-idle`/`.s-paused`/`.s-sleeping`/`.s-running`）。仅 2 个以上页面复用时才进 `kit.css`，页面布局放 `app.css`。
- 设计 token 与主题：统一控件高度 `--ctrl-h: 34px`（`--ctrl-h-sm: 28px`，`<=760px` 触控 `44px`）、圆角 `--r-sm`/`--r-md`/`--r-lg` 及防胶囊失真上限 `--r-box-sm`/`--r-box-md`、浅/深双主题变量（两个 dark 块保持一致）与浮层毛玻璃 `--glass-*`；严禁在 `app.css` 写裸色值或硬编码强调色。
- 文案与多语言：简短中性客观，不使用「你 / 我」等第一、第二人称，不写副标题/tooltip/解释性文字，空态说明缺什么与下一步；资源创建统一「添加应用 / 添加连接器 / 添加凭证」；程序、应用、凭证、cmd 名称放 `<code>` 不翻译；所有可见中文在 `apps/web/i18n.js` 补齐 `en` 和 `ja`（动态文案用正则表）。
- 常见模式：设置页 `.head` + `.scroll > .pad` + `.split`；详情 `<dl class="kv">`；键值属性用 `attrsField`/`attrList`；审批卡中性 `.appr` 无警告色边框；弹窗 `openModal` / `readModal` / `failModal`，嵌套弹窗传 `back: stackOn()`；动作走 `data-act` 并用 `S.focus` 保持焦点。

## 真实前端（`apps/web`）

- 由 daemon 同端口提供（`pnpm start` -> `http://127.0.0.1:3000/`），全部数据走 cmd，不建私有接口。
- 页面模块导出 `export function xPages(ctx)` 返回 `{ views, modals, acts, keys, enter, onInput, escape }`；`acts` 全局唯一，模块顶层除定义外不执行副作用。
- CSP 禁止内联 `style` 属性：动态尺寸/颜色写 `data-css="prop:value;..."` 由 `app.js` 经 CSSOM 应用；密码/凭证输入框标 `data-secret` 渲染后回填；用户/Agent/daemon 文本与时间须转义并加 `translate="no"`。

## 验证命令

```bash
node --test apps/web/*.test.mjs  # 真实前端静态规范、单测与 VM 烟测
```

以上脚本均为静态/VM 检查，**不能替代浏览器验收**；汇报时须如实区分。改动完成后同步更新 `docs/roadmap.md`。
