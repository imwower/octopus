import assert from 'node:assert/strict';
import test from 'node:test';
import type { Agent } from './address.ts';
import { buildAppIndex, buildSkillIndex, MAX_APP_INDEX_BYTES, MAX_SKILL_INDEX_BYTES, safeAppOptions } from './prompt-context.ts';
import { BUILTIN_DUTIES, systemPrompt } from './runner.ts';
import { openStore } from './store.ts';

const NOW = '2026-12-05T00:00:00.000Z';

function agent(role: Agent['role'], channel = 'ch1', project = 'p1', name: string = role): Agent {
  return { address: `${name}.${channel}.local`, name, channel, host: 'local', role, project };
}

test('safeAppOptions 采用默认拒绝 + 显式白名单，拦截未知敏感字段与凭据值', () => {
  const cleaned = safeAppOptions(
    {
      base_url: 'http://127.0.0.1:9000',
      repos: ['org/app', 'https://user:pass@evil.example/repo', 'org/docs'],
      allow_domains: ['example.com'],
      deny_domains: ['evil.local'],
      default_branch: 'main',
      timeout_sec: 30,
      max_kb: 1024,
      // 未在白名单的未知/敏感字段一律默认拒绝
      proxyAddress: 'http://10.0.0.1:8080',
      accessCode: '998877',
      api_key: 'plain-key',
      client_secret: 'super-secret',
      access_token: 'tok-123',
      password: 'pw',
      auth_header: 'X-Auth: 1',
      cookie: 'sid=abc',
      proxy: 'http://127.0.0.1:7890',
      custom_endpoint: 'http://internal.local',
      dry_run: true,
      // 白名单字段仍做值校验
      schema_url_field: 'not-a-url-but-declared-url',
    },
    {
      auth: { mode: 'optional', types: ['token'] },
      fields: [
        { name: 'base_url', label: '地址', type: 'url', required: true },
        { name: 'schema_url_field', label: '回调', type: 'url' },
        { name: 'repos', label: '仓库', type: 'list' },
      ],
    },
  );
  assert.deepEqual(cleaned, {
    repos: ['org/app', 'org/docs'],
    allow_domains: ['example.com'],
    deny_domains: ['evil.local'],
    default_branch: 'main',
    timeout_sec: 30,
    max_kb: 1024,
  });
  // 白名单字段里混入令牌/URL 值也会被过滤
  const filtered = safeAppOptions({
    default_branch: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    repos: ['sk-live-1234567890', 'https://internal.local/api?token=xyz', 'team/ok'],
  });
  assert.deepEqual(filtered, { repos: ['team/ok'] });
});

