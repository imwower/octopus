import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CmdError, createCatalog } from '@octopus/catalog';
import { roleOf, userCaller } from './address.ts';
import { FORBIDDEN_GRANT_WILDCARD_APPS, MEMBER_DIRECT_CMDS } from './approval.ts';
import type { DaemonCmd } from './index.ts';
import { createMailbox } from './mailbox.ts';
import { READ_ONLY } from './runner.ts';
import {
  MAX_SKILL_BYTES,
  SKILL_READ_MAX_CHARS,
  SKILL_READ_MAX_JSON_CHARS,
  normalizeSkillSlug,
  parseSkillMarkdown,
  registerSkillCmds,
  scanHostSkills,
} from './skills.ts';
import { MAX_SKILL_REVISIONS, openStore } from './store.ts';

const NOW = '2026-12-28T00:00:00.000Z';

function setupEnv(options: Parameters<typeof registerSkillCmds>[2] = {}) {
  const store = openStore(':memory:');
  store.addUser({ id: 'u_alice', account: 'alice', display_name: 'Alice', role: 'member', password_hash: null, status: 'active', external_ids: {}, created_at: NOW, updated_at: NOW });
  store.addUser({ id: 'u_bob', account: 'bob', display_name: 'Bob', role: 'member', password_hash: null, status: 'active', external_ids: {}, created_at: NOW, updated_at: NOW });
  store.addProject({ id: 'p1', name: 'Alpha', kind: 'user', auto_run: false, created_at: NOW });
  store.addProject({ id: 'p2', name: 'Beta', kind: 'user', auto_run: false, created_at: NOW });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'default', created_at: NOW });
  store.addChannel({ id: 'ch2', project: 'p2', name: 'default', created_at: NOW });
  store.addChannelMember('ch1', 'u_alice', 'admin', NOW);

  const catalog = createCatalog();
  const specs = new Map<string, DaemonCmd<any>>();
  const events: string[] = [];

  registerSkillCmds(cmd => {
    specs.set(cmd.name, cmd);
    catalog.register(cmd);
  }, store, {
    emitSkillsUpdated: () => events.push('skills.updated'),
    emitProjectSkillsUpdated: project => events.push(`project.skills_updated:${project}`),
    ...options,
  });

  const call = async <T = any>(name: string, args: Record<string, unknown>, caller = userCaller('admin')): Promise<T> => {
    const meta = specs.get(name);
    assert.ok(meta, `command not registered: ${name}`);
    const role = roleOf(caller);
    if (!role || !meta.roles.includes(role)) {
      throw new CmdError('FORBIDDEN', `role ${role ?? 'unknown'} not allowed for ${name}`);
    }
    if (meta.ownerOnly && !store.isOwner(caller)) {
      throw new CmdError('FORBIDDEN', `owner only: ${name}`);
    }
    const res = await catalog.execute({ name, arguments: args }, caller);
    if ('error' in res) throw new CmdError(res.error.code, res.error.message);
    return res.result as T;
  };

  return { store, catalog, specs, events, call };
}

test('normalizeSkillSlug 与 parseSkillMarkdown 正确解析 YAML frontmatter 与回退描述', () => {
  assert.equal(normalizeSkillSlug('  UI_Skills / 规范!  '), 'ui-skills');
  assert.equal(normalizeSkillSlug('---My__Skill--2---'), 'my-skill-2');

  const parsed = parseSkillMarkdown([
    '---',
    'name: "Octopus UI"',
    'description: >-',
    '  Web UI guidelines',
    '  and token rules.',
    '---',
    '',
    '# Title',
    'Body text here.',
  ].join('\n'));
  assert.equal(parsed.name, 'Octopus UI');
  assert.equal(parsed.description, 'Web UI guidelines and token rules.');
  assert.equal(parsed.body, '# Title\nBody text here.');

  const plain = parseSkillMarkdown('# Heading\n\nPlain body');
  assert.equal(plain.name, undefined);
  assert.equal(plain.description, undefined);
  assert.equal(plain.body, '# Heading\n\nPlain body');
});

