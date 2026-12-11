import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { ADMIN, type Auth } from './auth.ts';
import type { Register } from './index.ts';

export function registerUserCmds(register: Register, auth: Auth) {
  register({
    name: 'user.set_password', description: '修改管理员密码', roles: ['user'], risk: 'internal',
    // 不列出未知字段：schema 错误同样不能把误填的密码带回响应。
    schema: z.object({ current_password: z.string(), new_password: z.string() }),
    async execute({ current_password, new_password }) {
      if (!new_password || new_password === ADMIN) throw new CmdError('INVALID_ARGUMENTS', '新密码不能为空或为默认密码');
      let result;
      try {
        result = await auth.setPassword(current_password, new_password);
      } catch {
        // 文件系统和密码文件解析错误可能含敏感内容，仅返回固定错误。
        throw new CmdError('EXECUTION_FAILED', '修改密码失败');
      }
      if (result === 'locked') throw new CmdError('TOO_MANY_ATTEMPTS', '尝试次数过多，请稍后重试');
      if (result === 'incorrect') throw new CmdError('CURRENT_PASSWORD_INCORRECT', '当前密码不正确');
      return { account: ADMIN, changed: true };
    },
  });
}
