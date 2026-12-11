// M1 门禁使用的假 Docker。临时容器和卷存为文件，浏览器桥经 NDJSON 应答。
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const state = process.env.FAKE_DOCKER_STATE;
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_DOCKER_LOG, `${args.join(' ')}\n`);

const file = (kind, name) => join(state, `${kind}-${name}.json`);
const entries = kind => readdirSync(state).filter(f => f.startsWith(`${kind}-`)).map(f => JSON.parse(readFileSync(join(state, f), 'utf8')));
const save = (kind, name, labels, running = true, image = '') => writeFileSync(file(kind, name), JSON.stringify(kind === 'container' ? { name, labels, running, image } : { name, labels }));
const option = name => args.flatMap((a, i) => a === name ? [args[i + 1]] : []);
const labelsOf = () => Object.fromEntries(option('--label').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

function list(kind) {
  const filters = option('--filter').map(f => f.slice('label='.length)).map(f => [f.slice(0, f.indexOf('=')), f.slice(f.indexOf('=') + 1)]);
  const format = option('--format')[0];
  for (const e of entries(kind)) {
    if (!filters.every(([k, v]) => e.labels[k] === v)) continue;
    console.log(format.replace(/\{\{\.Label "([^"]+)"\}\}/g, (_, k) => e.labels[k] ?? '').replace(/\{\{\.(Names|Name|ID)\}\}/g, e.name).replace('{{.State}}', e.running === false ? 'exited' : 'running').replace('{{.Image}}', e.image ?? ''));
  }
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const ONE_PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// 浏览器容器里的桥：每行一个 { id, method, params }，每行回一个 { id, result } 或 { id, error }，stdin 结束就退出。
async function bridge() {
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    const { id, method, params } = JSON.parse(line);
    const reply = result => process.stdout.write(`${JSON.stringify({ id, result })}\n`);
    if (method === 'ping') reply({ ok: true });
    else if (method === 'new_page') reply({ page_id: randomUUID(), url: params.url, title: 'Example Domain', snapshot: '- heading "Example Domain"' });
    else if (method === 'screenshot') reply({ page_id: params.page_id, png_base64: process.env.FAKE_BROWSER_PNG || ONE_PIXEL });
    else if (method === 'close_page') reply({ closed: true });
    else process.stdout.write(`${JSON.stringify({ id, error: { code: 'NOT_FOUND', message: `unknown method ${method}` } })}\n`);
  }
}

const [command, sub] = args;
if (command === process.env.FAKE_DOCKER_HANG) {
  appendFileSync(process.env.FAKE_DOCKER_LOG, `hang ${process.pid}\n`);
  setInterval(() => {}, 1_000);
} else if (command === 'info') {
  if (process.env.FAKE_DOCKER_DOWN) fail('Cannot connect to the Docker daemon');
  console.log('27.0.0');
} else if (command === 'image' && sub === 'inspect') {
  if (args.includes(process.env.FAKE_DOCKER_MISSING_IMAGE)) fail(`Error: No such image: ${process.env.FAKE_DOCKER_MISSING_IMAGE}`);
  console.log('sha256:fake');
} else if (command === 'ps') {
  list('container');
} else if (command === 'volume' && sub === 'ls') {
  list('volume');
} else if (command === 'volume' && sub === 'create') {
  save('volume', args.at(-1), labelsOf());
} else if (command === 'volume' && sub === 'rm') {
  for (const name of args.slice(2)) {
    if (!existsSync(file('volume', name))) fail(`Error: No such volume: ${name}`);
    rmSync(file('volume', name));
  }
} else if (command === '__late') {
  const [, name, daemon, labels] = args;
  const alive = () => { try { process.kill(Number(daemon), 0); return true; } catch { return false; } };
  while (alive()) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, Number(process.env.FAKE_DOCKER_LATE)));
  save('container', `${name}-late`, JSON.parse(labels));
} else if ((command === 'container' || command === 'volume') && sub === 'inspect') {
  const found = file(command, args.at(-1));
  if (!existsSync(found)) fail(`Error: No such ${command}: ${args.at(-1)}`);
  const data = JSON.parse(readFileSync(found, 'utf8'));
  if (option('-f')[0]?.includes('.Config.Image')) console.log([data.running !== false, data.image ?? '', JSON.stringify(data.labels)].join('\t'));
  else console.log(`${command === 'container' ? `${data.running !== false} ` : ''}${JSON.stringify(data.labels)}`);
} else if (command === 'rm') {
  for (const name of args.slice(1).filter(a => a !== '-f')) rmSync(file('container', name), { force: true });
} else if (command === 'create') {
  const name = option('--name')[0];
  save('container', name, labelsOf(), false);
  console.log(randomUUID());
} else if (command === 'start') {
  const name = args.at(-1);
  const found = file('container', name);
  if (!existsSync(found)) fail(`Error: No such container: ${name}`);
  const data = JSON.parse(readFileSync(found, 'utf8'));
  save('container', data.name, data.labels, true, data.image);
  console.log(name);
} else if (command === 'run' && args.includes('-d')) {
  const name = option('--name')[0];
  const image = args[args.indexOf('/opt/octopus/bridge.mjs') - 2];
  save('container', name, labelsOf(), true, image);
  console.log(randomUUID());
} else if (command === 'exec') {
  // exec [-i] [-u 用户] [-w 目录] [-e K=V]… <容器> <命令>…
  let i = args[1] === '-i' ? 2 : 1;
  while (['-u', '-w', '-e'].includes(args[i])) i += 2;
  const [name, program, ...rest] = args.slice(i);
  if (!existsSync(file('container', name))) fail(`Error: No such container: ${name}`);
  if (program === 'node' && rest[0] === '/opt/octopus/bridge.mjs' && rest[1] === 'rpc') {
    await bridge();
  }
} else {
  fail(`假 docker 不支持：${args.join(' ')}`);
}
