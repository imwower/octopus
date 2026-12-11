// system.health：设置类、user 专用的系统状态查询（docs/design.md 第 5.4、7 节）。Agent 看不到它。
// 只读清单在 runner 的 READ_ONLY。
import { z } from 'zod';
import type { Register } from './index.ts';

// version 是 bootloader 启动容器时给的镜像引用（OCTOPUS_VERSION）；不经 bootloader 直接运行时没有。
export function registerSystemCmds(add: Register, daemon: { version: string | null; started_at: string }) {
  add({
    name: 'system.health',
    description: '读 daemon 的版本和启动时间。只读。',
    schema: z.strictObject({}),
    roles: ['user'], risk: 'read',
    execute: () => ({ daemon }),
  });
}
