import { execFile, fork } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { chmodSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const MAX_OUTPUT = 256 * 1024;
const MAX_BODY = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_NETWORK_TIMEOUT_MS = 180_000;
const NETWORK_TIMEOUT_HEADROOM_MS = 15_000;
const MIN_NETWORK_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 285_000;
const WORKSPACE = /^[a-z0-9_-]{4,64}$/;
const USERNAME = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
const str = { type: 'string', minLength: 1, maxLength: 4096 };
const bool = { type: 'boolean' };
const int = (maximum, minimum = 1) => ({ type: 'integer', minimum, maximum });
const paths = { type: 'array', items: str, minItems: 1, maxItems: 100 };
const networkOps = new Set(['clone', 'fetch', 'pull', 'push']);
const operations = {
  status: ['GET', '查看工作区状态', {}],
  diff: ['GET', '查看文件改动', { staged: bool, ref: str, path: str }],
  log: ['GET', '查看提交历史', { limit: int(100), ref: str }],
  branches: ['GET', '列出分支', { all: bool }],
  show: ['GET', '查看指定版本', { ref: str }, ['ref']],
  clone: ['POST', '克隆远端仓库', { url: str, branch: str, depth: int(100000) }],
  fetch: ['POST', '获取远端更新', { remote: str, prune: bool }],
  pull: ['POST', '拉取并更新当前分支', { remote: str, branch: str, rebase: bool }],
  checkout: ['POST', '切换或创建分支', { branch: str, create: bool, start_point: str }, ['branch']],
  commit: ['POST', '提交文件改动', { message: str, paths, all: bool, author_name: str, author_email: str }, ['message']],
  push: ['POST', '推送分支', { remote: str, branch: str, set_upstream: bool }],
};

function parseTimeout(raw, fallback, { min = 1, max = MAX_TIMEOUT_MS } = {}) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'string' && raw.trim() === '') return fallback;
  if (typeof raw !== 'number' && typeof raw !== 'string') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function openApi(baseUrl, { networkTimeout = DEFAULT_NETWORK_TIMEOUT_MS } = {}) {
  const resolvedNetworkTimeout = parseTimeout(networkTimeout, DEFAULT_NETWORK_TIMEOUT_MS, { min: MIN_NETWORK_TIMEOUT_MS, max: MAX_TIMEOUT_MS });
  const workspaceDir = '仓库相对于 worker 工作区 /home/desktop/workspace 的目录。dir 为 myrepo 时，文件可用 workspace/myrepo/... 访问。';
  return {
    openapi: '3.1.0', info: { title: 'git', version: '1.0.0', description: '在 worker 工作区操作 Git 仓库' },
    ...(baseUrl ? { servers: [{ url: baseUrl }] } : {}),
    'x-octopus': { id: 'git', workspace: true, options_schema: {
      auth: { mode: 'optional', types: ['token', 'password', 'key'] },
      fields: [
        ...(baseUrl ? [{ name: 'base_url', label: '服务地址', type: 'url', required: true, default: baseUrl }] : []),
        { name: 'repos', label: '允许仓库', type: 'list' },
      ],
    } },
    components: { securitySchemes: {
      token: { type: 'http', scheme: 'bearer' }, password: { type: 'http', scheme: 'basic' },
      key: { type: 'apiKey', in: 'header', name: 'X-Octopus-Auth-Key' },
    } },
    security: [{}, { token: [] }, { password: [] }, { key: [] }],
    paths: Object.fromEntries(Object.entries(operations).map(([name, [method, summary, fields, required = []]]) => {
      const properties = { dir: { ...str, description: workspaceDir }, ...fields };
      return [`/${name}`, { [method.toLowerCase()]: {
        operationId: name, summary, description: `${summary}。${workspaceDir}`, responses: { 200: { description: 'Git 执行成功' }, 422: { description: 'Git 命令失败' } },
        ...(networkOps.has(name) ? { 'x-octopus': { timeout_ms: resolvedNetworkTimeout + NETWORK_TIMEOUT_HEADROOM_MS } } : {}),
        ...(method === 'GET' ? { parameters: Object.entries(properties).map(([name, schema]) => ({
          name, in: 'query', required: required.includes(name), schema,
        })) } : { requestBody: { required: true, content: { 'application/json': {
          schema: { type: 'object', properties, required, additionalProperties: false },
        } } } }),
      } }];
    })),
  };
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const invalid = message => new RequestError(400, message);

function validateInput(input, operation, query) {
  const [, , fields, required = []] = operation;
  const schema = { dir: str, ...fields };
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('参数必须是对象');
  const parsed = {};
  for (const [name, raw] of Object.entries(input)) {
    if (!Object.hasOwn(schema, name)) throw invalid('存在不支持的参数');
    const field = schema[name];
    let value = raw;
    if (query && field.type === 'boolean' && (raw === 'true' || raw === 'false')) value = raw === 'true';
    if (query && field.type === 'integer' && /^\d{1,6}$/.test(raw)) value = Number(raw);
    if (field.type === 'array') {
      if (!Array.isArray(value) || value.length < field.minItems || value.length > field.maxItems || !value.every(validString)) throw invalid(`参数 ${name} 无效`);
    } else if (field.type === 'integer') {
      if (!Number.isInteger(value) || value < field.minimum || value > field.maximum) throw invalid(`参数 ${name} 无效`);
    } else if (field.type === 'string' ? !validString(value) : typeof value !== 'boolean') {
      throw invalid(`参数 ${name} 无效`);
    }
    parsed[name] = value;
  }
  if (required.some(name => !Object.hasOwn(parsed, name))) throw invalid('缺少必填参数');
  return parsed;
}

const validString = value => typeof value === 'string' && value.length > 0 && value.length <= str.maxLength && !value.includes('\0');

function relativeParts(value) {
  if (isAbsolute(value) || /[\\\x00-\x1f\x7f]/.test(value)) throw invalid('路径须在工作区内');
  const parts = value.split('/').filter(part => part && part !== '.');
  // 拒绝编码的路径遍历，即使当前传输层只解码一次。
  if (parts.some(part => part === '..' || /^(?:\.|%2e){2}$/i.test(part) || /%2f|%5c/i.test(part))) throw invalid('路径须在工作区内');
  return parts;
}

function remoteUrl(value) {
  if (!validString(value) || /^-|[\s\p{Cc}\\]/u.test(value)) throw invalid('Git 远端地址无效');
  const scp = /^git@([a-zA-Z0-9][a-zA-Z0-9.-]*|\[[a-fA-F0-9:]+\]):([^?#]+)$/.exec(value);
  if (scp) {
    const path = scp[2];
    if (path.split('/').some(part => /^(?:\.|%2e){1,2}$/i.test(part) || /%2f/i.test(part))) {
      throw invalid('Git 远端地址不能包含路径遍历');
    }
    return { protocol: 'ssh:', path, normalized: `git@${scp[1].toLowerCase()}:${path}` };
  }
  const url = URL.parse(value);
  if (!/^(?:https?|ssh):\/\//.test(value) || !url?.hostname || url.password || /[?#]/.test(value)
    || (url.username && (url.protocol !== 'ssh:' || !USERNAME.test(url.username)))) {
    throw invalid('Git 远端须使用 HTTP、HTTPS、SSH 或 git@主机:路径，地址不能携带凭证');
  }
  // 拒绝原始路径中的点段与编码点段，避免 Node URL 规范化与 git/libcurl 解析路径不一致。
  const pathStart = value.indexOf('/', value.indexOf('://') + 3);
  const rawPath = pathStart === -1 ? '' : value.slice(pathStart);
  if (rawPath.split('/').some(part => /^(?:\.|%2e){1,2}$/i.test(part) || /%2f/i.test(part))) {
    throw invalid('Git 远端地址不能包含路径遍历');
  }
  return { protocol: url.protocol, path: url.pathname, normalized: url.href };
}

function ref(value) {
  if (/^-|[\s\p{Cc}]/u.test(value)) throw invalid('Git 引用无效');
  return value;
}

function decode64(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw invalid('凭证编码无效');
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) throw invalid('凭证编码无效');
  return decoded.toString('utf8');
}

function decode64Url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalid('应用选项编码无效');
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value) throw invalid('应用选项编码无效');
  return decoded.toString('utf8');
}

