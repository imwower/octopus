// system.health / system.config_update：设置类、user 专用的系统状态查询与运行配置（docs/design.md 第 5.4、7 节）。Agent 看不到它们。
// 只读清单在 runner 的 READ_ONLY。
import { z } from 'zod';
import {
  DEFAULT_MAX_UPLOAD_MB,
  getMaxUploadBytes,
  MAX_UPLOAD_MB_CAP,
  MIN_UPLOAD_MB,
  setMaxUploadMb,
} from './artifact.ts';
import type { Register } from './index.ts';
import type { Store } from './store.ts';

export interface SystemCmdOptions {
  store?: Pick<Store, 'getMeta' | 'setMeta'>;
  getMaxUploadBytes?: () => number;
  onConfigChanged?: (config: { max_upload_bytes: number }) => void;
}

// version 是 bootloader 启动容器时给的镜像引用（OCTOPUS_VERSION）；不经 bootloader 直接运行时没有。
export function registerSystemCmds(
  add: Register,
  daemon: { version: string | null; started_at: string },
  options?: SystemCmdOptions,
) {
  const resolveLimit = () => (options?.getMaxUploadBytes ? options.getMaxUploadBytes() : getMaxUploadBytes(options?.store));
  const uploadLimitView = (maxBytes: number) => ({
    max_bytes: maxBytes,
    min_mb: MIN_UPLOAD_MB,
    max_mb: MAX_UPLOAD_MB_CAP,
    default_mb: DEFAULT_MAX_UPLOAD_MB,
  });

  add({
    name: 'system.health',
    description: '读 daemon 的版本、启动时间和系统限制。只读。',
    schema: z.strictObject({}),
    roles: ['user'], risk: 'read',
    execute: () => {
      const max_upload_bytes = resolveLimit();
      return { daemon, max_upload_bytes, upload_limit: uploadLimitView(max_upload_bytes) };
    },
  });

  if (options?.store) {
    const store = options.store;
    add({
      name: 'system.config_update',
      description: '更新系统运行配置（单文件上传上限，单位 MiB，范围 1–1024）。',
      schema: z.strictObject({
        max_upload_mb: z.number().int().min(MIN_UPLOAD_MB).max(MAX_UPLOAD_MB_CAP),
      }),
      roles: ['user'], ownerOnly: true, risk: 'internal',
      execute({ max_upload_mb }) {
        const max_upload_bytes = setMaxUploadMb(store, max_upload_mb);
        options.onConfigChanged?.({ max_upload_bytes });
        return { max_upload_bytes, upload_limit: uploadLimitView(max_upload_bytes) };
      },
    });
  }
}
