# Octopus DingTalk Connector

Standalone HTTP/WebSocket connector for DingTalk (`octopus-http-ws-v1`), supporting Stream inbound messages and interactive card callbacks alongside outbound messaging, card updates/streaming, media transfer, directory lookup, and document access.

## Running

```bash
PORT=8791 HOST=127.0.0.1 node connectors/dingtalk/server.mjs
```

- Default bind address: `127.0.0.1:8791`
- Health check: `GET /healthz`
- OpenAPI 3.1 schema: `GET /openapi.json`
- WebSocket transport: `GET /ws` (subprotocol `octopus-http-ws-v1`)

## Authentication and Options

Credentials are never persisted to disk and never logged. Each HTTP request or WebSocket handshake supplies:

- `Authorization: Basic <base64(client_id:client_secret)>`
- Optional `X-Octopus-Options` (base64url-encoded JSON, max 8192 bytes):
  - `stream_enabled` (boolean, default `false`): Enable DingTalk Stream WebSocket ingress for this subscriber.
  - `robot_code` (string, optional): Default DingTalk robot code used for messages, cards, recalls, and media downloads.
  - `corp_id` (string, optional): Default DingTalk enterprise ID.
  - `api_base_url` (URL, default `https://api.dingtalk.com`): DingTalk OpenAPI base URL.
  - `oapi_base_url` (URL, default `https://oapi.dingtalk.com`): DingTalk legacy OAPI base URL.

## Stream Behavior

- Stream connects only when `stream_enabled: true`.
- **Single-active guard**: Only one active `stream_enabled: true` WebSocket subscriber is allowed per credential pair; a second concurrent connection is rejected with HTTP `409` (or WebSocket close `4409`).
- **Disconnect grace period**: When the active subscriber disconnects, DingTalk Stream stays alive for 5 minutes (configurable in tests), buffering up to 500 `dingtalk.message.received` events FIFO and flushing them on reconnect. If the buffer fills, the connector returns `500` to DingTalk rather than silently dropping events.
- **Interactive card callbacks**: Online subscribers receive a `<100ms` fast non-mutating ACK (card state is only updated via explicit `card_update`/`card_stream` calls). When the subscriber is offline, the connector waits up to 1.5 seconds for reconnect and otherwise returns a non-mutating `503` retry response within 2 seconds.
- **Session webhooks**: Raw `sessionWebhook` URLs are kept strictly in memory and exposed only as opaque `session_ref` handles (`sref_*`) for `message_reply`.

## Operations

Read-only (`GET`, 4):

- `status` — `GET /status`
- `user_get` — `GET /users/{user_id}`
- `department_users` — `GET /departments/{dept_id}/users`
- `doc_get` — `GET /docs/{doc_id}`

External write (`POST`, 9):

- `message_send` — `POST /messages/send`
- `message_reply` — `POST /messages/reply`
- `message_recall` — `POST /messages/recall`
- `card_send` — `POST /cards/send`
- `card_update` — `POST /cards/update`
- `card_stream` — `POST /cards/stream`
- `media_upload` — `POST /media/upload` (20 MiB cap)
- `media_download` — `POST /media/download` (size-capped, `413` on overflow)
- `doc_update` — `POST /docs/{doc_id}/update`

## Events

- `dingtalk.message.received`
- `dingtalk.card.action`
- `dingtalk.stream.state`

## Tests

```bash
node --test connectors/dingtalk/server.test.mjs
```
