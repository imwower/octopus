# 第三方连接器开发规范

可复制 [起步模板](../connectors/template/README.md)，完整容器化示例见 [Git](../connectors/git/README.md) 与 [SSH](../connectors/ssh/README.md)。

## 1. 发现与命名

| 协议 | 同一 `spec` 地址的探测顺序 | 支持凭证与可选能力 |
| --- | --- | --- |
| HTTP / OpenAPI 3.x | 先以 `GET <spec>` 读取 OpenAPI JSON | `token`、`password`、`headers`、显式 `key`；可选 WebSocket、入站事件、worker 工作区 |
| MCP Streamable HTTP | OpenAPI 探测失败后，尝试 `initialize` + `tools/list` | `token`、`headers`；分页发现上限 500 工具、总量 2 MiB、单工具 schema 64 KiB |

- `spec` 是最长 2048 字符的 HTTP(S) URL，不得内嵌用户名或密码；探测可传一次性 `credential` 注入认证头，不持久化。
- 安装名 `name` 匹配 `^[a-z][a-z0-9_]*$`，最长 64 字符，不得与 `peer`、`http`、`mcp`、`browser`、`fetch`、`artifact`、`daemon`、`ui`、`fs`、`program`、`service` 等保留名、权限分组或现有命令前缀冲突。
- 建议名优先取 OpenAPI 的 `x-octopus.id`，其次 `info.title`；MCP 取 `serverInfo.name`。统一拆驼峰、转小写和下划线并截断至 64 字符，缺失则用 `connector`。
- MCP 工具由 `annotations.readOnlyHint` 或 `x-octopus.readOnly` 声明只读，缺省为 `false`。应用选项读取 `initialize` 响应 `_meta` 或 `serverInfo` 中的 `x-octopus.options_schema`，认证类型限于 `token`、`headers`。

## 2. OpenAPI 3.x 与命令映射

- 文档须为 JSON 对象，`openapi` 为以 `3.` 开头的字符串且 `paths` 为对象。仅统计 `GET/HEAD/POST/PUT/PATCH/DELETE`，超过 500 个操作时拒绝整份文档。
- 命令名取 `operationId`，缺省用 `${method}_${path}`；名称规范化到 `^[a-z][a-z0-9_]*$`，非字母开头加 `cmd_`，重名加 `_2`、`_3`，完整命令名为 `<connector>.<cmd>`。
- `path` 和 `query` 映射为同名顶层字段；路径参数必填，值不得为空、`.` 或 `..`；数组查询值编码为重复同名参数。`application/json` 请求体映射到顶层 `body`，按 `requestBody.required` 决定是否必填；忽略选填的 `header` / `cookie` 参数。
- HTTP 应用 `base_url` 仅允许 HTTP(S)，不得内嵌账密、查询串或片段。运行时以它拼接路径并校验同源和路径前缀，不直接使用 OpenAPI `servers` 发请求；仅在未声明 `options_schema` 时将合法 `servers[0].url` 用作配置默认值。未声明 `base_url` 字段时，HTTP 取 `spec` 的源，MCP 取完整 `spec`。
- OpenAPI `GET/HEAD` 默认只读，其余默认非只读。daemon 将 `read_only: true` 映射到 `read`，否则为 `external`，第三方不能自定义 `risk`。操作上的 `x-octopus.canvasReadable: true` 或 `x-octopus-canvas-readable: true` 仅对只读命令生效。

### 不支持的操作

单条操作触发任一条件即标记 `supported: false`，不能启用或调用。

1. 必填 `header` / `cookie` 参数，或参数 `$ref` 无法解析。
2. 非 `application/json` 请求体，或请求体 `$ref` 无法解析。
3. 路径模板中的占位符未在 `parameters` 中以 `in: "path"` 声明。
4. 参数名为 `body` 或 `host`（后者由 daemon 注入应用目标名），或不同位置的参数重名。
5. `input_schema` 含 `pattern` 或 `patternProperties`，以防同步校验 ReDoS。
6. 循环、不可解析或外部 `$ref`；仅允许 `#`、`#/$defs/<name>`、`#/definitions/<name>`，OpenAPI 的 `#/components/schemas/` 先改写为 `#/$defs/`。
7. 展开 `$defs` 后 `input_schema` 超过 64 KiB（65,536 字节），或无法经 `zod.fromJSONSchema` 转换。

