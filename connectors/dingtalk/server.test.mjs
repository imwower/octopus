import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import {
  convertSchema,
  encodeAppOptions,
  targetSchema,
  validateAppSchema,
} from '../../apps/daemon/src/connector.ts';
import { connectorEventFrame } from '../../apps/daemon/src/events.ts';
import { openApiCmds, openApiOptionsSchema } from '../../apps/daemon/src/http-connector.ts';
import { assertSafeBindHost, createDingTalkConnector } from './server.mjs';
import { extractCardActionId, TOPIC_CARD, TOPIC_ROBOT } from './stream.mjs';

function basicAuth(clientId, clientSecret) {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64')}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function hasForbiddenSchemaKeywords(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasForbiddenSchemaKeywords);
  if ('pattern' in node || 'patternProperties' in node) return true;
  return Object.values(node).some(hasForbiddenSchemaKeywords);
}

function createMockDingTalk() {
  let tokenVersion = 0;
  let validToken = '';
  const state = {
    oauthCalls: 0,
    openCalls: [],
    groupSends: [],
    dmSends: [],
    webhookReplies: [],
    recalls: [],
    cardsSent: [],
    cardsUpdated: [],
    cardsStreamed: [],
    mediaUploads: [],
    docsUpdated: [],
    forceNextNewApi401: false,
    forceNextOapi40014: false,
    downloadBody: Buffer.from('hello-attachment-bytes'),
    downloadContentLengthOverride: null,
    streamSockets: [],
    streamAcks: [],
  };

  const streamWss = new WebSocketServer({ noServer: true });
  streamWss.on('connection', ws => {
    state.streamSockets.push(ws);
    ws.on('message', raw => {
      try {
        state.streamAcks.push(JSON.parse(raw.toString('utf8')));
      } catch {
        // ignore
      }
    });
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    const pathname = url.pathname;
    const rawBuf = await readBody(req);
    const jsonBody = () => (rawBuf.length ? JSON.parse(rawBuf.toString('utf8')) : {});
    const reply = (status, data) => {
      const text = JSON.stringify(data);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };

    if (req.method === 'POST' && pathname === '/v1.0/oauth2/accessToken') {
      state.oauthCalls += 1;
      const body = jsonBody();
      if (body.appKey !== 'test-app-key' || body.appSecret !== 'test-app-secret') {
        reply(401, { code: 'InvalidClient', message: 'bad credentials' });
        return;
      }
      tokenVersion += 1;
      validToken = `tok_${tokenVersion}`;
      reply(200, { accessToken: validToken, expireIn: 7200 });
      return;
    }

    if (req.method === 'POST' && pathname === '/v1.0/gateway/connections/open') {
      const body = jsonBody();
      state.openCalls.push(body);
      if (body.clientId !== 'test-app-key' || body.clientSecret !== 'test-app-secret') {
        reply(401, { message: 'unauthorized' });
        return;
      }
      const addr = server.address();
      reply(200, {
        endpoint: `ws://127.0.0.1:${addr.port}/stream-gateway`,
        ticket: `ticket_${state.openCalls.length}`,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/session-webhook/secret-path') {
      state.webhookReplies.push(jsonBody());
      reply(200, { errcode: 0, errmsg: 'ok' });
      return;
    }

    if (req.method === 'GET' && pathname === '/files/blob') {
      const headers = { 'content-type': 'application/octet-stream' };
      if (state.downloadContentLengthOverride !== null) {
        headers['content-length'] = String(state.downloadContentLengthOverride);
      }
      res.writeHead(200, headers);
      res.end(state.downloadBody);
      return;
    }

    // Legacy OAPI endpoints (?access_token=...)
    if (pathname.startsWith('/topapi/') || pathname.startsWith('/media/')) {
      const token = url.searchParams.get('access_token');
      if (state.forceNextOapi40014) {
        state.forceNextOapi40014 = false;
        reply(200, { errcode: 40014, errmsg: 'invalid access_token' });
        return;
      }
      if (!token || token !== validToken) {
        reply(200, { errcode: 40014, errmsg: 'invalid access_token' });
        return;
      }

      if (pathname === '/topapi/v2/user/get') {
        const body = jsonBody();
        reply(200, {
          errcode: 0,
          errmsg: 'ok',
          result: {
            userid: body.userid,
            unionid: `union_${body.userid}`,
            name: 'Alice Example',
            title: 'Engineer',
            dept_id_list: [10],
            active: true,
            admin: false,
            boss: false,
            avatar: 'https://example.invalid/avatar.png',
          },
        });
        return;
      }

      if (pathname === '/topapi/v2/user/list') {
        const body = jsonBody();
        reply(200, {
          errcode: 0,
          errmsg: 'ok',
          result: {
            has_more: false,
            next_cursor: null,
            list: [
              {
                userid: 'u_01',
                unionid: 'union_u_01',
                name: 'Alice Example',
                title: 'Engineer',
                dept_id_list: [body.dept_id],
                active: true,
                admin: false,
              },
            ],
          },
        });
        return;
      }

      if (pathname === '/media/upload') {
        state.mediaUploads.push({
          type: url.searchParams.get('type'),
          bytes: rawBuf.byteLength,
        });
        reply(200, { errcode: 0, errmsg: 'ok', media_id: '@lADP_uploaded_media' });
        return;
      }
    }

    // New OpenAPI endpoints (x-acs-dingtalk-access-token)
    if (pathname.startsWith('/v1.0/')) {
      const token = req.headers['x-acs-dingtalk-access-token'];
      if (state.forceNextNewApi401) {
        state.forceNextNewApi401 = false;
        reply(401, { code: 'InvalidAuthentication', message: 'token expired' });
        return;
      }
      if (!token || token !== validToken) {
        reply(401, { code: 'InvalidAuthentication', message: 'bad token' });
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/v1.0/doc/suites/documents/')) {
        const docId = decodeURIComponent(pathname.split('/').pop());
        reply(200, {
          docId,
          title: 'Weekly Notes',
          content: '# Notes\nAll green.',
          revision: 3,
          updatedAt: '2026-01-01T00:00:00Z',
        });
        return;
      }

      if (req.method === 'PATCH' && pathname.startsWith('/v1.0/doc/suites/documents/')) {
        const docId = decodeURIComponent(pathname.split('/').pop());
        const body = jsonBody();
        state.docsUpdated.push({ docId, body });
        reply(200, {
          docId,
          title: body.title || 'Weekly Notes',
          revision: (body.revision ?? 3) + 1,
          updatedAt: '2026-01-02T00:00:00Z',
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1.0/robot/groupMessages/send') {
        const body = jsonBody();
        state.groupSends.push(body);
        reply(200, { processQueryKey: `pqk_group_${state.groupSends.length}` });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1.0/robot/oToMessages/batchSend') {
        const body = jsonBody();
        state.dmSends.push(body);
        reply(200, { processQueryKey: `pqk_dm_${state.dmSends.length}`, invalidStaffIdList: [] });
        return;
      }

      if (req.method === 'POST' && (pathname === '/v1.0/robot/groupMessages/recall' || pathname === '/v1.0/robot/otoMessages/batchRecall')) {
        const body = jsonBody();
        state.recalls.push({ pathname, body });
        reply(200, { successResult: body.processQueryKeys, failedResult: {} });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1.0/card/instances/createAndDeliver') {
        const body = jsonBody();
        state.cardsSent.push(body);
        reply(200, { result: { deliverResults: [{ spaceId: body.openSpaceId, success: true }] } });
        return;
      }

      if (req.method === 'PUT' && pathname === '/v1.0/card/instances') {
        const body = jsonBody();
        state.cardsUpdated.push(body);
        reply(200, { success: true });
        return;
      }

      if (req.method === 'PUT' && pathname === '/v1.0/card/streaming') {
        const body = jsonBody();
        state.cardsStreamed.push(body);
        reply(200, { success: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1.0/robot/messageFiles/download') {
        const addr = server.address();
        reply(200, { downloadUrl: `http://127.0.0.1:${addr.port}/files/blob` });
        return;
      }
    }

    reply(404, { error: `mock unhandled ${req.method} ${pathname}` });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    if (url.pathname !== '/stream-gateway') {
      socket.destroy();
      return;
    }
    streamWss.handleUpgrade(req, socket, head, ws => {
      streamWss.emit('connection', ws, req);
    });
  });

  return {
    server,
    state,
    async listen() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      for (const ws of state.streamSockets) {
        try { ws.close(); } catch { /* ignore */ }
      }
      await new Promise(resolve => server.close(resolve));
    },
  };
}

async function startConnector(opts = {}) {
  const logs = [];
  const logger = {
    error: msg => logs.push(String(msg)),
    warn: msg => logs.push(String(msg)),
    info: msg => logs.push(String(msg)),
  };
  const connector = createDingTalkConnector({ logger, allowHosts: ['127.0.0.1'], ...opts });
  await new Promise(resolve => connector.server.listen(0, '127.0.0.1', resolve));
  const addr = connector.server.address();
  return {
    connector,
    logs,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
  };
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

function connectWs(wsUrl, { auth, options, secret, autoAck = false }) {
  const headers = {
    ...(auth ? { authorization: auth } : {}),
    ...(options ? { 'x-octopus-options': encodeAppOptions(options) } : {}),
    ...(secret ? { 'x-connector-secret': secret } : {}),
  };
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, 'octopus-http-ws-v1', { headers });
    const frames = [];
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString('utf8'));
      frames.push(frame);
      if (autoAck && frame?.type === 'event' && typeof frame.ack_id === 'string') {
        ws.send(JSON.stringify({ type: 'event_ack', ack_id: frame.ack_id, ok: true }));
      }
    });
    ws.once('open', () => resolve({ ws, frames }));
    ws.once('unexpected-response', (_req, res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const err = new Error(`Unexpected WS response ${res.statusCode}`);
        err.statusCode = res.statusCode;
        err.body = Buffer.concat(chunks).toString('utf8');
        reject(err);
      });
    });
    ws.once('error', err => reject(err));
  });
}

