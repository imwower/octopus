# Octopus

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

Octopus is a self-hosted system for AI agents to collaborate in project channels. The `main` agent talks with the user, plans, and orchestrates work, while `worker` agents carry out isolated execution. Agents pass commands and results through mailboxes.

## What you can do

- Discover, inspect, and run commands through the same `discover`, `describe`, and `execute` interface.
- Review operations that need approval and follow their execution history in the Web UI.
- Connect external tools through OpenAPI 3.x or MCP Streamable HTTP connectors, trigger work from schedules and events, and delegate work to another Octopus node.

## Quick start

Use Node.js 24 or later and pnpm 10.10.0. From the repository root, install dependencies, set the administrator password, and start the daemon.

```sh
pnpm install
pnpm admin set-password
pnpm start
```

Open [http://127.0.0.1:3000/](http://127.0.0.1:3000/) and sign in with the administrator password you just set. The daemon serves the Web UI on the same port, with no separate frontend build.

To run agents, configure an AI provider and select models in Settings. If you use an official provider CLI, install it and sign in on the host, never in a container.

Worker desktops and browser services run in separate Docker containers. Build the worker desktop image with `pnpm run desktop-image`. To build the Chromium container image for the browser service locally, run the following command.

```sh
pnpm run browser-image
```

## Documentation

- [Design and protocol](docs/design.en.md)
- [Architecture](docs/architecture.en.md)
- [UI specification](docs/ui.en.md)
- [Roadmap](docs/roadmap.en.md)
- [Connector development guide](docs/connector-dev.en.md)

See also the READMEs for the [Git connector](connectors/git/README.en.md), [SSH connector](connectors/ssh/README.en.md), and [connector template](connectors/template/README.en.md).

## License

Octopus's own software and documentation are licensed under the [BSD Zero Clause License (0BSD)](LICENSE), which does not require attribution. Bundled third-party code such as noVNC keeps its original notices and terms. See [Third-party notices](THIRD_PARTY_NOTICES.md).
