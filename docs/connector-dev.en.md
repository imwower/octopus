# Third-party connector development specification

**English** · [简体中文](connector-dev.md) · [日本語](connector-dev.ja.md)

Copy the [starter template](../connectors/template/README.en.md) to get started. See [Git](../connectors/git/README.en.md) and [SSH](../connectors/ssh/README.en.md) for complete containerized examples.

## 1. Discovery and Naming

| Protocol | Discovery order for the same `spec` URL | Supported credentials and optional capabilities |
| --- | --- | --- |
| HTTP / OpenAPI 3.x | First, read OpenAPI JSON with `GET <spec>` | `token`, `password`, `headers`, and explicitly declared `key`. Optional WebSocket transport, inbound events, and worker workspaces |
| MCP Streamable HTTP | If OpenAPI discovery fails, try `initialize` + `tools/list` | `token`, `headers`. Paginated discovery is limited to 500 tools, 2 MiB total, and 64 KiB per tool schema |

- `spec` is an HTTP(S) URL up to 2048 characters, with no embedded username or password. Discovery can take a one-time `credential` to inject authentication headers. It is not persisted.
- The installation `name` must match `^[a-z][a-z0-9_]*$` and be at most 64 characters. It must not conflict with reserved names such as `peer`, `http`, `mcp`, `browser`, `fetch`, `artifact`, `daemon`, `ui`, `fs`, `program`, or `service`, permission groups, or existing command prefixes.
- For OpenAPI, take the suggested name from `x-octopus.id` first and `info.title` second. For MCP, use `serverInfo.name`. Split camel-case words, lowercase and join with underscores, and truncate to 64 characters. If no name is available, use `connector`.
- MCP tools declare read-only status via `annotations.readOnlyHint` or `x-octopus.readOnly`, defaulting to `false`. App options come from `x-octopus.options_schema` in `_meta` or `serverInfo` of the `initialize` response. Authentication types are limited to `token` and `headers`.

## 2. OpenAPI 3.x and Command Mapping

- The document must be a JSON object with an `openapi` string starting with `3.` and a `paths` object. Count only `GET/HEAD/POST/PUT/PATCH/DELETE`. Reject the entire document if it has more than 500 operations.
- Take the command name from `operationId`, defaulting to `${method}_${path}`. Normalize it to `^[a-z][a-z0-9_]*$`, add `cmd_` if it does not start with a letter, and append `_2`, `_3`, and so on to duplicates. The full name is `<connector>.<cmd>`.
- Map `path` and `query` parameters to top-level fields of the same name. Path parameters are required and cannot be empty, `.`, or `..`. Encode array query values as repeated parameters with the same name. Map an `application/json` request body to top-level `body`, using `requestBody.required` to determine whether it is required. Ignore optional `header` / `cookie` parameters.
- An HTTP app's `base_url` must use HTTP(S), with no embedded credentials, query string, or fragment. At runtime, join the request path to this URL and check the origin and path prefix. Do not use OpenAPI `servers` directly to send requests. Use a valid `servers[0].url` as the configuration default only when `options_schema` is not declared. If no `base_url` field is declared, HTTP uses the origin of `spec` and MCP uses the full `spec` URL.
- OpenAPI `GET/HEAD` default to read-only. Other methods default to non-read-only. The daemon maps `read_only: true` to `read` and otherwise to `external`. Third parties cannot set a custom `risk`. The operation extensions `x-octopus.canvasReadable: true` and `x-octopus-canvas-readable: true` apply only to read-only commands.

### Unsupported Operations

An operation that meets any of these conditions is marked `supported: false` and cannot be enabled or invoked.

1. A required `header` / `cookie` parameter, or an unresolvable parameter `$ref`.
2. A non-`application/json` request body, or an unresolvable request body `$ref`.
3. A path template placeholder not declared in `parameters` with `in: "path"`.
4. A parameter named `body` or `host` (the daemon injects the app target name as `host`), or parameters with the same name in different locations.
5. `pattern` or `patternProperties` in `input_schema`, to prevent ReDoS during synchronous validation.
6. A circular, unresolvable, or external `$ref`. Only `#`, `#/$defs/<name>`, and `#/definitions/<name>` are allowed. OpenAPI's `#/components/schemas/` is first rewritten to `#/$defs/`.
7. An `input_schema` that exceeds 64 KiB (65,536 bytes) after expanding `$defs` or cannot be converted by `zod.fromJSONSchema`.

