import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function workspaceParts(path) {
  const parts = path.split('/');
  if (/[\\\x00-\x1f\x7f]|%2e|%2f|%5c/i.test(path) || parts.some(part => !part || part === '.' || part === '..')) {
    throw new RequestError(400, '工作区路径须为不含点段的相对文件路径');
  }
  return parts;
}

function inWorkspace(root, key, parts, action) {
  const directories = [key, ...parts.slice(0, -1)];
  let parent = root;
  let fd;
  try {
    if (process.platform === 'linux') {
      // 固定每层目录，避免 worker 并发替换目录后越出自己的工作区。
      for (const name of [root, ...directories]) {
        const next = openSync(fd === undefined ? name : join(parent, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        if (fd !== undefined) closeSync(fd);
        fd = next;
        parent = `/proc/self/fd/${fd}`;
      }
    } else {
      for (const name of directories) {
        parent = join(parent, name);
        if (!lstatSync(parent).isDirectory() || realpathSync(parent) !== parent) {
          throw new RequestError(400, '工作区路径不能包含符号链接');
        }
      }
    }
    return action(join(parent, parts.at(-1)));
  } catch (error) {
    if (error.code === 'ENOENT') throw new RequestError(404, '工作区文件或目录不存在');
    if (error.code === 'EEXIST') throw new RequestError(409, '工作区文件已存在，请另选路径');
    if (['ENOTDIR', 'ELOOP', 'EISDIR'].includes(error.code)) throw new RequestError(400, '工作区路径无效或包含符号链接');
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function workspaceUpload(root, key, parts, limit) {
  return inWorkspace(root, key, parts, path => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1) throw new RequestError(400, '只能上传工作区内不含链接的普通文件');
      if (info.size > limit) throw new RequestError(413, '工作区文件超过上传上限');
      const bytes = Buffer.alloc(limit + 1);
      let size = 0;
      while (size < bytes.length) {
        const count = readSync(fd, bytes, size, bytes.length - size, size);
        if (count === 0) break;
        size += count;
      }
      if (size > limit) throw new RequestError(413, '工作区文件超过上传上限');
      return bytes.subarray(0, size);
    } finally {
      closeSync(fd);
    }
  });
}

export function workspaceDownload(root, key, parts, bytes) {
  inWorkspace(root, key, parts, path => {
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(fd, bytes);
    } catch (error) {
      const own = fstatSync(fd);
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (current?.ino === own.ino && current.dev === own.dev) unlinkSync(path);
      throw error;
    } finally {
      closeSync(fd);
    }
  });
}