test('buildAppIndex 仅列出当前项目/频道已启用且实际可用的应用，包含自定义事件与安全选项，不泄露敏感信息与完整 schema', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.addChannel({ id: 'ch1', project: 'p1', name: '主频道', created_at: NOW });
  store.addChannel({ id: 'ch2', project: 'p1', name: '子频道', created_at: NOW });

  // 配置 fetch 的公开选项和敏感代理地址
  store.addApp({
    name: 'fetch', kind: 'builtin', connector: null, credential: null,
    config: { allow_domains: ['docs.example.com'], proxy: 'http://127.0.0.1:7890' },
    created_at: NOW, updated_at: NOW,
  });

  // 添加一个带公开选项、自定义事件和命令的 HTTP 连接器应用（启用且配置完整）
  store.addConnector({
    name: 'gitops', protocol: 'http', spec: 'http://127.0.0.1:8789/openapi.json',
    description: '代码仓库与 MR 自动化\n第二行详细说明不展开',
    version: '1.0.0',
    options_schema: {
      auth: { mode: 'optional', types: ['token'] },
      fields: [
        { name: 'base_url', label: '地址', type: 'url', required: true },
        { name: 'repos', label: '允许仓库', type: 'list' },
        { name: 'proxyAddress', label: '代理', type: 'text' },
        { name: 'accessCode', label: '访问码', type: 'text' },
      ],
      events: ['gitops.mr_opened', 'gitops.pipeline_failed'],
      event_defs: [
        { name: 'gitops.mr_opened', description: '新建合并请求' },
        { name: 'gitops.pipeline_failed', description: '流水线失败' },
      ],
    },
    created_at: NOW, updated_at: NOW, read_at: NOW,
  });
  store.putConnectorCmd({
    name: 'gitops.list_mrs', connector: 'gitops', description: '列出 MR',
    input_schema: { type: 'object', properties: { secret_schema_marker_xyz: { type: 'string' } } },
    op: 'GET /mrs', read_only: true, supported: true,
  });
  store.putConnectorCmd({
    name: 'gitops.merge_mr', connector: 'gitops', description: '合并 MR',
    input_schema: { type: 'object', properties: { mr_id: { type: 'number' } } },
    op: 'POST /mrs/merge', read_only: false, supported: true,
  });
  store.putConnectorCmd({
    name: 'gitops.disabled_cmd', connector: 'gitops', description: '未启用命令',
    input_schema: { type: 'object', properties: {} },
    op: 'DELETE /mrs', read_only: false, supported: true,
  });
  store.addApp({
    name: 'my_git', kind: 'connector', connector: 'gitops', credential: null,
    config: {
      base_url: 'http://127.0.0.1:8789',
      repos: ['team/octopus', 'team/web'],
      proxyAddress: '10.0.0.9:3128',
      accessCode: 'secret-code-42',
    },
    created_at: NOW, updated_at: NOW,
  });
  store.setAppCmds('my_git', [
    { cmd: 'gitops.list_mrs', enabled: true },
    { cmd: 'gitops.merge_mr', enabled: true },
    { cmd: 'gitops.disabled_cmd', enabled: false },
  ]);

  // 添加一个被禁用的应用和一个项目级禁用的应用
  store.addConnector({
    name: 'secret_crm', protocol: 'http', spec: 'http://127.0.0.1:9999/spec',
    description: '已停用的 CRM', version: '1.0.0',
    options_schema: { auth: { mode: 'none' }, fields: [] },
    created_at: NOW, updated_at: NOW, read_at: NOW,
  });
  store.putConnectorCmd({
    name: 'secret_crm.ping', connector: 'secret_crm', description: 'ping',
    input_schema: { type: 'object', properties: {} }, op: 'GET /ping', read_only: true, supported: true,
  });
  store.addApp({
    name: 'crm_disabled', kind: 'connector', connector: 'secret_crm', credential: null,
    config: {}, created_at: NOW, updated_at: NOW,
  });
  store.setAppCmds('crm_disabled', [{ cmd: 'secret_crm.ping', enabled: true }]);
  store.updateApp('crm_disabled', { enabled: false });
  store.addApp({
    name: 'crm_proj_off', kind: 'connector', connector: 'secret_crm', credential: null,
    config: {}, created_at: NOW, updated_at: NOW,
  });
  store.setAppCmds('crm_proj_off', [{ cmd: 'secret_crm.ping', enabled: true }]);

  store.setProjectApps('p1', ['daemon', 'artifact', 'ui', 'browser', 'fetch', 'my_git', 'crm_disabled', 'crm_proj_off']);
  store.setDisabledApps('p1', ['crm_proj_off', 'ui']);
  // ch2 频道单独禁用 browser
  store.setChannelApps('ch2', { browser: false });

  const mainIndex = buildAppIndex(store, agent('main', 'ch1'), { hasReadyBrowser: () => true, hasAppCmds: () => false });
  // 包含已启用内置应用和自定义应用
  assert.match(mainIndex, /daemon：.*channel\.members.*project\.members/);
  assert.match(mainIndex, /artifact：/);
  assert.match(mainIndex, /browser：/);
  assert.match(mainIndex, /fetch：.*allow_domains=docs\.example\.com/);
  assert.match(mainIndex, /my_git：说明="代码仓库与 MR 自动化"/);
  assert.match(mainIndex, /gitops\.\*（2 条：gitops\.list_mrs、gitops\.merge_mr；host="my_git"）/);
  assert.match(mainIndex, /配置：repos=team\/octopus, team\/web/);
  assert.match(mainIndex, /事件：gitops\.mr_opened（新建合并请求）、gitops\.pipeline_failed（流水线失败）/);
  assert.match(mainIndex, /discover.*describe.*execute/);

  // 禁用应用不展开命令与配置，仅在单行摘要里呈现名称与禁用原因
  assert.ok(!mainIndex.includes('- crm_disabled：'));
  assert.ok(!mainIndex.includes('- crm_proj_off：'));
  assert.ok(!mainIndex.includes('- ui：'));
  assert.ok(!mainIndex.includes('secret_crm.ping'));
  const disabledLines = mainIndex.split('\n').filter(l => l.startsWith('已安装但未启用的应用'));
  assert.equal(disabledLines.length, 1);
  assert.match(disabledLines[0], /crm_disabled（全局已禁用）/);
  assert.match(disabledLines[0], /crm_proj_off（当前项目未开启）/);
  assert.match(disabledLines[0], /ui（当前项目未开启）/);
  assert.ok(!mainIndex.includes('gitops.disabled_cmd'));
  assert.ok(!mainIndex.includes('proxyAddress'));
  assert.ok(!mainIndex.includes('10.0.0.9'));
  assert.ok(!mainIndex.includes('accessCode'));
  assert.ok(!mainIndex.includes('secret-code-42'));
  assert.ok(!mainIndex.includes('127.0.0.1:8789'));
  assert.ok(!mainIndex.includes('127.0.0.1:7890'));
  assert.ok(!mainIndex.includes('secret_schema_marker_xyz'));

  // 频道级禁用生效：ch2 的 browser 不在已启用列表，出现在单行禁用摘要
  const ch2Index = buildAppIndex(store, agent('main', 'ch2'), { hasReadyBrowser: () => true });
  assert.ok(!ch2Index.includes('- browser：'));
  assert.match(ch2Index, /已安装但未启用的应用.*browser（当前项目未开启）/);
  assert.match(ch2Index, /my_git：/);

  // worker 按 grants 和 targets 收窄可见应用
  store.addAgent({
    address: 'w1.ch1.local', channel: 'ch1', role: 'worker', session_id: 's1', model: null,
    grants: ['fs', 'gitops'], targets: ['app:my_git'], failures: 0, retries: 0, paused_report: null,
    created_at: NOW, stopped_at: null, sweep_failed_at: null,
  });
  const workerIndex = buildAppIndex(store, agent('worker', 'ch1', 'p1', 'w1'), { hasReadyBrowser: () => true });
  assert.match(workerIndex, /- fs：.*fs\.\*/);
  assert.ok(!workerIndex.includes('shell.*'));
  assert.ok(!workerIndex.includes('- browser：'));
  assert.ok(!workerIndex.includes('- fetch：'));
  assert.match(workerIndex, /my_git：/);

  // 未授予 target 的 worker 看不到 my_git
  store.addAgent({
    address: 'w2.ch1.local', channel: 'ch1', role: 'worker', session_id: 's2', model: null,
    grants: ['fs', 'gitops'], targets: [], failures: 0, retries: 0, paused_report: null,
    created_at: NOW, stopped_at: null, sweep_failed_at: null,
  });
  const workerNoTarget = buildAppIndex(store, agent('worker', 'ch1', 'p1', 'w2'), { hasReadyBrowser: () => true });
  assert.ok(!workerNoTarget.includes('my_git'));
});

