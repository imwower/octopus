import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import WebSocket from 'ws';
import { openApiCmds, openApiOptionsSchema } from '../../apps/daemon/src/http-connector.ts';
import { convertSchema, targetSchema, validateAppSchema } from '../../apps/daemon/src/connector.ts';
import { connectorEventFrame } from '../../apps/daemon/src/events.ts';
import { assertSafeBindHost, createSpugServer } from './server.mjs';
import { normalizeRequest } from './client.mjs';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const PERSONAL_TOKEN = 'synthetic-spug-personal-token-001';
const WEB_USER = 'demo_operator';
const WEB_PASS = 'synthetic-spug-pass-001';
const WS_PROTOCOL = 'octopus-http-ws-v1';

function encodeOptions(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function hasForbiddenSchemaKeys(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasForbiddenSchemaKeys);
  if (Object.hasOwn(node, 'pattern') || Object.hasOwn(node, 'patternProperties')) return true;
  return Object.values(node).some(hasForbiddenSchemaKeys);
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const addr = server.address();
  return addr.port;
}

async function createMockSpug(t) {
  let activeWebToken = 'web-token-initial';
  let loginCalls = 0;
  let forceExpireNextWebCall = false;
  let executeCalls = 0;
  let reviewCalls = 0;
  let submitCalls = 0;
  let nextReqId = 102;
  let executeDelayMs = 0;
  let execPollsAfterDispatch = new Map();
  const personalRequestQueries = [];

  const requests = new Map([
    ['100', {
      id: 100,
      deploy_id: 10,
      app_key: 'demo_api',
      env_key: 'staging',
      branch: 'main',
      commit: COMMIT_A,
      status: '0',
      status_alias: 'pending_review',
      approver_ids: [1, 2],
      reason: '',
      message: 'Initial release',
      created_by: 'alice',
    }],
    ['101', {
      id: 101,
      deploy_id: 10,
      app_key: 'demo_api',
      env_key: 'staging',
      branch: 'release/1.0',
      commit: COMMIT_B,
      status: '1',
      status_alias: 'approved',
      approver_ids: [1],
      reason: 'LGTM',
      message: 'Approved release',
      created_by: 'bob',
      reviewed_by: 'approver_1',
    }],
  ]);

  const sendJson = (res, status, data) => {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  };

  const readBody = async req => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;

    // Web login
    if (req.method === 'POST' && path === '/api/account/login/') {
      loginCalls += 1;
      const body = await readBody(req);
      if (body.username !== WEB_USER || body.password !== WEB_PASS) {
        sendJson(res, 401, { data: null, error: 'Invalid credentials' });
        return;
      }
      activeWebToken = `web-token-${loginCalls}`;
      sendJson(res, 200, {
        data: { id: 7, username: WEB_USER, nickname: 'Demo Operator', is_supper: false, access_token: activeWebToken },
        error: '',
      });
      return;
    }

    // Personal API routes
    if (path.startsWith('/api/apis/personal/')) {
      if (req.headers.authorization !== `Bearer ${PERSONAL_TOKEN}`) {
        sendJson(res, 401, { error: 'Unauthorized personal token' });
        return;
      }
      if (req.method === 'GET' && path === '/api/apis/personal/me/') {
        sendJson(res, 200, {
          data: { id: 1, username: 'ci_bot', nickname: 'CI Bot', scopes: ['deploy:read', 'deploy:write'], secret_token: 'must-be-stripped' },
          error: '',
        });
        return;
      }
      if (req.method === 'GET' && path === '/api/apis/personal/targets/') {
        sendJson(res, 200, {
          data: [
            { deploy_id: 10, app_key: 'demo_api', app_name: 'Demo API', env_key: 'staging', env_name: 'Staging', is_audit: true, host_private_key: 'SHOULD_STRIP' },
            { deploy_id: 11, app_key: 'demo_web', app_name: 'Demo Web', env_key: 'prod', env_name: 'Prod', is_audit: true, ssh_key: 'SHOULD_STRIP' },
          ],
          error: '',
        });
        return;
      }
      if (req.method === 'GET' && path === '/api/apis/personal/targets/10/versions/') {
        const kind = url.searchParams.get('kind');
        const items = kind === 'branches'
          ? [{ name: 'main' }, { name: 'release/1.0' }]
          : kind === 'tags'
            ? [{ name: 'v1.0.0' }]
            : [{ id: COMMIT_A, message: 'feat: init' }];
        sendJson(res, 200, { data: items, error: '' });
        return;
      }
      if (req.method === 'GET' && path === '/api/apis/personal/targets/10/approvers/') {
        sendJson(res, 200, {
          data: [{ id: 1, username: 'lead_a', nickname: 'Lead A', password: 'secret' }],
          error: '',
        });
        return;
      }
      if (req.method === 'POST' && path === '/api/apis/personal/deploy/') {
        const body = await readBody(req);
        if (body.execute === false) {
          sendJson(res, 200, {
            data: {
              deploy_id: body.deploy_id ?? 10,
              app_key: body.app ?? 'demo_api',
              env_key: body.env ?? 'staging',
              branch: body.branch,
              commit: body.commit ?? COMMIT_A,
              is_audit: true,
              approvers: [{ id: 1, username: 'lead_a', nickname: 'Lead A' }],
            },
            error: '',
          });
          return;
        }
        submitCalls += 1;
        const id = nextReqId++;
        const created = {
          id,
          deploy_id: body.deploy_id ?? 10,
          app_key: body.app ?? 'demo_api',
          env_key: body.env ?? 'staging',
          branch: body.branch,
          commit: body.commit,
          status: '0',
          status_alias: 'pending_review',
          approver_ids: body.approver_ids ?? [1],
          reason: '',
          message: body.message ?? '',
        };
        requests.set(String(id), created);
        sendJson(res, 200, { data: created, error: '' });
        return;
      }
      if (req.method === 'GET' && path === '/api/apis/personal/requests/') {
        personalRequestQueries.push(Object.fromEntries(url.searchParams.entries()));
        if (url.searchParams.has('page') || url.searchParams.has('page_size')) {
          sendJson(res, 400, { error: '查询参数错误或重复' });
          return;
        }
        const limit = url.searchParams.get('limit') === null ? 50 : Number(url.searchParams.get('limit'));
        const offset = url.searchParams.get('offset') === null ? 0 : Number(url.searchParams.get('offset'));
        const all = [...requests.values()];
        sendJson(res, 200, {
          data: { items: all.slice(offset, offset + limit), limit, offset, has_more: offset + limit < all.length },
          error: '',
        });
        return;
      }
      const getReq = /^\/api\/apis\/personal\/requests\/([^/]+)\/$/.exec(path);
      if (req.method === 'GET' && getReq) {
        const item = requests.get(getReq[1]);
        if (!item) { sendJson(res, 404, { error: 'Not found' }); return; }
        if (execPollsAfterDispatch.has(getReq[1])) {
          const left = execPollsAfterDispatch.get(getReq[1]) - 1;
          if (left <= 0) {
            execPollsAfterDispatch.delete(getReq[1]);
            item.status = '3';
            item.status_alias = 'succeeded';
          } else {
            execPollsAfterDispatch.set(getReq[1], left);
          }
        }
        sendJson(res, 200, { data: item, error: '' });
        return;
      }
      const revReq = /^\/api\/apis\/personal\/requests\/([^/]+)\/review\/$/.exec(path);
      if (req.method === 'POST' && revReq) {
        reviewCalls += 1;
        const item = requests.get(revReq[1]);
        if (!item) { sendJson(res, 404, { error: 'Not found' }); return; }
        const body = await readBody(req);
        item.status = body.decision === 'approve' ? '1' : '-1';
        item.status_alias = body.decision === 'approve' ? 'approved' : 'rejected';
        item.reason = body.reason ?? '';
        item.reviewed_by = body.actor_external_id ?? 'reviewer';
        sendJson(res, 200, { data: item, error: '' });
        return;
      }
      const execReq = /^\/api\/apis\/personal\/requests\/([^/]+)\/execute\/$/.exec(path);
      if (req.method === 'POST' && execReq) {
        executeCalls += 1;
        if (executeDelayMs > 0) await new Promise(r => setTimeout(r, executeDelayMs));
        const item = requests.get(execReq[1]);
        if (!item) { sendJson(res, 404, { error: 'Not found' }); return; }
        item.status = '2';
        item.status_alias = 'deploying';
        execPollsAfterDispatch.set(execReq[1], 2);
        sendJson(res, 200, { data: item, error: '' });
        return;
      }
    }

    // Custom review path test
    const customRev = /^\/api\/custom\/review\/([^/]+)$/.exec(path);
    if (req.method === 'POST' && customRev) {
      reviewCalls += 1;
      const item = requests.get(customRev[1]);
      const body = await readBody(req);
      item.status = body.decision === 'approve' ? '1' : '-1';
      item.reason = body.reason ?? '';
      sendJson(res, 200, { data: item, error: '' });
      return;
    }

    // Web API routes (X-Token)
    if (path.startsWith('/api/')) {
      if (forceExpireNextWebCall) {
        forceExpireNextWebCall = false;
        sendJson(res, 401, { data: null, error: 'Token expired' });
        return;
      }
      if (req.headers['x-token'] !== activeWebToken) {
        sendJson(res, 401, { data: null, error: 'Unauthorized X-Token' });
        return;
      }
      if (req.method === 'GET' && path === '/api/account/self/') {
        sendJson(res, 200, { data: { id: 7, username: WEB_USER, nickname: 'Demo Operator', is_supper: false }, error: '' });
        return;
      }
      if (req.method === 'GET' && path === '/api/app/deploy/') {
        sendJson(res, 200, {
          data: [{ id: 10, app_key: 'demo_api', app_name: 'Demo API', env_key: 'staging', env_name: 'Staging', is_audit: true }],
          error: '',
        });
        return;
      }
      if (req.method === 'GET' && path === '/api/app/deploy/10/versions/') {
        sendJson(res, 200, { data: [{ id: COMMIT_A }], error: '' });
        return;
      }
      if (req.method === 'GET' && path === '/api/app/deploy/10/approvers/') {
        sendJson(res, 200, { data: [{ id: 1, username: 'lead_a', nickname: 'Lead A' }], error: '' });
        return;
      }
      if (req.method === 'GET' && path === '/api/deploy/request/') {
        sendJson(res, 200, { data: [...requests.values()], error: '' });
        return;
      }
      if (req.method === 'PATCH' && path === '/api/deploy/request/') {
        reviewCalls += 1;
        const body = await readBody(req);
        const item = requests.get(String(body.id));
        if (!item) { sendJson(res, 404, { error: 'Not found' }); return; }
        item.status = body.is_pass ? '1' : '-1';
        item.status_alias = body.is_pass ? 'approved' : 'rejected';
        item.reason = body.reason ?? '';
        sendJson(res, 200, { data: item, error: '' });
        return;
      }
      const webReq = /^\/api\/deploy\/request\/([^/]+)\/$/.exec(path);
      if (req.method === 'GET' && webReq) {
        const item = requests.get(webReq[1]);
        if (!item) { sendJson(res, 404, { error: 'Not found' }); return; }
        sendJson(res, 200, { data: item, error: '' });
        return;
      }
      if (req.method === 'POST' && webReq) {
        executeCalls += 1;
        const item = requests.get(webReq[1]);
        item.status = '3';
        item.status_alias = 'succeeded';
        sendJson(res, 200, { data: item, error: '' });
        return;
      }
    }

    sendJson(res, 404, { error: `Unhandled mock route ${req.method} ${path}` });
  });

  const port = await listen(t, server);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    getCounts: () => ({ loginCalls, executeCalls, reviewCalls, submitCalls }),
    getPersonalRequestQueries: () => personalRequestQueries,
    triggerWeb401Once: () => { forceExpireNextWebCall = true; },
    setExecuteDelayMs: ms => { executeDelayMs = ms; },
  };
}

