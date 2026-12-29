import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ASKPASS_PATH, createGitServer, openApi } from './server.mjs';

const TOKEN = 'synthetic-workspace-token-0123456789';
const KEY = 'worker-a';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function world(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-git-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'workspaces');
  const workspace = join(root, KEY);
  const tempRoot = join(dir, 'temporary');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(root, '.git-data', KEY), { recursive: true });
  mkdirSync(tempRoot);
  const errors = [];
  const base = await listen(t, createGitServer({ root, token: TOKEN, tempRoot, logger: { error: message => errors.push(message) }, ...options }));
  async function call(path, { body, headers, key = KEY, token = TOKEN } = {}) {
    const response = await fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-octopus-workspace': key, 'x-octopus-workspace-token': token, ...headers },
    });
    return { status: response.status, body: await response.json() };
  }
  return { dir, root, workspace, tempRoot, errors, call };
}

function ok(response) {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.exit_code, 0, JSON.stringify(response.body));
  return response.body.stdout;
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function gitRemote(t, dir, { danglingHead = false, extraBranches = [], empty = false } = {}) {
  const bare = join(dir, 'remote.git');
  git(dir, 'init', '--bare', '-b', 'main', bare);
  git(bare, 'config', 'http.receivepack', 'true');
  if (!empty) {
    const seed = join(dir, 'seed');
    git(dir, 'init', '-b', 'main', seed);
    writeFileSync(join(seed, 'README.md'), 'first\n');
    git(seed, 'add', 'README.md');
    git(seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'initial');
    git(seed, 'push', bare, 'main');
    for (const branch of extraBranches) {
      git(seed, 'branch', branch);
      git(seed, 'push', bare, branch);
    }
    if (danglingHead) git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/master');
  }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const child = execFile('git', ['http-backend'], {
      env: { ...process.env, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname,
        REQUEST_METHOD: request.method, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: request.headers['content-type'] ?? '',
        CONTENT_LENGTH: request.headers['content-length'] ?? '', SERVER_PROTOCOL: 'HTTP/1.1', REMOTE_USER: 'test' },
      encoding: 'buffer', maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (error) { response.writeHead(500).end(); return; }
      const separator = stdout.indexOf('\r\n\r\n');
      const headers = stdout.subarray(0, separator).toString().split('\r\n');
      for (const line of headers) {
        const colon = line.indexOf(':');
        if (line.startsWith('Status:')) response.statusCode = Number(line.slice(colon + 1).trim().slice(0, 3));
        else response.setHeader(line.slice(0, colon), line.slice(colon + 1).trim());
      }
      response.end(stdout.subarray(separator + 4));
    });
    request.pipe(child.stdin);
  });
  return { bare, url: `${await listen(t, server)}/remote.git` };
}

test('OpenAPI 3.1 声明十一条操作、正确的读写方法和可选认证', async t => {
  const { call } = await world(t);
  assert.deepEqual(await call('/healthz'), { status: 200, body: { status: 'ok' } });
  const { status, body: doc } = await call('/openapi.json');
  assert.equal(status, 200);
  assert.equal(doc.openapi, '3.1.0');
  assert.equal(doc['x-octopus'].workspace, true);
  assert.deepEqual(doc['x-octopus'].options_schema.auth, { mode: 'optional', types: ['token', 'password', 'key'] });
  assert.deepEqual(doc['x-octopus'].options_schema.fields.find(f => f.name === 'repos'), { name: 'repos', label: '允许仓库', type: 'list' });
  const clone = doc.paths['/clone'].post.requestBody.content['application/json'].schema;
  assert.deepEqual(clone.required, []);
  assert.match(clone.properties.dir.description, /\/home\/desktop\/workspace/);
  assert.match(doc.paths['/status'].get.description, /workspace\/myrepo/);
  assert.deepEqual(Object.entries(doc.paths).map(([path, methods]) => `${Object.keys(methods)[0]} ${path}`), [
    'get /status', 'get /diff', 'get /log', 'get /branches', 'get /show', 'post /clone', 'post /fetch', 'post /pull', 'post /checkout', 'post /commit', 'post /push',
  ]);
  for (const op of ['clone', 'fetch', 'pull', 'push']) {
    assert.deepEqual(doc.paths[`/${op}`].post['x-octopus'], { timeout_ms: 195_000 }, op);
  }
  for (const [op, method] of [['status', 'get'], ['diff', 'get'], ['log', 'get'], ['branches', 'get'], ['show', 'get'], ['checkout', 'post'], ['commit', 'post']]) {
    assert.equal(doc.paths[`/${op}`][method]['x-octopus'], undefined, op);
  }
  assert.doesNotMatch(JSON.stringify(doc.paths), /"host"/);
});

