# Spug Connector for Octopus

Standalone HTTP/WebSocket (`octopus-http-ws-v1`) connector exposing Spug deployment targets, Git versions, preflight previews, request submission, review, and execution to Octopus.

## Quick Start

```bash
node connectors/spug/server.mjs --host 127.0.0.1 --port 8792
```

Environment variables:

- `HOST` (default `127.0.0.1`)
- `PORT` (default `8792`)
- `BASE_URL` (optional public base URL advertised in `/openapi.json`)

## Register in Octopus

1. Add the connector using `http://127.0.0.1:8792/openapi.json`.
2. Bind a credential:
   - `token` (`Bearer` token) or `headers` for `api_mode: "personal"`
   - `password` (username/password, exchanges for in-memory `X-Token` with automatic 401 refresh) or `token` for `api_mode: "web"`
3. Configure app options:
   - `upstream_url`: Spug server base URL (e.g. `https://spug.example.com`)
   - `api_mode`: `personal` (default) or `web`
   - `api_prefix`: Personal API path prefix (default `/api/apis/personal`)
   - `review_path`: Optional custom review endpoint template supporting `{request_id}`
   - `poll_interval_sec`: Optional WebSocket request polling interval in seconds (`0` disables polling, max `300`)

## Safety Guarantees

- Credentials are read strictly from incoming request/WebSocket `Authorization` headers into memory only; nothing is persisted to disk or written to logs.
- Sensitive host/key/token fields returned by upstream APIs are stripped before responding.
- `deploy_submit` requires a full 40-character hexadecimal commit SHA and deduplicates matching open requests by default (`dedupe_open: true`).
- `request_review` strictly transitions review state (`0 -> 1` or `0 -> -1`) and never triggers deployment execution.
- `request_execute` verifies `expected_commit` when provided, treats running/succeeded requests (`2`/`3`) as idempotent (`already_dispatched: true`), and supports optional `wait: true` polling up to 270 seconds.

## Tests

```bash
node --test connectors/spug/server.test.mjs
```
