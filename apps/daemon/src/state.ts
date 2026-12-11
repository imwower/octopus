// 状态目录：管理员密码、AI 提供商记录和密钥都放这里，目录和文件只给当前用户访问。
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function stateDir() {
  return process.env.OCTOPUS_STATE_DIR || join(homedir(), '.octopus');
}

// mkdirSync 的 mode 对已存在的目录不生效，所以再 chmod 一次。
export function ensurePrivateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

export function writePrivate(file: string, content: string) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, content, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
}