test('拒绝工作区伪造、路径穿越、符号链接及本地或可执行 Git 协议', async t => {
  const { call, workspace, dir, root } = await world(t);
  symlinkSync(dir, join(workspace, 'link'));
  symlinkSync(dir, join(root, 'evil-key'));
  assert.equal((await call('/status', { token: 'forged' })).status, 403);
  assert.equal((await call('/status', { key: '../etc' })).status, 400);
  assert.equal((await call('/status', { key: 'evil-key' })).status, 400);
  assert.equal((await call('/status', { key: 'missing' })).status, 404);
  for (const dir of ['../a', '/tmp/a', 'link/sub', '%2E%2e/a', 'foo%2fa']) {
    assert.equal((await call('/clone', { body: { dir, url: 'https://example.invalid/a.git' } })).status, 400, dir);
  }
  for (const url of ['file:///tmp/a', 'ext::anything', '-option', '/tmp/a', 'https://user:pass@example.invalid/a', 'https://example.invalid/a?token=x']) {
    assert.equal((await call('/clone', { body: { url } })).status, 400, url);
  }
  assert.equal((await call('/clone', { body: { url: 'https://example.invalid/a', force: true } })).status, 400);
  assert.equal((await call('/show?ref=HEAD&ref=main')).status, 400);
  assert.equal((await call('/clone')).status, 405);
});

test('真实 Git 经本机 HTTP 完成克隆、工作树编辑、提交、拉取及推送', async t => {
  const { call, dir, workspace, root, tempRoot } = await world(t);
  const { bare, url } = await gitRemote(t, dir);
  const post = (operation, input) => call(`/${operation}`, { body: { dir: 'remote', ...input } });
  ok(await call('/clone', { body: { url } }));
  const worktree = join(workspace, 'remote');
  assert.equal(readFileSync(join(worktree, 'README.md'), 'utf8'), 'first\n');
  assert.equal(existsSync(join(worktree, '.git')), false);
  assert.match(ok(await call('/status?dir=remote')), /main/);
  ok(await post('checkout', { branch: 'feature', create: true }));
  writeFileSync(join(worktree, 'README.md'), 'second\n');
  assert.match(ok(await call('/diff?dir=remote&ref=HEAD&path=README.md')), /\+second/);
  ok(await post('commit', { message: 'working change', paths: ['README.md'], author_name: 'Test Author', author_email: 'author@localhost' }));
  assert.match(ok(await call('/log?dir=remote&limit=1')), /working change/);
  assert.match(ok(await call('/show?dir=remote&ref=HEAD')), /Test Author[\s\S]*\+second/);
  assert.match(ok(await call('/branches?dir=remote&all=true')), /feature/);
  ok(await post('push', { branch: 'feature', set_upstream: true }));
  assert.equal(git(bare, 'show', 'feature:README.md'), 'second\n');
  ok(await post('fetch', { prune: true }));
  ok(await post('pull', { branch: 'feature' }));
  assert.equal((await call('/diff?dir=remote&ref=-HEAD')).status, 400);
  const invalidPush = await post('push', { branch: '+HEAD:main' });
  assert.equal(invalidPush.status, 422);
  assert.equal(invalidPush.body.exit_code, 1);
  assert.equal((await post('fetch', { remote: 'https://example.invalid/' })).status, 400);
  mkdirSync(join(root, 'worker-b'));
  assert.equal((await call('/status?dir=remote', { key: 'worker-b' })).status, 404);
  assert.deepEqual(readdirSync(tempRoot), []);
});