test('OpenAPI 3.1 schema passes Octopus openApiCmds, convertSchema, targetSchema, and validateAppSchema', async t => {
  const spugServer = createSpugServer();
  const port = await listen(t, spugServer);
  const res = await fetch(`http://127.0.0.1:${port}/openapi.json`);
  assert.equal(res.status, 200);
  const doc = await res.json();

  assert.equal(doc.openapi, '3.1.0');
  assert.equal(doc['x-octopus'].id, 'spug');
  assert.deepEqual(doc['x-octopus'].ws, { path: '/ws', protocol: WS_PROTOCOL });

  const optionsSchema = validateAppSchema(openApiOptionsSchema(doc), ['token', 'password', 'headers', 'key']);
  assert.equal(optionsSchema.auth.mode, 'required');
  assert.deepEqual(optionsSchema.events, ['spug.request.created', 'spug.request.reviewed', 'spug.deploy.finished']);
  assert.ok(!optionsSchema.fields.some(f => f.name === 'base_url'));

  const cmds = openApiCmds(doc);
  assert.equal(cmds.length, 10);
  let readCount = 0;
  let writeCount = 0;

  for (const cmd of cmds) {
    assert.notEqual(cmd.supported, false, `${cmd.name} should be supported`);
    assert.equal(hasForbiddenSchemaKeys(cmd.input_schema), false, `${cmd.name} must not contain pattern/patternProperties`);
    const target = targetSchema(cmd.input_schema);
    assert.ok(target, `${cmd.name} targetSchema failed`);
    assert.ok(convertSchema(cmd.input_schema), `${cmd.name} convertSchema failed`);
    if (cmd.op.startsWith('GET ')) {
      readCount += 1;
    } else {
      assert.equal(cmd.op.startsWith('POST '), true);
      writeCount += 1;
    }
  }
  assert.equal(readCount, 7);
  assert.equal(writeCount, 3);

  const execCmd = cmds.find(c => c.name === 'request_execute');
  assert.equal(execCmd?.timeout_ms, 300000);
});

