import { createHash, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import ssh2 from 'ssh2';
import { RequestError, workspaceDownload, workspaceParts, workspaceUpload } from './workspace.mjs';

const { Client, utils } = ssh2;
const MAX_BODY = 1536 * 1024;
const MAX_OUTPUT = 256 * 1024;
const MAX_FILE = 1024 * 1024;
const MAX_ENTRIES = 100;
const MAX_TIMEOUT = 25_000;
const DEFAULT_TIMEOUT = 15_000;
const MIN_HIDDEN = 8;
const WORKSPACE = /^[a-z0-9_-]{4,64}$/;
const USER = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/;
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
const invalid = message => new RequestError(400, message);
const sha256 = value => createHash('sha256').update(value).digest();
const str = { type: 'string', minLength: 1, maxLength: 4096 };
const integer = (maximum, defaultValue) => ({ type: 'integer', minimum: 1, maximum, default: defaultValue });
const path = { ...str, description: '远程 SFTP 路径' };
const workspacePath = { ...str, description: '相对于当前 worker 工作区的文件路径' };
const operations = {
  exec: ['POST', '执行远程命令（需审批）', {
    command: str, cwd: { ...str, description: '远程命令工作目录' },
    timeout_ms: integer(MAX_TIMEOUT, DEFAULT_TIMEOUT), max_output_bytes: integer(MAX_OUTPUT, MAX_OUTPUT),
  }, ['command']],
  list: ['GET', '列出远程目录', { path, limit: integer(MAX_ENTRIES, MAX_ENTRIES) }, ['path']],
  read: ['GET', '读取远程文件，或保存到当前工作区的新文件', { path, max_bytes: integer(MAX_FILE, MAX_FILE), workspace_path: workspacePath }, ['path']],
  write: ['POST', '写入远程文件（需审批）', {
    path, content: { type: 'string', maxLength: MAX_FILE, description: 'UTF-8 内容，与 content_base64、workspace_path 三选一' },
    content_base64: { type: 'string', maxLength: Math.ceil(MAX_FILE / 3) * 4, description: 'Base64 内容，与 content、workspace_path 三选一' },
    workspace_path: workspacePath,
  }, ['path']],
};

export function openApi(baseUrl) {
  return {
    openapi: '3.1.0', info: { title: 'ssh', version: '1.0.0', description: '直连 SSH，执行命令和通过 SFTP 交换文件' },
    ...(baseUrl ? { servers: [{ url: baseUrl }] } : {}),
    'x-octopus': { id: 'ssh', workspace: true, options_schema: {
      auth: { mode: 'required', types: ['password', 'key', 'headers'] },
      fields: [
        ...(baseUrl ? [{ name: 'base_url', label: '服务地址', type: 'url', required: true, default: baseUrl }] : []),
        { name: 'host', label: 'SSH 主机', type: 'text', required: true },
        { name: 'port', label: 'SSH 端口', type: 'number', default: 22 },
        { name: 'user', label: 'SSH 用户名', type: 'text', required: true },
        { name: 'host_fingerprint', label: '主机 SHA256 指纹', type: 'text' },
      ],
    } },
    paths: Object.fromEntries(Object.entries(operations).map(([name, [method, summary, properties, required]]) => [
      `/${name}`, { [method.toLowerCase()]: {
        operationId: name, summary,
        responses: { 200: { description: '操作完成' }, 409: { description: '需要确认主机指纹，或工作区目标文件已存在' } },
        ...(method === 'GET' ? { parameters: Object.entries(properties).map(([name, schema]) => ({
          name, in: 'query', required: required.includes(name), schema,
        })) } : { requestBody: { required: true, content: { 'application/json': {
          schema: { type: 'object', properties, required, additionalProperties: false },
        } } } }),
      } },
    ])),
  };
}

function decodeBase64(raw, encoding, message, allowEmpty = false) {
  if (typeof raw !== 'string' || (!raw && !allowEmpty)) throw invalid(message);
  const bytes = Buffer.from(raw, encoding);
  if (bytes.toString(encoding) !== raw) {
    bytes.fill(0);
    throw invalid(message);
  }
  return bytes;
}

function optionsOf(raw) {
  const message = 'SSH 应用选项无效';
  let options;
  try { options = JSON.parse(decodeBase64(raw, 'base64url', message).toString('utf8')); }
  catch { throw invalid(message); }
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalid(message);
  const { host, port = 22, user, host_fingerprint: fingerprint = '' } = options;
  if (typeof host !== 'string' || (!isIP(host) && !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i.test(host))) {
    throw invalid('SSH 主机地址无效');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid('SSH 端口无效');
  if (typeof user !== 'string' || !USER.test(user)) throw invalid('SSH 用户名无效');
  if (typeof fingerprint !== 'string' || (fingerprint !== '' && (!FINGERPRINT.test(fingerprint)
      || Buffer.from(fingerprint.slice(7), 'base64').toString('base64').slice(0, -1) !== fingerprint.slice(7)))) {
    throw invalid('主机指纹须使用 OpenSSH SHA256 格式');
  }
  return { host, port, user, fingerprint };
}

async function bodyOf(request) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new RequestError(415, '请求须为 JSON');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_BODY) throw new RequestError(413, '请求体超过上限');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw invalid('请求体不是有效的 JSON'); }
}