test('远端 HEAD 悬空时浅克隆与完整克隆均自动检出可用分支', async t => {
  const { call, dir, workspace } = await world(t);
  const { bare, url } = await gitRemote(t, dir, { danglingHead: true, extraBranches: ['dev'] });
  assert.equal(git(bare, 'symbolic-ref', 'HEAD').trim(), 'refs/heads/master');

  ok(await call('/clone', { body: { url, depth: 1, dir: 'shallow' } }));
  assert.equal(readFileSync(join(workspace, 'shallow', 'README.md'), 'utf8'), 'first\n');
  assert.match(ok(await call('/status?dir=shallow')), /## main\.\.\.origin\/main/);
  assert.match(ok(await call('/log?dir=shallow&limit=1')), /initial/);

  ok(await call('/clone', { body: { url, dir: 'full' } }));
  assert.equal(readFileSync(join(workspace, 'full', 'README.md'), 'utf8'), 'first\n');
  assert.match(ok(await call('/status?dir=full')), /## main\.\.\.origin\/main/);
  assert.match(ok(await call('/branches?dir=full&all=true')), /dev/);
});

test('远端 HEAD 悬空且 HTTPS 凭据密文命中远端分支名子串时，内部枚举不误脱敏且对外输出仍脱敏', async t => {
  const httpsUrl = 'https://example.invalid/repo.git';
  const { call, dir, workspace } = await world(t, { allowedRemotes: [httpsUrl] });
  const { bare, url: localUrl } = await gitRemote(t, dir, { danglingHead: true, extraBranches: ['release-tok9'] });
  git(bare, 'branch', '-D', 'main');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const wrapper = join(bin, 'git');
  writeFileSync(wrapper, `#!/bin/sh
set -e
args=""
i=0
for a in "$@"; do
  if [ "$a" = "${httpsUrl}" ]; then
    set -- "$@" "${localUrl}"
  else
    set -- "$@" "$a"
  fi
  i=$((i + 1))
done
shift "$i"
exec "${realGit}" "$@"
`);
  chmodSync(wrapper, 0o755);
  const priorPath = process.env.PATH;
  process.env.PATH = `${bin}:${priorPath}`;
  t.after(() => { process.env.PATH = priorPath; });

  const secret = 'tok9';
  const headers = { authorization: `Bearer ${secret}` };
  const res = await call('/clone', { body: { url: httpsUrl, depth: 1, dir: 'dangling-auth' }, headers });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.exit_code, 0, JSON.stringify(res.body));
  assert.equal(readFileSync(join(workspace, 'dangling-auth', 'README.md'), 'utf8'), 'first\n');
  assert.doesNotMatch(`${res.body.stdout}${res.body.stderr}`, /tok9/);
  const statusRes = await call('/status?dir=dangling-auth', { headers });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.exit_code, 0);
  assert.doesNotMatch(statusRes.body.stdout, /tok9/);
  assert.match(statusRes.body.stdout, /## release-\[已隐去\]/);
});

test('远端为空仓库时 clone 正常返回且保持空工作树', async t => {
  const { call, dir, workspace } = await world(t);
  const { url } = await gitRemote(t, dir, { empty: true });
  ok(await call('/clone', { body: { url, depth: 1, dir: 'empty-shallow' } }));
  assert.deepEqual(readdirSync(join(workspace, 'empty-shallow')), []);
  ok(await call('/status?dir=empty-shallow'));
  ok(await call('/clone', { body: { url, dir: 'empty-full' } }));
  assert.deepEqual(readdirSync(join(workspace, 'empty-full')), []);
});

test('认证限制到指定的远端，运行期间注入并清理私钥与 askpass，过滤输出', async t => {
  const https = 'https://example.invalid/repo.git';
  const ssh = 'git@example.invalid:repo.git';
  const { call, dir, tempRoot, errors } = await world(t, { allowedRemotes: [https, ssh] });
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const script = join(bin, 'git');
  writeFileSync(script, `#!/bin/sh
set -e
if [ -n "$GIT_ASKPASS" ]; then
  "$GIT_ASKPASS" 'Password for test' >&2
else
  set -f
  eval "set -- $GIT_SSH_COMMAND"
  while [ "$1" != -i ]; do shift; done
  cat "$2" >&2
fi
exit 12
`);
  chmodSync(script, 0o755);
  const priorPath = process.env.PATH;
  process.env.PATH = `${bin}:${priorPath}`;
  t.after(() => { process.env.PATH = priorPath; });

  const secret = 'mock-token-abcdefgh';
  const token = { authorization: `Bearer ${secret}` };
  assert.equal((await call('/clone', { body: { url: 'https://other.invalid/repo.git' }, headers: token })).status, 403);
  for (const headers of [token, { authorization: `Basic ${Buffer.from(`account:${secret}`).toString('base64')}` }]) {
    const response = await call('/clone', { body: { url: https }, headers });
    assert.deepEqual(response, { status: 422, body: { stdout: '', stderr: '[已隐去]\n', exit_code: 12 } });
    assert.deepEqual(readdirSync(tempRoot), []);
  }
  const key = '-----BEGIN MOCK KEY-----\nprivate-line-abcdef\n-----END MOCK KEY-----\n';
  const response = await call('/clone', { body: { url: ssh }, headers: {
    'x-octopus-auth-type': 'key', 'x-octopus-auth-key': Buffer.from(key).toString('base64'), 'x-octopus-auth-username': 'git',
  } });
  assert.deepEqual(response, { status: 422, body: { stdout: '', stderr: '[已隐去]', exit_code: 12 } });
  assert.deepEqual(readdirSync(tempRoot), []);
  assert.deepEqual(errors, Array(3).fill('Git 命令执行失败'));
});


test('远端不响应时终止 Git HTTP 子进程并清理临时目录', { timeout: 8000 }, async t => {
  const { call, tempRoot } = await world(t, { networkTimeout: 1500 });
  let disconnect;
  const closed = new Promise(resolve => { disconnect = resolve; });
  const remote = await listen(t, createServer((_request, response) => {
    response.once('close', disconnect);
  }));
  const result = await call('/clone', { body: { url: `${remote}/slow.git` } });
  assert.deepEqual(result, { status: 504, body: { error: 'Git 执行超时' } });
  await closed;
  assert.deepEqual(readdirSync(tempRoot), []);
});

const encodeOptions = value => ({ 'x-octopus-options': Buffer.from(JSON.stringify(value), 'utf8').toString('base64url') });

test('应用 repos 选项限制 clone/fetch/pull/push 范围，单仓库时 clone 默认使用该仓库', async t => {
  const { call, dir, workspace } = await world(t);
  const repoA = await gitRemote(t, dir);
  const dirB = mkdtempSync(join(dir, 'other-'));
  const repoB = await gitRemote(t, dirB);
  const onlyA = encodeOptions({ repos: [repoA.url] });
  const onlyB = encodeOptions({ repos: [repoB.url] });
  const both = encodeOptions({ repos: `${repoA.url}\n\n${repoB.url}\n` });

  // 令牌校验先于应用选项解析
  assert.equal((await call('/clone', { body: {}, token: 'forged', headers: { 'x-octopus-options': '!!!' } })).status, 403);
  // 无效选项或非法仓库 URL 返回 400
  assert.equal((await call('/clone', { body: { url: repoA.url }, headers: { 'x-octopus-options': 'not-valid-base64!!!' } })).status, 400);
  assert.equal((await call('/clone', { body: { url: repoA.url }, headers: encodeOptions({ repos: ['file:///etc/passwd'] }) })).status, 400);
  // 省略 url：无配置或多仓库返回 400；单仓库默认使用该仓库
  assert.equal((await call('/clone', { body: {} })).status, 400);
  assert.equal((await call('/clone', { body: {}, headers: both })).status, 400);
  ok(await call('/clone', { body: {}, headers: onlyA }));
  assert.equal(readFileSync(join(workspace, 'remote', 'README.md'), 'utf8'), 'first\n');

  // 未在 repos 列表中的仓库在 clone/fetch/pull/push 均返回 403
  const deniedClone = await call('/clone', { body: { url: repoB.url, dir: 'b' }, headers: onlyA });
  assert.deepEqual(deniedClone, { status: 403, body: { error: '仓库不在当前应用允许范围内' } });
  for (const op of ['fetch', 'pull', 'push']) {
    const denied = await call(`/${op}`, { body: { dir: 'remote' }, headers: onlyB });
    assert.deepEqual(denied, { status: 403, body: { error: '仓库不在当前应用允许范围内' } }, op);
  }
  // 允许列表内的仓库可正常 fetch/pull
  ok(await call('/fetch', { body: { dir: 'remote' }, headers: onlyA }));
  ok(await call('/pull', { body: { dir: 'remote' }, headers: both }));

  // 拒绝路径遍历与编码点段（%2e / %2E / ..），保留含逗号的合法仓库地址
  for (const bad of [
    'https://example.invalid/a/../b.git',
    'https://example.invalid/a/%2e%2e/b.git',
    'https://example.invalid/a/%2E./b.git',
    'git@example.invalid:org/%2e%2e/b.git',
  ]) {
    assert.equal((await call('/clone', { body: { url: bad, dir: 'bad' } })).status, 400, bad);
    assert.equal((await call('/clone', { body: { url: repoA.url, dir: 'bad' }, headers: encodeOptions({ repos: [bad] }) })).status, 400, bad);
  }

  // 含逗号的仓库地址被完整保留并可按规范化地址匹配
  const commaDir = mkdtempSync(join(dir, 'comma-'));
  const commaBare = join(commaDir, 'team,archive.git');
  git(commaDir, 'init', '--bare', '-b', 'main', commaBare);
  const commaSeed = join(commaDir, 'seed');
  git(commaDir, 'init', '-b', 'main', commaSeed);
  writeFileSync(join(commaSeed, 'README.md'), 'comma\n');
  git(commaSeed, 'add', 'README.md');
  git(commaSeed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'init');
  git(commaSeed, 'push', commaBare, 'main');
  const commaServer = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const child = execFile('git', ['http-backend'], {
      env: { ...process.env, GIT_PROJECT_ROOT: commaDir, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname,
        REQUEST_METHOD: request.method, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: request.headers['content-type'] ?? '',
        CONTENT_LENGTH: request.headers['content-length'] ?? '', SERVER_PROTOCOL: 'HTTP/1.1', REMOTE_USER: 'test' },
      encoding: 'buffer', maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (error) { response.writeHead(500).end(); return; }
      const sep = stdout.indexOf('\r\n\r\n');
      for (const line of stdout.subarray(0, sep).toString().split('\r\n')) {
        const colon = line.indexOf(':');
        if (line.startsWith('Status:')) response.statusCode = Number(line.slice(colon + 1).trim().slice(0, 3));
        else response.setHeader(line.slice(0, colon), line.slice(colon + 1).trim());
      }
      response.end(stdout.subarray(sep + 4));
    });
    request.pipe(child.stdin);
  });
  const commaUrl = `${await listen(t, commaServer)}/team,archive.git`;
  ok(await call('/clone', { body: { dir: 'comma' }, headers: encodeOptions({ repos: [commaUrl] }) }));
  assert.equal(readFileSync(join(workspace, 'comma', 'README.md'), 'utf8'), 'comma\n');

  // 篡改仓库元数据中的 origin pushurl 后，fetch/pull/push 均返回 403
  const gitData = join(dir, 'workspaces', '.git-data', KEY);
  const [repoMeta] = readdirSync(gitData).filter(entry => readFileSync(join(gitData, entry, 'remote'), 'utf8') === repoA.url);
  assert.ok(repoMeta);
  git(join(gitData, repoMeta, 'repo'), 'remote', 'set-url', '--push', 'origin', repoB.url);
  for (const op of ['fetch', 'pull', 'push']) {
    assert.deepEqual(
      await call(`/${op}`, { body: { dir: 'remote' }, headers: onlyA }),
      { status: 403, body: { error: '仓库远端地址与记录不一致' } },
      op,
    );
  }
});