function optionsOf(headers) {
  const raw = headers['x-octopus-options'];
  if (raw === undefined) return { repos: new Set() };
  let parsed;
  try { parsed = JSON.parse(decode64Url(raw)); }
  catch (error) {
    if (error instanceof RequestError) throw error;
    throw invalid('应用选项不是有效的 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('应用选项格式无效');
  const reposRaw = parsed.repos;
  if (reposRaw === undefined || reposRaw === null) return { repos: new Set() };
  let lines;
  if (typeof reposRaw === 'string') {
    lines = reposRaw.split(/\r?\n/);
  } else if (Array.isArray(reposRaw) && reposRaw.every(item => typeof item === 'string')) {
    lines = reposRaw.flatMap(item => item.split(/\r?\n/));
  } else {
    throw invalid('允许仓库配置无效');
  }
  const repos = new Set();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    repos.add(remoteUrl(trimmed).normalized);
  }
  return { repos };
}

function credentialOf(headers) {
  const type = headers['x-octopus-auth-type'];
  const auth = headers.authorization;
  if (type !== undefined) {
    const username = headers['x-octopus-auth-username'];
    if (type !== 'key' || auth || (username !== undefined && (typeof username !== 'string' || !USERNAME.test(username)))) throw invalid('私钥认证头无效');
    const encoded = headers['x-octopus-auth-key'];
    const secret = decode64(encoded);
    return { type, username, secret, hidden: [encoded, secret, ...secret.split(/\r?\n/)] };
  }
  if (auth === undefined) return null;
  const match = /^(Basic|Bearer) (\S+)$/i.exec(auth);
  if (!match) throw invalid('认证头无效');
  if (match[1].toLowerCase() === 'bearer') return { type: 'http', username: 'oauth2', secret: match[2], hidden: [auth, match[2]] };
  const decoded = decode64(match[2]);
  const colon = decoded.indexOf(':');
  if (colon < 1 || colon === decoded.length - 1 || /[\0\r\n]/.test(decoded)) throw invalid('密码认证头无效');
  const secret = decoded.slice(colon + 1);
  return { type: 'http', username: decoded.slice(0, colon), secret, hidden: [auth, match[2], decoded, secret] };
}

const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
export const ASKPASS_PATH = resolve(import.meta.dirname, 'askpass');

// Git 会再起 SSH 或 HTTP 子进程，超时或断开时要一起结束，避免请求结束后继续使用凭证。
function runGit(cwd, args, env, timeout, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = fork(new URL(import.meta.url), ['--git-child', ...args], {
      cwd, env, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [],
    });
    let failure;
    function stop(error) {
      failure = error;
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (killError) { if (killError.code !== 'ESRCH') reject(killError); }
    }
    const cancel = () => stop(new RequestError(499, 'Git 请求已取消'));
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => stop(new RequestError(504, 'Git 执行超时')), timeout);
    let result;
    child.on('message', value => {
      if (value.overflow) stop(new RequestError(504, 'Git 输出超过上限'));
      else result = value;
    });
    child.on('error', error => { failure = error; });
    child.once('close', () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (failure) reject(failure);
      else if (result) resolve(result);
      else reject(new RequestError(500, '无法执行 Git 命令'));
    });
  });
}