function inputOf(raw, [method, , fields, required]) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('参数必须是对象');
  const result = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!Object.hasOwn(fields, name)) throw invalid('存在不支持的参数');
    const field = fields[name];
    if (field.type === 'integer') {
      const number = method === 'GET' && /^\d{1,7}$/.test(value) ? Number(value) : value;
      if (!Number.isInteger(number) || number < field.minimum || number > field.maximum) throw invalid(`参数 ${name} 无效`);
      result[name] = number;
    } else {
      if (typeof value !== 'string' || value.length < (field.minLength ?? 0) || value.length > field.maxLength
        || (name !== 'content' && value.includes('\0'))
        || (['path', 'cwd', 'workspace_path'].includes(name) && (!value.trim() || /[\x00-\x1f\x7f]/.test(value)))) {
        throw invalid(`参数 ${name} 无效`);
      }
      result[name] = value;
    }
  }
  if (required.some(name => !Object.hasOwn(result, name))) throw invalid('缺少必填参数');
  return result;
}

function credentialOf(headers, user) {
  const auth = headers.authorization;
  const type = headers['x-octopus-auth-type'];
  const encoded = headers['x-octopus-auth-key'];
  const keyUser = headers['x-octopus-auth-username'];
  const encodedPassphrase = headers['x-octopus-auth-passphrase'];
  const buffers = [];
  const decodeSecret = (value, message) => {
    const bytes = decodeBase64(value, 'base64', message);
    buffers.push(bytes);
    return bytes;
  };
  const clear = () => { for (const bytes of buffers) bytes.fill(0); };
  try {
    if ([type, encoded, keyUser, encodedPassphrase].some(value => value !== undefined)) {
      if (type !== 'key' || auth !== undefined || (keyUser !== undefined && keyUser !== user)) throw invalid('私钥认证头无效或用户名与应用不一致');
      const key = decodeSecret(encoded, '私钥编码无效');
      const passphrase = encodedPassphrase === undefined ? undefined : decodeSecret(encodedPassphrase, '私钥口令编码无效');
      const error = 'SSH 私钥无效或口令不正确';
      let parsed;
      try { parsed = utils.parseKey(key, passphrase); }
      catch { throw invalid(error); }
      if (parsed instanceof Error || Array.isArray(parsed) || !parsed.isPrivateKey()) throw invalid(error);
      const keyText = key.toString('utf8');
      return {
        auth: { type: 'publickey', username: user, key: parsed }, clear,
        secrets: [encoded, keyText, ...keyText.split(/\r?\n/).filter(line => line.length >= 16), encodedPassphrase, passphrase?.toString('utf8')],
      };
    }
    if (auth === undefined) throw new RequestError(401, '缺少 SSH 凭证');
    const match = /^Basic (\S+)$/i.exec(auth);
    if (!match) throw invalid('SSH 密码认证头无效');
    const bytes = decodeSecret(match[1], 'SSH 密码认证头无效');
    const colon = bytes.indexOf(58);
    if (colon < 1 || colon === bytes.length - 1 || bytes.subarray(0, colon).toString('utf8') !== user || /[\0\r\n]/.test(bytes.toString('utf8'))) {
      throw invalid('SSH 密码认证头无效或用户名与应用不一致');
    }
    const password = bytes.subarray(colon + 1);
    return { auth: { type: 'password', username: user, password }, clear, secrets: [auth, match[1], bytes.toString('utf8'), password.toString('utf8')] };
  } catch (error) {
    clear();
    throw error;
  }
}

