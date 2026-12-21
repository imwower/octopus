# Octopus Architecture

**English** · [简体中文](architecture.md) · [日本語](architecture.ja.md)

This document explains the trust boundaries between processes and containers, the main data paths, and the key workflows. See the [design specification](design.en.md) for the full functionality and protocols and the [roadmap](roadmap.en.md) for progress.

## System Overview

`daemon` is the sole trusted control plane. It serves the Web UI and API on the same port, manages identity, permissions, approvals, execution records, mailboxes, and the event bus, and creates and reclaims agent sessions and containers.

Projects and channels organize collaboration. `main` handles direct user conversation, planning, and orchestration, and `worker` handles isolated execution. Mailboxes carry messages, and the event bus connects system and external events. Connectors declare capabilities, apps configure targets, and credentials store only authentication information. `peer` uses the same app model. See [Concepts and Rules](design.en.md#1-concepts).

```mermaid
flowchart LR
  user["User / apps/web"]
  boot["bootloader"]
  daemon["daemon<br/>Command routing, authentication, approvals, mailboxes, and events<br/>Holds business credentials and third-party AI keys"]
  ai["AI provider"]
  agent["Official CLIs on the host<br/>Separate sessions for main / worker"]
  desktop["desktop container<br/>One isolated workspace per worker"]
  browser["browser container<br/>Each enabled browser engine runs independently"]
  connector["External connector service<br/>OpenAPI / MCP Streamable HTTP"]
  remote["Other Octopus nodes"]
  net["External network"]

  boot -->|"Starts"| daemon
  user <-->|"Commands, approvals, and live updates"| daemon
  agent <-->|"Local MCP and mailboxes"| daemon
  agent <-->|"Direct connection from official CLIs"| ai
  daemon <-->|"Third-party model API"| ai
  daemon <-->|"shell / fs"| desktop
  daemon <-->|"Browser RPC and view proxy"| browser
  daemon <-->|"OpenAPI / MCP"| connector
  daemon <-->|"Peer WebSocket and HTTP fallback"| remote
  daemon -->|"Built-in fetch"| net
  desktop --> net
  browser --> net
```

Users and agents share the command pipeline, but the daemon authenticates their identity and origin instead of trusting claims in call parameters.

- The Web UI calls commands as `user` and receives updates over `/ws`.
- Host agents use Octopus tools through loopback MCP. Each turn gets a new `/mcp` token that is revoked when the turn ends.
- For deterministic user-triggered actions, the server executes and persists the state change before emitting a structured event. Approval and auditing stay in the daemon and do not rely on agents to relay them.

## Core and Runtime Isolation Boundaries

| Location | What runs there | Trust boundary |
| --- | --- | --- |
| Host · daemon process | Web UI and API, command pipeline, storage, and lifecycle management. `http` / `mcp` / `peer` and `fetch` run in-process | Injects credentials, redacts output, and constrains network access. Agents do not hold external business credentials or third-party AI keys |
| Host · official CLIs | Native Claude, Codex, and Antigravity runtimes with separate sessions | Users install and sign in on the host. Octopus only discovers CLIs on the host and connects directly over their protocols |
| Docker · `desktop` | One workbench per `worker`, running `shell.*` / `fs.*` | No host directories, AI keys, or business credentials. Only the worker's own writable workspace and a project-level read-only shared volume are mounted |
| Docker · `browser` | One persistent container per enabled Chrome / Firefox engine | No host ports are published. Browser sign-in state stays in a named browser volume. Workers can only operate pages they opened |
| External connector services | Standard OpenAPI or MCP interfaces. Git and SSH can also be managed by the daemon | The daemon injects the authentication required by the target based on the app. Official managed connectors use controlled Unix Domain Sockets. Independently deployed connectors still use standard HTTP(S) |

**Hard requirement.** Never initiate official CLI OAuth login inside a container, spoof `SSH_CONNECTION`, or transfer account sign-in state into a container. The daemon holds third-party API keys and follows the provider's protocol, either through a dedicated model proxy for the host CLI or by calling the API directly. It does not borrow official CLI sign-in state.

Identity and resource ownership stay unchanged when data crosses a boundary.

- The daemon determines caller identity from its authenticated context. Call parameters, connector responses, and event payloads cannot specify the source identity.
- Credentials stay on their own node, and outputs stay on the node that produced them. Cross-node transfers carry results and resource references, not credentials or account sign-in state.

### Session, Workspace, and Browser Lifecycles

- **Host sessions.** Agy ACP and Codex app-server reuse a stdio parent process per agent and reclaim it after 10 minutes of inactivity. Each turn opens or resumes its own protocol session. See [Agent Runtime](design.en.md#8-agent-runtime) for protocol details.
- **Container isolation.** `desktop` and `browser` use separate network namespaces and read-only root filesystems. `main` does not create a `desktop`. The worker's writable workspace is at `/home/desktop/workspace`, and the project shared volume at `/home/desktop/shared` is read-only.
- **Retaining outputs.** The workspace is cleaned up when its `worker` or `desktop` is reclaimed. Use `artifact.save` or authorized Git operations for outputs that need to be delivered or retained without depending on the container's lifetime.
- **Browser transport.** Chrome uses a CDP pipe, and Firefox's Marionette listens only on loopback inside the container. The daemon bridges RPC and VNC over stdio. Users interact with the browser through the channel canvas or floating window, without connecting directly to the container.

## Projects, Channels, and Mailboxes

A project contains multiple channels. Each channel has one fixed `main`. `main` reuses or spawns `worker` agents as needed.

- Users interact directly with `main`. Regular text replies stream live and are auto-sanitized and persisted to the channel (use `channel.post` when attaching files, sending declarative `ui` blocks, setting `reply_to`, or posting multiple distinct messages in one turn). `outbox.send` is strictly for `main <-> worker` messaging within a channel; a `worker` exchanges messages only with its `main` and cannot speak directly to users. Execution records and system notices stay with their channel.
- `outbox` and `inbox` are the sending and receiving views of the same logical message. The runner batches incoming mail before starting a turn. Short messages can be inlined directly. Fetch the rest with `inbox.read` and acknowledge processing with `inbox.ack`. Schedules and events route directly into `main`'s inbox in one hop without an intermediate relay, and do not start the model directly.
- Two-tier pause: `mode: 'main'` (accepting legacy alias `'chat'`) pauses only `main` while keeping `worker`s running; an emergency stop (`mode: 'emergency'`) interrupts every agent and in-flight command in the channel. Resume preserves sessions and containers. See [Agent Runtime](design.en.md#8-agent-runtime) for the protocol.

## Key Flows

1. **Connect an app (as needed).** Install an external connector or choose the built-in `peer` connector, add an app, configure its target, options, functions, and optional authentication-only credentials, then enable it for the project. See the [connector developer specification](connector-dev.en.md) for external integrations.

2. **Receive and delegate work.** `main` directly receives channel user messages, schedules, and event wake-ups, replies directly with streaming when appropriate, or breaks down the work and assigns it to a `worker` or delegates it to the remote `main` through `peer.delegate`.

3. **Validate and approve.** The daemon checks identity, permissions, and whether the capability is enabled. If approval is required, the channel card and global Approvals page show the same request. Only approved requests are executed, and denials and expirations are recorded. See [Permissions and Credentials](design.en.md#7-permissions-and-credentials).

4. **Execute and record.** The target determines the execution path.

   - The relevant built-in module or container executes local commands. For external apps, the daemon injects authentication and calls the connector.
   - The remote node handles delegation according to its inbound switch and the access token's project scope and `local` / `delegate` / `auto` policy. The `/node/v1/*` and `/node/v1/ws` wire protocol remains unchanged (`main <-> main`). Results, delegated approvals, and events return over the initiator's outbound WebSocket. After a disconnect, HTTP catches up from the cursor.
   - Remote artifacts stay on the originating node and are streamed through a proxy on demand. If the remote outcome is unknown, query `peer.status` first and do not replay automatically. See [Node Peering](design.en.md#68-octopus-node-peering-peer-only-path).

5. **Deliver the result.** The daemon records execution results and artifact references, and `main` summarizes and replies directly to the user in the channel. In cross-node collaboration channels (`source.kind === 'peer'`), streaming is disabled and the remote `main` explicitly returns results and attachments via `peer.complete` (with a safe terminal-reply fallback guard when no worker/peer dispatch or `agent.sleep` occurred). `chain_id` links the execution chain without a separate task entity.