test('healthz and personal mode endpoints, sensitive field stripping, deploy_submit validation & dedupe_open', async t => {
  const mock = await createMockSpug(t);
  const spugServer = createSpugServer({ pollWaitMs: 25, allowHosts: ['127.0.0.1'] });
  const port = await listen(t, spugServer);
  const headers = {
    authorization: `Bearer ${PERSONAL_TOKEN}`,
    'x-octopus-options': encodeOptions({ upstream_url: mock.baseUrl, api_mode: 'personal' }),
  };

  // healthz requires no auth
  const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { ok: true, connector: 'spug' });

  // me (strips secret_token)
  const meRes = await fetch(`http://127.0.0.1:${port}/me`, { headers });
  assert.equal(meRes.status, 200);
  const me = await meRes.json();
  assert.equal(me.username, 'ci_bot');
  assert.equal('secret_token' in me, false);

  // targets_list (strips host_private_key / ssh_key)
  const targetsRes = await fetch(`http://127.0.0.1:${port}/targets?app=demo_api`, { headers });
  assert.equal(targetsRes.status, 200);
  const targets = await targetsRes.json();
  assert.equal(targets.items.length, 1);
  assert.equal(targets.items[0].deploy_id, 10);
  assert.equal('host_private_key' in targets.items[0], false);

  // target_versions & target_approvers & deploy_preview
  const versRes = await fetch(`http://127.0.0.1:${port}/targets/10/versions?kind=branches`, { headers });
  assert.equal(versRes.status, 200);
  assert.equal((await versRes.json()).items.length, 2);

  const appRes = await fetch(`http://127.0.0.1:${port}/targets/10/approvers`, { headers });
  assert.equal(appRes.status, 200);
  const approvers = await appRes.json();
  assert.equal(approvers.items[0].username, 'lead_a');
  assert.equal('password' in approvers.items[0], false);

  const previewRes = await fetch(`http://127.0.0.1:${port}/deploy/preview?deploy_id=10&branch=main&commit=${COMMIT_A}`, { headers });
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json();
  assert.equal(preview.is_audit, true);
  assert.equal(preview.commit, COMMIT_A);

  // deploy_submit rejects non-40-char hex commit
  const badSubmit = await fetch(`http://127.0.0.1:${port}/deploy/submit`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ deploy_id: 10, branch: 'main', commit: 'shortsha' }),
  });
  assert.equal(badSubmit.status, 400);

  // deploy_submit dedupe_open returns existing open request (100) idempotently
  const dedupedRes = await fetch(`http://127.0.0.1:${port}/deploy/submit`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ deploy_id: 10, branch: 'main', commit: COMMIT_A }),
  });
  assert.equal(dedupedRes.status, 200);
  const deduped = await dedupedRes.json();
  assert.equal(deduped.deduplicated, true);
  assert.equal(deduped.request.id, '100');
  assert.equal(mock.getCounts().submitCalls, 0);

  // deploy_submit creates new request for new commit
  const commitC = 'c'.repeat(40);
  const createdRes = await fetch(`http://127.0.0.1:${port}/deploy/submit`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ deploy_id: 10, branch: 'main', commit: commitC, message: 'New build' }),
  });
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json();
  assert.equal(created.deduplicated, false);
  assert.equal(created.request.commit, commitC);
  assert.equal(mock.getCounts().submitCalls, 1);
});