test('buildAppIndex 复用执行层可用性校验：全局关闭 fetch.page、浏览器未就绪或连接器缺失必填配置时不再列为可用', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.addChannel({ id: 'ch1', project: 'p1', name: '主频道', created_at: NOW });
  store.addAgent({
    address: 'w1.ch1.local', channel: 'ch1', role: 'worker', session_id: 's1', model: null,
    grants: ['*'], targets: ['*'], failures: 0, retries: 0, paused_report: null,
    created_at: NOW, stopped_at: null, sweep_failed_at: null,
  });

  // 全局关闭 fetch.page，保留 fetch.get
  store.setAppCmds('fetch', [
    { cmd: 'fetch.get', enabled: true },
    { cmd: 'fetch.page', enabled: false },
  ]);

  // 连接器缺失必填配置字段 base_url / org_id
  store.addConnector({
    name: 'crm', protocol: 'http', spec: 'http://127.0.0.1:9001/openapi.json',
    description: 'CRM 连接器', version: '1.0.0',
    options_schema: {
      auth: { mode: 'none' },
      fields: [
        { name: 'base_url', label: '地址', type: 'url', required: true },
        { name: 'org_id', label: '组织', type: 'text', required: true },
      ],
    },
    created_at: NOW, updated_at: NOW, read_at: NOW,
  });
  store.putConnectorCmd({
    name: 'crm.list', connector: 'crm', description: '列出客户',
    input_schema: { type: 'object', properties: {} }, op: 'GET /list', read_only: true, supported: true,
  });
  store.addApp({
    name: 'crm_incomplete', kind: 'connector', connector: 'crm', credential: null,
    config: { base_url: 'http://127.0.0.1:9001' }, // 缺少必填 org_id
    created_at: NOW, updated_at: NOW,
  });
  store.setAppCmds('crm_incomplete', [{ cmd: 'crm.list', enabled: true }]);

  // 连接器配置完整但没有启用任何命令
  store.addApp({
    name: 'crm_no_cmds', kind: 'connector', connector: 'crm', credential: null,
    config: { base_url: 'http://127.0.0.1:9001', org_id: 'acme' },
    created_at: NOW, updated_at: NOW,
  });
  store.setAppCmds('crm_no_cmds', [{ cmd: 'crm.list', enabled: false }]);

  store.setProjectApps('p1', ['daemon', 'artifact', 'browser', 'fetch', 'crm_incomplete', 'crm_no_cmds']);

  const workerIndex = buildAppIndex(store, agent('worker', 'ch1', 'p1', 'w1'), { hasReadyBrowser: () => false });
  assert.match(workerIndex, /fetch：网页与接口只读抓取（fetch\.get）/);
  assert.ok(!workerIndex.includes('fetch.page'));
  assert.ok(!workerIndex.includes('- browser：'));
  assert.ok(!workerIndex.includes('crm_incomplete'));
  assert.ok(!workerIndex.includes('crm_no_cmds'));

  // 全部 fetch 命令都关闭后，不再列出 fetch
  store.setAppCmds('fetch', [
    { cmd: 'fetch.get', enabled: false },
    { cmd: 'fetch.page', enabled: false },
  ]);
  const noFetchIndex = buildAppIndex(store, agent('worker', 'ch1', 'p1', 'w1'), { hasReadyBrowser: () => false });
  assert.ok(!noFetchIndex.includes('- fetch：'));
});