test('OpenAPI 3.1 schema passes Octopus real parser, options validator, and has 13 operations (4 read, 9 write)', async () => {
  const { connector, baseUrl } = await startConnector();
  try {
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { ok: true, service: 'dingtalk' });

    const specRes = await fetch(`${baseUrl}/openapi.json`);
    assert.equal(specRes.status, 200);
    const doc = await specRes.json();

    assert.equal(doc['x-octopus'].id, 'dingtalk');
    assert.equal(hasForbiddenSchemaKeywords(doc), false, 'OpenAPI must not contain pattern or patternProperties');

    const schema = validateAppSchema(openApiOptionsSchema(doc), ['token', 'password', 'headers', 'key']);
    assert.ok(schema);
    assert.deepEqual(schema.auth, { mode: 'required', types: ['password'] });
    assert.deepEqual(schema.events, ['dingtalk.message.received', 'dingtalk.card.action', 'dingtalk.stream.state']);
    assert.ok(!schema.fields.some(f => f.name === 'base_url'));

    const cmds = openApiCmds(doc);
    assert.equal(cmds.length, 13);
    let readCount = 0;
    let writeCount = 0;

    for (const cmd of cmds) {
      assert.notEqual(cmd.supported, false, `${cmd.name} should be supported`);
      const converted = convertSchema(cmd.input_schema);
      assert.ok(converted);
      const targeted = targetSchema(cmd.input_schema);
      assert.ok(targeted);
      if (cmd.op.startsWith('GET ')) {
        readCount += 1;
      } else {
        assert.equal(cmd.op.startsWith('POST '), true, `${cmd.name} unexpected method ${cmd.op}`);
        writeCount += 1;
      }
    }
    assert.equal(readCount, 4);
    assert.equal(writeCount, 9);
  } finally {
    await connector.close();
  }
});

