# Octopus Roadmap

**English** · [简体中文](roadmap.md) · [日本語](roadmap.ja.md)

See the [design specification](design.en.md) for functionality and protocols, the [architecture](architecture.en.md) for runtime boundaries, and the [UI specification](ui.en.md) for interactions.

## Current Status

- **Agents and execution.** Two-role (`main` + `worker`) mailbox collaboration, separate workbench and browser containers, host CLIs, and the daemon's native OpenAI-compatible tool loop are implemented. `main` replies directly to users with streaming and manages workers in its own channel. Schedules and subscriptions enter `main` directly through the unified event bus.
- **Apps and nodes.** Connectors, credentials, and apps use a unified three-layer model. The official Git and SSH connectors support UDS hosting and start/stop controls. Cross-node delegation goes through `peer`, with project-scoped authorization, delegated approvals, and result delivery. See the [connector development guide](connector-dev.en.md) for external integrations.
- **Web and Gen UI.** `apps/web/` is the only frontend source. Interactive chat blocks, personal chat docks, controlled direct calls from sandboxed canvases, the full-viewport Gen Shell, and native fallback are implemented (Batch 5A / 5B). Approval cards show redacted content and the reason for approval. `account.fetch_models` is for user-initiated, read-only discovery and does not change configuration. The UI adds newly discovered models and selects them by default, keeps existing entries, and does not mark models that disappear from the remote list.
- **WASM.** `runtime:wasm`, permission-based CSP and sandbox teardown on revocation, and the Transferable binary bridge via `requestAssetBuffer` (tracking the effective upload limit up to 100 MiB) are in the current baseline. Two targeted daemon unit tests and one targeted Web VM unit test passed. Real-browser and GPU acceptance were not performed, and the full test suite and M1 gate were not rerun.
- **Global users, multi-human group chat, and unified authorization (Batch A — daemon backend core).** Implemented in the daemon: two-role (`owner` / `member`) user accounts (seamless `admin` migration, per-account rate limiting, instant session revocation and `/ws` teardown on disable), native multi-human group chat (`channel_members`, mandatory `@` or `reply_to main` trigger for >1 members, `muted` mode, delimited background context injection, verified `sender` metadata), unified `rules` for on-demand approvals and pre-grants (`user`/`channel`/`owner` grantees, `*` and `*:read`, `expires_at`, multi-owner OR-sign, `approval.request_grant`, unified project/channel creation gate and member-created project guardrails), and anti-privilege-escalation hard gates (causal `triggered_by` propagation, no mixed-triggerer batching/absorption, internal-project isolation, and strict per-user HTTP/WS filtering).
- **Open source.** The public history was restarted with a single clean commit under the [0BSD license](../LICENSE). See the [third-party notices](../THIRD_PARTY_NOTICES.md) for the licenses of bundled third-party code.

## Next Steps

**Batch B (Multi-human group chat and global users Web UI):** wire user management, pre-grant dialogs, channel member & trigger-mode settings, `@` mention autocomplete and multi-user sender metadata, grant-request flows, and multi-owner approval cards in `apps/web/`.

**Batch 5C** includes a trusted offline 3D/WebGL runtime and controlled writes from the site-wide Gen Shell.

- **Offline runtime.** Ship trusted renderers with the product, pin dependencies by version and content hash, and reject unknown references. Cap bundle size, GPU usage, and texture budgets without relaxing CSP, sandbox, or network permissions.
- **Controlled writes.** `ui_capabilities` grants UI runtime capabilities, while `canvas_grants` grants specific write operations. Neither replaces the other. The site-wide shell may perform only listed writes, bound to the originating frame and view version, with existing confirmation, revocation, replay protection, and auditing. `human_only` still goes through the native UI. The server executes and persists changes before emitting structured events.
- **Acceptance.** With external network access disconnected, verify GPU font textures, click picking, and desktop and 390px narrow-screen layouts over LAN HTTP. Verify fallback to the native UI when WebGL is unavailable or its context is lost, and confirm that the system's Reduce motion setting is honored.

## Required Checks and CI

```sh
pnpm run typecheck
node --test scripts/gate-m1.test.mjs
pnpm test
```

[CI](../.github/workflows/ci.yml) covers routine unit tests and type checking, excluding the M1 gate, some container-related tests, and the Web smoke test. It does not replace the local M1 gate or Docker acceptance. For Web UI changes, follow the [UI acceptance rules](ui.en.md#0-running-and-validating-the-ui).

## Open Decisions

- **Agent self-diagnostics.** Use `hostOnly` to read version, runtime status, and bounded, redacted logs for internal projects only, without expanding credential or write permissions.
- **Workspace reuse.** Evaluate a controlled, writable project-level cache and on-demand archiving and restoration of workspace snapshots while preserving isolation.
- **Event wake-ups.** Evaluate letting subscriptions select fields and deliver a redacted, length-limited summary to reduce lookups after wake-up.
- **Other candidates.** Extend standalone connectors as needed (`email`, `screen`, `ftp`). Decide plugin installation, hot-unloading, and in-flight task semantics, as well as concurrency limits for `/ws` and `/node/v1/ws`. The OpenAPI importer, program panels, time- or parameter-scoped authorization, and a dynamic script sandbox are not scheduled. Update the [design specification](design.en.md) before scheduling.

## Cleanup Backlog

- **Compatibility and deduplication.** Remove `LEGACY_INBOX_DUTY` from `runner.ts`, evaluate removing the browser's `cleanupStaleWindows`, simplify credential hashing in `http-connector.ts`, and remove the compatibility read for a legacy single-valued `worker.model` once old data and callers have migrated. No ongoing writes in the old format have been confirmed.
- **Required checks.** `gate-m1.mjs` currently uses `--from`, and both it and `ai-provider-cli.ts` hardcode `claude-o` / `claude-d`. Switch to `--provider <id>`. The Web smoke test still uses fixed waits. The intermittent failure under a full concurrent run was not reproduced in this round.
- **Further verification.** Check whether concurrent probes for the same CLI are duplicated, whether the `queue_latest` polling delay can be avoided, and whether cascading triggers in schedule storage can be consolidated.
