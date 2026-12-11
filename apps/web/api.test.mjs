// apps/web/api.js：登录、cmd 调用、会话过期和没收到响应时的错误。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi, ApiError, SessionEnded } from './api.js';

function fake(responses) {
  const calls = [];
  let ended = 0;
  const api = createApi({
    onSessionEnd: () => { ended++; },
    async fetch(path, init) {
      calls.push({ path, init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
      const next = responses.shift();
      if (next === 'network') throw new TypeError('network');
      return { ok: next.status < 400, status: next.status, headers: new Headers(next.headers ?? {}), json: async () => next.body };
    },
  });
  return { api, calls, ended: () => ended };
}

test('cmd：发到 /execute，带 request_id 时原样带上，返回 result', async () => {
  const { api, calls } = fake([{ status: 200, body: { result: { ok: 1 } } }, { status: 200, body: { result: [] } }]);
  assert.deepEqual(await api.cmd('channel.post', { channel: 'ch1', body: 'hi' }, 'r-1'), { ok: 1 });
  assert.deepEqual(calls[0].body, { name: 'channel.post', arguments: { channel: 'ch1', body: 'hi' }, request_id: 'r-1' });
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  await api.cmd('project.list');
  assert.deepEqual(calls[1].body, { name: 'project.list', arguments: {} });
});

test('会话过期：401 回登录页，调用方收到 SessionEnded；登录本身的 401 是登录失败', async () => {
  const { api, ended } = fake([
    { status: 401, body: { error: { code: 'UNAUTHENTICATED', message: 'x' } } },
    { status: 401, body: { error: { code: 'LOGIN_FAILED', message: 'x' } } },
  ]);
  await assert.rejects(api.cmd('approval.list'), SessionEnded);
  assert.equal(ended(), 1);
  await assert.rejects(api.login('admin', 'wrong'), e => e instanceof ApiError && e.status === 401 && e.code === 'LOGIN_FAILED');
  assert.equal(ended(), 1);
});

test('错误：带上 Retry-After、uncertain 和 daemon 的原因；没收到响应时状态为 0', async () => {
  const { api } = fake([
    { status: 429, headers: { 'retry-after': '37' }, body: { error: { code: 'TOO_MANY_ATTEMPTS', message: 'm' } } },
    { status: 500, body: { error: { code: 'EXECUTION_FAILED', message: '执行失败', uncertain: true } } },
    'network',
  ]);
  await assert.rejects(api.login('admin', 'x'), e => e.status === 429 && e.retryAfter === 37);
  await assert.rejects(api.cmd('channel.post', {}), e => e.status === 500 && e.uncertain === true && e.detail === '执行失败');
  await assert.rejects(api.cmd('channel.post', {}), e => e instanceof ApiError && e.status === 0 && e.code === 'NETWORK');
});

test('登出：POST /logout，没收到响应也不抛错', async () => {
  const { api, calls } = fake(['network']);
  await api.logout();
  assert.deepEqual([calls[0].path, calls[0].init.method], ['/logout', 'POST']);
});

test('连接器和凭证的引用保护保留 used_by，应用更新原样传递域名数组', async () => {
  const { api, calls } = fake([
    { status: 400, body: { error: { code: 'INVALID_ARGUMENTS', message: '引用中', used_by: ['shop_dev'] } } },
    { status: 200, body: { result: { name: 'fetch' } } },
  ]);
  await assert.rejects(api.cmd('connector.uninstall', { name: 'shop' }), error => error.code === 'INVALID_ARGUMENTS' && error.usedBy[0] === 'shop_dev');
  const config = { allow_domains: ['docs.example.test'] };
  assert.deepEqual(await api.cmd('app.update', { name: 'fetch', config }), { name: 'fetch' });
  assert.deepEqual(calls[1].body, { name: 'app.update', arguments: { name: 'fetch', config } });
});
