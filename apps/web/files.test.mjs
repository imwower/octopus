// apps/web 的静态规范与单测：资源存在性、三语文案、CSP 禁内联 style、禁裸色值、焦点保护与运行时契约。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import { disabledModelPause, pauseCode, pauseReason } from '../daemon/src/turn-failure.ts';
import { pauseReasonText } from './pause-i18n.js';
import { alertMessageText } from './alert-i18n.js';
import { BUILTIN_DUTIES, PUBLIC_RULES } from '../daemon/src/runner.ts';
import { approvalTitle, scopeLine, nextStep, fmtDur, loginError, OUTCOME, groupAlertErrors, alertSummary } from './model.js';
import { markdown, streamMarkdown, attachmentList, composerSize, lightbox } from './ui.js';
import { patchRecordsPanel } from './pages/activity.js';
import { connectorPages, paramsOf } from './pages/connectors.js';
import { appPages } from './pages/apps.js';
import { ROLES, roleDutyDraft } from './pages/role-editor.js';
import { validateUiSpec } from '../daemon/src/gen-ui.ts';
import { systemTypes } from '../daemon/src/events.ts';
import { createApi, SessionEnded } from './api.js';

const here = new URL('./', import.meta.url);
const read = file => readFileSync(new URL(file, here));

test('apps/web 共享核心前端资产与 logo 均完整存在', () => {
  for (const file of ['kit.css', 'app.css', 'i18n.js', 'gen-ui.js', 'capture.js', 'copilot.js', 'canvas.js', 'assets/logo.png', 'assets/logo-small.png', 'pages/apps.js', 'pages/skills.js', 'pages/connectors.js', 'pages/users.js']) {
    assert.ok(existsSync(new URL(file, here)), `缺少 apps/web/${file}`);
  }
});

test('删除请求使用编码后的同源路径，401 沿用会话失效处理', async () => {
  const requests = [];
  let ended = 0;
  const api = createApi({ fetch: async (path, init) => {
    requests.push([path, init]);
    return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });
  }, onSessionEnd: () => ended++ });
  await assert.rejects(api.deleteScope('channel', 'channel #1'), SessionEnded);
  assert.deepEqual(requests, [['/api/channels/channel%20%231', { method: 'DELETE', credentials: 'same-origin' }]]);
  assert.equal(ended, 1);
});

test('提供商编辑弹窗的连接信息区只渲染类型或接口字段', () => {
  const [editHeader] = [...read('pages/config.js').toString().matchAll(/<div class="prov-top">([^<]*)<\/div>/g)];
  assert.equal(editHeader?.[1], '${conn}');
});

test('index.html 只引用目录里有的文件，脚本按模块加载', () => {
  const index = read('index.html').toString();
  const local = [...index.matchAll(/(?:src|href)="([^":]+)"/g)].map(m => m[1]);
  assert.deepEqual(local.sort(), ['app.css', 'app.js', 'assets/logo-small.png', 'canvas.js', 'capture.js', 'copilot.js', 'gen-ui.js', 'i18n.js', 'kit.css']);
  for (const file of local) assert.ok(existsSync(new URL(file, here)), file);
  assert.match(index, /<script type="module" src="app.js"><\/script>/);
});

test('界面文字：静态文案和动态文案在 en、ja 下都有翻译', () => {
  const context = { window: {}, console };
  vm.createContext(context);
  vm.runInContext(read('i18n.js').toString(), context);
  const { tr } = context.window.OCTO_I18N;
  assert.deepEqual(['zh', 'en', 'ja'].map(lang => tr('加载历史记录', lang)), ['加载历史记录', 'Load earlier records', '過去の記録を読み込む']);
  assert.deepEqual(['zh', 'en', 'ja'].map(lang => tr('额度受限 · 09:35 恢复', lang)), [
    '额度受限 · 09:35 恢复', 'Quota limited · Resumes at 09:35', '利用枠の制限中 · 09:35 に再開',
  ]);
  for (const [zh, en, ja] of [
    ['浏览器页面', 'Browser pages', 'ブラウザーのページ'], ['页面', 'Page', 'ページ'],
    ['关闭页面', 'Close page', 'ページを閉じる'],
    ['无法关闭页面，请重试。', 'Could not close the page. Try again.', 'ページを閉じられませんでした。再試行してください。'],
    ['无法切换页面，请重试。', 'Could not switch pages. Try again.', 'ページを切り替えられませんでした。再試行してください。'],
    ['功能', 'Commands', 'コマンド'], ['选项', 'Options', '選択肢'],
    ['搜索功能', 'Search commands', 'コマンドを検索'], ['没有匹配的功能', 'No matching commands', '一致するコマンドはありません'],
    ['搜索应用、凭证或功能', 'Search apps, credentials or commands', 'アプリ・認証情報・コマンドを検索'],
    ['添加', 'Add', '追加'], ['检查超时，请重试。', 'Check timed out. Try again.', '確認がタイムアウトしました。再試行してください。'],
    ['启用 Ollama GLM', 'Enable Ollama GLM', 'Ollama GLM を有効にする'],
    ['模型', 'Model', 'モデル'], ['模型名称', 'Model name', 'モデル名'],
    ['访问令牌', 'Access Tokens', 'アクセストークン'],
    ['系统权限', 'System permissions', 'システム権限'],
    ['允许自己创建项目', 'Allow creating projects', '自分でプロジェクトを作成可能'],
    ['设为系统所有者', 'Set as system Owner', 'システムオーナーに設定'],
    ['+ 新建账号并添加', '+ Create account & add', '+ アカウントを作成して追加'],
    ['新建并添加', 'Create & add', '作成して追加'],
    ['当前成员', 'Current members', '現在のメンバー'],
    ['添加成员', 'Add members', 'メンバーを追加'],
    ['暂无其他已有账号', 'No other existing accounts', '追加できる既存アカウントがありません'],
    ['暂无消息', 'No messages yet', 'メッセージはまだありません'],
    ['刷新', 'Refresh', '更新'], ['刷新中…', 'Refreshing…', '更新中…'],
    ['新建技能', 'New skill', '新規スキル'],
    ['从本机导入', 'Import from host', 'ホストからインポート'],
    ['修订历史', 'Revision history', 'リビジョン履歴'],
    ['管理技能库', 'Manage skill library', 'スキルライブラリを管理'],
    ['当前项目暂未启用技能', 'No skills enabled in this project', 'このプロジェクトで有効なスキルはありません'],
  ]) assert.deepEqual(['zh', 'en', 'ja'].map(lang => tr(zh, lang)), [zh, en, ja]);
  assert.deepEqual(['zh', 'en', 'ja'].map(lang => tr('查看 v2 正文', lang)), ['查看 v2 正文', 'View v2 content', 'v2 の本文を表示']);
  assert.deepEqual(['zh', 'en', 'ja'].map(lang => tr('设为生效 v1', lang)), ['设为生效 v1', 'Activate v1', 'v1 を有効にする']);
  assert.deepEqual(['zh', 'en', 'ja'].map(lang => tr('导入 (3)', lang)), ['导入 (3)', 'Import (3)', 'インポート (3)']);
  // 表头「启用」/「模型」及 data-pl 容器里的「模型」/「令牌」/「成员」在 en 下用复数/状态词，角色单选标签「模型」与角色徽章「成员」保持单数
  const makeNode = (text, ctxSel = '') => ({
    nodeValue: text,
    parentElement: {
      closest: sel => (sel === ctxSel ? {} : null),
    },
  });
  for (const [lang, expectedCol, expectedBtn, expectedModelCol, expectedModelPl, expectedTokenPl, expectedModelSg, expectedMemberPl, expectedMemberSg] of [
    ['en', 'Enabled', 'Enable', 'Models', 'Models', 'Tokens', 'Model', 'Members', 'Member'],
    ['ja', '有効', '有効にする', 'モデル', 'モデル', 'トークン', 'モデル', 'メンバー', 'メンバー'],
  ]) {
    const colNode = makeNode('启用', '[role="columnheader"]');
    const btnNode = makeNode('启用', 'button');
    const modelColNode = makeNode('模型', '[role="columnheader"]');
    const modelPlNode = makeNode('模型', '[data-pl]');
    const tokenPlNode = makeNode('令牌', '[data-pl]');
    const modelSgNode = makeNode('模型');
    const memberPlNode = makeNode('成员', '[data-pl]');
    const memberSgNode = makeNode('成员');
    let idx = 0;
    const nodes = [colNode, btnNode, modelColNode, modelPlNode, tokenPlNode, modelSgNode, memberPlNode, memberSgNode];
    const applyCtx = {
      window: {}, console,
      NodeFilter: { SHOW_TEXT: 4 },
      document: {
        createTreeWalker: () => ({ currentNode: null, nextNode() { this.currentNode = nodes[idx++]; return Boolean(this.currentNode); } }),
      },
    };
    vm.createContext(applyCtx);
    vm.runInContext(read('i18n.js').toString(), applyCtx);
    applyCtx.window.OCTO_I18N.apply({ querySelectorAll: () => [] }, lang);
    assert.equal(colNode.nodeValue, expectedCol);
    assert.equal(btnNode.nodeValue, expectedBtn);
    assert.equal(modelColNode.nodeValue, expectedModelCol);
    assert.equal(modelPlNode.nodeValue, expectedModelPl);
    assert.equal(tokenPlNode.nodeValue, expectedTokenPl);
    assert.equal(modelSgNode.nodeValue, expectedModelSg);
    assert.equal(memberPlNode.nodeValue, expectedMemberPl);
    assert.equal(memberSgNode.nodeValue, expectedMemberSg);
  }
  const code = ['app.js', 'model.js', 'ui.js', 'capture.js', ...readdirSync(new URL('pages/', here)).map(f => `pages/${f}`)].map(f => read(f).toString()).join('\n').split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  const cjk = /[㐀-鿿]/;
  const found = new Set();
  // 单引号字符串、标签之间的文字、aria-label 和 placeholder；含 ${} 的是动态文案，由下面的样例覆盖。
  for (const m of code.matchAll(/'([^'\n]+)'/g)) found.add(m[1]);
  for (const m of code.matchAll(/>([^<>`\n]+)</g)) found.add(m[1]);
  for (const m of code.matchAll(/(?:aria-label|placeholder)="([^"]+)"/g)) found.add(m[1]);
  // 语言选项按各自的语言显示，不翻译。
  const statics = [...found].map(s => s.trim()).filter(s => cjk.test(s) && !/[{}<>]/.test(s) && !/^[,;]/.test(s) && !['中文', '日本語'].includes(s));
  assert.ok(statics.length > 80, String(statics.length));
  const dynamic = [
    approvalTitle({ from: 'w1.ch1.local', cmd: 'shell.exec', target: 'web1' }), approvalTitle({ from: 'main.ch1.local', cmd: 'desktop.restart', target: null }),
    scopeLine({ cmd: 'shell.exec', target: 'web1' }, 'project', 'acme'), scopeLine({ cmd: 'desktop.restart', target: null }, 'all', 'acme'),
    ...['once', 'deny', 'expired'].map(o => nextStep({ from: 'w1.ch1.local' }, o)), ...Object.values(OUTCOME),
    fmtDur(5000), fmtDur(65000), fmtDur(3_700_000), loginError(429, 'TOO_MANY_ATTEMPTS', 1), loginError(429, 'TOO_MANY_ATTEMPTS', 120),
    '1 轮', '3 轮', '输入 1.2k', '输出 480', '删除 #deploy？',
    '3 个待审批', '1 条未读', '关闭 default', '关闭 acme / default', '同意项目内 · acme', '始终同意 · 所有项目', '给 w1 的说明（可选）', '给 w1 的说明',
    '已添加规则 · 同时放行 2 个等待中的请求', '已等 8 分', '本项目 ·', '最近使用', '用户 ·', '将保存规则', '会重新询问。', 'Octopus · 审批', 'Octopus · 设置', 'Octopus · 计划',
    '启用计划 发布检查', '定时任务：发布检查 已触发', '系统事件：发布检查 已触发', '计划：发布检查 正在执行', '计划：发布检查 需要确认', '计划：发布检查 已完成', '计划：发布检查 运行失败',
    // 设置各页
    'Octopus · 项目设置', '已运行 3 天', '2 / 3 正常', '1 / 2 可用', '处理中，3 个 Agent', 'daemon，warn，近 24 小时 2 条', '10 个', '3 个频道', '3 个 Agent', '已停止 2',
    'AI 提供商设置', 'chat 的模型', 'chat 的思考强度', 'chat 的职责提示词', '编辑 Zhipu', '已启用 5 / 7', 'gemini/flash · 已禁用', '编辑 web1', '删除 web1？', '会从 shop_prod、docs 中移除。', '2 条',
    '令牌 · v3', '密钥 · v1', '请求头 · v2', '请填写用户名', '请填写密钥', '删除 shop？它的功能会一并删除。', '2 / 3 已启用', '启用 http.get', '编辑 shop_prod',
    '删除 shop_prod？', '会从 acme-web、billing 中移除。', '已选 2', '· 项目设置', 'acme-web 的普通操作不再询问，仍会记录。', '启用自动执行？', '展开其余 2 个模型', '展开侧栏', '收起侧栏',
    // 账号页的令牌
    '1 个项目', '3 个事件', '项目选项', '来源节点', '节点', '旧节点', '本机令牌编号', '目标项目', '推荐', '远端项目', '项目事件订阅',
    'Agent 事件订阅', '历史手动订阅', '查看计划',
    '自定义事件按具体节点应用动态发现',
    '暂无事件订阅，可在频道对话中让 Agent 通过事件计划订阅或取消',
    '本机审批', '委派审批', '自动执行', '编辑令牌', '跨节点委派', '已取消', '节点离线，暂时无法下载。', '最多填写 8 个节点地址',
  ];
  // 内置职责按当前语言显示（ui.md 第 7.2 节）：daemon 的每一行都要有译文。
  const duties = Object.values(BUILTIN_DUTIES).flat();
  const i18n = read('i18n.js').toString();
  const promptRows = i18n.slice(i18n.indexOf('// 公共规则（'), i18n.indexOf('// 角色设置'));
  assert.deepEqual([...promptRows.matchAll(/^\s*\['([^']+)',/gm)].map(([, key]) => key), [...PUBLIC_RULES, ...duties]);
  const missing = [...statics, ...dynamic, ...duties, ...PUBLIC_RULES].filter(s => tr(s, 'en') == null || tr(s, 'ja') == null);
  assert.deepEqual(missing, []);
});

test('真实暂停原因有中英日显示，未知文本原样保留', () => {
  for (const code of pauseCode.options) {
    const reason = pauseReason(code).pause_message;
    assert.equal(pauseReasonText(reason, 'zh'), reason);
    for (const lang of ['en', 'ja']) {
      const translated = pauseReasonText(reason, lang);
      assert.ok(translated?.trim(), `${lang}: ${code}`);
      assert.notEqual(translated, reason);
    }
  }
  const unhandled = pauseReason('unhandled_turn').pause_message;
  assert.equal(unhandled, '信件未处理，请恢复后查收并回复、转交或确认无需回复');
  const context = vm.createContext({ window: {} });
  vm.runInContext(read('i18n.js').toString(), context);
  for (const lang of ['en', 'ja']) {
    assert.equal(context.window.OCTO_I18N.tr(unhandled, lang), pauseReasonText(unhandled, lang));
  }
  const disabled = disabledModelPause.pause_message;
  assert.equal(pauseReasonText(disabled, 'zh'), '角色模型已禁用，请换选或重新启用模型');
  assert.equal(pauseReasonText(disabled, 'en'), 'The role model is disabled. Select another model or enable it again');
  assert.equal(pauseReasonText(disabled, 'ja'), 'ロールのモデルが無効です。別のモデルを選ぶか、再度有効にしてください');
  const desktop = pauseReason('sweep_failed', true).pause_message;
  for (const lang of ['en', 'ja']) assert.notEqual(pauseReasonText(desktop, lang), desktop);
  const sweepReasons = [
    '工作区清理未完成，请重试清理',
    '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理',
    '本机没有可用的 Docker，请安装并启动 Docker 后重试清理',
    'Docker 服务不可用，请确认 Docker 已运行后重试清理',
    '工作区卷不属于当前实例，请管理员检查 Docker 卷配置',
    '工作区目录权限不足，请检查目录权限或 Docker 服务后重试清理',
    '工作区清理超时或资源被占用，请稍后重试清理',
    '仍有进行中的调用未结束，请稍后重试清理',
    '未能结束正在运行的任务，请重试清理',
    '未能结束终端命令，请重试清理',
    '关闭浏览器会话失败，请重试清理',
    '清理工作区容器或目录失败，请检查 Docker 后重试清理',
    '清理工作目录失败，请重试清理',
  ];
  for (const reason of sweepReasons) {
    assert.equal(pauseReasonText(reason, 'zh'), reason);
    for (const lang of ['en', 'ja']) {
      const translated = pauseReasonText(reason, lang);
      assert.equal(translated, context.window.OCTO_I18N.tr(reason, lang), `${lang}: ${reason}`);
      assert.notEqual(translated, reason, `${lang}: ${reason}`);
    }
    assert.doesNotMatch(pauseReasonText(reason, 'en'), /[一-鿿　-〿＀-￯]/, `en contains CJK: ${reason}`);
  }
  assert.equal(pauseReasonText('Agent has paused', 'ja'), 'Agent has paused');
});

test('系统异常告警文案全模板中英日翻译，动态参数与未知文案原样保留', () => {
  const CJK_OR_FULLWIDTH = /[一-鿿　-〿＀-￯]/;
  const SIMPLIFIED_ONLY = /[连凭证败响应计划节运环异时态码对没动处错误写启滚读恢复请检测编辑过无法为换个条从给进还并将里说话该已]/;
  const cases = [
    // managed-connectors & main
    ['官方连接器 git 检查镜像失败（容器运行环境不可用）', ['git']],
    ['官方连接器 git 检查镜像失败（容器运行环境不可用）：本机没有可用的 Docker，无法启动官方连接器', ['git', 'Docker']],
    ['官方连接器 ssh 镜像构建失败（容器运行环境不可用）', ['ssh']],
    ['官方连接器 ssh 镜像构建失败（容器运行环境不可用）：Cannot connect to the Docker daemon', ['ssh', 'Cannot connect to the Docker daemon']],
    ['官方连接器 git 镜像构建失败', ['git']],
    ['官方连接器 git 镜像构建失败：镜像构建超时：step 3 failed', ['git', 'step 3 failed']],
    ['官方连接器 git 清理容器 octopus-managed-connector-abc-git 失败：permission denied', ['git', 'octopus-managed-connector-abc-git', 'permission denied']],
    ['官方连接器 git 清理容器 octopus-managed-connector-abc-git 失败：docker rm 超时', ['git', 'octopus-managed-connector-abc-git', 'docker rm']],
    ['官方连接器 git 清理容器 octopus-managed-connector-abc-git 失败：docker rm 退出码 125', ['git', 'octopus-managed-connector-abc-git', '125']],
    ['通知官方连接器 ssh 状态变更失败：EPIPE', ['ssh', 'EPIPE']],
    ['官方连接器 git 回滚清理失败：docker rm 退出码 1', ['git', '1']],
    ['官方连接器 git 启动失败', ['git']],
    ['官方连接器 git 启动失败：container crash', ['git', 'container crash']],
    ['官方连接器 ssh 停止清理失败：daemon unreachable', ['ssh', 'daemon unreachable']],
    ['读取官方连接器期望运行态失败：SQLITE_BUSY', ['SQLITE_BUSY']],
    ['启动自动恢复官方连接器 git 失败：容器运行环境不可用：Docker 未安装或未运行', ['git', 'Docker']],
    ['启动自动恢复官方连接器 git 失败：官方连接器 git 启动后意外退出', ['git']],
    ['启动自动恢复官方连接器 ssh 失败：官方连接器 ssh 启动超时', ['ssh']],
    ['启动自动恢复官方连接器 git 失败：Docker 无法管理 desktop，请确认 Docker 已运行', ['git', 'Docker', 'desktop']],
    ['启动自动恢复官方连接器 git 失败：本机没有可用的 Docker，desktop 无法使用', ['git', 'Docker', 'desktop']],
    ['启动自动恢复官方连接器 git 失败：工作区卷不属于当前数据库', ['git']],
    ['启动自动恢复官方连接器 git 失败：工作区卷创建失败', ['git']],
    ['启动自动恢复官方连接器异常：SQLITE_CORRUPT', ['SQLITE_CORRUPT']],

    // http-connector & events
    ['WebSocket 事件连接初始化失败', ['WebSocket']],
    ['WebSocket 事件入站写入失败', ['WebSocket']],
    ['事件入站写入失败', []],
    ['应用 shop 执行 shop.get：对方返回 504', ['shop', 'shop.get', '504']],
    ['执行 http.post：30 秒内没有响应', ['http.post', '30']],
    ['应用 crm 执行 crm.sync：请求没有完成（ECONNRESET）', ['crm', 'crm.sync', 'ECONNRESET']],
    ['应用 crm 执行 crm.sync：请求没有完成', ['crm', 'crm.sync']],
    ['应用 ws_app 执行 ws_app.call：WebSocket 请求在 30 秒内没有收到响应', ['ws_app', 'ws_app.call', '30']],
    ['应用 ws_app 执行 ws_app.call：WebSocket 请求已发送，响应未收到', ['ws_app', 'ws_app.call']],
    ['探测连接器：响应超过 2 MiB（状态码 200）', ['2 MiB', '200']],
    ['探测官方连接器 git：响应不是有效的 UTF-8 文本（状态码 200）', ['git', 'UTF-8', '200']],
    ['应用 shop 执行 shop.get：响应不是有效的 JSON（状态码 502）', ['shop', 'shop.get', 'JSON', '502']],
    ['探测连接器：跳转超出了凭证的地址范围或次数过多，没有跟随（状态码 302）', ['302']],
    ['启动自动恢复官方连接器 git 失败：接口文档不是有效的 JSON（状态码 502）', ['git', 'JSON', '502']],
    ['启动自动恢复官方连接器 git 失败：接口文档不是 OpenAPI 3', ['git', 'OpenAPI 3']],
    ['探测连接器：接口文档过大：超过 500 个操作', ['500']],

    // credential-refresh
    ['凭证 crm_oauth 刷新失败事件通知异常', ['crm_oauth']],
    ['凭证 crm_oauth 连续认证失败，已暂停自动刷新，请检查是否存在多节点共用账号。', ['crm_oauth']],
    ['凭证 my api 刷新请求超时', ['my api']],
    ['凭证 crm_oauth 刷新请求已取消', ['crm_oauth']],
    ['凭证 crm_oauth 刷新请求失败：ECONNREFUSED', ['crm_oauth', 'ECONNREFUSED']],
    ['凭证 crm_oauth 刷新请求失败，无法连接认证服务', ['crm_oauth']],
    ['凭证 crm_oauth 刷新地址不允许重定向', ['crm_oauth']],
    ['凭证 crm_oauth 刷新令牌已失效，请编辑更新。', ['crm_oauth']],
    ['凭证 crm_oauth 刷新认证失败，请检查凭据后编辑更新。', ['crm_oauth']],
    ['凭证 crm_oauth 刷新认证失败，请检查凭据后编辑更新（bad_client）。', ['crm_oauth', 'bad_client']],
    ['凭证 crm_oauth 刷新失败（状态码 500）', ['crm_oauth', '500']],
    ['凭证 crm_oauth 刷新失败（状态码 400：invalid_scope）', ['crm_oauth', '400', 'invalid_scope']],
    ['凭证 login_cred 登录凭据无效，请编辑更新。', ['login_cred']],
    ['凭证 crm_oauth 刷新响应体超过大小上限（64 KiB）', ['crm_oauth', '64 KiB']],
    ['凭证 crm_oauth 刷新响应不是有效的 JSON', ['crm_oauth', 'JSON']],
    ['凭证 crm_oauth 刷新响应不是有效的 JSON 对象', ['crm_oauth', 'JSON']],
    ['凭证 crm_oauth 刷新响应缺少有效的 access_token', ['crm_oauth', 'access_token']],
    ['凭证 crm_oauth 刷新响应中的 refresh_token 格式无效', ['crm_oauth', 'refresh_token']],
    ['凭证 login_cred 刷新响应中未找到有效令牌，请检查令牌字段路径。', ['login_cred']],
    ['凭证 login_cred 刷新响应中未找到有效令牌，请配置令牌字段路径。', ['login_cred']],
    ['凭证 crm_oauth 刷新失败', ['crm_oauth']],

    // native-openai
    ['中断时无法写入未决调用审计', []],
    ['OpenAI 兼容接口未返回流', ['OpenAI']],
    ['OpenAI 兼容接口的流式数据格式无效', ['OpenAI']],
    ['OpenAI 兼容接口返回流式错误', ['OpenAI']],
    ['OpenAI 兼容接口的流式响应提前结束', ['OpenAI']],
    ['OpenAI 兼容接口未完成本次生成', ['OpenAI']],
    ['OpenAI 兼容接口返回不完整或重复的工具调用', ['OpenAI']],
    ['无法连接 OpenAI 兼容接口', ['OpenAI']],
    ['OpenAI 兼容接口上下文超限', ['OpenAI']],
    ['OpenAI 兼容接口请求失败（HTTP 502）', ['OpenAI', '502']],
    ['原生运行器没有匹配的 OpenAI 兼容提供商', ['OpenAI']],
    ['OpenAI 兼容提供商未配置密钥', ['OpenAI']],
    ['OpenAI 原生工具执行失败', ['OpenAI']],
    ['OpenAI 原生轮次处理失败', ['OpenAI']],

    // schedules / peer / ui / browser
    ['计划调度失败', []],
    ['计划运行失败（run_12345）', ['run_12345']],
    ['节点协作处理失败', []],
    ['交互动作执行失败，消息 42，错误 EXECUTION_FAILED', ['42', 'EXECUTION_FAILED']],
    ['空闲浏览器 chrome 自动停止失败', ['chrome']],

    // bootloader
    ['octopus:v2 上次健康检查没有通过，继续运行 octopus:v1。换一个镜像引用才会再试', ['octopus:v2', 'octopus:v1']],
    ['http://127.0.0.1:3000/healthz 已被别的服务应答，没有启动 octopus:v2。当前没有 daemon 在跑', ['http://127.0.0.1:3000/healthz', 'octopus:v2']],
    ['octopus:v2 启动失败：容器已退出。已退回 octopus:v1，当前运行的是 octopus:v1', ['octopus:v2', 'octopus:v1']],
    ['octopus:v2 启动失败：5000 毫秒内健康检查没有通过。没有可退回的版本，当前没有 daemon 在跑', ['octopus:v2', '5000']],
  ];

  for (const [msg, tokens] of cases) {
    assert.equal(alertMessageText(msg, 'zh'), msg);
    const en = alertMessageText(msg, 'en');
    const ja = alertMessageText(msg, 'ja');
    assert.notEqual(en, msg, `en should translate: ${msg}`);
    assert.notEqual(ja, msg, `ja should translate: ${msg}`);
    assert.doesNotMatch(en, CJK_OR_FULLWIDTH, `en leaked CJK/fullwidth for: ${msg} -> ${en}`);
    assert.match(ja, /[぀-ヿ]/, `ja should contain kana for: ${msg} -> ${ja}`);
    assert.doesNotMatch(ja, SIMPLIFIED_ONLY, `ja leaked Simplified Chinese for: ${msg} -> ${ja}`);
    for (const token of tokens) {
      assert.ok(en.includes(token), `en missing token "${token}" for: ${msg} -> ${en}`);
      assert.ok(ja.includes(token), `ja missing token "${token}" for: ${msg} -> ${ja}`);
    }
  }

  for (const lang of ['zh', 'en', 'ja']) {
    assert.equal(alertMessageText('custom upstream error: disk full', lang), 'custom upstream error: disk full');
    for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__']) {
      assert.equal(alertMessageText(protoKey, lang), protoKey);
    }
  }
  assert.equal(
    alertMessageText('读不了配置 /etc/oct.json：EACCES：permission denied', 'en'),
    'could not read config /etc/oct.json: EACCES：permission denied',
  );
  assert.equal(
    alertMessageText('读不了状态文件 /etc/oct.state.json：EACCES：permission denied', 'en'),
    'could not read state file /etc/oct.state.json: EACCES：permission denied',
  );
  assert.equal(
    alertMessageText('读不了配置 /etc/oct.json：EACCES：permission denied', 'ja'),
    '設定ファイル /etc/oct.json を読み込めませんでした：EACCES：permission denied',
  );
  assert.equal(
    alertMessageText('读不了状态文件 /etc/oct.state.json：EACCES：permission denied', 'ja'),
    '状態ファイル /etc/oct.state.json を読み込めませんでした：EACCES：permission denied',
  );
});

test('groupAlertErrors 按 (source, message) 折叠计数并与 alertSummary 保持一致', () => {
  const folded = groupAlertErrors([
    { time: '2026-12-06T06:28:00.000Z', source: 'http-connector', message: '应用 shop 执行 shop.get：对方返回 504' },
    { time: '2026-12-06T06:30:00.000Z', source: 'http-connector', message: '应用 shop 执行 shop.get：对方返回 504', count: 2 },
    { time: '2026-12-06T06:29:00.000Z', source: 'runner', message: 'rate limit', project: 'p1' },
  ]);
  assert.deepEqual(folded, [
    { time: '2026-12-06T06:30:00.000Z', source: 'http-connector', message: '应用 shop 执行 shop.get：对方返回 504', count: 3 },
    { time: '2026-12-06T06:29:00.000Z', source: 'runner', message: 'rate limit', count: 1, project: 'p1' },
  ]);
  assert.equal(alertSummary({
    count: 3,
    paused_agents: [{ project: 'p1', channel: 'ch1', address: 'w1.ch1.local', role: 'worker', reason: 'quota' }],
    recent_errors: [
      { time: '2026-12-06T06:28:00.000Z', source: 'http-connector', message: '应用 shop 执行 shop.get：对方返回 504' },
      { time: '2026-12-06T06:30:00.000Z', source: 'http-connector', message: '应用 shop 执行 shop.get：对方返回 504' },
    ],
  }), '1 个 Agent 已暂停 · 1 条近期异常');
});


test('保留浏览器画面入口，前端已移除提供商网页登录相关接口和界面', () => {
  for (const file of readdirSync(here, { recursive: true }).filter(f => /\.(?:js|mjs|css|html)$/.test(f))) {
    assert.doesNotMatch(read(file).toString(), /account\.(?:login_(?:start|status|submit|cancel)|logout)\b|prov-(?:login|logout)/, file);
  }
  for (const file of ['app.js', 'ui.js', 'pages/config.js', 'pages/browsers.js']) {
    assert.doesNotMatch(read(file).toString(), /\.windows\b|browsers\.close\b|\bbr-end\b|\buser_code\b/, file);
  }
  assert.doesNotMatch(read('app.js').toString(), /data-view="browsers"/);
});

test('Markdown 仅解析支持的格式，用户 HTML 和不安全链接保持为文本', () => {
  const html = markdown([
    '# 标题', '**1. 标题（说明） **、*斜体* foo_bar_baz', '`<img src=x onerror=alert(1)>`',
    '<script>alert(1)</script> [危险](javascript:alert(1)) [数据](data:text/html,abc)',
    '[链接](https://example.com/?a=1&b=2) https://example.com/页。',
    '> 引用', '- 第一项', '* 第二项', '1. 有序项', '',
    '| 名称 | 状态 |', '| --- | --- |', '| 页面 | 正常 |', '```js', '**代码**', '```',
  ].join('\n'));
  assert.match(html, /<h1>标题<\/h1>/);
  assert.match(html, /<strong>1\. 标题（说明）<\/strong>、<em>斜体<\/em> foo_bar_baz/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script|<img|href="(?:javascript|data):/);
  assert.match(html, /href="https:\/\/example\.com\/\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /href="https:\/\/example\.com\/页"[^>]*>[^<]+<\/a>。/);
  assert.match(html, /<blockquote>引用<\/blockquote><ul><li>第一项<\/li><li>第二项<\/li><\/ul><ol><li>有序项<\/li><\/ol>/);
  assert.match(html, /<table>.*<td>正常<\/td>.*<\/table><\/div><pre><code>\*\*代码\*\*<\/code><\/pre>/);
});

test('Markdown 行内代码先提取为起止区分占位符，内部符号与相邻数字均不破坏配对', () => {
  const line = '当前可用目标包括 **`alpha`**（在线）、**3 个 `repo_*` 项目**以及 **`item_a` / `item_b` 工具**，**暂未配置 `beta` 目标**，也没有可用的 `beta` 命令。';
  assert.equal(
    markdown(line),
    '<p>当前可用目标包括 <strong><code>alpha</code></strong>（在线）、<strong>3 个 <code>repo_*</code> 项目</strong>以及 <strong><code>item_a</code> / <code>item_b</code> 工具</strong>，<strong>暂未配置 <code>beta</code> 目标</strong>，也没有可用的 <code>beta</code> 命令。</p>',
  );
  // 相邻行内代码夹带数字时不跨占位符边界错位替换
  assert.equal(markdown('`A` / `B`0`C`'), '<p><code>A</code> / <code>B</code>0<code>C</code></p>');
  assert.equal(markdown('**`A` / `B`0`C`**'), '<p><strong><code>A</code> / <code>B</code>0<code>C</code></strong></p>');
  assert.equal(markdown('`x`0`y`1`z`'), '<p><code>x</code>0<code>y</code>1<code>z</code></p>');
  // 代码内部保留原文并转义 HTML，不解析粗体、链接或标签
  assert.equal(
    markdown('前 **`a*b_c**d [x](https://e.com) <script>alert(1)</script>`** 后'),
    '<p>前 <strong><code>a*b_c**d [x](https://e.com) &lt;script&gt;alert(1)&lt;/script&gt;</code></strong> 后</p>',
  );
  // 多反引号代码段可包含单个反引号与 Markdown 符号
  assert.equal(markdown('**``code with ` tick * _``**'), '<p><strong><code>code with ` tick * _</code></strong></p>');
  // 未配对反引号保持原文，不影响后续粗体
  assert.equal(markdown('前 ` 未闭合 **重点**'), '<p>前 ` 未闭合 <strong>重点</strong></p>');
  // 用户输入中的占位符样式文本（含控制字符哨兵）不参与替换，不产生注入或损坏
  const literal = markdown('**`x`** 与 \u00000\u0000 及 \u00010\u0002 及 __CODE_0__ 及 {{CODE_0}}');
  assert.equal(literal, '<p><strong><code>x</code></strong> 与 \u00000\u0000 及 \u00010\u0002 及 __CODE_0__ 及 {{CODE_0}}</p>');
});

test('附件引用编码为同源路径，输入框增高至 220px 后复位', () => {
  const html = attachmentList([{ ref: 'artifact:pic/1', kind: 'image', name: '<图>.png', size: 2048 }]);
  assert.match(html, /src="\/assets\/artifact%3Apic%2F1" alt="&lt;图&gt;\.png"/);
  assert.match(html, /href="\/assets\/artifact%3Apic%2F1\?download=1" download/);
  const input = { style: {}, scrollHeight: 70 };
  for (const [height, expected] of [[70, '70px'], [340, '220px'], [24, '24px']]) {
    input.scrollHeight = height;
    composerSize(input);
    assert.equal(input.style.height, expected);
  }
});

test('前端页面禁止内联 style 属性', () => {
  const findInlineStyles = src => [...src.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)]
    .map(m => m[1] ?? m[2] ?? m[3] ?? '');
  assert.deepEqual(findInlineStyles('<div data-style="compact"></div>'), []);
  assert.deepEqual(findInlineStyles("<div style = 'margin:0'></div>"), ['margin:0']);

  const webJs = ['app.js', 'ui.js', 'capture.js', 'copilot.js', 'canvas.js', ...readdirSync(new URL('./pages/', here)).filter(f => f.endsWith('.js')).map(f => `pages/${f}`)];
  for (const file of webJs) {
    assert.deepEqual(findInlineStyles(read(file).toString()), [], `apps/web/${file} 不应包含内联 style= 属性（改用 data-css）`);
  }
});

test('app.css 不包含原始十六进制或颜色函数字面量', () => {
  const stripCommentsAndUrls = css => css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\burl\([^)]*\)/gi, 'url()');
  const rawColorRe = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/i;
  assert.doesNotMatch(stripCommentsAndUrls('filter: url(#fade);'), rawColorRe);
  assert.match(stripCommentsAndUrls('color: RGB(255 0 0);'), rawColorRe);
  assert.doesNotMatch(stripCommentsAndUrls(read('app.css').toString()), rawColorRe, 'apps/web/app.css 应使用 kit.css 颜色变量而非原始颜色字面量');
});

test('用户可见文案不回退到第二人称「等你确认」', () => {
  const files = [
    ['apps/web/model.js', read('model.js').toString()],
    ['apps/web/app.js', read('app.js').toString()],
    ...readdirSync(new URL('./pages/', here)).filter(f => f.endsWith('.js')).map(f => [`apps/web/pages/${f}`, read(`pages/${f}`).toString()]),
  ];
  for (const [label, src] of files) {
    assert.doesNotMatch(src, /(?:没有|不再)?等你确认/, `${label} 不应出现第二人称「等你确认」文案`);
  }
});

test('gen-ui.js 渲染全部 8 种组件、防 XSS、无内联 style 与裸色值', () => {
  const ctx = vm.createContext({ window: { OCTO_MARKDOWN: markdown } });
  vm.runInContext(read('gen-ui.js').toString(), ctx);
  const { renderUiBlock, validateUiForm } = ctx.window.OCTO_GENUI;
  const spec = {
    version: 1,
    title: '<script>alert(1)</script>',
    blocks: [
      { type: 'card', title: '方案 <A>', badge: '推荐', blocks: [{ type: 'stack', direction: 'horizontal', blocks: [{ type: 'text', content: '<img src=x onerror=alert(1)>', tone: 'accent' }, { type: 'kv', items: [{ label: 'K', value: 'V' }] }] }] },
      { type: 'metrics', items: [{ label: '延迟', value: '120ms', delta: '-10ms', tone: 'good' }] },
      { type: 'chart', kind: 'bar', title: '耗时', items: [{ label: '构建', value: 40, unit: 's', tone: 'accent' }] },
      { type: 'chart', kind: 'donut', title: '比例', items: [{ label: 'A', value: 30, unit: '%' }, { label: 'B', value: 70, unit: '%' }] },
      { type: 'actions', items: [{ id: 'ok', label: '确认', style: 'primary' }] },
      { type: 'form', fields: [{ name: 'env', label: '环境', type: 'select', required: true, options: [{ label: '生产', value: 'prod' }] }, { name: 'note', label: '备注', type: 'textarea' }, { name: 'mode', label: '模式', type: 'radio', options: [{ label: '快', value: 'fast' }] }, { name: 'agree', label: '同意', type: 'checkbox' }] },
    ],
  };
  const html = renderUiBlock(spec, { messageId: 42 });
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<script>|<img /);
  assert.doesNotMatch(html, /\bstyle=/i);
  assert.doesNotMatch(html, /#[0-9a-f]{3,8}\b|rgb\(/i);
  assert.match(html, /class="genui-bar-svg"/);
  assert.match(html, /class="genui-donut-svg"/);
  assert.match(html, /data-act="genui-action" data-msg="42" data-action="ok"/);
  assert.match(html, /data-act="genui-submit" data-ai-human-only="true" data-msg="42"/);

  const locked = renderUiBlock(spec, { messageId: 42, answer: { kind: 'action', action_id: 'ok', summary: '已选择：确认' } });
  assert.match(locked, /class="genui is-locked"/);
  assert.match(locked, /is-picked/);
  assert.match(locked, /已提交/);
  assert.equal(validateUiForm(spec, { env: '' }), '请填写必填项');
  assert.equal(validateUiForm(spec, { env: 'prod' }), null);

  // app.css 中 .genui* 规则同样禁止裸色值
  const css = read('app.css').toString();
  const genuiCss = css.slice(css.indexOf('/* 聊天内声明式交互块'));
  assert.doesNotMatch(genuiCss, /#[0-9a-f]{3,8}\b|rgb\(/i);
});

test('GenUI text 块按安全 Markdown 渲染并保留单行换行、列表与转义', () => {
  const ctx = vm.createContext({ window: { OCTO_MARKDOWN: markdown } });
  vm.runInContext(read('gen-ui.js').toString(), ctx);
  const render = content => ctx.window.OCTO_GENUI.renderUiBlock({
    version: 1,
    blocks: [{ type: 'text', content, tone: 'muted' }],
  }, { messageId: 7 });

  const bullets = '这是一张用于演示的卡片。\n• 申请事项：测试\n• 影响范围：无\n• 发起人：Admin';
  assert.equal(
    render(bullets),
    '<div class="genui" data-genui-msg="7"><div class="genui-text genui-tone-muted" translate="no"><p>这是一张用于演示的卡片。<br>• 申请事项：测试<br>• 影响范围：无<br>• 发起人：Admin</p></div></div>',
  );

  const md = render('说明 **重点 `git_*` 项**\n\n- 第一项\n- 第二项\n\n<script>alert(1)</script> [x](javascript:alert(1)) [ok](https://example.com)');
  assert.match(md, /<p>说明 <strong>重点 <code>git_\*<\/code> 项<\/strong><\/p>/);
  assert.match(md, /<ul><li>第一项<\/li><li>第二项<\/li><\/ul>/);
  assert.match(md, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(md, /<script|href="javascript:/);
  assert.match(md, /href="https:\/\/example\.com" target="_blank" rel="noopener noreferrer">ok<\/a>/);

  // 文本块内的 Markdown 段落、列表、代码需重置间距并继承色调与断词规则
  const css = read('app.css').toString();
  assert.match(css, /\.genui-text\s*>\s*\*\s*\{[^}]*margin:\s*0;/);
  assert.match(css, /\.genui-text\s+ul,\s*\.genui-text\s+ol\s*\{[^}]*padding-inline-start:/);
  assert.match(css, /\.genui-text\s+pre,\s*\.genui-text\s+:not\(pre\)\s*>\s*code\s*\{[^}]*background:\s*var\(--sunken\)/);
});

test('GenUI 卡片正文重复判定：按完整行与键值严格匹配，保留负号与边界且不导出内部辅助函数', () => {
  const ctx = vm.createContext({ window: { OCTO_MARKDOWN: markdown } });
  vm.runInContext(read('gen-ui.js').toString(), ctx);
  assert.equal('uiPlainText' in ctx.window.OCTO_GENUI, false);
  const { isRedundantBody } = ctx.window.OCTO_GENUI;

  const cardSpec = {
    version: 1,
    title: '发布申请',
    blocks: [{
      type: 'card',
      title: '发布申请',
      blocks: [
        { type: 'text', content: '发布申请\n• 应用：demo\n• 版本：v1.2' },
        { type: 'kv', items: [{ label: '申请人', value: 'Alice' }, { label: '金额调整', value: '100 元' }] },
      ],
    }],
  };

  // body 与卡片标题和文本块完全重复时抑制
  assert.equal(isRedundantBody('发布申请\n• 应用：demo\n• 版本：v1.2', cardSpec), true);
  assert.equal(isRedundantBody('• 发布申请\n- 应用：demo', cardSpec), true);
  // kv 键值被重复写进 body 也抑制
  assert.equal(isRedundantBody('申请人：Alice', cardSpec), true);
  assert.equal(isRedundantBody('金额调整：100 元', cardSpec), true);
  // 正负号差异绝不能误判重复而吞掉正文
  assert.equal(isRedundantBody('金额调整：-100 元', cardSpec), false);
  assert.equal(isRedundantBody('-100 元', cardSpec), false);
  // 局部子串或跨字段拼接不构成重复
  assert.equal(isRedundantBody('10', cardSpec), false);
  assert.equal(isRedundantBody('Alice金额调整', cardSpec), false);
  // 卡片之外的引导语或补充信息必须保留
  assert.equal(isRedundantBody('请确认以下发布单：', cardSpec), false);
  assert.equal(isRedundantBody('请确认以下发布单：\n• 应用：demo\n• 版本：v1.2', cardSpec), false);
  assert.equal(isRedundantBody('补充：请在下班前完成审批', cardSpec), false);
  // 没有卡片文案或空 body 不触发抑制
  assert.equal(isRedundantBody('', cardSpec), false);
  assert.equal(isRedundantBody('发布申请', {}), false);
});

test('截屏与录屏：控制栏图标、选区与标注计算、视频附件展示和无音频当前页共享约束', () => {
  const ctx = vm.createContext({ window: {}, navigator: {}, console });
  vm.runInContext(read('capture.js').toString(), ctx);
  const C = ctx.window.OCTO_CAPTURE;
  const plain = value => JSON.parse(JSON.stringify(value));
  // 选区：反向拖动归一化、裁到视口、整体拖动不出界、八个方向缩放、边角命中。
  assert.deepEqual(plain(C.normRect(50, 40, 10, 20)), { x: 10, y: 20, w: 40, h: 20 });
  assert.deepEqual(plain(C.fitRect({ x: -10, y: 5, w: 60, h: 900 }, 800, 600)), { x: 0, y: 5, w: 50, h: 595 });
  assert.deepEqual(plain(C.moveRect({ x: 700, y: 10, w: 200, h: 100 }, 300, -50, 1000, 600)), { x: 800, y: 0, w: 200, h: 100 });
  assert.deepEqual(plain(C.resizeRect({ x: 10, y: 10, w: 100, h: 50 }, 'se', 20, 10)), { x: 10, y: 10, w: 120, h: 60 });
  assert.deepEqual(plain(C.resizeRect({ x: 10, y: 10, w: 100, h: 50 }, 'w', 150, 0)), { x: 110, y: 10, w: 50, h: 50 });
  const r = { x: 100, y: 100, w: 200, h: 100 };
  assert.deepEqual(['nw', 'n', 'e', 'se', 'inside', 'outside'], [[100, 100], [200, 98], [303, 150], [299, 201], [200, 150], [10, 10]].map(([x, y]) => C.hitTest(r, x, y)));
  assert.equal(C.hitTest(null, 1, 1), 'outside');
  // 工具条：下方右对齐，底部放不下翻到上方，全屏选区落在右下角内侧。
  assert.deepEqual(plain(C.barPos(r, 1000, 800, 240, 40)), { x: 60, y: 208 });
  assert.deepEqual(plain(C.barPos({ x: 0, y: 500, w: 100, h: 90 }, 1000, 600, 240, 40)), { x: 0, y: 452 });
  assert.deepEqual(plain(C.barPos({ x: 0, y: 0, w: 1000, h: 800 }, 1000, 800, 240, 40)), { x: 752, y: 752 });
  assert.equal(C.isFullRect({ x: 0, y: 0, w: 1000, h: 800 }, 1000, 800), true);
  assert.equal(C.isFullRect({ x: 10, y: 0, w: 990, h: 800 }, 1000, 800), false);
  // 裁剪：CSS 像素按画面实际像素换算（2 倍屏），录屏画布宽高取偶数。
  assert.deepEqual(plain(C.cropBox({ x: 10, y: 20, w: 101, h: 50 }, 800, 600, 1600, 1200)), { sx: 2, sy: 2, x: 20, y: 40, w: 202, h: 100 });
  assert.equal(C.even(101), 102);
  // 标注：矩形、箭头、画笔按顺序画出；箭头两翼对称。
  const calls = [];
  const fake = new Proxy({}, { get: (_t, k) => (...a) => calls.push([k, ...a]), set: (_t, k, v) => (calls.push([`=${String(k)}`, v]), true) });
  C.drawShapes(fake, [{ type: 'rect', a: { x: 30, y: 30 }, b: { x: 10, y: 10 } }, { type: 'arrow', a: { x: 0, y: 0 }, b: { x: 100, y: 0 } }, { type: 'pen', pts: [{ x: 1, y: 1 }, { x: 2, y: 3 }] }], 'var-color');
  assert.deepEqual(calls.filter(c => c[0] === 'rect'), [['rect', 10, 10, 20, 20]]);
  assert.equal(calls.filter(c => c[0] === 'stroke').length, 3);
  assert.ok(calls.some(c => c[0] === '=strokeStyle' && c[1] === 'var-color'));
  const [left, right] = C.arrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 12);
  assert.ok(left.x < 100 && Math.abs(left.y + right.y) < 1e-9 && Math.abs(left.x - right.x) < 1e-9);
  // 编码与文件名、计时。
  assert.equal(C.pickMime(t => t === 'video/webm' || t === 'video/mp4'), 'video/webm');
  assert.equal(C.pickMime(t => t === 'video/mp4'), 'video/mp4');
  assert.equal(C.pickMime(() => false), '');
  const at = new Date(2026, 11, 6, 1, 2, 3);
  assert.equal(C.fileName('shot', 'image/png', at), 'screenshot-20261206-010203.png');
  assert.equal(C.fileName('rec', 'video/webm', at), 'recording-20261206-010203.webm');
  assert.equal(C.fileName('rec', 'video/mp4', at), 'recording-20261206-010203.mp4');
  assert.deepEqual([0, 8_400, 65_000, 3_600_000].map(C.clock), ['00:00', '00:08', '01:05', '60:00']);
  assert.equal(C.errorText(Object.assign(new Error('x'), { name: 'NotAllowedError' }), '截屏失败，请重试。'), '未获得屏幕共享权限，已取消');
  // 非安全上下文直接提示，不发起共享，也不留会话。
  const errors = [];
  C.record({ onError: m => errors.push(m) });
  assert.deepEqual(errors, ['录屏需要通过 localhost 或 HTTPS 访问']);
  assert.equal(C.busy(), false);
  assert.equal(C.recording(), null);

  const src = read('capture.js').toString();
  assert.match(src, /video: \{ displaySurface: 'browser' \}, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude'/);
  assert.doesNotMatch(src, /getUserMedia|audio: true/);
  assert.match(src, /captureStream\(30\)/);
  assert.doesNotMatch(src, /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/i);
  for (const css of [read('app.css').toString(), read('kit.css').toString()]) assert.doesNotMatch(css.slice(css.indexOf('/* 当前页截屏与录屏')), /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/i);

  // 视频草稿使用缩略图按钮，消息中保留内联播放器。
  const draft = attachmentList([{ ref: 'artifact:rec/1', kind: 'video', name: '<录屏>.webm', size: 4096 }], true);
  assert.match(draft, /<button[^>]*data-act="asset-preview" data-kind="video"[^>]*><video[^>]*src="\/assets\/artifact%3Arec%2F1" muted playsinline[^>]*><\/video><span class="asset-play">/);
  const video = lightbox({ kind: 'video', name: '<录屏>.webm', url: '/assets/rec', download: '/assets/rec?download=1' });
  assert.match(video, /aria-label="视频预览"[^]*href="\/assets\/rec\?download=1" download[^]*<video[^>]*controls autoplay playsinline aria-label="&lt;录屏&gt;\.webm"/);
  assert.doesNotMatch(video, /data-act="asset-zoom"/);
  const image = { kind: 'image', name: '截图.png', url: '/assets/shot', download: '/assets/shot?download=1' };
  for (const zoom of [false, true]) assert.match(lightbox({ ...image, zoom }), new RegExp(`data-act="asset-zoom"[^>]*aria-pressed="${zoom}"[^]*<img src="/assets/shot"`));
  const sent = attachmentList([{ ref: 'artifact:rec/1', kind: 'video', name: 'r.webm', size: 4096 }]);
  assert.match(sent, /<video class="attachment-video" src="\/assets\/artifact%3Arec%2F1" controls playsinline preload="metadata"/);
  assert.doesNotMatch(attachmentList([{ name: 'r.webm', size: 1, kind: 'video', pending: true }], true), /<video/);

  // 控制栏：截屏、录屏两个图标和录制中的红点计时器 + 停止按钮，且不再回退到当前激活频道。
  const source = read('app.js').toString();
  assert.match(source, /class="composer">[^]*?\$\{attachmentList\(t\.attachments, true\)\}\s*\$\{runbar\([^)]*\)\}[^]*?class="composer-box"/);
  assert.match(source, /icon\('run-shot', '取消截屏', I\.x, 'is-active', false, true\)/);
  assert.match(source, /icon\('run-shot', '截屏', I\.scissors/);
  assert.match(source, /icon\('run-record', '录屏', I\.record/);
  assert.match(source, /<span class="cap-rec" role="status" aria-label="正在录屏"><span class="cap-rec-dot" aria-hidden="true"><\/span><span id="cap-timer" translate="no">/);
  assert.match(source, /icon\('run-record-stop', '停止录屏', I\.recStop, 'is-danger'\)/);
  assert.match(source, /addAttachments\(\[file\], ch\)/);
  assert.doesNotMatch(source, /tabOf\(ch\) \?\? tabOf\(/);
  assert.doesNotMatch(source, /tabOf\(ch\) \? ch :/);
});

test('截屏与录屏回归：HTTP 截屏、仅当前页录屏、导出期 Esc 丢弃、resize 取消、超 10 MiB 拒收', async () => {
  function makeCaptureEnv({ displaySurface = 'browser', cropToImpl = null, secure = true, decode = null, toBlob = null, recorderChunks = null } = {}) {
    const winListeners = new Map(), docListeners = new Map();
    const listen = (map, type, fn) => { (map.get(type) ?? map.set(type, new Set()).get(type)).add(fn); };
    const unlisten = (map, type, fn) => { map.get(type)?.delete(fn); };
    const emit = (map, type, evt = {}) => { for (const fn of [...(map.get(type) ?? [])]) fn(evt); };
    const drawCalls = [];
    const makeEl = tag => {
      const attrs = new Map(), classes = new Set(), listeners = new Map(), children = [];
      const el = {
        tagName: tag.toUpperCase(),
        style: {},
        dataset: {},
        hidden: false,
        disabled: false,
        width: 0,
        height: 0,
        videoWidth: 800,
        videoHeight: 600,
        offsetWidth: 160,
        offsetHeight: 36,
        className: '',
        innerHTML: '',
        textContent: '',
        removed: false,
        classList: { add: c => classes.add(c), remove: c => classes.delete(c), toggle: (c, v) => (v === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : v ? classes.add(c) : classes.delete(c)), contains: c => classes.has(c) },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: k => attrs.get(k) ?? null,
        addEventListener: (t, f) => listen(listeners, t, f),
        removeEventListener: (t, f) => unlisten(listeners, t, f),
        dispatch: (t, e = {}) => emit(listeners, t, e),
        focus() {},
        remove() { el.removed = true; },
        replaceWith(other) { el.replacedWith = other; },
        getContext: () => ({
          drawImage(...a) { drawCalls.push(['drawImage', ...a]); },
          fillRect() {}, setTransform() {}, clearRect() {}, save() {}, restore() {},
          beginPath() {}, rect(...a) { drawCalls.push(['rect', ...a]); }, clip() {}, moveTo() {}, lineTo() {},
          stroke() { drawCalls.push(['stroke']); },
        }),
        toBlob(cb) { if (toBlob) toBlob(cb); else cb(new Blob(['png'], { type: 'image/png' })); },
        querySelector(sel) {
          if (!children._bySel) {
            const bar = makeEl('div'), selBox = makeEl('div'), size = makeEl('span'), ink = makeEl('canvas'), undo = makeEl('button');
            children._bySel = { '.cap-bar': bar, '.cap-sel': selBox, '.cap-size': size, '.cap-ink': ink, '[data-cap="undo"]': undo };
          }
          return children._bySel[sel] ?? makeEl('div');
        },
        querySelectorAll: () => [],
      };
      return el;
    };
    const appended = [];
    const trackListeners = new Map();
    const track = {
      readyState: 'live',
      stopped: 0,
      getSettings: () => (displaySurface === undefined ? {} : { displaySurface }),
      stop() { track.stopped += 1; track.readyState = 'ended'; },
      addEventListener: (t, f) => listen(trackListeners, t, f),
      removeEventListener: (t, f) => unlisten(trackListeners, t, f),
      emitEnded() { track.readyState = 'ended'; emit(trackListeners, 'ended'); },
      ...(cropToImpl ? { cropTo: cropToImpl } : {}),
    };
    const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
    let displayOpts = null;
    const recorders = [];
    class FakeRecorder {
      static isTypeSupported(t) { return t === 'video/webm'; }
      constructor() { this.state = 'inactive'; this.listeners = new Map(); recorders.push(this); }
      addEventListener(t, f) { listen(this.listeners, t, f); }
      start() {
        this.state = 'recording';
        if (recorderChunks) {
          queueMicrotask(() => {
            for (const chunk of recorderChunks) emit(this.listeners, 'dataavailable', { data: chunk });
            if (this.state === 'recording') this.stop();
          });
        }
      }
      stop() {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        queueMicrotask(() => emit(this.listeners, 'stop'));
      }
    }
    let imageUrl;
    const clone = makeEl('html');
    const cloneBody = makeEl('body');
    clone.querySelector = sel => (sel === 'body' ? cloneBody : { append() {} });
    const bodyClasses = new Set();
    const ctx = {
      console,
      Blob,
      File,
      Date,
      Math,
      setInterval: () => 1,
      clearInterval() {},
      Image: class {
        set src(url) { imageUrl = url; }
        decode() { return decode ? decode() : Promise.resolve(); }
      },
      XMLSerializer: class { serializeToString() { return '<html xmlns="http://www.w3.org/1999/xhtml" data-theme="dark"/>'; } },
      getComputedStyle: () => ({ colorScheme: 'dark', fontFamily: 'Inter, sans-serif', fontSize: '14px', fontWeight: '400', lineHeight: '21px', backgroundColor: 'rgb(20, 20, 20)', getPropertyValue: () => 'oklch(0.6 0.2 25)' }),
      MediaRecorder: FakeRecorder,
      ...(cropToImpl ? { CropTarget: { fromElement: async el => ({ el }) } } : {}),
      document: {
        documentElement: { tagName: 'HTML', cloneNode: () => clone, querySelectorAll: () => [] },
        styleSheets: [],
        body: {
          append(el) { appended.push(el); },
          classList: { add: c => bodyClasses.add(c), remove: c => bodyClasses.delete(c), contains: c => bodyClasses.has(c) },
        },
        createElement: makeEl,
        addEventListener: (t, f) => listen(docListeners, t, f),
        removeEventListener: (t, f) => unlisten(docListeners, t, f),
      },
      navigator: secure ? { mediaDevices: { async getDisplayMedia(opts) { displayOpts = opts; return stream; } } } : {},
      isSecureContext: secure,
      innerWidth: 1000,
      innerHeight: 800,
      devicePixelRatio: 1,
      addEventListener: (t, f) => listen(winListeners, t, f),
      removeEventListener: (t, f) => unlisten(winListeners, t, f),
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(read('capture.js').toString(), ctx);
    return {
      C: ctx.window.OCTO_CAPTURE,
      track,
      appended,
      bodyClasses,
      cloneBody,
      drawCalls,
      getImageUrl: () => imageUrl,
      recorders,
      getDisplayOpts: () => displayOpts,
      emitWin: (t, e) => emit(winListeners, t, e),
      emitDoc: (t, e) => emit(docListeners, t, e),
      winListenerCount: t => winListeners.get(t)?.size ?? 0,
    };
  }

  function startPageRecording(env, opts) {
    env.C.record(opts);
    const click = (cap, mode) => env.appended[0].dispatch('click', { target: { closest: () => ({ dataset: { cap, mode }, disabled: false }) } });
    click('mode', 'page');
    click('start');
  }

  // 原生共享只由录屏触发，拒收整个显示器或其他标签页。
  for (const flags of [{ displaySurface: 'monitor' }, { cropToImpl: () => Promise.reject(new Error('wrong tab')) }]) {
    const env = makeCaptureEnv(flags), errors = [];
    startPageRecording(env, { onError: m => errors.push(m), onFile: assert.fail });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.getDisplayOpts().audio, false);
    assert.equal(env.getDisplayOpts().preferCurrentTab, true);
    assert.deepEqual(errors, ['请只选择当前 Octopus 标签页']);
    assert.ok(env.track.stopped >= 1);
    assert.equal(env.C.busy(), false);
  }

  // 无安全上下文时打开截屏覆层：默认全屏选区、无不透明底图遮挡、不触发 DOM 序列化，点取消按钮可退出并还原状态。
  {
    const env = makeCaptureEnv({ secure: false });
    let changes = 0;
    const cancelBtn = { getBoundingClientRect: () => ({ left: 820, top: 720, right: 854, bottom: 754, width: 34, height: 34 }) };
    env.C.screenshot({ onError: assert.fail, onChange: () => { changes += 1; }, cancelTarget: () => cancelBtn });
    assert.equal(env.getDisplayOpts(), null);
    assert.equal(env.getImageUrl(), undefined);
    const layer = env.appended[0];
    assert.equal(layer.className, 'cap-layer is-shot');
    assert.doesNotMatch(layer.innerHTML, /cap-shot/);
    assert.match(layer.innerHTML, /cap-ink/);
    const sel = layer.querySelector('.cap-sel');
    assert.deepEqual({ left: sel.style.left, top: sel.style.top, width: sel.style.width, height: sel.style.height }, { left: '0px', top: '0px', width: '1000px', height: '800px' });
    assert.equal(sel.classList.contains('is-full'), true);
    assert.equal(layer.querySelector('.cap-bar').hidden, false);
    assert.equal(env.C.busy(), true);
    assert.equal(env.C.screenshotting(), true);
    assert.equal(env.bodyClasses.has('is-capturing-shot'), true);
    // 悬停并点击工具栏取消图标，直接退出且全程不触发 DOM 序列化。
    layer.dispatch('pointermove', { clientX: 830, clientY: 730 });
    assert.equal(layer.dataset.cursor, 'pointer');
    layer.dispatch('pointerdown', { button: 0, clientX: 830, clientY: 730, pointerId: 1, preventDefault() {}, target: { closest: () => null } });
    layer.dispatch('pointerup', { type: 'pointerup', clientX: 830, clientY: 730 });
    assert.equal(env.C.busy(), false);
    assert.equal(env.C.screenshotting(), false);
    assert.equal(env.bodyClasses.has('is-capturing-shot'), false);
    assert.equal(layer.removed, true);
    assert.equal(env.getImageUrl(), undefined);
    assert.equal(changes, 2);
  }

  // 确认导出时隐藏覆层、按计算字体序列化页面并合成标注输出 PNG。
  {
    const env = makeCaptureEnv({ secure: false });
    const files = [];
    env.C.screenshot({ onError: assert.fail, onFile: f => files.push(f) });
    const layer = env.appended[0];
    layer.dispatch('click', { target: { closest: () => ({ dataset: { cap: 'tool', tool: 'rect' }, disabled: false }) } });
    layer.dispatch('pointerdown', { button: 0, clientX: 20, clientY: 20, pointerId: 1, preventDefault() {}, target: { closest: () => null } });
    layer.dispatch('pointermove', { clientX: 120, clientY: 120 });
    layer.dispatch('pointerup', {});
    layer.dispatch('click', { target: { closest: () => ({ dataset: { cap: 'done' }, disabled: false }) } });
    await new Promise(r => setImmediate(r));
    assert.equal(layer.style.visibility, 'hidden');
    assert.match(env.getImageUrl(), /^data:image\/svg\+xml;charset=utf-8,/);
    assert.match(decodeURIComponent(env.getImageUrl()), /<svg[^>]*data-theme="dark"[^>]*><foreignObject[^>]*><html[^>]*data-theme="dark"/);
    assert.equal(env.cloneBody.style.fontFamily, 'Inter, sans-serif');
    assert.ok(env.drawCalls.some(c => c[0] === 'rect' && c[1] === 20 && c[2] === 20 && c[3] === 100 && c[4] === 100));
    assert.equal(files.length, 1);
    assert.equal(files[0].type, 'image/png');
    assert.match(files[0].name, /^screenshot-\d{8}-\d{6}\.png$/);
    assert.equal(env.C.busy(), false);
  }

  // 导出解码期间取消，绝不触发迟到的 onFile。
  {
    let finish;
    const env = makeCaptureEnv({ secure: false, decode: () => new Promise(r => { finish = r; }) });
    const files = [];
    env.C.screenshot({ onError: assert.fail, onFile: f => files.push(f) });
    const layer = env.appended[0];
    layer.dispatch('click', { target: { closest: () => ({ dataset: { cap: 'done' }, disabled: false }) } });
    assert.equal(typeof finish, 'function');
    env.C.cancel();
    finish();
    await new Promise(r => setImmediate(r));
    assert.equal(env.C.busy(), false);
    assert.deepEqual(files, []);
  }

  // P1-3: 截图导出 toBlob 期间按 Esc，迟到的 toBlob 回调绝不触发 onFile
  {
    let finishBlob;
    const env = makeCaptureEnv({ toBlob: cb => { finishBlob = cb; } });
    const files = [];
    env.C.screenshot({ onError() {}, onFile: f => files.push(f) });
    assert.equal(env.C.busy(), true);
    const layer = env.appended[0];
    // 在默认全屏选区上重新框选一块子区域并点击完成，进入异步 toBlob
    layer.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10, pointerId: 1, preventDefault() {}, target: { closest: () => null } });
    layer.dispatch('pointermove', { clientX: 110, clientY: 110 });
    layer.dispatch('pointerup', {});
    layer.dispatch('click', { target: { closest: () => ({ dataset: { cap: 'done' }, disabled: false }) } });
    await new Promise(r => setImmediate(r));
    assert.equal(typeof finishBlob, 'function');
    // 导出尚未完成时按 Esc
    env.emitDoc('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
    assert.equal(env.C.busy(), false);
    assert.equal(layer.removed, true);
    // 迟到的 toBlob 回调回来
    finishBlob(new Blob(['png'], { type: 'image/png' }));
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(files, []);
  }

  // P1-4: 截图覆层打开期间窗口 resize，干净取消并提示重新截屏
  {
    const env = makeCaptureEnv();
    const errors = [];
    await env.C.screenshot({ onError: m => errors.push(m), onFile() {} });
    assert.equal(env.C.busy(), true);
    assert.equal(env.winListenerCount('resize'), 1);
    env.emitWin('resize');
    assert.equal(env.C.busy(), false);
    assert.equal(env.appended[0].removed, true);
    assert.equal(env.winListenerCount('resize'), 0);
    assert.deepEqual(errors, ['窗口尺寸已变化，请重新截屏']);
  }

  // P1-5: 录屏最终超过 10 MiB 时拒绝添加并报错，不被“已自动停止”掩盖
  {
    const maxBytes = 10 * 1024 * 1024;
    const env = makeCaptureEnv({
      recorderChunks: [new Blob([new Uint8Array(maxBytes - 512 * 1024)]), new Blob([new Uint8Array(1024 * 1024)])],
    });
    const errors = [], files = [];
    startPageRecording(env, { maxBytes, onError: m => errors.push(m), onFile: (f, info) => files.push({ f, info }) });
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(files, []);
    assert.deepEqual(errors, ['录屏超过 10 MiB，未添加，请缩短后重录']);
    assert.equal(env.C.busy(), false);
  }
});

test('canvas.js 单源桥接脚本、call/callBatch 并发限流、source 校验与授权面板渲染', async () => {
  const listeners = new Map();
  const win = {
    addEventListener: (t, fn) => {
      const set = listeners.get(t) ?? new Set();
      set.add(fn);
      listeners.set(t, set);
    },
    removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
    OCTO_I18N: { t: s => s },
    console,
    Date,
    Math,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Error,
    setTimeout,
    clearTimeout,
  };
  win.window = win;
  vm.createContext(win);
  vm.runInContext(read('canvas.js').toString(), win);
  const C = win.OCTO_CANVAS;
  assert.equal(typeof C.buildBridgeScript, 'function');

  // 1. 单源桥接脚本包含 call / callBatch，且绝不暴露 requestGrants / capabilities
  const script = C.buildBridgeScript('cnv_1', 2, 'full');
  assert.ok(script.includes('canvasId="cnv_1"'));
  assert.ok(script.includes('mode="full"'));
  assert.ok(script.includes('call:function'));
  assert.ok(script.includes('callBatch:function'));
  assert.ok(!script.includes('requestGrants'));
  assert.ok(!script.includes('capabilities'));

  // 2. createCanvasBridge：伪造 source 被忽略、批量 > 5 被拒绝、单画布并发上限 6 返回 CONCURRENCY_LIMIT
  const replies = [];
  const fakeWin = {
    postMessage(msg) { replies.push(msg); },
  };
  const fakeFrame = {
    isConnected: true,
    contentWindow: fakeWin,
    dataset: { canvasId: 'cnv_1', canvasVersion: '2' },
    getAttribute(k) { return k === 'data-canvas-id' ? 'cnv_1' : k === 'data-canvas-version' ? '2' : null; },
  };
  const pendingResolvers = [];
  const bridge = C.createCanvasBridge({
    win,
    doc: { querySelectorAll: () => [fakeFrame] },
    onCall(payload) {
      return new Promise(resolve => {
        pendingResolvers.push({ payload, resolve });
      });
    },
  });
  bridge.syncFrames();
  const emitMsg = (data, source) => {
    for (const fn of [...(listeners.get('message') ?? [])]) fn({ data, source });
  };

  // 伪造 source 不应触发 onCall
  emitMsg({ type: 'octopus.canvas.call', canvasId: 'cnv_1', request_id: 'bad-src', cmd: 'canvas.list', args: {} }, {});
  assert.equal(pendingResolvers.length, 0);
  assert.equal(replies.length, 0);

  // callBatch 超过 5 条直接回 INVALID_ARGUMENTS
  emitMsg({
    type: 'octopus.canvas.call_batch',
    canvasId: 'cnv_1',
    request_id: 'too-many',
    items: [1, 2, 3, 4, 5, 6].map(n => ({ id: `i${n}`, cmd: 'canvas.list', args: {} })),
  }, fakeWin);
  await new Promise(r => setImmediate(r));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].ok, false);
  assert.equal(replies[0].error.code, 'INVALID_ARGUMENTS');
  assert.equal(pendingResolvers.length, 0);

  // 连续发起 6 个请求：全局同时挂起的 onCall 连接数不超过 4（第 5/6 个排队），第 7 个立刻返回 CONCURRENCY_LIMIT
  for (let i = 1; i <= 6; i++) {
    emitMsg({ type: 'octopus.canvas.call', canvasId: 'cnv_1', request_id: `r${i}`, cmd: 'canvas.list', args: {} }, fakeWin);
  }
  await new Promise(r => setImmediate(r));
  assert.equal(pendingResolvers.length, 4);
  emitMsg({ type: 'octopus.canvas.call', canvasId: 'cnv_1', request_id: 'r7', cmd: 'canvas.list', args: {} }, fakeWin);
  await new Promise(r => setImmediate(r));
  const limitReply = replies.find(r => r.request_id === 'r7');
  assert.ok(limitReply);
  assert.equal(limitReply.ok, false);
  assert.equal(limitReply.error.code, 'CONCURRENCY_LIMIT');

  // 释放前 4 个请求后，排队的第 5/6 个自动启动并回包
  for (const item of pendingResolvers.splice(0, 4)) item.resolve({ ok: true, data: { ok: true } });
  await new Promise(r => setImmediate(r));
  assert.equal(pendingResolvers.length, 2);
  for (const item of pendingResolvers.splice(0, 2)) item.resolve({ ok: true, data: { ok: true } });
  await new Promise(r => setImmediate(r));
  assert.equal(replies.filter(r => r.ok === true).length, 6);

  // 超时、abortCanvas（关闭画布）与 pruneDisconnected（iframe 断连）均应触发 signal.abort() 并释放并发配额
  emitMsg({ type: 'octopus.canvas.call', canvasId: 'cnv_1', request_id: 'r-timeout', cmd: 'canvas.list', args: {}, timeout_ms: 25 }, fakeWin);
  await new Promise(r => setImmediate(r));
  assert.equal(pendingResolvers.length, 1);
  const timeoutSignal = pendingResolvers[0].payload.signal;
  assert.equal(timeoutSignal.aborted, false);
  await new Promise(r => setTimeout(r, 45));
  assert.equal(timeoutSignal.aborted, true);
  assert.equal(replies.find(r => r.request_id === 'r-timeout')?.error?.code, 'TIMEOUT');
  pendingResolvers.length = 0;

  emitMsg({ type: 'octopus.canvas.call', canvasId: 'cnv_1', request_id: 'r-close', cmd: 'canvas.list', args: {} }, fakeWin);
  await new Promise(r => setImmediate(r));
  const closeSignal = pendingResolvers[0].payload.signal;
  bridge.abortCanvas('cnv_1');
  assert.equal(closeSignal.aborted, true);
  assert.equal(replies.find(r => r.request_id === 'r-close')?.error?.code, 'ABORTED');
  pendingResolvers.length = 0;

  emitMsg({ type: 'octopus.canvas.call', canvasId: 'cnv_1', request_id: 'r-disconnect', cmd: 'canvas.list', args: {} }, fakeWin);
  await new Promise(r => setImmediate(r));
  const disconnectSignal = pendingResolvers[0].payload.signal;
  fakeFrame.isConnected = false;
  bridge.syncFrames();
  assert.equal(disconnectSignal.aborted, true);
  pendingResolvers.length = 0;
  bridge.destroy();

  // 3. renderCanvasStage：0 条授权时不显示 0 徽标；有授权且展开时渲染撤销按钮
  const canvasObj = { id: 'cnv_1', title: '测试看板', kind: 'html', current_version: 2, version: 2, versions: [{ version: 2 }] };
  const htmlEmpty = C.renderCanvasStage(canvasObj, { src: '/canvas/sandbox?id=cnv_1', grants: [], grantsOpen: false });
  assert.ok(htmlEmpty.includes('data-act="canvas-grants-toggle"'));
  assert.ok(!htmlEmpty.includes('canvas-grants-bar'));
  assert.ok(!htmlEmpty.includes('(0)'));

  const htmlOpen = C.renderCanvasStage(canvasObj, {
    src: '/canvas/sandbox?id=cnv_1',
    grantsOpen: true,
    grants: [{ id: 'cvg_abc', cmd: 'demo.write', target: 'item-1', canvas_version: 2, scope: 'canvas_version' }],
  });
  assert.ok(htmlOpen.includes('canvas-grants-bar'));
  assert.ok(htmlOpen.includes('data-act="canvas-grant-revoke"'));
  assert.ok(htmlOpen.includes('data-grant-id="cvg_abc"'));
  assert.ok(htmlOpen.includes('demo.write'));

  // 4. Batch 3A: sanitizeCanvasError 脱敏与截断、formatFixMessage、octopus.canvas.error 桥接、固定与修复按钮渲染
  assert.equal(typeof C.sanitizeCanvasError, 'function');
  assert.equal(typeof C.formatFixMessage, 'function');
  const redacted = C.sanitizeCanvasError('TypeError: Bearer sk-secret-12345 token=abc999 api_key: xyz111 cookie=sid=999\nline2');
  assert.ok(!redacted.includes('sk-secret-12345'));
  assert.ok(!redacted.includes('abc999'));
  assert.ok(!redacted.includes('xyz111'));
  assert.ok(!redacted.includes('sid=999'));
  assert.ok(redacted.includes('[REDACTED]'));
  const redactionCases = [
    ['TypeError: oct_example123 sk-example123 ocn_example123 pk-example123', 'TypeError: [REDACTED] [REDACTED] [REDACTED] [REDACTED]'],
    ['tok-example123 ghp_example123 glpat-example123', '[REDACTED] [REDACTED] [REDACTED]'],
    ['Basic dXNlcjpwd2Q= Bearer sample+/==', 'Basic [REDACTED] Bearer [REDACTED]'],
    ['x-api-key=sample123 service.client_secret: example123 db-password=example789 SESSION_TOKEN=abc123', 'x-api-key=[REDACTED] service.client_secret=[REDACTED] db-password=[REDACTED] SESSION_TOKEN=[REDACTED]'],
    ['Error: https://example.test/path?a=b wss://example.test/socket http://example.test/ ws://example.test/', 'Error: [REDACTED] [REDACTED] [REDACTED] [REDACTED]'],
    ['Error: wrong type\r\n    at fn (https://example.test/script:3)\n    at caller (private.js:8)', 'Error: wrong type'],
    ['TypeError: bad object at fn (private.js:9)', 'TypeError: bad object'],
  ];
  const sandboxEvents = new Map(), sandboxErrors = [];
  const sandbox = {
    parent: { postMessage: msg => sandboxErrors.push(msg) },
    addEventListener: (type, cb) => sandboxEvents.set(type, cb),
    document: { readyState: 'loading', addEventListener() {} },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(script.replace(/^<script>|<\/script>$/g, ''), sandbox);
  for (const [raw, expected] of redactionCases) {
    assert.equal(C.sanitizeCanvasError(raw), expected);
    sandboxEvents.get('error')({ message: raw });
    assert.equal(sandboxErrors.at(-1)?.type, 'octopus.canvas.error');
    assert.equal(sandboxErrors.at(-1)?.message, expected);
  }
  const longErr = C.sanitizeCanvasError('x'.repeat(400));
  assert.ok(longErr.length <= 241);

  const fixNoErr = C.formatFixMessage({ id: 'cnv_1', title: '测试看板', version: 2, error: '' });
  assert.ok(fixNoErr.includes('测试看板') && fixNoErr.includes('cnv_1') && fixNoErr.includes('v2'));
  const fixWithErr = C.formatFixMessage({ id: 'cnv_1', title: '测试看板', version: 2, error: 'ReferenceError: foo is not defined' });
  assert.ok(fixWithErr.includes('ReferenceError: foo is not defined'));

  const htmlPinnedErr = C.renderCanvasStage(canvasObj, {
    src: '/canvas/sandbox?id=cnv_1',
    pinned: true,
    runtimeError: 'TypeError: Cannot read properties of null',
  });
  assert.ok(htmlPinnedErr.includes('data-act="canvas-pin"'));
  assert.ok(htmlPinnedErr.includes('data-pinned="1"'));
  assert.ok(htmlPinnedErr.includes('取消固定'));
  assert.ok(htmlPinnedErr.includes('data-act="canvas-fix"'));
  assert.ok(htmlPinnedErr.includes('修复异常'));
  assert.ok(htmlPinnedErr.includes('canvas-stage-errbar'));
  assert.ok(htmlPinnedErr.includes('TypeError: Cannot read properties of null'));

  // octopus.canvas.error 仅接受来自已挂载画布 iframe 的错误并做宿主侧脱敏
  const errEvents = [];
  const errFrame = { dataset: { canvasId: 'cnv_1' }, isConnected: true, contentWindow: { postMessage() {} } };
  const errBridge = C.createCanvasBridge({
    win,
    doc: { querySelectorAll: () => [errFrame] },
    onError: payload => errEvents.push(payload),
  });
  emitMsg({ type: 'octopus.canvas.error', canvasId: 'cnv_1', message: 'Boom Bearer secret_tok_999' }, errFrame.contentWindow);
  emitMsg({ type: 'octopus.canvas.error', canvasId: 'cnv_1', message: 'Untrusted source' }, {});
  assert.equal(errEvents.length, 1);
  assert.equal(errEvents[0].canvasId, 'cnv_1');
  assert.ok(!errEvents[0].message.includes('secret_tok_999'));
  assert.ok(errEvents[0].message.includes('[REDACTED]'));
  errBridge.destroy();
});


test('P1-6：时间线增量更新 patchTimeline 保留未变化的 <video> 元素实例', () => {
  const appSrc = read('app.js').toString();
  const fnMatch = appSrc.match(/function patchTimeline\(oldScroll, nextScroll\) \{[\s\S]*?\n\}\n/);
  assert.ok(fnMatch, '未找到 patchTimeline 函数');
  const patchTimeline = new Function(`${fnMatch[0]}; return patchTimeline;`)();

  const makeVideo = src => {
    const v = {
      tagName: 'VIDEO',
      src,
      paused: false,
      currentTime: 4.2,
      getAttribute: k => (k === 'src' ? src : null),
      replaceWith(other) { v._parent.videos[v._idx] = other; },
    };
    return v;
  };
  const makeMsg = (mark, html, videos = []) => {
    const node = {
      dataset: { mark },
      outerHTML: html,
      videos: videos.map((v, idx) => { v._parent = null; v._idx = idx; return v; }),
      querySelectorAll: () => node.videos,
      remove() {
        const idx = node.parentNode.children.indexOf(node);
        if (idx >= 0) node.parentNode.children.splice(idx, 1);
      },
    };
    node.videos.forEach(v => { v._parent = node; });
    return node;
  };
  const makeTl = items => {
    const tl = {
      classList: { contains: c => c === 'tl' },
      children: [...items],
      get childNodes() { return tl.children; },
      get firstChild() { return tl.children[0] ?? null; },
      insertBefore(node, ref) {
        const cur = tl.children.indexOf(node);
        if (cur >= 0) tl.children.splice(cur, 1);
        const at = ref ? tl.children.indexOf(ref) : tl.children.length;
        tl.children.splice(at < 0 ? tl.children.length : at, 0, node);
        node.parentNode = tl;
      },
    };
    for (let i = 0; i < tl.children.length; i += 1) {
      const c = tl.children[i];
      c.parentNode = tl;
      Object.defineProperty(c, 'nextSibling', { configurable: true, get: () => tl.children[tl.children.indexOf(c) + 1] ?? null });
    }
    return tl;
  };
  const playingVideo = makeVideo('/assets/artifact%3Arec%2F1');
  const msg1 = makeMsg('10', '<div class="msg" data-mark="10"><video src="/assets/artifact%3Arec%2F1"></video></div>', [playingVideo]);
  const oldTl = makeTl([msg1]);
  const nextMsg1 = makeMsg('10', '<div class="msg" data-mark="10"><video src="/assets/artifact%3Arec%2F1"></video></div>', [makeVideo('/assets/artifact%3Arec%2F1')]);
  const nextMsg2 = makeMsg('11', '<div class="msg" data-mark="11">新消息</div>');
  const nextTl = makeTl([nextMsg1, nextMsg2]);

  patchTimeline({ firstElementChild: oldTl, replaceChildren() { throw new Error('不应整树替换'); } }, { firstElementChild: nextTl });
  assert.equal(oldTl.children.length, 2);
  assert.equal(oldTl.children[0], msg1);
  assert.equal(oldTl.children[0].videos[0], playingVideo);
  assert.equal(oldTl.children[0].videos[0].currentTime, 4.2);
  assert.equal(oldTl.children[1], nextMsg2);
});

test('copilot.js 渲染 16 类视图块、纯 SVG 折线图、sandbox_html 隔离与宿主安全保护', () => {
  const ctx = vm.createContext({ window: {}, URLSearchParams });
  vm.runInContext(read('copilot.js').toString(), ctx);
  const C = ctx.window.OCTO_COPILOT;
  assert.ok(C, 'OCTO_COPILOT 已挂载');

  // 1. URL 逃生模式检测（零界面兜底，无顶部安全区横幅）与主题 tokens 在 skipCustomCss 下仍生效
  assert.equal(C.isEscapeMode('?ui=default'), true);
  assert.equal(C.isEscapeMode({ search: '?ui=default' }), true);
  assert.equal(C.isEscapeMode('?foo=1'), false);
  assert.equal(C.renderEscapeBanner, undefined, '不再提供顶部安全模式横幅');
  const styleProps = new Map();
  let headAppended = 0;
  const themeDoc = {
    documentElement: {
      dataset: {},
      style: {
        setProperty: (k, v) => styleProps.set(k, v),
        removeProperty: k => styleProps.delete(k),
      },
    },
    head: { appendChild: () => { headAppended += 1; } },
    getElementById: () => null,
    createElement: () => ({}),
  };
  C.applySystemTheme({
    theme: { mode: 'dark', accent: '#2563eb', tokens: { '--surface': '#111827', '--border': '#374151' }, custom_css: 'body { background: red; }' },
  }, { userTheme: 'auto', doc: themeDoc, skipCustomCss: true });
  assert.equal(themeDoc.documentElement.dataset.theme, 'dark');
  assert.equal(styleProps.get('--accent'), '#2563eb');
  assert.equal(styleProps.get('--surface'), '#111827');
  assert.equal(styleProps.get('--border'), '#374151');
  assert.equal(headAppended, 0, 'skipCustomCss=true 时不得注入 custom_css');

  const appCss = read('app.css').toString();
  assert.doesNotMatch(appCss, /\.gen-shell-escape\b/, '已移除替换壳顶部逃生胶囊样式');
  assert.doesNotMatch(appCss, /\.copilot-escape-bar\b/, '已移除顶部安全模式横幅样式');
  const dockCssBlock = appCss.match(/\.copilot-dock\s*\{[^}]*\}/)?.[0] || '';
  assert.match(dockCssBlock, /var\(--panel,\s*var\(--surface,\s*var\(--bg\)\)\)/, '#copilot-dock 背景应跟随主题变量');
  assert.match(dockCssBlock, /var\(--border,\s*var\(--line-strong,\s*var\(--line\)\)\)/, '#copilot-dock 边框应跟随主题变量');
  assert.doesNotMatch(dockCssBlock, /--glass-bg-strong|--glass-border/, '#copilot-dock 不再硬编码脱离主题的玻璃底色与边框');

  // 2. 16 类视图块（含纯 SVG line 折线图与 sandbox_html）
  const view = {
    id: 'ops',
    title: '值班 <script>alert(1)</script>',
    blocks: [
      { type: 'hero', title: '总览', subtitle: '副标题', badge: 'v2' },
      { type: 'grid', columns: 2, blocks: [
        { type: 'metrics', items: [{ label: '运行中', value: '3', delta: '+1', tone: 'good' }] },
        { type: 'card', title: '摘要', blocks: [{ type: 'text', content: '普通文本', tone: 'muted' }] },
      ] },
      { type: 'split', ratio: '1:1', left: [{ type: 'kv', items: [{ label: '节点', value: 'local' }] }], right: [{ type: 'list', title: '列表', items: [{ title: '条目1', subtitle: '说明' }] }] },
      { type: 'table', title: '表格', searchable: true, columns: [{ key: 'k', label: '键' }], rows: [{ k: 'v1' }] },
      { type: 'chart', kind: 'line', title: '吞吐趋势', items: [{ label: '08:00', value: 4, unit: '次', tone: 'accent' }, { label: '09:00', value: 9, unit: '次', tone: 'good' }] },
      { type: 'tabs', items: [{ id: 't1', label: 'Tab A', blocks: [{ type: 'empty', title: '空' }] }] },
      { type: 'steps', items: [{ title: '步骤1', status: 'done' }] },
      { type: 'actions', items: [{ id: 'go', label: '前往审批', style: 'primary' }] },
      { type: 'sandbox_html', id: 'sb-1', title: '隔离卡片', height: 140, html: '<div>hello</div>' },
    ],
  };
  const html = C.renderViewPage(view);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /\bstyle=/i);
  assert.match(html, /class="cview-line-svg"/);
  assert.match(html, /<polyline/);
  assert.match(html, /sandbox="allow-scripts"/);
  assert.match(html, /referrerpolicy="no-referrer"/);
  assert.doesNotMatch(html, /allow-same-origin/);

  // 3. 账号页界面版本卡片带宿主安全标记
  const card = C.renderUiVersionsCard({
    active: { id: 'v2', version: 2, title: 'v2' },
    draft: { id: 'v3', version: 3, title: 'v3草稿' },
    versions: [{ id: 'v2', version: 2, title: 'v2', created_at: '2026-12-06T00:00:00Z' }],
  });
  assert.match(card, /data-ui-host-safe="true"/);
  assert.match(card, /data-ai-human-only="true"/);
  assert.match(card, /data-act="ui-version-publish"/);
  assert.match(card, /data-act="ui-version-discard"/);
  assert.match(card, /data-act="ui-version-reset"/);
  assert.doesNotMatch(card, /\bstyle=/i);

  // 4. executeUiAct 并发锁、IME 锁、human-only 拦截
  const humanBtn = { dataset: { aiHumanOnly: 'true', aiId: 'accounts.logout' }, tagName: 'BUTTON', click() { throw new Error('should not click'); } };
  const fakeInput = { dataset: { aiId: 'channel.composer' }, tagName: 'TEXTAREA', value: '' };
  const fakeDoc = {
    activeElement: fakeInput,
    querySelector(sel) {
      if (sel.includes('accounts.logout')) return humanBtn;
      if (sel.includes('channel.composer')) return fakeInput;
      return null;
    },
  };
  // CAS 冲突
  const r1 = C.executeUiAct({ base_rev: 3, target: 'channel.composer', action: 'fill', value: 'hi' }, { doc: fakeDoc, currentRev: 5 });
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'CONFLICT');
  // IME 组字冲突
  const r2 = C.executeUiAct({ base_rev: 5, target: 'channel.composer', action: 'fill', value: 'hi' }, { doc: fakeDoc, currentRev: 5, activeComposingEl: fakeInput });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'CONFLICT');
  // 聚焦输入框保护
  const r3 = C.executeUiAct({ base_rev: 5, target: 'channel.composer', action: 'fill', value: 'hi' }, { doc: fakeDoc, currentRev: 5 });
  assert.equal(r3.ok, false);
  assert.equal(r3.error.code, 'CONFLICT');
  // human-only 拒绝（含 schedules.toggle 在 toggle 动作上）
  const r4 = C.executeUiAct({ base_rev: 5, target: 'accounts.logout', action: 'click' }, { doc: fakeDoc, currentRev: 5 });
  assert.equal(r4.ok, false);
  assert.equal(r4.error.code, 'FORBIDDEN');
  const r5 = C.executeUiAct({ target: 'channel.composer', action: 'click' }, { doc: fakeDoc, currentRev: 5 });
  assert.equal(r5.ok, false);
  assert.equal(r5.error.code, 'CONFLICT');
  const schedToggle = { dataset: { aiId: 'schedules.toggle.s1' }, tagName: 'INPUT', type: 'checkbox', checked: false };
  const schedDoc = { activeElement: null, querySelector: () => schedToggle };
  const r6 = C.executeUiAct({ base_rev: 5, target: 'schedules.toggle.s1', action: 'toggle', value: 'true' }, { doc: schedDoc, currentRev: 5 });
  assert.equal(r6.ok, false);
  assert.equal(r6.error.code, 'FORBIDDEN');

  // 5. P1-1: applySystemTheme 传入 customCssUrl 时挂载 <link rel="stylesheet">
  const appended = [];
  const cssDoc = {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
    getElementById: () => null,
    createElement: tag => ({ tag }),
    head: { appendChild: el => appended.push(el) },
  };
  C.applySystemTheme({ version: 1, theme: { custom_css: '.card { opacity: 0.9; }' } }, { doc: cssDoc, customCssUrl: '/ui/custom.css?v=1' });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].tag, 'link');
  assert.equal(appended[0].rel, 'stylesheet');
  assert.equal(appended[0].href, '/ui/custom.css?v=1');

  // 6. P1-7: collectUiSnapshot 不含重复 elements，超出 40 KiB 时截断 controls
  const bigNodes = Array.from({ length: 650 }, (_, i) => ({
    tagName: 'BUTTON',
    id: `btn-${i}`,
    dataset: { aiId: `item.section.action.${i}` },
    textContent: `按钮 ${i} ${'x'.repeat(120)}`,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 32, left: 0, top: 0 }),
  }));
  const snapDoc = { title: 'Test', activeElement: null, querySelectorAll: () => bigNodes };
  const snap = C.collectUiSnapshot({ doc: snapDoc, route: '#test', rev: 2, includeElements: true });
  assert.equal('elements' in snap, false);
  assert.equal(snap.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(snap), 'utf8') <= 42 * 1024);

  // 7. P1-10: mountSandboxes 未声明 sources 时仅注入 {}，卸载时移除全局 message 监听
  const listeners = new Map();
  const fakeWin = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
  };
  const posted = [];
  let onLoad = null;
  const fakeFrame = {
    isConnected: true,
    dataset: { sandboxId: 'sb1', sandboxSources: '', sandboxOwner: 'view:ops', sandboxUrl: '/ui/sandbox?v=v1' },
    contentWindow: { postMessage: msg => posted.push(msg) },
    addEventListener(type, fn) { if (type === 'load') onLoad = fn; },
  };
  C.mountSandboxes({ querySelectorAll: () => [fakeFrame] }, {
    version: 'v1', currentVersion: () => 'v1', createToken: () => 'token',
    snapshot: owner => ({ owner, spec_version: 'v1', sources: { secret_ds: [{ a: 1 }] } }),
    win: fakeWin,
    doc: cssDoc,
    onIntent() {},
  });
  assert.equal(listeners.has('message'), true);
  assert.equal(typeof onLoad, 'function');
  onLoad();
  listeners.get('message')({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.ready', token: 'token' } });
  assert.equal(posted[0]?.type, 'ui.probe');
  assert.equal(posted[1]?.type, 'ui.snapshot');
  assert.deepEqual({ ...posted[1]?.sources }, {});
  C.unmountSandboxes();
  assert.equal(listeners.has('message'), false);
});

test('copilot.js 悬浮窗支持拖动缩放、最小尺寸与视口钳制、顶部状态栏图标按钮及底部无占位文案多语言同步', () => {
  const ctx = vm.createContext({ window: {}, URLSearchParams, NodeFilter: { SHOW_TEXT: 4 } });
  vm.runInContext(read('i18n.js').toString(), ctx);
  vm.runInContext(read('copilot.js').toString(), ctx);
  const C = ctx.window.OCTO_COPILOT;
  const L = ctx.window.OCTO_I18N;

  // 构造支持属性读写、样式自定义变量、事件与 i18n.apply 的轻量 DOM 桩
  function makeEl(tag, initialAttrs = {}) {
    const attrs = new Map(Object.entries(initialAttrs));
    const props = new Map();
    const handlers = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      isConnected: true,
      className: '',
      innerHTML: '',
      textContent: '',
      value: '',
      dataset: {},
      style: {
        setProperty: (k, v) => props.set(k, v),
        removeProperty: k => props.delete(k),
        getPropertyValue: k => props.get(k) || '',
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.has(k) ? attrs.get(k) : null,
      hasAttribute: k => attrs.has(k),
      addEventListener: (t, fn) => {
        if (!handlers.has(t)) handlers.set(t, []);
        handlers.get(t).push(fn);
      },
      removeEventListener: (t, fn) => {
        if (!handlers.has(t)) return;
        handlers.set(t, handlers.get(t).filter(f => f !== fn));
      },
      dispatch(t, ev) { for (const fn of [...(handlers.get(t) || [])]) fn(ev); },
      setPointerCapture() {},
      releasePointerCapture() {},
      _props: props,
      _attrs: attrs,
    };
    return el;
  }

  const head = makeEl('div');
  const draftBox = makeEl('div');
  const body = makeEl('div');
  const attBox = makeEl('div');
  const runbarBox = makeEl('div');
  const attachBtn = makeEl('button', { 'aria-label': '添加附件' });
  attachBtn.dataset = { dockAct: 'attach-pick' };
  const attachBtnCls = new Set(['icon', 'composer-attach']);
  attachBtn.classList = {
    toggle(c, f) { if (f) attachBtnCls.add(c); else attachBtnCls.delete(c); },
    contains: c => attachBtnCls.has(c),
  };
  let pickerClicked = 0;
  const attachPicker = makeEl('input');
  attachPicker.classList = { contains: c => c === 'copilot-attach-picker' };
  attachPicker.click = () => { pickerClicked += 1; };
  const composer = makeEl('textarea', { 'aria-label': '发消息' });
  composer.id = 'copilot-composer';
  const sendBtn = makeEl('button');
  sendBtn.textContent = '发送';
  const foot = makeEl('div');
  foot.querySelector = s => (
    s === '#copilot-composer' ? composer
      : s === '[data-dock-act="send"]' ? sendBtn
      : s === '[data-dock-act="attach-pick"]' ? attachBtn
      : s === '.copilot-attach-picker' ? attachPicker
      : null
  );
  foot.querySelectorAll = s => (s.includes('aria-label') ? [attachBtn, composer] : []);
  // 让 i18n.apply 能翻译 foot 内的按钮文字和 textarea aria-label
  attachBtn.closest = () => null;
  composer.closest = () => null;
  sendBtn.closest = () => null;

  let dockEl = null;
  const winHandlers = new Map();
  const fakeWin = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener(t, fn) {
      if (!winHandlers.has(t)) winHandlers.set(t, []);
      winHandlers.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      if (!winHandlers.has(t)) return;
      winHandlers.set(t, winHandlers.get(t).filter(f => f !== fn));
    },
    dispatch(t, ev) { for (const fn of [...(winHandlers.get(t) || [])]) fn(ev); },
  };
  const fakeDoc = {
    documentElement: { lang: 'en' },
    getElementById: id => (id === 'copilot-dock' ? dockEl : null),
    createElement: tag => {
      const el = makeEl(tag);
      el.querySelector = s => {
        if (s === '.copilot-dock-head') return head;
        if (s === '.copilot-dock-draft') return draftBox;
        if (s === '.copilot-dock-body') return body;
        if (s === '.copilot-dock-attachments') return attBox;
        if (s === '.copilot-dock-runbar') return runbarBox;
        if (s === '.copilot-dock-foot') return foot;
        if (s === '.copilot-attach-picker') return attachPicker;
        if (s === '#copilot-composer') return composer;
        return null;
      };
      el.getBoundingClientRect = () => {
        const min = el.className.includes('is-minimized');
        const w = min ? 52 : (Number.parseFloat(el.style.getPropertyValue('--dock-w')) || 360);
        const h = min ? 52 : (Number.parseFloat(el.style.getPropertyValue('--dock-h')) || 460);
        const left = el.className.includes('is-custom-pos') ? Number.parseFloat(el.style.getPropertyValue('--dock-x')) : (fakeWin.innerWidth - 16 - w);
        const top = el.className.includes('is-custom-pos') ? Number.parseFloat(el.style.getPropertyValue('--dock-y')) : (fakeWin.innerHeight - 16 - h);
        return { left, top, width: w, height: h };
      };
      return el;
    },
    body: { appendChild: el => { dockEl = el; } },
    createTreeWalker(root) {
      const textNodes = root === foot
        ? [{ get nodeValue() { return sendBtn.textContent; }, set nodeValue(v) { sendBtn.textContent = v; }, parentElement: sendBtn }]
        : [];
      let i = -1;
      return {
        get currentNode() { return textNodes[i]; },
        nextNode() { i += 1; return i < textNodes.length; },
      };
    },
  };
  ctx.document = fakeDoc;
  head.querySelectorAll = () => [];
  draftBox.querySelectorAll = () => [];
  body.querySelectorAll = () => [];
  attBox.querySelectorAll = () => [];
  runbarBox.querySelectorAll = () => [];

  const actions = [];
  const attachedFiles = [];
  const sentTexts = [];
  const dock = C.createCopilotDock({
    doc: fakeDoc,
    win: fakeWin,
    onAction: (act, _e, payload) => actions.push([act, payload]),
    onAttachFiles: files => attachedFiles.push(...files),
    onSend: text => { sentTexts.push(text); return true; },
  });

  dock.update({
    mode: 'dock',
    channelName: 'default',
    runState: 'running',
    runDetailHtml: '<span class="runbar-note"><code translate="no">chat</code> <span>处理中</span></span>',
    activeAgents: [{ agent: 'main.ch1.local', role: 'main' }],
  });

  // 1. 初始结构：无 placeholder，无内联 style=，有 8 个缩放手柄、待发附件栏、.runbar 容器与「+」上传按钮
  assert.ok(dockEl, '已挂载 #copilot-dock');
  assert.doesNotMatch(dockEl.innerHTML, /placeholder=/i, '底部输入框不应包含 placeholder 文案');
  assert.doesNotMatch(dockEl.innerHTML, /\bstyle=/i, '浮窗静态结构不含内联 style=');
  assert.match(dockEl.innerHTML, /class="copilot-dock-attachments"><\/div>\s*<div class="copilot-dock-runbar"><\/div>/, '待发附件栏应位于 .runbar 正上方');
  assert.match(dockEl.innerHTML, /data-dock-act="attach-pick"[^>]*aria-label="添加附件"/, '底部输入区左侧应包含「+」上传按钮');
  for (const dir of ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se']) {
    assert.match(dockEl.innerHTML, new RegExp(`data-dock-resize="${dir}"`), `应包含 ${dir} 缩放手柄`);
  }

  // 2. 顶部：左侧返回列表按钮 + 当前频道名（不重复显示状态栏），右侧 3 个细线 .icon 窗口按钮（重置主题纯图标、全屏、最小化，无暂停按钮）
  assert.match(head.innerHTML, /data-dock-act="channels"[^>]*aria-label="频道列表"[^>]*title="频道列表"/);
  assert.match(head.innerHTML, /class="copilot-dock-title"[^>]*># default<\/span>/);
  assert.doesNotMatch(head.innerHTML, /class="runbar-detail"/, '顶栏不应再重复渲染运行状态栏');
  assert.doesNotMatch(head.innerHTML, /class="btn sm"/, '顶部操作区不应再使用文本按钮');
  assert.doesNotMatch(head.innerHTML, /data-dock-act="pause"/, '顶栏已移除暂停按钮');
  assert.equal((head.innerHTML.match(/class="icon(?:\s+[^"]*)?"/g) || []).length, 4, '频道态顶栏应有返回列表与右侧 3 个细线图标按钮');
  assert.match(head.innerHTML, /data-dock-act="reset-theme"[^>]*data-ai-human-only="true"[^>]*aria-label="重置主题"[^>]*title="重置主题"><svg[^>]*>[\s\S]*?<\/svg><\/button>/);
  assert.match(head.innerHTML, /data-dock-act="expand"[^>]*aria-label="全屏"[^>]*title="全屏"/);
  assert.match(head.innerHTML, /data-dock-act="minimize"[^>]*aria-label="最小化"[^>]*title="最小化"/);
  assert.doesNotMatch(head.innerHTML, /\bstyle=/i);

  // 2a. 输入框上方 .runbar 渲染状态圆点、详情与耗时
  assert.match(runbarBox.innerHTML, /class="runbar is-dock"/);
  assert.match(runbarBox.innerHTML, /class="runbar-detail"/);
  assert.match(runbarBox.innerHTML, /class="runbar-indicator is-running"/);
  assert.match(runbarBox.innerHTML, /class="runbar-note"/);

  // 2b. 状态栏动作、附件预览/移除与「+」上传透传
  for (const act of ['run-status', 'run-retry', 'run-shot', 'run-record', 'run-record-stop', 'run-pause', 'run-resume', 'run-emergency', 'attachment-remove', 'asset-preview']) {
    dockEl.dispatch('click', { target: { closest: s => (s.includes('data-act') ? { dataset: { act, index: '0', kind: 'image', url: '/assets/1' } } : null) } });
  }
  assert.deepEqual(actions.map(x => x[0]), ['run-status', 'run-retry', 'run-shot', 'run-record', 'run-record-stop', 'run-pause', 'run-resume', 'run-emergency', 'attachment-remove', 'asset-preview']);
  dockEl.dispatch('click', { target: { closest: s => (s.includes('data-dock-act') ? attachBtn : null) } });
  assert.equal(pickerClicked, 1, '点击「+」按钮应触发文件选择器');
  attachPicker.files = [{ name: 'shot.png', size: 1200, type: 'image/png' }];
  dockEl.dispatch('change', { target: attachPicker });
  assert.equal(attachedFiles.length, 1);
  assert.equal(attachedFiles[0].name, 'shot.png');

  // 2c. 待发附件栏、上传态、纯附件发送、紧凑草稿栏与消息内附件缩略图+时间戳
  dock.update({
    uiDraft: { id: 'd-1', title: '深海配色新版', summary: '此摘要不再在顶栏占行' },
    pendingAttachmentsHtml: attachmentList([{ ref: 'a1', name: 'shot.png', size: 1200, kind: 'image' }], true),
    canSendAttachments: true,
    uploading: true,
    messages: [
      {
        id: 'm-att',
        origin: 'user',
        created_at: '2026-12-06T06:15:00.000Z',
        timeText: '14:15',
        body: '看截图',
        attachmentsHtml: attachmentList([{ ref: 'a2', name: 'demo.webm', size: 4096, kind: 'video' }]),
      },
      {
        id: 'm-ai',
        origin: 'agent',
        t: '14:16',
        body: '已收到视频附件',
      },
    ],
  });
  assert.match(draftBox.innerHTML, /<span class="tag">草稿<\/span>/);
  assert.match(draftBox.innerHTML, /class="copilot-draft-title"[^>]*>深海配色新版<\/strong>/);
  assert.doesNotMatch(draftBox.innerHTML, /此摘要不再在顶栏占行/, '紧凑草稿栏不应再渲染多行摘要');
  assert.match(draftBox.innerHTML, /data-act="ui-version-publish"[^>]*>发布<\/button>/);
  assert.match(draftBox.innerHTML, /data-act="ui-version-discard"[^>]*>撤回<\/button>/);
  assert.match(attBox.innerHTML, /class="attachment-draft"/);
  assert.match(attBox.innerHTML, /data-act="asset-preview"[^>]*data-kind="image"/);
  assert.match(attBox.innerHTML, /data-act="attachment-remove" data-index="0"/);
  assert.equal(attachBtn.classList.contains('is-uploading'), true);
  assert.match(body.innerHTML, /<div class="copilot-msg-row is-me" data-msg-key="[^"]+"><span class="copilot-msg-time" translate="no">14:15<\/span><div class="copilot-msg is-me">/);
  assert.match(body.innerHTML, /<div class="copilot-msg-row" data-msg-key="[^"]+"><span class="copilot-msg-time" translate="no">14:16<\/span><div class="copilot-msg">/);
  assert.match(body.innerHTML, /class="attachments"/);
  assert.match(body.innerHTML, /<video class="attachment-video"/);
  // 上传中禁止发送，上传完成后允许无文本纯附件发送
  composer.value = '';
  dockEl.dispatch('click', { target: { closest: s => (s.includes('data-dock-act') ? { dataset: { dockAct: 'send' } } : null) } });
  assert.deepEqual(sentTexts, [], '上传中不得触发发送');
  dock.update({ uploading: false, canSendAttachments: true });
  assert.equal(attachBtn.classList.contains('is-uploading'), false);
  dockEl.dispatch('click', { target: { closest: s => (s.includes('data-dock-act') ? { dataset: { dockAct: 'send' } } : null) } });
  assert.deepEqual(sentTexts, [''], '有已上传待发附件时即使无文字也应允许发送');
  dock.update({ uiDraft: null, pendingAttachmentsHtml: '', canSendAttachments: false });

  // 3. 底部栏多语言翻译（en -> ja -> zh-CN -> zh）
  assert.equal(sendBtn.textContent, 'Send');
  assert.equal(composer.getAttribute('aria-label'), 'Message');
  assert.equal(dockEl.getAttribute('aria-label'), L.tr('对话', 'en'));
  fakeDoc.documentElement.lang = 'ja-JP';
  dock.render();
  assert.equal(sendBtn.textContent, '送信');
  assert.equal(composer.getAttribute('aria-label'), L.tr('发消息', 'ja'));
  fakeDoc.documentElement.lang = 'zh-CN';
  assert.doesNotThrow(() => dock.render(), 'zh-CN 语言码不应抛出异常');
  assert.equal(sendBtn.textContent, '发送');
  assert.equal(composer.getAttribute('aria-label'), '发消息');
  assert.equal(dockEl.getAttribute('aria-label'), '对话');
  assert.equal(L.tr('发送', 'zh-CN'), '发送');
  assert.equal(L.tr('发送', 'en-US'), 'Send');
  assert.equal(L.tr('发送', 'ja-JP'), '送信');
  assert.doesNotThrow(() => L.apply(foot, 'zh-CN'));

  // 4. 拖动位置更新与视口边界 clamp（四周至少留 8px）
  const headTarget = { closest: s => (s === '.copilot-dock-head' ? head : null) };
  dockEl.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 900, clientY: 400, target: headTarget, currentTarget: dockEl, preventDefault() {} });
  assert.match(dockEl.className, /\bis-dragging\b/);
  fakeWin.dispatch('pointermove', { pointerId: 1, clientX: 700, clientY: 250 });
  assert.match(dockEl.className, /\bis-custom-pos\b/);
  assert.equal(dockEl.style.getPropertyValue('--dock-x'), '624px');
  assert.equal(dockEl.style.getPropertyValue('--dock-y'), '174px');
  // 拖出左上视口外应被 clamp 到 8px
  fakeWin.dispatch('pointermove', { pointerId: 1, clientX: -500, clientY: -500 });
  assert.equal(dockEl.style.getPropertyValue('--dock-x'), '8px');
  assert.equal(dockEl.style.getPropertyValue('--dock-y'), '8px');
  // 拖出右下视口外应被 clamp 到 vw - 8 - w / vh - 8 - h
  fakeWin.dispatch('pointermove', { pointerId: 1, clientX: 2500, clientY: 2500 });
  assert.equal(dockEl.style.getPropertyValue('--dock-x'), '832px');
  assert.equal(dockEl.style.getPropertyValue('--dock-y'), '332px');
  fakeWin.dispatch('pointerup', { pointerId: 1 });
  assert.doesNotMatch(dockEl.className, /\bis-dragging\b/);

  // 4b. 浏览器窗口 resize 后自动重新 clamp
  fakeWin.innerWidth = 900;
  fakeWin.innerHeight = 600;
  fakeWin.dispatch('resize', {});
  assert.equal(dockEl.style.getPropertyValue('--dock-x'), '532px');
  assert.equal(dockEl.style.getPropertyValue('--dock-y'), '132px');

  // 5. 拖拽缩放（nw / w / n 手柄）与最小尺寸 300x220 钳制
  fakeWin.innerWidth = 1200;
  fakeWin.innerHeight = 800;
  const nwTarget = { closest: s => (s === '[data-dock-resize]' ? { dataset: { dockResize: 'nw' } } : null) };
  // 当前 rect: left=532, top=132, w=360, h=460 -> right=892, bottom=592
  dockEl.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 532, clientY: 132, target: nwTarget, currentTarget: dockEl, preventDefault() {} });
  // 向右下猛拉超过最小尺寸：宽钳制在 300px，高钳制在 220px，右下角锚点保持 892 / 592
  fakeWin.dispatch('pointermove', { pointerId: 2, clientX: 900, clientY: 600 });
  assert.match(dockEl.className, /\bis-custom-size\b/);
  assert.equal(dockEl.style.getPropertyValue('--dock-w'), '300px');
  assert.equal(dockEl.style.getPropertyValue('--dock-h'), '220px');
  assert.equal(dockEl.style.getPropertyValue('--dock-x'), '592px');
  assert.equal(dockEl.style.getPropertyValue('--dock-y'), '372px');
  // 向左上拉大 100x80：宽 460，高 540
  fakeWin.dispatch('pointermove', { pointerId: 2, clientX: 432, clientY: 52 });
  assert.equal(dockEl.style.getPropertyValue('--dock-w'), '460px');
  assert.equal(dockEl.style.getPropertyValue('--dock-h'), '540px');
  fakeWin.dispatch('pointerup', { pointerId: 2 });

  // 5b. 最小化（dock -> minimized）以展开态小窗右上角为锚点收起为 52x52 章鱼圆球，而非跳到左上角；收起态禁用缩放
  // 当前展开态：left=432, top=52, w=460, h=540 -> right=892, top=52
  const rectBeforeMin = dockEl.getBoundingClientRect();
  dock.setMode('minimized');
  assert.match(dockEl.className, /\bis-minimized\b/);
  assert.equal(dockEl.style.getPropertyValue('--dock-h'), '');
  assert.equal(dockEl.style.getPropertyValue('--dock-x'), `${rectBeforeMin.left + rectBeforeMin.width - 52}px`, '最小化后章鱼圆球应锚定在原小窗右上角 (dockRight - 52)');
  assert.equal(dockEl.style.getPropertyValue('--dock-y'), `${rectBeforeMin.top}px`, '最小化后章鱼圆球顶边应与原小窗顶边一致');
  const fabRectAfterMin = dockEl.getBoundingClientRect();
  assert.equal(Math.round(fabRectAfterMin.left + fabRectAfterMin.width), Math.round(rectBeforeMin.left + rectBeforeMin.width), '最小化前后右缘对齐');
  assert.equal(Math.round(fabRectAfterMin.top), Math.round(rectBeforeMin.top), '最小化前后顶缘对齐');
  const nTarget = { closest: s => (s === '[data-dock-resize]' ? { dataset: { dockResize: 'n' } } : null) };
  dockEl.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 500, clientY: 52, target: nTarget, currentTarget: dockEl, preventDefault() {} });
  assert.doesNotMatch(dockEl.className, /\bis-dragging\b/, '收起态应禁用纵向拉伸');

  // 5b-2. 拖动圆球后还原（minimized -> dock），以圆球右上角为锚点向左下方展开，且不越界
  const fabTarget = { closest: s => (s === '.copilot-fab' ? {} : null) };
  dockEl.dispatch('pointerdown', { button: 0, pointerId: 31, clientX: 860, clientY: 70, target: fabTarget, currentTarget: dockEl, preventDefault() {} });
  fakeWin.dispatch('pointermove', { pointerId: 31, clientX: 760, clientY: 120 });
  fakeWin.dispatch('pointerup', { pointerId: 31 });
  const fabMoved = dockEl.getBoundingClientRect();
  dock.setMode('dock');
  const restoredRect = dockEl.getBoundingClientRect();
  assert.equal(Math.round(restoredRect.left + restoredRect.width), Math.round(fabMoved.left + fabMoved.width), '拖动圆球后还原应保持右上角右缘对齐');
  assert.equal(Math.round(restoredRect.top), Math.round(fabMoved.top), '拖动圆球后还原应保持右上角顶缘对齐');

  // 5c. 收起后拖到视口底部再展开，按展开态实际高度重新钳制 y，底边不掉出视口外（y + h <= innerHeight - 8）
  dock.setMode('minimized');
  dockEl.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 760, clientY: 120, target: fabTarget, currentTarget: dockEl, preventDefault() {} });
  fakeWin.dispatch('pointermove', { pointerId: 4, clientX: 760, clientY: 2000 });
  fakeWin.dispatch('pointerup', { pointerId: 4 });
  assert.equal(dockEl.style.getPropertyValue('--dock-y'), '740px', '收起态拖底应停在 vh - 8 - 52');
  dock.setMode('dock');
  assert.doesNotMatch(dockEl.className, /\bis-minimized\b/);
  const expandedY = Number.parseFloat(dockEl.style.getPropertyValue('--dock-y'));
  const expandedH = Number.parseFloat(dockEl.style.getPropertyValue('--dock-h'));
  assert.ok(expandedY + expandedH <= fakeWin.innerHeight - 8, `展开后底边 (${expandedY + expandedH}) 应 <= ${fakeWin.innerHeight - 8}`);
  // 默认位置（未拖动 geom.x === null）最小化同样锚定在原默认小窗右上角，拖底再展开不溢出视口
  dock.reset();
  dock.update({ mode: 'dock', runState: 'idle' });
  const defaultDockRect = dockEl.getBoundingClientRect();
  dock.setMode('minimized');
  const defaultFabRect = dockEl.getBoundingClientRect();
  assert.equal(Math.round(defaultFabRect.left + defaultFabRect.width), Math.round(defaultDockRect.left + defaultDockRect.width), '未拖动默认小窗最小化右缘应对齐');
  assert.equal(Math.round(defaultFabRect.top), Math.round(defaultDockRect.top), '未拖动默认小窗最小化顶缘应对齐');
  dockEl.dispatch('pointerdown', { button: 0, pointerId: 5, clientX: defaultFabRect.left + 20, clientY: defaultFabRect.top + 20, target: fabTarget, currentTarget: dockEl, preventDefault() {} });
  fakeWin.dispatch('pointermove', { pointerId: 5, clientX: defaultFabRect.left + 20, clientY: 2500 });
  fakeWin.dispatch('pointerup', { pointerId: 5 });
  assert.equal(dockEl.style.getPropertyValue('--dock-y'), '740px');
  dock.setMode('dock');
  const defY = Number.parseFloat(dockEl.style.getPropertyValue('--dock-y'));
  assert.ok(defY + 460 <= fakeWin.innerHeight - 8, `默认高度展开后底边 (${defY + 460}) 应 <= ${fakeWin.innerHeight - 8}`);

  // 6. 小窗内 .runbar 保留完整状态与耗时结构（不被挤压）
  dock.update({
    mode: 'dock',
    channelId: 'ch-run',
    channelName: 'default',
    runState: 'running',
    runDetailHtml: '<span class="runbar-note runbar-running"><span class="runbar-core"><code translate="no">w1</code> <span>处理中</span></span><span class="runbar-summary" translate="no">· ssh.exec $ tail -n 100 /var/log/very/long/path.log</span><span class="runbar-elapsed">· <span data-elapsed="1">12s</span></span></span>',
  });
  assert.match(runbarBox.innerHTML, /class="runbar-note runbar-running"/);
  assert.match(runbarBox.innerHTML, /class="runbar-core"/);
  assert.match(runbarBox.innerHTML, /class="runbar-summary"/);
  assert.match(runbarBox.innerHTML, /class="runbar-elapsed"/);

  // 7. 浮窗复用主聊天窗安全 Markdown 渲染器（保留 XSS 转义与协议白名单）
  const mdDock = C.createCopilotDock({
    doc: fakeDoc,
    win: fakeWin,
    renderMarkdown: markdown,
  });
  mdDock.update({
    mode: 'dock',
    channelId: 'ch-md',
    channelName: 'default',
    messages: [{
      id: 'm-md',
      origin: 'agent',
      body: '## 恢复方式\n\n- **立刻撤回**：查看 `#accounts` 或访问 [文档](https://example.com) 与 [坏链接](javascript:alert(1))\n\n<script>alert(1)</script>',
    }],
  });
  assert.match(body.innerHTML, /class="copilot-msg-text md"/);
  assert.match(body.innerHTML, /<h2>恢复方式<\/h2>/);
  assert.match(body.innerHTML, /<strong>立刻撤回<\/strong>/);
  assert.match(body.innerHTML, /<code>#accounts<\/code>/);
  assert.match(body.innerHTML, /<a href="https:\/\/example\.com"/);
  assert.doesNotMatch(body.innerHTML, /<script>/i, 'Markdown 渲染必须转义原始 script 标签');
  assert.doesNotMatch(body.innerHTML, /href="javascript:/i, 'Markdown 渲染必须拒绝 javascript: 协议');

  // 8. 动效状态：hidden -> dock 挂 .is-entering，松手拖拽挂 .is-settling，内部使用 .copilot-dock-collapsible
  assert.match(dockEl.innerHTML, /class="copilot-dock-collapsible"/);
  dock.setMode('hidden');
  assert.doesNotMatch(dockEl.className, /\bis-entering\b/);
  dock.setMode('dock');
  assert.match(dockEl.className, /\bis-entering\b/);
  dockEl.dispatch('pointerdown', { button: 0, pointerId: 6, clientX: 600, clientY: 200, target: headTarget, currentTarget: dockEl, preventDefault() {} });
  fakeWin.dispatch('pointerup', { pointerId: 6 });
  assert.match(dockEl.className, /\bis-settling\b/);

  // 9. 未选频道态：展示项目列表与频道列表，隐藏状态栏与输入栏，支持筛选、点击进入频道及纯图标重置主题
  actions.length = 0;
  dock.update({
    mode: 'dock',
    channelId: '',
    channelName: '',
    projects: [
      { id: 'p1', name: 'Alpha' },
      { id: 'p2', name: 'Beta' },
    ],
    channels: [
      { id: 'c1', name: 'general', project: 'p1', unread: 3 },
      { id: 'c2', name: 'ops', project: 'p2', unread: 0 },
    ],
    selectedProjectId: '',
    resettingTheme: false,
    error: '',
  });
  assert.match(dockEl.className, /\bis-picker\b/);
  assert.doesNotMatch(head.innerHTML, /data-dock-act="channels"/, '列表态顶栏不显示返回列表按钮');
  assert.match(head.innerHTML, /class="copilot-dock-title">对话<\/span>/);
  assert.equal((head.innerHTML.match(/class="icon(?:\s+[^"]*)?"/g) || []).length, 3, '列表态顶栏应有 3 个纯图标按钮');
  assert.match(body.innerHTML, /class="copilot-picker-projects"/);
  assert.match(body.innerHTML, /data-dock-act="pick-project" data-project=""/);
  assert.match(body.innerHTML, /data-dock-act="pick-project" data-project="p1"[^>]*><span translate="no">Alpha<\/span>/);
  assert.match(body.innerHTML, /data-dock-act="pick-channel" data-channel="c1"/);
  assert.match(body.innerHTML, /class="copilot-picker-unread" translate="no">3<\/span>/);
  assert.doesNotMatch(body.innerHTML, /class="copilot-picker-unread" translate="no">0<\/span>/, '未读为 0 不渲染角标');
  assert.equal(attBox.innerHTML, '');
  assert.equal(runbarBox.innerHTML, '');
  assert.equal(foot.hidden, true);
  assert.equal(foot.inert, true);

  // 按项目筛选仅展示该项目频道
  dock.update({ selectedProjectId: 'p2' });
  assert.doesNotMatch(body.innerHTML, /data-channel="c1"/);
  assert.match(body.innerHTML, /data-channel="c2"/);

  // 点击项目、频道、返回列表与重置主题（仅真人点击生效）
  dockEl.dispatch('click', { isTrusted: true, target: { closest: s => (s.includes('data-dock-act') ? { dataset: { dockAct: 'pick-project', project: 'p1' } } : null) } });
  dockEl.dispatch('click', { isTrusted: true, target: { closest: s => (s.includes('data-dock-act') ? { dataset: { dockAct: 'pick-channel', channel: 'c1' } } : null) } });
  dockEl.dispatch('click', { isTrusted: true, target: { closest: s => (s.includes('data-dock-act') ? { dataset: { dockAct: 'channels' } } : null) } });
  dockEl.dispatch('click', { isTrusted: false, target: { closest: s => (s.includes('data-dock-act') ? { dataset: { dockAct: 'reset-theme' } } : null) } });
  dockEl.dispatch('click', { isTrusted: true, target: { closest: s => (s.includes('data-dock-act') ? { dataset: { dockAct: 'reset-theme' } } : null) } });
  assert.deepEqual(JSON.parse(JSON.stringify(actions.map(([a, p]) => [a, p ?? null]))), [
    ['copilot-project', { project: 'p1' }],
    ['copilot-channel', { channel: 'c1' }],
    ['copilot-channels', null],
    ['copilot-reset-theme', null],
  ]);

  // 重置中禁用按钮，失败时在顶部展示简洁错误提示
  dock.update({ resettingTheme: true, error: '无法重置主题，请重试。' });
  assert.match(head.innerHTML, /data-dock-act="reset-theme"[^>]*disabled/);
  assert.match(draftBox.innerHTML, /copilot-dock-err field-err" role="alert">无法重置主题，请重试。<\/div>/);

  // 10. 按频道隔离小窗草稿：A 频道输入 -> 回列表 -> 进 B 频道不残留 A 草稿，发送只清空目标频道
  const sentWithCh = [];
  dockEl = null;
  const draftDock = C.createCopilotDock({
    doc: fakeDoc,
    win: fakeWin,
    onSend: (text, targetCh) => { sentWithCh.push([targetCh, text]); return true; },
  });
  draftDock.update({ mode: 'dock', channelId: 'ch-a', channelName: 'alpha' });
  composer.value = 'draft for A';
  dockEl.dispatch('input', { target: composer });
  assert.equal(draftDock.getState().draftText, 'draft for A');
  // 返回列表再进入 ch-b：输入框清空，不串入 ch-a 草稿
  draftDock.update({ channelId: '', channelName: '' });
  assert.equal(composer.value, '');
  draftDock.update({ channelId: 'ch-b', channelName: 'beta' });
  assert.equal(composer.value, '', '切入新频道时不应残留旧频道草稿');
  assert.equal(draftDock.getState().draftText, '');
  composer.value = 'hello B';
  dockEl.dispatch('input', { target: composer });
  dockEl.dispatch('click', { target: { closest: s => (s.includes('data-dock-act') ? { dataset: { dockAct: 'send' } } : null) } });
  assert.deepEqual(sentWithCh, [['ch-b', 'hello B']]);
  // 切回 ch-a 仍保留其独立草稿
  draftDock.update({ channelId: 'ch-a', channelName: 'alpha' });
  assert.equal(composer.value, 'draft for A');
  assert.equal(draftDock.getState().draftText, 'draft for A');
});

test('Figma 多 Agent 光标：常驻不超时、不活跃 .is-idle 外围呼吸、DOM 复用滑行、仅 click 涟漪、边缘翻转与目标防重置', () => {
  const timers = new Map();
  let nextTimerId = 1;
  const ctx = {
    window: {},
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  vm.createContext(ctx);
  vm.runInContext(read('copilot.js').toString(), ctx);
  const C = ctx.window.OCTO_COPILOT;

  function makeClassList(el) {
    const set = new Set();
    const sync = () => { el._className = [...set].join(' '); };
    return {
      add(...cls) { for (const c of cls) set.add(c); sync(); },
      remove(...cls) { for (const c of cls) set.delete(c); sync(); },
      toggle(c, force) {
        const on = force === undefined ? !set.has(c) : Boolean(force);
        if (on) set.add(c); else set.delete(c);
        sync();
        return on;
      },
      contains: c => set.has(c),
    };
  }
  function makeNode(tag) {
    const attrs = new Map();
    const styles = new Map();
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      dataset: {},
      children,
      isConnected: true,
      _className: '',
      _innerHTML: '',
      textContent: '',
      get className() { return node._className; },
      set className(v) {
        node._className = String(v);
        const parts = node._className.split(/\s+/).filter(Boolean);
        node.classList = makeClassList(node);
        for (const p of parts) node.classList.add(p);
      },
      get innerHTML() { return node._innerHTML; },
      set innerHTML(v) {
        node._innerHTML = String(v);
        if (node._innerHTML.includes('copilot-cursor-tag')) {
          node._tagEl = makeNode('span');
          node._tagEl.className = 'copilot-cursor-tag';
          node._labelEl = makeNode('span');
          node._labelEl.className = 'copilot-cursor-label is-hidden';
        }
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      style: {
        setProperty(k, v) { styles.set(k, String(v)); },
        getPropertyValue(k) { return styles.get(k) || ''; },
      },
      appendChild(child) { children.push(child); child.parentNode = node; return child; },
      remove() {
        node.isConnected = false;
        if (node.parentNode) {
          const i = node.parentNode.children.indexOf(node);
          if (i >= 0) node.parentNode.children.splice(i, 1);
        }
      },
      querySelector(sel) {
        if (sel === '.copilot-cursor-tag') return node._tagEl || null;
        if (sel === '.copilot-cursor-label') return node._labelEl || null;
        return null;
      },
      addEventListener() {},
    };
    node.classList = makeClassList(node);
    return node;
  }

  let layerEl = null;
  let targetAAdds = 0;
  const targetA = makeNode('button');
  targetA.getBoundingClientRect = () => ({ left: 100, top: 120, width: 120, height: 36 });
  const origAddA = targetA.classList.add.bind(targetA.classList);
  targetA.classList.add = (...cls) => { if (cls.includes('copilot-target')) targetAAdds++; origAddA(...cls); };
  const targetB = makeNode('button');
  targetB.getBoundingClientRect = () => ({ left: 1180, top: 760, width: 80, height: 32 });

  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };
  const fakeDoc = {
    getElementById: id => (id === 'copilot-layer' ? layerEl : null),
    createElement: makeNode,
    body: { appendChild(el) { layerEl = el; } },
    querySelector(sel) {
      if (sel.includes('btn.a')) return targetA;
      if (sel.includes('btn.b')) return targetB;
      return null;
    },
  };

  const layer = C.createCursorLayer({ doc: fakeDoc, win: fakeWin, idleMs: 5500, leaveMs: 220 });

  // 1. 首次出现：Figma 风格无尾飞镖箭头、无旧模糊光晕层与大圆斑、针尖对齐 22x22 viewBox
  layer.updatePresence({ agent: 'main.ch1', role: 'main', state: 'acting', target: 'btn.a', label: '核对配置' });
  assert.equal(layerEl.children.length, 1);
  const firstNode = layerEl.children[0];
  assert.doesNotMatch(firstNode.innerHTML, /copilot-cursor-pulse|copilot-cursor-glow/, '不得再包含旧大圆斑或模糊 glow 层');
  assert.match(firstNode.innerHTML, /class="copilot-cursor-arrow"/);
  assert.match(firstNode.innerHTML, /class="copilot-cursor-act copilot-cursor-label/);
  assert.equal(firstNode.children.filter(c => c.className === 'copilot-cursor-ripple').length, 0, '普通 acting 不触发点击涟漪');
  assert.equal(targetA.classList.contains('copilot-target'), true);
  assert.equal(targetAAdds, 1);

  // 2. 同一 Agent 再次移动：原地复用 DOM 节点不重建；仅 click 触发涟漪
  layer.updatePresence({ agent: 'main.ch1', role: 'main', state: 'acting', action: 'click', target: 'btn.a', label: '点击确认' });
  assert.equal(layerEl.children.length, 1);
  assert.equal(layerEl.children[0], firstNode, '同 agentKey 必须复用原 DOM 节点实现滑行');
  assert.equal(firstNode.children.filter(c => c.className === 'copilot-cursor-ripple').length, 1, '真实 click 应触发一圈水波纹');

  // 3. 另一 Agent 出现在右下边缘：触发 .is-flip-x / .is-flip-y，且不重置 targetA 高亮
  layer.updatePresence({ agent: 'w1.ch1', role: 'worker', state: 'pointing', target: 'btn.b', label: '右下角检查' });
  assert.equal(layerEl.children.length, 2);
  const secondNode = layerEl.children[1];
  assert.equal(secondNode.classList.contains('is-flip-x'), true, '靠近右边缘应翻转 X');
  assert.equal(secondNode.classList.contains('is-flip-y'), true, '靠近下边缘应翻转 Y');
  assert.equal(targetAAdds, 1, '其他 Agent 更新不应重置已有目标元素的呼吸灯');

  // 4. 超过 idleMs 空闲超时：触发离场淡出并在 leaveMs 后移除，不永久滞留屏幕
  for (const [id, t] of [...timers.entries()]) {
    if (t.ms === 5500) { timers.delete(id); t.fn(); }
  }
  assert.equal(firstNode.classList.contains('is-leaving'), true, '超时无更新应触发离场淡出');
  assert.equal(secondNode.classList.contains('is-leaving'), true, '超时无更新应触发离场淡出');
  assert.equal(layer.listActive().length, 0, '超时后应立即退出活跃列表');
  for (const [id, t] of [...timers.entries()]) {
    if (t.ms === 220) { timers.delete(id); t.fn(); }
  }
  assert.equal(layerEl.children.length, 0, '超时离场淡出完成后应移除 DOM 节点');

  // 5. 收到 state:done：直接离场淡出并在 leaveMs 后移除，不再停留在 idle 呼吸态
  layer.updatePresence({ agent: 'main.ch1', role: 'main', state: 'acting', target: 'btn.a', label: '继续操作' });
  assert.equal(layerEl.children.length, 1);
  const doneNode = layerEl.children[0];
  layer.updatePresence({ agent: 'main.ch1', role: 'main', state: 'done' });
  assert.equal(doneNode.classList.contains('is-leaving'), true, 'done 应直接触发离场淡出');
  assert.equal(doneNode.classList.contains('is-idle'), false, 'done 不应停留在 idle 呼吸态');
  assert.equal(layer.listActive().length, 0);
  for (const [id, t] of [...timers.entries()]) {
    if (t.ms === 220) { timers.delete(id); t.fn(); }
  }
  assert.equal(layerEl.children.length, 0);

  // 6. 收到 state:idle：已有光标直接淡出移除，未出现过的 Agent 不会新建幽灵光标
  layer.updatePresence({ agent: 'w1.ch1', role: 'worker', state: 'acting', target: 'btn.b', label: '执行中' });
  assert.equal(layerEl.children.length, 1);
  const idleNode = layerEl.children[0];
  layer.updatePresence({ agent: 'w1.ch1', role: 'worker', state: 'idle' });
  assert.equal(idleNode.classList.contains('is-leaving'), true, 'idle 应平滑离场淡出');
  for (const [id, t] of [...timers.entries()]) {
    if (t.ms === 220) { timers.delete(id); t.fn(); }
  }
  assert.equal(layerEl.children.length, 0);
  layer.updatePresence({ agent: 'ghost.ch1', role: 'main', state: 'idle', x: 100, y: 100 });
  assert.equal(layerEl.children.length, 0, '未活跃 Agent 收到 idle 不应生成幽灵光标');
  assert.equal(layer.listActive().length, 0);

  // 7. 切全屏退出小窗与 WebSocket 断线均清理残留光标
  const appJs = read('app.js').toString();
  assert.match(appJs, /if \(act === 'copilot-full'\) \{[\s\S]*?cursorLayer\?\.clearAll\?\.\(\);/, '真实前端切全屏退出小窗时须清理光标');
  assert.match(appJs, /socket\.onclose = \(\) => \{[\s\S]*?cursorLayer\?\.clearAll\?\.\(\);/, 'WebSocket 断线回调须清理幽灵光标');
});

test('lightbox/消息增量 .is-new 与搜狗 IME 焦点保护及截屏焦点恢复', () => {
  const appJs = read('app.js').toString();

  // 1. lightbox 仅在 entering=true 时挂 .is-entering
  const img = { kind: 'image', name: 'a.png', url: '/assets/a', download: '/assets/a?download=1' };
  assert.match(lightbox(img, true), /class="scrim asset-scrim is-entering"/);
  assert.doesNotMatch(lightbox(img, false), /is-entering/);

  // 3. patchTimeline：仅对本次新增消息挂一次 .is-new，旧消息复播保护
  const fnMatch = appJs.match(/function patchTimeline\(oldScroll, nextScroll\) \{[\s\S]*?\n\}\n/);
  assert.ok(fnMatch);
  const patchTimeline = new Function(`${fnMatch[0]}; return patchTimeline;`)();
  const makeMsgNode = (mark, html) => {
    const cls = new Set(['msg']);
    const n = {
      dataset: { mark },
      outerHTML: html,
      classList: {
        contains: c => cls.has(c),
        add: c => cls.add(c),
        remove: c => cls.delete(c),
      },
      querySelectorAll: () => [],
      addEventListener() {},
      remove() {
        const i = n.parentNode.children.indexOf(n);
        if (i >= 0) n.parentNode.children.splice(i, 1);
      },
    };
    return n;
  };
  const makeTlWrap = items => {
    const tl = {
      classList: { contains: c => c === 'tl' },
      children: [...items],
      get childNodes() { return tl.children; },
      get firstChild() { return tl.children[0] ?? null; },
      insertBefore(node, ref) {
        const cur = tl.children.indexOf(node);
        if (cur >= 0) tl.children.splice(cur, 1);
        const at = ref ? tl.children.indexOf(ref) : tl.children.length;
        tl.children.splice(at < 0 ? tl.children.length : at, 0, node);
        node.parentNode = tl;
      },
    };
    items.forEach(it => { it.parentNode = tl; });
    return { firstElementChild: tl, replaceChildren() {} };
  };
  const oldM1 = makeMsgNode('1', '<div class="msg" data-mark="1">hi</div>');
  const oldWrap = makeTlWrap([oldM1]);
  const nextM1 = makeMsgNode('1', '<div class="msg" data-mark="1">hi</div>');
  const nextM2 = makeMsgNode('2', '<div class="msg" data-mark="2">new</div>');
  const nextWrap = makeTlWrap([nextM1, nextM2]);
  patchTimeline(oldWrap, nextWrap, { seenMarks: new Set(['1']), animateNew: true });
  assert.equal(oldWrap.firstElementChild.children[0], oldM1, '旧消息节点应原地复用');
  assert.equal(oldM1.classList.contains('is-new'), false, '旧消息不应挂 .is-new');
  assert.equal(oldWrap.firstElementChild.children[1], nextM2);
  assert.equal(nextM2.classList.contains('is-new'), true, '本次新增消息应挂 .is-new');

  // 4. 搜狗 IME 焦点与 lang 保护静态契约
  assert.match(appJs, /if \(document\.documentElement\.lang !== nextLang\) document\.documentElement\.lang = nextLang;/);
  assert.match(appJs, /if \(el && document\.activeElement !== el\)/);
  assert.match(appJs, /function isNonChannelFormFocused\(\)/);
  assert.match(appJs, /deferredBgRender = true;/);

  // 5. capture.js 退出截屏后温和恢复焦点到先前聚焦元素
  let prevFocused = 0;
  const prevEl = { isConnected: true, focus() { prevFocused++; } };
  const docHandlers = new Map();
  let appendedLayer = null;
  const capCtx = {
    window: { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    document: {
      activeElement: prevEl,
      body: {
        append(el) { appendedLayer = el; },
      },
      documentElement: {},
      createElement() {
        const el = {
          className: '',
          tabIndex: 0,
          style: {},
          dataset: {},
          classList: { toggle() {}, add() {}, remove() {} },
          setAttribute() {},
          addEventListener() {},
          querySelector: () => ({
            hidden: false,
            width: 0,
            height: 0,
            style: { setProperty() {} },
            textContent: '',
            classList: { toggle() {}, add() {}, remove() {} },
            addEventListener() {},
            getContext: () => new Proxy({}, { get: () => () => {} }),
          }),
          querySelectorAll: () => [],
          contains: x => x === el,
          focus() { capCtx.document.activeElement = el; },
          remove() { if (capCtx.document.activeElement === el) capCtx.document.activeElement = capCtx.document.body; },
        };
        return el;
      },
      addEventListener(t, fn) { docHandlers.set(t, fn); },
      removeEventListener(t) { docHandlers.delete(t); },
    },
    console,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(capCtx);
  vm.runInContext(read('capture.js').toString(), capCtx);
  capCtx.window.OCTO_CAPTURE.screenshot({ onFile() {}, onError() {}, onChange() {} });
  assert.ok(appendedLayer, '已挂载截屏层');
  assert.equal(capCtx.document.activeElement, appendedLayer);
  capCtx.window.OCTO_CAPTURE.cancel();
  assert.equal(prevFocused, 1, '退出截屏后应将焦点温和归还给先前聚焦控件');
});

test('收起浮窗设 inert 与转移焦点且防盲发、光标右缘翻转无裁切、图片 lightbox 缩放平滑过渡契约', () => {
  const ctx = { window: {}, console, setTimeout, clearTimeout, URLSearchParams, TextEncoder, Buffer };
  vm.createContext(ctx);
  vm.runInContext(read('copilot.js').toString(), ctx);
  const C = ctx.window.OCTO_COPILOT;
  const appJs = read('app.js').toString();

  // 1. 收起态浮窗：collapsible.inert = true、aria-hidden = "true"、转移焦点至收起按钮，且 Enter/发送不触发 onSend
  const sent = [];
  const listeners = new Map();
  let dockEl = null;
  let minBtn = null;
  let minFocusCount = 0;

  const ta = {
    id: 'copilot-composer',
    value: '',
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
  };
  const sendBtn = {
    dataset: { dockAct: 'send' },
    closest(sel) { return sel.includes('[data-dock-act]') ? sendBtn : null; },
  };
  const collapsible = {
    inert: false,
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    removeAttribute(k) { this.attrs.delete(k); },
    contains(el) { return el === collapsible || el === ta || el === sendBtn; },
  };
  const head = {
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(v) {
      this._html = String(v);
      minBtn = {
        dataset: { dockAct: 'minimize' },
        focus() {
          minFocusCount++;
          fakeDoc.activeElement = minBtn;
        },
      };
    },
    querySelector(sel) { return sel === '[data-dock-act="minimize"]' ? minBtn : null; },
  };
  let fabFocusCount = 0;
  const fabBadgeCls = new Set(['is-hidden']);
  const fabBadge = {
    textContent: '',
    classList: {
      add(c) { fabBadgeCls.add(c); },
      remove(c) { fabBadgeCls.delete(c); },
      toggle(c, f) { if (f) fabBadgeCls.add(c); else fabBadgeCls.delete(c); },
      contains(c) { return fabBadgeCls.has(c); },
    },
  };
  const fabBtn = {
    dataset: { dockAct: 'restore' },
    setAttribute() {},
    querySelector(sel) { return sel === '.copilot-fab-badge' ? fabBadge : null; },
    focus() { fabFocusCount += 1; fakeDoc.activeElement = fabBtn; },
    closest(sel) { return sel === '.copilot-fab' || sel.includes('data-dock-act') ? fabBtn : null; },
  };
  const body = { innerHTML: '' };
  const draftBox = { innerHTML: '' };
  const foot = {
    querySelector(sel) {
      if (sel === '#copilot-composer') return ta;
      if (sel === '[data-dock-act="send"]') return sendBtn;
      return null;
    },
  };

  const fakeDoc = {
    documentElement: { lang: 'zh' },
    activeElement: null,
    getElementById: id => (id === 'copilot-dock' ? dockEl : null),
    createElement() {
      const styles = new Map();
      const attrs = new Map();
      const el = {
        id: '',
        className: '',
        innerHTML: '',
        style: {
          setProperty(k, v) { styles.set(k, String(v)); },
          removeProperty(k) { styles.delete(k); },
        },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.get(k) ?? null; },
        getBoundingClientRect: () => ({ left: 900, top: 320, width: 360, height: 420 }),
        querySelector(sel) {
          if (sel === '.copilot-dock-collapsible') return collapsible;
          if (sel === '.copilot-dock-head') return head;
          if (sel === '.copilot-dock-draft') return draftBox;
          if (sel === '.copilot-dock-body') return body;
          if (sel === '.copilot-dock-foot') return foot;
          if (sel === '#copilot-composer') return ta;
          if (sel === '[data-dock-act="minimize"]') return minBtn;
          if (sel === '.copilot-fab') return fabBtn;
          if (sel === '.copilot-fab-badge') return fabBadge;
          return null;
        },
        addEventListener(type, fn) { listeners.set(type, fn); },
      };
      return el;
    },
    body: { appendChild(el) { dockEl = el; } },
  };
  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  };

  const dock = C.createCopilotDock({
    doc: fakeDoc,
    win: fakeWin,
    onSend(text) { sent.push(text); return true; },
  });

  dock.setMode('dock');
  assert.equal(collapsible.inert, false);
  assert.equal(collapsible.getAttribute('aria-hidden'), null);

  ta.value = '收起态不得盲发';
  fakeDoc.activeElement = ta;
  dock.setMode('minimized');
  assert.equal(collapsible.inert, true, '最小化态必须为 .copilot-dock-collapsible 设置 inert = true');
  assert.equal(collapsible.getAttribute('aria-hidden'), 'true', '最小化态必须设置 aria-hidden="true"');
  assert.equal(fabFocusCount, 1, '最小化瞬间焦点在折叠区内时必须转移到章鱼图标展开按钮');
  assert.equal(fakeDoc.activeElement, fabBtn);

  assert.equal(dock.incrementUnread, undefined, '不再提供独立 incrementUnread 双轨计数器');
  assert.equal(dock.clearUnread, undefined, '不再提供独立 clearUnread 双轨计数器');
  assert.equal(fabBadge.classList.contains('is-hidden'), true);
  dock.update({ unreadCount: 3 });
  assert.equal(fabBadge.classList.contains('is-hidden'), false);
  assert.equal(fabBadge.textContent, '3');
  dock.update({ unreadCount: 103 });
  assert.equal(fabBadge.textContent, '99+');

  listeners.get('keydown')({ target: ta, key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, preventDefault() {} });
  listeners.get('click')({ target: sendBtn });
  assert.deepEqual(sent, [], '最小化态 Enter 与发送按钮点击均不得触发 onSend');

  dock.setMode('dock');
  assert.equal(dock.getState().unreadCount, 103, '切换模式不私自清零未读数，由宿主 channel.mark_read 同步');
  dock.update({ unreadCount: 0 });
  assert.equal(fabBadge.classList.contains('is-hidden'), true, '宿主清零未读后角标隐藏');
  assert.equal(collapsible.inert, false, '展开后必须恢复 inert = false');
  assert.equal(collapsible.getAttribute('aria-hidden'), null, '展开后必须移除 aria-hidden');
  listeners.get('keydown')({ target: ta, key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, preventDefault() {} });
  assert.deepEqual(sent, ['收起态不得盲发']);

  // 2. 光标距视口右边缘 10px 时：挂 .is-flip-x 且针尖 X 坐标不偏移
  let cursorLayerEl = null;
  const cursorDoc = {
    getElementById: id => (id === 'copilot-layer' ? cursorLayerEl : null),
    createElement() {
      const cls = new Set();
      const styles = new Map();
      const node = {
        dataset: {},
        innerHTML: '',
        isConnected: true,
        classList: {
          add: (...xs) => xs.forEach(x => cls.add(x)),
          remove: (...xs) => xs.forEach(x => cls.delete(x)),
          toggle: (x, f) => (f ? cls.add(x) : cls.delete(x)),
          contains: x => cls.has(x),
        },
        setAttribute() {},
        style: {
          setProperty(k, v) { styles.set(k, String(v)); },
          getPropertyValue(k) { return styles.get(k) || ''; },
        },
        querySelector: () => null,
      };
      return node;
    },
    body: { appendChild(el) { cursorLayerEl = el; } },
    querySelector: () => null,
  };
  const cursorNodes = [];
  cursorDoc.body.appendChild = el => {
    cursorLayerEl = el;
    el.appendChild = child => cursorNodes.push(child);
  };
  const curLayer = C.createCursorLayer({ doc: cursorDoc, win: fakeWin, idleMs: 0, leaveMs: 0 });
  curLayer.updatePresence({ agent: 'w2.ch1', role: 'worker', state: 'pointing', x: 1270, y: 120, label: '右边缘测试' });
  assert.equal(cursorNodes.length, 1);
  assert.equal(cursorNodes[0].classList.contains('is-flip-x'), true, '距右缘 10px 必须挂 .is-flip-x');
  assert.equal(cursorNodes[0].style.getPropertyValue('--cx'), '1270px', '针尖 X 坐标不得偏移');

  // 3. 图片 lightbox 缩放 keepPreview 保护契约
  assert.match(appJs, /P\.preview\.kind === 'video' \? \$\('\.asset-player'\) : \$\('\.asset-full img'\)/);
});

test('canvas.js 渲染沙盒画布卡片与全幅工作区、严格隔离 sandbox 与受控 postMessage 桥，且界面不含“共驾”可见文案', () => {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(read('canvas.js').toString(), ctx);
  const CV = ctx.window.OCTO_CANVAS;
  assert.ok(CV);

  // 1. 内嵌预览卡与全幅画布均强制 sandbox="allow-scripts" 且绝不含 allow-same-origin
  const card = CV.renderCanvasCard({
    id: 'cv-1',
    title: 'Release <script>',
    kind: 'html',
    version: 2,
    summary: 'Smoke dashboard',
  }, {
    sandboxUrl: '/canvas/sandbox?id=cv-1&v=2&mode=inline',
  });
  assert.match(card, /sandbox="allow-scripts"/);
  assert.match(card, /referrerpolicy="no-referrer"/);
  assert.doesNotMatch(card, /allow-same-origin/);
  assert.doesNotMatch(card, /<script>/);
  assert.doesNotMatch(card, /\bstyle=/i);

  const stage = CV.renderCanvasStage({
    id: 'cv-1',
    title: 'Release Dashboard',
    kind: 'html',
    current_version: 2,
    versions: [{ version: 2, summary: 'v2' }, { version: 1, summary: 'v1' }],
  }, {
    viewingVersion: 1,
    sandboxUrl: '/canvas/sandbox?id=cv-1&v=1&mode=full',
  });
  assert.match(stage, /id="canvas-stage"/);
  assert.match(stage, /data-act="canvas-restore"/, '查看历史版本时应显示恢复此版本按钮');
  assert.match(stage, /sandbox="allow-scripts"/);
  assert.doesNotMatch(stage, /allow-same-origin/);
  assert.doesNotMatch(stage, /\bstyle=/i);

  const menuEmpty = CV.renderCanvasMenu([]);
  assert.equal(menuEmpty, '', '无画布时顶栏不显示画布菜单');
  const menu = CV.renderCanvasMenu([{ id: 'cv-1', title: 'Dash', current_version: 2 }], { open: true });
  assert.match(menu, /data-act="canvas-menu"/);
  assert.match(menu, /data-act="canvas-open" data-canvas-id="cv-1"/);

  // 2. 受控 postMessage 桥：校验 ev.source、高度钳制 180..380、send/action 节流与长度限制
  const msgHandlers = [];
  let now = 10_000;
  const posted = [];
  const sent = [];
  const acted = [];
  const fakeWin = {
    addEventListener(t, fn) { if (t === 'message') msgHandlers.push(fn); },
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '#ffffff' }),
  };
  const iframeWin = { postMessage(msg, target) { posted.push([msg, target]); } };
  const styleProps = new Map();
  const fakeIframe = {
    contentWindow: iframeWin,
    dataset: { canvasId: 'cv-1', canvasVersion: '2', canvasMode: 'inline' },
    style: { setProperty(k, v) { styleProps.set(k, v); } },
  };
  const fakeDoc = {
    documentElement: { dataset: { theme: 'light' }, style: {} },
  };
  const bridge = CV.createCanvasBridge({
    win: fakeWin,
    doc: fakeDoc,
    now: () => now,
    getSnapshot: () => ({ agents: [{ name: 'w1' }] }),
    onSend: ({ text }) => sent.push(text),
    onAction: ({ action, payload }) => acted.push([action, payload]),
  });
  bridge.syncFrames({ querySelectorAll: () => [fakeIframe] });

  // 陌生 source 消息一律丢弃
  msgHandlers[0]({ source: {}, data: { type: 'octopus.canvas.send', text: 'spoofed' } });
  assert.deepEqual(sent, []);

  // ready -> 推送主题与快照
  msgHandlers[0]({ source: iframeWin, data: { type: 'octopus.canvas.ready' } });
  assert.equal(posted.length, 1);
  assert.equal(posted[0][0].type, 'octopus.canvas.data');
  assert.deepEqual(posted[0][0].snapshot, { agents: [{ name: 'w1' }] });

  // resize -> 钳制到 180..380
  msgHandlers[0]({ source: iframeWin, data: { type: 'octopus.canvas.resize', height: 999 } });
  assert.equal(styleProps.get('--canvas-inline-h'), '380px');
  msgHandlers[0]({ source: iframeWin, data: { type: 'octopus.canvas.resize', height: 40 } });
  assert.equal(styleProps.get('--canvas-inline-h'), '180px');

  // send 节流 (>= 800ms) 与长度上限 (<= 2000)
  msgHandlers[0]({ source: iframeWin, data: { type: 'octopus.canvas.send', text: 'hello canvas' } });
  msgHandlers[0]({ source: iframeWin, data: { type: 'octopus.canvas.send', text: 'too fast' } });
  now += 900;
  msgHandlers[0]({ source: iframeWin, data: { type: 'octopus.canvas.send', text: 'x'.repeat(2001) } });
  msgHandlers[0]({ source: iframeWin, data: { type: 'octopus.canvas.action', action: 'promote', payload: { pct: 50 } } });
  assert.deepEqual(sent, ['hello canvas']);
  assert.deepEqual(acted, [['promote', { pct: 50 }]]);

  // 3. 可见文案与后端非注释文案/提示词不含“共驾”
  for (const file of ['copilot.js', 'canvas.js', 'i18n.js']) {
    assert.doesNotMatch(read(file).toString(), /共驾/, `apps/web/${file} 不应再包含“共驾”可见文案`);
  }
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  assert.doesNotMatch(stripComments(read('../daemon/src/ui-copilot.ts').toString()), /共驾/, 'apps/daemon/src/ui-copilot.ts 非注释字符串不应再包含“共驾”');
  assert.doesNotMatch(stripComments(read('../daemon/src/runner.ts').toString()), /共驾/, 'apps/daemon/src/runner.ts 提示词与非注释字符串不应再包含“共驾”');
});

test('小窗通知复用 .notice、去掉 6 条截断并支持上滚分页', () => {
  const appJs = read('app.js').toString();
  const copilotSrc = read('copilot.js').toString();
  assert.doesNotMatch(appJs, /\.slice\(-6\)/, 'apps/web/app.js 不应保留 .slice(-6) 截断');
  assert.doesNotMatch(copilotSrc, /\.slice\(-6\)/, 'copilot.js 不应保留 .slice(-6) 截断');

  const ctx = vm.createContext({ window: {} });
  vm.runInContext(copilotSrc, ctx);
  const C = ctx.window.OCTO_COPILOT;

  const bodyListeners = new Map();
  const bodyEl = {
    innerHTML: '',
    scrollTop: 0,
    scrollHeight: 600,
    clientHeight: 300,
    addEventListener(ev, fn) { bodyListeners.set(ev, fn); },
  };
  const dockEl = {
    id: 'copilot-dock',
    className: '',
    isConnected: true,
    style: { setProperty() {}, removeProperty() {} },
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    querySelector(sel) {
      if (sel === '.copilot-dock-body') return bodyEl;
      return null;
    },
  };
  const fakeDoc = {
    documentElement: { lang: 'zh-CN' },
    getElementById: () => null,
    createElement: () => dockEl,
    body: { appendChild() {} },
  };
  const fakeWin = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} };
  const olderCalls = [];
  const readCalls = [];
  const dock = C.createCopilotDock({
    doc: fakeDoc,
    win: fakeWin,
    onLoadOlder: opts => olderCalls.push(opts ?? {}),
    onRead: () => readCalls.push(1),
  });
  const msgs = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    kind: i === 2 ? 'notice' : 'chat',
    from: i === 2 ? 'notice' : 'chat',
    body: i === 2 ? '计划已触发' : `msg-${i + 1}`,
  }));
  dock.setMode('dock');
  dock.update({ channelId: 'ch1', messages: msgs, hasMore: true, loadingOlder: false, olderFailed: false });
  assert.equal((bodyEl.innerHTML.match(/data-msg-key="/g) ?? []).length, 10, '小窗应完整展示 10 条消息而非截断为 6 条');
  assert.match(bodyEl.innerHTML, /class="copilot-msg-row is-notice notice"[^>]*><span translate="no">计划已触发<\/span><\/div>/);

  // 上滚距顶 <= 80px 触发 onLoadOlder
  bodyEl.scrollTop = 50;
  bodyListeners.get('scroll')();
  assert.equal(olderCalls.length, 1, '上滚距顶 <= 80px 且有更多历史时自动触发 onLoadOlder');

  // 加载中态与失败重试态
  dock.update({ loadingOlder: true });
  assert.match(bodyEl.innerHTML, /class="copilot-older"[^>]*>加载中…<\/div>/);
  dock.update({ loadingOlder: false, olderFailed: true });
  assert.match(bodyEl.innerHTML, /加载历史失败/);
  assert.match(bodyEl.innerHTML, /data-dock-act="older-retry"/);
  assert.ok(readCalls.length >= 1, '展开小窗时触发 onRead 同步已读');
});


test('增量 Markdown 在每个流式前缀与完整解析一致，闭合块可复用且未闭合围栏不冻结', () => {
  const reply = [
    '# 标题', '**重点**和 *斜体* <img onerror="test">', '- 一\n- 二', '1. 一\n2. 二',
    '> 引用\n> https://example.com/a_(b).', '| 名称 | 数量 |\n| --- | ---: |\n| A | 1 |',
    '```js\nconst a = "<b>";\n\nconsole.log(a);\n```', '[安全](https://example.com) [文本](javascript:noop)',
  ].join('\r\n\r\n');
  let current;
  for (let i = 0; i <= reply.length; i++) {
    const prefix = reply.slice(0, i);
    current = streamMarkdown(prefix, current);
    assert.equal(current.html, markdown(prefix), `前缀 ${i}`);
  }
  const open = '固定段落\n\n```js\nline\n\n';
  const cached = streamMarkdown(open);
  assert.equal(cached.prefix, '<p>固定段落</p>');
  assert.equal(streamMarkdown(open + 'more', cached).offset, cached.offset);
  assert.equal(streamMarkdown('新快照', cached).html, markdown('新快照'));
  assert.equal(streamMarkdown(open, cached), cached);
});

test('i18n 动态文案缓存按语言隔离，缓存未命中结果并在容量满后淘汰', () => {
  const context = vm.createContext({ window: {}, console, execs: 0 });
  vm.runInContext(read('i18n.js').toString(), context);
  vm.runInContext(`const exec = RegExp.prototype.exec;
    RegExp.prototype.exec = function (text) { execs++; return exec.call(this, text); };`, context);
  const { tr } = context.window.OCTO_I18N;
  const sample = '输入 1.2k';
  const en = tr(sample, 'en'), ja = tr(sample, 'ja');
  assert.ok(en && ja && en !== ja);
  assert.equal(tr(sample, 'zh'), sample);
  assert.equal(tr('无法识别的测试输入', 'en'), null);
  const before = context.execs;
  assert.equal(tr(sample, 'en-US'), en);
  assert.equal(tr(sample, 'ja-JP'), ja);
  assert.equal(tr('无法识别的测试输入', 'en'), null);
  assert.equal(context.execs, before);
  for (let i = 0; i < 2000; i++) tr(`动态缓存容量测试 ${i}`, 'en');
  const filled = context.execs;
  assert.equal(tr(sample, 'ja'), ja);
  assert.equal(context.execs, filled, '容量回收不影响其他语种');
  assert.equal(tr(sample, 'en'), en);
  assert.ok(context.execs > filled, '早期英文条目已淘汰');
});

test('动态记录面板按 ID 复用稳定和展开的 DOM，更新变更记录并保留滚动容器', () => {
  class Node {
    constructor(kind, children = [], attrs = {}, text = '') {
      Object.assign(this, { kind, attrs, text, childNodes: [], dataset: { id: attrs['data-id'], tab: attrs['data-tab'], channel: attrs['data-channel'] } });
      children.forEach(child => this.insertBefore(child, null));
    }
    get attributes() { return Object.entries(this.attrs).map(([name, value]) => ({ name, value })); }
    hasAttribute(name) { return Object.hasOwn(this.attrs, name); }
    setAttribute(name, value) { this.attrs[name] = value; }
    getAttribute(name) { return this.attrs[name]; }
    removeAttribute(name) { delete this.attrs[name]; }
    get children() { return this.childNodes; }
    get firstChild() { return this.children[0] ?? null; }
    get nextSibling() { return this.parent.children[this.parent.children.indexOf(this) + 1] ?? null; }
    matches(kind) { return kind === this.kind; }
    querySelector(kind) { return this.children.find(n => n.matches(kind)) ?? null; }
    isEqualNode(other) { return this.kind === other.kind && this.text === other.text && JSON.stringify(this.attrs) === JSON.stringify(other.attrs) && this.children.length === other.children.length && this.children.every((c, i) => c.isEqualNode(other.children[i])); }
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
    insertBefore(child, cursor) {
      if (child.parent) child.remove();
      this.children.splice(cursor == null ? this.children.length : this.children.indexOf(cursor), 0, child);
      child.parent = this;
    }
  }
  const row = (id, text) => new Node('.rec[data-id]', [], { 'data-id': String(id) }, text);
  const expanded = row(2, '展开的执行链统计'), pending = row(3, '等待中'), removed = row(1, '旧条目');
  const list = rows => new Node('[data-record-list]', rows);
  const body = (channel, rows, cursor) => new Node('#activity-body', [list(rows)], { 'data-channel': channel, 'data-tab': 'records', 'data-last-record': String(cursor) });
  const oldBody = body('ch', [removed, expanded, pending], 3);
  const oldList = oldBody.children[0], updated = row(3, '已完成'), fresh = row(4, '新条目');
  const oldPanel = new Node('aside', [oldBody]);
  assert.equal(patchRecordsPanel(oldPanel, new Node('aside', [body('other', [], 0)])), false);
  assert.equal(patchRecordsPanel(oldPanel, new Node('aside', [body('ch', [row(2, expanded.text), updated, fresh], 4)])), true);
  assert.equal(oldPanel.children[0], oldBody);
  assert.equal(oldBody.children[0], oldList);
  assert.equal(oldBody.attrs['data-last-record'], '4');
  assert.deepEqual(oldList.children.map(node => node.dataset.id), ['2', '3', '4']);
  assert.equal(oldList.children[0], expanded);
  assert.equal(oldList.children[1], updated);
  assert.equal(oldList.children[2], fresh);
  assert.equal(removed.parent, null);
});

test('沙盒画布与 Gen Shell 截屏桥接：默认开启 WebGL preserveDrawingBuffer 且响应 octopus.canvas.capture', async () => {
  const { renderSandboxDocument } = await import('../daemon/src/ui-copilot.ts');
  const canvasSrc = readFileSync(new URL('./canvas.js', import.meta.url), 'utf8');
  const canvasWin = {};
  vm.runInNewContext(canvasSrc, { window: canvasWin }, { filename: 'apps/web/canvas.js' });
  const bridgeHtml = canvasWin.OCTO_CANVAS.buildBridgeScript('cv_1', 2, 'full');
  const bridgeCode = bridgeHtml.replace(/^<script>|<\/script>$/g, '');

  // 1) canvas.js 桥接脚本包装 HTMLCanvasElement.prototype.getContext：webgl/webgl2 默认 preserveDrawingBuffer: true，显式 false 不覆写
  const receivedAttrs = [];
  function FakeCanvas() {}
  FakeCanvas.prototype.getContext = function(type, attrs) {
    receivedAttrs.push([type, attrs]);
    return { type, attrs };
  };
  const posted = [];
  const msgListeners = [];
  const parentWin = { postMessage(msg) { posted.push(msg); } };
  const ctxWin = {
    parent: parentWin,
    innerWidth: 400,
    innerHeight: 300,
    devicePixelRatio: 1,
    HTMLCanvasElement: FakeCanvas,
    addEventListener(ev, fn) { if (ev === 'message') msgListeners.push(fn); },
    setTimeout,
    clearTimeout,
  };
  ctxWin.window = ctxWin;
  vm.runInNewContext(bridgeCode, {
    window: ctxWin,
    HTMLCanvasElement: FakeCanvas,
    document: { readyState: 'complete', documentElement: { scrollHeight: 0, clientWidth: 400, clientHeight: 300 }, body: { scrollHeight: 0 }, querySelectorAll: () => [] },
    addEventListener: ctxWin.addEventListener,
    setTimeout,
    clearTimeout,
  });
  const c = new FakeCanvas();
  c.getContext('webgl');
  c.getContext('webgl2', { antialias: true });
  c.getContext('webgl', { preserveDrawingBuffer: false });
  c.getContext('2d');
  assert.deepEqual(JSON.parse(JSON.stringify(receivedAttrs)), [
    ['webgl', { preserveDrawingBuffer: true }],
    ['webgl2', { antialias: true, preserveDrawingBuffer: true }],
    ['webgl', { preserveDrawingBuffer: false }],
    ['2d', null],
  ]);

  // 2) Gen Shell sandboxBootstrap 同样注入 preserveDrawingBuffer 包装与 octopus.canvas.capture 响应
  const genDoc = renderSandboxDocument('<canvas id="gl"></canvas>');
  assert.match(genDoc, /preserveDrawingBuffer:\s*true/);
  assert.match(genDoc, /octopus\.canvas\.capture/);
  assert.match(genDoc, /octopus\.canvas\.capture\.result/);
});

test('capture.js 截屏对可见沙盒 iframe 并发采集 postMessage 快照并合成，超时安全回退且清理监听', async () => {
  const captureSrc = readFileSync(new URL('./capture.js', import.meta.url), 'utf8');
  const winListeners = new Map();
  const fakePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const postedToFrame = [];
  const fakeFrameWin = {
    postMessage(msg) {
      postedToFrame.push(msg);
      if (msg.type === 'octopus.canvas.capture') {
        queueMicrotask(() => {
          for (const fn of winListeners.get('message') ?? []) {
            // 伪造 source: null 或非 base64 png 的消息必须被忽略，不能抢占 pending
            fn({ source: null, data: { type: 'octopus.canvas.capture.result', requestId: msg.requestId, png: fakePng } });
            fn({ source: fakeFrameWin, data: { type: 'octopus.canvas.capture.result', requestId: msg.requestId, png: fakePng } });
          }
        });
      }
    },
  };
  let replacedWith = null;
  const makeCopy = () => ({
    attributes: [{ name: 'class', value: 'canvas-frame' }],
    style: {},
    replaceWith(rep) { replacedWith = rep; },
    remove() {},
    setAttribute() {},
    toggleAttribute() {},
  });
  const iframeEl = {
    localName: 'iframe',
    contentWindow: fakeFrameWin,
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 310, bottom: 210, width: 300, height: 200 }),
    scrollLeft: 0,
    scrollTop: 0,
  };
  const iframeCopy = makeCopy();
  const rootEl = {
    scrollLeft: 0,
    scrollTop: 0,
    style: {},
    querySelectorAll(sel) {
      if (sel === 'iframe') return [iframeEl];
      if (sel === '*') return [iframeEl];
      return [];
    },
    cloneNode() {
      return {
        style: {},
        querySelectorAll(sel) { return sel === '*' ? [iframeCopy] : []; },
        querySelector(sel) {
          if (sel === 'head') return { append() {} };
          if (sel === 'body') return { style: {} };
          return null;
        },
      };
    },
  };
  const layerListeners = new Map();
  const layer = {
    style: {},
    className: '',
    classList: { toggle() {}, add() {}, remove() {} },
    innerHTML: '',
    setAttribute() {},
    focus() {},
    addEventListener(type, fn) { (layerListeners.get(type) ?? layerListeners.set(type, []).get(type)).push(fn); },
    removeEventListener() {},
    querySelector() { return { style: {}, classList: { toggle() {}, add() {}, remove() {} }, hidden: false, textContent: '', disabled: false, width: 0, height: 0, getContext: () => ({ clearRect() {}, save() {}, restore() {}, rect() {}, clip() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {}, setTransform() {} }), querySelectorAll: () => [], getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }), setAttribute() {} }; },
    querySelectorAll() { return []; },
    remove() {},
    dispatch(type, ev) { for (const fn of layerListeners.get(type) ?? []) fn(ev); },
  };
  const win = {
    innerWidth: 800,
    innerHeight: 600,
    devicePixelRatio: 1,
    location: { origin: 'http://192.168.1.10:3000' },
    addEventListener(type, fn) { (winListeners.get(type) ?? winListeners.set(type, []).get(type)).push(fn); },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  const doc = {
    documentElement: rootEl,
    body: { classList: { add() {}, remove() {} }, appendChild() {}, append() {} },
    styleSheets: [],
    addEventListener() {},
    removeEventListener() {},
    createElement(tag) {
      if (tag === 'div' && !layer._created) { layer._created = true; return layer; }
      if (tag === 'canvas') {
        return {
          width: 0, height: 0, style: {},
          getContext: () => ({ fillStyle: '', fillRect() {}, drawImage() {}, save() {}, restore() {}, clearRect() {}, setTransform() {} }),
          toBlob: cb => cb(new Blob(['png'], { type: 'image/png' })),
        };
      }
      return { tagName: tag.toUpperCase(), style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
    },
  };
  class FakeImage {
    set src(v) { this._src = v; }
    decode() { return Promise.resolve(); }
  }
  const modWin = {};
  const ctx = {
    window: Object.assign(win, modWin),
    document: doc,
    getComputedStyle: () => ({ width: '300px', height: '200px', display: 'block', visibility: 'visible', objectFit: 'fill', colorScheme: 'light', backgroundColor: 'rgb(255, 255, 255)', fontFamily: 'sans-serif', fontSize: '14px', fontWeight: '400', lineHeight: '1.5', getPropertyValue: () => '#e00' }),
    XMLSerializer: class { serializeToString() { return '<html></html>'; } },
    Image: FakeImage,
    File,
    Blob,
    URL,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: id => clearTimeout(id),
  };
  vm.runInNewContext(captureSrc, ctx, { filename: 'apps/web/capture.js' });
  const files = [];
  ctx.window.OCTO_CAPTURE.screenshot({ onError: assert.fail, onFile: f => files.push(f) });
  layer.dispatch('click', { target: { closest: () => ({ dataset: { cap: 'done' }, disabled: false }) } });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(postedToFrame.length, 1);
  assert.equal(postedToFrame[0].type, 'octopus.canvas.capture');
  assert.ok(replacedWith && replacedWith.tagName === 'IMG' && replacedWith.src === fakePng, '可见 iframe 应替换为返回的 PNG 图片');
  assert.equal((winListeners.get('message') ?? []).length, 0, '采集完成后必须清理 window message 监听器');
  assert.equal(files.length, 1);
});

test('界面版本卡片重构：系统默认首行常驻无独立重置按钮、预览/启用/删除与安全登录主题缓存', () => {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(read('copilot.js').toString(), ctx);
  const C = ctx.window.OCTO_COPILOT;

  // 1. 默认态无自定义版本：系统默认首行常驻显示当前生效，无空态，无顶栏恢复系统默认按钮
  const defCard = C.renderUiVersionsCard({ active: null, draft: null, versions: [] });
  assert.doesNotMatch(defCard, /card-empty/);
  assert.doesNotMatch(defCard, /恢复系统默认/);
  assert.match(defCard, /uiver-default[\s\S]*系统默认[\s\S]*当前生效/);
  assert.doesNotMatch(defCard, /data-act="ui-version-delete"/);

  // 2. 有生效 v2 与历史 v1：系统默认在首行可预览/启用，v2 当前生效不可删，v1 可预览/启用/删除
  const customCard = C.renderUiVersionsCard({
    active: { id: 'ver-2', version: 2, title: '深海蓝' },
    draft: null,
    versions: [
      { id: 'ver-2', version: 2, title: '深海蓝', created_at: '2026-12-06T00:00:00Z' },
      { id: 'ver-1', version: 1, title: '暖沙', created_at: '2026-12-05T00:00:00Z' },
    ],
  }, { confirmDeleteId: 'ver-1' });
  assert.ok(customCard.indexOf('uiver-default') < customCard.indexOf('深海蓝'), '系统默认应排在首行');
  assert.doesNotMatch(customCard, /回滚到此版本/);
  assert.match(customCard, /data-act="ui-version-preview" data-version-id="default"/);
  assert.match(customCard, /data-act="ui-version-reset"/);
  assert.match(customCard, /data-act="ui-version-preview" data-version-id="ver-1"/);
  assert.match(customCard, /data-act="ui-version-rollback" data-version-id="ver-1"[^>]*>启用</);
  assert.match(customCard, /data-act="ui-version-delete" data-version-id="ver-1"/);
  assert.doesNotMatch(customCard, /data-act="ui-version-delete" data-version-id="ver-2"/, '当前生效版本绝不显示删除按钮');
  assert.match(customCard, /data-act="ui-version-delete-ok" data-version-id="ver-1"/, '待确认时按不可变 id 渲染行内删除确认');

  // 3. 登录主题缓存仅保留安全视觉字段，过滤 custom_css / views / 危险 token；localStorage 抛 SecurityError 时静默兜底
  const storeMap = new Map();
  const fakeStorage = {
    getItem: k => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: k => storeMap.delete(k),
  };
  C.writeLoginTheme({
    theme: {
      mode: 'dark',
      accent: '#2563eb',
      custom_css: 'body { display: none; }',
      tokens: { '--bg': '#0b1020', '--bad-url': 'url(javascript:alert(1))', __proto__: 'bad' },
    },
    views: [{ id: 'secret', title: '内部数据' }],
    shell: { mode: 'replace', view_id: 'secret' },
  }, fakeStorage);
  const rawCached = fakeStorage.getItem('octopus.loginTheme');
  assert.ok(rawCached);
  assert.doesNotMatch(rawCached, /custom_css|内部数据|javascript:|replace/);
  const loaded = C.readLoginTheme(fakeStorage);
  assert.deepEqual(JSON.parse(JSON.stringify(loaded)), { theme: { mode: 'dark', accent: '#2563eb', tokens: { '--bg': '#0b1020' } } });
  C.clearLoginTheme(fakeStorage);
  assert.equal(C.readLoginTheme(fakeStorage), null);

  // localStorage getter 抛 SecurityError 时不崩溃
  const blockedCtx = vm.createContext({ window: {} });
  Object.defineProperty(blockedCtx, 'localStorage', {
    get() {
      const err = new Error('Storage access denied');
      err.name = 'SecurityError';
      throw err;
    },
  });
  vm.runInContext(read('copilot.js').toString(), blockedCtx);
  const CB = blockedCtx.window.OCTO_COPILOT;
  assert.doesNotThrow(() => CB.writeLoginTheme({ theme: { mode: 'dark' } }));
  assert.equal(CB.readLoginTheme(), null);
  assert.doesNotThrow(() => CB.clearLoginTheme());
});

test('生成期协作光标（phase=generating）目标区域定位、脉冲高亮框与自动清理，及替换壳双缓冲 iframe 无闪烁切换', () => {
  const timers = new Map();
  let nextTid = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTid++;
    timers.set(id, { fn, ms });
    return id;
  };
  const fakeClearTimeout = id => { timers.delete(id); };

  const makeEl = (tag, { id = '', className = '', rect = { left: 0, top: 0, width: 400, height: 300 }, dataset = {} } = {}) => {
    const classes = new Set(className ? className.split(/\s+/).filter(Boolean) : []);
    const attrs = {};
    const props = {};
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      nodeName: tag.toUpperCase(),
      id,
      dataset: { ...dataset },
      children: [],
      parentNode: null,
      isConnected: true,
      innerHTML: '',
      textContent: '',
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); },
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        contains: c => classes.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
      },
      style: {
        setProperty: (k, v) => { props[k] = v; },
        getPropertyValue: k => props[k] || '',
      },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: k => attrs[k] ?? null,
      removeAttribute: k => { delete attrs[k]; },
      getBoundingClientRect: () => rect,
      appendChild(child) {
        child.parentNode = el;
        child.isConnected = true;
        el.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentNode = el;
        child.isConnected = true;
        const idx = el.children.indexOf(ref);
        if (idx >= 0) el.children.splice(idx, 0, child);
        else el.children.push(child);
        return child;
      },
      get nextSibling() {
        if (!el.parentNode) return null;
        const idx = el.parentNode.children.indexOf(el);
        return idx >= 0 ? (el.parentNode.children[idx + 1] ?? null) : null;
      },
      remove() {
        if (el.parentNode) {
          el.parentNode.children = el.parentNode.children.filter(c => c !== el);
          el.parentNode = null;
        }
        el.isConnected = false;
      },
      contains(node) {
        if (node === el) return true;
        return el.children.some(c => c.contains?.(node));
      },
      addEventListener(type, fn) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        listeners.set(type, list.filter(f => f !== fn));
      },
      dispatch(type) {
        for (const fn of [...(listeners.get(type) ?? [])]) fn({ type, target: el });
      },
      querySelector(sel) {
        if (sel === '.copilot-cursor-tag') return el._tagEl ?? (el._tagEl = makeEl('span'));
        if (sel === '.copilot-cursor-label') return el._labelEl ?? (el._labelEl = makeEl('span', { className: 'copilot-cursor-act copilot-cursor-label is-hidden' }));
        return null;
      },
    };
    return el;
  };

  const sidebarEl = makeEl('aside', { id: 'side', rect: { left: 0, top: 0, width: 240, height: 800 } });
  const mainEl = makeEl('main', { id: 'main', rect: { left: 240, top: 0, width: 1040, height: 800 } });
  const slotEl = makeEl('div', { rect: { left: 280, top: 64, width: 600, height: 180 } });
  const body = makeEl('body');
  const fakeDoc = {
    body,
    documentElement: { lang: 'zh-CN' },
    createElement: tag => makeEl(tag),
    getElementById: id => body.children.find(c => c.id === id) ?? null,
    querySelector: sel => {
      if (sel === '#side' || sel === '.sidebar') return sidebarEl;
      if (sel === '#main' || sel === '.main') return mainEl;
      if (sel === '[data-slot="channel.top"]') return slotEl;
      return null;
    },
  };
  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };

  const ctx = vm.createContext({
    window: fakeWin,
    document: fakeDoc,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
  });
  vm.runInContext(read('copilot.js').toString(), ctx);
  const C = ctx.window.OCTO_COPILOT;

  // 1. phase='generating' 定位目标区域、显示阶段浮标与脉冲高亮框
  const layer = C.createCursorLayer({ doc: fakeDoc, win: fakeWin, idleMs: 5000, leaveMs: 0 });
  layer.updatePresence({ agent: 'main.ch1.local', role: 'main', phase: 'generating', label: '搭建界面布局', target: 'sidebar' });
  const layerEl = fakeDoc.getElementById('copilot-layer');
  assert.ok(layerEl, '应挂载 #copilot-layer');
  const cursorEl = layerEl.children.find(c => c.classList.contains('copilot-cursor'));
  const frameEl = layerEl.children.find(c => c.classList.contains('copilot-gen-frame'));
  assert.ok(cursorEl && cursorEl.classList.contains('is-generating'), '生成态光标应带 is-generating 类');
  assert.equal(cursorEl.classList.contains('is-main'), true, '默认 main 角色光标应带 is-main 类');
  assert.equal(cursorEl._labelEl.textContent, '搭建界面布局');
  assert.ok(frameEl, '应渲染脉冲高亮框 .copilot-gen-frame');
  assert.equal(frameEl.style.getPropertyValue('--gw'), '240px');

  // 支持安全 [data-slot="..."] 选择器
  layer.updatePresence({ agent: 'main.ch1.local', role: 'main', phase: 'generating', label: '更新界面视图', target: '[data-slot="channel.top"]' });
  assert.equal(frameEl.style.getPropertyValue('--gx'), '280px');
  assert.equal(frameEl.style.getPropertyValue('--gw'), '600px');

  // 未找到目标时安全回落视口中心并清理高亮框
  layer.updatePresence({ agent: 'main.ch1.local', role: 'main', phase: 'generating', label: '构建界面壳层', target: 'nonexistent-region' });
  assert.equal(cursorEl.getAttribute('data-cx'), '640');
  assert.equal(layerEl.children.filter(c => c.classList.contains('copilot-gen-frame')).length, 0);

  // clearGenerating 与 phase='idle' 均清理光标与高亮框
  layer.updatePresence({ agent: 'main.ch1.local', role: 'main', phase: 'generating', label: '更新界面视图', target: 'main' });
  assert.equal(layerEl.children.filter(c => c.classList.contains('copilot-gen-frame')).length, 1);
  layer.clearGenerating();
  assert.equal(layer.listActive().length, 0);
  assert.equal(layerEl.children.filter(c => c.classList.contains('copilot-gen-frame')).length, 0);

  // 2. 双缓冲 swapSandboxFrame + mountSandboxes：仅匹配令牌的 ui.ready 提交切换，超时/失败保留旧壳，A->B->A 取消预备帧，不变 URL 同步更新 sources 白名单
  const winListeners = new Map();
  const bridgeWin = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      winListeners.set(type, list.filter(f => f !== fn));
    },
    dispatchMessage(event) {
      for (const fn of [...(winListeners.get('message') ?? [])]) fn(event);
    },
  };
  const makeSandboxFrame = (url, sources = 'approvals') => {
    const f = makeEl('iframe', {
      className: 'cview-sandbox-frame',
      dataset: { sandboxUrl: url, sandboxOwner: 'view:home', sandboxSources: sources },
    });
    const posted = [];
    f.posted = posted;
    f.contentWindow = { postMessage: msg => posted.push(msg) };
    return f;
  };
  const hostBox = makeEl('section', { className: 'card cview-sandbox is-viewport' });
  hostBox.querySelectorAll = sel => (sel === 'iframe.cview-sandbox-frame' ? hostBox.children.filter(c => c.nodeName === 'IFRAME') : []);
  const frameA = makeSandboxFrame('/ui/sandbox?v=d1&h=a', 'approvals');
  hostBox.appendChild(frameA);

  let tokSeq = 0;
  let currentSourcesData = { approvals: [{ id: 1 }], schedules: [{ id: 2 }] };
  const mountNow = () => C.mountSandboxes(hostBox, {
    shell: hostBox,
    version: 'd1',
    currentVersion: () => 'd1',
    snapshot: (owner, theme) => ({ owner, spec_version: 'd1', context: 'c1', route: '#channel', theme, sources: currentSourcesData }),
    onNavigate: () => ({ ok: true }),
    onRuntimeError: () => { throw new Error('staged error must not degrade working shell'); },
    onIntent: () => {},
    createToken: () => `tok_${++tokSeq}`,
    win: bridgeWin,
    doc: fakeDoc,
  });

  mountNow();
  const tokA = frameA.src.split('#')[1];
  bridgeWin.dispatchMessage({ origin: 'null', source: frameA.contentWindow, data: { type: 'ui.ready', token: tokA } });
  assert.equal(frameA.posted[0]?.type, 'ui.snapshot');
  assert.deepEqual(Object.keys(frameA.posted[0].sources), ['approvals']);

  // P1 #5: 换帧 B 在普通 load 时绝不提前提交；超时 2500ms 未收到 ui.ready 时移除 B、保留正常工作的旧壳 A
  const frameB = makeSandboxFrame('/ui/sandbox?v=d1&h=b', 'approvals');
  C.swapSandboxFrame(frameA, frameB, { fallbackMs: 2500 });
  mountNow();
  assert.equal(hostBox.children.length, 2);
  assert.ok(frameA.classList.contains('is-retiring'));
  assert.ok(frameB.classList.contains('is-staging'));
  assert.equal(frameB.getAttribute('sandbox'), 'allow-scripts');
  assert.doesNotMatch(frameB.getAttribute('sandbox') || '', /allow-same-origin/);
  frameB.dispatch('load');
  assert.equal(frameA.isConnected, true, '仅 load 未收到 ui.ready 不得移除旧壳 A');
  assert.equal(frameB.classList.contains('is-staging'), true, '未收到 ui.ready 不得切显预备帧 B');
  // 触发超时定时器 -> 取消并移除未就绪 B，恢复旧壳 A
  for (const [tid, tObj] of [...timers.entries()]) {
    if (tObj.ms === 2500) { timers.delete(tid); tObj.fn(); }
  }
  assert.equal(frameB.isConnected, false, '超时未就绪预备帧 B 应被取消移除');
  assert.equal(frameA.isConnected, true, '旧壳 A 保持存活');
  assert.equal(frameA.classList.contains('is-retiring'), false, '旧壳 A 恢复活跃状态');

  // P1 #4: 快速 A -> B -> A，调用 cancelPendingSwap(hostBox) 取消预备帧 B 并恢复 A 的活跃桥接资格
  const frameB2 = makeSandboxFrame('/ui/sandbox?v=d1&h=b2', 'approvals');
  C.swapSandboxFrame(frameA, frameB2, { fallbackMs: 2500 });
  mountNow();
  assert.equal(C.cancelPendingSwap(hostBox), true);
  assert.equal(frameB2.isConnected, false, 'A->B->A 必须立即销毁预备帧 B2');
  assert.equal(frameA.classList.contains('is-retiring'), false, 'A 恢复活跃状态');
  assert.equal(hostBox.children.length, 1);

  // P1 #6: 不变 URL 同步更新 sources 白名单（移除 approvals、新增 schedules）-> 推送 ui.patch({ approvals: null, schedules: [...] }) 且零重载
  frameA.dataset.sandboxSources = 'schedules';
  const prevSrcA = frameA.src;
  mountNow();
  assert.equal(frameA.src, prevSrcA, '同步 sources 白名单不得重载 iframe');
  const patchMsg = frameA.posted[frameA.posted.length - 1];
  assert.equal(patchMsg?.type, 'ui.patch');
  assert.equal(patchMsg.sources.approvals, null, '不再订阅的来源应以 null 清除');
  assert.deepEqual(patchMsg.sources.schedules, [{ id: 2 }], '新订阅的来源应推送最新只读快照');

  // P1 #5: 收到匹配令牌的 ui.ready 时才原子切显预备帧 C 并移除旧壳 A（错误令牌不提交）
  const frameC = makeSandboxFrame('/ui/sandbox?v=d1&h=c', 'schedules');
  C.swapSandboxFrame(frameA, frameC, { fallbackMs: 2500 });
  mountNow();
  const tokC = frameC.src.split('#')[1];
  bridgeWin.dispatchMessage({ origin: 'null', source: frameC.contentWindow, data: { type: 'ui.ready', token: 'wrong-token' } });
  assert.equal(frameA.isConnected, true, '错误令牌 ui.ready 不得提交切换');
  bridgeWin.dispatchMessage({ origin: 'null', source: frameC.contentWindow, data: { type: 'ui.ready', token: tokC } });
  assert.equal(frameA.isConnected, false, '匹配令牌 ui.ready 到达后移除旧壳 A');
  assert.equal(frameC.classList.contains('is-staging'), false, '匹配令牌 ui.ready 到达后显形预备帧 C');
  assert.equal(hostBox.children.length, 1);
  assert.equal(hostBox.children[0], frameC);
  C.unmountSandboxes();
});

test('界面能力统一模型前端：copilot.js 拦 image-set()、structured-clone Blob 到沙盒桥接创建/释放 blob URL 与有界 resize', async () => {
  const { renderSandboxDocument } = await import('../daemon/src/ui-copilot.ts');
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(read('copilot.js').toString(), ctx);
  const C = ctx.window.OCTO_COPILOT;

  assert.equal(C.isAllowedSameOriginArtifactUrl('/assets/artifact:bg.png/00112233'), true);
  assert.equal(C.isAllowedSameOriginArtifactUrl('/assets/artifact:evil.svg/00112233'), false);
  assert.equal(C.isAllowedSameOriginArtifactUrl('/assets/artifact:index.html/00112233'), false);
  assert.equal(C.isAllowedSameOriginArtifactUrl('https://evil.example/a.png'), false);
  assert.equal(C.isAllowedArtifactBlobMime('image/png'), true);
  assert.equal(C.isAllowedArtifactBlobMime('font/woff2'), true);
  assert.equal(C.isAllowedArtifactBlobMime('image/svg+xml'), false);
  assert.equal(C.isAllowedArtifactBlobMime('text/html; charset=utf-8'), false);

  // P1 #2: copilot.js 拦截 image-set() / -webkit-image-set() / 转义混淆
  for (const badCss of [
    '.x { background: image-set("data:image/svg+xml,<svg/>" 1x); }',
    '.x { background: -webkit-image-set("https://evil.example/a.png" 1x); }',
    '.x { background: \\69mage-set("data:image/svg+xml,<svg/>" 1x); }',
  ]) {
    let appended = null;
    const fakeDoc = {
      documentElement: { style: { setProperty() {}, removeProperty() {} }, dataset: {} },
      head: { appendChild(el) { appended = el; } },
      getElementById() { return null; },
      createElement(tag) { return { tagName: tag.toUpperCase(), textContent: '' }; },
    };
    C.applySystemTheme({ theme: { custom_css: badCss } }, { doc: fakeDoc });
    assert.equal(appended, null, `copilot.js 应拦截：${badCss}`);
  }

  const posted = [];
  const winListeners = new Map();
  const fakeWin = {
    addEventListener(ev, fn) { winListeners.set(ev, fn); },
    removeEventListener(ev) { winListeners.delete(ev); },
  };
  const fakePngBlob = { kind: 'fake-png-blob', size: 16, type: 'image/png' };
  const iframeListeners = new Map();
  const iframeCreatedBlobs = [];
  const iframeRevokedBlobs = [];
  const fakeFrame = {
    isConnected: true,
    style: { height: '' },
    dataset: { sandboxId: 'sb1', sandboxSources: '', sandboxOwner: 'view:ops', sandboxUrl: '/ui/sandbox?v=v1' },
    contentWindow: {
      postMessage(msg) {
        posted.push(msg);
        for (const fn of iframeListeners.get('message') ?? []) fn({ source: fakeParent, data: msg });
      },
    },
    addEventListener(ev, fn) { if (ev === 'load') this._onLoad = fn; },
    removeEventListener() {},
  };
  const fakeParent = {
    postMessage(msg) {
      const onHostMsg = winListeners.get('message');
      if (onHostMsg) onHostMsg({ origin: 'null', source: fakeFrame.contentWindow, data: msg });
    },
  };
  const mockFetch = async url => {
    if (url.includes('bg.png')) return { ok: true, headers: { get: () => 'image/png' }, blob: async () => fakePngBlob };
    if (url.includes('evil')) return { ok: true, headers: { get: () => 'image/svg+xml' }, blob: async () => ({ size: 16 }) };
    return { ok: true, headers: { get: () => 'text/html; charset=utf-8' }, blob: async () => ({ size: 16 }) };
  };

  // 1. allowResize=false 时忽略 ui.resize
  C.mountSandboxes({ querySelectorAll: () => [fakeFrame] }, {
    version: 'v1',
    currentVersion: () => 'v1',
    snapshot: () => ({ owner: 'view:ops', spec_version: 'v1', route: '#view/ops', sources: {}, theme: {} }),
    createToken: () => '0123456789abcdef0123456789abcdef',
    allowResize: false,
    fetchFn: mockFetch,
    win: fakeWin,
    doc: { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => '' }) }, documentElement: {} },
  });
  const onMsg = winListeners.get('message');
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.ready', token: '0123456789abcdef0123456789abcdef' } });
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.resize', height: 500 } });
  assert.equal(fakeFrame.style.height, '');

  // 2. allowResize=true 时钳制在 120..900
  C.mountSandboxes({ querySelectorAll: () => [fakeFrame] }, {
    version: 'v1',
    currentVersion: () => 'v1',
    snapshot: () => ({ owner: 'view:ops', spec_version: 'v1', route: '#view/ops', sources: {}, theme: {} }),
    createToken: () => '0123456789abcdef0123456789abcdef',
    allowResize: true,
    fetchFn: mockFetch,
    win: fakeWin,
    doc: { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => '' }) }, documentElement: {} },
  });
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.resize', height: 2400 } });
  assert.equal(fakeFrame.style.height, '900px');
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.resize', height: 40 } });
  assert.equal(fakeFrame.style.height, '120px');

  // 3. P1 #4: 宿主直接通过 postMessage 传递 Blob（不在宿主侧 createObjectURL），沙盒桥接在自身不透明源内 createObjectURL 并于 pagehide 释放
  const sbDoc = renderSandboxDocument('<div>ok</div>');
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(sbDoc);
  assert.ok(scriptMatch, 'sandbox 文档应注入 bootstrap 脚本');
  const iframeWin = {};
  const iframeCtx = vm.createContext({
    window: iframeWin,
    parent: fakeParent,
    location: { hash: '#0123456789abcdef0123456789abcdef' },
    document: { querySelectorAll: () => [], documentElement: { clientWidth: 300, clientHeight: 200 } },
    HTMLCanvasElement: undefined,
    URL: {
      createObjectURL(blob) {
        const u = `blob:null/iframe-${iframeCreatedBlobs.length + 1}`;
        iframeCreatedBlobs.push({ url: u, blob });
        return u;
      },
      revokeObjectURL(u) { iframeRevokedBlobs.push(u); },
    },
    addEventListener(ev, fn) {
      if (!iframeListeners.has(ev)) iframeListeners.set(ev, []);
      iframeListeners.get(ev).push(fn);
    },
  });
  vm.runInContext(scriptMatch[1], iframeCtx);
  assert.equal(typeof iframeWin.OCTO_SANDBOX?.requestAsset, 'function');

  const assetRes = await iframeWin.OCTO_SANDBOX.requestAsset('/assets/artifact:bg.png/1');
  assert.equal(assetRes.ok, true);
  assert.equal(assetRes.blob, fakePngBlob);
  assert.equal(assetRes.blob_url, 'blob:null/iframe-1');
  assert.equal(iframeCreatedBlobs.length, 1);
  assert.equal(iframeCreatedBlobs[0].blob, fakePngBlob);
  // 宿主发出的消息包含 blob 而非宿主 blob_url
  const hostMsg = posted.find(m => m.type === 'ui.asset_response' && m.url === '/assets/artifact:bg.png/1');
  assert.equal(hostMsg?.blob, fakePngBlob);
  assert.equal(hostMsg?.blob_url, undefined);

  // SVG/HTML/外域仍被拦截
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.asset_request', request_id: 'r2', url: '/assets/artifact:evil/1' } });
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.asset_request', request_id: 'r3', url: '/assets/artifact:page/1' } });
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.asset_request', request_id: 'r4', url: 'https://evil.example/a.png' } });
  await new Promise(r => setTimeout(r, 20));
  const resp = id => posted.find(m => m.type === 'ui.asset_response' && m.request_id === id);
  assert.equal(resp('r2')?.ok, false);
  assert.equal(resp('r2')?.error_code, 'BLOCKED_CONTENT_TYPE');
  assert.equal(resp('r3')?.ok, false);
  assert.equal(resp('r3')?.error_code, 'BLOCKED_CONTENT_TYPE');
  assert.equal(resp('r4')?.ok, false);
  assert.equal(resp('r4')?.error_code, 'INVALID_ASSET_URL');

  // 沙盒卸载（pagehide）时释放 iframe 内创建的 blob URL
  for (const fn of iframeListeners.get('pagehide') ?? []) fn();
  assert.deepEqual(iframeRevokedBlobs, ['blob:null/iframe-1']);

  // P1 #3: unmountSandboxes({ blankFrames: true }) 立即将 iframe 置空并卸载消息桥
  C.unmountSandboxes({ blankFrames: true });
  assert.equal(fakeFrame.src, 'about:blank');
  assert.equal(winListeners.has('message'), false);
});

test('界面能力统一模型前端：能力收缩时即使表单输入框聚焦（背景重绘被延后）也同步销毁沙盒并卸载消息桥', () => {
  const appSrc = read('app.js').toString();
  const copilotCtx = vm.createContext({ window: {} });
  vm.runInContext(read('copilot.js').toString(), copilotCtx);
  const C = copilotCtx.window.OCTO_COPILOT;

  // 提取 app.js 中的 capabilitiesShrunk / teardownSandboxesImmediately / applyUiState / queueRender / isNonChannelFormFocused 逻辑进行真实执行验证
  const fnSlice = [
    appSrc.match(/function activeUiCapabilities\([\s\S]*?\n\}/)?.[0],
    appSrc.match(/function capabilitiesShrunk\([\s\S]*?\n\}/)?.[0],
    appSrc.match(/function teardownSandboxesImmediately\([\s\S]*?\n\}/)?.[0],
    appSrc.match(/function applyUiState\([\s\S]*?\n\}/)?.[0],
    appSrc.match(/function isNonChannelFormFocused\([\s\S]*?\n\}/)?.[0],
    appSrc.match(/function queueRender\([\s\S]*?\n\}/)?.[0],
  ];
  assert.ok(fnSlice.every(Boolean), 'app.js 应包含能力收缩即时销毁与延迟重绘逻辑');

  const winListeners = new Map();
  const fakeWin = {
    addEventListener(ev, fn) { winListeners.set(ev, fn); },
    removeEventListener(ev) { winListeners.delete(ev); },
  };
  const fakeFrame = {
    isConnected: true,
    src: '/ui/sandbox?v=d1&block_id=sb1&cap=js',
    style: { height: '' },
    dataset: { sandboxId: 'sb1', sandboxSources: '', sandboxOwner: 'view:ops', sandboxUrl: '/ui/sandbox?v=d1&block_id=sb1&cap=js' },
    contentWindow: { postMessage() {} },
    addEventListener(ev, fn) { if (ev === 'load') this._onLoad = fn; },
    removeEventListener() {},
  };
  const focusedInput = { tagName: 'INPUT', id: 'project-name-input' };
  const fakeRoot = {
    contains: el => el === focusedInput,
    querySelectorAll: sel => (sel === 'iframe.cview-sandbox-frame' ? [fakeFrame] : []),
  };
  let renderCount = 0;
  let rafCallback = null;

  C.mountSandboxes(fakeRoot, {
    version: 'd1',
    currentVersion: () => 'd1',
    snapshot: () => ({ owner: 'view:ops', spec_version: 'd1', route: '#view/ops', sources: {}, theme: {} }),
    createToken: () => '0123456789abcdef0123456789abcdef',
    allowResize: true,
    win: fakeWin,
    doc: { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => '' }) }, documentElement: {} },
  });
  assert.equal(winListeners.has('message'), true);

  const appCtx = vm.createContext({
    C,
    P: {
      view: 'project-settings',
      set: null,
      apprTab: null,
      uiState: { draft: { id: 'd1', spec: { version: 1 } }, active: null, active_capabilities: ['js', 'asset:https://cdn.example.com'] },
      uiEscape: false,
      uiDegraded: false,
      copilotActive: false,
      viewSourcesByOwner: {},
    },
    S: { phase: 'app', pageKey: 'project-settings::' },
    root: fakeRoot,
    genShell: null,
    cursorLayer: null,
    copilotDock: { setMode() {} },
    location: { search: '' },
    urlUiDefault: () => false,
    document: { activeElement: focusedInput },
    pendingRender: null,
    pendingRenderBg: false,
    deferredBgRender: false,
    currentPageKey: () => 'project-settings::',
    currentSpecKey: () => 'd1',
    syncTheme() {},
    syncCopilotDock() {},
    hideGenShell() {},
    syncGenShell() {},
    handleUiDegrade() {},
    buildGenSnapshot: () => ({}),
    dispatchGenIntent: () => ({}),
    handleSandboxIntent() {},
    rid: () => '0123456789abcdef0123456789abcdef',
    window: fakeWin,
    render: () => { renderCount++; },
    requestAnimationFrame: fn => { rafCallback = fn; },
  });
  vm.runInContext(fnSlice.join('\n\n'), appCtx);

  // 模拟 ui.version.updated 撤销 js：背景重绘因输入框聚焦而延后，但沙盒 iframe 与消息桥必须同步销毁
  const res = appCtx.applyUiState({ draft: { id: 'd1', spec: { version: 1 } }, active: null, active_capabilities: ['asset:https://cdn.example.com'] });
  appCtx.queueRender({ background: true });
  assert.equal(res.capsShrunk, true);
  assert.equal(fakeFrame.src, 'about:blank', '能力收缩时必须同步将沙盒 iframe 置空');
  assert.equal(fakeFrame.dataset.sandboxUrl, undefined);
  assert.equal(winListeners.has('message'), false, '能力收缩时必须同步卸载沙盒消息桥');

  // 执行 rAF：由于输入框仍聚焦，render 确实被延后，证明销毁不依赖 render()
  rafCallback?.();
  assert.equal(renderCount, 0);
  assert.equal(appCtx.deferredBgRender, true);
});

test('界面能力统一模型前端：project.js 已批准的界面能力卡片渲染与一键撤销', async () => {
  const { projectPages } = await import(new URL('./pages/project.js', import.meta.url).href);
  const stateMap = new Map();
  const writes = [];
  const refreshed = [];
  let capsData = {
    project: 'p1',
    capabilities: [
      { id: 'uic_1', project: 'p1', capability: 'js', scope: 'project', granted_by_msg_id: '10', created_at: Date.UTC(2026, 11, 8, 1, 0, 0), revoked_at: null },
      { id: 'uic_2', project: 'p1', capability: 'asset:https://cdn.example.com', scope: 'once', granted_by_msg_id: '11', created_at: Date.UTC(2026, 11, 8, 1, 5, 0), revoked_at: null },
    ],
  };
  const ctx = {
    P: { psProject: 'p1', projectId: 'p1', modal: null, projects: [{ id: 'p1', name: '演示项目', apps: [], disabled_apps: [], auto_run: false }] },
    S: {},
    state: (k, init) => { if (!stateMap.has(k)) stateMap.set(k, init()); return stateMap.get(k); },
    projectOf: id => ({ id, name: '演示项目', apps: [], disabled_apps: [], auto_run: false }),
    channelsOf: () => [],
    channelOf: () => null,
    data: key => {
      if (key === 'uiCaps:p1') return { value: capsData, failed: false };
      if (key === 'apps') return { value: [], failed: false };
      return { value: undefined, failed: false };
    },
    write: async (_key, cmd, args) => {
      writes.push({ cmd, args });
      capsData = { project: 'p1', capabilities: capsData.capabilities.filter(c => c.id !== args.id) };
      return { revoked: true };
    },
    refresh: key => refreshed.push(key),
    render: () => {},
    gone: () => false,
    skeleton: () => '<div class="sk"></div>',
    failBlock: () => '<div class="fail"></div>',
    time: iso => iso.slice(0, 16),
  };
  const pages = projectPages(ctx);
  pages.acts['ps-tab']({ dataset: { v: 'app' } });
  const html = pages.views['project-settings']();
  assert.match(html, /已批准的界面能力/);
  assert.match(html, /js/);
  assert.match(html, /asset:https:\/\/cdn\.example\.com/);
  assert.match(html, /本项目允许/);
  assert.match(html, /仅本次允许/);
  assert.match(html, /data-act="ps-uicap-revoke" data-id="uic_1"/);

  // 点击一键撤销 -> 调用 ui.capability_revoke 并刷新 uiCaps:p1
  pages.acts['ps-uicap-revoke']({ dataset: { id: 'uic_1' } });
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(writes, [{ cmd: 'ui.capability_revoke', args: { id: 'uic_1', project: 'p1' } }]);
  assert.ok(refreshed.includes('uiCaps:p1'));
  const htmlAfter = pages.views['project-settings']();
  assert.doesNotMatch(htmlAfter, /data-id="uic_1"/);
  assert.match(htmlAfter, /data-id="uic_2"/);

  // 空态文案
  capsData = { project: 'p1', capabilities: [] };
  assert.match(pages.views['project-settings'](), /暂无已批准的界面能力/);

  // runtime:wasm 渲染简洁可读标签与撤销按钮
  capsData = {
    project: 'p1',
    capabilities: [
      { id: 'uic_w', project: 'p1', capability: 'runtime:wasm', scope: 'project', granted_by_msg_id: '12', created_at: Date.UTC(2026, 11, 8, 2, 0, 0), revoked_at: null },
    ],
  };
  const wasmHtml = pages.views['project-settings']();
  assert.match(wasmHtml, /高性能渲染与计算/);
  assert.match(wasmHtml, /runtime:wasm/);
  assert.match(wasmHtml, /data-act="ps-uicap-revoke" data-id="uic_w"/);
});

test('OCTO_SANDBOX.requestAssetBuffer 零拷贝 Transferable ArrayBuffer 桥接、MIME 黑名单、体积上限与未授权拦截', async () => {
  const { renderSandboxDocument } = await import(new URL('../daemon/src/ui-copilot.ts', import.meta.url).href);
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(read('copilot.js').toString(), ctx);
  const C = ctx.window.OCTO_COPILOT;

  const posted = [];
  const winListeners = new Map();
  const fakeWin = {
    addEventListener(ev, fn) { winListeners.set(ev, fn); },
    removeEventListener(ev) { winListeners.delete(ev); },
  };
  const iframeListeners = new Map();
  const fakeFrame = {
    isConnected: true,
    src: '/ui/sandbox?v=v1&block_id=sb1',
    style: { height: '' },
    dataset: { sandboxId: 'sb1', sandboxSources: '', sandboxOwner: 'view:splat', sandboxUrl: '/ui/sandbox?v=v1&block_id=sb1' },
    contentWindow: {
      postMessage(msg, _targetOrigin, transfer) {
        posted.push({ msg, transfer });
        for (const fn of iframeListeners.get('message') ?? []) fn({ source: fakeParent, data: msg });
      },
    },
    addEventListener(ev, fn) { if (ev === 'load') this._onLoad = fn; },
    removeEventListener() {},
  };
  const fakeParent = {
    postMessage(msg) {
      const onHostMsg = winListeners.get('message');
      if (onHostMsg) onHostMsg({ origin: 'null', source: fakeFrame.contentWindow, data: msg });
    },
  };

  const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).buffer;
  const spzBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]).buffer;
  const bigBytes = new Uint8Array(2048).buffer;
  let canceledOversized = false;

  const mockFetch = async url => {
    if (url.includes('engine.wasm')) {
      return { ok: true, headers: { get: k => (k === 'content-type' ? 'application/wasm' : String(wasmBytes.byteLength)) }, arrayBuffer: async () => wasmBytes };
    }
    if (url.includes('scene.spz')) {
      return { ok: true, headers: { get: k => (k === 'content-type' ? 'application/octet-stream' : String(spzBytes.byteLength)) }, arrayBuffer: async () => spzBytes };
    }
    if (url.includes('huge.bin')) {
      return {
        ok: true,
        headers: { get: k => (k === 'content-type' ? 'application/octet-stream' : '99999999') },
        body: { cancel: async () => { canceledOversized = true; } },
        arrayBuffer: async () => bigBytes,
      };
    }
    if (url.includes('actual-big.bin')) {
      return {
        ok: true,
        headers: { get: k => (k === 'content-type' ? 'application/octet-stream' : null) },
        arrayBuffer: async () => bigBytes,
      };
    }
    if (url.includes('evil-svg')) {
      return { ok: true, headers: { get: () => 'image/svg+xml' }, arrayBuffer: async () => new ArrayBuffer(8) };
    }
    if (url.includes('evil-js')) {
      return { ok: true, headers: { get: () => 'application/javascript' }, arrayBuffer: async () => new ArrayBuffer(8) };
    }
    return { ok: true, headers: { get: () => 'text/html; charset=utf-8' }, arrayBuffer: async () => new ArrayBuffer(8) };
  };

  const sbDoc = renderSandboxDocument('<canvas id="gl"></canvas>');
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(sbDoc);
  assert.ok(scriptMatch);
  const iframeWin = {};
  const iframeCtx = vm.createContext({
    window: iframeWin,
    parent: fakeParent,
    location: { hash: '#0123456789abcdef0123456789abcdef' },
    document: { querySelectorAll: () => [], documentElement: { clientWidth: 300, clientHeight: 200 } },
    HTMLCanvasElement: undefined,
    addEventListener(ev, fn) {
      if (!iframeListeners.has(ev)) iframeListeners.set(ev, []);
      iframeListeners.get(ev).push(fn);
    },
  });
  vm.runInContext(scriptMatch[1], iframeCtx);
  assert.equal(typeof iframeWin.OCTO_SANDBOX?.requestAssetBuffer, 'function');

  // 1. 未授权（allowAssetBridge: false）时拒绝读取
  C.mountSandboxes({ querySelectorAll: () => [fakeFrame] }, {
    version: 'v1',
    currentVersion: () => 'v1',
    snapshot: () => ({ owner: 'view:splat', spec_version: 'v1', route: '#view/splat', sources: {}, theme: {} }),
    createToken: () => '0123456789abcdef0123456789abcdef',
    allowResize: false,
    allowAssetBridge: false,
    maxAssetBytes: 1024,
    fetchFn: mockFetch,
    win: fakeWin,
    doc: { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => '' }) }, documentElement: {} },
  });
  const onMsg = winListeners.get('message');
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.ready', token: '0123456789abcdef0123456789abcdef' } });
  await assert.rejects(
    () => iframeWin.OCTO_SANDBOX.requestAssetBuffer('/assets/artifact:engine.wasm/1'),
    err => err.code === 'CAPABILITY_REQUIRED',
  );

  // 2. 授权后支持 application/wasm 与 application/octet-stream，且经 Transferable [buffer] 零拷贝传入
  C.mountSandboxes({ querySelectorAll: () => [fakeFrame] }, {
    version: 'v1',
    currentVersion: () => 'v1',
    snapshot: () => ({ owner: 'view:splat', spec_version: 'v1', route: '#view/splat', sources: {}, theme: {} }),
    createToken: () => '0123456789abcdef0123456789abcdef',
    allowResize: true,
    allowAssetBridge: true,
    maxAssetBytes: 1024,
    fetchFn: mockFetch,
    win: fakeWin,
    doc: { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => '' }) }, documentElement: {} },
  });

  const wasmRes = await iframeWin.OCTO_SANDBOX.requestAssetBuffer('/assets/artifact:engine.wasm/1');
  assert.equal(wasmRes.buffer, wasmBytes);
  assert.equal(wasmRes.mimeType, 'application/wasm');
  const wasmPost = posted.find(p => p.msg.type === 'ui.asset_buffer_response' && p.msg.url === '/assets/artifact:engine.wasm/1');
  assert.equal(wasmPost?.transfer?.length, 1, '必须通过 Transferable [buffer] 零拷贝传输');
  assert.equal(wasmPost?.transfer?.[0], wasmBytes, '必须通过 Transferable [buffer] 零拷贝传输');

  const spzRes = await iframeWin.OCTO_SANDBOX.requestAssetBuffer('/assets/artifact:scene.spz/1');
  assert.equal(spzRes.buffer, spzBytes);
  assert.equal(spzRes.mimeType, 'application/octet-stream');

  // 3. MIME 黑名单拦截 HTML/SVG/JS，URL 校验拦截危险扩展名与外域
  await assert.rejects(
    () => iframeWin.OCTO_SANDBOX.requestAssetBuffer('/assets/artifact:evil-svg/1'),
    err => err.code === 'BLOCKED_CONTENT_TYPE',
  );
  await assert.rejects(
    () => iframeWin.OCTO_SANDBOX.requestAssetBuffer('/assets/artifact:evil-js/1'),
    err => err.code === 'BLOCKED_CONTENT_TYPE',
  );
  await assert.rejects(
    () => iframeWin.OCTO_SANDBOX.requestAssetBuffer('/assets/artifact:page/1'),
    err => err.code === 'BLOCKED_CONTENT_TYPE',
  );
  await assert.rejects(
    () => iframeWin.OCTO_SANDBOX.requestAssetBuffer('/assets/artifact:evil.html/1'),
    err => err.code === 'INVALID_ASSET_URL',
  );
  await assert.rejects(
    () => iframeWin.OCTO_SANDBOX.requestAssetBuffer('https://evil.example/a.wasm'),
    err => err.code === 'INVALID_ASSET_URL',
  );

  // 4. 超限载荷在 content-length 与实际 byteLength 均拒绝防 OOM
  await assert.rejects(
    () => iframeWin.OCTO_SANDBOX.requestAssetBuffer('/assets/artifact:huge.bin/1'),
    err => err.code === 'ASSET_TOO_LARGE',
  );
  assert.equal(canceledOversized, true, 'content-length 超限时应主动取消响应流防 OOM');
  await assert.rejects(
    () => iframeWin.OCTO_SANDBOX.requestAssetBuffer('/assets/artifact:actual-big.bin/1'),
    err => err.code === 'ASSET_TOO_LARGE',
  );

  C.unmountSandboxes({ blankFrames: true });
});

test('P1 #1：历史版本预览按实际渲染版本校验能力，撤权时同步销毁预览沙盒与双缓冲预备帧', () => {
  const appSrc = read('app.js').toString();
  const copilotCtx = vm.createContext({ window: {} });
  vm.runInContext(read('copilot.js').toString(), copilotCtx);
  const C = copilotCtx.window.OCTO_COPILOT;

  const fnSlice = [
    appSrc.match(/function activeUiCapabilities\([\s\S]*?\n\}/)?.[0],
    appSrc.match(/function startUiPreview\([\s\S]*?\n\}/)?.[0],
    appSrc.match(/function capabilitiesShrunk\([\s\S]*?\n\}/)?.[0],
    appSrc.match(/function teardownSandboxesImmediately\([\s\S]*?\n\}/)?.[0],
    appSrc.match(/function applyUiState\([\s\S]*?\n\}/)?.[0],
  ];
  assert.ok(fnSlice.every(Boolean));

  const winListeners = new Map();
  const fakeWin = {
    addEventListener(ev, fn) { winListeners.set(ev, fn); },
    removeEventListener(ev) { winListeners.delete(ev); },
  };
  const makeClassList = () => {
    const set = new Set();
    return { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c) };
  };
  const makeFrame = url => {
    const f = {
      isConnected: true,
      src: url,
      style: { height: '' },
      classList: makeClassList(),
      dataset: { sandboxId: 'sb1', sandboxSources: '', sandboxOwner: 'view:va', sandboxUrl: url },
      contentWindow: { postMessage() {} },
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      removeAttribute(k) { delete this.attrs[k]; },
      addEventListener() {},
      removeEventListener() {},
      removed: false,
      remove() { this.removed = true; this.isConnected = false; },
    };
    return f;
  };
  const container = {
    children: [],
    appendChild(el) { el.parentNode = this; this.children.push(el); },
  };
  const previewFrame = makeFrame('/ui/sandbox?v=vA&block_id=sb1&cap=js,runtime:wasm');
  container.appendChild(previewFrame);
  const stagedFrame = makeFrame('/ui/sandbox?v=vA&block_id=sb1&cap=js,runtime:wasm&h=2');
  C.swapSandboxFrame(previewFrame, stagedFrame, { fallbackMs: 0 });

  const fakeRoot = {
    querySelectorAll: sel => (sel === 'iframe.cview-sandbox-frame' ? container.children.filter(c => c.isConnected) : []),
  };
  C.mountSandboxes(fakeRoot, {
    version: 'preview:vA',
    currentVersion: () => 'preview:vA',
    snapshot: () => ({ owner: 'view:va', spec_version: 'preview:vA', route: '#view/va', sources: {}, theme: {} }),
    createToken: () => '0123456789abcdef0123456789abcdef',
    allowResize: true,
    allowAssetBridge: true,
    win: fakeWin,
    doc: { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => '' }) }, documentElement: {} },
  });

  const vA = { id: 'vA', version: 1, title: '项目 A 历史版', source_project: 'pA', spec: { version: 1 }, active_capabilities: ['js', 'runtime:wasm'] };
  const vB = { id: 'vB', version: 2, title: '项目 B 活跃版', source_project: 'pB', spec: { version: 1 }, active_capabilities: [] };
  const appCtx = vm.createContext({
    C,
    P: {
      uiState: { draft: null, active: vB, versions: [vB, vA], active_capabilities: [] },
      uiPreview: null,
      uiEscape: false,
      uiDegraded: false,
      copilotActive: false,
      viewSourcesByOwner: {},
    },
    root: fakeRoot,
    genShell: null,
    cursorLayer: null,
    copilotDock: { setMode() {} },
    urlUiDefault: () => false,
    currentSpecKey: () => (appCtx.P.uiPreview ? `preview:${appCtx.P.uiPreview.id}` : 'vB'),
    syncTheme() {},
    syncCopilotDock() {},
    hideGenShell() {},
    syncGenShell() {},
    handleUiDegrade() {},
    buildGenSnapshot: () => ({}),
    dispatchGenIntent: () => ({}),
    handleSandboxIntent() {},
    rid: () => '0123456789abcdef0123456789abcdef',
    render() {},
    window: fakeWin,
    document: {},
  });
  vm.runInContext(fnSlice.join('\n\n'), appCtx);

  // 未预览时使用项目 B 活跃版本能力（空）
  assert.deepEqual(Array.from(appCtx.activeUiCapabilities()), []);

  // 预览项目 A 历史版本 vA 时，activeUiCapabilities 返回 vA 的能力而非 vB 的能力
  appCtx.startUiPreview('vA');
  assert.deepEqual(Array.from(appCtx.activeUiCapabilities()), ['js', 'runtime:wasm']);

  // 撤销项目 A 的 runtime:wasm（活跃版本仍是项目 B）：必须即时销毁预览帧与双缓冲预备帧
  const vAAfter = { ...vA, active_capabilities: ['js'] };
  const res = appCtx.applyUiState(
    { draft: null, active: vB, versions: [vB, vAAfter], active_capabilities: [] },
    { revokedProject: 'pA' },
  );
  assert.equal(res.capsShrunk, true);
  assert.equal(res.revokedRenderedProject, true);
  assert.equal(previewFrame.src, 'about:blank', '历史预览帧必须立即置空');
  assert.equal(stagedFrame.src, 'about:blank', '双缓冲预备帧必须立即置空');
  assert.equal(stagedFrame.removed, true, '双缓冲预备帧必须立即移除');
  assert.equal(winListeners.has('message'), false, '撤权后必须立即卸载消息桥');
  assert.deepEqual(Array.from(appCtx.activeUiCapabilities()), ['js'], '预览态能力清单应同步刷新');
});

test('P1 #2：资产桥支持严格校验的同源 peer 代理 URL、redirect:error 与无 Content-Length 流式 10 MiB 上限取消', async () => {
  const copilotCtx = vm.createContext({ window: {}, Blob });
  vm.runInContext(read('copilot.js').toString(), copilotCtx);
  const C = copilotCtx.window.OCTO_COPILOT;

  const winListeners = new Map();
  const fakeWin = {
    addEventListener(ev, fn) { winListeners.set(ev, fn); },
    removeEventListener(ev) { winListeners.delete(ev); },
  };
  const posted = [];
  const fakeFrame = {
    isConnected: true,
    src: '',
    style: { height: '' },
    dataset: { sandboxId: 'sb-peer', sandboxSources: '', sandboxOwner: 'view:peer', sandboxUrl: '/ui/sandbox?v=v1&block_id=sb-peer' },
    contentWindow: {
      postMessage(msg, _origin, transfer) { posted.push({ msg, transfer }); },
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const fetchCalls = [];
  let streamReads = 0;
  let streamCanceled = false;

  const makeStreamBody = chunks => ({
    getReader() {
      let i = 0;
      return {
        async read() {
          streamReads++;
          if (i >= chunks.length) return { done: true, value: undefined };
          return { done: false, value: chunks[i++] };
        },
        async cancel() { streamCanceled = true; },
        releaseLock() {},
      };
    },
  });

  const peerWasmUrl = '/api/peers/remote-b/artifacts/artifact%3Aengine.wasm%2F1?run=550e8400-e29b-41d4-a716-446655440000';
  const peerPngUrl = '/api/peers/remote-b/artifacts/artifact%3Athumb.png%2F1?run=run-123';
  const chunkedBigUrl = '/assets/artifact:chunked-huge.bin/1';

  const mockFetch = async (url, init) => {
    fetchCalls.push({ url, init });
    if (url === peerWasmUrl) {
      return {
        ok: true,
        headers: { get: k => (k.toLowerCase() === 'content-type' ? 'application/wasm' : null) },
        body: makeStreamBody([new Uint8Array([0x00, 0x61]), new Uint8Array([0x73, 0x6d])]),
      };
    }
    if (url === peerPngUrl) {
      return {
        ok: true,
        headers: { get: k => (k.toLowerCase() === 'content-type' ? 'image/png' : null) },
        body: makeStreamBody([new Uint8Array([137, 80, 78, 71])]),
      };
    }
    if (url === chunkedBigUrl) {
      // 无 Content-Length，分 4 块各 400B，上限 1024B -> 第 3 块即超限并立即 cancel，不读第 4 块
      return {
        ok: true,
        headers: { get: k => (k.toLowerCase() === 'content-type' ? 'application/octet-stream' : null) },
        body: makeStreamBody([new Uint8Array(400), new Uint8Array(400), new Uint8Array(400), new Uint8Array(400)]),
      };
    }
    return { ok: false, status: 404, headers: { get: () => '' } };
  };

  C.mountSandboxes({ querySelectorAll: () => [fakeFrame] }, {
    version: 'v1',
    currentVersion: () => 'v1',
    snapshot: () => ({ owner: 'view:peer', spec_version: 'v1', route: '#view/peer', sources: {}, theme: {} }),
    createToken: () => '0123456789abcdef0123456789abcdef',
    allowResize: true,
    allowAssetBridge: true,
    maxAssetBytes: 1024,
    fetchFn: mockFetch,
    win: fakeWin,
    doc: { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => '' }) }, documentElement: {} },
  });
  const onMsg = winListeners.get('message');
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.ready', token: '0123456789abcdef0123456789abcdef' } });

  // 1. 合法同源 peer 代理 URL（二进制 + 静态媒体）通过，且 fetch 使用 redirect: 'error'
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.asset_buffer_request', request_id: 'p1', url: peerWasmUrl } });
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.asset_request', request_id: 'p2', url: peerPngUrl } });
  await new Promise(r => setTimeout(r, 20));
  const r1 = posted.find(p => p.msg.request_id === 'p1');
  assert.equal(r1?.msg.ok, true);
  assert.equal(r1?.msg.mimeType, 'application/wasm');
  assert.deepEqual(Array.from(new Uint8Array(r1?.msg.buffer)), [0x00, 0x61, 0x73, 0x6d]);
  assert.equal(r1?.transfer?.length, 1);

  const r2 = posted.find(p => p.msg.request_id === 'p2');
  assert.equal(r2?.msg.ok, true);
  assert.equal(r2?.msg.content_type, 'image/png');
  assert.equal(r2?.msg.blob?.size, 4);

  assert.ok(fetchCalls.every(c => c.init?.credentials === 'same-origin' && c.init?.redirect === 'error'), '所有桥接抓取必须显式设置 redirect: error');

  // 2. 路径穿越、多参数注入、local peer、危险扩展名与外域全部拒绝
  const badUrls = [
    '/api/peers/remote-b/artifacts/..%2Fsecret?run=run-1',
    '/api/peers/remote-b/artifacts/artifact%3Aa.wasm%2F1?run=run-1&extra=1',
    '/api/peers/remote-b/artifacts/artifact%3Aa.wasm%2F1',
    '/api/peers/local/artifacts/artifact%3Aa.wasm%2F1?run=run-1',
    '/api/peers/remote-b/artifacts/artifact%3Aevil.html%2F1?run=run-1',
    'https://evil.example/api/peers/remote-b/artifacts/artifact%3Aa.wasm%2F1?run=run-1',
  ];
  badUrls.forEach((url, idx) => {
    onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.asset_buffer_request', request_id: `bad-${idx}`, url } });
  });
  await new Promise(r => setTimeout(r, 20));
  badUrls.forEach((url, idx) => {
    const resp = posted.find(p => p.msg.request_id === `bad-${idx}`);
    assert.equal(resp?.msg.ok, false, `应拒绝恶意 URL: ${url}`);
    assert.equal(resp?.msg.error_code, 'INVALID_ASSET_URL', `应返回 INVALID_ASSET_URL: ${url}`);
  });

  // 3. 无 Content-Length 的流式响应超限时立即 cancel reader，不读后续块
  streamReads = 0;
  streamCanceled = false;
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.asset_buffer_request', request_id: 'chunk-big', url: chunkedBigUrl } });
  await new Promise(r => setTimeout(r, 20));
  const rBig = posted.find(p => p.msg.request_id === 'chunk-big');
  assert.equal(rBig?.msg.ok, false);
  assert.equal(rBig?.msg.error_code, 'ASSET_TOO_LARGE');
  assert.equal(streamCanceled, true, '流式累计字节超限时必须立即 cancel reader');
  assert.equal(streamReads, 3, '第 3 块累计 1200B > 1024B 时应立即中止，不得继续读第 4 块');

  C.unmountSandboxes({ blankFrames: true });
});

test('资产桥调用原生 fetch 与注入 fetchFn 时不绑定 opts 上下文（避免 Chrome Illegal invocation）', async () => {
  const copilotCtx = vm.createContext({ window: {}, Blob });
  const vmGlobal = vm.runInContext('globalThis', copilotCtx);
  const nativeCalls = [];
  copilotCtx.fetch = async function nativeLikeFetch(url, init) {
    'use strict';
    if (this !== vmGlobal) throw new TypeError('Illegal invocation');
    nativeCalls.push({ url, init });
    if (url.endsWith('.png/1')) {
      return {
        ok: true,
        headers: { get: k => (k.toLowerCase() === 'content-type' ? 'image/png' : null) },
        async arrayBuffer() { return new Uint8Array([137, 80, 78, 71]).buffer; },
      };
    }
    return {
      ok: true,
      headers: { get: k => (k.toLowerCase() === 'content-type' ? 'application/wasm' : null) },
      async arrayBuffer() { return new Uint8Array([0x00, 0x61, 0x73, 0x6d]).buffer; },
    };
  };
  vm.runInContext(read('copilot.js').toString(), copilotCtx);
  const C = copilotCtx.window.OCTO_COPILOT;

  const winListeners = new Map();
  const fakeWin = {
    addEventListener(ev, fn) { winListeners.set(ev, fn); },
    removeEventListener(ev) { winListeners.delete(ev); },
  };
  const posted = [];
  const fakeFrame = {
    isConnected: true,
    src: '',
    style: { height: '' },
    dataset: { sandboxId: 'sb-bind', sandboxSources: '', sandboxOwner: 'view:bind', sandboxUrl: '/ui/sandbox?v=v1&block_id=sb-bind' },
    contentWindow: {
      postMessage(msg, _origin, transfer) { posted.push({ msg, transfer }); },
    },
    addEventListener() {},
    removeEventListener() {},
  };

  // 1. 省略 fetchFn（默认使用原生 globalThis.fetch）时，必须以 globalThis 为 this 调用
  C.mountSandboxes({ querySelectorAll: () => [fakeFrame] }, {
    version: 'v1',
    currentVersion: () => 'v1',
    snapshot: () => ({ owner: 'view:bind', spec_version: 'v1', route: '#view/bind', sources: {}, theme: {} }),
    createToken: () => 'abcdef0123456789abcdef0123456789',
    allowResize: true,
    allowAssetBridge: true,
    win: fakeWin,
    doc: { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => '' }) }, documentElement: {} },
  });
  let onMsg = winListeners.get('message');
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.ready', token: 'abcdef0123456789abcdef0123456789' } });
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.asset_request', request_id: 'native-img', url: '/assets/artifact:icon.png/1' } });
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.asset_buffer_request', request_id: 'native-wasm', url: '/assets/artifact:mod.wasm/1' } });
  await new Promise(r => setTimeout(r, 20));

  const rImg = posted.find(p => p.msg.request_id === 'native-img');
  assert.equal(rImg?.msg.ok, true, '原生 fetch 调用 requestAsset 不应触发 Illegal invocation');
  assert.equal(rImg?.msg.content_type, 'image/png');
  const rWasm = posted.find(p => p.msg.request_id === 'native-wasm');
  assert.equal(rWasm?.msg.ok, true, '原生 fetch 调用 requestAssetBuffer 不应触发 Illegal invocation');
  assert.equal(rWasm?.msg.mimeType, 'application/wasm');
  assert.equal(nativeCalls.length, 2);

  // 2. 显式传入 receiver-checking mock fetchFn 时，this 不得绑定到内部 opts 对象
  const customFetch = async function receiverCheckedFetch(url) {
    'use strict';
    if (this !== undefined && this !== vmGlobal) throw new TypeError('Illegal invocation');
    return {
      ok: true,
      headers: { get: k => (k.toLowerCase() === 'content-type' ? 'application/wasm' : null) },
      async arrayBuffer() { return new Uint8Array([0x00, 0x61, 0x73, 0x6d]).buffer; },
    };
  };
  C.mountSandboxes({ querySelectorAll: () => [fakeFrame] }, {
    version: 'v1',
    currentVersion: () => 'v1',
    snapshot: () => ({ owner: 'view:bind', spec_version: 'v1', route: '#view/bind', sources: {}, theme: {} }),
    createToken: () => 'abcdef0123456789abcdef0123456789',
    allowResize: true,
    allowAssetBridge: true,
    fetchFn: customFetch,
    win: fakeWin,
    doc: { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => '' }) }, documentElement: {} },
  });
  onMsg = winListeners.get('message');
  onMsg({ origin: 'null', source: fakeFrame.contentWindow, data: { type: 'ui.asset_buffer_request', request_id: 'custom-wasm', url: '/assets/artifact:custom.wasm/1' } });
  await new Promise(r => setTimeout(r, 20));

  const rCustom = posted.find(p => p.msg.request_id === 'custom-wasm');
  assert.equal(rCustom?.msg.ok, true, '注入 fetchFn 不应绑定 opts 作为 this');
  assert.equal(rCustom?.msg.mimeType, 'application/wasm');

  C.unmountSandboxes({ blankFrames: true });
});

test('i18n.js 界面能力标签中/英/日三语对齐', () => {
  const ctx = vm.createContext({ window: {}, localStorage: { getItem: () => null, setItem() {} }, navigator: { language: 'zh-CN' } });
  vm.runInContext(read('i18n.js').toString(), ctx);
  const { tr } = ctx.window.OCTO_I18N;
  for (const zh of ['页面交互脚本', '高性能渲染与计算', '外部媒体资源', '外部网络请求']) {
    assert.equal(tr(zh, 'zh'), zh);
    const en = tr(zh, 'en');
    assert.ok(en && en !== zh, `en 缺少译文：${zh}`);
    const ja = tr(zh, 'ja');
    assert.ok(ja && ja !== zh && ja !== en, `ja 缺少译文：${zh}`);
  }
});

test('i18n 6 项缺口修复：内置连接器描述、能力审批卡、画布版本标记、默认空态、默认标题与角色提示词 aria-label', () => {
  const ctx = vm.createContext({
    window: { OCTO_MARKDOWN: markdown },
    console,
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { language: 'zh-CN' },
  });
  vm.runInContext(read('i18n.js').toString(), ctx);
  vm.runInContext(read('gen-ui.js').toString(), ctx);
  vm.runInContext(read('canvas.js').toString(), ctx);
  vm.runInContext(read('copilot.js').toString(), ctx);
  const { tr, apply } = ctx.window.OCTO_I18N;

  // 1. 内置托管连接器描述（git/ssh 及旧版 git 容器描述可翻译且中文规整，第三方/自定义描述保留 translate="no"）
  for (const zh of ['在工作区操作 Git 仓库', '在 worker 工作区操作 Git 仓库', '直连 SSH，执行命令和通过 SFTP 交换文件']) {
    assert.ok(tr(zh, 'en') && tr(zh, 'en') !== zh, `en 缺少译文：${zh}`);
    assert.ok(tr(zh, 'ja') && tr(zh, 'ja') !== zh && tr(zh, 'ja') !== tr(zh, 'en'), `ja 缺少译文：${zh}`);
  }
  assert.equal(tr('在 worker 工作区操作 Git 仓库', 'en'), 'Operate Git repositories in workspaces');
  assert.equal(tr('在 worker 工作区操作 Git 仓库', 'ja'), 'ワークスペース内の Git リポジトリを操作');
  const makeConnView = (connectors, sel) => {
    const state = { sel, q: '', preview: null, busy: null, errs: {} };
    const pg = connectorPages({
      state: () => state,
      data: () => ({ value: connectors }),
      need: () => ({ block: '' }),
      time: s => s,
    });
    return pg.views.connectors();
  };
  const gitStoppedHtml = makeConnView([
    { name: 'git', managed: true, state: 'stopped', description: '在工作区操作 Git 仓库', capabilities: ['status'], cmds: [] },
  ], 'git');
  assert.match(gitStoppedHtml, /<dt>描述<\/dt><dd>在工作区操作 Git 仓库<\/dd>/);
  const gitLegacyRunningHtml = makeConnView([
    { name: 'git', managed: true, state: 'running', version: '1.0.0', protocol: 'http', description: '在 worker 工作区操作 Git 仓库', cmds: [] },
  ], 'git');
  assert.match(gitLegacyRunningHtml, /<dt>描述<\/dt><dd>在工作区操作 Git 仓库<\/dd>/);
  assert.doesNotMatch(gitLegacyRunningHtml, /worker/);
  const sshRunningHtml = makeConnView([
    { name: 'ssh', managed: true, builtin: true, state: 'running', version: '1.0.0', protocol: 'http', description: '直连 SSH，执行命令和通过 SFTP 交换文件', cmds: [] },
  ], 'ssh');
  assert.match(sshRunningHtml, /<dt>描述<\/dt><dd>直连 SSH，执行命令和通过 SFTP 交换文件<\/dd>/);
  const customConnHtml = makeConnView([
    { name: 'acme', managed: false, state: 'running', version: '1.0.0', protocol: 'http', description: '内部工单系统', cmds: [] },
  ], 'acme');
  assert.match(customConnHtml, /<dt>描述<\/dt><dd translate="no">内部工单系统<\/dd>/);
  const customManagedDescHtml = makeConnView([
    { name: 'git', managed: true, state: 'running', version: '1.0.0', protocol: 'http', description: '自定义 Git 描述', cmds: [] },
  ], 'git');
  assert.match(customManagedDescHtml, /<dt>描述<\/dt><dd translate="no">自定义 Git 描述<\/dd>/);

  // 1b. 动态列表正则无回溯（ReDoS 防护）：标题含 40 个重复顿号时 50ms 内完成并正确翻译
  const repeatedTitle = `a${'、a'.repeat(40)}`;
  const longApprovalText = `界面草稿「${repeatedTitle}」申请以下能力（共 1 项），请一次性确认授权范围：`;
  const t0 = performance.now();
  const enLong = tr(longApprovalText, 'en');
  const jaLong = tr(longApprovalText, 'ja');
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `翻译含 40 个顿号标题耗时过长：${elapsedMs.toFixed(2)}ms`);
  assert.equal(enLong, `UI draft "${repeatedTitle}" requests the following capabilities (1 total). Confirm the authorization scope:`);
  assert.equal(jaLong, `UI 下書き「${repeatedTitle}」が以下の機能（計 1 件）を要求しています。許可範囲を一括で確認してください：`);
  assert.equal(tr('界面草稿「Rendering demo」申请能力：js、runtime:wasm', 'en'), 'UI draft "Rendering demo" requests capabilities: js, runtime:wasm');
  assert.equal(tr('界面草稿「Rendering demo」申请能力：js、runtime:wasm', 'ja'), 'UI 下書き「Rendering demo」が機能を要求：js、runtime:wasm');
  assert.equal(tr('连接器、应用', 'en'), 'Connectors, Apps');
  assert.equal(tr('连接器、应用', 'ja'), 'コネクタ、アプリ');

  // 1c. 频道时间线与小窗消息正文仅在 msg.ui._system_i18n === true 时允许翻译，普通消息保留 translate="no"
  const appJsSrc = read('app.js').toString();
  assert.match(appJsSrc, /const sysI18n = row\.ui\?_system_i18n === true;|const sysI18n = row\.ui\?\._system_i18n === true;/);
  assert.match(appJsSrc, /<div class="md"\$\{sysI18n \? '' : ' translate="no"'\}>\$\{renderMarkdown\(row\)\}<\/div>/);
  const copilotBodyEl = { innerHTML: '', scrollHeight: 0, scrollTop: 0, clientHeight: 100, children: [] };
  const copilotDoc = {
    documentElement: { lang: 'zh' },
    getElementById: () => null,
    createElement: () => ({
      id: '', className: '', innerHTML: '', dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      setAttribute() {}, getAttribute: () => null,
      addEventListener() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 360, height: 420 }),
      querySelector: sel => (sel === '.copilot-dock-body' ? copilotBodyEl : null),
    }),
    body: { appendChild() {} },
  };
  const copilotWin = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} };
  const capDock = ctx.window.OCTO_COPILOT.createCopilotDock({ doc: copilotDoc, win: copilotWin });
  capDock.update({
    mode: 'dock',
    channelId: 'ch1',
    channelName: 'general',
    messages: [
      { id: 1, origin: 'agent', body: '界面草稿「Rendering demo」申请能力：js、runtime:wasm', ui: { version: 1, _system_i18n: true, blocks: [] } },
      { id: 2, origin: 'agent', body: '普通聊天回复', ui: { version: 1, blocks: [] } },
      { id: 3, origin: 'user', body: '用户消息' },
    ],
  });
  assert.match(copilotBodyEl.innerHTML, /<div class="copilot-msg-text">界面草稿「Rendering demo」申请能力：js、runtime:wasm<\/div>/);
  assert.match(copilotBodyEl.innerHTML, /<div class="copilot-msg-text" translate="no">普通聊天回复<\/div>/);
  assert.match(copilotBodyEl.innerHTML, /<div class="copilot-msg-text" translate="no">用户消息<\/div>/);

  // 2. 系统生成的界面能力审批卡可翻译（草稿标题原样保留），普通非系统卡片保留 translate="no"，且 validateUiSpec 拒绝伪造 _system_i18n
  assert.throws(() => validateUiSpec({ version: 1, _system_i18n: true, blocks: [{ type: 'text', content: 'hi' }] }), /不支持的字段/);
  const approvalCardSpec = {
    version: 1,
    _system_i18n: true,
    blocks: [{
      type: 'card',
      title: '界面能力授权确认',
      blocks: [
        { type: 'text', content: '界面草稿「交互看板草稿」申请以下能力（共 4 项），请一次性确认授权范围：' },
        {
          type: 'kv',
          items: [
            { label: 'js', value: '沙盒脚本（js）' },
            { label: 'runtime:wasm', value: '高性能渲染与计算（runtime:wasm）' },
            { label: 'asset:https://cdn.example.com', value: '外域静态资源（https://cdn.example.com）' },
            { label: 'connect:https://api.example.com', value: '外域网络请求（https://api.example.com）' },
          ],
        },
        {
          type: 'actions',
          items: [
            { id: 'once', label: '仅本次允许', style: 'primary' },
            { id: 'project', label: '本项目允许', style: 'default' },
            { id: 'deny', label: '拒绝', style: 'danger' },
          ],
        },
      ],
    }],
  };
  const sysHtml = ctx.window.OCTO_GENUI.renderUiBlock(approvalCardSpec, { messageId: 101 });
  assert.match(sysHtml, /<span class="genui-card-title">界面能力授权确认<\/span>/);
  assert.match(sysHtml, /<div class="genui-text genui-tone-default"><p>界面草稿「交互看板草稿」申请以下能力（共 4 项），请一次性确认授权范围：<\/p><\/div>/);
  assert.match(sysHtml, /<dt translate="no">js<\/dt><dd>沙盒脚本（js）<\/dd>/);
  assert.match(sysHtml, /<dt translate="no">runtime:wasm<\/dt><dd>高性能渲染与计算（runtime:wasm）<\/dd>/);
  assert.match(sysHtml, /<span>仅本次允许<\/span>/);
  assert.match(sysHtml, /<span>本项目允许<\/span>/);
  assert.match(sysHtml, /<span>拒绝<\/span>/);
  for (const [zh, keepToken] of [
    ['界面能力授权确认', null],
    ['界面草稿「交互看板草稿」申请以下能力（共 4 项），请一次性确认授权范围：', '交互看板草稿'],
    ['沙盒脚本（js）', 'js'],
    ['高性能渲染与计算（runtime:wasm）', 'runtime:wasm'],
    ['外域静态资源（https://cdn.example.com）', 'https://cdn.example.com'],
    ['外域网络请求（https://api.example.com）', 'https://api.example.com'],
    ['仅本次允许', null],
    ['本项目允许', null],
    ['拒绝', null],
    ['仅本次允许界面能力：js、runtime:wasm', 'js'],
    ['本项目允许界面能力：js', 'js'],
    ['已拒绝界面能力申请：js', 'js'],
  ]) {
    const en = tr(zh, 'en');
    const ja = tr(zh, 'ja');
    assert.ok(en && en !== zh, `en 缺少译文：${zh}`);
    assert.ok(ja && ja !== zh && ja !== en, `ja 缺少译文：${zh}`);
    if (keepToken) {
      assert.ok(en.includes(keepToken), `en 应原样保留 ${keepToken}：${en}`);
      assert.ok(ja.includes(keepToken), `ja 应原样保留 ${keepToken}：${ja}`);
    }
  }
  const userCardHtml = ctx.window.OCTO_GENUI.renderUiBlock({
    version: 1,
    blocks: [{
      type: 'card',
      title: '用户卡片',
      blocks: [
        { type: 'text', content: '拒绝' },
        { type: 'kv', items: [{ label: 'k', value: '沙盒脚本（js）' }] },
        { type: 'actions', items: [{ id: 'ok', label: '拒绝' }] },
      ],
    }],
  }, { messageId: 102 });
  assert.match(userCardHtml, /<span class="genui-card-title" translate="no">用户卡片<\/span>/);
  assert.match(userCardHtml, /<div class="genui-text genui-tone-default" translate="no"><p>拒绝<\/p><\/div>/);
  assert.match(userCardHtml, /<dd translate="no">沙盒脚本（js）<\/dd>/);
  assert.match(userCardHtml, /<span translate="no">拒绝<\/span>/);

  // 3. 画布版本下拉 (当前) 标记按语言翻译，用户版本摘要保持原样且 <option translate="no">
  const canvasObj = {
    id: 'cnv_i18n',
    kind: 'html',
    current_version: 2,
    versions: [
      { version: 2, title: '', summary: '新增季度图表' },
      { version: 1, title: '旧版', summary: '初始版本' },
    ],
  };
  const stageEn = ctx.window.OCTO_CANVAS.renderCanvasStage(canvasObj, { viewingVersion: 2, lang: 'en' });
  assert.match(stageEn, /<option value="2" selected translate="no">v2 \(Current\) — 新增季度图表<\/option>/);
  const stageJa = ctx.window.OCTO_CANVAS.renderCanvasStage(canvasObj, { viewingVersion: 2, lang: 'ja' });
  assert.match(stageJa, /<option value="2" selected translate="no">v2 \(現在\) — 新增季度图表<\/option>/);

  // 4. Gen UI 默认空态 暂无数据 可翻译，自定义 empty_text 保留 translate="no"
  const emptyViewHtml = ctx.window.OCTO_COPILOT.renderViewPage({
    id: 'v1',
    title: '看板',
    blocks: [
      { type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [] },
      { type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [], empty_text: '自定义空表格' },
      { type: 'list', items: [] },
      { type: 'list', items: [], empty_text: '自定义空列表' },
    ],
  });
  assert.equal((emptyViewHtml.match(/<div class="card-empty">暂无数据<\/div>/g) ?? []).length, 2);
  assert.match(emptyViewHtml, /<div class="card-empty" translate="no">自定义空表格<\/div>/);
  assert.match(emptyViewHtml, /<div class="card-empty" translate="no">自定义空列表<\/div>/);
  assert.deepEqual(['en', 'ja'].map(l => tr('暂无数据', l)), ['No data', 'データがありません']);

  // 5. 默认兜底标题（未命名草稿、新版 UI 草稿、画布）可翻译，自定义标题保留 translate="no"
  const untitledCard = ctx.window.OCTO_COPILOT.renderUiVersionsCard({ draft: { id: 'd1', rev: 1, title: '' }, versions: [] });
  assert.match(untitledCard, /<strong>未命名草稿<\/strong>/);
  const titledCard = ctx.window.OCTO_COPILOT.renderUiVersionsCard({ draft: { id: 'd1', rev: 1, title: '深色主题草稿' }, versions: [] });
  assert.match(titledCard, /<strong translate="no">深色主题草稿<\/strong>/);

  assert.match(ctx.window.OCTO_CANVAS.renderCanvasCard({ id: 'c1', kind: 'html', version: 1, title: '' }), /<strong class="canvas-card-title ellip">画布<\/strong>/);
  assert.match(ctx.window.OCTO_CANVAS.renderCanvasCard({ id: 'c1', kind: 'html', version: 1, title: '销售大盘' }), /<strong class="canvas-card-title ellip" translate="no">销售大盘<\/strong>/);
  assert.match(stageEn, /<h2 class="canvas-stage-title ellip">画布<\/h2>/);
  assert.match(ctx.window.OCTO_CANVAS.renderCanvasStage({ ...canvasObj, title: '销售大盘', versions: [{ version: 2, title: '销售大盘' }] }, { viewingVersion: 2, lang: 'en' }), /<h2 class="canvas-stage-title ellip" translate="no">销售大盘<\/h2>/);
  const menuHtml = ctx.window.OCTO_CANVAS.renderCanvasMenu([
    { id: 'c1', kind: 'html', current_version: 1, title: '' },
    { id: 'c2', kind: 'html', current_version: 1, title: '销售大盘' },
  ], { open: true });
  assert.match(menuHtml, /<span class="canvas-menu-title ellip">画布<\/span>/);
  assert.match(menuHtml, /<span class="canvas-menu-title ellip" translate="no">销售大盘<\/span>/);
  for (const zh of ['未命名草稿', '新版 UI 草稿', '画布']) {
    assert.ok(tr(zh, 'en') && tr(zh, 'en') !== zh);
    assert.ok(tr(zh, 'ja') && tr(zh, 'ja') !== zh && tr(zh, 'ja') !== tr(zh, 'en'));
  }

  // 6. 角色编辑器仅暴露 main 与 worker，职责提示词 textarea 去掉多余 translate="no"：aria-label 在 en/ja 翻译，textarea 内容原样跳过
  assert.deepEqual(ROLES, ['main', 'worker']);
  const taHtml = roleDutyDraft('main', 'f-main', 'data-role="main"', '用户输入：拒绝');
  assert.doesNotMatch(taHtml, /translate="no"/);
  assert.match(taHtml, /aria-label="main 的职责提示词"/);
  const makeFakeTextarea = (ariaLabel, body) => {
    const attrs = new Map([['aria-label', ariaLabel]]);
    const el = {
      tagName: 'TEXTAREA',
      dataset: {},
      closest(sel) {
        return sel.split(',').map(s => s.trim()).includes('textarea') ? el : null;
      },
      getAttribute: k => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, v),
    };
    const textNode = { nodeValue: body, parentElement: el };
    let idx = -1;
    ctx.document = {
      createTreeWalker: () => ({
        currentNode: null,
        nextNode() {
          idx += 1;
          if (idx === 0) { this.currentNode = textNode; return true; }
          return false;
        },
      }),
    };
    ctx.NodeFilter = { SHOW_TEXT: 4 };
    const root = { querySelectorAll: () => [el] };
    return { root, el, textNode };
  };
  for (const [lang, expectedLabel] of [['en', 'Duty prompt for main'], ['ja', 'main の役割プロンプト']]) {
    const { root, el, textNode } = makeFakeTextarea('main 的职责提示词', '拒绝');
    apply(root, lang);
    assert.equal(el.getAttribute('aria-label'), expectedLabel);
    assert.equal(textNode.nodeValue, '拒绝', `${lang} 下 textarea 正文不得被翻译`);
  }
});

test('内置/官方连接器配置字段、命令与参数英日翻译完整，第三方保留 translate="no"，连接器页顶部按钮精简为“添加”', () => {
  const ctx = vm.createContext({
    window: {},
    console,
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { language: 'zh-CN' },
  });
  vm.runInContext(read('i18n.js').toString(), ctx);
  const { tr } = ctx.window.OCTO_I18N;
  const HAN = /[㐀-鿿]/;

  // 1. 顶部按钮文案“添加”三语检查
  assert.equal(tr('添加', 'zh'), '添加');
  assert.equal(tr('添加', 'en'), 'Add');
  assert.equal(tr('添加', 'ja'), '追加');

  const GIT_DIR_DESC = '仓库相对于 worker 工作区 /home/desktop/workspace 的目录。dir 为 myrepo 时，文件可用 workspace/myrepo/... 访问。';
  const GIT_SUMMARIES = [
    '查看工作区状态', '查看文件改动', '查看提交历史', '列出分支', '查看指定版本',
    '克隆远端仓库', '获取远端更新', '拉取并更新当前分支', '切换或创建分支', '提交文件改动', '推送分支',
  ];
  const SSH_CMDS = [
    ['ssh.exec', 'POST /exec', '执行远程命令（需审批）', {
      type: 'object',
      properties: {
        body: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            cwd: { type: 'string', description: '远程命令工作目录' },
          },
          required: ['command'],
        },
      },
      required: ['body'],
    }],
    ['ssh.list', 'GET /list', '列出远程目录', { properties: { path: { type: 'string', description: '远程 SFTP 路径' } }, required: ['path'] }],
    ['ssh.read', 'GET /read', '读取远程文件，或保存到当前工作区的新文件', { properties: { path: { type: 'string', description: '远程 SFTP 路径' }, workspace_path: { type: 'string', description: '相对于当前 worker 工作区的文件路径' } }, required: ['path'] }],
    ['ssh.write', 'POST /write', '写入远程文件（需审批）', {
      type: 'object',
      properties: {
        body: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '远程 SFTP 路径' },
            content: { type: 'string', description: 'UTF-8 内容，与 content_base64、workspace_path 三选一' },
            content_base64: { type: 'string', description: 'Base64 内容，与 content、workspace_path 三选一' },
            workspace_path: { type: 'string', description: '相对于当前 worker 工作区的文件路径' },
          },
          required: ['path'],
        },
      },
      required: ['body'],
    }],
  ];
  const PEER_CMDS = [
    ['peer.delegate', '委派一个任务给对端项目的 main。须提供 request_id。'],
    ['peer.status', '查看委派状态。'],
    ['peer.cancel', '取消正在运行的委派。'],
  ];

  // 2. 词典与动态规则校验：en 无残留汉字，ja 与 en 区分且有效
  const allZhStrings = [
    'SSH 主机', 'SSH 端口', 'SSH 用户名', '主机 SHA256 指纹', '允许仓库',
    '节点地址', '本机令牌编号', '目标项目', '应用地址', '服务地址',
    ...SSH_CMDS.map(([, , s]) => s),
    '远程 SFTP 路径', '相对于当前 worker 工作区的文件路径', '远程命令工作目录',
    'UTF-8 内容，与 content_base64、workspace_path 三选一',
    'Base64 内容，与 content、workspace_path 三选一',
    ...GIT_SUMMARIES,
    GIT_DIR_DESC,
    ...GIT_SUMMARIES.map(s => `${s}。${GIT_DIR_DESC}`),
    ...PEER_CMDS.map(([, s]) => s),
  ];
  for (const zh of allZhStrings) {
    const en = tr(zh, 'en');
    const ja = tr(zh, 'ja');
    assert.ok(en && en !== zh, `en 缺少译文：${zh}`);
    assert.ok(!HAN.test(en), `en 含残留中文：${zh} -> ${en}`);
    assert.ok(ja && ja !== zh && ja !== en, `ja 缺少译文：${zh}`);
  }

  // 3. 构造 ssh / git / peer 与第三方连接器数据，分别验证连接器页与应用页（详情 + 新建向导）
  const sshConnector = {
    name: 'ssh', managed: true, builtin: true, state: 'running', version: '1.0.0', protocol: 'http',
    description: '直连 SSH，执行命令和通过 SFTP 交换文件',
    options_schema: {
      auth: { mode: 'required', types: ['password', 'key', 'headers'] },
      fields: [
        { name: 'host', label: 'SSH 主机', type: 'text', required: true },
        { name: 'port', label: 'SSH 端口', type: 'number', default: 22 },
        { name: 'user', label: 'SSH 用户名', type: 'text', required: true },
        { name: 'host_fingerprint', label: '主机 SHA256 指纹', type: 'text' },
      ],
    },
    cmds: SSH_CMDS.map(([name, op, desc, input_schema]) => ({ name, op, summary: desc, description: desc, input_schema, supported: true })),
  };
  const gitConnector = {
    name: 'git', managed: true, builtin: true, state: 'running', version: '1.0.0', protocol: 'http',
    description: '在 worker 工作区操作 Git 仓库',
    options_schema: {
      auth: { mode: 'optional', types: ['token', 'password', 'key'] },
      fields: [{ name: 'repos', label: '允许仓库', type: 'list' }],
    },
    cmds: GIT_SUMMARIES.map((summary, idx) => ({
      name: `git.cmd${idx}`, op: idx < 5 ? 'GET /status' : 'POST /commit',
      summary: `${summary}。${GIT_DIR_DESC}`,
      description: `${summary}。${GIT_DIR_DESC}`,
      input_schema: idx < 5
        ? { properties: { dir: { type: 'string', description: GIT_DIR_DESC } } }
        : { type: 'object', properties: { body: { type: 'object', properties: { dir: { type: 'string', description: GIT_DIR_DESC }, message: { type: 'string' } }, required: ['message'] } }, required: ['body'] },
      supported: true,
    })),
  };
  const peerConnector = {
    name: 'peer', builtin: true, protocol: 'peer',
    options_schema: {
      auth: { mode: 'required', types: ['token'] },
      fields: [
        { name: 'endpoints', label: '节点地址', type: 'list', required: true },
        { name: 'inbound_grant', label: '本机令牌编号', type: 'text' },
      ],
      project_options: [{ name: 'target_project', label: '目标项目', type: 'select' }],
    },
    cmds: PEER_CMDS.map(([name, desc]) => ({ name, summary: desc, description: desc, input_schema: { properties: {} }, supported: true })),
  };
  const thirdPartyConnector = {
    name: 'acme', managed: false, builtin: false, state: 'running', version: '1.0.0', protocol: 'http',
    description: '在工作区操作 Git 仓库',
    options_schema: {
      auth: { mode: 'none' },
      fields: [
        { name: 'host', label: 'SSH 主机', type: 'text', required: true },
        { name: 'repos', label: '允许仓库', type: 'list' },
        { name: 'custom', label: '自定义字段', type: 'text' },
      ],
    },
    cmds: [{
      name: 'acme.run', op: 'POST /run',
      summary: '执行远程命令（需审批）',
      description: '执行远程命令（需审批）',
      input_schema: { properties: { path: { type: 'string', description: '远程 SFTP 路径' } } },
      supported: true,
    }],
  };

  const connectors = [sshConnector, gitConnector, peerConnector, thirdPartyConnector];
  const renderConn = (sel, tab, openNames = []) => {
    const state = { sel, q: '', preview: { id: sel, tab, errs: {}, open: new Set(openNames) }, busy: null, errs: {} };
    const pg = connectorPages({
      state: () => state,
      data: () => ({ value: connectors }),
      need: () => ({ block: '' }),
      time: s => s,
    });
    return pg.views.connectors();
  };

  // 连接器页顶部按钮精简为“添加”
  const sshOptsHtml = renderConn('ssh', 'opts');
  assert.match(sshOptsHtml, /<button class="btn sm" id="pg-new" data-act="pg-new">添加<\/button>/);
  for (const label of ['SSH 主机', 'SSH 端口', 'SSH 用户名', '主机 SHA256 指纹']) {
    assert.match(sshOptsHtml, new RegExp(`<span>${label}<\\/span>`));
  }
  const sshCmdsHtml = renderConn('ssh', 'cmds', SSH_CMDS.map(([n]) => n));
  assert.match(sshCmdsHtml, /<span class="pg-item-sum muted small">执行远程命令（需审批）<\/span>/);
  assert.match(sshCmdsHtml, /<p class="pg-desc">读取远程文件，或保存到当前工作区的新文件<\/p>/);
  assert.match(sshCmdsHtml, /<span class="muted small">远程 SFTP 路径<\/span>/);
  assert.match(sshCmdsHtml, /<span class="muted small">相对于当前 worker 工作区的文件路径<\/span>/);
  assert.match(sshCmdsHtml, /<span class="muted small">UTF-8 内容，与 content_base64、workspace_path 三选一<\/span>/);
  assert.match(sshCmdsHtml, /<span class="muted small">Base64 内容，与 content、workspace_path 三选一<\/span>/);
  assert.match(sshCmdsHtml, /<span class="muted small">远程命令工作目录<\/span>/);

  const gitOptsHtml = renderConn('git', 'opts');
  assert.match(gitOptsHtml, /<span>允许仓库<\/span>/);
  const gitCmdsHtml = renderConn('git', 'cmds', ['git.cmd0']);
  assert.match(gitCmdsHtml, new RegExp(`<span class="pg-item-sum muted small">查看工作区状态。${GIT_DIR_DESC.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<\\/span>`));
  assert.match(gitCmdsHtml, new RegExp(`<span class="muted small">${GIT_DIR_DESC.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<\\/span>`));

  const peerOptsHtml = renderConn('peer', 'opts');
  assert.match(peerOptsHtml, /<span>节点地址<\/span>/);
  assert.match(peerOptsHtml, /<span>本机令牌编号<\/span>/);
  assert.match(peerOptsHtml, /<span>目标项目<\/span>/);
  const peerCmdsHtml = renderConn('peer', 'cmds', PEER_CMDS.map(([n]) => n));
  assert.match(peerCmdsHtml, /<span class="pg-item-sum muted small">委派一个任务给对端项目的 main。须提供 request_id。<\/span>/);
  assert.match(peerCmdsHtml, /<p class="pg-desc">查看委派状态。<\/p>/);
  assert.match(peerCmdsHtml, /<p class="pg-desc">取消正在运行的委派。<\/p>/);

  // 第三方连接器即使使用完全相同的中文标签/命令/参数/描述，仍保留 translate="no"
  const acmeOptsHtml = renderConn('acme', 'opts');
  assert.match(acmeOptsHtml, /<dt>描述<\/dt><dd translate="no">在工作区操作 Git 仓库<\/dd>/);
  assert.match(acmeOptsHtml, /<span translate="no">SSH 主机<\/span>/);
  assert.match(acmeOptsHtml, /<span translate="no">允许仓库<\/span>/);
  assert.match(acmeOptsHtml, /<span translate="no">自定义字段<\/span>/);
  const acmeCmdsHtml = renderConn('acme', 'cmds', ['acme.run']);
  assert.match(acmeCmdsHtml, /<span class="pg-item-sum muted small" lang="en" translate="no">执行远程命令（需审批）<\/span>/);
  assert.match(acmeCmdsHtml, /<p class="pg-desc" lang="en" translate="no">执行远程命令（需审批）<\/p>/);
  assert.match(acmeCmdsHtml, /<span class="muted small" translate="no">远程 SFTP 路径<\/span>/);

  // 4. 应用页（详情 + 新建向导）同样区分官方连接器与第三方连接器
  const apps = [
    {
      name: 'my-ssh', connector: 'ssh', builtin: false, enabled: true, projects: [],
      options_schema: sshConnector.options_schema,
      config: { host: '10.0.0.1', port: 22, user: 'ops', host_fingerprint: 'SHA256:abc' },
      cmds: sshConnector.cmds.map(c => ({ name: c.name, summary: c.summary, enabled: true, supported: true })),
    },
    {
      name: 'my-git', connector: 'git', builtin: false, enabled: true, projects: [],
      options_schema: gitConnector.options_schema,
      config: { repos: ['https://example.com/repo.git'] },
      cmds: gitConnector.cmds.map(c => ({ name: c.name, summary: c.summary, enabled: true, supported: true })),
    },
    {
      name: 'my-acme', connector: 'acme', builtin: false, enabled: true, projects: [],
      options_schema: thirdPartyConnector.options_schema,
      config: { host: 'acme.local', repos: ['r1'], custom: 'x' },
      cmds: thirdPartyConnector.cmds.map(c => ({ name: c.name, summary: c.summary, enabled: true, supported: true })),
    },
  ];
  const makeAppPage = (sel, detailTab = 'opts', openRefs = []) => {
    const state = { detailTab, sel, cmdApp: sel, q: '', cq: '', open: new Set(openRefs), busy: null, err: null, engErr: {} };
    const datasets = { apps: { value: apps }, connectors: { value: connectors }, credentials: { value: [] }, rules: { value: [] }, approvals: { value: [] } };
    return appPages({
      state: () => state,
      data: k => datasets[k] ?? { value: [] },
      need: () => ({ block: '', values: [{ input_schema: null, roles: [] }] }),
      projectOf: () => null,
    });
  };

  const appSshOpts = makeAppPage('my-ssh', 'opts').views.apps();
  assert.match(appSshOpts, /<p class="muted small">直连 SSH，执行命令和通过 SFTP 交换文件<\/p>/);
  assert.match(appSshOpts, /<dt><span>SSH 主机<\/span><\/dt>/);
  assert.match(appSshOpts, /<dt><span>主机 SHA256 指纹<\/span><\/dt>/);
  const appSshCmds = makeAppPage('my-ssh', 'cmds', ['my-ssh|ssh.read']).views.apps();
  assert.match(appSshCmds, /<span class="pg-item-sum muted small">执行远程命令（需审批）<\/span>/);
  assert.match(appSshCmds, /<p class="pg-desc">读取远程文件，或保存到当前工作区的新文件<\/p>/);
  assert.match(appSshCmds, /<span class="muted small">相对于当前 worker 工作区的文件路径<\/span>/);

  const appGitOpts = makeAppPage('my-git', 'opts').views.apps();
  assert.match(appGitOpts, /<p class="muted small">在工作区操作 Git 仓库<\/p>/);
  assert.match(appGitOpts, /<dt><span>允许仓库<\/span><\/dt>/);

  // 新建向导步骤 2（配置字段）和步骤 3（命令列表）
  const appPg = makeAppPage('my-ssh', 'opts');
  const sshWizardStep2 = appPg.modals.svc({ step: 2, connector: 'ssh', form: {}, errs: {}, more: true, cred: null, off: [], q: '', open: [] }).body;
  assert.match(sshWizardStep2, /<span>SSH 主机<\/span>/);
  assert.match(sshWizardStep2, /<span>主机 SHA256 指纹<\/span>/);
  const sshWizardStep3 = appPg.modals.svc({ step: 3, connector: 'ssh', form: {}, errs: {}, more: true, cred: null, off: [], q: '', open: ['ssh.exec'] }).body;
  assert.match(sshWizardStep3, /<p class="pg-desc">执行远程命令（需审批）<\/p>/);
  assert.match(sshWizardStep3, /<span class="muted small">远程命令工作目录<\/span>/);

  // 第三方应用在详情与向导中仍保留 translate="no"
  const appAcmeOpts = makeAppPage('my-acme', 'opts').views.apps();
  assert.match(appAcmeOpts, /<p class="muted small" translate="no">在工作区操作 Git 仓库<\/p>/);
  assert.match(appAcmeOpts, /<dt><span translate="no">SSH 主机<\/span><\/dt>/);
  assert.match(appAcmeOpts, /<dt><span translate="no">允许仓库<\/span><\/dt>/);
  const appAcmeCmds = makeAppPage('my-acme', 'cmds', ['my-acme|acme.run']).views.apps();
  assert.match(appAcmeCmds, /<p class="pg-desc" translate="no">执行远程命令（需审批）<\/p>/);
  assert.match(appAcmeCmds, /<span class="muted small" translate="no">远程 SFTP 路径<\/span>/);
  const acmeWizardStep2 = appPg.modals.svc({ step: 2, connector: 'acme', form: {}, errs: {}, more: true, cred: null, off: [], q: '', open: [] }).body;
  assert.match(acmeWizardStep2, /<span translate="no">SSH 主机<\/span>/);
  const acmeWizardStep3 = appPg.modals.svc({ step: 3, connector: 'acme', form: {}, errs: {}, more: true, cred: null, off: [], q: '', open: ['acme.run'] }).body;
  assert.match(acmeWizardStep3, /<p class="pg-desc" translate="no">执行远程命令（需审批）<\/p>/);

  // 5. paramsOf 展开 OpenAPI requestBody 包装的 body.properties（保留 required），非对象 body 保持原样
  assert.deepEqual(paramsOf(SSH_CMDS[0][3]), [
    { name: 'command', required: true, description: '', type: 'string' },
    { name: 'cwd', required: false, description: '远程命令工作目录', type: 'string' },
  ]);
  assert.deepEqual(paramsOf({ properties: { body: { type: 'string', description: 'Raw payload' } }, required: ['body'] }), [
    { name: 'body', required: true, description: 'Raw payload', type: 'string' },
  ]);
  const gitPostCmdsHtml = renderConn('git', 'cmds', ['git.cmd9']);
  assert.match(gitPostCmdsHtml, /<code translate="no">message<\/code><span class="muted small" translate="no">string<\/span><span class="tag">必填<\/span>/);
  assert.match(gitPostCmdsHtml, new RegExp(`<code translate="no">dir<\\/code><span class="muted small" translate="no">string<\\/span><span class="muted small">${GIT_DIR_DESC.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<\\/span>`));

  // 6. 英文界面下官方连接器/命令搜索同时匹配当前语言译文与原文，第三方仅匹配原文
  const prevWindow = globalThis.window;
  globalThis.window = ctx.window;
  try {
    const renderConnSearch = ({ sel = 'git', q = '', cmdQ = '', lang = 'en' }) => {
      const state = { sel, q, preview: { id: sel, tab: 'cmds', q: cmdQ, errs: {}, open: new Set() }, busy: null, errs: {} };
      return connectorPages({
        S: { lang },
        state: () => state,
        data: () => ({ value: connectors }),
        need: () => ({ block: '' }),
        time: s => s,
      }).views.connectors();
    };
    const connListEn = renderConnSearch({ q: 'working tree' });
    assert.match(connListEn, /data-act="pg-sel" data-v="git"/);
    assert.doesNotMatch(connListEn, /data-act="pg-sel" data-v="acme"/);
    const connDescEn = renderConnSearch({ q: 'Operate Git repositories' });
    assert.match(connDescEn, /data-act="pg-sel" data-v="git"/);
    assert.doesNotMatch(connDescEn, /data-act="pg-sel" data-v="acme"/);
    const connCmdEn = renderConnSearch({ sel: 'git', cmdQ: 'working tree' });
    assert.match(connCmdEn, /git\.cmd0/);
    assert.doesNotMatch(connCmdEn, /git\.cmd1/);
    const connCmdZh = renderConnSearch({ sel: 'git', cmdQ: '查看工作区' });
    assert.match(connCmdZh, /git\.cmd0/);
    const acmeNoFakeEn = renderConnSearch({ q: 'Run a remote command' });
    assert.match(acmeNoFakeEn, /data-act="pg-sel" data-v="ssh"/);
    assert.doesNotMatch(acmeNoFakeEn, /data-act="pg-sel" data-v="acme"/);

    const makeEnAppPage = (sel, cq = '') => {
      const state = { detailTab: 'cmds', sel, cmdApp: sel, q: '', cq, open: new Set(), busy: null, err: null, engErr: {} };
      const datasets = { apps: { value: apps }, connectors: { value: connectors }, credentials: { value: [] }, rules: { value: [] }, approvals: { value: [] } };
      return appPages({
        S: { lang: 'en' },
        state: () => state,
        data: k => datasets[k] ?? { value: [] },
        need: () => ({ block: '', values: [{ input_schema: null, roles: [] }] }),
        projectOf: () => null,
      });
    };
    const appGitSearchEn = makeEnAppPage('my-git', 'working tree').views.apps();
    assert.match(appGitSearchEn, /git\.cmd0/);
    assert.doesNotMatch(appGitSearchEn, /git\.cmd1/);
    const appGitWizardEn = makeEnAppPage('my-git').modals.svc({ step: 3, connector: 'git', form: {}, errs: {}, more: true, cred: null, off: [], q: 'working tree', open: [] }).body;
    assert.match(appGitWizardEn, /git\.cmd0/);
    assert.doesNotMatch(appGitWizardEn, /git\.cmd1/);
    const appAcmeWizardNoFakeEn = makeEnAppPage('my-acme').modals.svc({ step: 3, connector: 'acme', form: {}, errs: {}, more: true, cred: null, off: [], q: 'Run a remote command', open: [] }).body;
    assert.doesNotMatch(appAcmeWizardNoFakeEn, /acme\.run/);
    assert.match(appAcmeWizardNoFakeEn, /没有匹配的功能/);
    const appAcmeWizardRaw = makeEnAppPage('my-acme').modals.svc({ step: 3, connector: 'acme', form: {}, errs: {}, more: true, cred: null, off: [], q: '执行远程命令', open: [] }).body;
    assert.match(appAcmeWizardRaw, /acme\.run/);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('Peer 连接器与节点应用事件页：统一动态发现提示、标签列表排版、移除手动添加订阅并覆盖三语', () => {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(read('i18n.js').toString(), ctx);
  const { tr } = ctx.window.OCTO_I18N;

  const peerNoteZh = '自定义事件按具体节点应用动态发现';
  const emptySubZh = '暂无事件订阅，可在频道对话中让 Agent 通过事件计划订阅或取消';
  assert.equal(tr(peerNoteZh, 'en'), 'Custom events are discovered dynamically per peer app');
  assert.equal(tr(peerNoteZh, 'ja'), 'カスタムイベントはノードアプリごとに動的に検出されます');
  assert.equal(tr(emptySubZh, 'en'), 'No event subscriptions yet. Ask an agent in a channel to subscribe or unsubscribe via event schedules.');
  assert.equal(tr(emptySubZh, 'ja'), 'イベント購読はまだありません。チャンネル会話でエージェントにイベント予定での購読・解除を依頼できます。');
  assert.equal(tr('1 个事件', 'en'), '1 event');
  assert.equal(tr('13 个事件', 'en'), '13 events');
  assert.equal(tr('13 个事件', 'ja'), 'イベント 13 件');
  assert.equal(tr('Agent 事件订阅', 'en'), 'Agent event subscriptions');
  assert.equal(tr('Agent 事件订阅', 'ja'), 'エージェントのイベント購読');
  assert.equal(tr('历史手动订阅', 'en'), 'Legacy manual subscriptions');
  assert.equal(tr('历史手动订阅', 'ja'), '従来の手動購読');
  assert.equal(tr('查看计划', 'en'), 'Open schedules');
  assert.equal(tr('查看计划', 'ja'), '計画を開く');

  const peerConnector = {
    name: 'peer', builtin: true, version: '1.0', protocol: 'peer', used_by: ['mbp'],
    cmds: [{ name: 'peer.delegate', summary: '委派' }],
    options_schema: { auth: { mode: 'required', types: ['token'] }, fields: [], project_options: [], events: [...systemTypes] },
  };
  const gitConnector = {
    name: 'git', builtin: false, managed: true, state: 'running', version: '1.0', protocol: 'http', used_by: [],
    cmds: [],
    options_schema: { auth: { mode: 'none', types: [] }, fields: [], project_options: [] },
  };
  const renderConnectorEvents = (sel) => {
    const state = { sel, q: '', preview: { id: sel, tab: 'events', errs: {}, open: new Set() }, busy: null, errs: {} };
    return connectorPages({
      S: { lang: 'zh' },
      state: () => state,
      data: () => ({ value: [peerConnector, gitConnector] }),
      need: () => ({ block: '' }),
      time: s => s,
    }).views.connectors();
  };
  const peerConnHtml = renderConnectorEvents('peer');
  assert.match(peerConnHtml, new RegExp(`id="pg-detail-tab-events"[^>]*><span>事件<\\/span><span class="pg-count muted small">${systemTypes.length}<\\/span>`));
  assert.match(peerConnHtml, /id="pg-detail-panel-events"[^>]*><ul class="peer-tag-list is-events">/);
  for (const ev of systemTypes) {
    assert.ok(peerConnHtml.includes(`<code class="peer-tag peer-event-tag" translate="no">${ev}</code>`), `missing peer system event tag ${ev}`);
  }
  assert.match(peerConnHtml, /class="peer-events-note muted small">自定义事件按具体节点应用动态发现<\/p>/);
  const peerEventPanel = peerConnHtml.slice(peerConnHtml.indexOf('id="pg-detail-panel-events"'));
  assert.doesNotMatch(peerConnHtml, /class="peer-events-hint"|class="peer-hint-links"/);
  assert.doesNotMatch(peerEventPanel, /关联应用|data-act="svc-open"/);
  assert.doesNotMatch(peerConnHtml, /无自定义事件/);
  assert.match(renderConnectorEvents('git'), /无自定义事件/);

  const peerApp = {
    name: 'mbp', builtin: false, enabled: true, connector: 'peer', projects: ['p1'],
    credential: { id: 'c1', name: 'mbp-token' }, config: { endpoints: ['http://mbp.local:3000'] },
    cmds: [{ name: 'peer.delegate', enabled: true }],
    options_schema: { auth: { mode: 'required', types: ['token'] }, fields: [], project_options: [] },
  };
  const renderPeerApp = (subscriptions = [], schedules = [], { tab = 'events', capsLoaded = true } = {}) => {
    const state = { detailTab: tab, sel: 'mbp', cmdApp: 'mbp', q: '', cq: '', open: new Set(), busy: null, err: null, engErr: {} };
    const datasets = {
      apps: { value: [peerApp] },
      connectors: { value: [peerConnector] },
      credentials: { value: [] },
      ...(capsLoaded ? {
        'peerApp:mbp': {
          value: {
            capabilities: {
              projects: [{
                id: 'remote-p1', name: 'Octopus',
                apps: ['git', 'ssh'],
                events: ['worker.stopped', 'ui.capability.granted', 'deploy.finished'],
              }],
            },
          },
        },
      } : {}),
      'schedules:p1': { value: { schedules } },
      eventSubscriptions: { value: subscriptions },
    };
    const pages = appPages({
      S: { lang: 'zh' },
      state: () => state,
      data: k => datasets[k] ?? { value: undefined },
      need: (...keys) => ({ block: null, values: keys.map(k => datasets[k]?.value) }),
      projectOf: id => id === 'p1' ? { id: 'p1', name: 'Octopus', project_options: { mbp: { target_project: 'remote-p1' } } } : null,
      channelOf: id => id === 'ch1' ? { id: 'ch1', name: 'ops' } : null,
    });
    return { html: pages.views.apps(), acts: pages.acts };
  };

  const fallbackBadgeView = renderPeerApp([], [], { tab: 'opts', capsLoaded: false });
  assert.match(fallbackBadgeView.html, /id="svc-add" data-act="svc-add">添加<\/button>/);
  assert.match(fallbackBadgeView.html, new RegExp(`id="svc-detail-tab-events"[^>]*><span>事件<\\/span><span class="pg-count muted small">${systemTypes.length}<\\/span>`));

  const emptyView = renderPeerApp([], []);
  assert.equal('peer-subscribe' in emptyView.acts, false);
  assert.doesNotMatch(emptyView.html, /data-act="peer-subscribe"|添加订阅|历史手动订阅/);
  assert.match(emptyView.html, /id="svc-detail-tab-events"[^>]*><span>事件<\/span><span class="pg-count muted small">3<\/span>/);
  assert.match(emptyView.html, /class="peer-proj-card"/);
  assert.match(emptyView.html, /<span class="tag">2 个应用<\/span><span class="tag">3 个事件<\/span>/);
  assert.match(emptyView.html, /class="peer-tag-list"[^]*<code class="peer-tag" translate="no">git<\/code>/);
  assert.match(emptyView.html, /class="peer-tag peer-event-tag" translate="no">worker\.stopped<\/code>/);
  assert.match(emptyView.html, /class="peer-tag peer-event-tag" translate="no">ui\.capability\.granted<\/code>/);
  assert.match(emptyView.html, /class="peer-tag peer-event-tag is-custom" translate="no">deploy\.finished<\/code>/);
  assert.match(emptyView.html, /Agent 事件订阅/);
  assert.ok(emptyView.html.includes(emptySubZh));

  const agentOnlyView = renderPeerApp([], [
    { id: 'sch-1', project_id: 'p1', channel_id: 'ch1', name: '部署验收', trigger_kind: 'event', source_app: 'mbp', event_type: 'deploy.finished', enabled: true, last_status: 'idle' },
    { id: 'sch-2', project_id: 'p1', channel_id: 'ch1', name: '远端异常巡检', trigger_kind: 'event', source_app: null, event_type: 'worker.stopped', enabled: false, last_status: 'idle' },
    { id: 'sch-3', project_id: 'p1', channel_id: 'ch1', name: '停用态计划', trigger_kind: 'event', source_app: 'mbp', event_type: 'deploy.*', enabled: true, last_status: 'paused_app_disabled' },
    { id: 'sch-skip-cron', project_id: 'p1', channel_id: 'ch1', name: '定时巡检', trigger_kind: 'cron', source_app: null, event_type: null, enabled: true, last_status: 'idle' },
    { id: 'sch-skip-other', project_id: 'p1', channel_id: 'ch1', name: '其他节点', trigger_kind: 'event', source_app: 'mini', event_type: 'deploy.finished', enabled: true, last_status: 'idle' },
    { id: 'sch-skip-local', project_id: 'p1', channel_id: 'ch1', name: '仅本地事件', trigger_kind: 'event', source_app: null, event_type: 'local.only', enabled: true, last_status: 'idle' },
  ]);
  assert.match(agentOnlyView.html, /Agent 事件订阅/);
  assert.doesNotMatch(agentOnlyView.html, /历史手动订阅|定时巡检|其他节点|仅本地事件/);
  assert.match(agentOnlyView.html, /class="peer-subscription peer-schedule-sub"[^]*部署验收[^]*<span class="pill s-ok">已启用<\/span>[^]*<span class="tag" translate="no">Octopus<\/span><code class="peer-tag peer-event-tag is-custom" translate="no">deploy\.finished<\/code><span class="tag" translate="no">#ops<\/span>[^]*data-act="go" data-view="schedules" data-pid="p1" data-sid="sch-1">查看计划<\/button>/);
  assert.match(agentOnlyView.html, /远端异常巡检[^]*<span class="pill s-paused">已暂停<\/span>[^]*<code class="peer-tag peer-event-tag" translate="no">worker\.stopped<\/code>/);
  assert.match(agentOnlyView.html, /停用态计划[^]*<span class="pill s-paused">来源应用不可用<\/span>/);

  const bothView = renderPeerApp(
    [{ id: 'sub-1', project_id: 'p1', channel_id: 'ch1', event_type: 'deploy.finished' }],
    [{ id: 'sch-1', project_id: 'p1', channel_id: 'ch1', name: '部署验收', trigger_kind: 'event', source_app: 'mbp', event_type: 'deploy.finished', enabled: true, last_status: 'idle' }],
  );
  assert.match(bothView.html, /Agent 事件订阅[^]*部署验收[^]*历史手动订阅[^]*data-act="peer-unsubscribe" data-id="sub-1">取消订阅<\/button>/);

  const legacyOnlyView = renderPeerApp([{ id: 'sub-1', project_id: 'p1', channel_id: 'ch1', event_type: 'deploy.finished' }], []);
  assert.doesNotMatch(legacyOnlyView.html, /Agent 事件订阅|暂无事件订阅/);
  assert.match(legacyOnlyView.html, /历史手动订阅[^]*class="pg-items peer-sub-list"[^]*class="peer-subscription"[^]*<span class="tag" translate="no">Octopus<\/span><code class="peer-tag peer-event-tag is-custom" translate="no">deploy\.finished<\/code><span class="tag" translate="no">#ops<\/span>[^]*data-act="peer-unsubscribe" data-id="sub-1">取消订阅<\/button>/);

  // 内置应用（如 schedules）的命令摘要与展开说明允许被 i18n 翻译；第三方自定义应用保持 translate="no"。
  const schedulesApp = {
    name: 'schedules', builtin: true, enabled: true, connector: null, projects: [],
    credential: null, config: {},
    cmds: [{ name: 'schedule.list', summary: '列出项目计划和可用事件。Agent 默认使用当前项目。', enabled: true }],
    options_schema: null,
  };
  const customApp = {
    name: 'shop', builtin: false, enabled: true, connector: 'shop_conn', projects: [],
    credential: null, config: {},
    cmds: [{ name: 'shop.orders', summary: '自定义订单接口', enabled: true }],
    options_schema: { auth: { mode: 'none' }, fields: [] },
  };
  const renderAppCmds = (app, openRef = null) => {
    const state = { detailTab: 'cmds', sel: app.name, cmdApp: app.name, q: '', cq: '', open: new Set(openRef ? [openRef] : []), busy: null, err: null, engErr: {} };
    const datasets = {
      apps: { value: [app] },
      connectors: { value: [] },
      credentials: { value: [] },
      ...(openRef ? { [`commandInfo:${app.cmds[0].name}`]: { value: { roles: ['main'], input_schema: null } } } : {}),
    };
    return appPages({
      S: { lang: 'en' },
      state: () => state,
      data: k => datasets[k] ?? { value: [] },
      need: (...keys) => ({ block: null, values: keys.map(k => datasets[k]?.value) }),
    }).views.apps();
  };
  const builtinClosed = renderAppCmds(schedulesApp);
  assert.match(builtinClosed, /<span class="pg-item-sum muted small">列出项目计划和可用事件。Agent 默认使用当前项目。<\/span>/);
  const builtinOpen = renderAppCmds(schedulesApp, 'schedules|schedule.list');
  assert.match(builtinOpen, /<p class="pg-desc">列出项目计划和可用事件。Agent 默认使用当前项目。<\/p>/);
  const customClosed = renderAppCmds(customApp);
  assert.match(customClosed, /<span class="pg-item-sum muted small" translate="no">自定义订单接口<\/span>/);
});

test('Stage 2：copilot.js 作用域过滤（channel.top 默认排除 peer）、统一动作目标解析与预设确定性合并', () => {
  const ctx = vm.createContext({ window: {}, console, URLSearchParams, setTimeout, clearTimeout });
  vm.runInContext(read('copilot.js').toString(), ctx);
  const C = ctx.window.OCTO_COPILOT;

  // 1. channel.top 默认排除 peer 协作频道（含历史无 scope 挂件），显式 channel_kinds: ['peer'] 才挂载
  const normalCh = { id: 'ch-norm', project: 'p1', name: 'default', is_default: true, archived_at: null };
  const peerCh = { id: 'ch-peer', project: 'p1', name: 'ops(mini)', is_default: false, archived_at: null, source: { kind: 'peer', peer: 'mini', channel: 'r1' } };
  const otherProjCh = { id: 'ch-p2', project: 'p2', name: 'default', is_default: true, archived_at: null };

  const spec = {
    version: 1,
    theme: { mode: 'light', accent: '#111111', tokens: { '--surface': '#ffffff', '--bg': '#f8fafc' } },
    layout: { sidebar_collapsed: false },
    presets: [
      { id: 'night', label: '夜间', theme: { mode: 'dark', accent: '#38bdf8', tokens: { '--surface': '#0f172a' } }, layout: { sidebar_collapsed: true } },
    ],
    views: [
      { id: 'v-global', title: '全局看板', blocks: [{ type: 'text', content: 'all' }] },
      { id: 'v-p1', title: 'P1 专属', scope: { projects: ['p1'] }, blocks: [{ type: 'text', content: 'p1' }] },
    ],
    widgets: [
      { id: 'w-legacy', slot: 'channel.top', blocks: [{ type: 'text', content: 'legacy-top' }] },
      { id: 'w-p1-norm', slot: 'channel.top', scope: { projects: ['p1'] }, blocks: [{ type: 'text', content: 'p1-norm-top' }] },
      { id: 'w-ch-only', slot: 'channel.top', scope: { channels: ['ch-norm'] }, blocks: [{ type: 'text', content: 'ch-only-top' }] },
      { id: 'w-peer-only', slot: 'channel.top', scope: { projects: ['p1'], channel_kinds: ['peer'] }, blocks: [{ type: 'text', content: 'peer-only-top' }] },
    ],
  };

  const normHtml = C.renderSlotWidgets(spec, 'channel.top', { projectId: 'p1', channel: normalCh });
  assert.match(normHtml, /legacy-top/);
  assert.match(normHtml, /p1-norm-top/);
  assert.match(normHtml, /ch-only-top/);
  assert.doesNotMatch(normHtml, /peer-only-top/);

  const peerHtml = C.renderSlotWidgets(spec, 'channel.top', { projectId: 'p1', channel: peerCh });
  assert.doesNotMatch(peerHtml, /legacy-top/, '历史无 scope 挂件默认不得挂载在 peer 协作频道');
  assert.doesNotMatch(peerHtml, /p1-norm-top/, '未声明 channel_kinds 的新挂件默认不得挂载在 peer 协作频道');
  assert.doesNotMatch(peerHtml, /ch-only-top/);
  assert.match(peerHtml, /peer-only-top/, '显式声明 channel_kinds 含 peer 时才在协作频道挂载');

  const p2Html = C.renderSlotWidgets(spec, 'channel.top', { projectId: 'p2', channel: otherProjCh });
  assert.match(p2Html, /legacy-top/);
  assert.doesNotMatch(p2Html, /p1-norm-top/, 'scope.projects 不匹配时不挂载');
  assert.doesNotMatch(p2Html, /ch-only-top/, 'scope.channels 不匹配时不挂载');

  // 2. 侧栏视图 scope.projects 过滤
  assert.equal(C.matchesViewScope(spec.views[0], { projectId: 'p1' }), true);
  assert.equal(C.matchesViewScope(spec.views[0], { projectId: 'p2' }), true);
  assert.equal(C.matchesViewScope(spec.views[1], { projectId: 'p1' }), true);
  assert.equal(C.matchesViewScope(spec.views[1], { projectId: 'p2' }), false);

  // 3. 统一动作目标解析：严禁静默回退到 peer 频道或任意 channels[0]
  const archivedNormal = { id: 'ch-arch', project: 'p1', name: 'old', is_default: false, archived_at: 1700000000000 };
  const p2OnlyPeer = [peerCh, archivedNormal, { id: 'ch-other-p2', project: 'p2', name: 'other', is_default: false, archived_at: null }];

  // ui_copilot：优先级 dock -> 项目默认普通 -> 当前活跃普通；当前项目无普通频道且活跃频道为 peer 时明确报错（绝不回退 peer 或 channels[0]）
  const rNoCopilot = C.resolveActionTarget('ui_copilot', {
    dockChannelId: peerCh.id,
    projectId: 'p1',
    activeChannelId: peerCh.id,
    channels: p2OnlyPeer,
  });
  assert.equal(rNoCopilot.ok, false);
  assert.equal(rNoCopilot.error_code, 'NO_COPILOT_CHANNEL');

  // ui_copilot：有项目默认普通频道时，即使当前在 peer 频道也正确路由到项目默认普通频道
  const rProjectDefault = C.resolveActionTarget(undefined, {
    dockChannelId: null,
    projectId: 'p1',
    activeChannelId: peerCh.id,
    channels: [peerCh, normalCh],
  });
  assert.equal(rProjectDefault.ok, true);
  assert.equal(rProjectDefault.channelId, normalCh.id);

  // current_channel：指向当前活跃频道，归档则报错
  assert.equal(C.resolveActionTarget('current_channel', { activeChannelId: peerCh.id, channels: [peerCh] }).channelId, peerCh.id);
  assert.equal(C.resolveActionTarget('current_channel', { activeChannelId: archivedNormal.id, channels: [archivedNormal] }).error_code, 'CHANNEL_ARCHIVED');
  assert.equal(C.resolveActionTarget('current_channel', { activeChannelId: null, channels: [normalCh] }).error_code, 'NO_ACTIVE_CHANNEL');

  // { channel }：严格校验可见且未归档，绝不静默改道
  assert.equal(C.resolveActionTarget({ channel: normalCh.id }, { channels: [normalCh] }).channelId, normalCh.id);
  assert.equal(C.resolveActionTarget({ channel: 'missing' }, { channels: [normalCh] }).error_code, 'CHANNEL_NOT_VISIBLE');
  assert.equal(C.resolveActionTarget({ channel: archivedNormal.id }, { channels: [archivedNormal] }).error_code, 'CHANNEL_ARCHIVED');

  // 4. 预设合并与声明式按钮激活态
  const merged = C.effectiveSpec({ active: { spec }, draft: null, active_preset_id: 'night' });
  assert.equal(merged.theme.mode, 'dark');
  assert.equal(merged.theme.accent, '#38bdf8');
  assert.equal(merged.theme.tokens['--surface'], '#0f172a');
  assert.equal(merged.theme.tokens['--bg'], '#f8fafc', '未覆盖的基础 token 保留');
  assert.equal(merged.layout.sidebar_collapsed, true);

  const presetView = {
    id: 'preset-ui',
    title: '外观切换',
    blocks: [{
      type: 'actions',
      items: [
        { id: 'btn-night', label: '夜间', action_type: 'apply_preset', preset_id: 'night' },
        { id: 'btn-reset', label: '基础', action_type: 'apply_preset', preset_id: null },
        { id: 'btn-chat', label: '发消息', target: { channel: 'ch-norm' } },
      ],
    }],
  };
  const pageHtml = C.renderViewPage(presetView, { activePresetId: 'night' });
  assert.match(pageHtml, /data-action-id="btn-night"[^>]*data-action-type="apply_preset" data-preset-id="night" aria-pressed="true"/);
  assert.match(pageHtml, /btn sm is-active" data-act="cview-action" data-action-id="btn-night"/);
  assert.match(pageHtml, /data-action-id="btn-reset"[^>]*data-action-type="apply_preset" data-preset-reset="true" aria-pressed="false"/);
  assert.match(pageHtml, /data-action-id="btn-chat"[^>]*data-action-target-channel="ch-norm"/);

  // 5. 沙盒消息桥：apply_preset 通过 ui.intent v2 与旧 octopus:intent 直通，且 octopus:intent 透传 target
  const handlers = new Map();
  const win = {
    addEventListener(type, fn) { handlers.set(type, fn); },
    removeEventListener(type) { handlers.delete(type); },
  };
  const posted = [];
  const frameWin = { postMessage(msg) { posted.push(msg); } };
  const frame = {
    isConnected: true,
    dataset: { sandboxUrl: '/ui/sandbox?v=v1', sandboxOwner: 'view:preset-ui', sandboxSources: '' },
    contentWindow: frameWin,
    addEventListener() {},
    removeEventListener() {},
  };
  const rootEl = { querySelectorAll: () => [frame] };
  const navCalls = [];
  const intentCalls = [];
  C.mountSandboxes(rootEl, {
    version: 'v1',
    currentVersion: () => 'v1',
    snapshot: () => ({ owner: 'view:preset-ui', spec_version: 'v1', context: 'c', route: '#view/preset-ui', sources: {}, theme: {} }),
    onNavigate: msg => { navCalls.push(msg); return Promise.resolve({ ok: true, active_preset_id: msg.preset_id }); },
    onIntent: msg => { intentCalls.push(msg); },
    createToken: () => '0123456789abcdef0123456789abcdef',
    win,
    doc: { documentElement: {}, defaultView: {} },
  });
  const onMsg = handlers.get('message');
  onMsg({ origin: 'null', source: frameWin, data: { type: 'ui.ready', token: '0123456789abcdef0123456789abcdef' } });
  onMsg({ origin: 'null', source: frameWin, data: { type: 'ui.intent', owner: 'view:preset-ui', spec_version: 'v1', request_id: 'p1', kind: 'apply_preset', preset_id: 'night' } });
  onMsg({ origin: 'null', source: frameWin, data: { type: 'octopus:intent', kind: 'apply_preset', preset_id: null } });
  onMsg({ origin: 'null', source: frameWin, data: { type: 'apply_preset', preset_id: 'night' } });
  onMsg({ origin: 'null', source: frameWin, data: { type: 'octopus:intent', kind: 'confirm', label: '发送', target: 'current_channel' } });

  assert.equal(navCalls.length, 1);
  assert.equal(navCalls[0].kind, 'apply_preset');
  assert.equal(navCalls[0].preset_id, 'night');
  assert.equal(intentCalls.length, 3);
  assert.deepEqual({ ...intentCalls[0] }, { type: 'apply_preset', kind: 'apply_preset', preset_id: null });
  assert.deepEqual({ ...intentCalls[1] }, { type: 'apply_preset', kind: 'apply_preset', preset_id: 'night' });
  assert.equal(intentCalls[2].target, 'current_channel');
  C.unmountSandboxes();
});

test('令牌自动刷新：ZH/EN/JA 三语术语对齐且前端源码无禁用旧词', () => {
  const ctx = vm.createContext({ window: {}, console });
  vm.runInContext(read('i18n.js').toString(), ctx);
  const { tr } = ctx.window.OCTO_I18N;
  const cases = [
    ['自动刷新', 'Auto-refresh', '自動更新'],
    ['刷新方式', 'Refresh method', '更新方式'],
    ['刷新地址', 'Refresh URL', '更新 URL'],
    ['刷新失败', 'Refresh failed', '更新失敗'],
    ['立即刷新', 'Refresh now', '今すぐ更新'],
    ['账号密码登录', 'Username & password', 'アカウントログイン'],
    ['高级选项', 'Advanced options', '詳細設定'],
    ['当前令牌', 'Current token', '現在のトークン'],
    ['编辑更新', 'Edit & update', '編集して更新'],
    ['验证并保存中…', 'Verifying & saving…', '検証して保存中…'],
    ['修改刷新凭据将重置关联应用的长期规则', 'Editing refresh credentials resets standing rules for linked apps', '更新認証情報を変更すると、関連アプリの長期ルールがリセットされます'],
    ['令牌 · 自动刷新', 'Token · Auto-refresh', 'トークン · 自動更新'],
    ['Token 头', 'Token header', 'Token ヘッダー'],
    ['剩余 1 小时 42 分', '1h 42m left', '残り 1 時間 42 分'],
    ['剩余 2 天 3 小时', '2d 3h left', '残り 2 日 3 時間'],
    ['剩余 15 分钟', '15m left', '残り 15 分'],
    ['剩余不足 1 分钟', '< 1 min left', '残り 1 分未満'],
    ['凭证 api-oauth 刷新失败：HTTP 401', 'Credential api-oauth refresh failed: HTTP 401', '認証情報 api-oauth の更新に失敗しました：HTTP 401'],
  ];
  for (const [zh, en, ja] of cases) {
    assert.equal(tr(zh, 'en'), en, `en: ${zh}`);
    assert.equal(tr(zh, 'ja'), ja, `ja: ${zh}`);
  }
  const forbidden = new RegExp(`${String.fromCodePoint(0x7eed, 0x671f)}|${String.fromCodePoint(0x6362, 0x7968)}`);
  for (const file of readdirSync(here, { recursive: true }).filter(f => /\.(?:js|mjs|css|html)$/.test(f))) {
    assert.doesNotMatch(read(file).toString(), forbidden, `apps/web/${file} 不应包含非统一旧术语`);
  }
});

test('Gen UI Live Control：主题暗色 token 对齐、三语翻译完整、无禁词且静态安全合规', () => {
  const kit = read('kit.css').toString();
  const rootBlock = kit.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const mediaDarkBlock = kit.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([\s\S]*?)\n\s*\}\s*\n\}/)?.[1] ?? '';
  const attrDarkBlock = kit.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  assert.ok(rootBlock && mediaDarkBlock && attrDarkBlock, 'kit.css 应同时包含浅色与两段深色主题块');
  const requiredTokens = [
    '--cursor-bubble-bg', '--cursor-bubble-border', '--cursor-bubble-ink',
    '--aura-act', '--aura-act-2', '--aura-gen-1', '--aura-gen-2', '--aura-gen-3',
    '--aura-confirm', '--aura-confirm-2', '--aura-draft', '--aura-edge-opacity', '--aura-beam-opacity',
    '--pill-bg', '--pill-bg-hover', '--pill-border', '--pill-highlight', '--pill-ink', '--pill-muted',
    '--pill-chip-bg', '--pill-chip-border', '--pill-btn-bg', '--pill-btn-hover',
    '--pill-btn-primary-bg', '--pill-btn-primary-ink', '--pill-danger-bg', '--pill-danger-border', '--pill-danger-ink', '--pill-shadow',
  ];
  const extractToken = (block, name) => block.match(new RegExp(`${name}\\s*:\\s*([^;]+);`))?.[1]?.trim() ?? null;
  for (const tok of requiredTokens) {
    const lightVal = extractToken(rootBlock, tok);
    const mediaVal = extractToken(mediaDarkBlock, tok);
    const attrVal = extractToken(attrDarkBlock, tok);
    assert.ok(lightVal, `kit.css :root 缺少 ${tok}`);
    assert.ok(mediaVal, `kit.css @media dark 缺少 ${tok}`);
    assert.ok(attrVal, `kit.css [data-theme="dark"] 缺少 ${tok}`);
    assert.equal(mediaVal, attrVal, `两段深色块的 ${tok} 必须完全一致`);
  }

  const ctx = vm.createContext({ window: {}, console });
  vm.runInContext(read('i18n.js').toString(), ctx);
  const { tr } = ctx.window.OCTO_I18N;
  const i18nCases = [
    ['实时控制', 'Live control', 'ライブ制御'],
    ['拖动控制条', 'Drag control bar', 'コントロールバーを移動'],
    ['接管', 'Take over', '引き継ぐ'],
    ['交还', 'Hand back', '戻す'],
    ['停止', 'Stop', '停止'],
    ['发布', 'Publish', '公開'],
    ['放弃', 'Discard', '破棄'],
    ['详情', 'Details', '詳細'],
    ['Agent 正在操控', 'Agent controlling', 'エージェント操作中'],
    ['正在生成界面', 'Generating UI', 'UI を生成中'],
    ['等待确认', 'Awaiting confirmation', '確認待ち'],
    ['已接管', 'Taken over', '引き継ぎ済み'],
    ['已接管界面', 'UI control taken over', 'UI を引き継ぎ済み'],
    ['后台运行中', 'Running in background', 'バックグラウンド実行中'],
    ['草稿就绪', 'Draft ready', '下書き準備完了'],
    ['界面草稿实时更新', 'UI draft updated live', 'UI 下書きをリアルタイム更新'],
    ['画布已更新', 'Canvas updated', 'キャンバスを更新しました'],
    ['正在点击…', 'Clicking…', 'クリック中…'],
    ['正在填写…', 'Typing…', '入力中…'],
    ['正在切换页面…', 'Navigating…', 'ページ移動中…'],
    ['正在更新画布…', 'Updating canvas…', 'キャンバスを更新中…'],
    ['正在生成界面…', 'Generating UI…', 'UI を生成中…'],
    ['界面草稿 rev 4 已实时生效', 'UI draft rev 4 live', 'UI 下書き rev 4 がリアルタイム反映中'],
    ['正在生成界面… · rev 3', 'Generating UI… · rev 3', 'UI を生成中… · rev 3'],
  ];
  for (const [zh, en, ja] of i18nCases) {
    assert.equal(tr(zh, 'en'), en, `en: ${zh}`);
    assert.equal(tr(zh, 'ja'), ja, `ja: ${zh}`);
  }
  const bannedCopy = new RegExp(`${String.fromCodePoint(0x5171, 0x9a7e)}|${String.fromCodePoint(0x60ac, 0x6d6e, 0x6a21, 0x5f0f)}`);
  for (const file of ['copilot.js', 'canvas.js', 'i18n.js', 'kit.css', 'app.css']) {
    assert.doesNotMatch(read(file).toString(), bannedCopy, `apps/web/${file} 不应包含禁用文案`);
  }
});

test('Gen UI Live Control：氛围光状态、即时清场、四源实时播报条、DOM 保活与草稿态切换', () => {
  let nowMs = 10_000;
  let nextIntervalId = 1;
  const intervals = new Map();
  const timeouts = new Map();
  let nextTimeoutId = 1;

  function makeNode(tag) {
    const classes = new Set();
    const attrs = new Map();
    const styles = new Map();
    const listeners = new Map();
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      id: '',
      dataset: {},
      children,
      parentNode: null,
      isConnected: true,
      inert: false,
      disabled: false,
      textContent: '',
      _innerHTML: '',
      get firstChild() { return children[0] || null; },
      get className() { return [...classes].join(' '); },
      set className(v) {
        classes.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
      },
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        contains: c => classes.has(c),
        toggle(c, force) {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
      },
      style: {
        setProperty: (k, v) => { styles.set(k, String(v)); },
        getPropertyValue: k => styles.get(k) || '',
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k.startsWith('data-')) {
          const dk = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          node.dataset[dk] = String(v);
        }
      },
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute(k) { attrs.delete(k); },
      appendChild(child) {
        child.parentNode = node;
        child.isConnected = true;
        children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentNode = node;
        child.isConnected = true;
        const i = children.indexOf(ref);
        if (i >= 0) children.splice(i, 0, child);
        else children.push(child);
        return child;
      },
      remove() {
        node.isConnected = false;
        if (node.parentNode) {
          const i = node.parentNode.children.indexOf(node);
          if (i >= 0) node.parentNode.children.splice(i, 1);
          node.parentNode = null;
        }
      },
      addEventListener(type, fn) {
        const list = listeners.get(type) || [];
        list.push(fn);
        listeners.set(type, list);
      },
      dispatch(type, ev = {}) {
        for (const fn of [...(listeners.get(type) || [])]) fn(ev);
      },
      getBoundingClientRect: () => ({ left: 360, top: 720, width: 520, height: 52 }),
      get innerHTML() { return node._innerHTML; },
      set innerHTML(html) {
        node._innerHTML = String(html);
        if (node.id === 'copilot-live-pill') {
          node._refs = {
            '[data-live-pill-grip]': (() => { const b = makeNode('button'); b.setAttribute('data-live-pill-grip', 'true'); return b; })(),
            '[data-pill-role="title"]': (() => { const s = makeNode('span'); s.setAttribute('data-pill-role', 'title'); return s; })(),
            '[data-pill-role="chip"]': (() => { const s = makeNode('span'); s.setAttribute('data-pill-role', 'chip'); return s; })(),
            '[data-pill-role="timer"]': (() => { const s = makeNode('span'); s.setAttribute('data-pill-role', 'timer'); return s; })(),
            '[data-pill-role="ticker"]': (() => { const s = makeNode('div'); s.setAttribute('data-pill-role', 'ticker'); return s; })(),
            '[data-pill-role="ticker-text"]': (() => { const s = makeNode('span'); s.setAttribute('data-pill-role', 'ticker-text'); return s; })(),
            '[data-pill-role="badge"]': (() => { const s = makeNode('span'); s.setAttribute('data-pill-role', 'badge'); return s; })(),
            '[data-pill-act="take-over"]': (() => { const b = makeNode('button'); b.setAttribute('data-pill-act', 'take-over'); return b; })(),
            '[data-pill-act="stop"]': (() => { const b = makeNode('button'); b.setAttribute('data-pill-act', 'stop'); return b; })(),
            '[data-pill-act="hand-back"]': (() => { const b = makeNode('button'); b.setAttribute('data-pill-act', 'hand-back'); return b; })(),
            '[data-pill-act="minimize"]': (() => { const b = makeNode('button'); b.setAttribute('data-pill-act', 'minimize'); return b; })(),
            '[data-pill-act="expand"]': (() => { const b = makeNode('button'); b.setAttribute('data-pill-act', 'expand'); return b; })(),
            '[data-pill-act="draft-publish"]': (() => { const b = makeNode('button'); b.setAttribute('data-pill-act', 'draft-publish'); return b; })(),
            '[data-pill-act="draft-discard"]': (() => { const b = makeNode('button'); b.setAttribute('data-pill-act', 'draft-discard'); return b; })(),
            'button[data-pill-act="dock"]': (() => { const b = makeNode('button'); b.setAttribute('data-pill-act', 'dock'); return b; })(),
          };
        } else if (node._innerHTML.includes('copilot-cursor-tag')) {
          node._tagEl = makeNode('span');
          node._labelEl = makeNode('span');
          node._labelEl.className = 'copilot-cursor-act copilot-cursor-label is-hidden';
        }
      },
      querySelector(sel) {
        if (node._refs && sel in node._refs) return node._refs[sel];
        if (sel === '.copilot-cursor-tag') return node._tagEl || null;
        if (sel === '.copilot-cursor-label') return node._labelEl || null;
        return null;
      },
    };
    return node;
  }

  const body = makeNode('body');
  const sideEl = makeNode('aside');
  sideEl.id = 'side';
  sideEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 240, height: 800 });
  const fakeDoc = {
    body,
    documentElement: { lang: 'zh-CN' },
    createElement: makeNode,
    getElementById(id) {
      for (const child of body.children) {
        if (child.id === id) return child;
        for (const sub of child.children) if (sub.id === id) return sub;
      }
      return null;
    },
    querySelector: sel => (sel === '#side' || sel === '.sidebar' ? sideEl : null),
  };
  const winListeners = new Map();
  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    addEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };
  const ctx = vm.createContext({
    window: fakeWin,
    document: fakeDoc,
    setTimeout: (fn, ms) => { const id = nextTimeoutId++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: id => { timeouts.delete(id); },
  });
  vm.runInContext(read('i18n.js').toString(), ctx);
  vm.runInContext(read('copilot.js').toString(), ctx);
  const C = ctx.window.OCTO_COPILOT;

  const events = [];
  const cursors = C.createCursorLayer({ doc: fakeDoc, win: fakeWin, idleMs: 5000, leaveMs: 0 });
  const live = C.createLiveControl({
    doc: fakeDoc,
    win: fakeWin,
    now: () => nowMs,
    setIntervalFn: (fn, ms) => { const id = nextIntervalId++; intervals.set(id, { fn, ms }); return id; },
    clearIntervalFn: id => { intervals.delete(id); },
    onTakeOver: ch => events.push(['take-over', ch]),
    onHandBack: ch => events.push(['hand-back', ch]),
    onStop: ch => events.push(['stop', ch]),
    onToggleDock: ch => events.push(['dock', ch]),
    onPublishDraft: () => events.push(['publish']),
    onDiscardDraft: () => events.push(['discard']),
  });

  // 1. 氛围光按 presence 状态切换与优先级（confirming > generating > acting），且计时器按秒递增
  live.onPresence({ agent: 'main.ch1', role: 'main', channel_id: 'ch1', state: 'acting', action: 'click', label: '点击保存' }, { channelName: 'default' });
  const auraEl = fakeDoc.getElementById('copilot-aura');
  const pillEl = fakeDoc.getElementById('copilot-live-pill');
  assert.ok(auraEl && pillEl, '激活后应挂载 #copilot-aura 与 #copilot-live-pill');
  assert.doesNotMatch(pillEl.innerHTML, /\bstyle=/i, '实时控制胶囊不得包含内联 style=');
  assert.equal(auraEl.classList.contains('is-acting'), true);
  assert.equal(pillEl.classList.contains('is-active'), true);
  const initialTitleRef = pillEl._refs['[data-pill-role="title"]'];
  const initialTickerRef = pillEl._refs['[data-pill-role="ticker-text"]'];
  assert.equal(initialTitleRef.textContent, '# default · main');
  assert.equal(initialTickerRef.textContent, '点击保存');

  nowMs += 3000;
  for (const it of intervals.values()) it.fn();
  assert.equal(pillEl._refs['[data-pill-role="timer"]'].textContent, '00:03');

  // 2. 四源播报更新（generating -> agent.activity -> ui.version.updated -> canvas.updated）均原地 patch，不重建 DOM
  cursors.updatePresence({ agent: 'main.ch1', role: 'main', channel_id: 'ch1', state: 'generating', phase: 'generating', target: 'sidebar', label: '更新侧栏', rev: 3 });
  live.onPresence({ agent: 'main.ch1', role: 'main', channel_id: 'ch1', state: 'generating', phase: 'generating', target: 'sidebar', label: '更新侧栏', rev: 3 }, { channelName: 'default' });
  assert.equal(auraEl.classList.contains('is-generating'), true);
  assert.equal(pillEl._refs['[data-pill-role="badge"]'].textContent, 'rev 3');

  cursors.flashGenFrames();
  const layerEl = fakeDoc.getElementById('copilot-layer');
  const genFrame = layerEl.children.find(c => c.classList.contains('copilot-gen-frame'));
  assert.ok(genFrame && genFrame.classList.contains('is-live-flash'), '新 draft_rev 应触发 .copilot-gen-frame.is-live-flash');

  live.onActivity({ channel: 'ch1', address: 'w1.ch1', role: 'worker', kind: 'tool', summary: 'ui.draft_save' });
  assert.equal(pillEl._refs['[data-pill-role="ticker-text"]'].textContent, 'w1 · ui.draft_save');

  live.onVersionUpdated({ state: { draft: { id: 'd1', rev: 4, title: '深蓝主题', summary: '增量更新' } }, draft_rev: 4 });
  assert.equal(pillEl._refs['[data-pill-role="badge"]'].textContent, 'rev 4');

  live.onCanvasUpdated({ canvas_id: 'cv1', version: 2, title: '指标面板' });
  assert.equal(pillEl._refs['[data-pill-role="badge"]'].textContent, 'v2');
  assert.match(pillEl._refs['[data-pill-role="ticker-text"]'].textContent, /指标面板/);
  assert.equal(pillEl._refs['[data-pill-role="title"]'], initialTitleRef, '四源更新不得重建内部 DOM');
  assert.equal(pillEl._refs['[data-pill-role="ticker-text"]'], initialTickerRef);

  // confirming 优先级高于 generating
  live.onPresence({ agent: 'main.ch1', role: 'main', channel_id: 'ch1', state: 'confirming', label: '确认发布' });
  assert.equal(auraEl.classList.contains('is-confirming'), true);

  // 3. 逐 Agent idle 与频道级 idle（无 agent 字段）即时清场，并自动变形为草稿就绪条
  cursors.updatePresence({ agent: 'main.ch1', state: 'idle', reason: 'done' });
  assert.equal(cursors.listActive().length, 0);
  cursors.updatePresence({ agent: 'main.ch1', role: 'main', channel_id: 'ch1', state: 'acting', label: '操作中' });
  cursors.updatePresence({ agent: 'main.ch2', role: 'main', channel_id: 'ch2', state: 'acting', label: '另一频道' });
  cursors.updatePresence({ state: 'idle', channel_id: 'ch1', reason: 'interrupted' });
  assert.deepEqual(Array.from(cursors.listActive(), a => a.agent), ['main.ch2'], '按频道清场只清理对应频道光标');
  cursors.updatePresence({ state: 'idle', reason: 'taken_over' });
  assert.equal(cursors.listActive().length, 0, '无 channel_id 时应清理全部光标');

  live.onPresence({ state: 'idle', channel_id: 'ch1', reason: 'interrupted' });
  assert.equal(auraEl.classList.contains('is-idle'), true, '全员 idle 后氛围光立即退场');
  assert.equal(pillEl.classList.contains('is-draft'), true, '存在草稿且 Agent 空闲时胶囊自动变形为草稿就绪条');
  assert.equal(pillEl._refs['[data-pill-role="title"]'].textContent, '界面草稿 rev 4 已实时生效');
  assert.equal(pillEl._refs['[data-pill-act="draft-publish"]'].classList.contains('is-hidden'), false);
  assert.equal(pillEl._refs['[data-pill-act="draft-discard"]'].classList.contains('is-hidden'), false);

  // 非真人合成点击不触发发布/放弃，真人点击触发
  const mkClickTarget = act => ({ dataset: { pillAct: act }, closest: s => (s === '[data-pill-act]' ? { dataset: { pillAct: act } } : null) });
  pillEl.dispatch('click', { isTrusted: false, target: mkClickTarget('draft-publish') });
  assert.deepEqual(events, []);
  pillEl.dispatch('click', { isTrusted: true, target: mkClickTarget('draft-publish') });
  pillEl.dispatch('click', { isTrusted: true, target: mkClickTarget('draft-discard') });
  assert.deepEqual(events, [['publish'], ['discard']]);

  // 4. 接管态抑制光标、关闭氛围光并支持最小化/展开
  cursors.setSuppressed(true);
  cursors.updatePresence({ agent: 'main.ch1', role: 'main', channel_id: 'ch1', state: 'acting', label: '应被抑制' });
  assert.equal(cursors.listActive().length, 0, '接管期间应抑制新光标渲染');
  live.setControlOwner('user', { channelId: 'ch1' });
  assert.equal(auraEl.classList.contains('is-taken-over'), true);
  assert.equal(pillEl.classList.contains('is-taken-over'), true);
  pillEl.dispatch('click', { isTrusted: true, target: mkClickTarget('minimize') });
  assert.equal(pillEl.classList.contains('is-minimized'), true);
  pillEl.dispatch('click', { isTrusted: true, target: mkClickTarget('expand') });
  assert.equal(pillEl.classList.contains('is-minimized'), false);
  pillEl.dispatch('click', { isTrusted: true, target: mkClickTarget('hand-back') });
  assert.deepEqual(events.at(-1), ['hand-back', 'ch1']);
});

test('Site-Wide Motion Polish：骨架暗色 token 对齐、退场幽灵、tl-appr.is-new、侧栏 inert 与滑动指示器零尺寸回退', () => {
  const kit = read('kit.css').toString();
  const appCss = read('app.css').toString();
  const appJs = read('app.js').toString();

  // 1. 骨架流光语义 token 在浅色与两段暗色块中完整对齐，且 app.css 不含 display:none 收起桌面侧栏
  const rootBlock = kit.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const mediaDarkBlock = kit.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([\s\S]*?)\n\s*\}\s*\n\}/)?.[1] ?? '';
  const attrDarkBlock = kit.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const extractToken = (block, name) => block.match(new RegExp(`${name}\\s*:\\s*([^;]+);`))?.[1]?.trim() ?? null;
  for (const tok of ['--skel-base', '--skel-shine']) {
    const lightVal = extractToken(rootBlock, tok);
    const mediaVal = extractToken(mediaDarkBlock, tok);
    const attrVal = extractToken(attrDarkBlock, tok);
    assert.ok(lightVal, `kit.css :root 缺少 ${tok}`);
    assert.ok(mediaVal, `kit.css @media dark 缺少 ${tok}`);
    assert.ok(attrVal, `kit.css [data-theme="dark"] 缺少 ${tok}`);
    assert.equal(mediaVal, attrVal, `两段深色块的 ${tok} 必须完全一致`);
  }
  assert.doesNotMatch(appCss, /\.side-off\s*>\s*\.side\s*\{\s*display:\s*none/, '桌面收起侧栏应使用平滑过渡而非 display:none');
  assert.match(appCss, /@keyframes octo-panel-out/);
  assert.match(appCss, /@keyframes octo-side-out/);
  assert.match(appCss, /@keyframes octo-shimmer/);

  // 2. app.js：.tl-appr 携带 data-mark，patchTimeline 对新增 .tl-appr 挂 .is-new 且不重复播放旧卡片
  assert.match(appJs, /class="tl-appr\$\{compact \? ' has-compact' : ''\}" data-mark="\$\{row\.id\}"/);
  const fnMatch = appJs.match(/function patchTimeline\(oldScroll, nextScroll\) \{[\s\S]*?\n\}\n/);
  assert.ok(fnMatch);
  const patchTimeline = new Function(`${fnMatch[0]}; return patchTimeline;`)();
  const makeNode = (clsName, mark, html) => {
    const cls = new Set([clsName]);
    const n = {
      dataset: { mark },
      outerHTML: html,
      classList: { contains: c => cls.has(c), add: c => cls.add(c), remove: c => cls.delete(c) },
      querySelectorAll: () => [],
      addEventListener() {},
      remove() { const i = n.parentNode.children.indexOf(n); if (i >= 0) n.parentNode.children.splice(i, 1); },
    };
    return n;
  };
  const makeWrap = items => {
    const tl = {
      classList: { contains: c => c === 'tl' },
      children: [...items],
      get childNodes() { return tl.children; },
      get firstChild() { return tl.children[0] ?? null; },
      insertBefore(node, ref) {
        const cur = tl.children.indexOf(node);
        if (cur >= 0) tl.children.splice(cur, 1);
        const at = ref ? tl.children.indexOf(ref) : tl.children.length;
        tl.children.splice(at < 0 ? tl.children.length : at, 0, node);
        node.parentNode = tl;
      },
    };
    items.forEach(it => { it.parentNode = tl; });
    return { firstElementChild: tl, replaceChildren() {} };
  };
  const oldAppr = makeNode('tl-appr', '10', '<div class="tl-appr" data-mark="10">old</div>');
  const oldWrap = makeWrap([oldAppr]);
  const nextApprOld = makeNode('tl-appr', '10', '<div class="tl-appr" data-mark="10">old</div>');
  const nextApprNew = makeNode('tl-appr', '11', '<div class="tl-appr" data-mark="11">new</div>');
  patchTimeline(oldWrap, makeWrap([nextApprOld, nextApprNew]), { seenMarks: new Set(['10']), animateNew: true });
  assert.equal(oldAppr.classList.contains('is-new'), false, '已有 .tl-appr 不应重播 .is-new');
  assert.equal(nextApprNew.classList.contains('is-new'), true, '新增 .tl-appr 应挂 .is-new');

  // 3. app.js：退场幽灵覆盖 sheet/panel/drawer/br-menu/br-window/settings-nav，桌面收起侧栏同步 inert
  assert.match(appJs, /if \(sheetClosing\) spawnExitGhost\(\$\('\.sheet-scrim'\)\);/);
  assert.match(appJs, /if \(panelClosing\) spawnExitGhost\(\$\('\.panel'\)\);/);
  assert.match(appJs, /if \(brMenuClosing\) spawnExitGhost\(\$\('\.drawer-tools \.br-menu'\)\);/);
  assert.match(appJs, /if \(brOverlayClosing\) spawnExitGhost\(\$\('\.br-window'\)\);/);
  assert.match(appJs, /if \(sideEl\) sideEl\.inert = Boolean\(P\.sideCollapsed && !P\.drawer\);/);

  // 4. syncSlidingIndicators：getBoundingClientRect 为 0 时优雅回退静态样式，有几何尺寸时通过 CSSOM 写入偏移并平滑激活
  const indMatch = appJs.match(/function indicatorKey\(box, idx\) \{[\s\S]*?\nfunction scheduleIndicatorSync\(\)/);
  assert.ok(indMatch);
  const rafQueue = [];
  const syncIndicators = new Function(
    'P', 'genShell', 'prevIndicatorRects', 'prefersReducedMotion', 'requestAnimationFrame', '$',
    `${indMatch[0].replace(/\nfunction scheduleIndicatorSync\(\)$/, '')}\nreturn syncSlidingIndicators;`,
  );
  const prevRects = new Map();
  const runSync = syncIndicators({ view: 'channel' }, null, prevRects, () => false, fn => rafQueue.push(fn), () => null);
  const mkBox = (baseClasses, activeRect, boxRect = { left: 10, top: 0, width: 300, height: 36 }) => {
    const cls = new Set(baseClasses);
    const props = new Map();
    const active = { getBoundingClientRect: () => activeRect, id: 'tab-1', dataset: {} };
    return {
      isConnected: true,
      scrollLeft: 0,
      clientLeft: 0,
      clientTop: 0,
      offsetWidth: boxRect.width,
      classList: {
        contains: c => cls.has(c),
        add: (...cs) => cs.forEach(c => cls.add(c)),
        remove: (...cs) => cs.forEach(c => cls.delete(c)),
      },
      style: {
        setProperty: (k, v) => props.set(k, String(v)),
        getPropertyValue: k => props.get(k) || '',
      },
      getAttribute: () => '',
      getBoundingClientRect: () => boxRect,
      querySelector: () => active,
      querySelectorAll: () => [active],
      _props: props,
    };
  };
  const zeroBox = mkBox(['seg'], { left: 0, top: 0, width: 0, height: 0 });
  runSync({ querySelectorAll: () => [zeroBox] });
  assert.equal(zeroBox.classList.contains('has-ind'), false, 'rect 为 0 时不应激活滑动指示器');
  assert.equal(zeroBox.classList.contains('is-ind-ready'), false);
  assert.equal(zeroBox._props.size, 0);

  const realBox = mkBox(['tabs'], { left: 50, top: 0, width: 100, height: 32 }, { left: 10, top: 0, width: 400, height: 46 });
  runSync({ querySelectorAll: () => [realBox] });
  assert.equal(realBox.classList.contains('has-ind'), true, '有效 rect 应激活 .has-ind');
  assert.equal(realBox.style.getPropertyValue('--ind-x'), '50px');
  assert.equal(realBox.style.getPropertyValue('--ind-w'), '80px');
  assert.equal(realBox.classList.contains('is-ind-ready'), false, '首帧挂载前不应直接过渡，避免从 0 飞入');
  while (rafQueue.length) rafQueue.shift()();
  assert.equal(realBox.classList.contains('is-ind-ready'), true, '下一帧启用弹簧过渡');

  // 5. 胶囊式 .seg-tabs.pg-tabs 不启用下划线滑动指示器，也不重置 position: static 破坏包含块
  const pgTabsBox = mkBox(['seg-tabs', 'pg-tabs'], { left: 20, top: 0, width: 80, height: 30 });
  runSync({ querySelectorAll: () => [pgTabsBox] });
  assert.equal(pgTabsBox.classList.contains('has-ind'), false, '胶囊式 .seg-tabs.pg-tabs 不应激活下划线指示器');
  assert.equal(pgTabsBox._props.size, 0);
  const plainSegTabs = mkBox(['seg-tabs'], { left: 20, top: 0, width: 80, height: 36 }, { left: 10, top: 0, width: 300, height: 36 });
  runSync({ querySelectorAll: () => [plainSegTabs] });
  assert.equal(plainSegTabs.classList.contains('has-ind'), true, '普通 .seg-tabs 应继续激活滑动下划线');
  assert.match(appCss, /\.seg-tabs\.pg-tabs\s*\{[^}]*position:\s*relative;/);
  assert.doesNotMatch(appCss, /\.seg-tabs\.pg-tabs\s*\{[^}]*position:\s*static;/);
  assert.match(appCss, /\.seg-tabs\.pg-tabs::after\s*\{\s*content:\s*none;\s*\}/);
});

test('Live Control 回归：host-safe 级联、最小化去重 chip、matchesPresenceChannel、stripGhostAttrs/readModal 与 .main ResizeObserver', () => {
  const appCss = read('app.css').toString();
  const appJs = read('app.js').toString();
  const copilotSrc = read('copilot.js').toString();

  // 1. [data-ui-host-safe="true"] 排除 .copilot-aura 与 .copilot-live-pill，且隐藏/idle 态有 !important 护栏
  assert.match(
    appCss,
    /\[data-ui-host-safe="true"\]:not\(\.copilot-aura\):not\(\.copilot-live-pill\),\s*\[data-ui-escape="true"\]/,
    'host-safe 规则必须排除 .copilot-aura 与 .copilot-live-pill，防止锁死 opacity:1/visibility:visible',
  );
  assert.match(
    appCss,
    /\.copilot-aura\.is-idle,\s*\.copilot-aura\.is-taken-over\s*\{[^}]*opacity:\s*0\s*!important;[^}]*visibility:\s*hidden\s*!important;/s,
  );
  assert.match(
    appCss,
    /\.copilot-live-pill\.is-hidden\s*\{[^}]*opacity:\s*0\s*!important;[^}]*visibility:\s*hidden\s*!important;/s,
  );
  assert.match(appCss, /\.copilot-live-pill\.is-minimized\s+\.copilot-pill-chip\b/);

  // 2. matchesPresenceChannel 不再因 channel_id 为空误删无关 presence
  const ctx = vm.createContext({ window: {}, document: {}, setTimeout, clearTimeout });
  ctx.window = ctx;
  vm.runInContext(copilotSrc, ctx);
  const { createCursorLayer, createLiveControl } = ctx.OCTO_COPILOT;
  const bodyChildren = [];
  const mkNode = tag => {
    const cls = new Set();
    const attrs = new Map();
    const children = [];
    const node = {
      tagName: String(tag).toUpperCase(),
      id: '',
      isConnected: true,
      dataset: {},
      children,
      _html: '',
      style: { setProperty() {}, getPropertyValue: () => '' },
      classList: {
        add: (...cs) => cs.forEach(c => cls.add(c)),
        remove: (...cs) => cs.forEach(c => cls.delete(c)),
        toggle: (c, f) => (f ? cls.add(c) : cls.delete(c)),
        contains: c => cls.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => attrs.delete(k),
      appendChild(c) { children.push(c); return c; },
      insertBefore(c) { children.unshift(c); return c; },
      addEventListener() {},
      querySelector: () => null,
      remove() { this.isConnected = false; },
      get className() { return [...cls].join(' '); },
      set className(v) { cls.clear(); String(v).split(/\s+/).filter(Boolean).forEach(c => cls.add(c)); },
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = String(v); },
    };
    return node;
  };
  const doc = {
    documentElement: { lang: 'zh-CN' },
    body: {
      children: bodyChildren,
      appendChild(el) { bodyChildren.push(el); return el; },
    },
    createElement: mkNode,
    getElementById: id => {
      for (const c of bodyChildren) {
        if (c.id === id) return c;
        for (const s of c.children) if (s.id === id) return s;
      }
      return null;
    },
    querySelector: () => null,
  };
  const win = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} };
  const cursors = createCursorLayer({ doc, win, idleMs: 0, leaveMs: 0 });
  cursors.updatePresence({ agent: 'orphan-agent', role: 'main', channel_id: null, state: 'acting', label: '无频道归属' });
  cursors.updatePresence({ agent: 'main.ch1', role: 'main', channel_id: 'ch1', state: 'acting', label: '频道 1' });
  cursors.updatePresence({ state: 'idle', channel_id: 'ch1', reason: 'interrupted' });
  assert.deepEqual(
    Array.from(cursors.listActive(), a => a.agent),
    ['orphan-agent'],
    '按 ch1 清场不得误删 channel_id=null 且地址不属 ch1 的 presence',
  );
  const live = createLiveControl({ doc, win });
  live.onPresence({ agent: 'orphan-agent', role: 'main', channel_id: null, state: 'acting', label: '无频道归属' });
  live.onPresence({ agent: 'w1.ch1', role: 'worker', channel_id: 'ch1', state: 'generating', label: '生成中' });
  assert.equal(live.getActiveAgent()?.role, 'worker', 'getActiveAgent 应返回当前驱动胶囊的高优先级 worker');
  live.onPresence({ state: 'idle', channel_id: 'ch1', reason: 'interrupted' });
  assert.deepEqual(
    Array.from(live.listActive(), p => p.agent),
    ['orphan-agent'],
    'liveControl 按 ch1 清场同样不得误删 channel_id=null 的无关 presence',
  );

  // 3. stripGhostAttrs 清除 data-field/data-act/name，readModal 跳过 .is-leaving
  const stripMatch = appJs.match(/function stripGhostAttrs\(node\) \{[\s\S]*?\n\}/);
  const readModalMatch = appJs.match(/function readModal\(\) \{[\s\S]*?\n\}/);
  assert.ok(stripMatch && readModalMatch);
  const stripGhostAttrs = new Function(`${stripMatch[0]}; return stripGhostAttrs;`)();
  const mkAttrNode = (initAttrs, children = []) => {
    const map = new Map(Object.entries(initAttrs));
    return {
      nodeType: 1,
      children,
      removeAttribute: k => map.delete(k),
      hasAttribute: k => map.has(k),
    };
  };
  const childInput = mkAttrNode({ id: 'f-name', 'data-field': 'chname', 'data-act': 'submit', name: 'group1', role: 'textbox' });
  const ghostModal = mkAttrNode({ id: 'm1', role: 'dialog', 'aria-modal': 'true', 'data-act': 'scrim' }, [childInput]);
  stripGhostAttrs(ghostModal);
  for (const attr of ['id', 'role', 'aria-modal', 'data-field', 'data-act', 'name']) {
    assert.equal(ghostModal.hasAttribute(attr), false, `ghost 根节点应移除 ${attr}`);
    assert.equal(childInput.hasAttribute(attr), false, `ghost 子节点应移除 ${attr}`);
  }
  const fakeModalState = { modal: { form: {} } };
  const ghostField = { dataset: { field: 'chname' }, value: 'stale-ghost', closest: s => (s === '.is-leaving' ? {} : null) };
  const liveField = { dataset: { field: 'chname' }, value: 'fresh-value', closest: () => null };
  const readModal = new Function('document', 'P', `${readModalMatch[0]}; readModal();`);
  readModal({ querySelectorAll: () => [liveField, ghostField] }, fakeModalState);
  assert.equal(fakeModalState.modal.form.chname, 'fresh-value', 'readModal 必须跳过 .is-leaving 退场幽灵字段');

  // 4. syncIndicatorObserver 监听 .main 且对 grid-template-columns transitionend 与 ACTIVITY.resize 同步指示器
  assert.match(appJs, /const target = containerRoot\.querySelector\?\.\('\.main'\) \|\| containerRoot;/);
  assert.match(appJs, /e\.propertyName === 'grid-template-columns'/);
  assert.match(appJs, /if \(ACTIVITY\.resize\(e\)\) scheduleIndicatorSync\(\);/);
});

test('Declarative Effects 静态门禁：kit.css 浅/深双块 token 对齐、app.css 零裸色值与 reduced-motion 兜底、零禁用词', () => {
  const kit = read('kit.css').toString();
  const appCss = read('app.css').toString();
  const copilotJs = read('copilot.js').toString();

  const rootBlock = kit.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const mediaDarkBlock = kit.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([\s\S]*?)\n\s*\}\s*\n\}/)?.[1] ?? '';
  const attrDarkBlock = kit.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  assert.ok(rootBlock && mediaDarkBlock && attrDarkBlock);

  const extractToken = (block, name) => block.match(new RegExp(`${name}\\s*:\\s*([^;]+);`))?.[1]?.trim() ?? null;
  for (const tok of [
    '--scrim-color', '--scrim-opacity', '--scrim',
    '--glass-base', '--glass-base-strong', '--glass-opacity', '--glass-opacity-strong', '--glass-blur-radius', '--glass-bg', '--glass-bg-strong', '--glass-blur',
    '--fx-prism-1', '--fx-prism-2', '--fx-prism-3', '--fx-prism-4', '--fx-prism-5',
    '--fx-backdrop-c1', '--fx-backdrop-c2', '--fx-backdrop-c3', '--fx-backdrop-grid', '--fx-backdrop-vignette', '--fx-backdrop-opacity-default',
  ]) {
    const lightVal = extractToken(rootBlock, tok);
    const mediaVal = extractToken(mediaDarkBlock, tok);
    const attrVal = extractToken(attrDarkBlock, tok);
    assert.ok(lightVal, `kit.css :root 缺少 ${tok}`);
    assert.ok(mediaVal, `kit.css @media dark 缺少 ${tok}`);
    assert.ok(attrVal, `kit.css [data-theme="dark"] 缺少 ${tok}`);
    assert.equal(mediaVal, attrVal, `两段深色块的 ${tok} 必须完全一致`);
  }

  // 全部 aura / backdrop / motion 选择器与 reduced-motion 兜底齐备
  for (const style of ['aurora', 'neon', 'pulse', 'prism', 'minimal', 'none']) {
    assert.match(appCss, new RegExp(`data-fx-aura="${style}"`), `app.css 应定义 aura_style=${style}`);
  }
  for (const bd of ['none', 'aurora-mesh', 'grid-glow', 'spotlight', 'vignette']) {
    assert.match(appCss, new RegExp(`data-fx-backdrop="${bd}"`), `app.css 应定义 backdrop_effect=${bd}`);
  }
  assert.match(kit, /:root\[data-fx-motion="calm"\]/);
  assert.match(kit, /:root\[data-fx-motion="vivid"\]/);
  assert.match(kit, /:root,\s*:root\[data-fx-motion\]\s*\{[^}]*--t-fast:\s*0\.01ms/);
  assert.match(appCss, /\.copilot-backdrop::before,[\s\S]*?animation:\s*none;/);

  // 无内联 style= 与无禁用词（用码点构造正则避免命中全局静态词检）
  assert.doesNotMatch(copilotJs, /\sstyle\s*=\s*["']/i);
  const bannedRe = new RegExp([
    String.fromCodePoint(0x60ac, 0x6d6e, 0x6a21, 0x5f0f),
    String.fromCodePoint(0x7eed, 0x671f),
    String.fromCodePoint(0x6362, 0x7968),
  ].join('|'));
  for (const [name, src] of [['kit.css', kit], ['app.css', appCss], ['copilot.js', copilotJs]]) {
    assert.doesNotMatch(src, bannedRe, `${name} 不应包含禁用词`);
  }
});

test('截屏冻结动画、剥离退场幽灵、镜像根节点属性/自定义变量、动态录屏余量与 preserveTimeline 同步 main 属性', async () => {
  // 1) capture.js 纯工具与 1 MiB 边界余量、动态超限文案
  const ctx = vm.createContext({ window: {}, console, Math, Date, Map, Set, Array, Number, String, Boolean, URL, Promise, Blob, File });
  vm.runInContext(read('capture.js').toString(), ctx);
  const C = ctx.window.OCTO_CAPTURE;
  assert.equal(C.SNAPSHOT_FREEZE_CSS, '*, *::before, *::after { animation: none !important; transition: none !important; }');
  const oneMiB = 1 * 1024 * 1024;
  assert.equal(C.limitMargin(oneMiB), Math.floor(oneMiB * 0.1));
  assert.ok(oneMiB - C.limitMargin(oneMiB) > 0, '1 MiB 上限时自动停止阈值必须大于 0');
  assert.equal(C.limitMargin(100 * 1024 * 1024), 1024 * 1024);
  assert.equal(C.formatLimit(oneMiB), '1 MiB');
  assert.equal(C.formatLimit(100 * 1024 * 1024), '100 MiB');

  const fakeRoot = {
    attributes: [
      { name: 'lang', value: 'zh-CN' },
      { name: 'data-theme', value: 'dark' },
      { name: 'data-ui-custom', value: 'true' },
      { name: 'data-fx-aura', value: 'aurora' },
      { name: 'data-fx-motion', value: 'vivid' },
      { name: 'data-other', value: 'ignored' },
    ],
    style: {
      length: 3,
      0: '--fx-aura-opacity',
      1: '--ui-accent',
      2: 'color',
      getPropertyValue: k => ({ '--fx-aura-opacity': '0.85', '--ui-accent': '#123456', color: 'red' }[k] ?? ''),
    },
  };
  const svgAttrs = C.svgRootAttrs(fakeRoot, 'dark');
  assert.match(svgAttrs, /data-theme="dark"/);
  assert.match(svgAttrs, /data-ui-custom="true"/);
  assert.match(svgAttrs, /data-fx-aura="aurora"/);
  assert.match(svgAttrs, /data-fx-motion="vivid"/);
  assert.doesNotMatch(svgAttrs, /data-other=/);
  const varsCss = C.rootCustomPropsCss(fakeRoot);
  assert.equal(varsCss, ':root{--fx-aura-opacity:0.85;--ui-accent:#123456;}');

  // 2) screenshot() 实际导出链路：验证 snapshotStyle 含动画冻结规则和 :root 变量、.is-leaving 被移除、<svg> 镜像 data-fx-*
  let capturedSvg = '';
  let removedLeaving = false;
  let appendedStyleText = '';
  const leavingNode = { remove() { removedLeaving = true; } };
  const fakeHead = { append(el) { appendedStyleText = el.textContent; } };
  const fakeClone = {
    style: {},
    querySelectorAll(sel) {
      if (sel === '*') return [];
      if (sel.includes('.is-leaving')) return [leavingNode];
      return [];
    },
    querySelector(sel) {
      if (sel === 'head') return fakeHead;
      if (sel === 'body') return { style: {} };
      return null;
    },
  };
  const listeners = new Map();
  let finishBtn = null;
  const makeEl = tag => {
    const el = {
      tag, className: '', innerHTML: '', textContent: '', width: 0, height: 0, style: {}, dataset: {},
      setAttribute() {}, removeAttribute() {}, remove() {}, focus() {},
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(type, fn) {
        if (tag === 'div') listeners.set(type, fn);
      },
      querySelector(sel) {
        const cls = { add() {}, remove() {}, toggle() {} };
        if (sel === '[data-cap="ok"]') return finishBtn;
        if (sel === '[data-cap="undo"]') return { disabled: false, classList: cls };
        if (sel === '.cap-bar') return { offsetWidth: 120, offsetHeight: 36, style: {}, classList: cls, getBoundingClientRect: () => ({ width: 120, height: 36 }) };
        if (sel === '.cap-box') return { style: {}, classList: cls };
        if (sel === '.cap-ink') return makeEl('canvas');
        if (sel === '.cap-mask') return { style: {}, classList: cls };
        return { style: {}, disabled: false, classList: cls, setAttribute() {}, querySelectorAll: () => [] };
      },
      querySelectorAll: () => [],
      getContext: () => ({ setTransform() {}, clearRect() {}, save() {}, beginPath() {}, rect() {}, clip() {}, restore() {}, fillRect() {}, drawImage() {} }),
      toBlob: cb => cb(new Blob(['png'], { type: 'image/png' })),
      append() {},
    };
    return el;
  };
  const docEl = {
    attributes: fakeRoot.attributes,
    style: fakeRoot.style,
    scrollLeft: 0,
    scrollTop: 0,
    cloneNode: () => fakeClone,
    querySelectorAll: () => [],
  };
  const shotWin = {
    innerWidth: 800,
    innerHeight: 600,
    devicePixelRatio: 1,
    location: { origin: 'http://127.0.0.1:3000' },
    addEventListener() {},
    removeEventListener() {},
  };
  const shotDoc = {
    documentElement: docEl,
    body: { append() {}, classList: { add() {}, remove() {} } },
    styleSheets: [{ disabled: false, media: { mediaText: '' }, cssRules: [{ cssText: '.main.is-switching{animation:fade 180ms both}' }] }],
    createElement: makeEl,
    addEventListener() {},
    removeEventListener() {},
  };
  class FakeImage {
    set src(v) {
      capturedSvg = decodeURIComponent(String(v).replace(/^data:image\/svg\+xml;charset=utf-8,/, ''));
    }
    async decode() {}
  }
  const shotCtx = vm.createContext({
    window: shotWin,
    document: shotDoc,
    getComputedStyle: () => ({ colorScheme: 'dark', fontFamily: 'sans-serif', fontSize: '14px', fontWeight: '400', lineHeight: '20px', backgroundColor: '#000', getPropertyValue: () => '#f00' }),
    XMLSerializer: class { serializeToString() { return '<html/>'; } },
    Image: FakeImage,
    console, Math, Date, Map, Set, Array, Number, String, Boolean, URL, Promise, Blob, File,
    encodeURIComponent,
  });
  vm.runInContext(read('capture.js').toString(), shotCtx);
  const shotFiles = [];
  shotCtx.window.OCTO_CAPTURE.screenshot({ onError(m) { assert.fail(m); }, onFile(f) { shotFiles.push(f); } });
  const clickFn = listeners.get('click');
  assert.ok(clickFn, '截屏层应绑定 click 处理');
  await clickFn({ target: { closest: sel => (sel === '[data-cap]' ? { dataset: { cap: 'done' } } : null) } });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(shotFiles.length, 1);
  assert.equal(removedLeaving, true, '截图克隆应移除 .is-leaving 退场幽灵');
  assert.ok(appendedStyleText.includes(C.SNAPSHOT_FREEZE_CSS), 'snapshotStyle 末尾应禁用动画与过渡');
  assert.ok(appendedStyleText.includes(':root{--fx-aura-opacity:0.85;--ui-accent:#123456;}'), 'snapshotStyle 应保留根节点自定义属性');
  assert.match(capturedSvg, /<svg[^>]*data-theme="dark"[^>]*data-ui-custom="true"[^>]*data-fx-aura="aurora"/);

  // 3) canvas.js 同样在快照样式里冻结动画与移除 .is-leaving；app.js preserveTimeline 同步 <main> 属性
  const canvasSrc = read('canvas.js').toString();
  assert.match(canvasSrc, /animation: none !important; transition: none !important;/);
  assert.match(canvasSrc, /querySelectorAll\('\.is-leaving'\)/);
  const appSrc = read('app.js').toString();
  assert.match(appSrc, /if \(preserveTimeline\) \{[\s\S]*?syncAttrs\(main, next\.parentElement\);/);

  // 4) i18n 三语覆盖新增文件上传卡片与动态 MiB 提示
  const i18nCtx = vm.createContext({ window: {} });
  vm.runInContext(read('i18n.js').toString(), i18nCtx);
  const L = i18nCtx.window.OCTO_I18N;
  for (const [zh, en, ja] of [
    ['文件上传', 'File uploads', 'ファイルアップロード'],
    ['单文件上限', 'Max file size', 'ファイル上限'],
    ['请输入 1 到 1024 之间的整数', 'Enter an integer between 1 and 1024', '1 から 1024 の整数を入力してください'],
    ['单个附件不能超过 100 MiB', 'Each attachment must be 100 MiB or smaller', '添付ファイルは 1 件あたり 100 MiB までです'],
    ['单个附件不能超过 1 MiB', 'Each attachment must be 1 MiB or smaller', '添付ファイルは 1 件あたり 1 MiB までです'],
    ['录屏已达 100 MiB 上限，已自动停止', 'Recording reached the 100 MiB limit and stopped', '収録が 100 MiB の上限に達したため停止しました'],
    ['录屏超过 25 MiB，未添加，请缩短后重录', 'Recording exceeds 25 MiB and was not added. Record a shorter clip.', '収録が 25 MiB を超えたため追加されませんでした。短くして録り直してください'],
  ]) {
    assert.equal(L.tr(zh, 'en'), en, `en: ${zh}`);
    assert.equal(L.tr(zh, 'ja'), ja, `ja: ${zh}`);
  }
});

test('全局用户、多人群聊与按需授权：三语文案覆盖且 EN/JA 无中文残留', () => {
  const i18nCtx = vm.createContext({ window: {} });
  vm.runInContext(read('i18n.js').toString(), i18nCtx);
  const L = i18nCtx.window.OCTO_I18N;
  const samples = [
    ['用户', 'User', 'ユーザー'],
    ['开通账号', 'Create account', 'アカウント作成'],
    ['默认工具权限', 'Default tool permissions', '既定のツール権限'],
    ['全局工具权限', 'Global tool permissions', 'グローバルツール権限'],
    ['本项目权限', 'Project permissions', 'プロジェクト権限'],
    ['按需审批', 'Ask each time', '都度確認'],
    ['每次使用工具前发给你确认', 'Ask for your confirmation before each tool call', 'ツールを使用するたびに確認を求めます'],
    ['仅查看', 'Read only', '閲覧のみ'],
    ['自动放行查看类工具，修改/执行仍需审批', 'Auto-allow read tools; edits and execution still require approval', '閲覧系ツールを自動許可し、変更・実行は承認を求めます'],
    ['协作编辑', 'Collaborate', '共同編集'],
    ['放行日常读写工具，命令行等高危操作仍需审批', 'Allow everyday read/write tools; high-risk actions like Shell still require approval', '日常の読み書きツールを許可し、シェル等の高リスク操作は承認を求めます'],
    ['全部放行', 'Full access', 'すべて許可'],
    ['本项目所有工具与创建频道均直接放行', 'Allow all tools and channel creation in this project', 'このプロジェクトの全ツールとチャンネル作成を直接許可します'],
    ['所有工具与创建频道均直接放行', 'Allow all tools and channel creation across projects', 'すべてのツールとチャンネル作成を直接許可します'],
    ['自定义单项权限', 'Customize individual permissions', '個別権限をカスタマイズ'],
    ['自定义 · 已开 2 项', 'Custom · 2 enabled', 'カスタム · 2 件有効'],
    ['已开 3 项', '3 enabled', '3 件有効'],
    ['需审批', 'Ask', '要承認'],
    ['开启', 'On', 'オン'],
    ['其他单独放行的命令', 'Other individually allowed commands', 'その他の個別許可コマンド'],
    ['项目与其他授权', 'Project & other grants', 'プロジェクト・その他の権限'],
    ['我的授权', 'My grants', '自分の権限'],
    ['当前成员', 'Current members', '現在のメンバー'],
    ['添加成员', 'Add members', 'メンバーを追加'],
    ['暂无其他已有账号', 'No other existing accounts', '追加できる既存アカウントがありません'],
    ['+ 新建账号', '+ New account', '+ 新規アカウント'],
    ['+ 新建账号并添加', '+ Create account & add', '+ アカウントを作成して追加'],
    ['新建并添加', 'Create & add', '作成して追加'],
    ['← 返回成员列表', '← Back to members', '← メンバー一覧に戻る'],
    ['新建账号并添加到本频道', 'Create account & add to channel', 'アカウントを作成してこのチャンネルに追加'],
    ['（本项目权限）', ' (Project permissions)', '（このプロジェクトの権限）'],
    ['权限', 'Permissions', '権限'],
    ['保存权限', 'Save permissions', '権限を保存'],
    ['成员', 'Member', 'メンバー'],
    ['助手已静音（人工接管中）', 'Assistant muted (human takeover)', 'アシスタントはミュート中（手動対応中）'],
    ['有效期至', 'Expires', '有効期限'],
    ['尚无已获批的授权规则', 'No approved permission rules yet', '承認済みの権限ルールはまだありません'],
    ['机器人', 'Bot', 'ボット'],
    ['助手', 'Assistant', 'アシスタント'],
    ['已静音', 'Muted', 'ミュート中'],
    ['我', 'Me', '自分'],
    ['管理', 'Manage', '管理'],
    ['暂无成员', 'No members', 'メンバーはいません'],
    ['提及成员', 'Mention member', 'メンバーをメンション'],
    ['成员（2）', 'Members (2)', 'メンバー（2）'],
    ['所有人 (4)', 'All (4)', '全員 (4)'],
    ['申请创建项目', 'Request project creation', 'プロジェクト作成を申請'],
    ['申请创建频道', 'Request channel creation', 'チャンネル作成を申請'],
    ['所有者', 'Owner', 'オーナー'],
    ['审批授权', 'Approved', '承認済み'],
    ['仅所有者可管理用户', 'Only owners can manage users', 'ユーザー管理はオーナーのみ可能です'],
    ['仅所有者可管理项目', 'Only owners can manage projects', 'プロジェクト管理はオーナーのみ可能です'],
    ['已提交申请，等待所有者审批', 'Request submitted. Waiting for owner approval.', '申請を送信しました。オーナーの承認をお待ちください。'],
    ['等待所有者审批', 'Waiting for owner approval', 'オーナーの承認待ち'],
    ['仅这次', 'Once', '今回のみ'],
    ['允许该成员', 'Allow member', 'このメンバーを許可'],
    ['允许本频道', 'Allow channel', 'このチャンネルを許可'],
    ['3 条授权', '3 grants', '権限 3 件'],
    ['2 位成员', '2 members', 'メンバー 2 人'],
    ['2人', '2', '2人'],
    ['单人频道', 'Private channel', 'プライベートチャンネル'],
    ['多人频道（2人）', 'Shared channel (2)', '共有チャンネル（2人）'],
    ['Alice 申请创建项目权限', 'Alice requests permission to create projects', 'Alice がプロジェクト作成権限を申請しています'],
    ['Alice 申请创建频道权限', 'Alice requests permission to create channels', 'Alice がチャンネル作成権限を申請しています'],
    ['Alice 申请创建定时任务权限', 'Alice requests "Create schedules" permission', 'Alice が定期タスク作成権限を申請しています'],
    ['Alice 申请「定时任务」权限', 'Alice requests "Schedules" permission', 'Alice が「定期タスク」権限を申請しています'],
    ['Alice 申请「定时任务」只读权限', 'Alice requests read-only "Schedules" permission', 'Alice が「定期タスク」の読み取り専用権限を申請しています'],
    ['Alice 申请 shop 的 http.get 权限', 'Alice requests http.get permission on shop', 'Alice が shop の http.get 権限を申請しています'],
    ['全部', 'All', 'すべて'],
    ['产出物', 'Artifacts', '成果物'],
    ['界面', 'Interface', 'インターフェース'],
    ['画布', 'Canvas', 'キャンバス'],
    ['文件', 'Files', 'ファイル'],
    ['命令行', 'Shell', 'シェル'],
    ['浏览器', 'Browser', 'ブラウザー'],
    ['网络请求', 'Network', 'ネットワーク'],
  ];
  for (const [zh, en, ja] of samples) {
    assert.equal(L.tr(zh, 'en'), en, `en: ${zh}`);
    assert.equal(L.tr(zh, 'ja'), ja, `ja: ${zh}`);
    assert.doesNotMatch(L.tr(zh, 'en'), /[㐀-鿿]/, `en 中文残留: ${zh}`);
  }
  const usersSrc = read('pages/users.js').toString();
  const projectSrc = read('pages/project.js').toString();
  const appJsSrc = read('app.js').toString();
  const appCssSrc = read('app.css').toString();
  assert.doesNotMatch(usersSrc, /└/, 'pregrant toggle 不得使用树线前缀 └');
  assert.doesNotMatch(projectSrc, /└/, '频道设置成员区不得使用树线前缀 └');
  assert.doesNotMatch(usersSrc, /未授权|自选命令|特殊能力/, '方案 A 权限选择器不应包含旧词');
  assert.doesNotMatch(projectSrc, /当前已生效的本项目授权|新增 \/ 调整本项目预授权/, '成员项目权限页应为单一真源编辑器');
  assert.doesNotMatch(appJsSrc, /composer-mention|data-act="mention-bot"|'mention-bot':/, '固定 @机器人 按钮及动作应已移除');
  assert.doesNotMatch(appCssSrc, /composer-mention/, 'composer-mention 废弃样式应已清理');
});

test('消息撤回与重新编辑：三语文案、草稿撤回上下文隔离与 Copilot Dock 渲染', () => {
  const i18nCtx = vm.createContext({ window: {}, console });
  vm.runInContext(read('i18n.js').toString(), i18nCtx);
  const L = i18nCtx.window.OCTO_I18N;
  const cases = [
    ['撤回', 'Recall', '取り消す'],
    ['重新编辑', 'Re-edit', '再編集'],
    ['你撤回了一条消息', 'You recalled a message', 'メッセージを取り消しました'],
    ['撤回失败', 'Failed to recall message', '取り消しに失敗しました'],
    ['回复', 'Reply', '返信'],
    ['更多', 'More', 'その他'],
    ['复制', 'Copy', 'コピー'],
    ['已复制', 'Copied', 'コピーしました'],
    ['复制失败', 'Failed to copy', 'コピーに失敗しました'],
    ['取消回复', 'Cancel reply', '返信をキャンセル'],
    ['原消息已撤回', 'Original message recalled', '元のメッセージは取り消されました'],
    ['消息操作', 'Message actions', 'メッセージ操作'],
    ['消息更多操作', 'More message actions', 'その他のメッセージ操作'],
    ['[附件]', '[Attachment]', '[添付ファイル]'],
    ['Alice 撤回了一条消息', 'Alice recalled a message', 'Alice がメッセージを取り消しました'],
    ['你撤回了 Alice 的一条消息', 'You recalled a message from Alice', 'Alice のメッセージを取り消しました'],
    ['Admin 撤回了 Alice 的一条消息', 'Admin recalled a message from Alice', 'Admin が Alice のメッセージを取り消しました'],
  ];
  const uiSrc = read('ui.js').toString();
  for (const iconKey of ['reply:', 'copy:', 'recall:', 'more:']) {
    assert.ok(uiSrc.includes(iconKey), `ui.js 应定义图标 ${iconKey}`);
  }
  for (const [zh, en, ja] of cases) {
    assert.equal(L.tr(zh, 'en'), en, `en: ${zh}`);
    assert.equal(L.tr(zh, 'ja'), ja, `ja: ${zh}`);
    assert.doesNotMatch(L.tr(zh, 'en'), /[㐀-鿿]/, `en 中文残留: ${zh}`);
  }
  // UI 草稿撤回按钮（data-act="ui-version-discard"）保持 Discard / 破棄，消息撤回按钮译为 Recall / 取り消す
  for (const [lang, expectedMsg, expectedDraft] of [
    ['en', 'Recall', 'Discard'],
    ['ja', '取り消す', '破棄'],
  ]) {
    const msgNode = { nodeValue: '撤回', parentElement: { closest: sel => (sel === '[data-act="recall-msg"]' ? {} : null) } };
    const draftNode = { nodeValue: '撤回', parentElement: { closest: sel => (sel === '[data-act="ui-version-discard"]' ? {} : null) } };
    const nodes = [msgNode, draftNode];
    let idx = 0;
    const applyCtx = {
      window: {}, console,
      NodeFilter: { SHOW_TEXT: 4 },
      document: { createTreeWalker: () => ({ currentNode: null, nextNode() { this.currentNode = nodes[idx++]; return Boolean(this.currentNode); } }) },
    };
    vm.createContext(applyCtx);
    vm.runInContext(read('i18n.js').toString(), applyCtx);
    applyCtx.window.OCTO_I18N.apply({ querySelectorAll: () => [] }, lang);
    assert.equal(msgNode.nodeValue, expectedMsg);
    assert.equal(draftNode.nodeValue, expectedDraft);
  }

  // Copilot Dock 渲染 kind='recalled' 为 .notice.msg-recalled 且不含 translate="no"（允许 i18n 翻译），不渲染空白气泡
  const dockSrc = read('copilot.js').toString();
  assert.match(dockSrc, /const isRecalled = m\.kind === 'recalled'/);
  assert.match(dockSrc, /copilot-msg-row is-notice notice msg-recalled/);
});
