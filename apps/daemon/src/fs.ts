// fs.list/read/write/delete：读写调用者 desktop 主目录里的文件，宿主机的文件不经这里。最小版只有目标 local，内置在 daemon 里，经 docker exec 以 desktop 的默认用户执行。
// 见 docs/design.md 第 4.5、8 节。
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { agentOf, LOCAL, type Agent } from './address.ts';
import { MAX_ARTIFACT_BYTES } from './artifact.ts';
import { safePattern } from './connector.ts';
import {
  CONTAINER_GONE,
  DESKTOP_HOME,
  DESKTOP_WORKSPACE,
  DesktopBridgeError,
  FS_FAILED,
  FS_GREP_FN,
  FS_IS_DIR,
  FS_NOT_DIR,
  FS_NOT_EMPTY,
  FS_NOT_FILE,
  FS_NOT_FOUND,
  FS_SYMLINK,
  type Desktop,
  type DesktopFsRequest,
  type Desktops,
} from './desktop.ts';
import { MCP_MAX_TEXT, type Register } from './index.ts';
import type { Store } from './store.ts';
import { ensureActive } from './worker.ts';

// 一次读取的字节窗口。结果经 /mcp 返回时超过 MCP_MAX_TEXT 的部分会被截掉，连同 next_offset，所以内容再按 JSON 转义后的长度截一次。
const READ_WINDOW = 128 * 1024;
const TEXT_BUDGET = MCP_MAX_TEXT - 1000;
const LIST_OUTPUT_MAX = 8 * 1024 * 1024;
const GREP_MAX_FILE_BYTES = 512 * 1024;
const GREP_MAX_FILES = 2000;
const TIMEOUT_MS = 30_000;

export function validateGrepRegex(pattern: string): void {
  if (!safePattern(pattern)) {
    throw new CmdError('INVALID_ARGUMENTS', '正则表达式无效或包含高回溯风险结构，请简化模式或改用字面检索');
  }
}

const NOT_FOUND = FS_NOT_FOUND;
const SYMLINK = FS_SYMLINK;
const NOT_DIR = FS_NOT_DIR;
const IS_DIR = FS_IS_DIR;
const NOT_FILE = FS_NOT_FILE;
const NOT_EMPTY = FS_NOT_EMPTY;
const FAILED = FS_FAILED;

// 参数是 ./ 开头的相对路径，从 docker exec 的工作目录（主目录）算起。realpath -m 解析路径上已有的符号链接，-s 不解析，两者不同说明路径上有符号链接，含最后一段。
const CHECK = `f=$1
[ "$(realpath -ms -- "$f")" = "$(realpath -m -- "$f" 2>/dev/null)" ] || exit ${SYMLINK}`;
const LIST = `${CHECK}
[ -e "$f" ] || exit ${NOT_FOUND}
[ -d "$f" ] || exit ${NOT_DIR}
find "$f" -mindepth 1 -maxdepth 1 -printf '%y/%s/%f\\0' || exit ${FAILED}`;
// 第一行是文件大小，之后是从 offset 起最多 $3 字节。
const READ = `${CHECK}
[ -e "$f" ] || exit ${NOT_FOUND}
[ ! -d "$f" ] || exit ${IS_DIR}
[ -f "$f" ] || exit ${NOT_FILE}
size=$(stat -c %s -- "$f") || exit ${FAILED}
printf '%s\\n' "$size"
dd if="$f" iflag=skip_bytes,count_bytes skip="$2" count="$3" status=none || exit ${FAILED}`;
const WRITE = `${CHECK}
[ ! -d "$f" ] || exit ${IS_DIR}
[ ! -e "$f" ] || [ -f "$f" ] || exit ${NOT_FILE}
d=$(dirname -- "$f")
[ -d "$d" ] || mkdir -p -- "$d" 2>/dev/null || exit ${NOT_DIR}
cat > "$f" 2>/dev/null || exit ${FAILED}`;
const DELETE = `${CHECK}
[ -e "$f" ] || exit ${NOT_FOUND}
if [ -d "$f" ]; then
  [ -z "$(ls -A -- "$f")" ] || exit ${NOT_EMPTY}
  rmdir -- "$f" 2>/dev/null || exit ${FAILED}
else
  rm -f -- "$f" 2>/dev/null || exit ${FAILED}
fi`;

const path = z.string().min(1).max(4096)
  .refine(p => !p.startsWith('/') && !p.includes('\0') && !p.split('/').includes('..'), `路径须相对主目录 ${DESKTOP_HOME}，不能以 / 开头，不能含 .. 或空字符`);