test('OAuth2 single-flight token cache, 401/errcode refresh retry, and all 4 read-only endpoints', async () => {
  const mock = createMockDingTalk();
  const mockUrl = await mock.listen();
  const { connector, baseUrl } = await startConnector();
  const headers = {
    authorization: basicAuth('test-app-key', 'test-app-secret'),
    'x-octopus-options': encodeAppOptions({
      api_base_url: mockUrl,
      oapi_base_url: mockUrl,
      robot_code: 'bot_example_01',
      corp_id: 'corp_example_01',
    }),
  };

  try {
    // Missing auth fails with 401
    const unauth = await fetch(`${baseUrl}/status`);
    assert.equal(unauth.status, 401);

    // Concurrent calls share single OAuth2 token fetch
    const [statusRes, userRes, deptRes, docRes] = await Promise.all([
      fetch(`${baseUrl}/status`, { headers }),
      fetch(`${baseUrl}/users/u_01?language=zh_CN`, { headers }),
      fetch(`${baseUrl}/departments/10/users?cursor=0&size=20`, { headers }),
      fetch(`${baseUrl}/docs/doc_123?operator_id=union_u_01`, { headers }),
    ]);

    assert.equal(statusRes.status, 200);
    assert.equal(userRes.status, 200);
    assert.equal(deptRes.status, 200);
    assert.equal(docRes.status, 200);
    assert.equal(mock.state.oauthCalls, 1, 'concurrent requests must single-flight OAuth2 token fetch');

    const statusJson = await statusRes.json();
    assert.equal(statusJson.authenticated, true);
    assert.equal(statusJson.stream_enabled, false);
    assert.equal(statusJson.robot_code, 'bot_example_01');

    const userJson = await userRes.json();
    assert.equal(userJson.user_id, 'u_01');
    assert.equal(userJson.name, 'Alice Example');

    const deptJson = await deptRes.json();
    assert.equal(deptJson.dept_id, 10);
    assert.equal(deptJson.items.length, 1);

    const docJson = await docRes.json();
    assert.equal(docJson.doc_id, 'doc_123');
    assert.equal(docJson.revision, 3);

    // 401 on new API triggers transparent token refresh & retry
    mock.state.forceNextNewApi401 = true;
    const retriedDoc = await fetch(`${baseUrl}/docs/doc_123`, { headers });
    assert.equal(retriedDoc.status, 200);
    assert.equal(mock.state.oauthCalls, 2);

    // errcode 40014 on OAPI triggers transparent token refresh & retry
    mock.state.forceNextOapi40014 = true;
    const retriedUser = await fetch(`${baseUrl}/users/u_01`, { headers });
    assert.equal(retriedUser.status, 200);
    assert.equal(mock.state.oauthCalls, 3);
  } finally {
    await connector.close();
    await mock.close();
  }
});