## 3. Authentication and Error Redaction

The daemon injects authentication headers. Agents cannot forge or override them.

| Authentication-only credential type | Request headers | Restrictions |
| --- | --- | --- |
| `token` | `Authorization: Bearer <secret>` | No additional address restrictions |
| `password` | `Authorization: Basic <base64(username:secret)>` | `username` is required and cannot contain `:` |
| `headers` | Custom headers are sent as supplied (1–32 entries, excluding reserved headers) | If `x-octopus-auth-key` or `x-octopus-auth-passphrase` is present, only HTTPS or local loopback is allowed |
| `key` | `X-Octopus-Auth-Type: key`, `X-Octopus-Auth-Key: <base64(secret)>`, and optional `X-Octopus-Auth-Username` | Must be declared explicitly in `options_schema.auth.types`. Only HTTPS or local loopback (`127.0.0.1`, `[::1]`, `localhost`) is allowed |

- If `options_schema` is not declared, the daemon derives `auth.mode` and `auth.types` from `components.securitySchemes` and `security`, mapping `bearer`, `basic`, and `apiKey in header` to `token`, `password`, and `headers`, respectively. If it cannot derive a mapping, it falls back to those three types, excluding `key`.
- For non-2xx responses, parse only readable `Content-Type: application/json` bodies no larger than 16 KiB and extract the string `error`. For 422, also extract `exit_code` if it is a safe integer and `stdout` and `stderr` if they are strings. Redact the text, collapse whitespace, and truncate each field to 400 characters. If the body is not JSON, exceeds the limit, or cannot be read, return only the status code.
- The daemon masks credential secret values (at least 8 characters), authentication header values, private-key line fragments (at least 16 characters), and similar content in responses. In error text it also masks PEM private-key blocks, URLs, `Bearer`/`Basic`/`Token`, and common key prefixes. Connectors must redact their own responses and logs and must not echo credentials or raw exception stack traces.

## 4. App Options and Workspaces

Declare a strict object under `x-octopus.options_schema` at the OpenAPI root. Unknown fields are rejected, and the legacy top-level `x-octopus-service-schema` is also accepted.

```json
{
  "auth": { "mode": "optional", "types": ["token"] },
  "fields": [
    { "name": "base_url", "label": "Service URL", "type": "url", "required": true, "default": "http://127.0.0.1:8791" },
    { "name": "environment", "label": "Environment", "type": "select", "default": "dev", "options": ["dev", "staging", "prod"] }
  ]
}
```

- `auth` is required. `mode` must be `required | optional | none`, and `none` must not include `types`.
- `fields` is optional. Each item is a strict object `{ name, label, type, required?, default?, options?, pattern?, min?, max? }`.
  - `name` must match `^[a-zA-Z_][a-zA-Z0-9_]*$`. Duplicate names, `__proto__` / `constructor` / `prototype`, and names that resemble credentials are forbidden. Examples include `password`, `passwd`, `secret`, `token`, `authorization`, `cookie`, `credential`, `api_key`, `access_key`, `private_key`, and `header` (matched case-insensitively after splitting camel case).
  - `type` must be `text | url | number | boolean | select | list`. `select` requires non-empty `options`. `pattern` is only for `text`, is limited to 200 characters, and allows at most one variable-length quantifier and four alternatives or optional elements. Quantifiers after groups and backreferences are forbidden.
- `project_options` is optional and follows the same format as `fields`, with additional `options_source` support for `select`.
- The daemon serializes non-empty options (excluding `base_url`) as UTF-8 JSON, encodes it as unpadded Base64URL, and sends it in `X-Octopus-Options`. The encoded value cannot exceed 8192 bytes. The daemon strips any forged header of the same name from credentials.
- `x-octopus.workspace: true` allows calls only from authorized local workers. The daemon injects `X-Octopus-Workspace` and adds `X-Octopus-Workspace-Token` for allowlisted local origins. Neither requests nor events use WebSocket.

