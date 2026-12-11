# Git 连接器

官方托管模式下，Octopus daemon 在启动 `git` 连接器时会自动检测并从本仓库源码构建 `octopus-connector-git:latest`（也可用 `pnpm run connector-git-image` 手动预构建）。下方为独立手动部署方式：

在运行 daemon 的宿主机执行。`OCTOPUS_WORKSPACE_TOKEN` 是专用于此 daemon 和本机 Git 连接器的随机访问令牌，至少 32 字节。将令牌放入 daemon 的运行环境。下方容器启动命令通过标准输入传入同一个值。daemon 只向 `OCTOPUS_GIT_BASE_URL` 配置的回环源发送此令牌，默认是 `http://127.0.0.1:8789`。

将 `OCTOPUS_INSTANCE_ID` 设为 daemon SQLite 数据库 `meta` 表的 `instance_id`，将 `OCTOPUS_WORKSPACES_VOLUME` 设为该库的工作区卷名。卷名可在任一 worker 打开 shell 后从 Docker 中按 `octopus.kind=workspaces` 和 `octopus.instance=<instance_id>` 标签查到。新实例的卷名也可在仓库根目录用 `workspacesVolume(stateDir(), instanceId)` 计算，函数分别在 `apps/daemon/src/desktop.ts` 和 `apps/daemon/src/state.ts` 中。

有私有仓库或需限制仓库范围时，可在 Octopus 应用设置中填写「允许仓库」（每行一个完整远端地址）：配置后，该应用的远端操作（`clone`、`fetch`、`pull`、`push`）仅限所列仓库，且允许向所列仓库注入凭证；若只填了 1 个仓库，`clone` 省略 `url` 时默认克隆该仓库。容器环境变量 `OCTOPUS_GIT_AUTH_REMOTES` 可选，作为宿主机级凭证上限（每行一个完整远端地址）：未配置应用「允许仓库」时，凭证仅对 `OCTOPUS_GIT_AUTH_REMOTES` 生效；两者同时配置时取交集。令牌和密码通过 HTTPS 使用，私钥通过 SSH 使用。公开仓库可不绑定凭证。

```sh
docker build -f connectors/git/Dockerfile -t octopus-connector-git:latest connectors/git
printf '%s\n' "${OCTOPUS_WORKSPACE_TOKEN:?}" | docker run --rm -i --init --name octopus-connector-git --read-only --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777,size=64m \
  --cap-drop ALL --security-opt no-new-privileges --ulimit core=0 \
  -p 127.0.0.1:8789:8789 -e OCTOPUS_GIT_AUTH_REMOTES \
  --mount "type=volume,source=$(docker volume create --label octopus.managed=true --label octopus.kind=workspaces --label "octopus.instance=${OCTOPUS_INSTANCE_ID:?}" "${OCTOPUS_WORKSPACES_VOLUME:?}"),target=/workspaces,volume-nocopy" \
  octopus-connector-git:latest
```

在 Octopus 中读取并安装 `http://127.0.0.1:8789/openapi.json`，基于 Git 连接器创建应用并授权到项目。工作者通过 Git 应用克隆，使用 `fs.*` 或从 shell 初始目录通过 `workspace/<dir>` 编辑（容器路径 `/home/desktop/workspace/<dir>`），再通过应用提交和推送。Git 元数据由连接器管理。`clone` 的 `dir` 默认取仓库名，其他操作应传入同一个 `dir`。`commit` 可以指定 `paths`，也可以用 `all: true` 添加全部改动。远端名为 `origin`，`push` 支持普通推送。

工作区与 worker 一同回收。需要保留的成果须提交并成功推送，或用 `artifact.save` 保存，路径可用 `workspace/<dir>/<file>`。旧 desktop 挂载不符时不会自动删除，管理员需先导出所需文件或完成推送，再回收后重建。