test('技能存储 CRUD、修订切换、超 50 裁剪保留当前生效版本及删除级联', () => {
  const store = openStore(':memory:');
  store.addProject({ id: 'p1', name: 'P1', kind: 'user', auto_run: false, created_at: NOW });

  const v0 = store.configVersion;
  const created = store.createSkill({
    slug: 'code-review',
    name: '代码评审',
    description: 'P0/P1 检查',
    body: '# v1 body',
    note: '初始创建',
    actor: 'admin',
  });
  assert.equal(created.active_revision, 1);
  assert.equal(created.revisions.length, 1);
  assert.equal(created.revisions[0].updated_by, 'admin');
  assert.ok(store.configVersion > v0);

  const updated = store.updateSkill(created.id, {
    body: '# v2 body',
    note: '补充边界条件',
    actor: 'owner2',
  });
  assert.ok(updated);
  assert.equal(updated.active_revision, 2);
  assert.equal(updated.body, '# v2 body');
  assert.equal(updated.revisions.length, 2);

  // 切回 v1 后连续更新超过 MAX_SKILL_REVISIONS，确认总数 <= 50 且历史裁剪保留最新 + 当前生效版本
  const backToV1 = store.activateSkillRevision(created.id, 1, 'admin');
  assert.equal(backToV1.status, 'ok');
  if (backToV1.status === 'ok') {
    assert.equal(backToV1.skill.active_revision, 1);
    assert.equal(backToV1.skill.body, '# v1 body');
  }

  for (let i = 0; i < MAX_SKILL_REVISIONS + 5; i++) {
    store.updateSkill(created.id, { body: `# body ${i}`, actor: 'admin' });
  }
  const latest = store.getSkill(created.id)!;
  assert.equal(latest.revisions.length, MAX_SKILL_REVISIONS);
  assert.ok(latest.revisions.some(r => r.revision === latest.active_revision));

  // 切到最老保留版本，确认激活生效
  const oldestKept = latest.revisions.at(-1)!.revision;
  const switched = store.activateSkillRevision(created.id, oldestKept, 'admin');
  assert.equal(switched.status, 'ok');
  const afterSwitch = store.getSkill(created.id)!;
  assert.equal(afterSwitch.active_revision, oldestKept);

  // 启用到项目并删除技能，确认项目关联级联清理
  const enabled = store.setProjectSkill('p1', created.id, true, 'admin');
  assert.equal(enabled.status, 'ok');
  assert.equal(store.listProjectSkills('p1', { enabledOnly: true }).length, 1);

  const del = store.deleteSkill(created.id);
  assert.deepEqual(del, { deleted: true, affected_projects: ['p1'] });
  assert.equal(store.getSkill(created.id), undefined);
  assert.equal(store.listProjectSkills('p1', { enabledOnly: true }).length, 0);
});