test('request_review enforces expected_commit 409, idempotency, custom review_path, and never triggers execute', async t => {
  const mock = await createMockSpug(t);
  const spugServer = createSpugServer({ pollWaitMs: 25, allowHosts: ['127.0.0.1'] });
  const port = await listen(t, spugServer);
  const headers = {
    authorization: `Bearer ${PERSONAL_TOKEN}`,
    'x-octopus-options': encodeOptions({
      upstream_url: mock.baseUrl,
      api_mode: 'personal',
      review_path: '/api/custom/review/{request_id}',
    }),
    'content-type': 'application/json',
  };

  // Mismatched expected_commit -> 409
  const mismatch = await fetch(`http://127.0.0.1:${port}/requests/100/review`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ decision: 'approve', expected_commit: COMMIT_B }),
  });
  assert.equal(mismatch.status, 409);

  // Approve 100 (0 -> 1)
  const approved = await fetch(`http://127.0.0.1:${port}/requests/100/review`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ decision: 'approve', expected_commit: COMMIT_A, reason: 'Approved in test' }),
  });
  assert.equal(approved.status, 200);
  const appBody = await approved.json();
  assert.equal(appBody.idempotent, false);
  assert.equal(appBody.request.status, '1');
  assert.equal(mock.getCounts().executeCalls, 0);

  // Repeating approve on status=1 returns 200 idempotent: true without calling upstream review again
  const repeat = await fetch(`http://127.0.0.1:${port}/requests/100/review`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ decision: 'approve', expected_commit: COMMIT_A }),
  });
  assert.equal(repeat.status, 200);
  const repBody = await repeat.json();
  assert.equal(repBody.idempotent, true);
  assert.equal(mock.getCounts().reviewCalls, 1);
  assert.equal(mock.getCounts().executeCalls, 0);
});

test('request_execute enforces status=1, expected_commit, wait polling, and already_dispatched idempotency', async t => {
  const mock = await createMockSpug(t);
  const spugServer = createSpugServer({ pollWaitMs: 20, allowHosts: ['127.0.0.1'] });
  const port = await listen(t, spugServer);
  const headers = {
    authorization: `Bearer ${PERSONAL_TOKEN}`,
    'x-octopus-options': encodeOptions({ upstream_url: mock.baseUrl, api_mode: 'personal' }),
    'content-type': 'application/json',
  };

  // Request 100 is still pending review (status=0) -> 409
  const notApproved = await fetch(`http://127.0.0.1:${port}/requests/100/execute`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(notApproved.status, 409);

  // Request 101 is approved (status=1), mismatch commit -> 409
  const wrongCommit = await fetch(`http://127.0.0.1:${port}/requests/101/execute`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ expected_commit: COMMIT_A }),
  });
  assert.equal(wrongCommit.status, 409);

  // Execute 101 with wait: true -> polls until terminal succeeded (status=3)
  const execRes = await fetch(`http://127.0.0.1:${port}/requests/101/execute`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ expected_commit: COMMIT_B, wait: true, timeout_sec: 10 }),
  });
  assert.equal(execRes.status, 200);
  const execBody = await execRes.json();
  assert.equal(execBody.already_dispatched, false);
  assert.equal(execBody.request.status, '3');
  assert.equal(execBody.request.terminal, true);
  assert.equal(execBody.request.success, true);
  assert.equal(mock.getCounts().executeCalls, 1);

  // Calling execute again on succeeded request returns already_dispatched: true without re-triggering
  const replayRes = await fetch(`http://127.0.0.1:${port}/requests/101/execute`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ expected_commit: COMMIT_B }),
  });
  assert.equal(replayRes.status, 200);
  const replayBody = await replayRes.json();
  assert.equal(replayBody.already_dispatched, true);
  assert.equal(mock.getCounts().executeCalls, 1);
});

test('web mode logs in via Basic Auth, caches X-Token, refreshes single-flight on 401, and reviews via PATCH', async t => {
  const mock = await createMockSpug(t);
  const spugServer = createSpugServer({ pollWaitMs: 20, allowHosts: ['127.0.0.1'] });
  const port = await listen(t, spugServer);
  const headers = {
    authorization: `Basic ${Buffer.from(`${WEB_USER}:${WEB_PASS}`).toString('base64')}`,
    'x-octopus-options': encodeOptions({ upstream_url: mock.baseUrl, api_mode: 'web' }),
  };

  // First call logs in once
  const me1 = await fetch(`http://127.0.0.1:${port}/me`, { headers });
  assert.equal(me1.status, 200);
  assert.equal((await me1.json()).mode, 'web');
  assert.equal(mock.getCounts().loginCalls, 1);

  // Second call reuses cached X-Token
  const preview = await fetch(`http://127.0.0.1:${port}/deploy/preview?app=demo_api&env=staging&branch=main`, { headers });
  assert.equal(preview.status, 200);
  assert.equal((await preview.json()).commit, COMMIT_A);
  assert.equal(mock.getCounts().loginCalls, 1);

  // Force 401 -> single-flight refresh & retry succeeds
  mock.triggerWeb401Once();
  const rev = await fetch(`http://127.0.0.1:${port}/requests/100/review`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'reject', reason: 'Hold release' }),
  });
  assert.equal(rev.status, 200);
  assert.equal((await rev.json()).request.status, '-1');
  assert.equal(mock.getCounts().loginCalls, 2);
});