const host = z.string().min(1);
const GREP_FALLBACK = `node -e '
const fs = require("node:fs");
const path = require("node:path");
${FS_GREP_FN}
const req = JSON.parse(fs.readFileSync(0, "utf8"));
const res = runGrep(req);
if (res.code !== 0) process.exit(res.code);
process.stdout.write(res.json);
'`;
const grepResultSchema = z.object({
  matches: z.array(z.object({ path: z.string(), line: z.number(), text: z.string() })),
  truncated: z.boolean(),
  skipped_binary: z.number(),
  files_scanned: z.number(),
});
// JSON 转义后的长度：控制字符、引号、反斜杠会变长。
const TYPES: Record<string, 'file' | 'directory' | 'symlink'> = { f: 'file', d: 'directory', l: 'symlink' };
const escaped = (c: string) => c < ' ' || c === '"' || c === '\\' ? JSON.stringify(c).length - 2 : c.length;

// 截断窗口末尾不完整的 UTF-8 字符，下次从完整的字符开始读。
function wholeChars(data: Buffer) {
  let i = data.length - 1;
  while (i > 0 && i > data.length - 4 && (data[i] & 0xc0) === 0x80) i--;
  const lead = data[i];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return i + need > data.length ? data.subarray(0, i) : data;
}

export function registerFsCmds(
  add: Register,
  store: Store,
  desktops: Pick<Desktops, 'ensure' | 'exec'> & Partial<Pick<Desktops, 'fsCall' | 'invalidate'>>,
) {
  // 在调用者的 desktop 里运行一段脚本：写入的内容经 stdin 传，不出现在本机的进程参数里。stdout 超过 maxOutput 时结束它。
  function run(desktop: Desktop, script: string, args: string[], { input = '', maxOutput = 64 * 1024 } = {}) {
    return new Promise<{ code: number | null; stdout: Buffer; stderr: string; overflow: boolean }>((resolve, reject) => {
      const child = desktops.exec(desktop, script, args);
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      let overflow = false;
      const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= maxOutput) out.push(chunk);
        else if (!overflow) {
          overflow = true;
          child.kill('SIGKILL');
        }
      });
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
      // 脚本提前退出时不读完 stdin，写入报 EPIPE；结果按退出码处理。
      child.stdin.on('error', () => {});
      child.stdin.end(input);
      child.once('error', e => {
        clearTimeout(timer);
        reject(e);
      });
      child.once('close', code => {
        clearTimeout(timer);
        resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), overflow });
      });
    });
  }

  async function open(hostName: string, caller: string, signal: AbortSignal | undefined) {
    const agent = agentOf(store, caller);
    if (hostName !== LOCAL) throw new CmdError('INVALID_ARGUMENTS', `目标不存在：${hostName}`);
    const desktop = await desktops.ensure(agent);
    ensureActive(store, caller, signal);
    return { agent, desktop };
  }

  // 优先走常驻 stdio NDJSON 桥；任何桥接异常/断开自动失效缓存并无缝回退到 desktops.exec。
  async function execFs(
    agent: Agent,
    desktop: Desktop,
    caller: string,
    signal: AbortSignal | undefined,
    req: DesktopFsRequest,
    script: string,
    args: string[],
    opts: { input?: string; maxOutput?: number },
    changes: boolean,
  ) {
    let current = desktop;
    let reensured = false;
    if (desktops.fsCall) {
      try {
        const res = await desktops.fsCall(current, req, TIMEOUT_MS);
        return { code: res.code, stdout: res.stdout, stderr: '', overflow: res.overflow };
      } catch (e) {
        if (!(e instanceof DesktopBridgeError)) {
          desktops.invalidate?.(current.id);
        } else if (!e.beforeReady && !e.containerGone && changes) {
          // 已就绪的桥在写入/删除中途断开：结果不明，不重放。
          desktops.invalidate?.(current.id);
          return { code: null, stdout: Buffer.alloc(0), stderr: e.message, overflow: false };
        } else {
          desktops.invalidate?.(current.id);
          if (e.containerGone) {
            current = await desktops.ensure(agent);
            ensureActive(store, caller, signal);
            reensured = true;
          }
        }
      }
    }
    const result = await run(current, script, args, opts);
    if (result.code !== 0 && CONTAINER_GONE.test(result.stderr) && !reensured) {
      desktops.invalidate?.(current.id);
      current = await desktops.ensure(agent);
      ensureActive(store, caller, signal);
      return run(current, script, args, opts);
    }
    return result;
  }

  // 脚本自己的退出码换成能处理的说明；其余是 docker exec 没起来、连接断了或超时，改动类的结果不明。
  function failure({ code, stderr }: { code: number | null; stderr: string }, file: string, action: string, changes: boolean) {
    const invalid = (message: string) => new CmdError('INVALID_ARGUMENTS', `${message}：${file}`);
    if (code === NOT_FOUND) return invalid('不存在');
    if (code === SYMLINK) return invalid('路径上有符号链接，fs 不跟随，请用 shell.exec 处理');
    if (code === NOT_DIR) return invalid(action === '写入' ? '上级路径中有一段不是目录' : '不是目录');
    if (code === IS_DIR) return invalid(action === '写入' ? '是目录，不能写入' : '是目录，请用 fs.list');
    if (code === NOT_FILE) return invalid('不是普通文件');
    if (code === NOT_EMPTY) return invalid('目录不为空，fs.delete 只删除文件和空目录');
    if (code === FAILED) return new CmdError('EXECUTION_FAILED', `无法${action}，可能没有权限${action === '写入' ? '或空间不足' : ''}：${file}`);
    // 原始错误可能带本机路径，只进日志。
    console.error(`fs ${action}失败，docker exec 退出码 ${code}：${stderr.trim().slice(0, 500)}`);
    if (changes) return new CmdError('EXECUTION_FAILED', `与 desktop 的连接中断，无法确认是否已${action}；这次调用不会重放，请先查看再决定`, { uncertain: true });
    return new Error('无法访问 desktop，请确认 Docker 已运行');
  }

  add({
    name: 'fs.list',
    description: `列出自己 desktop 里一个目录的内容，只列一层，每项给名称、类型和大小（只有文件有大小）。\n目标 local 是你自己的 desktop。path 从主目录 ${DESKTOP_HOME} 算起（共享工作区挂载在 ${DESKTOP_WORKSPACE}，对应相对路径 workspace），不填即主目录；不能以 / 开头，不能含 ..，路径上不能有符号链接。按名称排序，条目太多时只返回前面一部分并标记 truncated。`,
    schema: z.strictObject({ host, path: path.optional() }),
    roles: ['worker'], risk: 'read',
    grantable: true,
    async execute({ host, path = '.' }, { caller, signal }) {
      const { agent, desktop } = await open(host, caller, signal);
      const result = await execFs(agent, desktop, caller, signal, { op: 'list', path: `./${path}`, maxOutput: LIST_OUTPUT_MAX }, LIST, [`./${path}`], { maxOutput: LIST_OUTPUT_MAX }, false);
      if (result.overflow) throw new CmdError('INVALID_ARGUMENTS', `目录条目太多，请用 shell.exec 查看：${path}`);
      if (result.code !== 0) throw failure(result, path, '列出', false);
      const all = result.stdout.toString('utf8').split('\0').filter(Boolean).map(line => {
        const [type, size, ...name] = line.split('/');
        return { name: name.join('/'), type: TYPES[type] ?? 'other', size: type === 'f' ? Number(size) : null };
      }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      const entries = [];
      let used = 0;
      for (const entry of all) {
        used += JSON.stringify(entry).length + 1;
        if (used > TEXT_BUDGET) break;
        entries.push(entry);
      }
      return { path, entries, total: all.length, truncated: entries.length < all.length };
    },
  });

  add({
    name: 'fs.read',
    description: `读取自己 desktop 里的一个 UTF-8 文本文件。\n目标 local 是你自己的 desktop。path 规则同 fs.list。一次最多返回约 ${TEXT_BUDGET} 个字符，没读完时标记 truncated 并给出 next_offset，把它作为 offset 再调用一次继续读。不是 UTF-8 文本的文件报错，请用 shell.exec 处理。`,
    schema: z.strictObject({ host, path, offset: z.int().min(0).optional() }),
    roles: ['worker'], risk: 'read',
    grantable: true,
    async execute({ host, path, offset = 0 }, { caller, signal }) {
      const { agent, desktop } = await open(host, caller, signal);
      const result = await execFs(agent, desktop, caller, signal, { op: 'read', path: `./${path}`, offset, limit: READ_WINDOW }, READ, [`./${path}`, String(offset), String(READ_WINDOW)], { maxOutput: READ_WINDOW + 32 }, false);
      if (result.code !== 0 || result.overflow) throw failure(result, path, '读取', false);
      const newline = result.stdout.indexOf(0x0a);
      const size = Number(result.stdout.subarray(0, newline).toString('utf8'));
      let data = result.stdout.subarray(newline + 1);
      if (data.length > 0 && (data[0] & 0xc0) === 0x80) throw new CmdError('INVALID_ARGUMENTS', `offset ${offset} 不在字符的开头，请用上次返回的 next_offset`);
      if (offset + data.length < size) data = wholeChars(data);
      const binary = () => new CmdError('INVALID_ARGUMENTS', `不是 UTF-8 文本：${path}；二进制文件请用 shell.exec 处理，要留下的用 artifact.save 保存`);
      let text: string;
      try {
        // 保留开头的 BOM：next_offset 按返回内容的字节数算，去掉它会少算 3 个字节。
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
      } catch (e) {
        if (!(e instanceof TypeError)) throw e;
        throw binary();
      }
      if (text.includes('\0')) throw binary();
      let used = 0;
      let end = 0;
      for (const c of text) {
        used += escaped(c);
        if (used > TEXT_BUDGET) break;
        end += c.length;
      }
      const content = text.slice(0, end);
      const next = offset + Buffer.byteLength(content);
      const truncated = next < size;
      return { path, size, offset, content, truncated, next_offset: truncated ? next : null };
    },
  });

  add({
    name: 'fs.write',
    description: `把文本写入自己 desktop 里的一个文件：已有的整个覆盖，缺少的上级目录自动创建。\n目标 local 是你自己的 desktop。path 规则同 fs.list。内容按 UTF-8 写入，不超过 ${MAX_ARTIFACT_BYTES / 1024} KiB。desktop 回收时文件一起消失，要留下的用 artifact.save 保存。`,
    schema: z.strictObject({
      host, path,
      content: z.string().refine(c => Buffer.byteLength(c) <= MAX_ARTIFACT_BYTES, `内容不能超过 ${MAX_ARTIFACT_BYTES / 1024} KiB`),
    }),
    roles: ['worker'], risk: 'recoverable',
    grantable: true,
    async execute({ host, path, content }, { caller, signal }) {
      const { agent, desktop } = await open(host, caller, signal);
      const result = await execFs(agent, desktop, caller, signal, { op: 'write', path: `./${path}`, data: Buffer.from(content, 'utf8').toString('base64') }, WRITE, [`./${path}`], { input: content }, true);
      if (result.code !== 0) throw failure(result, path, '写入', true);
      return { path, size: Buffer.byteLength(content) };
    },
  });

  add({
    name: 'fs.patch',
    description: `在自己 desktop 里的 UTF-8 文本文件中按精确文本块顺序替换内容（全部校验通过后原子写回，任一不匹配不改文件）。\n目标 local 是你自己的 desktop。path 规则同 fs.list。默认要求 old_text 在文件中唯一匹配，匹配多处时须提供更多上下文或设 replace_all: true。单文件不超过 ${MAX_ARTIFACT_BYTES / 1024} KiB。`,
    schema: z.strictObject({
      host,
      path,
      edits: z.array(z.strictObject({
        old_text: z.string().min(1),
        new_text: z.string(),
        replace_all: z.boolean().optional(),
      })).min(1).max(20),
    }),
    roles: ['worker'], risk: 'recoverable',
    grantable: true,
    async execute({ host, path, edits }, { caller, signal }) {
      const { agent, desktop } = await open(host, caller, signal);
      const readLimit = MAX_ARTIFACT_BYTES + 1;
      const result = await execFs(
        agent, desktop, caller, signal,
        { op: 'read', path: `./${path}`, offset: 0, limit: readLimit },
        READ, [`./${path}`, '0', String(readLimit)], { maxOutput: readLimit + 32 }, false,
      );
      if (result.code !== 0 || result.overflow) throw failure(result, path, '读取', false);
      const newline = result.stdout.indexOf(0x0a);
      const size = Number(result.stdout.subarray(0, newline).toString('utf8'));
      if (size > MAX_ARTIFACT_BYTES) throw new CmdError('INVALID_ARGUMENTS', `文件超过 ${MAX_ARTIFACT_BYTES / 1024} KiB，不能使用 fs.patch：${path}`);
      const data = result.stdout.subarray(newline + 1);
      const binary = () => new CmdError('INVALID_ARGUMENTS', `不是 UTF-8 文本，不能使用 fs.patch：${path}`);
      let content: string;
      try {
        content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
      } catch (e) {
        if (!(e instanceof TypeError)) throw e;
        throw binary();
      }
      if (content.includes('\0')) throw binary();

      let replacements = 0;
      for (let i = 0; i < edits.length; i++) {
        const { old_text, new_text, replace_all = false } = edits[i];
        const parts = content.split(old_text);
        const count = parts.length - 1;
        if (count === 0) {
          throw new CmdError('INVALID_ARGUMENTS', `第 ${i + 1} 项未在文件中找到匹配文本块`);
        }
        if (!replace_all && count > 1) {
          throw new CmdError('INVALID_ARGUMENTS', `第 ${i + 1} 项匹配到 ${count} 处，请提供更多上下文或设 replace_all: true`);
        }
        content = parts.join(new_text);
        replacements += count;
      }

      const finalBytes = Buffer.byteLength(content, 'utf8');
      if (finalBytes > MAX_ARTIFACT_BYTES) {
        throw new CmdError('INVALID_ARGUMENTS', `替换后内容超过 ${MAX_ARTIFACT_BYTES / 1024} KiB 上限`);
      }
      const writeResult = await execFs(
        agent, desktop, caller, signal,
        { op: 'write', path: `./${path}`, data: Buffer.from(content, 'utf8').toString('base64') },
        WRITE, [`./${path}`], { input: content }, true,
      );
      if (writeResult.code !== 0) throw failure(writeResult, path, '写入', true);
      return { path, edits_applied: edits.length, replacements, size: finalBytes };
    },
  });

  add({
    name: 'fs.grep',
    description: `在自己 desktop 里的文件或目录中检索文本内容（自动跳过二进制文件与符号链接，带结果上限、深度上限与正则安全检查）。\n目标 local 是你自己的 desktop。path 规则同 fs.list，不填即主目录。默认按字面匹配，设 regex: true 启用正则匹配。`,
    schema: z.strictObject({
      host,
      path: path.optional(),
      pattern: z.string().min(1).max(200),
      regex: z.boolean().optional(),
      case_sensitive: z.boolean().optional(),
      max_results: z.int().min(1).max(200).optional(),
      max_depth: z.int().min(1).max(16).optional(),
    }),
    roles: ['worker'], risk: 'read',
    grantable: true,
    async execute({ host, path = '.', pattern, regex = false, case_sensitive = true, max_results = 50, max_depth = 8 }, { caller, signal }) {
      if (regex) validateGrepRegex(pattern);
      const { agent, desktop } = await open(host, caller, signal);
      const req: DesktopFsRequest = {
        op: 'grep',
        path: `./${path}`,
        pattern,
        regex,
        caseSensitive: case_sensitive,
        maxResults: max_results,
        maxDepth: max_depth,
        maxFileBytes: GREP_MAX_FILE_BYTES,
        maxFiles: GREP_MAX_FILES,
      };
      const result = await execFs(
        agent, desktop, caller, signal,
        req, GREP_FALLBACK, [], { input: JSON.stringify(req), maxOutput: 2 * 1024 * 1024 }, false,
      );
      if (result.code !== 0 || result.overflow) throw failure(result, path, '检索', false);
      const parsed = grepResultSchema.parse(JSON.parse(result.stdout.toString('utf8')));
      const kept = [];
      let used = 0;
      let truncated = parsed.truncated;
      for (const m of parsed.matches) {
        used += JSON.stringify(m).length + 1;
        if (used > TEXT_BUDGET) {
          truncated = true;
          break;
        }
        kept.push(m);
      }
      return {
        path,
        matches: kept,
        total_matches: kept.length,
        truncated,
        skipped_binary: parsed.skipped_binary,
        files_scanned: parsed.files_scanned,
      };
    },
  });

  add({
    name: 'fs.delete',
    description: `删除自己 desktop 里的一个文件或空目录，不递归。不可恢复。\n目标 local 是你自己的 desktop。path 规则同 fs.list。`,
    schema: z.strictObject({ host, path }),
    roles: ['worker'], risk: 'external', reason: '会删除文件，删了不能恢复',
    grantable: true,
    async execute({ host, path }, { caller, signal }) {
      const { agent, desktop } = await open(host, caller, signal);
      const result = await execFs(agent, desktop, caller, signal, { op: 'delete', path: `./${path}` }, DELETE, [`./${path}`], {}, true);
      if (result.code !== 0) throw failure(result, path, '删除', true);
      return { deleted: path };
    },
  });
}
