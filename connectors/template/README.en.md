# Minimal Octopus third-party connector template

**English** · [简体中文](README.md) · [日本語](README.ja.md)

A Node.js HTTP / OpenAPI 3.0 connector template with no third-party dependencies. It satisfies all validation rules in the [connector development specification](../../docs/connector-dev.en.md).

## What's included

- `openapi.json` declares `health`, `list_items` (read-only), and `create_item` (external write), plus the sample event `demo_connector.item_created`. App options are `base_url` (required, defaults to the local loopback address `http://127.0.0.1:8791`), `environment`, and `default_tag`.
- `server.mjs` serves `/openapi.json`, `/healthz`, and `/items`, validates `X-Octopus-Options`, and supports optional Bearer token authentication and structured 422 errors.

After creating an item, `POST /items` returns only an `event_preview` for the event and does not actually publish it. To send real events, implement the [inbound HTTP or WebSocket event protocol](../../docs/connector-dev.en.md#declaring-and-sending-events-http-connectors-only).

## Start and connect in three steps

1. **Start the template service.** It requires Node.js 22+ and listens on `127.0.0.1:8791` by default.

   ```bash
   node connectors/template/server.mjs
   # To enable Bearer token authentication:
   # DEMO_CONNECTOR_TOKEN=your-secret-token node connectors/template/server.mjs
   ```

2. **Add the connector and an app in Octopus.**
   - Go to **Settings → Connectors → Add connector**, enter `http://127.0.0.1:8791/openapi.json` as the discovery URL, and install it. If you enabled token authentication, select the matching `token` credential for discovery.
   - Confirm that the preview marks `health`, `list_items` (read-only), and `create_item` (external write) as **supported**.
   - Go to **Settings → Apps → Add app**, select the connector, confirm the service URL, adjust the environment and default tag as needed, and enable the app in your project.

3. **Run a quick local check.**

   ```bash
   curl -s http://127.0.0.1:8791/openapi.json | head -c 200
   curl -s http://127.0.0.1:8791/healthz
   curl -s -X POST http://127.0.0.1:8791/items \
     -H 'content-type: application/json' \
     -d '{"title":"Test item"}'
   ```