test('buildAppIndex 严格限制超长 operationId 与总 UTF-8 字节预算（<= 8 KiB）', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.addChannel({ id: 'ch1', project: 'p1', name: '主频道', created_at: NOW });

  const appNames = ['daemon', 'artifact'];
  const giantOp = `mega.${'very_long_operation_id_segment_'.repeat(20)}`;
  for (let i = 0; i < 45; i++) {
    const conn = `appconn_${i}`;
    const appName = `svc_${String(i).padStart(2, '0')}`;
    appNames.push(appName);
    store.addConnector({
      name: conn, protocol: 'http', spec: `http://127.0.0.1:${9100 + i}/openapi.json`,
      description: `超长应用描述_${i}_${'这是一段非常长用于测试截断与总预算上限的中文说明文字'.repeat(5)}`,
      version: '1.0.0',
      options_schema: {
        auth: { mode: 'none' },
        fields: [{ name: 'base_url', label: '地址', type: 'url', required: true }],
        events: [`${conn}.ev1`, `${conn}.ev2`, `${conn}.ev3`, `${conn}.ev4`, `${conn}.ev5`, `${conn}.ev6`],
        event_defs: [
          { name: `${conn}.ev1`, description: '很长的事件说明'.repeat(10) },
          { name: `${conn}.ev2`, description: '事件二说明' },
        ],
      },
      created_at: NOW, updated_at: NOW, read_at: NOW,
    });
    const cmdName = i === 0 ? giantOp : `${conn}.run`;
    store.putConnectorCmd({
      name: cmdName, connector: conn, description: '执行',
      input_schema: { type: 'object', properties: {} }, op: 'POST /run', read_only: false, supported: true,
    });
    store.addApp({
      name: appName, kind: 'connector', connector: conn, credential: null,
      config: { base_url: `http://127.0.0.1:${9100 + i}` },
      created_at: NOW, updated_at: NOW,
    });
    store.setAppCmds(appName, [{ cmd: cmdName, enabled: true }]);
  }
  store.setProjectApps('p1', appNames);

  const index = buildAppIndex(store, agent('main', 'ch1'));
  assert.ok(Buffer.byteLength(index, 'utf8') <= MAX_APP_INDEX_BYTES, `index bytes ${Buffer.byteLength(index, 'utf8')} > ${MAX_APP_INDEX_BYTES}`);
  assert.ok(!index.includes(giantOp));
  assert.match(index, /另有 \d+ 个已启用应用未展开，请用 discover 查询/);
});

