import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createCatalog } from '@octopus/catalog';
import { fetchDocument, registerFetchApp, resolveFetchAddress } from './fetch-app.ts';
import { openStore } from './store.ts';

async function fixture(t: TestContext) {
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    if (req.url === '/redirect') { res.writeHead(302, { location: 'http://[::1]/private' }).end(); return; }
    if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }).end(); return; }
    if (req.url === '/slow') { res.writeHead(200).write('开始'); return; }
    if (req.url === '/large') { res.end('z'.repeat(24 * 1024)); return; }
    res.setHeader('content-type', 'text/html');
    res.end('<html><head><title>公告 &amp; 通知</title></head><body><script>隐藏</script><style>隐藏</style><noscript>隐藏</noscript><p>第一&#x4E2A;&nbsp;段落</p></body></html>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return new URL(`http://127.0.0.1:${address.port}`);
}

const loopback = { allow_domains: ['127.0.0.1'] };

test('Fetch 拦截私有地址及混合 DNS 结果，显式域名允许且禁止规则优先', async () => {
  const signal = AbortSignal.timeout(1000);
  for (const url of [
    'http://localhost', 'http://a.localhost',
    'http://127.0.0.1', 'http://127.2.3.4', 'http://10.0.0.1', 'http://10.1.0.1',
    'http://172.16.0.1', 'http://192.168.0.1', 'http://192.168.1.1',
    'http://169.254.0.1', 'http://169.254.169.254', 'http://100.64.0.1',
    'http://0.0.0.0', 'http://0.1.0.1',
    'http://[::]', 'http://[::1]', 'http://[fc00::1]', 'http://[fc10::1]', 'http://[fe80::1]',
    'http://[::ffff:127.0.0.1]', 'http://[::ffff:93.184.216.34]',
  ]) {
    await assert.rejects(resolveFetchAddress(new URL(url), [], [], signal), { code: 'FORBIDDEN' }, url);
  }
  for (const ip of ['104.20.23.154', '110.242.69.21', '93.184.216.34', '1.1.1.1']) {
    assert.deepEqual(await resolveFetchAddress(new URL(`https://${ip}`), [], [], signal), { address: ip, family: 4 });
    assert.deepEqual(await resolveFetchAddress(new URL('https://example.com'), [], [], signal, async () => [{ address: ip, family: 4 }]), { address: ip, family: 4 });
  }
  const publicV6 = '2606:2800:220:1:248:1893:25c8:1946';
  assert.deepEqual(await resolveFetchAddress(new URL(`https://[${publicV6}]`), [], [], signal), { address: publicV6, family: 6 });
  assert.deepEqual(await resolveFetchAddress(new URL('https://example.com'), [], [], signal, async () => [{ address: publicV6, family: 6 }]), { address: publicV6, family: 6 });
  await assert.rejects(resolveFetchAddress(new URL('https://example.com'), [], [], signal, async () => [{ address: 'not-an-ip', family: 4 }]), { code: 'FORBIDDEN' });
  const mixed = async () => [{ address: '192.0.2.1', family: 4 }, { address: 'fd12::1', family: 6 }];
  const url = new URL('https://a.b.github.com');
  await assert.rejects(resolveFetchAddress(url, [], [], signal, mixed), { code: 'FORBIDDEN' });
  assert.equal((await resolveFetchAddress(url, ['*.GitHub.COM'], [], signal, mixed)).address, '192.0.2.1');
  await assert.rejects(resolveFetchAddress(url, ['*.github.com'], ['A.B.GITHUB.COM'], signal, mixed), { code: 'FORBIDDEN' });
  await assert.rejects(resolveFetchAddress(new URL('http://evilgithub.com'), ['*.github.com'], [], signal, mixed), { code: 'FORBIDDEN' });
  await assert.rejects(resolveFetchAddress(new URL('http://github.com'), ['*.github.com'], [], signal, mixed), { code: 'FORBIDDEN' });
});

test('Fetch 校验 URL 和每一跳，限制重定向、超时及实际读取字节数', async t => {
  const base = await fixture(t);
  const url = (path: string) => new URL(path, base).href;
  await assert.rejects(fetchDocument(url('/'), {}), { code: 'FORBIDDEN' });
  await assert.rejects(fetchDocument('file:///test', {}), { code: 'INVALID_ARGUMENTS' });
  const embedded = new URL(base);
  embedded.username = 'test';
  await assert.rejects(fetchDocument(embedded.href, loopback), { code: 'INVALID_ARGUMENTS' });
  await assert.rejects(fetchDocument(url('/redirect'), loopback), { code: 'FORBIDDEN' });
  await assert.rejects(fetchDocument(url('/loop'), loopback), { code: 'EXECUTION_FAILED', message: '抓取重定向地址无效或次数过多' });
  await assert.rejects(fetchDocument(url('/slow'), { ...loopback, timeout_sec: 1 }), { code: 'EXECUTION_FAILED', message: '抓取超时' });
  const result = await fetchDocument(url('/large'), { ...loopback, max_kb: 16 });
  assert.equal(result.truncated, true);
  assert.equal(Buffer.byteLength(result.body), 16 * 1024);
});

test('Fetch 代理使用经校验的目标 IP，域名限制也覆盖代理请求', async t => {
  const base = await fixture(t);
  const proxy = createServer();
  const authorities: string[] = [];
  proxy.on('connect', (req, client) => {
    authorities.push(req.url ?? '');
    const upstream = connect(Number(base.port), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      client.pipe(upstream).pipe(client);
    });
    client.on('close', () => upstream.destroy());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const address = proxy.address();
  assert.ok(address && typeof address !== 'string');
  const config = { proxy: `http://127.0.0.1:${address.port}` };
  await assert.rejects(fetchDocument(base.href, config), { code: 'FORBIDDEN' });
  assert.equal((await fetchDocument(base.href, { ...config, ...loopback })).status, 200);
  assert.deepEqual(authorities, [base.host]);
});

test('fetch.get 与 fetch.page 返回文本、标题、状态及脱敏后的地址', async t => {
  const store = openStore(':memory:');
  try {
    const execute = createCatalog({});
    const at = new Date().toISOString();
    store.addApp({ name: 'fetch', kind: 'builtin', connector: null, credential: null, config: loopback, created_at: at, updated_at: at });
    registerFetchApp(execute.register, store);
    const base = await fixture(t);
    const url = new URL('/?query=test', base).href;
    const get = await execute.execute({ name: 'fetch.get', arguments: { url } }, 'worker');
    assert.ok('result' in get);
    const page = await execute.execute({ name: 'fetch.page', arguments: { url } }, 'worker');
    assert.deepEqual(page, { result: { url: base.href, final_url: base.href, status: 200, truncated: false, title: '公告 & 通知', text: '第一个 段落' } });
  } finally {
    store.close();
  }
});