test('宿主机安全扫描与导入严格遵守白名单、禁止目录、软链逃逸、大小上限与 NUL 拦截', async t => {
  const root = await mkdtemp(join(tmpdir(), 'octopus-skills-scan-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  const home = join(root, 'home');
  const claudeRoot = join(home, '.claude', 'skills');
  const codexRoot = join(home, '.codex', 'skills');
  const agentsRoot = join(home, '.agents', 'skills');
  const secretsDir = join(home, '.config', 'skill-secrets');
  const octopusDir = join(home, '.octopus');
  const outsideDir = join(root, 'outside-skill');
  const outsideFileDir = join(root, 'outside-file');
  const sharedApproved = join(agentsRoot, 'shared-skill');

  await mkdir(join(claudeRoot, 'alpha-guide'), { recursive: true });
  await mkdir(join(claudeRoot, '.hidden-skill'), { recursive: true });
  await mkdir(join(claudeRoot, 'oversize-skill'), { recursive: true });
  await mkdir(join(claudeRoot, 'binary-skill'), { recursive: true });
  await mkdir(join(claudeRoot, 'escape-file'), { recursive: true });
  await mkdir(join(claudeRoot, 'secret-pem'), { recursive: true });
  await mkdir(join(claudeRoot, 'secret-openai'), { recursive: true });
  await mkdir(join(claudeRoot, 'secret-ghp'), { recursive: true });
  await mkdir(join(claudeRoot, 'secret-aws'), { recursive: true });
  await mkdir(join(claudeRoot, 'secret-slack'), { recursive: true });
  await mkdir(join(claudeRoot, 'secret-bearer'), { recursive: true });
  await mkdir(codexRoot, { recursive: true });
  await mkdir(sharedApproved, { recursive: true });
  await mkdir(secretsDir, { recursive: true });
  await mkdir(octopusDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await mkdir(outsideFileDir, { recursive: true });

  await writeFile(
    join(claudeRoot, 'alpha-guide', 'SKILL.md'),
    '---\nname: Alpha Guide\ndescription: First guide\n---\n\n# Alpha\nUse clean code.\nAuthorization: Bearer $TOKEN\nAuthorization: Bearer your-access-token-here',
  );
  await writeFile(join(claudeRoot, '.hidden-skill', 'SKILL.md'), '# Hidden');
  await writeFile(join(claudeRoot, 'oversize-skill', 'SKILL.md'), 'x'.repeat(MAX_SKILL_BYTES + 16));
  await writeFile(join(claudeRoot, 'binary-skill', 'SKILL.md'), 'bad\0binary');

  // 指向敏感目录及白名单 4 个根目录之外的目录/文件软链必须拦截
  await writeFile(join(secretsDir, 'SKILL.md'), '# Secret Token');
  await symlink(secretsDir, join(claudeRoot, 'escape-secrets'));
  await writeFile(join(octopusDir, 'SKILL.md'), '# State Leak');
  await symlink(octopusDir, join(claudeRoot, 'escape-octopus'));
  await writeFile(join(outsideDir, 'SKILL.md'), '# Outside Root');
  await symlink(outsideDir, join(claudeRoot, 'escape-outside'));
  await writeFile(join(outsideFileDir, 'SKILL.md'), '# Outside File');
  await symlink(join(outsideFileDir, 'SKILL.md'), join(claudeRoot, 'escape-file', 'SKILL.md'));

  // 含常见密钥/私钥特征的技能文件必须在扫描与导入时拦截且不得回显密钥明文
  const mockSecrets = [
    ['secret-pem', '-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKEKEY\n-----END RSA PRIVATE KEY-----'],
    ['secret-openai', 'Use key sk-test1234567890abcdef123456'],
    ['secret-ghp', 'Token: ghp_1234567890abcdefghij123456'],
    ['secret-aws', 'AWS key AKIAIOSFODNN7EXAMPLE here'],
    ['secret-slack', 'Slack xoxb-123456789012-abcdefghij'],
    ['secret-bearer', 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig123456'],
  ] as const;
  for (const [slug, content] of mockSecrets) {
    await writeFile(join(claudeRoot, slug, 'SKILL.md'), `# ${slug}\n${content}`);
  }

  // 跨 4 个白名单根目录的合法软链允许扫描，并按实路径去重
  await writeFile(join(sharedApproved, 'SKILL.md'), '# Shared\nShared content.');
  await symlink(sharedApproved, join(claudeRoot, 'shared-one'));
  await symlink(sharedApproved, join(codexRoot, 'shared-two'));

  const scanned = scanHostSkills(['claude', 'codex'], {
    homeDir: home,
    stateDir: join(root, 'state'),
  });
  const slugs = scanned.map(s => s.slug);
  assert.deepEqual(slugs, ['alpha-guide', 'shared-one']);
  const scannedJson = JSON.stringify(scanned);
  for (const item of scanned) {
    assert.ok(!JSON.stringify(item).includes(root), '扫描结果不得暴露宿主机绝对路径');
    assert.match(item.source_ref, /^(claude|codex|agents|agy):[a-z0-9-]+$/);
  }
  for (const [, content] of mockSecrets) {
    assert.ok(!scannedJson.includes(content.slice(0, 18)));
  }

  // 通过命令导入，验证逃逸/含密钥项均被跳过且不泄露密钥，以及 skip 与 overwrite 冲突策略
  const { call, store } = setupEnv({ homeDir: home, stateDir: join(root, 'state') });
  const scanRes = await call('skill.scan_host', { roots: ['claude', 'codex'] });
  assert.equal(scanRes.items.length, 2);
  assert.equal(scanRes.items[0].exists, false);

  const imp1 = await call('skill.import_host', {
    items: [
      { root: 'claude', slug: 'alpha-guide' },
      { root: 'claude', slug: 'escape-secrets' },
      { root: 'claude', slug: 'escape-outside' },
      { root: 'claude', slug: 'escape-file' },
      { root: 'claude', slug: 'secret-pem' },
      { root: 'claude', slug: 'secret-openai' },
      { root: 'claude', slug: 'secret-bearer' },
    ],
    on_conflict: 'skip',
  });
  assert.equal(imp1.imported.length, 1);
  assert.equal(imp1.imported[0].slug, 'alpha-guide');
  assert.deepEqual(imp1.skipped, [
    { slug: 'escape-secrets', reason: 'not_found' },
    { slug: 'escape-outside', reason: 'not_found' },
    { slug: 'escape-file', reason: 'not_found' },
    { slug: 'secret-pem', reason: 'not_found' },
    { slug: 'secret-openai', reason: 'not_found' },
    { slug: 'secret-bearer', reason: 'not_found' },
  ]);
  const imp1Json = JSON.stringify(imp1);
  for (const tokenFrag of ['PRIVATE KEY', 'sk-test1234', 'eyJhbGciOiJIUzI1NiJ9']) {
    assert.ok(!imp1Json.includes(tokenFrag));
  }

  const impSkip = await call('skill.import_host', {
    items: [{ root: 'claude', slug: 'alpha-guide' }],
    on_conflict: 'skip',
  });
  assert.deepEqual(impSkip.skipped, [{ slug: 'alpha-guide', reason: 'conflict' }]);

  await writeFile(join(claudeRoot, 'alpha-guide', 'SKILL.md'), '---\nname: Alpha Guide v2\ndescription: Updated\n---\n\n# Alpha v2');
  const impOverwrite = await call('skill.import_host', {
    items: [{ root: 'claude', slug: 'alpha-guide' }],
    on_conflict: 'overwrite',
  });
  assert.equal(impOverwrite.updated.length, 1);
  assert.equal(impOverwrite.updated[0].revision, 2);
  assert.equal(store.getSkillBySlug('alpha-guide')?.active_revision, 2);
});

test('权限边界：所有者管理、项目成员只读已启用、非成员拒绝、Agent 仅可读已启用且支持截断', async () => {
  const { call, events } = setupEnv();

  // 1. 普通成员禁止调用 owner-only 管理命令
  for (const cmd of ['skill.list', 'skill.create', 'skill.scan_host', 'project.skills_set']) {
    await assert.rejects(
      call(
        cmd,
        cmd === 'skill.create'
          ? { name: 'x', body: 'y' }
          : cmd === 'project.skills_set'
            ? { project: 'p1', skill_id: 's1', enabled: true }
            : {},
        userCaller('alice'),
      ),
      (e: any) => e instanceof CmdError && e.code === 'FORBIDDEN',
    );
  }

  // 2. 所有者创建两个技能，仅启用一个到 p1
  const { skill: s1 } = await call('skill.create', {
    slug: 'deploy-check',
    name: '发布检查',
    description: '上线前核对清单',
    body: '# Deploy Checklist\n1. Check tests.',
  });
  const { skill: s2 } = await call('skill.create', {
    slug: 'huge-skill',
    name: '超长技能',
    description: '用于验证截断',
    body: 'A'.repeat(SKILL_READ_MAX_CHARS + 500),
  });
  await call('project.skills_set', { project: 'p1', skill_id: s1.id, enabled: true });

  // 3. owner 看到全部技能且 editable=true；项目成员 alice 只看到已启用技能且 editable=false；非成员 bob 拒绝
  const ownerProj = await call('project.skills_list', { project: 'p1' }, userCaller('admin'));
  assert.equal(ownerProj.editable, true);
  assert.equal(ownerProj.skills.length, 2);

  const memberProj = await call('project.skills_list', { project: 'p1' }, userCaller('alice'));
  assert.equal(memberProj.editable, false);
  assert.deepEqual(memberProj.skills.map((s: any) => s.slug), ['deploy-check']);

  await assert.rejects(
    call('project.skills_list', { project: 'p1' }, userCaller('bob')),
    (e: any) => e instanceof CmdError && e.code === 'INVALID_ARGUMENTS',
  );

  // 4. Agent 读取已启用技能成功，未启用技能拒绝，chat 角色拒绝，超长正文自动截断
  const readEnabled = await call('skill.read', { id: 'deploy-check' }, 'main.ch1.local');
  assert.equal(readEnabled.slug, 'deploy-check');
  assert.equal(readEnabled.revision, 1);
  assert.equal(readEnabled.truncated, false);
  assert.match(readEnabled.body, /Deploy Checklist/);

  await assert.rejects(
    call('skill.read', { id: 'huge-skill' }, 'main.ch1.local'),
    (e: any) => e instanceof CmdError && e.code === 'FORBIDDEN',
  );
  await assert.rejects(
    call('skill.read', { id: 'deploy-check' }, 'chat.ch1.local'),
    (e: any) => e instanceof CmdError && e.code === 'FORBIDDEN',
  );

  await call('project.skills_set', { project: 'p1', skill_id: s2.id, enabled: true });
  const readTruncated = await call('skill.read', { id: s2.id }, 'worker.ch1.local');
  assert.equal(readTruncated.truncated, true);
  assert.match(readTruncated.body, /正文已截断/);
  assert.ok(events.includes('skills.updated'));
  assert.ok(events.includes('project.skills_updated:p1'));

  // 5. 安全边界常量检查
  assert.ok(FORBIDDEN_GRANT_WILDCARD_APPS.has('skill'));
  assert.ok(MEMBER_DIRECT_CMDS.has('skill.read'));
  assert.ok(READ_ONLY.includes('skill.read'));
  assert.ok(READ_ONLY.includes('skill.list'));
  assert.ok(READ_ONLY.includes('project.skills_list'));
});

test('skill.read 不将正文写入频道历史记录，且同 request_id 重试实时校验启用状态与版本', async () => {
  const store = openStore(':memory:');
  store.addProject({ id: 'p1', name: 'Alpha', kind: 'user', auto_run: false, created_at: NOW });
  store.addChannel({ id: 'ch1', project: 'p1', name: 'default', created_at: NOW });
  store.addAgent({
    address: 'main.ch1.local', channel: 'ch1', role: 'main', session_id: 's1', model: null,
    grants: [], targets: [], failures: 0, retries: 0, paused_report: 0, created_at: NOW, stopped_at: null, sweep_failed_at: null,
  });

  const mailbox = createMailbox({ store });
  const specs = new Map<string, DaemonCmd<any>>();
  const catalog = createCatalog({
    journal: mailbox.journal(name => {
      const cmd = specs.get(name);
      return { risk: cmd?.risk ?? 'read', reason: cmd?.reason, ownerOnly: cmd?.ownerOnly };
    }),
  });
  registerSkillCmds(cmd => {
    specs.set(cmd.name, cmd);
    catalog.register(cmd);
  }, store);

  const created = store.createSkill({
    slug: 'internal-sop',
    name: '内部 SOP',
    description: '仅项目启用时可读',
    body: 'INTERNAL_SKILL_BODY_V1_DO_NOT_PERSIST_IN_HISTORY',
    note: '初始创建',
    actor: 'admin',
  });
  store.setProjectSkill('p1', created.id, true, 'admin');

  // 1. 首次读取返回完整正文，但落库动作记录仅保留元信息摘要且无 replay 缓存
  const reqId = 'req-skill-read-live-1';
  const r1 = await catalog.execute({ name: 'skill.read', arguments: { id: 'internal-sop' }, request_id: reqId }, 'main.ch1.local');
  assert.ok('result' in r1);
  assert.equal((r1.result as any).revision, 1);
  assert.equal((r1.result as any).body, 'INTERNAL_SKILL_BODY_V1_DO_NOT_PERSIST_IN_HISTORY');

  const history = store.search({ project: 'p1', channels: ['ch1'] }, { kind: 'call', cmd: 'skill.read' }, { limit: 10, offset: 0, order: 'asc' });
  assert.equal(history.rows.length, 1);
  const recordedRow = history.rows[0];
  assert.equal(recordedRow.replay, null);
  assert.ok(!recordedRow.body.includes('INTERNAL_SKILL_BODY_V1_DO_NOT_PERSIST_IN_HISTORY'));
  const parsedBody = JSON.parse(recordedRow.body);
  assert.deepEqual(parsedBody.result, {
    id: created.id,
    slug: 'internal-sop',
    name: '内部 SOP',
    revision: 1,
    truncated: false,
  });

  // 2. 更新技能后复用同一 request_id 必须拿到最新 v2，而非旧缓存
  store.updateSkill(created.id, { body: 'INTERNAL_SKILL_BODY_V2_LIVE', note: '更新正文', actor: 'admin' });
  const r2 = await catalog.execute({ name: 'skill.read', arguments: { id: 'internal-sop' }, request_id: reqId }, 'main.ch1.local');
  assert.ok('result' in r2);
  assert.equal((r2.result as any).revision, 2);
  assert.equal((r2.result as any).body, 'INTERNAL_SKILL_BODY_V2_LIVE');

  // 3. 在项目停用技能后复用同一 request_id 必须被实时拒绝，不得回放过期内容
  store.setProjectSkill('p1', created.id, false, 'admin');
  const r3 = await catalog.execute({ name: 'skill.read', arguments: { id: 'internal-sop' }, request_id: reqId }, 'main.ch1.local');
  assert.ok('error' in r3);
  assert.equal(r3.error.code, 'FORBIDDEN');
});

test('skill.read 按序列化 JSON 长度预算裁剪，含大量转义字符仍保持有效 JSON 且不超过上限', async () => {
  const { call } = setupEnv();
  // 36,000 原始字符但在 JSON 中每个字符都会转义成 2 字符（总长 > 72,000，远超 44,000 上限）
  const heavyEscapedBody = '"\\\n'.repeat(12_000) + '🚀'.repeat(100);
  const { skill } = await call('skill.create', {
    slug: 'json-heavy',
    name: '高转义示例',
    description: '包含大量引号、反斜杠与换行',
    body: heavyEscapedBody,
  });
  await call('project.skills_set', { project: 'p1', skill_id: skill.id, enabled: true });

  const result = await call('skill.read', { id: 'json-heavy' }, 'main.ch1.local');
  assert.equal(result.truncated, true);
  assert.match(result.body, /正文已截断/);
  const serialized = JSON.stringify(result);
  assert.ok(serialized.length <= SKILL_READ_MAX_JSON_CHARS, `serialized length ${serialized.length} exceeded ${SKILL_READ_MAX_JSON_CHARS}`);
  assert.ok(serialized.length > SKILL_READ_MAX_JSON_CHARS - 200, 'truncation should stay close to JSON budget');
  const parsed = JSON.parse(serialized);
  assert.equal(parsed.slug, 'json-heavy');
  assert.equal(parsed.truncated, true);
});