test('WebSocket octopus-http-ws-v1 supports http_request and polling event emission', async t => {
  const mock = await createMockSpug(t);
  const spugServer = createSpugServer({ pollIntervalScaleMs: 60, allowHosts: ['127.0.0.1'] });
  const port = await listen(t, spugServer);

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, WS_PROTOCOL, {
    headers: {
      authorization: `Bearer ${PERSONAL_TOKEN}`,
      'x-octopus-options': encodeOptions({
        upstream_url: mock.baseUrl,
        api_mode: 'personal',
        poll_interval_sec: 1,
      }),
    },
  });
  t.after(() => ws.terminate());
  await once(ws, 'open');

  const frames = [];
  const waiters = [];
  ws.on('message', raw => {
    const frame = JSON.parse(raw.toString('utf8'));
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else frames.push(frame);
  });
  const nextFrame = () => frames.length ? Promise.resolve(frames.shift()) : new Promise(r => waiters.push(r));

  // Send http_request over WS
  ws.send(JSON.stringify({ type: 'http_request', id: 'req-1', method: 'GET', path: '/requests/100', query: {}, body: null }));
  const resp = await nextFrame();
  assert.equal(resp.type, 'http_response');
  assert.equal(resp.id, 'req-1');
  assert.equal(resp.status, 200);
  assert.equal(resp.body.id, '100');

  // Wait for initial seed poll to complete, then mutate mock state to trigger created, reviewed, and finished events
  await new Promise(r => setTimeout(r, 90));
  mock.requests.set('200', {
    id: 200,
    deploy_id: 10,
    app_key: 'demo_api',
    env_key: 'staging',
    branch: 'main',
    commit: COMMIT_A,
    status: '0',
    status_alias: 'pending_review',
    created_by: 'alice',
  });
  const req100 = mock.requests.get('100');
  req100.status = '1';
  req100.status_alias = 'approved';
  req100.reviewed_by = 'lead_a';
  const req101 = mock.requests.get('101');
  req101.status = '3';
  req101.status_alias = 'succeeded';

  const events = [await nextFrame(), await nextFrame(), await nextFrame()];
  for (const ev of events) {
    const parsed = connectorEventFrame.safeParse(ev);
    assert.equal(parsed.success, true, `Event frame failed Octopus connectorEventFrame validation: ${JSON.stringify(ev)}`);
  }
  const byType = new Map(events.map(e => [e.event_type, e]));
  assert.ok(byType.has('spug.request.created'));
  assert.equal(byType.get('spug.request.created').dedupe_key, 'spug:req:200:created');
  assert.equal(byType.get('spug.request.created').actor_id, 'alice');
  assert.equal(byType.get('spug.request.created').payload.actor_id, 'alice');
  assert.ok(byType.has('spug.request.reviewed'));
  assert.equal(byType.get('spug.request.reviewed').dedupe_key, 'spug:req:100:reviewed:1');
  assert.equal(byType.get('spug.request.reviewed').actor_id, 'lead_a');
  assert.equal(byType.get('spug.request.reviewed').payload.actor_id, 'lead_a');
  assert.ok(byType.has('spug.deploy.finished'));
  assert.equal(byType.get('spug.deploy.finished').dedupe_key, 'spug:req:101:finished:3');
  assert.equal(byType.get('spug.deploy.finished').payload.success, true);
});

test('request_execute process-level mutex prevents double upstream execution under concurrency', async t => {
  const mock = await createMockSpug(t);
  mock.setExecuteDelayMs(60);
  const spugServer = createSpugServer({ pollWaitMs: 20, allowHosts: ['127.0.0.1'] });
  const port = await listen(t, spugServer);
  const headers = {
    authorization: `Bearer ${PERSONAL_TOKEN}`,
    'x-octopus-options': encodeOptions({ upstream_url: mock.baseUrl, api_mode: 'personal' }),
    'content-type': 'application/json',
  };

  const [res1, res2] = await Promise.all([
    fetch(`http://127.0.0.1:${port}/requests/101/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ expected_commit: COMMIT_B }),
    }),
    fetch(`http://127.0.0.1:${port}/requests/101/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ expected_commit: COMMIT_B }),
    }),
  ]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  const [body1, body2] = await Promise.all([res1.json(), res2.json()]);
  assert.equal(mock.getCounts().executeCalls, 1);
  const dispatchedFlags = [body1.already_dispatched, body2.already_dispatched].sort();
  assert.deepEqual(dispatchedFlags, [false, true]);
});

test('SSRF allowlist, redirect blocking, CONNECTOR_SECRET, and non-loopback bind guard (P1 #5)', async t => {
  assert.throws(() => assertSafeBindHost('0.0.0.0', ''), /CONNECTOR_SECRET/);
  assert.doesNotThrow(() => assertSafeBindHost('127.0.0.1', ''));
  assert.doesNotThrow(() => assertSafeBindHost('0.0.0.0', 'secret-token'));

  // Empty allowHosts blocks loopback & metadata; connectorSecret protects HTTP & WS except /healthz
  const strictServer = createSpugServer({ connectorSecret: 'spug-shared-secret' });
  const strictPort = await listen(t, strictServer);

  assert.equal((await fetch(`http://127.0.0.1:${strictPort}/healthz`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${strictPort}/openapi.json`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${strictPort}/openapi.json`, {
    headers: { 'x-connector-secret': 'spug-shared-secret' },
  })).status, 200);

  for (const blockedUrl of ['http://127.0.0.1:9999', 'http://169.254.169.254', 'http://[::1]:9999']) {
    const res = await fetch(`http://127.0.0.1:${strictPort}/me`, {
      headers: {
        'x-connector-secret': 'spug-shared-secret',
        authorization: `Bearer ${PERSONAL_TOKEN}`,
        'x-octopus-options': encodeOptions({ upstream_url: blockedUrl }),
      },
    });
    assert.equal(res.status, 400, `expected 400 for blocked upstream ${blockedUrl}`);
  }

  // Redirect from upstream is never followed -> 502
  const redirectUpstream = createServer((_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  const redirectPort = await listen(t, redirectUpstream);
  const redirServer = createSpugServer({ allowHosts: ['127.0.0.1'], connectorSecret: 'spug-shared-secret' });
  const redirServerPort = await listen(t, redirServer);
  const redirRes = await fetch(`http://127.0.0.1:${redirServerPort}/me`, {
    headers: {
      'x-connector-secret': 'spug-shared-secret',
      authorization: `Bearer ${PERSONAL_TOKEN}`,
      'x-octopus-options': encodeOptions({ upstream_url: `http://127.0.0.1:${redirectPort}` }),
    },
  });
  assert.equal(redirRes.status, 502);

  // WS upgrade rejects missing X-Connector-Secret with 401
  const wsErr = await new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${redirServerPort}/ws`, WS_PROTOCOL, {
      headers: {
        authorization: `Bearer ${PERSONAL_TOKEN}`,
        'x-octopus-options': encodeOptions({ upstream_url: `http://127.0.0.1:${redirectPort}` }),
      },
    });
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.once('open', () => { ws.close(); resolve(200); });
  });
  assert.equal(wsErr, 401);
});