test('All 9 write operations (messaging, recall, cards, media upload/download caps, doc update)', async () => {
  const mock = createMockDingTalk();
  const mockUrl = await mock.listen();
  const { connector, baseUrl } = await startConnector({
    maxMediaUploadBytes: 1024,
    maxMediaDownloadBytes: 1024,
  });
  const headers = {
    authorization: basicAuth('test-app-key', 'test-app-secret'),
    'x-octopus-options': encodeAppOptions({
      api_base_url: mockUrl,
      oapi_base_url: mockUrl,
      robot_code: 'bot_example_01',
    }),
    'content-type': 'application/json',
  };

  try {
    // message_send (group + DM)
    const groupSend = await fetch(`${baseUrl}/messages/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ open_conversation_id: 'cid_example_01', text: 'Hello group' }),
    });
    assert.equal(groupSend.status, 200);
    assert.equal((await groupSend.json()).target, 'group');

    const dmSend = await fetch(`${baseUrl}/messages/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ user_ids: ['u_01'], msg_type: 'markdown', title: 'Hi', text: '**Hello DM**' }),
    });
    assert.equal(dmSend.status, 200);
    assert.equal((await dmSend.json()).target, 'dm');

    // message_recall
    const recallRes = await fetch(`${baseUrl}/messages/recall`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ open_conversation_id: 'cid_example_01', process_query_keys: ['pqk_group_1'] }),
    });
    assert.equal(recallRes.status, 200);
    assert.equal(mock.state.recalls.length, 1);

    // card_send, card_update, card_stream
    const cardSendRes = await fetch(`${baseUrl}/cards/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        card_template_id: 'tpl_example_01',
        open_conversation_id: 'cid_example_01',
        out_track_id: 'track_01',
        card_data: { title: 'Approval', count: 1 },
      }),
    });
    assert.equal(cardSendRes.status, 200);
    assert.equal((await cardSendRes.json()).out_track_id, 'track_01');
    assert.equal(mock.state.cardsSent[0].cardData.cardParamMap.count, '1');

    const cardUpdateRes = await fetch(`${baseUrl}/cards/update`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ out_track_id: 'track_01', card_data: { status: 'approved' } }),
    });
    assert.equal(cardUpdateRes.status, 200);
    assert.equal(mock.state.cardsUpdated.length, 1);

    const cardStreamRes = await fetch(`${baseUrl}/cards/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ out_track_id: 'track_01', key: 'body', content: 'chunk 1', is_finalize: true }),
    });
    assert.equal(cardStreamRes.status, 200);
    assert.equal(mock.state.cardsStreamed[0].isFinalize, true);

    // media_upload ok + 413 cap
    const okUpload = await fetch(`${baseUrl}/media/upload`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        media_type: 'file',
        filename: 'report.txt',
        content_base64: Buffer.from('small file').toString('base64'),
      }),
    });
    assert.equal(okUpload.status, 200);
    assert.equal((await okUpload.json()).media_id, '@lADP_uploaded_media');

    const bigUpload = await fetch(`${baseUrl}/media/upload`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        media_type: 'file',
        filename: 'too-big.bin',
        content_base64: Buffer.alloc(1025, 0x61).toString('base64'),
      }),
    });
    assert.equal(bigUpload.status, 413);

    // media_download ok + 413 cap (content-length & streaming)
    const okDownload = await fetch(`${baseUrl}/media/download`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ download_code: 'dl_code_1' }),
    });
    assert.equal(okDownload.status, 200);
    const dlJson = await okDownload.json();
    assert.equal(Buffer.from(dlJson.content_base64, 'base64').toString('utf8'), 'hello-attachment-bytes');

    mock.state.downloadBody = Buffer.alloc(1500, 0x62);
    const bigDownload = await fetch(`${baseUrl}/media/download`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ download_code: 'dl_code_big' }),
    });
    assert.equal(bigDownload.status, 413);

    // doc_update
    const docUpd = await fetch(`${baseUrl}/docs/doc_123/update`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Updated Title', content: '# Updated', revision: 3 }),
    });
    assert.equal(docUpd.status, 200);
    assert.equal((await docUpd.json()).revision, 4);
  } finally {
    await connector.close();
    await mock.close();
  }
});