test('双角色系统提示包含各自关键引导且可注入动态应用索引', () => {
  const mainPrompt = systemPrompt(agent('main'), BUILTIN_DUTIES.main.join('\n'), 'APP_INDEX_SAMPLE');
  const workerPrompt = systemPrompt(agent('worker', 'ch1', 'p1', 'w1'), BUILTIN_DUTIES.worker.join('\n'), 'APP_INDEX_SAMPLE');

  assert.match(mainPrompt, /channel\.dialogue/);
  assert.match(mainPrompt, /project\.members/);
  assert.match(mainPrompt, /channel\.members/);
  assert.match(mainPrompt, /应用索引/);
  assert.match(mainPrompt, /自定义事件/);
  assert.match(mainPrompt, /schedule\.\*/);
  assert.match(mainPrompt, /APP_INDEX_SAMPLE/);

  assert.match(workerPrompt, /discover.*describe.*execute/);
  assert.match(workerPrompt, /git push/);
  assert.match(workerPrompt, /artifact\.save/);
  assert.match(workerPrompt, /APP_INDEX_SAMPLE/);
});

test('buildAppIndex 不泄露其他项目已禁用的应用，且全局禁用内置能力应用仅输出单行摘要', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.addChannel({ id: 'ch1', project: 'p1', name: '主频道', created_at: NOW });
  store.addProject({ id: 'p2', name: '其他项目', kind: 'user', auto_run: false, created_at: NOW });

  store.addConnector({
    name: 'other_crm', protocol: 'http', spec: 'http://127.0.0.1:9998/spec',
    description: '其他项目私密 CRM', version: '1.0.0',
    options_schema: { auth: { mode: 'none' }, fields: [] },
    created_at: NOW, updated_at: NOW, read_at: NOW,
  });
  store.addApp({
    name: 'other_secret_app', kind: 'connector', connector: 'other_crm', credential: null,
    config: {}, enabled: false, created_at: NOW, updated_at: NOW,
  });
  store.setProjectApps('p2', ['other_secret_app']);

  // 全局禁用内置能力应用 browser 与 shell
  store.addApp({ name: 'browser', kind: 'builtin', connector: null, credential: null, config: {}, enabled: false, created_at: NOW, updated_at: NOW });
  store.addApp({ name: 'shell', kind: 'builtin', connector: null, credential: null, config: {}, enabled: false, created_at: NOW, updated_at: NOW });

  const idx = buildAppIndex(store, agent('main', 'ch1'), { hasReadyBrowser: () => true });
  assert.ok(!idx.includes('other_secret_app'));
  assert.ok(!idx.includes('- browser：'));
  assert.ok(!idx.includes('- shell：'));
  const disabledLines = idx.split('\n').filter(l => l.startsWith('已安装但未启用的应用'));
  assert.equal(disabledLines.length, 1);
  assert.match(disabledLines[0], /browser（全局已禁用）/);
  assert.match(disabledLines[0], /shell（全局已禁用）/);
});