test('mixed selector rejection (P1 #8), paginated dedupe & concurrent submit mutex (P1 #9), and request_id / empty-id 502 (P1 #10)', async t => {
  // P1 #10: normalizeRequest accepts request_id when id is absent
  assert.equal(normalizeRequest({ request_id: 555, status: '0' }).id, '555');

  const commitPage2 = 'd'.repeat(40);
  const commitRace = 'e'.repeat(40);
  const commitEmptyId = 'f'.repeat(40);
  let submitCount = 0;
  const dynamicRequests = [];

  const paginatedUpstream = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    if (req.method === 'GET' && url.pathname === '/api/apis/personal/targets/') {
      send(200, {
        data: [{ deploy_id: 10, app_key: 'demo_api', app_name: 'Demo API', env_key: 'staging', env_name: 'Staging', is_audit: true }],
        error: '',
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/apis/personal/requests/') {
      if (url.searchParams.has('page') || url.searchParams.has('page_size')) {
        send(400, { error: '查询参数错误或重复' });
        return;
      }
      const offset = Number(url.searchParams.get('offset') || 0);
      if (offset === 0) {
        // First page has unrelated closed requests + any newly created requests
        send(200, {
          data: {
            items: [
              ...dynamicRequests,
              { id: 1, deploy_id: 10, app_key: 'demo_api', env_key: 'staging', branch: 'main', commit: '1'.repeat(40), status: '3' },
            ],
            limit: 100,
            offset: 0,
            has_more: true,
          },
          error: '',
        });
        return;
      }
      if (offset === 100) {
        // Second page holds the matching open request (using request_id field)
        send(200, {
          data: {
            items: [
              { request_id: 777, deploy_id: 10, app_key: 'demo_api', env_key: 'staging', branch: 'main', commit: commitPage2, status: '0' },
            ],
            limit: 100,
            offset: 100,
            has_more: false,
          },
          error: '',
        });
        return;
      }
      send(200, { data: { items: [], limit: 100, offset, has_more: false }, error: '' });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/apis/personal/deploy/') {
      if (body.commit === commitEmptyId) {
        send(200, { data: { status: '0', commit: commitEmptyId }, error: '' });
        return;
      }
      submitCount += 1;
      await new Promise(r => setTimeout(r, 50));
      const created = {
        request_id: 800 + submitCount,
        deploy_id: 10,
        app_key: 'demo_api',
        env_key: 'staging',
        branch: body.branch,
        commit: body.commit,
        status: '0',
      };
      dynamicRequests.push(created);
      send(200, { data: created, error: '' });
      return;
    }
    send(404, { error: 'not found' });
  });

  const upPort = await listen(t, paginatedUpstream);
  const spugServer = createSpugServer({ allowHosts: ['127.0.0.1'] });
  const port = await listen(t, spugServer);
  const headers = {
    authorization: `Bearer ${PERSONAL_TOKEN}`,
    'x-octopus-options': encodeOptions({ upstream_url: `http://127.0.0.1:${upPort}`, api_mode: 'personal' }),
    'content-type': 'application/json',
  };

  // P1 #8: mixed deploy_id + app/env rejected with 400 on preview & submit
  const mixedPreview = await fetch(`http://127.0.0.1:${port}/deploy/preview?deploy_id=10&app=demo_api&env=staging&branch=main`, { headers });
  assert.equal(mixedPreview.status, 400);
  const mixedSubmit = await fetch(`http://127.0.0.1:${port}/deploy/submit`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ deploy_id: 10, app: 'demo_api', env: 'staging', branch: 'main', commit: commitRace }),
  });
  assert.equal(mixedSubmit.status, 400);

  // P1 #9: dedupe_open scans page 2 and finds request 777 without creating duplicate
  const dedupedPage2 = await fetch(`http://127.0.0.1:${port}/deploy/submit`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ deploy_id: 10, branch: 'main', commit: commitPage2 }),
  });
  assert.equal(dedupedPage2.status, 200);
  const dBody = await dedupedPage2.json();
  assert.equal(dBody.deduplicated, true);
  assert.equal(dBody.request.id, '777');
  assert.equal(submitCount, 0);

  // P1 #9: concurrent submits (one by deploy_id, one by app+env) serialize on the same mutex -> only 1 create
  const [r1, r2] = await Promise.all([
    fetch(`http://127.0.0.1:${port}/deploy/submit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ deploy_id: 10, branch: 'main', commit: commitRace }),
    }),
    fetch(`http://127.0.0.1:${port}/deploy/submit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ app: 'demo_api', env: 'staging', branch: 'main', commit: commitRace }),
    }),
  ]);
  assert.equal(submitCount, 1);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 201]);
  const [b1, b2] = await Promise.all([r1.json(), r2.json()]);
  assert.equal(b1.request.id, '801');
  assert.equal(b2.request.id, '801');
  assert.deepEqual([b1.deduplicated, b2.deduplicated].sort(), [false, true]);

  // P1 #10: empty created id fails with 502 instead of fake 201
  const emptyIdRes = await fetch(`http://127.0.0.1:${port}/deploy/submit`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ deploy_id: 10, branch: 'main', commit: commitEmptyId }),
  });
  assert.equal(emptyIdRes.status, 502);
});