test('Stream starts only when stream_enabled=true, enforces 409 single-active guard, handles ping/pong and disconnect reconnect', async () => {
  const mock = createMockDingTalk();
  const mockUrl = await mock.listen();
  const { connector, wsUrl, logs } = await startConnector({
    baseReconnectMs: 40,
    maxReconnectMs: 80,
    streamGraceMs: 500,
  });
  const auth = basicAuth('test-app-key', 'test-app-secret');

  try {
    // 1. WS with stream_enabled: false does NOT open DingTalk Stream
    const passive = await connectWs(wsUrl, {
      auth,
      options: { api_base_url: mockUrl, oapi_base_url: mockUrl, stream_enabled: false },
    });
    passive.ws.send(JSON.stringify({ type: 'http_request', id: 'req_1', method: 'GET', path: '/status', query: {} }));
    const statusFrame = await waitFor(() => passive.frames.find(f => f.type === 'http_response' && f.id === 'req_1'));
    assert.equal(statusFrame.status, 200);
    assert.equal(statusFrame.body.stream_enabled, false);
    assert.equal(mock.state.openCalls.length, 0);
    passive.ws.close();

    // 2. WS with stream_enabled: true opens Stream with TOPIC_ROBOT & TOPIC_CARD
    const active = await connectWs(wsUrl, {
      auth,
      options: { api_base_url: mockUrl, oapi_base_url: mockUrl, stream_enabled: true, robot_code: 'bot_example_01' },
    });
    const upstreamWs1 = await waitFor(() => mock.state.streamSockets[0]);
    const openReq = mock.state.openCalls[0];
    assert.deepEqual(
      openReq.subscriptions.map(s => s.topic).sort(),
      [TOPIC_CARD, TOPIC_ROBOT].sort(),
    );

    const connEvent = await waitFor(() => active.frames.find(f => f.event_type === 'dingtalk.stream.state' && f.payload.state === 'connected'));
    assert.equal(connectorEventFrame.safeParse(connEvent).success, true);

    // 3. Second concurrent stream_enabled: true WS for same credentials rejected with HTTP 409
    await assert.rejects(
      () => connectWs(wsUrl, {
        auth,
        options: { api_base_url: mockUrl, oapi_base_url: mockUrl, stream_enabled: true },
      }),
      err => err.statusCode === 409,
    );
    assert.ok(logs.some(line => line.includes('409')));
    assert.equal(logs.join('\n').includes('test-app-secret'), false, 'logs must never leak secrets');

    // 4. SYSTEM/ping replies with pong ACK
    upstreamWs1.send(JSON.stringify({
      type: 'SYSTEM',
      headers: { topic: 'ping', messageId: 'ping_1' },
      data: '{"opaque":"123"}',
    }));
    const pingAck = await waitFor(() => mock.state.streamAcks.find(a => a.headers?.messageId === 'ping_1'));
    assert.equal(pingAck.code, 200);
    assert.equal(pingAck.data, '{"opaque":"123"}');

    // 5. SYSTEM/disconnect triggers automatic reconnect
    upstreamWs1.send(JSON.stringify({
      type: 'SYSTEM',
      headers: { topic: 'disconnect', messageId: 'disc_1' },
      data: '{}',
    }));
    await waitFor(() => mock.state.streamSockets.length >= 2);
    assert.ok(mock.state.openCalls.length >= 2);
    active.ws.close();
  } finally {
    await connector.close();
    await mock.close();
  }
});