test('buildSkillIndex 只注入当前项目已启用技能摘要，遵守 4KiB 预算并嵌入 systemPrompt', () => {
  const store = openStore(':memory:');
  store.addProject({ id: 'p1', name: '项目一', kind: 'user', auto_run: false, created_at: NOW });
  store.addProject({ id: 'p2', name: '项目二', kind: 'user', auto_run: false, created_at: NOW });
  assert.equal(buildSkillIndex(store, 'p1'), '');

  const s1 = store.createSkill({
    slug: 'code-style', name: '代码规范', description: '统一代码风格与测试要求', body: 'SECRET_BODY_DO_NOT_INJECT',
    actor: 'admin',
  });
  const s2 = store.createSkill({
    slug: 'other-only', name: '其他项目技能', description: '不应泄漏给 p1', body: 'BODY_2',
    actor: 'admin',
  });
  store.setProjectSkill('p1', s1.id, true, 'admin');
  store.setProjectSkill('p2', s2.id, true, 'admin');

  const idx = buildSkillIndex(store, 'p1');
  assert.match(idx, /当前项目（p1）已启用技能索引/);
  assert.match(idx, /代码规范（标识：code-style，v1）：统一代码风格与测试要求/);
  assert.match(idx, /skill\.read\(\{ id: "<标识>" \}\)/);
  assert.ok(!idx.includes('SECRET_BODY_DO_NOT_INJECT'), '索引不得直接内联技能正文');
  assert.ok(!idx.includes('other-only'), '不得泄漏其他项目技能');

  const prompt = systemPrompt(agent('main', 'ch1', 'p1'), '项目职责', '', false, idx);
  assert.ok(prompt.includes('代码规范（标识：code-style，v1）'));

  for (let i = 0; i < 60; i++) {
    const sk = store.createSkill({
      slug: `bulk-skill-${String(i).padStart(2, '0')}`,
      name: `批量技能 ${i}`,
      description: '用于验证技能索引 4KiB 预算截断的较长描述文本'.repeat(4),
      body: 'body',
      actor: 'admin',
    });
    store.setProjectSkill('p1', sk.id, true, 'admin');
  }
  const bigIdx = buildSkillIndex(store, 'p1');
  assert.ok(Buffer.byteLength(bigIdx, 'utf8') <= MAX_SKILL_INDEX_BYTES, '索引总字节不得超过 4KiB 预算');
  assert.match(bigIdx, /另有 \d+ 个已启用技能未展开/);
});

test('buildAppIndex 优先展示自定义应用说明，留空时回退连接器默认说明', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.addChannel({ id: 'ch1', project: 'p1', name: '主频道', created_at: NOW });

  store.addConnector({
    name: 'git', protocol: 'http', spec: 'http://127.0.0.1:9997/git',
    description: '在工作区操作 Git 仓库', version: '1.0.0',
    options_schema: { auth: { mode: 'none' }, fields: [] },
    created_at: NOW, updated_at: NOW, read_at: NOW,
  });
  store.addCredential({
    id: 'crd_peer_tok', name: 'peer-tok', type: 'token', fields: {}, version: 1, has_secret: true, header_names: [],
    status: 'ok', created_at: NOW, updated_at: NOW, last_used_at: null,
    refresh_status: null, refresh_error: null, token_expires_at: null, refreshed_at: null,
  });
  store.putConnectorCmd({
    name: 'git.status', connector: 'git', description: '查看状态',
    input_schema: { type: 'object', properties: {} },
    op: 'GET /status', read_only: true, supported: true,
  });
  store.addApp({
    name: 'git_frontend', kind: 'connector', connector: 'git', credential: null,
    description: '管理平台前端主仓\n补充第二行', config: {}, enabled: true, created_at: NOW, updated_at: NOW,
  });
  store.setAppCmds('git_frontend', [{ cmd: 'git.status', enabled: true }]);
  store.addApp({
    name: 'git_plain', kind: 'connector', connector: 'git', credential: null,
    description: '   ', config: {}, enabled: true, created_at: NOW, updated_at: NOW,
  });
  store.setAppCmds('git_plain', [{ cmd: 'git.status', enabled: true }]);
  store.addApp({
    name: 'peer_edge', kind: 'connector', connector: 'peer', credential: 'crd_peer_tok',
    description: '华东边缘执行节点\n第二行不展开', config: { endpoints: ['http://127.0.0.1:4100'] }, enabled: true, created_at: NOW, updated_at: NOW,
  });
  store.setAppCmds('peer_edge', [{ cmd: 'peer.delegate', enabled: true }]);
  store.addApp({
    name: 'peer_plain', kind: 'connector', connector: 'peer', credential: 'crd_peer_tok',
    description: '', config: { endpoints: ['http://127.0.0.1:4101'] }, enabled: true, created_at: NOW, updated_at: NOW,
  });
  store.setAppCmds('peer_plain', [{ cmd: 'peer.delegate', enabled: true }]);
  store.setProjectApps('p1', ['git_frontend', 'git_plain', 'peer_edge', 'peer_plain']);

  const idx = buildAppIndex(store, agent('main', 'ch1'), { hasReadyBrowser: () => true });
  assert.match(idx, /- git_frontend：说明="管理平台前端主仓"；命令：git\.\*（1 条：git\.status；host="git_frontend"）/);
  assert.ok(!idx.includes('补充第二行'));
  assert.match(idx, /- git_plain：说明="在工作区操作 Git 仓库"；命令：git\.\*（1 条：git\.status；host="git_plain"）/);
  assert.match(idx, /- peer_edge：说明="华东边缘执行节点"；命令：peer\.delegate（host="peer_edge"）/);
  assert.match(idx, /- peer_plain：说明="对等节点"；命令：peer\.delegate（host="peer_plain"）/);
  assert.ok(!idx.includes('第二行不展开'));
});

