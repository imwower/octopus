# SSH connector

**English** · [简体中文](README.md) · [日本語](README.ja.md)

The Simplified Chinese original is authoritative.

In Octopus-managed mode, the Octopus daemon automatically detects the `ssh` connector and builds `octopus-connector-ssh:latest` from this repository when starting the connector. You can also prebuild the image with `pnpm run connector-ssh-image`. The instructions below are for a standalone deployment.

Build and start the connector on the daemon host. Reuse the [Git connector](../git/README.en.md)'s `OCTOPUS_WORKSPACE_TOKEN` (at least 32 bytes) and the daemon's workspace volume. Set the token in the daemon's runtime environment and pass it through standard input when starting the connector. Git and SSH can run at the same time. The daemon sends the token only to the loopback origins configured in `OCTOPUS_GIT_BASE_URL` and `OCTOPUS_SSH_BASE_URL`, respectively. The default SSH connector URL is `http://127.0.0.1:8790`. Find the workspace volume name by the Docker labels `octopus.kind=workspaces` and `octopus.instance=<instance_id>`.

```sh
docker build -f connectors/ssh/Dockerfile -t octopus-connector-ssh:latest .
printf '%s\n' "${OCTOPUS_WORKSPACE_TOKEN:?}" | docker run --rm -i --init --name octopus-connector-ssh --read-only \
  --cap-drop ALL --security-opt no-new-privileges --ulimit core=0 \
  -p 127.0.0.1:8790:8790 -e OCTOPUS_SSH_BASE_URL \
  --mount "type=volume,source=${OCTOPUS_WORKSPACES_VOLUME:?},target=/workspaces,volume-nocopy" \
  octopus-connector-ssh:latest
```

In Octopus, install the connector from `http://127.0.0.1:8790/openapi.json`, then create an app and grant the project access to it. `GET /healthz` checks the connector process without making a remote connection. The app settings `host`, `port` (default 22), and `user` define the remote target. The command argument `host` still selects the Octopus app and cannot change the remote address. SSH hostnames are resolved from inside the container. Jump hosts and connection reuse are not supported.

### Host fingerprints and credentials

- Prefer to obtain the OpenSSH `SHA256:…` host fingerprint from a trusted administrator or the target host's console, then save it in the app's `host_fingerprint`. If the field is left blank, the first call returns a fingerprint for verification and disconnects at that stage. It does not send a password, attempt private-key authentication, or run an operation. Verify the fingerprint, enter it manually, and retry. The connector rejects a mismatched fingerprint and does not update it automatically.
- Use Octopus's **Password** credential type for a password and **Key** for a private key without a passphrase. The credential's username must match the app's `user`. For a private key with a passphrase, use the **Custom request headers** credential type. Store `X-Octopus-Auth-Type` (`key`), `X-Octopus-Auth-Key` (the raw private key encoded as standard Base64), and `X-Octopus-Auth-Passphrase` (the UTF-8 passphrase encoded as standard Base64) only in that credential. Do not put them in app options or command arguments. The connector receives credentials on each call. It does not mount the daemon's credential directory or write authentication material to files or logs.

### Commands

| Command | Parameters and results |
| --- | --- |
| `ssh.exec` | Requires `body.command`. Optional `body.cwd`, `body.timeout_ms` (15 seconds by default, up to 25 seconds, including connection setup), and `body.max_output_bytes` (256 KiB by default and at most 256 KiB for stdout and stderr combined). Returns `stdout`, `stderr`, `exit_code`, `signal`, and `truncated`. No interactive terminal is provided. A timeout disconnects locally but does not guarantee that the remote process stops. Requires approval by default. |
| `ssh.list` | Requires `path`. `limit` defaults to 100 entries and cannot exceed 100. Returns `entries` and `truncated`. |
| `ssh.read` | Requires `path`. `max_bytes` defaults to 1 MiB and cannot exceed 1 MiB. Without `workspace_path`, returns `content_base64`, `bytes_read`, and `truncated`. With `workspace_path`, saves only a complete file to a new path in the current worker's workspace. The parent directory must exist. An oversized file is not written, and existing files are never overwritten. |
| `ssh.write` | Requires `body.path` and exactly one of `body.content` (UTF-8), `body.content_base64`, or `body.workspace_path`, up to 1 MiB. Returns `bytes_written`. Overwrites any existing remote file. Check the remote result after a timeout or interruption. Requires approval by default. |

A `workspace_path` such as `reports/server.log` is relative to the current worker's `/home/desktop/workspace`. Uploads do not read links or files belonging to other workers. `ssh.exec` and `ssh.write` follow Octopus's existing approval policy for external operations. The connector has no rules that exempt commands based on their text.

### Tests

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter octopus-connector-ssh test
```

The tests use a temporary local `ssh2` server, so they need no external SSH host, real keys, or passphrases. `ssh2` handles the SSH handshake, authentication, and SFTP without an OpenSSH subprocess, private key files, or native add-ons.