test('本地 Git 命令校验记录的远端且不注入凭证，缺失或损坏的记录不可操作', async t => {
  const { call, dir, workspace, root } = await world(t);
  const { url } = await gitRemote(t, dir);
  const onlyA = encodeOptions({ repos: [url] });
  const onlyB = encodeOptions({ repos: ['https://example.invalid/other.git'] });
  ok(await call('/clone', { body: { dir: 'myrepo' }, headers: onlyA }));
  writeFileSync(join(workspace, 'myrepo', 'README.md'), 'edited\n');

  const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh
[ -z "$GIT_ASKPASS$GIT_SSH_COMMAND$OCTOPUS_GIT_USERNAME$OCTOPUS_GIT_SECRET" ] || exit 99
exec '${gitPath}' "$@"
`, { mode: 0o755 });
  const priorPath = process.env.PATH;
  process.env.PATH = `${bin}:${priorPath}`;
  t.after(() => { process.env.PATH = priorPath; });

  const operations = [
    ['/status?dir=myrepo'], ['/diff?dir=myrepo'], ['/log?dir=myrepo'], ['/branches?dir=myrepo'], ['/show?dir=myrepo&ref=HEAD'],
    ['/checkout', { dir: 'myrepo', branch: 'local', create: true }], ['/commit', { dir: 'myrepo', message: 'edited', all: true }],
  ];
  for (const [path, body] of operations) {
    const authorization = 'Bearer synthetic-local-command-token';
    assert.deepEqual(await call(path, { body, headers: { ...onlyB, authorization } }),
      { status: 403, body: { error: '仓库不在当前应用允许范围内' } }, path);
    ok(await call(path, { body, headers: { ...onlyA, authorization } }));
  }
  ok(await call('/log?dir=myrepo', { headers: onlyA }));
  const gitData = join(root, '.git-data', KEY);
  const remote = join(gitData, readdirSync(gitData)[0], 'remote');
  writeFileSync(remote, '');
  assert.equal((await call('/status?dir=myrepo', { headers: onlyA })).status, 409);
  rmSync(remote);
  assert.equal((await call('/status?dir=myrepo', { headers: onlyA })).status, 404);
});

test('应用 repos 与容器 OCTOPUS_GIT_AUTH_REMOTES 凭证注入交集与默认关闭', async t => {
  const httpsA = 'https://example.invalid/a.git';
  const httpsB = 'https://example.invalid/b.git';
  const httpsC = 'https://example.invalid/c.git';
  const secret = 'mock-token-abcdefgh';
  const token = { authorization: `Bearer ${secret}` };

  async function withMockGit(t, allowedRemotes) {
    const ctx = await world(t, { allowedRemotes });
    const bin = join(ctx.dir, 'bin');
    mkdirSync(bin);
    const script = join(bin, 'git');
    writeFileSync(script, '#!/bin/sh\nset -e\n"$GIT_ASKPASS" "Password for test" >&2\nexit 12\n');
    chmodSync(script, 0o755);
    const priorPath = process.env.PATH;
    process.env.PATH = `${bin}:${priorPath}`;
    t.after(() => { process.env.PATH = priorPath; });
    return ctx;
  }

  // 1. 容器未配置 OCTOPUS_GIT_AUTH_REMOTES：空 repos 拒绝凭证；配置 repos 允许所列仓库注入凭证并拒绝未列仓库
  const openContainer = await withMockGit(t, []);
  assert.equal((await openContainer.call('/clone', { body: { url: httpsA }, headers: token })).status, 403);
  assert.deepEqual(
    await openContainer.call('/clone', { body: { url: httpsB }, headers: { ...token, ...encodeOptions({ repos: [httpsA] }) } }),
    { status: 403, body: { error: '仓库不在当前应用允许范围内' } },
  );
  assert.deepEqual(
    await openContainer.call('/clone', { body: { url: httpsA }, headers: { ...token, ...encodeOptions({ repos: [httpsA] }) } }),
    { status: 422, body: { stdout: '', stderr: '[已隐去]\n', exit_code: 12 } },
  );

  // 2. 容器配置了 OCTOPUS_GIT_AUTH_REMOTES：与 App repos 取交集
  const capped = await withMockGit(t, [httpsB, httpsC]);
  const appAB = encodeOptions({ repos: [httpsA, httpsB] });
  // A 仅在 App repos，不在容器上限 -> 403
  assert.deepEqual(
    await capped.call('/clone', { body: { url: httpsA }, headers: { ...token, ...appAB } }),
    { status: 403, body: { error: '该远端未获准使用此凭证，或协议不匹配' } },
  );
  // C 仅在容器上限，不在 App repos -> 403
  assert.deepEqual(
    await capped.call('/clone', { body: { url: httpsC }, headers: { ...token, ...appAB } }),
    { status: 403, body: { error: '仓库不在当前应用允许范围内' } },
  );
  // B 在两者交集中 -> 允许注入凭证
  assert.deepEqual(
    await capped.call('/clone', { body: { url: httpsB }, headers: { ...token, ...appAB } }),
    { status: 422, body: { stdout: '', stderr: '[已隐去]\n', exit_code: 12 } },
  );
});

test('支持 SOCKET_PATH 监听 UDS、读取 /openapi.json 并优雅清理 socket', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-git-uds-'));
  const root = join(dir, 'workspaces');
  mkdirSync(root);
  const socketPath = join(dir, 'git.sock');
  const child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, WORKSPACES_ROOT: root, SOCKET_PATH: socketPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    rmSync(dir, { recursive: true, force: true });
  });
  child.stdin.end(`${TOKEN}\n`);
  const udsGet = path => new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, path, method: 'GET' }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });
  let doc;
  for (let i = 0; i < 40; i++) {
    try {
      const res = await udsGet('/openapi.json');
      if (res.status === 200) { doc = res.body; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(doc, '应能在 UDS 上读取 /openapi.json');
  assert.equal(doc['x-octopus'].id, 'git');
  assert.equal(doc['x-octopus'].options_schema.fields.some(f => f.name === 'base_url'), false);
  assert.equal(lstatSync(socketPath).mode & 0o777, 0o600);
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.equal(existsSync(socketPath), false);
});

test('HTTP 凭证使用静态可执行 askpass 脚本且不在临时目录执行脚本', async t => {
  assert.equal(existsSync(ASKPASS_PATH), true);
  const stat = lstatSync(ASKPASS_PATH);
  assert.equal(stat.isFile(), true);
  assert.equal(stat.mode & 0o111, 0o111, 'askpass 须具备 0755 可执行权限');
  assert.equal(ASKPASS_PATH.startsWith(tmpdir()), false, 'askpass 不得位于临时目录');

  const userOut = execFileSync(ASKPASS_PATH, ['Username for https://example.invalid:'], {
    env: { ...process.env, OCTOPUS_GIT_USERNAME: 'alice', OCTOPUS_GIT_SECRET: 's3cr3t' },
    encoding: 'utf8',
  });
  assert.equal(userOut, 'alice\n');
  const passOut = execFileSync(ASKPASS_PATH, ['Password for https://example.invalid:'], {
    env: { ...process.env, OCTOPUS_GIT_USERNAME: 'alice', OCTOPUS_GIT_SECRET: 's3cr3t' },
    encoding: 'utf8',
  });
  assert.equal(passOut, 's3cr3t\n');

  const httpsUrl = 'https://example.invalid/repo.git';
  const ctx = await world(t, { allowedRemotes: [httpsUrl] });
  const bin = join(ctx.dir, 'bin');
  mkdirSync(bin);
  const capturedPathFile = join(ctx.dir, 'askpass-path.txt');
  const mockGit = join(bin, 'git');
  writeFileSync(mockGit, `#!/bin/sh\nprintf '%s' "$GIT_ASKPASS" > "${capturedPathFile}"\n"$GIT_ASKPASS" "Password for test" >&2\nexit 12\n`);
  chmodSync(mockGit, 0o755);
  const priorPath = process.env.PATH;
  process.env.PATH = `${bin}:${priorPath}`;
  t.after(() => { process.env.PATH = priorPath; });

  const res = await ctx.call('/clone', {
    body: { url: httpsUrl },
    headers: { authorization: 'Bearer synthetic-askpass-token' },
  });
  assert.deepEqual(res, { status: 422, body: { stdout: '', stderr: '[已隐去]\n', exit_code: 12 } });
  assert.equal(readFileSync(capturedPathFile, 'utf8'), ASKPASS_PATH);
});