test('buildAppIndex 清洗自定义与连接器默认说明中的 URL、凭据/令牌、控制字符与 Markdown 标题前缀', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.addChannel({ id: 'ch1', project: 'p1', name: '主频道', created_at: NOW });

  store.addConnector({
    name: 'unsafe_conn', protocol: 'http', spec: 'http://127.0.0.1:9996/spec',
    description: '### \x1b[31m默认说明\x1b[0m ssh://deploy@git.example/repo api_key=secret-conn-key\x07\n第二行忽略',
    version: '1.0.0',
    options_schema: { auth: { mode: 'none' }, fields: [] },
    created_at: NOW, updated_at: NOW, read_at: NOW,
  });
  store.putConnectorCmd({
    name: 'unsafe_conn.ping', connector: 'unsafe_conn', description: '检查',
    input_schema: { type: 'object', properties: {} },
    op: 'GET /ping', read_only: true, supported: true,
  });
  store.addApp({
    name: 'app_custom_dirty', kind: 'connector', connector: 'unsafe_conn', credential: null,
    description: '## CRM https://internal.corp/api?tok=1 git@git.internal:team/app.git Bearer eyJsecretToken sk-live-999\x00\x07\n第二行',
    config: {}, enabled: true, created_at: NOW, updated_at: NOW,
  });
  store.setAppCmds('app_custom_dirty', [{ cmd: 'unsafe_conn.ping', enabled: true }]);
  store.addApp({
    name: 'app_default_dirty', kind: 'connector', connector: 'unsafe_conn', credential: null,
    description: '\x00\x07   ',
    config: {}, enabled: true, created_at: NOW, updated_at: NOW,
  });
  store.setAppCmds('app_default_dirty', [{ cmd: 'unsafe_conn.ping', enabled: true }]);
  store.setProjectApps('p1', ['app_custom_dirty', 'app_default_dirty']);

  const idx = buildAppIndex(store, agent('main', 'ch1'), { hasReadyBrowser: () => true });
  for (const leaked of [
    'https://internal.corp',
    'git@git.internal',
    'ssh://deploy@git.example',
    'eyJsecretToken',
    'sk-live-999',
    'secret-conn-key',
    '\x00',
    '\x07',
    '\x1b[31m',
    '第二行',
  ]) {
    assert.ok(!idx.includes(leaked), `buildAppIndex 不得泄露 ${JSON.stringify(leaked)}：\n${idx}`);
  }
  assert.match(idx, /- app_custom_dirty：说明="CRM \[REDACTED\] \[REDACTED\] Bearer \[REDACTED\] \[REDACTED\]"；命令：/);
  assert.match(idx, /- app_default_dirty：说明="默认说明 \[REDACTED\] api_key=\[REDACTED\]"；命令：/);
});
