// 身份：管理员登录（界面，角色 user）与 daemon 签发的 Agent 令牌。见 docs/design.md 第 4.2.1 节。
import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import { parseAgent, userCaller } from './address.ts';
import { ensurePrivateDir, writePrivate } from './state.ts';

export const ADMIN = 'admin';
const DEFAULT_PASSWORD = 'admin';
const PARAMS = { N: 16384, r: 8, p: 1 };
const KEYLEN = 64;
const recordSchema = z.object({ algorithm: z.literal('scrypt'), N: z.int(), r: z.int(), p: z.int(), salt: z.string(), hash: z.string() });
type PasswordRecord = z.output<typeof recordSchema>;

const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');

function derive(password: string, salt: Buffer, options: ScryptOptions) {
  return new Promise<Buffer>((resolve, reject) => scrypt(password, salt, KEYLEN, options, (error, key) => error ? reject(error) : resolve(key)));
}

async function hashPassword(password: string): Promise<PasswordRecord> {
  const salt = randomBytes(16);
  return { algorithm: 'scrypt', ...PARAMS, salt: salt.toString('base64'), hash: (await derive(password, salt, PARAMS)).toString('base64') };
}

export interface Passwords {
  verify(password: string): Promise<boolean>;
  set(password: string): Promise<void>;
  isDefault(): Promise<boolean>;
}

// 管理员密码存状态目录下的 admin-password.json（600），只有 scrypt 哈希和随机盐。
// 没有这个文件时密码为本机默认的 admin。每次校验都重新读文件，改密码后不用重启 daemon。
export function openPasswords(dir: string): Passwords {
  const file = join(dir, 'admin-password.json');
  let fallback: Promise<PasswordRecord> | undefined;
  // JSON.parse 和 zod 的报错带文件片段，这里换成固定文案，免得经日志或启动报错打出去。
  function read() {
    const content = readFileSync(file, 'utf8');
    try {
      return recordSchema.parse(JSON.parse(content));
    } catch {
      throw new Error(`管理员密码文件已损坏：${file}，请运行 pnpm admin set-password 重新设置`);
    }
  }
  async function verify(password: string) {
    const record = existsSync(file) ? read() : await (fallback ??= hashPassword(DEFAULT_PASSWORD));
    const expected = Buffer.from(record.hash, 'base64');
    const actual = await derive(password, Buffer.from(record.salt, 'base64'), { N: record.N, r: record.r, p: record.p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
  return {
    verify,
    isDefault: () => verify(DEFAULT_PASSWORD),
    async set(password) {
      if (!password) throw new Error('密码不能为空');
      const record = await hashPassword(password);
      ensurePrivateDir(dir);
      writePrivate(file, `${JSON.stringify(record)}\n`);
    },
  };
}

export interface AuthOptions {
  passwords: Passwords;
  now?: () => number;
  sessionTtlMs?: number;
  maxFailures?: number;
  lockMs?: number;
}

export type LoginResult = { session: string; expires_at: string; max_age: number } | { failed: true } | { locked_ms: number } | { default_password: true };

// 会话只在内存里，daemon 重启后要重新登录。连续失败 maxFailures 次后锁定 lockMs，锁定期间不校验密码。
export function createAuth({ passwords, now = Date.now, sessionTtlMs = 12 * 3600_000, maxFailures = 5, lockMs = 60_000 }: AuthOptions) {
  const sessions = new Map<string, { account: string; expires: number }>();
  let failures = 0;
  let lockedUntil = 0;
  // 登录逐个处理：并发的猜测也逐次计数，不能趁校验还没结束绕过锁定。
  let queue: Promise<unknown> = Promise.resolve();

  async function attempt(account: string, password: string): Promise<LoginResult> {
    const at = now();
    if (at < lockedUntil) return { locked_ms: lockedUntil - at };
    // 默认密码谁都知道，而 desktop 能连到本机端口：只监听回环地址也拦不住，所以不接受任何登录，也不计失败。
    if (await passwords.isDefault()) return { default_password: true };
    // 账号不对也照样算一次哈希，响应时间不暴露账号是否存在。
    const ok = await passwords.verify(password) && account === ADMIN;
    if (!ok) {
      if (++failures >= maxFailures) {
        failures = 0;
        lockedUntil = now() + lockMs;
      }
      return { failed: true };
    }
    failures = 0;
    for (const [key, session] of sessions) if (session.expires <= at) sessions.delete(key);
    const token = newToken();
    const expires = now() + sessionTtlMs;
    sessions.set(digest(token), { account, expires });
    return { session: token, expires_at: new Date(expires).toISOString(), max_age: Math.floor(sessionTtlMs / 1000) };
  }

  return {
    setPassword(current: string, next: string): Promise<'changed' | 'incorrect' | 'locked'> {
      const result = queue.then(async () => {
        if (now() < lockedUntil) return 'locked' as const;
        if (!await passwords.verify(current)) {
          if (++failures >= maxFailures) {
            failures = 0;
            lockedUntil = now() + lockMs;
          }
          return 'incorrect' as const;
        }
        await passwords.set(next);
        failures = 0;
        return 'changed' as const;
      });
      queue = result.catch(() => undefined);
      return result;
    },
    login(account: string, password: string): Promise<LoginResult> {
      const result = queue.then(() => attempt(account, password));
      queue = result.catch(() => undefined);
      return result;
    },
    // 有效会话返回调用者 user:<账号>。
    caller(token: string) {
      const key = digest(token);
      const session = sessions.get(key);
      if (!session) return undefined;
      if (session.expires > now()) return userCaller(session.account);
      sessions.delete(key);
      return undefined;
    },
    logout(token: string) {
      sessions.delete(digest(token));
    },
  };
}

export type Auth = ReturnType<typeof createAuth>;

// Agent 令牌：每个地址一个，只由可信代码在进程内签发（运行器每一轮开始时签发），没有 HTTP 入口。
// 只在内存里存令牌的哈希；重新签发即作废旧令牌，daemon 重启后全部作废。作废时中止这个令牌的 signal：经它发起、还在途的调用据此不再执行副作用（第 8.2 节）。
export function createAgentTokens() {
  const issued = new Map<string, { address: string; controller: AbortController }>();
  const digests = new Map<string, string>();
  function revoke(address: string) {
    const key = digests.get(address);
    if (key) {
      issued.get(key)?.controller.abort();
      issued.delete(key);
    }
    digests.delete(address);
  }
  return {
    issue(address: string) {
      if (!parseAgent(address)) throw new Error(`不是 Agent 地址：${address}`);
      revoke(address);
      const token = newToken();
      issued.set(digest(token), { address, controller: new AbortController() });
      digests.set(address, digest(token));
      return token;
    },
    revoke,
    caller: (token: string) => issued.get(digest(token))?.address,
    signal: (token: string) => issued.get(digest(token))?.controller.signal,
  };
}

export function isLoopback(host: string) {
  return host === 'localhost' || host === '::1' || (isIPv4(host) && host.startsWith('127.'));
}

// 监听非回环地址时不能用默认密码，免得默认密码随部署暴露出去。返回拒绝原因，没有则可以启动。
export async function listenRefusal(host: string, passwords: Passwords) {
  if (isLoopback(host) || !await passwords.isDefault()) return undefined;
  return `要监听的 ${host} 不是本机回环地址，而管理员密码仍是默认的 admin，已拒绝启动。请先运行 pnpm admin set-password 设置新密码，或改为只监听 127.0.0.1。`;
}