test('网络操作使用 networkTimeout（支持 GIT_NETWORK_TIMEOUT_MS），本地操作保持短 timeout', { timeout: 10_000 }, async t => {
  // 1. 网络命令 clone/fetch/pull/push 可超过本地短 timeout，而本地 status 仍按短 timeout 返回 504
  const ctx = await world(t, { timeout: 200, networkTimeout: 2500 });
  const bin = join(ctx.dir, 'bin');
  mkdirSync(bin);
  const mockGit = join(bin, 'git');
  writeFileSync(mockGit, [
    '#!/bin/sh',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    status|clone|fetch|pull|push) sleep 0.35; echo "ok:$arg"; exit 0 ;;',
    '    for-each-ref|reset) exit 0 ;;',
    '    get-url) echo "https://example.invalid/repo.git"; exit 0 ;;',
    '  esac',
    'done',
    'exit 0',
  ].join('\n'));
  chmodSync(mockGit, 0o755);
  const priorPath = process.env.PATH;
  process.env.PATH = `${bin}:${priorPath}`;
  t.after(() => { process.env.PATH = priorPath; });

  const url = 'https://example.invalid/repo.git';
  ok(await ctx.call('/clone', { body: { url, dir: 'repo' } }));
  ok(await ctx.call('/fetch', { body: { dir: 'repo' } }));
  ok(await ctx.call('/pull', { body: { dir: 'repo' } }));
  ok(await ctx.call('/push', { body: { dir: 'repo' } }));

  const slowLocal = await ctx.call('/status?dir=repo');
  assert.deepEqual(slowLocal, { status: 504, body: { error: 'Git 执行超时' } });

  // 2. 环境变量 GIT_NETWORK_TIMEOUT_MS 生效并同步反映到 OpenAPI x-octopus.timeout_ms
  const priorEnv = process.env.GIT_NETWORK_TIMEOUT_MS;
  process.env.GIT_NETWORK_TIMEOUT_MS = '210000';
  t.after(() => {
    if (priorEnv === undefined) delete process.env.GIT_NETWORK_TIMEOUT_MS;
    else process.env.GIT_NETWORK_TIMEOUT_MS = priorEnv;
  });
  const envCtx = await world(t);
  const { status, body: doc } = await envCtx.call('/openapi.json');
  assert.equal(status, 200);
  assert.deepEqual(doc.paths['/clone'].post['x-octopus'], { timeout_ms: 225_000 });
  assert.deepEqual(doc.paths['/push'].post['x-octopus'], { timeout_ms: 225_000 });
  assert.equal(doc.paths['/status'].get['x-octopus'], undefined);
});

