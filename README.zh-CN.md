# Octopus

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

Octopus 是一套可以自行部署的 AI Agent 协作系统。Agent 在项目频道内分工。`chat` 与用户对话，`main` 制定计划并派发工作，`worker` 负责执行。Agent 通过信箱传递指令和结果。

## 核心功能

- 通过统一的 `discover`、`describe`、`execute` 接口查找、查看和执行指令。
- 在 Web 界面审批需要确认的操作，并查看执行记录。
- 通过 OpenAPI 3.x 或 MCP Streamable HTTP 连接器接入外部工具。可以由计划和事件触发工作，也可以将工作委派给其他 Octopus 节点。

## 快速开始

使用 Node.js 24 或更高版本及 pnpm 10.10.0。在仓库根目录安装依赖、设置管理员密码并启动守护进程。

```sh
pnpm install
pnpm admin set-password
pnpm start
```

打开 [http://127.0.0.1:3000/](http://127.0.0.1:3000/)，用刚设置的管理员密码登录。守护进程在同一端口提供 Web 界面，无需单独构建前端。

要运行 Agent，请在设置中配置 AI 提供商并选择模型。使用官方提供商 CLI 时，请在宿主机上安装并登录，不要在容器中进行。

`worker` 的工作台和浏览器服务分别运行在独立的 Docker 容器中。使用 `pnpm run desktop-image` 构建工作台镜像。如需在本机为浏览器服务构建 Chromium 容器镜像，运行以下命令。

```sh
pnpm run browser-image
```

## 文档

- [设计与协议](docs/design.md)
- [架构](docs/architecture.md)
- [界面规范](docs/ui.md)
- [路线图](docs/roadmap.md)
- [连接器开发指南](docs/connector-dev.md)

连接器：[Git](connectors/git/README.md) · [SSH](connectors/ssh/README.md) · [起步模板](connectors/template/README.md)。

## 许可证

Octopus 自有的软件和文档采用[零条款 BSD 许可证（0BSD）](LICENSE)，不要求保留署名。随附的 noVNC 等第三方代码仍须保留原声明并遵守原条款。详情见[第三方声明](THIRD_PARTY_NOTICES.md)。