test('WS polling checkpoint survives reconnect and emits transitions missed while disconnected (P1 #12)', async t => {
  const mock = await createMockSpug(t);
  const spugServer = createSpugServer({ pollIntervalScaleMs: 60, allowHosts: ['127.0.0.1'] });
  const port = await listen(t, spugServer);
  const wsHeaders = {
    authorization: `Bearer ${PERSONAL_TOKEN}`,
    'x-octopus-options': encodeOptions({
      upstream_url: mock.baseUrl,
      api_mode: 'personal',
      poll_interval_sec: 1,
    }),
  };

  // First WS connection seeds checkpoint (101 is status '1')
  const ws1 = new WebSocket(`ws://127.0.0.1:${port}/ws`, WS_PROTOCOL, { headers: wsHeaders });
  t.after(() => ws1.terminate());
  await once(ws1, 'open');
  await new Promise(r => setTimeout(r, 90));
  ws1.close();
  await once(ws1, 'close');

  // While disconnected, request 101 finishes (status '1' -> '3')
  const req101 = mock.requests.get('101');
  req101.status = '3';
  req101.status_alias = 'succeeded';

  // Reconnect WS -> checkpoint is reused so spug.deploy.finished is emitted on the first tick
  const ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws`, WS_PROTOCOL, { headers: wsHeaders });
  t.after(() => ws2.terminate());
  const frames = [];
  ws2.on('message', raw => frames.push(JSON.parse(raw.toString('utf8'))));
  await once(ws2, 'open');

  const deadline = Date.now() + 2000;
  while (!frames.some(f => f.event_type === 'spug.deploy.finished' && f.dedupe_key === 'spug:req:101:finished:3')) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for reconnect spug.deploy.finished event');
    await new Promise(r => setTimeout(r, 15));
  }
  const finished = frames.find(f => f.event_type === 'spug.deploy.finished');
  assert.equal(finished.payload.success, true);
});

test('personal mode sends only limit/offset (never page/page_size); web mode keeps page/page_size', async t => {
  const seen = [];
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.method === 'POST' && url.pathname === '/api/account/login/') {
      send(200, { data: { id: 7, username: WEB_USER, access_token: 'web-token-1' }, error: '' });
      return;
    }
    if (url.pathname.startsWith('/api/apis/personal/')) {
      const params = Object.fromEntries(url.searchParams.entries());
      seen.push({ mode: 'personal', path: url.pathname, params });
      if (url.searchParams.has('page') || url.searchParams.has('page_size')) {
        send(400, { error: '查询参数错误或重复' });
        return;
      }
      if (url.pathname === '/api/apis/personal/targets/') {
        send(200, {
          data: {
            items: [{ deploy_id: 10, app_key: 'demo_api', app_name: 'Demo API', env_key: 'staging', env_name: 'Staging', is_audit: true }],
            limit: 2,
            offset: 0,
            has_more: true,
          },
          error: '',
        });
        return;
      }
      if (url.pathname === '/api/apis/personal/targets/10/versions/') {
        send(200, { data: { items: [{ name: 'main' }], limit: 1, offset: 1, has_more: true }, error: '' });
        return;
      }
      if (url.pathname === '/api/apis/personal/requests/') {
        for (const key of url.searchParams.keys()) {
          if (!['app', 'env', 'mine', 'limit', 'offset'].includes(key)) {
            send(400, { error: '查询参数错误或重复' });
            return;
          }
        }
        send(200, {
          data: {
            items: [{ id: 100, deploy_id: 10, app_key: 'demo_api', env_key: 'staging', branch: 'main', commit: COMMIT_A, status: '0' }],
            limit: 2,
            offset: 4,
            has_more: true,
          },
          error: '',
        });
        return;
      }
    }
    if (url.pathname.startsWith('/api/')) {
      const params = Object.fromEntries(url.searchParams.entries());
      seen.push({ mode: 'web', path: url.pathname, params });
      if (url.pathname === '/api/deploy/request/') {
        send(200, {
          data: {
            items: [{ id: 100, deploy_id: 10, app_key: 'demo_api', env_key: 'staging', branch: 'main', commit: COMMIT_A, status: '0' }],
            page: 3,
            count: 100,
          },
          error: '',
        });
        return;
      }
    }
    send(404, { error: 'not found' });
  });
  const upPort = await listen(t, upstream);
  const spugServer = createSpugServer({ allowHosts: ['127.0.0.1'] });
  const port = await listen(t, spugServer);
  const personalHeaders = {
    authorization: `Bearer ${PERSONAL_TOKEN}`,
    'x-octopus-options': encodeOptions({ upstream_url: `http://127.0.0.1:${upPort}`, api_mode: 'personal' }),
  };

  const targetsRes = await fetch(`http://127.0.0.1:${port}/targets?limit=2&offset=0`, { headers: personalHeaders });
  assert.equal(targetsRes.status, 200);
  const targetsBody = await targetsRes.json();
  assert.equal(targetsBody.has_more, true);

  const versionsRes = await fetch(`http://127.0.0.1:${port}/targets/10/versions?kind=branches&limit=1&offset=1`, { headers: personalHeaders });
  assert.equal(versionsRes.status, 200);
  assert.equal((await versionsRes.json()).has_more, true);

  const requestsRes = await fetch(`http://127.0.0.1:${port}/requests?app=demo_api&env=staging&mine=true&limit=2&offset=4`, { headers: personalHeaders });
  assert.equal(requestsRes.status, 200);
  const requestsBody = await requestsRes.json();
  assert.equal(requestsBody.items.length, 1);
  assert.equal(requestsBody.limit, 2);
  assert.equal(requestsBody.offset, 4);
  assert.equal(requestsBody.has_more, true);

  assert.deepEqual(seen[0], {
    mode: 'personal',
    path: '/api/apis/personal/targets/',
    params: { limit: '2', offset: '0' },
  });
  assert.deepEqual(seen[1], {
    mode: 'personal',
    path: '/api/apis/personal/targets/10/versions/',
    params: { kind: 'branches', limit: '1', offset: '1' },
  });
  assert.deepEqual(seen[2], {
    mode: 'personal',
    path: '/api/apis/personal/requests/',
    params: { app: 'demo_api', env: 'staging', mine: '1', limit: '2', offset: '4' },
  });

  const webHeaders = {
    authorization: `Basic ${Buffer.from(`${WEB_USER}:${WEB_PASS}`).toString('base64')}`,
    'x-octopus-options': encodeOptions({ upstream_url: `http://127.0.0.1:${upPort}`, api_mode: 'web' }),
  };
  const webRes = await fetch(`http://127.0.0.1:${port}/requests?limit=2&offset=4`, { headers: webHeaders });
  assert.equal(webRes.status, 200);
  const webReq = seen.find(entry => entry.mode === 'web' && entry.path === '/api/deploy/request/');
  assert.ok(webReq, 'web requests query should be recorded');
  assert.equal(webReq.params.page, '3');
  assert.equal(webReq.params.page_size, '2');
  assert.equal(webReq.params.limit, '2');
  assert.equal(webReq.params.offset, '4');
});