test('GIT_NETWORK_TIMEOUT_MS 与入参超时边界夹紧并防止 32 位定时器溢出', { timeout: 10_000 }, async t => {
  const priorEnv = process.env.GIT_NETWORK_TIMEOUT_MS;
  t.after(() => {
    if (priorEnv === undefined) delete process.env.GIT_NETWORK_TIMEOUT_MS;
    else process.env.GIT_NETWORK_TIMEOUT_MS = priorEnv;
  });

  // 1. 低于下限夹紧到 1_000（OpenAPI 16_000），高于上限或 32 位溢出值夹紧到 285_000（OpenAPI 300_000）
  const cases = [
    ['500', 16_000],
    ['285000', 300_000],
    ['300000', 300_000],
    ['2147483648', 300_000],
    ['99999999999999999999', 195_000],
    ['0', 195_000],
    ['-5000', 195_000],
    ['1.5', 195_000],
    ['abc', 195_000],
    ['   ', 195_000],
  ];
  for (const [raw, expectedOpenApiTimeout] of cases) {
    process.env.GIT_NETWORK_TIMEOUT_MS = raw;
    const ctx = await world(t);
    const { status, body: doc } = await ctx.call('/openapi.json');
    assert.equal(status, 200, raw);
    assert.deepEqual(doc.paths['/clone'].post['x-octopus'], { timeout_ms: expectedOpenApiTimeout }, raw);
  }

  // 2. 直接传入超界 networkTimeout 时，openApi() 同样保持 <= 300_000
  assert.deepEqual(openApi(null, { networkTimeout: 999_999 }).paths['/clone'].post['x-octopus'], { timeout_ms: 300_000 });
  assert.deepEqual(openApi(null, { networkTimeout: 100 }).paths['/clone'].post['x-octopus'], { timeout_ms: 16_000 });
  assert.deepEqual(openApi(null, { networkTimeout: Number.MAX_SAFE_INTEGER + 10 }).paths['/clone'].post['x-octopus'], { timeout_ms: 195_000 });

  // 3. 超过 32 位上限的 GIT_NETWORK_TIMEOUT_MS 被夹紧至 285_000，不会在 Node setTimeout 中溢出为 1ms 导致误超时
  process.env.GIT_NETWORK_TIMEOUT_MS = '2147483648';
  const ctx = await world(t);
  const bin = join(ctx.dir, 'bin');
  mkdirSync(bin);
  const mockGit = join(bin, 'git');
  writeFileSync(mockGit, [
    '#!/bin/sh',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    clone) sleep 0.08; echo "ok:clone"; exit 0 ;;',
    '    for-each-ref|reset) exit 0 ;;',
    '  esac',
    'done',
    'exit 0',
  ].join('\n'));
  chmodSync(mockGit, 0o755);
  const priorPath = process.env.PATH;
  process.env.PATH = `${bin}:${priorPath}`;
  t.after(() => { process.env.PATH = priorPath; });

  ok(await ctx.call('/clone', { body: { url: 'https://example.invalid/repo.git', dir: 'repo' } }));
});
