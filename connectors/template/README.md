# Octopus 第三方连接器最小模板

零第三方依赖的 Node.js HTTP / OpenAPI 3.0 连接器模板，完整满足 [docs/connector-dev.md](../../docs/connector-dev.md) 的全部校验规则。

## 包含内容

- `openapi.json`：声明 `health`、`list_items`（只读）和 `create_item`（外部写操作），以及示例事件 `demo_connector.item_created`。应用选项为 `base_url`（必填，默认本机回环地址 `http://127.0.0.1:8791`）、`environment`、`default_tag`。
- `server.mjs`：提供 `/openapi.json`、`/healthz` 和 `/items`，校验 `X-Octopus-Options`，支持可选 Bearer 令牌与 422 结构化错误。

`POST /items` 创建条目后仅返回 `event_preview` 作为事件预览，不会实际发布事件。真实上报须接入 [HTTP 入站或 WebSocket 事件协议](../../docs/connector-dev.md#事件声明与上报仅-http-连接器)。

## 三步启动与接入

1. **启动模板服务**（Node.js 22+，默认监听 `127.0.0.1:8791`）：

```bash
node connectors/template/server.mjs
# 如需启用 Bearer 令牌鉴权：
# DEMO_CONNECTOR_TOKEN=your-secret-token node connectors/template/server.mjs
```

2. **在 Octopus 添加连接器与应用**：
   - 打开 **设置 → 连接器 → 添加连接器**，填入发现地址 `http://127.0.0.1:8791/openapi.json`（如启用了令牌，选择对应 `token` 凭证用于探测）并安装。
   - 确认预览列表中的 `health`、`list_items`（只读）与 `create_item`（外部写操作）均为**支持**状态。
   - 在 **设置 → 应用 → 添加应用** 选择该连接器，确认服务地址，按需调整运行环境与默认标签，再在项目中启用。

3. **本地快速自检**：

```bash
curl -s http://127.0.0.1:8791/openapi.json | head -c 200
curl -s http://127.0.0.1:8791/healthz
curl -s -X POST http://127.0.0.1:8791/items \
  -H 'content-type: application/json' \
  -d '{"title":"测试条目"}'
```
