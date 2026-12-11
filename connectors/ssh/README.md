# SSH 连接器

官方托管模式下，Octopus daemon 在启动 `ssh` 连接器时会自动检测并从本仓库源码构建 `octopus-connector-ssh:latest`（也可用 `pnpm run connector-ssh-image` 手动预构建）。下方为独立手动部署方式：

在 daemon 所在的宿主机构建和启动。复用 Git 连接器的 `OCTOPUS_WORKSPACE_TOKEN`（至少 32 字节）和 daemon 的工作区卷。令牌放在 daemon 的运行环境中，启动连接器时通过标准输入传入。Git 和 SSH 可以同时运行，daemon 分别只向 `OCTOPUS_GIT_BASE_URL` 与 `OCTOPUS_SSH_BASE_URL` 配置的回环源发送令牌。SSH 默认使用 `http://127.0.0.1:8790`。工作区卷名可通过 Docker 标签 `octopus.kind=workspaces` 和 `octopus.instance=<instance_id>` 查到。

```sh
docker build -f connectors/ssh/Dockerfile -t octopus-connector-ssh:latest .
printf '%s\n' "${OCTOPUS_WORKSPACE_TOKEN:?}" | docker run --rm -i --init --name octopus-connector-ssh --read-only \
  --cap-drop ALL --security-opt no-new-privileges --ulimit core=0 \
  -p 127.0.0.1:8790:8790 -e OCTOPUS_SSH_BASE_URL \
  --mount "type=volume,source=${OCTOPUS_WORKSPACES_VOLUME:?},target=/workspaces,volume-nocopy" \
  octopus-connector-ssh:latest
```

在 Octopus 安装 `http://127.0.0.1:8790/openapi.json`，再创建应用并授权到项目。`GET /healthz` 检查连接器进程，不主动连接远端。应用设置中的 `host`、`port`（默认 22）、`user` 是远端目标。调用参数的 `host` 仍用于选择 Octopus 应用，不能改远端地址。SSH 主机地址从容器视角解析，不支持跳板机和连接复用。

### 主机指纹与凭证

- 优先从受信任的管理员或目标主机控制台获取 OpenSSH `SHA256:…` 指纹，保存到应用的 `host_fingerprint`。留空时首次调用会返回待核对指纹，在校验阶段断开，不发送密码、不尝试私钥认证、不执行操作。核对后手动填写并重试。指纹不匹配会直接拒绝，不自动更新。
- 密码和无口令私钥分别选用 Octopus 的「密码」和「密钥」凭证类型。凭证填写的用户名须与应用的 `user` 一致。带口令私钥使用「自定义请求头」凭证，只在该凭证中保存 `X-Octopus-Auth-Type`（`key`）、`X-Octopus-Auth-Key`（私钥原文的标准 Base64）、`X-Octopus-Auth-Passphrase`（口令 UTF-8 的标准 Base64）。不要把这些值放入应用选项或命令参数。连接器逐次接收凭证，不挂载 daemon 凭证目录，不将认证材料写入文件或日志。

### 指令

| 指令 | 参数与结果 |
| --- | --- |
| `ssh.exec` | `body.command` 必填。可选 `body.cwd`、`body.timeout_ms`（默认 15 秒，最多 25 秒，含建连）、`body.max_output_bytes`（stdout 和 stderr 合计，默认和上限均为 256 KiB）。返回 `stdout`、`stderr`、`exit_code`、`signal`、`truncated`。不提供交互式终端。超时后本地断开，远端进程不保证停止。默认需审批。 |
| `ssh.list` | `path` 必填，`limit` 默认且最多 100 条。返回 `entries` 与 `truncated`。 |
| `ssh.read` | `path` 必填，`max_bytes` 默认且最多 1 MiB。不填 `workspace_path` 时返回 `content_base64`、`bytes_read` 和 `truncated`。填写时仅将完整文件保存到当前 worker 工作区的一个新路径，父目录必须存在，超限不落盘，不覆盖已有文件。 |
| `ssh.write` | `body.path` 必填，`body.content`（UTF-8）、`body.content_base64` 或 `body.workspace_path` 三选一，最多 1 MiB。返回 `bytes_written`。会覆盖已有远程文件，超时或中断后需核对远端结果。默认需审批。 |

`workspace_path` 例如 `reports/server.log`，相对于当前 worker 的 `/home/desktop/workspace`。上传不读取链接或其他 worker 的文件。`ssh.exec` 与 `ssh.write` 按 Octopus 现有外部操作审批策略执行，连接器没有命令字符串免审规则。

### 测试

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter octopus-connector-ssh test
```

测试使用本机临时 `ssh2` 服务端，不需要外部 SSH 主机、真实密钥或口令。`ssh2` 同时处理 SSH 握手、认证与 SFTP，不需要 OpenSSH 子进程、私钥文件或原生插件。