## 3. 认证与错误脱敏

认证头由 daemon 注入，Agent 不能伪造或覆盖。

| 纯凭证类型 | 传输请求头 | 约束 |
| --- | --- | --- |
| `token` | `Authorization: Bearer <secret>` | 无额外地址限制 |
| `password` | `Authorization: Basic <base64(username:secret)>` | `username` 必填且不含 `:` |
| `headers` | 原样发送自定义头（1–32 项，禁止保留头） | 含 `x-octopus-auth-key` 或 `x-octopus-auth-passphrase` 时仅限 HTTPS 或本机回环 |
| `key` | `X-Octopus-Auth-Type: key`、`X-Octopus-Auth-Key: <base64(secret)>`、可选 `X-Octopus-Auth-Username` | 须在 `options_schema.auth.types` 显式声明；仅限 HTTPS 或本机回环（`127.0.0.1`、`[::1]`、`localhost`） |

- 未声明 `options_schema` 时，daemon 按 `components.securitySchemes` 与 `security` 推导 `auth.mode` 和 `auth.types`，将 `bearer`、`basic`、`apiKey in header` 分别映射到 `token`、`password`、`headers`，无法映射时回退这三类，不含 `key`。
- 非 2xx 仅解析 `Content-Type: application/json` 且不超过 16 KiB 的可读响应，提取字符串 `error`；422 另取安全整数 `exit_code` 和字符串 `stdout`、`stderr`。文本脱敏、折叠空白后各截断至 400 字符；非 JSON、超限或不可读时仅返回状态码。
- daemon 屏蔽响应中的凭证密文（至少 8 字符）、认证头值、私钥行片段（至少 16 字符）等，错误文本还屏蔽 PEM 私钥块、URL、`Bearer`/`Basic`/`Token` 和常见密钥前缀。连接器自身也须脱敏响应和日志，不回显凭证或原始异常堆栈。

## 4. 应用选项与工作区

在 OpenAPI 根对象 `x-octopus.options_schema` 声明严格对象（拒绝未知字段，兼容顶层 `x-octopus-service-schema`）。

```json
{
  "auth": { "mode": "optional", "types": ["token"] },
  "fields": [
    { "name": "base_url", "label": "服务地址", "type": "url", "required": true, "default": "http://127.0.0.1:8791" },
    { "name": "environment", "label": "运行环境", "type": "select", "default": "dev", "options": ["dev", "staging", "prod"] }
  ]
}
```

- `auth` 必填，`mode` 为 `required | optional | none`，`none` 禁传 `types`。
- `fields` 选填，每项是严格对象 `{ name, label, type, required?, default?, options?, pattern?, min?, max? }`。
  - `name` 匹配 `^[a-zA-Z_][a-zA-Z0-9_]*$`，禁止重名、`__proto__` / `constructor` / `prototype`，也禁止疑似凭据名，如 `password`、`passwd`、`secret`、`token`、`authorization`、`cookie`、`credential`、`api_key`、`access_key`、`private_key`、`header`（拆驼峰后不区分大小写）。
  - `type` 为 `text | url | number | boolean | select | list`；`select` 须有非空 `options`；`pattern` 仅供 `text`，最长 200 字符，最多一个变长量词、四个分支或可选项，禁止分组后量词和回溯引用。
- `project_options` 选填，同 `fields`，其中 `select` 额外支持 `options_source`。
- daemon 将非空选项（不含 `base_url`）转为 UTF-8 JSON，经无填充 Base64URL 编码放入 `X-Octopus-Options`，编码后不超过 8192 字节，并移除凭证中伪造的同名头。
- `x-octopus.workspace: true` 只允许已授权的本机 worker 调用，注入 `X-Octopus-Workspace`，本机白名单源另带 `X-Octopus-Workspace-Token`。请求和事件均不走 WebSocket。