## 5. Request Transport

HTTP calls time out after 30 seconds by default. The maximum response body is 2 MiB (2,097,152 bytes). The call is interrupted and an error is returned if it exceeds that limit. Only `GET/HEAD` follow redirects, at most five, and must stay within the origin and path prefix of `base_url`.

OpenAPI can declare `{ "path": "/ws", "protocol": "octopus-http-ws-v1" }` in `x-octopus.ws`. `path` must begin with `/` and cannot contain `//`, `://`, backslashes, whitespace, control characters, `?`, or `#`.

- The daemon connects to `ws(s)://<base_url_origin><path>`, negotiates `octopus-http-ws-v1`, and sends the authentication headers and `X-Octopus-Options`, but no `Origin`. Connection setup times out after 2 seconds. Without an event subscription, the connection closes after 30 seconds idle. Each frame is limited to 2 MiB + 256 B.
- A request frame is `{"type":"http_request","id":"<uuid>","method":"GET","path":"/items","query":{},"body":null}`. `path` includes the base path from `base_url`. Repeated query values use string arrays. Calls made as part of an event chain also carry `event_context: { chain_id, depth }`.
- A response frame is `{"type":"http_response","id":"<uuid>","status":200,"body":{}}`. Its `id` matches the request, and success or failure is handled as in HTTP.
- If connection setup fails or an error occurs before sending the frame, automatically fall back to HTTP. If the connection drops after sending the frame, only read-only `GET/HEAD` requests can fall back within the remaining timeout. Other operations report an uncertain outcome and are not replayed.

## 6. Optional Inbound Events

### Declaring and Sending Events (HTTP Connectors Only)

- Declare up to 100 entries in `x-octopus.events`. Each is an event name string or `{ name, description?, payload_schema? }`. Descriptions are limited to 512 characters and schemas to 8192 bytes. `pattern` and `patternProperties` are stripped automatically.
- Event names must match `^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$`, be at most 160 characters, start with the installation name `<connector>.`, and be unique within that connector. System-reserved prefixes such as `connector.`, `approval.`, `worker.`, `channel.`, `agent.`, `schedule.`, and `ui.version.` are forbidden.

**WebSocket** sends event frames over an `octopus-http-ws-v1` connection.

```json
{"type":"event","event_type":"demo_connector.item_created","payload":{"id":"1","title":"Sample item"}}
```

**HTTP** sends the same JSON without `type` to `POST <daemon>/events/ingest` with `Authorization: Bearer <43-character ingestion token>`. `event.ingest_key_issue` issues the token for the app. It is not the credential the app uses to call the connector.

- `payload` must be a JSON object with nesting depth below 32 and a serialized size of at most 8192 bytes. An optional `dedupe_key` is 1–256 characters long.
- `chain_id` is a UUID and `depth` is an integer from 0 to 5. For standalone events, omit the chain fields. When reporting back into an existing chain, get the parent chain from WebSocket `event_context` or HTTP `X-Octopus-Event-Chain` and `X-Octopus-Event-Depth`, keep the same `chain_id`, and increment `depth` by one.

## 7. Local Integration Checklist

1. `GET /openapi.json` returns `200` and valid OpenAPI 3.x JSON with no more than 500 operations.
2. Command inputs pass the [support checks](#unsupported-operations), and `options_schema` contains no credential fields. If using `key`, declare it explicitly and deploy over HTTPS or on a local loopback address.
3. The server correctly decodes and validates the Base64URL JSON in `X-Octopus-Options`. If required configuration is missing or the configuration is invalid, return `400 { "error": "..." }`.
4. Non-2xx responses return a JSON error body no larger than 16 KiB. A 422 response can include structured fields. Neither responses nor logs echo credentials.
5. Go to **Settings → Connectors → Add connector**, enter `spec`, and confirm that all expected commands are supported and classified correctly as reads or writes. If events are declared, verify actual delivery over the selected inbound transport.
