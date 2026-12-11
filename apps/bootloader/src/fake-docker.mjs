#!/usr/bin/env node
// index.test.ts 用的假 docker：容器记在 FAKE_DOCKER_STATE 这个 JSON 文件里，调用逐行记到 FAKE_DOCKER_LOG。
// 和真实 docker 一样：同名容器存在时 run 失败，rm 运行中的容器失败。
// 镜像名决定行为：runfail 模拟 run 报错但留下 created 容器；exit 一启动就退出；其余一直运行。
// FAKE_DOCKER_LOCK_ON_RUN=<目录>：run 时把这个目录改成只读，模拟流程中途状态写不进去。
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const { FAKE_DOCKER_STATE: stateFile, FAKE_DOCKER_LOG: log } = process.env;
const args = process.argv.slice(2);
appendFileSync(log, `${args.join(' ')}\n`);

const containers = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(containers));
const option = name => args[args.indexOf(name) + 1];

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const [command] = args;
if (command === 'ps') {
  const name = /^name=\^\/(.+)\$$/.exec(option('--filter'))[1];
  const container = containers[name];
  if (container) {
    console.log(option('--format')
      .replace('{{.Names}}', name)
      .replace('{{.State}}', container.state)
      .replace(/\{\{\.Label "([^"]+)"\}\}/, (_, label) => container.labels[label] ?? ''));
  }
} else if (command === 'run') {
  if (process.env.FAKE_DOCKER_LOCK_ON_RUN) chmodSync(process.env.FAKE_DOCKER_LOCK_ON_RUN, 0o555);
  const name = option('--name');
  if (containers[name]) fail(`Conflict. The container name "/${name}" is already in use`);
  const image = args.at(-1);
  const repository = image.split(':')[0];
  const label = option('--label');
  const labels = { [label.slice(0, label.indexOf('='))]: label.slice(label.indexOf('=') + 1) };
  containers[name] = { image, labels, state: repository === 'runfail' ? 'created' : repository === 'exit' ? 'exited' : 'running' };
  save();
  if (repository === 'runfail') fail('Bind for 127.0.0.1:1234 failed: port is already allocated');
  console.log('fake-container-id');
} else if (command === 'stop') {
  const name = args.at(-1);
  if (!containers[name]) fail(`No such container: ${name}`);
  if (containers[name].state === 'running') containers[name].state = 'exited';
  save();
} else if (command === 'rm') {
  const name = args.at(-1);
  if (!containers[name]) fail(`No such container: ${name}`);
  if (containers[name].state === 'running') fail(`You cannot remove a running container ${name}`);
  delete containers[name];
  save();
} else {
  fail(`假 docker 不支持：${args.join(' ')}`);
}
