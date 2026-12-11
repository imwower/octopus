// 用法：pnpm admin set-password，从 stdin 读新密码（终端里输入不回显；管道输入时去掉末尾一个换行）。密码不经命令行参数。
// pnpm admin desktop-rm <id>，删除一个 desktop 和其中的文件；运行中的 daemon 下次用到时会发现它已不在。
// pnpm admin project-create <名称>，在 OCTOPUS_DB 指定的库里建一个 user 项目和它的 default 频道；运行中的 daemon 不用重启。
import { openPasswords } from './auth.ts';
import { removeDesktop } from './desktop.ts';
import { createProject } from './manage.ts';
import { stateDir } from './state.ts';
import { openStore } from './store.ts';

async function readPipe() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

function readTerminal() {
  process.stderr.write('新密码：');
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  return new Promise<string>((resolve, reject) => {
    let value = '';
    const done = (finish: () => void) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stderr.write('\n');
      finish();
    };
    function onData(text: string) {
      for (const char of text) {
        if (char === '\r' || char === '\n' || char === '\u0004') return done(() => resolve(value));
        if (char === '\u0003') return done(() => reject(new Error('已取消')));
        value = char === '\u007f' || char === '\b' ? value.slice(0, -1) : value + char;
      }
    }
    stdin.on('data', onData);
    stdin.resume();
  });
}

try {
  const [action, ...rest] = process.argv.slice(2);
  if (action === 'desktop-rm' && rest.length === 1) {
    if (!await removeDesktop({ instance: stateDir() }, rest[0])) throw new Error(`desktop 不存在：${rest[0]}`);
    console.log(`已删除 desktop：${rest[0]}`);
  } else if (action === 'project-create' && rest.length === 1) {
    const store = openStore(process.env.OCTOPUS_DB ?? 'octopus.sqlite');
    try {
      const { project, channel } = createProject(store, rest[0]);
      console.log(`已创建项目：${project.id}，频道：${channel.name}`);
    } finally {
      store.close();
    }
  } else if (action === 'set-password' && !rest.length) {
    const password = process.stdin.isTTY ? await readTerminal() : await readPipe();
    await openPasswords(stateDir()).set(password);
    console.log('管理员密码已更新');
  } else {
    throw new Error('用法：admin set-password（从 stdin 读新密码）、admin desktop-rm <id> 或 admin project-create <名称>');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : '执行失败');
  process.exitCode = 1;
}