## 5. 请求传输

HTTP 调用默认超时 30 秒，响应体最多 2 MiB（2,097,152 字节），超出中断并报错。仅 `GET/HEAD` 跟随跳转，最多五次，且不得离开 `base_url` 的源和路径前缀。

OpenAPI 可在 `x-octopus.ws` 声明 `{ "path": "/ws", "protocol": "octopus-http-ws-v1" }`。`path` 必须以 `/` 开头，不含 `//`、`://`、反斜线、空白、控制字符、`?`、`#`。

- daemon 连接 `ws(s)://<base_url_origin><path>`，协商 `octopus-http-ws-v1`，携带认证头和 `X-Octopus-Options`，不发送 `Origin`。建连超时 2 秒，无事件订阅时空闲 30 秒回收，单帧最多 2 MiB + 256 B。
- 请求帧为 `{"type":"http_request","id":"<uuid>","method":"GET","path":"/items","query":{},"body":null}`。`path` 含 `base_url` 的基础路径，重复查询值用字符串数组，事件链调用另带 `event_context: { chain_id, depth }`。
- 响应帧为 `{"type":"http_response","id":"<uuid>","status":200,"body":{}}`，`id` 与请求一致，成功或失败按 HTTP 处理。
- 建连或发帧前失败自动回退 HTTP；发帧后断连仅只读 `GET/HEAD` 可在剩余超时内回退，其他操作报不确定错误且不重放。

## 6. 可选入站事件

### 事件声明与上报（仅 HTTP 连接器）

- 在 `x-octopus.events` 声明最多 100 项，每项为事件名字符串或 `{ name, description?, payload_schema? }`；描述不超过 512 字符，schema 不超过 8192 字节，自动剥离 `pattern` 与 `patternProperties`。
- 事件名匹配 `^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$`，最长 160 字符，以安装名 `<connector>.` 开头且在连接器内唯一。禁止 `connector.`、`approval.`、`worker.`、`channel.`、`agent.`、`schedule.`、`ui.version.` 等系统保留前缀。
**WebSocket** 在 `octopus-http-ws-v1` 连接上推送事件帧。

```json
{"type":"event","event_type":"demo_connector.item_created","payload":{"id":"1","title":"示例条目"}}
```

**HTTP** 向 `POST <daemon>/events/ingest` 发送相同 JSON，省略 `type`，携带 `Authorization: Bearer <43 字符入站令牌>`。令牌由 `event.ingest_key_issue` 为应用签发，不是应用调用连接器的凭证。

- `payload` 须为 JSON 对象，嵌套深度小于 32，序列化不超过 8192 字节。可选 `dedupe_key` 为 1–256 字符。
- `chain_id` 为 UUID，`depth` 为 0–5 的整数。独立事件省略链字段；回报已有链时从 WebSocket 的 `event_context` 或 HTTP 的 `X-Octopus-Event-Chain`、`X-Octopus-Event-Depth` 取父链，沿用 `chain_id` 并将 `depth` 加一。

## 7. 本地接入自检

1. `GET /openapi.json` 返回 `200` 和合法 OpenAPI 3.x JSON，最多 500 个操作。
2. 命令输入通过[支持范围检查](#不支持的操作)，`options_schema` 不含凭据字段；使用 `key` 时已显式声明且部署在 HTTPS 或本机回环地址。
3. 服务端正确解码并校验 `X-Octopus-Options` 的 Base64URL JSON；若缺少必需配置或配置非法，返回 `400 { "error": "..." }`。
4. 非 2xx 返回不超过 16 KiB 的 JSON 错误体，422 可附结构化字段；响应及日志不回显凭证。
5. 在「设置 → 连接器 → 添加连接器」填入 `spec`，确认所有预期命令受支持且读写分类正确。如声明事件，验证所选入站通道确实能送达事件。