test('P1-6 与 P1-7：personal 模式支持 >100 批拉、跨页 resolveTarget 及 status 跨页扫描分页', async t => {
  const allTargets = Array.from({ length: 150 }, (_, idx) => ({
    deploy_id: idx + 1,
    app_key: idx === 124 ? 'svc_deep' : idx === 140 ? 'dup_app' : idx === 5 ? 'dup_app' : `app_${idx + 1}`,
    app_name: `App ${idx + 1}`,
    env_key: idx === 124 || idx === 140 || idx === 5 ? 'prod' : 'staging',
    env_name: idx === 124 || idx === 140 || idx === 5 ? 'Prod' : 'Staging',
    is_audit: false,
  }));
  const allRequests = Array.from({ length: 130 }, (_, idx) => ({
    id: 1000 + idx,
    deploy_id: 1,
    app_key: 'demo_api',
    env_key: 'staging',
    branch: 'main',
    commit: COMMIT_A,
    status: idx === 105 || idx === 118 || idx === 125 ? '3' : '0',
  }));
  const seen = [];
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const params = Object.fromEntries(url.searchParams.entries());
    seen.push({ path: url.pathname, params });
    for (const bad of ['page', 'page_size', 'status']) {
      if (url.searchParams.has(bad)) {
        send(400, { error: `unsupported param ${bad}` });
        return;
      }
    }
    const reqLimit = Number(url.searchParams.get('limit') || '20');
    const reqOffset = Number(url.searchParams.get('offset') || '0');
    if (reqLimit > 100) {
      send(400, { error: 'limit cannot exceed 100' });
      return;
    }
    if (url.pathname === '/api/apis/personal/targets/') {
      const slice = allTargets.slice(reqOffset, reqOffset + reqLimit);
      send(200, {
        data: { items: slice, limit: reqLimit, offset: reqOffset, has_more: reqOffset + slice.length < allTargets.length },
        error: '',
      });
      return;
    }
    if (url.pathname === '/api/apis/personal/requests/') {
      const slice = allRequests.slice(reqOffset, reqOffset + reqLimit);
      send(200, {
        data: { items: slice, limit: reqLimit, offset: reqOffset, has_more: reqOffset + slice.length < allRequests.length },
        error: '',
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/apis/personal/deploy/') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      const matchedTarget = allTargets.find(item => item.app_key === body.app && item.env_key === body.env);
      send(200, {
        data: { id: 9001, deploy_id: body.deploy_id ?? matchedTarget?.deploy_id ?? null, app_key: body.app, env_key: body.env, branch: body.branch, commit: body.commit, status: '0' },
        error: '',
      });
      return;
    }
    send(404, { error: 'not found' });
  });
  const upPort = await listen(t, upstream);
  const spugServer = createSpugServer({ allowHosts: ['127.0.0.1'] });
  const port = await listen(t, spugServer);
  const headers = {
    authorization: `Bearer ${PERSONAL_TOKEN}`,
    'x-octopus-options': encodeOptions({ upstream_url: `http://127.0.0.1:${upPort}`, api_mode: 'personal' }),
  };

  // 1) P1-6：/targets?limit=150&offset=0 分批按 <=100 拉取，不漏 101..150
  const listRes = await fetch(`http://127.0.0.1:${port}/targets?limit=150&offset=0`, { headers });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.items.length, 150);
  assert.equal(listBody.items[0].deploy_id, 1);
  assert.equal(listBody.items[149].deploy_id, 150);
  assert.equal(listBody.has_more, false);
  const targetCalls = seen.filter(e => e.path === '/api/apis/personal/targets/');
  assert.deepEqual(targetCalls.map(c => c.params), [
    { limit: '100', offset: '0' },
    { limit: '50', offset: '100' },
  ]);

  // 2) P1-6：deploy_submit 内 resolveTarget 翻页越过第 100 条精准命中 #125；跨页多匹配返回 409
  const resolveRes = await fetch(`http://127.0.0.1:${port}/deploy/submit`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ app: 'svc_deep', env: 'prod', branch: 'main', commit: COMMIT_A, dedupe_open: false }),
  });
  assert.equal(resolveRes.status, 201);
  const resolveBody = await resolveRes.json();
  assert.equal(resolveBody.request.deploy_id, 125);
  assert.equal(resolveBody.request.app_key, 'svc_deep');

  const conflictRes = await fetch(`http://127.0.0.1:${port}/deploy/submit`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ app: 'dup_app', env: 'prod', branch: 'main', commit: COMMIT_A, dedupe_open: false }),
  });
  assert.equal(conflictRes.status, 409);

  // 3) P1-7：/requests?status=3 跨过首页全为 status=0 的 100 条记录，准确返回后续命中项与分页状态
  const reqPage1 = await fetch(`http://127.0.0.1:${port}/requests?status=3&limit=2&offset=0`, { headers });
  assert.equal(reqPage1.status, 200);
  const body1 = await reqPage1.json();
  assert.deepEqual(body1.items.map(item => item.id), ['1105', '1118']);
  assert.equal(body1.limit, 2);
  assert.equal(body1.offset, 0);
  assert.equal(body1.has_more, true);

  const reqPage2 = await fetch(`http://127.0.0.1:${port}/requests?status=3&limit=2&offset=2`, { headers });
  assert.equal(reqPage2.status, 200);
  const body2 = await reqPage2.json();
  assert.deepEqual(body2.items.map(item => item.id), ['1125']);
  assert.equal(body2.has_more, false);
});