function outputFilter(secrets) {
  const values = [...new Set(secrets.filter(value => typeof value === 'string' && value.length >= MIN_HIDDEN))].sort((a, b) => b.length - a.length);
  const expression = values.length ? new RegExp(values.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
  return {
    overlap: values.length ? Math.max(...values.map(value => Buffer.byteLength(value))) : 0,
    hide: text => expression ? text.replace(expression, '[已隐去]') : text,
    hasSecret: bytes => values.some(value => bytes.includes(value)),
  };
}

const callback = (object, method, ...args) => new Promise((resolve, reject) => {
  object[method](...args, (error, value) => error ? reject(error) : resolve(value));
});
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;

function execute(client, input, filter) {
  const { cwd, command, max_output_bytes: limit = MAX_OUTPUT } = input;
  const script = cwd ? `cd -- ${shellQuote(cwd.startsWith('/') ? cwd : `./${cwd}`)} && {\n${command}\n}` : command;
  return new Promise((resolve, reject) => {
    client.exec(script, (error, stream) => {
      if (error) return reject(error);
      const stdout = [];
      const stderr = [];
      let remaining = limit;
      let truncated = false;
      // 多读一段只供脱敏匹配，避免恰好在输出上限处把凭证切成明文前缀。
      function collect(target) {
        let extra = filter.overlap;
        return chunk => {
          const keep = Math.min(chunk.length, remaining);
          const probe = Math.min(chunk.length - keep, extra);
          if (keep || probe) target.push({ bytes: Buffer.from(chunk.subarray(0, keep + probe)), keep });
          remaining -= keep;
          extra -= probe;
          truncated ||= keep !== chunk.length;
        };
      }
      let outRemaining = limit;
      function text(items) {
        const size = items.reduce((sum, item) => sum + item.keep, 0);
        const raw = Buffer.concat(items.map(item => item.bytes));
        const safe = Buffer.from(filter.hide(raw.toString('utf8')));
        const cap = raw.length > size ? Math.min(size, outRemaining) : outRemaining;
        let end = safe.length;
        if (end > cap) {
          if (raw.length === size) truncated = true;
          end = cap;
          while (end > 0 && (safe[end] & 0xc0) === 0x80) end--;
        }
        outRemaining -= end;
        return safe.subarray(0, end).toString('utf8');
      }
      stream.on('data', collect(stdout));
      stream.stderr.on('data', collect(stderr));
      stream.on('error', reject);
      stream.stderr.on('error', reject);
      stream.once('close', (exit, signal) => {
        if (!Number.isInteger(exit) && !signal) return reject(new Error('SSH channel closed without exit status'));
        const out = text(stdout);
        const err = text(stderr);
        resolve({ stdout: out, stderr: err, exit_code: exit ?? null, signal: signal ? filter.hide(signal) : null, truncated });
      });
      stream.end();
    });
  });
}

async function list(sftp, path, limit, filter) {
  const handle = await callback(sftp, 'opendir', path);
  const entries = [];
  for (;;) {
    let page;
    try { page = await callback(sftp, 'readdir', handle); }
    catch (error) {
      if (error.code !== utils.sftp.STATUS_CODE.EOF) throw error;
      break;
    }
    for (const { filename, attrs } of page) {
      if (entries.length === limit) {
        await callback(sftp, 'close', handle);
        return { entries, truncated: true };
      }
      entries.push({ name: filter.hide(filename.slice(0, 1024)), size: attrs.size ?? null,
        type: attrs.isDirectory() ? 'directory' : attrs.isFile() ? 'file' : attrs.isSymbolicLink() ? 'symlink' : 'other' });
    }
  }
  await callback(sftp, 'close', handle);
  return { entries, truncated: false };
}

async function read(sftp, path, limit, filter) {
  const handle = await callback(sftp, 'open', path, 'r');
  const bytes = Buffer.alloc(limit + filter.overlap);
  let size = 0;
  while (size < bytes.length) {
    const count = await callback(sftp, 'read', handle, bytes, size, Math.min(32 * 1024, bytes.length - size), size);
    if (count === 0) break;
    size += count;
  }
  await callback(sftp, 'close', handle);
  if (filter.hasSecret(bytes.subarray(0, size))) throw new RequestError(422, '远程文件包含当前 SSH 凭证，未返回或保存');
  return { bytes: bytes.subarray(0, Math.min(size, limit)), truncated: size > limit };
}

async function sshRequest(connect, settings, credential, timeout, signal, operate) {
  signal.throwIfAborted();
  const client = connect();
  let hostError;
  let authentication;
  const failed = new Promise((_, reject) => {
    client.on('error', error => {
      reject(hostError ?? (error.level === 'client-authentication'
        ? new RequestError(401, 'SSH 认证失败') : new RequestError(502, 'SSH 连接或操作失败')));
    });
    client.once('close', () => reject(hostError ?? new RequestError(502, 'SSH 连接中断')));
  });
  const abort = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  let onAbort;
  const stopped = new Promise((_, reject) => {
    onAbort = () => reject(signal.aborted ? signal.reason : new RequestError(504, 'SSH 操作超时，远程操作可能仍在运行'));
    abort.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const result = new Promise((resolve, reject) => {
      client.once('ready', () => {
        if (!abort.aborted) operate(client).then(resolve, reject);
      });
      client.connect({
        host: settings.host, port: settings.port, username: settings.user, readyTimeout: 0,
        hostVerifier(key) {
          const fingerprint = `SHA256:${sha256(key).toString('base64').slice(0, -1)}`;
          if (!settings.fingerprint) hostError = new RequestError(409, `请从可信渠道核对主机指纹 ${fingerprint} 后再保存到应用`);
          else if (settings.fingerprint !== fingerprint) hostError = new RequestError(403, 'SSH 主机指纹不匹配');
          return !hostError;
        },
        authHandler(_methods, _partial, next) {
          // 只有主机校验通过才会进入用户认证，且只尝试当前请求指定的一种方式。
          authentication ??= credential.auth;
          const attempt = authentication;
          authentication = false;
          next(attempt);
        },
      });
    });
    return await Promise.race([failed, stopped, result]);
  } finally {
    abort.removeEventListener('abort', onAbort);
    credential.clear();
    credential.auth = false;
    client.destroy();
  }
}

export function createSshServer({ root, baseUrl = 'http://127.0.0.1:8790', token, connect = () => new Client(), logger = console }) {
  if (typeof token !== 'string' || Buffer.byteLength(token) < 32) throw new Error('须配置至少 32 字节的工作区访问令牌');
  const expected = sha256(token);
  const workspaceRoot = realpathSync(root);
  const document = openApi(baseUrl);

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 96 * 1024 }, async (request, response) => {
    function send(status, value) {
      if (status === 413) response.setHeader('Connection', 'close');
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(value));
    }
    const abort = new AbortController();
    response.once('close', () => abort.abort(new RequestError(499, 'SSH 请求已取消')));
    let credential;
    let attempted = false;
    try {
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'GET' && url.pathname === '/healthz') return send(200, { status: 'ok' });
      if (request.method === 'GET' && url.pathname === '/openapi.json') return send(200, document);
      const name = url.pathname.slice(1);
      if (!Object.hasOwn(operations, name)) throw new RequestError(404, 'SSH 操作不存在');
      const operation = operations[name];
      if (request.method !== operation[0]) throw new RequestError(405, '请求方法不受支持');
      const supplied = request.headers['x-octopus-workspace-token'];
      if (typeof supplied !== 'string' || !timingSafeEqual(expected, sha256(supplied))) throw new RequestError(403, '工作区认证失败');
      const key = request.headers['x-octopus-workspace'];
      if (typeof key !== 'string' || !WORKSPACE.test(key)) throw invalid('工作区标识无效');
      const settings = optionsOf(request.headers['x-octopus-options']);
      const query = operation[0] === 'GET';
      const raw = query ? Object.fromEntries(url.searchParams) : await bodyOf(request);
      if (query && url.searchParams.size !== Object.keys(raw).length) throw invalid('查询参数重复');
      const input = inputOf(raw, operation);
      const parts = input.workspace_path === undefined ? undefined : workspaceParts(input.workspace_path);
      credential = credentialOf(request.headers, settings.user);
      const filter = outputFilter([supplied, ...credential.secrets]);
      let upload;
      if (name === 'write') {
        const sources = ['content', 'content_base64', 'workspace_path'].filter(field => Object.hasOwn(input, field));
        if (sources.length !== 1) throw invalid('请在内联内容、Base64 内容和工作区文件中选择一种');
        upload = parts ? workspaceUpload(workspaceRoot, key, parts, MAX_FILE) : input.content !== undefined
          ? Buffer.from(input.content) : decodeBase64(input.content_base64, 'base64', '文件内容不是有效的 Base64', true);
        if (upload.length > MAX_FILE) throw new RequestError(413, '文件超过上传上限');
      }
      attempted = true;
      const result = await sshRequest(connect, settings, credential, input.timeout_ms ?? DEFAULT_TIMEOUT, abort.signal, async client => {
        if (name === 'exec') return execute(client, input, filter);
        const sftp = await callback(client, 'sftp');
        if (name === 'list') return list(sftp, input.path, input.limit ?? MAX_ENTRIES, filter);
        if (name === 'read') return read(sftp, input.path, input.max_bytes ?? MAX_FILE, filter);
        await callback(sftp, 'writeFile', input.path, upload, { mode: 0o600 });
        return { bytes_written: upload.length };
      });
      abort.signal.throwIfAborted();
      if (name === 'read') {
        const { bytes, truncated } = result;
        if (parts) {
          if (truncated) throw new RequestError(413, '远程文件超过下载上限，未写入工作区');
          workspaceDownload(workspaceRoot, key, parts, bytes);
          return send(200, { bytes_read: bytes.length, truncated });
        }
        return send(200, { content_base64: bytes.toString('base64'), bytes_read: bytes.length, truncated });
      }
      if (name === 'exec' && result.exit_code !== 0) {
        logger.error('SSH 远程命令执行失败');
        return send(422, result);
      }
      send(200, result);
    } catch (error) {
      if (attempted || !(error instanceof RequestError)) logger.error('SSH 连接器请求失败');
      if (response.destroyed) return;
      if (error instanceof RequestError) return send(error.status, { error: error.message });
      send(attempted ? 502 : 500, { error: attempted ? 'SSH 连接或操作失败' : 'SSH 连接器请求失败' });
    } finally {
      credential?.clear();
    }
  });
  // 不传递解析异常的 rawPacket，其中可能有尚未解析的认证请求头。
  server.on('clientError', (_error, socket) => socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'));
  return server;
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const socketPath = process.env.SOCKET_PATH?.trim() || '';
  const port = Number(process.env.PORT ?? 8790);
  const server = createSshServer({
    root: process.env.WORKSPACES_ROOT ?? '/workspaces',
    baseUrl: socketPath ? (process.env.OCTOPUS_SSH_BASE_URL || null) : (process.env.OCTOPUS_SSH_BASE_URL ?? `http://127.0.0.1:${port}`),
    token: readFileSync(0, 'utf8').trim(),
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
