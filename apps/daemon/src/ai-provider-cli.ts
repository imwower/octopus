// 用法：pnpm provider import --from claude-d|claude-o；pnpm provider check <id>；pnpm provider list；pnpm provider agent-model <chat|main|worker> <提供商 id>/<模型>
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openAgentModels } from './agent-models.ts';
import { checkProvider, claudeCheckRunner, claudeSources, importProvider, listProviders, openProviders } from './ai-provider.ts';
import { stateDir } from './state.ts';

// 只输出错误信息，不输出堆栈和 cause：导入的错误信息已去掉配置原文。
try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { from: { type: 'string' } } });
  const [action, id, ref] = positionals;
  const providers = openProviders(stateDir());

  if (action === 'import') {
    const from = values.from;
    if (!from || !Object.hasOwn(claudeSources, from)) throw new Error(`--from 须为 ${Object.keys(claudeSources).join(' 或 ')}`);
    console.log(JSON.stringify(importProvider(providers, { ...claudeSources[from], file: join(homedir(), '.config', from, 'settings.json') }), null, 2));
  } else if (action === 'check' && id) {
    console.log(JSON.stringify(await checkProvider(providers, id, claudeCheckRunner()), null, 2));
  } else if (action === 'list') {
    console.log(JSON.stringify(listProviders(providers), null, 2));
  } else if (action === 'agent-model' && ref && (id === 'chat' || id === 'main' || id === 'worker')) {
    // worker 的可用模型设为只有这一个。
    const models = openAgentModels(stateDir(), providers);
    if (id === 'worker') models.setWorkers([ref]);
    else models.set(id, ref);
    console.log(`${id} 的模型已设为 ${ref}`);
  } else {
    throw new Error('用法：provider import --from claude-d|claude-o；provider check <id>；provider list；provider agent-model <chat|main|worker> <提供商 id>/<模型>');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : '执行失败');
  process.exitCode = 1;
}
