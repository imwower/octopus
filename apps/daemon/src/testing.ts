import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import type { Catalog, ExecuteResult } from '@octopus/catalog';
import { workspacesVolume } from './desktop.ts';

export function ok(r: ExecuteResult) {
  assert.ok(!('error' in r), JSON.stringify(r));
  return r.result;
}

export function failed(r: ExecuteResult) {
  assert.ok('error' in r, JSON.stringify(r));
  return r.error;
}

// 以某个调用者的身份调 cmd：先 describe（可见范围和开关），通过了再 execute，同 /execute 入口的顺序。
export function callAs(catalog: Catalog, caller: string, signal?: AbortSignal) {
  return async (name: string, args: unknown, request_id?: string): Promise<ExecuteResult> => {
    const d = catalog.describe(name, caller);
    if ('error' in d) return d;
    return catalog.execute({ name, arguments: args, request_id }, caller, signal);
  };
}

export function removeTestWorkspaceVolume(instance: string, database: string) {
  const name = workspacesVolume(instance, database);
  const volumes = execFileSync('docker', ['volume', 'ls', '--filter', `name=${name}`, '--format', '{{.Name}}'], { encoding: 'utf8' });
  if (volumes.split('\n').includes(name)) execFileSync('docker', ['volume', 'rm', name]);
}