async function withGit({ tempRoot, timeout, allowedRemotes, appRepos, credential, remote, logger, signal }, action) {
  const protocol = remote?.protocol;
  const normalizedRemote = remote?.normalized;
  const authAllowed = appRepos.size > 0
    ? (allowedRemotes.size > 0 ? allowedRemotes.has(normalizedRemote) : true)
    : allowedRemotes.has(normalizedRemote);
  if (normalizedRemote && credential && (!authAllowed
      || protocol !== (credential.type === 'key' ? 'ssh:' : 'https:'))) {
    throw new RequestError(403, '该远端未获准使用此凭证，或协议不匹配');
  }
  const temp = mkdtempSync(join(tempRoot, 'octopus-git-'));
  const secrets = [...(credential?.hidden ?? [])].filter(Boolean).sort((a, b) => b.length - a.length);
  const hide = text => secrets.reduce((out, secret) => out.replaceAll(secret, '[已隐去]'), text);
  const env = {
    PATH: process.env.PATH, HOME: temp, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: 'http:https:ssh',
  };
  const deadline = Date.now() + timeout;
  try {
    if (protocol === 'ssh:') {
      const ssh = ['ssh', '-F', '/dev/null', '-o', 'IdentityAgent=none', '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=5', '-o', `UserKnownHostsFile=${join(temp, 'known_hosts')}`];
      if (credential?.type === 'key') {
        const keyFile = join(temp, 'key');
        writeFileSync(keyFile, credential.secret, { mode: 0o600 });
        ssh.push('-i', keyFile);
        if (credential.username) ssh.push('-l', credential.username);
      } else ssh.push('-o', 'IdentityFile=none');
      env.GIT_SSH_COMMAND = ssh.map(shellQuote).join(' ');
    }
    if (remote && credential?.type === 'http') {
      Object.assign(env, { GIT_ASKPASS: ASKPASS_PATH, OCTOPUS_GIT_USERNAME: credential.username, OCTOPUS_GIT_SECRET: credential.secret });
    }
    async function git(cwd, args, author = {}, { raw = false } = {}) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new RequestError(504, 'Git 执行超时');
      const result = await runGit(cwd, ['--no-pager', '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.directory=*',
        '-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'submodule.recurse=false', ...args],
        { ...env, ...author }, remaining, signal);
      if (result.exit_code !== 0) throw result;
      return raw ? { stdout: result.stdout, stderr: result.stderr, exit_code: 0 }
        : { stdout: hide(result.stdout), stderr: hide(result.stderr), exit_code: 0 };
    }
    return await action(git, temp);
  } catch (error) {
    logger.error('Git 命令执行失败');
    if (error instanceof RequestError) throw error;
    if (!Number.isInteger(error.exit_code)) throw new RequestError(500, '无法执行 Git 命令');
    return { stdout: hide(error.stdout), stderr: hide(error.stderr), exit_code: error.exit_code };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Linux：逐层固定目录描述符，worker 替换工作树路径时不能把连接器导向另一个工作区。
function openWorktree(root, parts, create) {
  let fd;
  let current = root;
  try {
    if (process.platform === 'linux') {
      fd = openSync(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      current = `/proc/self/fd/${fd}`;
    }
    for (const [index, part] of parts.entries()) {
      const next = join(current, part);
      if (create && index === parts.length - 1) {
        try { mkdirSync(next, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      if (fd !== undefined) {
        const child = openSync(next, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        closeSync(fd);
        fd = child;
        current = `/proc/self/fd/${fd}`;
      } else {
        if (!lstatSync(next).isDirectory() || realpathSync(next) !== next) throw invalid('路径须在工作区内');
        current = next;
      }
    }
    return { cwd: fd === undefined ? current : `/proc/${process.pid}/fd/${fd}`, close: () => { if (fd !== undefined) closeSync(fd); } };
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw invalid('工作区或目录不存在，或路径包含符号链接');
    throw error;
  }
}

function gitArgs(name, input) {
  const branch = input.branch && ref(input.branch);
  const revision = input.ref && ref(input.ref);
  if (input.remote !== undefined && input.remote !== 'origin') throw invalid('远端名称须为 origin');
  switch (name) {
    case 'status': return ['status', '--short', '--branch'];
    case 'diff': return ['diff', '--no-ext-diff', '--no-textconv', ...(input.staged ? ['--cached'] : []), ...(revision ? ['--end-of-options', revision] : []), '--', ...(input.path ? [relativeParts(input.path).join('/') || '.'] : [])];
    case 'log': return ['log', `--max-count=${input.limit ?? 20}`, ...(revision ? ['--end-of-options', revision] : []), '--'];
    case 'branches': return ['branch', '--list', ...(input.all ? ['--all'] : [])];
    case 'show': return ['show', '--no-ext-diff', '--no-textconv', '--end-of-options', revision, '--'];
    case 'fetch': return ['fetch', ...(input.prune ? ['--prune'] : []), '--', 'origin'];
    case 'pull': return ['pull', input.rebase ? '--rebase' : '--ff-only', '--', 'origin', ...(branch ? [branch] : [])];
    case 'checkout':
      if (input.start_point && !input.create) throw invalid('仅创建分支时可指定起点');
      return ['checkout', ...(input.create ? ['-b'] : []), branch, ...(input.start_point ? [ref(input.start_point)] : []), '--'];
    case 'push': return ['push', ...(input.set_upstream ? ['--set-upstream'] : []), '--', 'origin', branch ? `refs/heads/${branch}:refs/heads/${branch}` : 'HEAD'];
  }
}

async function operate(name, input, root, data, settings) {
  const clone = name === 'clone';
  let repositoryRemote;
  if (clone) {
    const url = input.url ?? (settings.appRepos.size === 1 ? [...settings.appRepos][0] : undefined);
    if (!url) throw invalid('请提供要克隆的仓库地址');
    repositoryRemote = remoteUrl(url);
  }
  const inferredDir = repositoryRemote && basename(repositoryRemote.path).replace(/\.git$/, '');
  const parts = relativeParts(input.dir ?? (inferredDir || '.'));
  const repository = join(data, createHash('sha256').update(parts.join('/')).digest('hex'));
  const storedRemote = join(repository, 'remote');
  const metadata = join(repository, 'repo');
  let repositoryUrl = repositoryRemote?.normalized;
  if (!repositoryRemote) {
    try {
      repositoryUrl = readFileSync(storedRemote, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') throw new RequestError(404, '该目录没有由连接器克隆的 Git 仓库');
      if (error.code === 'EISDIR' || error.code === 'ENOTDIR') throw new RequestError(409, '仓库远端记录无效');
      throw error;
    }
    try { repositoryRemote = remoteUrl(repositoryUrl); }
    catch (error) {
      if (!(error instanceof RequestError)) throw error;
      throw new RequestError(409, '仓库远端记录无效');
    }
  }
  if (settings.appRepos.size > 0 && !settings.appRepos.has(repositoryRemote.normalized)) {
    throw new RequestError(403, '仓库不在当前应用允许范围内');
  }
  const remote = networkOps.has(name) ? repositoryRemote : undefined;
  const worktree = openWorktree(root, parts, clone);
  const { cwd } = worktree;
  try {
    return await withGit({ ...settings, remote }, async (git, temp) => {
      const inRepo = (args, author, opts) => git(cwd, [`--git-dir=${metadata}`, '--work-tree=.', ...args], author, opts);
      if (input.branch) await git(temp, ['check-ref-format', `refs/heads/${ref(input.branch)}`]);
      if (clone) {
        if (readdirSync(cwd).length) throw new RequestError(409, '克隆目录须为空');
        try { mkdirSync(repository, { mode: 0o700 }); } catch (error) {
          if (error.code === 'EEXIST') throw new RequestError(409, '该目录已经关联 Git 仓库');
          throw error;
        }
        try {
          const result = await git(temp, ['clone', '--no-checkout', '--separate-git-dir', metadata,
            ...(input.branch ? ['--branch', input.branch] : []),
            ...(input.depth ? [...(input.branch ? [] : ['--no-single-branch']), '--depth', String(input.depth)] : []),
            '--', repositoryUrl, join(temp, 'clone')]);
          const checkout = await inRepo(['for-each-ref', '--count=1', 'refs/heads'], {}, { raw: true });
          if (checkout.stdout) {
            await inRepo(['reset', '--hard', 'HEAD']);
          } else {
            // 远端 HEAD 悬空时 clone 不会生成本地分支，回退检出可用的远端分支。
            const remoteBranches = (await inRepo(['for-each-ref', '--format=%(refname:lstrip=3)', 'refs/remotes/origin'], {}, { raw: true })).stdout
              .split('\n').map(name => name.trim()).filter(name => name && name !== 'HEAD');
            const branchName = ['main', 'master'].find(name => remoteBranches.includes(name)) ?? remoteBranches[0];
            if (branchName) await inRepo(['checkout', '-b', branchName, '--track', `refs/remotes/origin/${branchName}`]);
          }
          writeFileSync(storedRemote, repositoryUrl, { mode: 0o600 });
          return result;
        } catch (error) {
          rmSync(repository, { recursive: true, force: true });
          throw error;
        }
      }
      if (remote) {
        const expected = remote.normalized;
        for (const args of [['remote', 'get-url', 'origin'], ['remote', 'get-url', '--push', 'origin']]) {
          const actual = (await inRepo(args, {}, { raw: true })).stdout.trim();
          let normalizedActual;
          try { normalizedActual = remoteUrl(actual).normalized; }
          catch { throw new RequestError(403, '仓库远端地址与记录不一致'); }
          if (normalizedActual !== expected) throw new RequestError(403, '仓库远端地址与记录不一致');
        }
      }
      if (name === 'commit') {
        if (input.all && input.paths) throw invalid('all 与 paths 只能选择一种');
        if (input.all || input.paths) await inRepo(['add', ...(input.all ? ['--all'] : []), '--', ...(input.paths?.map(path => relativeParts(path).join('/') || '.') ?? ['.'])]);
        const author = {
          ...(input.author_name ? { GIT_AUTHOR_NAME: input.author_name, GIT_COMMITTER_NAME: input.author_name } : {}),
          ...(input.author_email ? { GIT_AUTHOR_EMAIL: input.author_email, GIT_COMMITTER_EMAIL: input.author_email } : {}),
        };
        return inRepo(['-c', 'user.name=Octopus', '-c', 'user.email=octopus@localhost', 'commit', '-m', input.message], author);
      }
      return inRepo(gitArgs(name, input));
    });
  } finally {
    worktree.close();
  }
}

async function bodyOf(request) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new RequestError(415, '请求须为 JSON');
  const chunks = [];
  let bytes = 0;
  // 保留 HTTP 连接以便发出 413，响应之后不再复用连接。
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_BODY) throw new RequestError(413, '请求体超过上限');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw invalid('请求体不是有效的 JSON'); }
}

const digest = value => createHash('sha256').update(value).digest();

export function createGitServer({
  root,
  baseUrl = 'http://127.0.0.1:8789',
  token,
  allowedRemotes = [],
  tempRoot = tmpdir(),
  timeout = DEFAULT_TIMEOUT_MS,
  networkTimeout = parseTimeout(process.env.GIT_NETWORK_TIMEOUT_MS, DEFAULT_NETWORK_TIMEOUT_MS, { min: MIN_NETWORK_TIMEOUT_MS, max: MAX_TIMEOUT_MS }),
  logger = console,
}) {
  if (typeof token !== 'string' || Buffer.byteLength(token) < 32) throw new Error('须配置至少 32 字节的工作区访问令牌');
  const localTimeout = parseTimeout(timeout, DEFAULT_TIMEOUT_MS, { min: 1, max: MAX_TIMEOUT_MS });
  const resolvedNetworkTimeout = parseTimeout(networkTimeout, DEFAULT_NETWORK_TIMEOUT_MS, { min: MIN_NETWORK_TIMEOUT_MS, max: MAX_TIMEOUT_MS });
  const expected = digest(token);
  const workspaceRoot = realpathSync(root);
  const configuredRemotes = new Set(allowedRemotes.map(remote => remoteUrl(remote).normalized));
  const active = new Set();
  const document = openApi(baseUrl, { networkTimeout: resolvedNetworkTimeout });

  return createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (request, response) => {
    function send(status, value) {
      if (status === 413) response.setHeader('Connection', 'close');
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(value));
    }
    try {
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'GET' && url.pathname === '/healthz') return send(200, { status: 'ok' });
      if (request.method === 'GET' && url.pathname === '/openapi.json') return send(200, document);
      const name = url.pathname.slice(1);
      if (!Object.hasOwn(operations, name)) throw new RequestError(404, 'Git 操作不存在');
      const operation = operations[name];
      if (request.method !== operation[0]) throw new RequestError(405, '请求方法不受支持');
      const supplied = request.headers['x-octopus-workspace-token'];
      if (typeof supplied !== 'string' || !timingSafeEqual(expected, digest(supplied))) throw new RequestError(403, '工作区认证失败');
      const key = request.headers['x-octopus-workspace'];
      if (typeof key !== 'string' || !WORKSPACE.test(key)) throw invalid('工作区标识无效');
      const workspace = join(workspaceRoot, key);
      try {
        if (!lstatSync(workspace).isDirectory() || realpathSync(workspace) !== workspace) throw invalid('工作区目录无效');
      } catch (error) {
        if (error.code === 'ENOENT') throw new RequestError(404, '工作区不存在');
        throw error;
      }
      const query = operation[0] === 'GET';
      const params = query ? Object.fromEntries(url.searchParams) : await bodyOf(request);
      if (query && url.searchParams.size !== Object.keys(params).length) throw invalid('查询参数重复');
      const input = validateInput(params, operation, query);
      const options = optionsOf(request.headers);
      const credential = credentialOf(request.headers);
      if (active.has(key)) throw new RequestError(409, '工作区正在执行另一条 Git 命令');
      active.add(key);
      const abort = new AbortController();
      response.once('close', () => abort.abort(new RequestError(499, 'Git 请求已取消')));
      try {
        const result = await operate(name, input, workspace, join(workspaceRoot, '.git-data', key), {
          tempRoot, timeout: networkOps.has(name) ? resolvedNetworkTimeout : localTimeout, allowedRemotes: configuredRemotes, appRepos: options.repos, credential, logger, signal: abort.signal,
        });
        send(result.exit_code === 0 ? 200 : 422, result);
      } finally {
        active.delete(key);
      }
    } catch (error) {
      if (response.destroyed) return;
      if (error instanceof RequestError) return send(error.status, { error: error.message });
      logger.error('Git 连接器请求失败');
      send(500, { error: 'Git 连接器请求失败' });
    }
  });
}

function unlinkSocketIfPresent(socketPath) {
  let stat;
  try { stat = lstatSync(socketPath); } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isSocket()) throw new Error(`拒绝移除非 socket 路径：${socketPath}`);
  unlinkSync(socketPath);
}

if (process.argv[2] === '--git-child' && process.send) {
  execFile('git', process.argv.slice(3), { shell: false, maxBuffer: MAX_OUTPUT }, (error, stdout, stderr) => {
    const result = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? { overflow: true }
      : { stdout, stderr, exit_code: error ? error.code : 0 };
    process.send(result, () => process.disconnect());
  });
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const socketPath = process.env.SOCKET_PATH?.trim() || '';
  const port = Number(process.env.PORT ?? 8789);
  const token = readFileSync(0, 'utf8').trim();
  const server = createGitServer({
    root: resolve(process.env.WORKSPACES_ROOT ?? '/workspaces'),
    baseUrl: socketPath ? (process.env.OCTOPUS_GIT_BASE_URL || null) : (process.env.OCTOPUS_GIT_BASE_URL ?? `http://127.0.0.1:${port}`),
    token,
    allowedRemotes: (process.env.OCTOPUS_GIT_AUTH_REMOTES ?? '').split('\n').map(url => url.trim()).filter(Boolean),
    timeout: DEFAULT_TIMEOUT_MS,
    networkTimeout: parseTimeout(process.env.GIT_NETWORK_TIMEOUT_MS, DEFAULT_NETWORK_TIMEOUT_MS, { min: MIN_NETWORK_TIMEOUT_MS, max: MAX_TIMEOUT_MS }),
  });
  if (socketPath) {
    unlinkSocketIfPresent(socketPath);
    const cleanup = () => { try { unlinkSocketIfPresent(socketPath); } catch {} };
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      server.close(() => { cleanup(); process.exit(0); });
      server.closeAllConnections?.();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    server.on('close', cleanup);
    server.listen(socketPath, () => { chmodSync(socketPath, 0o600); });
  } else {
    server.listen(port, '0.0.0.0');
  }
}
