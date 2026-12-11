# Git connector

**English** · [简体中文](README.md) · [日本語](README.ja.md)

The Simplified Chinese original is authoritative.

In Octopus-managed mode, the Octopus daemon automatically detects the `git` connector and builds `octopus-connector-git:latest` from this repository when starting the connector. You can also prebuild the image with `pnpm run connector-git-image`. The instructions below are for a standalone deployment.

Run these steps on the host where the daemon runs. `OCTOPUS_WORKSPACE_TOKEN` is a random access token of at least 32 bytes dedicated to this daemon and the local Git connector. Set it in the daemon's runtime environment. The container command below passes the same value through standard input. The daemon sends the token only to the loopback origin configured in `OCTOPUS_GIT_BASE_URL`, which defaults to `http://127.0.0.1:8789`.

Set `OCTOPUS_INSTANCE_ID` to `instance_id` from the `meta` table in the daemon's SQLite database. Set `OCTOPUS_WORKSPACES_VOLUME` to the workspace volume name for that database. After opening a shell in any worker, you can find the volume in Docker by its `octopus.kind=workspaces` and `octopus.instance=<instance_id>` labels. For a new instance, you can also calculate the name from the repository root with `workspacesVolume(stateDir(), instanceId)`. The functions are in [desktop.ts](../../apps/daemon/src/desktop.ts) and [state.ts](../../apps/daemon/src/state.ts), respectively.

For private repositories or to restrict which repositories an app can access, set **Allowed repositories** in that app's Octopus settings, with one full remote URL per line. Once configured, the app's remote operations (`clone`, `fetch`, `pull`, `push`) are limited to the listed repositories, and credentials may be injected only for those repositories. If the list contains exactly one repository, `clone` defaults to that repository when `url` is omitted. The optional container environment variable `OCTOPUS_GIT_AUTH_REMOTES` sets a host-level limit on where credentials can be used, with one full remote URL per line. If the app has no **Allowed repositories** configured, credentials apply only to `OCTOPUS_GIT_AUTH_REMOTES`. If both lists are set, only repositories on both lists can receive credentials. Use tokens and passwords over HTTPS and private keys over SSH. Public repositories need no credentials.

```sh
docker build -f connectors/git/Dockerfile -t octopus-connector-git:latest connectors/git
printf '%s\n' "${OCTOPUS_WORKSPACE_TOKEN:?}" | docker run --rm -i --init --name octopus-connector-git --read-only --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777,size=64m \
  --cap-drop ALL --security-opt no-new-privileges --ulimit core=0 \
  -p 127.0.0.1:8789:8789 -e OCTOPUS_GIT_AUTH_REMOTES \
  --mount "type=volume,source=$(docker volume create --label octopus.managed=true --label octopus.kind=workspaces --label "octopus.instance=${OCTOPUS_INSTANCE_ID:?}" "${OCTOPUS_WORKSPACES_VOLUME:?}"),target=/workspaces,volume-nocopy" \
  octopus-connector-git:latest
```

In Octopus, use `http://127.0.0.1:8789/openapi.json` to discover and install the connector. Create an app from the Git connector and grant the project access to it. Workers clone through the Git app, edit with `fs.*` or under `workspace/<dir>` from the shell's starting directory (the container path is `/home/desktop/workspace/<dir>`), then commit and push through the app. The connector manages Git metadata. `clone` uses the repository name as `dir` by default. Pass the same `dir` to other operations. In `commit`, specify `paths` or set `all: true` to stage all changes. The remote is named `origin`, and `push` supports a normal push.

The workspace is reclaimed along with the worker. To keep your work, commit and successfully push it or save it with `artifact.save`, using a path such as `workspace/<dir>/<file>`. An existing desktop container is not automatically removed when its mount does not match. An administrator must export any needed files or finish pushing before removing and recreating the container.