test('Inbound robot messages map sessionWebhook to opaque session_ref, cap payload <= 8192 bytes, and support message_reply + fallback', async () => {
  const mock = createMockDingTalk();
  const mockUrl = await mock.listen();
  const { connector, baseUrl, wsUrl } = await startConnector({ streamGraceMs: 500 });
  const auth = basicAuth('test-app-key', 'test-app-secret');
  const options = { api_base_url: mockUrl, oapi_base_url: mockUrl, stream_enabled: true, robot_code: 'bot_example_01' };

  try {
    const active = await connectWs(wsUrl, { auth, options });
    const upstreamWs = await waitFor(() => mock.state.streamSockets[0]);

    const secretWebhook = `${mockUrl}/session-webhook/secret-path`;
    upstreamWs.send(JSON.stringify({
      type: 'CALLBACK',
      headers: { topic: TOPIC_ROBOT, messageId: 'cb_msg_1' },
      data: JSON.stringify({
        msgId: 'msg_001',
        msgtype: 'text',
        conversationId: 'cid_example_01',
        conversationType: '2',
        senderStaffId: 'u_01',
        senderNick: 'Alice Example',
        text: { content: 'A'.repeat(12000) },
        sessionWebhook: secretWebhook,
        sessionWebhookExpiredTime: Date.now() + 60_000,
      }),
    }));

    const msgEv = await waitFor(() => active.frames.find(f => f.event_type === 'dingtalk.message.received'));
    const parsed = connectorEventFrame.safeParse(msgEv);
    assert.equal(parsed.success, true, `invalid event frame: ${JSON.stringify(parsed)}`);
    assert.equal(msgEv.actor_id, 'u_01');
    assert.ok(Buffer.byteLength(JSON.stringify(msgEv.payload), 'utf8') <= 8192);
    assert.equal(msgEv.payload.truncated, true);
    assert.ok(msgEv.payload.session_ref.startsWith('sref_'));
    assert.equal(JSON.stringify(msgEv).includes('secret-path'), false, 'raw sessionWebhook URL must never leak into event payload');

    // Reply via session_ref delivers to mocked session webhook
    const headers = {
      authorization: auth,
      'x-octopus-options': encodeAppOptions(options),
      'content-type': 'application/json',
    };
    const replyRes = await fetch(`${baseUrl}/messages/reply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ session_ref: msgEv.payload.session_ref, text: 'Got it!' }),
    });
    assert.equal(replyRes.status, 200);
    assert.equal((await replyRes.json()).via, 'session_webhook');
    assert.equal(mock.state.webhookReplies.length, 1);
    assert.equal(mock.state.webhookReplies[0].text.content, 'Got it!');

    // Unknown session_ref without fallback -> 404; with open_conversation_id -> fallback_send
    const missingRes = await fetch(`${baseUrl}/messages/reply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ session_ref: 'sref_unknown', text: 'No fallback' }),
    });
    assert.equal(missingRes.status, 404);

    const fallbackRes = await fetch(`${baseUrl}/messages/reply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ session_ref: 'sref_unknown', open_conversation_id: 'cid_example_01', text: 'Fallback works' }),
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal((await fallbackRes.json()).via, 'fallback_send');
    assert.equal(mock.state.groupSends.length, 1);

    active.ws.close();
  } finally {
    await connector.close();
    await mock.close();
  }
});

test('Disconnect grace period buffers FIFO robot events up to cap, returns 500 when full, and flushes on reconnect', async () => {
  const mock = createMockDingTalk();
  const mockUrl = await mock.listen();
  const { connector, wsUrl } = await startConnector({
    streamGraceMs: 2_000,
    maxBufferSize: 2,
  });
  const auth = basicAuth('test-app-key', 'test-app-secret');
  const options = { api_base_url: mockUrl, oapi_base_url: mockUrl, stream_enabled: true, robot_code: 'bot_example_01' };

  try {
    const first = await connectWs(wsUrl, { auth, options });
    const upstreamWs = await waitFor(() => mock.state.streamSockets[0]);
    await waitFor(() => first.frames.find(f => f.event_type === 'dingtalk.stream.state' && f.payload.state === 'connected'));

    // Disconnect subscriber -> enters grace period, upstream Stream stays open
    first.ws.close();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(upstreamWs.readyState, WebSocket.OPEN, 'upstream Stream must stay alive during grace period');

    // Send 3 messages while offline: first 2 buffered (ACK 200), 3rd overflows (ACK 500)
    for (const seq of [1, 2, 3]) {
      upstreamWs.send(JSON.stringify({
        type: 'CALLBACK',
        headers: { topic: TOPIC_ROBOT, messageId: `buf_${seq}` },
        data: JSON.stringify({
          msgId: `msg_buf_${seq}`,
          msgtype: 'text',
          conversationId: 'cid_example_01',
          text: { content: `queued-${seq}` },
        }),
      }));
    }

    const ack1 = await waitFor(() => mock.state.streamAcks.find(a => a.headers?.messageId === 'buf_1'));
    const ack2 = await waitFor(() => mock.state.streamAcks.find(a => a.headers?.messageId === 'buf_2'));
    const ack3 = await waitFor(() => mock.state.streamAcks.find(a => a.headers?.messageId === 'buf_3'));
    assert.equal(ack1.code, 200);
    assert.equal(ack2.code, 200);
    assert.equal(ack3.code, 500);

    // Reconnect within grace period -> flushes buffered messages in FIFO order
    const second = await connectWs(wsUrl, { auth, options });
    await waitFor(() => second.frames.filter(f => f.event_type === 'dingtalk.message.received').length === 2);
    const flushed = second.frames.filter(f => f.event_type === 'dingtalk.message.received');
    assert.deepEqual(flushed.map(f => f.payload.text), ['queued-1', 'queued-2']);
    for (const ev of flushed) {
      assert.equal(connectorEventFrame.safeParse(ev).success, true);
    }
    second.ws.close();
  } finally {
    await connector.close();
    await mock.close();
  }
});

test('TOPIC_CARD extracts strict action_id, fast non-mutating ACK online (<100ms), and offline wait + non-mutating 503 retry (<2s)', async () => {
  assert.equal(extractCardActionId({ actionIds: ['approve_btn'], params: { action: 'other' } }), 'approve_btn');
  assert.equal(extractCardActionId({ actionIds: [], params: { action: 'reject_btn' } }), 'reject_btn');
  assert.equal(extractCardActionId({ params: { text: 'approve_btn' } }), '', 'must never extract action_id via substring or other fields');

  const mock = createMockDingTalk();
  const mockUrl = await mock.listen();
  const { connector, wsUrl } = await startConnector({
    streamGraceMs: 2_000,
    cardOfflineWaitMs: 120,
  });
  const auth = basicAuth('test-app-key', 'test-app-secret');
  const options = { api_base_url: mockUrl, oapi_base_url: mockUrl, stream_enabled: true, robot_code: 'bot_example_01' };

  try {
    const active = await connectWs(wsUrl, { auth, options, autoAck: true });
    const upstreamWs = await waitFor(() => mock.state.streamSockets[0]);
    await waitFor(() => active.frames.find(f => f.event_type === 'dingtalk.stream.state' && f.payload.state === 'connected'));

    // Online card callback: waits for daemon event_ack, then sends fast non-mutating 200 ACK
    const t0 = Date.now();
    upstreamWs.send(JSON.stringify({
      type: 'CALLBACK',
      headers: { topic: TOPIC_CARD, messageId: 'card_cb_1' },
      data: JSON.stringify({
        outTrackId: 'track_01',
        userId: 'u_01',
        spaceId: 'cid_example_01',
        spaceType: 'IM_GROUP',
        content: JSON.stringify({
          cardPrivateData: {
            actionIds: ['approve'],
            params: { request_id: '101' },
          },
        }),
      }),
    }));

    const onlineAck = await waitFor(() => mock.state.streamAcks.find(a => a.headers?.messageId === 'card_cb_1'));
    const onlineElapsed = Date.now() - t0;
    assert.equal(onlineAck.code, 200);
    assert.equal(onlineAck.data, '{}', 'online card ACK must never optimistically mutate cardData');
    assert.ok(onlineElapsed < 500, `expected fast online card ACK after event_ack, got ${onlineElapsed}ms`);

    const cardEv = await waitFor(() => active.frames.find(f => f.event_type === 'dingtalk.card.action'));
    assert.equal(connectorEventFrame.safeParse(cardEv).success, true);
    assert.equal(typeof cardEv.ack_id, 'string');
    assert.equal(cardEv.actor_id, 'u_01');
    assert.equal(cardEv.payload.action_id, 'approve');
    assert.equal(cardEv.payload.out_track_id, 'track_01');

    // Offline card callback: waits ~cardOfflineWaitMs, returns non-mutating 503 retry (<2s)
    active.ws.close();
    await new Promise(r => setTimeout(r, 40));

    const t1 = Date.now();
    upstreamWs.send(JSON.stringify({
      type: 'CALLBACK',
      headers: { topic: TOPIC_CARD, messageId: 'card_cb_offline' },
      data: JSON.stringify({
        outTrackId: 'track_02',
        userId: 'u_02',
        content: JSON.stringify({
          cardPrivateData: {
            params: { action: 'reject' },
          },
        }),
      }),
    }));

    const offlineAck = await waitFor(() => mock.state.streamAcks.find(a => a.headers?.messageId === 'card_cb_offline'));
    const offlineElapsed = Date.now() - t1;
    assert.equal(offlineAck.code, 503);
    assert.equal(offlineAck.data.includes('cardData'), false);
    assert.ok(offlineElapsed >= 100 && offlineElapsed < 2000, `unexpected offline wait elapsed=${offlineElapsed}ms`);
  } finally {
    await connector.close();
    await mock.close();
  }
});

test('SSRF allowlist, redirect blocking, CONNECTOR_SECRET, bind guard (P1 #5), event_ack failure/timeout 503 (P1 #6), and 1 MiB download cap (P1 #11)', async () => {
  // 1. Non-loopback bind guard
  assert.throws(() => assertSafeBindHost('0.0.0.0', ''), /CONNECTOR_SECRET/);
  assert.doesNotThrow(() => assertSafeBindHost('127.0.0.1', ''));
  assert.doesNotThrow(() => assertSafeBindHost('0.0.0.0', 'shared-secret-01'));

  // 2. Default SSRF allowlist rejects loopback & metadata URLs; default media_download cap is 1 MiB
  const { connector: strictConn, baseUrl: strictUrl } = await startConnector({
    allowHosts: [],
    connectorSecret: 'top-secret-key',
  });
  try {
    // /healthz bypasses CONNECTOR_SECRET; /openapi.json and /status enforce it
    assert.equal((await fetch(`${strictUrl}/healthz`)).status, 200);
    assert.equal((await fetch(`${strictUrl}/openapi.json`)).status, 401);
    const specRes = await fetch(`${strictUrl}/openapi.json`, {
      headers: { 'x-connector-secret': 'top-secret-key' },
    });
    assert.equal(specRes.status, 200);
    const spec = await specRes.json();
    assert.equal(spec.paths['/media/download'].post.requestBody.content['application/json'].schema.properties.max_bytes.maximum, 1 * 1024 * 1024);

    // Loopback api_base_url rejected when allowHosts is empty
    const ssrfLoopback = await fetch(`${strictUrl}/status`, {
      headers: {
        'x-connector-secret': 'top-secret-key',
        authorization: basicAuth('test-app-key', 'test-app-secret'),
        'x-octopus-options': encodeAppOptions({ api_base_url: 'http://127.0.0.1:9999' }),
      },
    });
    assert.equal(ssrfLoopback.status, 400);

    // Metadata IP rejected even on HTTP
    const ssrfMeta = await fetch(`${strictUrl}/status`, {
      headers: {
        'x-connector-secret': 'top-secret-key',
        authorization: basicAuth('test-app-key', 'test-app-secret'),
        'x-octopus-options': encodeAppOptions({ api_base_url: 'http://169.254.169.254' }),
      },
    });
    assert.equal(ssrfMeta.status, 400);

    // WS rejects missing/wrong secret
    await assert.rejects(
      () => connectWs(strictUrl.replace(/^http/, 'ws') + '/ws', {
        auth: basicAuth('test-app-key', 'test-app-secret'),
        options: { stream_enabled: false },
      }),
      err => err.statusCode === 401,
    );
  } finally {
    await strictConn.close();
  }

  // 3. Redirect blocking (302 from upstream must never be followed)
  const redirectSrv = createServer((_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  await new Promise(resolve => redirectSrv.listen(0, '127.0.0.1', resolve));
  const redirectUrl = `http://127.0.0.1:${redirectSrv.address().port}`;
  const { connector: redirConn, baseUrl: redirBaseUrl } = await startConnector();
  try {
    const res = await fetch(`${redirBaseUrl}/status`, {
      headers: {
        authorization: basicAuth('test-app-key', 'test-app-secret'),
        'x-octopus-options': encodeAppOptions({ api_base_url: redirectUrl, oapi_base_url: redirectUrl }),
      },
    });
    assert.equal(res.status, 502);
  } finally {
    await redirConn.close();
    await new Promise(resolve => redirectSrv.close(resolve));
  }

  // 4. Default 1 MiB media_download cap rejects > 1 MiB blob with 413
  const mock = createMockDingTalk();
  const mockUrl = await mock.listen();
  mock.state.downloadBody = Buffer.alloc(1 * 1024 * 1024 + 64, 0x41);
  const { connector, baseUrl, wsUrl } = await startConnector({
    cardAckTimeoutMs: 120,
    streamGraceMs: 500,
  });
  const auth = basicAuth('test-app-key', 'test-app-secret');
  const options = { api_base_url: mockUrl, oapi_base_url: mockUrl, stream_enabled: true, robot_code: 'bot_example_01' };
  try {
    const overCap = await fetch(`${baseUrl}/media/download`, {
      method: 'POST',
      headers: {
        authorization: auth,
        'x-octopus-options': encodeAppOptions(options),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ download_code: 'over_1mib' }),
    });
    assert.equal(overCap.status, 413);

    // 5. TOPIC_CARD returns 503 when subscriber does not send event_ack in time or sends ok: false
    const silentSub = await connectWs(wsUrl, { auth, options, autoAck: false });
    const upstreamWs = await waitFor(() => mock.state.streamSockets[0]);
    await waitFor(() => silentSub.frames.find(f => f.event_type === 'dingtalk.stream.state' && f.payload.state === 'connected'));

    // Case A: silent subscriber -> timeout -> 503
    upstreamWs.send(JSON.stringify({
      type: 'CALLBACK',
      headers: { topic: TOPIC_CARD, messageId: 'card_cb_no_ack' },
      data: JSON.stringify({
        outTrackId: 'track_no_ack',
        userId: 'u_01',
        content: JSON.stringify({ cardPrivateData: { actionIds: ['approve'] } }),
      }),
    }));
    const timeoutAck = await waitFor(() => mock.state.streamAcks.find(a => a.headers?.messageId === 'card_cb_no_ack'));
    assert.equal(timeoutAck.code, 503);

    // Case B: subscriber replies ok: false -> immediate 503
    silentSub.ws.on('message', raw => {
      const f = JSON.parse(raw.toString('utf8'));
      if (f.event_type === 'dingtalk.card.action' && f.payload?.out_track_id === 'track_nack' && f.ack_id) {
        silentSub.ws.send(JSON.stringify({ type: 'event_ack', ack_id: f.ack_id, ok: false }));
      }
    });
    upstreamWs.send(JSON.stringify({
      type: 'CALLBACK',
      headers: { topic: TOPIC_CARD, messageId: 'card_cb_nack' },
      data: JSON.stringify({
        outTrackId: 'track_nack',
        userId: 'u_01',
        content: JSON.stringify({ cardPrivateData: { actionIds: ['approve'] } }),
      }),
    }));
    const nackAck = await waitFor(() => mock.state.streamAcks.find(a => a.headers?.messageId === 'card_cb_nack'));
    assert.equal(nackAck.code, 503);
    silentSub.ws.close();
  } finally {
    await connector.close();
    await mock.close();
  }
});
