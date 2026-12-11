# SSH コネクタ

[English](README.en.md) · [简体中文](README.md) · **日本語**

簡体字中国語版が原文であり、記述に差異がある場合は原文を優先します。

Octopus の管理モードでは、daemon が `ssh` コネクタの起動時に自動で検出を行い、このリポジトリのソースから `octopus-connector-ssh:latest` をビルドします。`pnpm run connector-ssh-image` で事前にビルドすることもできます。以下は、単独で手動デプロイする手順です。

daemon が稼働しているホストでコネクタをビルド、起動します。[Git コネクタ](../git/README.ja.md)と同じ `OCTOPUS_WORKSPACE_TOKEN`（32 バイト以上）と daemon のワークスペースボリュームを使用します。トークンは daemon の実行環境に設定し、コネクタの起動時に標準入力から渡します。Git と SSH は同時に稼働できます。daemon はそれぞれ `OCTOPUS_GIT_BASE_URL` と `OCTOPUS_SSH_BASE_URL` に設定したループバックオリジンにのみトークンを送信します。SSH コネクタの既定の URL は `http://127.0.0.1:8790` です。ワークスペースボリューム名は Docker の `octopus.kind=workspaces` と `octopus.instance=<instance_id>` のラベルから確認できます。

```sh
docker build -f connectors/ssh/Dockerfile -t octopus-connector-ssh:latest .
printf '%s\n' "${OCTOPUS_WORKSPACE_TOKEN:?}" | docker run --rm -i --init --name octopus-connector-ssh --read-only \
  --cap-drop ALL --security-opt no-new-privileges --ulimit core=0 \
  -p 127.0.0.1:8790:8790 -e OCTOPUS_SSH_BASE_URL \
  --mount "type=volume,source=${OCTOPUS_WORKSPACES_VOLUME:?},target=/workspaces,volume-nocopy" \
  octopus-connector-ssh:latest
```

Octopus で `http://127.0.0.1:8790/openapi.json` からコネクタをインストールし、アプリを作成してプロジェクトに利用を許可します。`GET /healthz` はコネクタのプロセスを確認するもので、リモートには接続しません。アプリ設定の `host`、`port`（既定値は 22）、`user` がリモートの接続先を定義します。呼び出し引数の `host` は Octopus アプリを選択するためのもので、リモートアドレスは変更できません。SSH ホスト名はコンテナ内から名前解決されます。踏み台ホストと接続の再利用には対応していません。

### ホストのフィンガープリントと認証情報

- OpenSSH の `SHA256:…` フィンガープリントは、信頼できる管理者または対象ホストのコンソールから取得し、アプリの `host_fingerprint` に保存してください。空欄のまま初めて呼び出すと、確認用のフィンガープリントが返り、検証段階で切断されます。パスワードの送信、秘密鍵での認証の試行、操作の実行は行いません。フィンガープリントを照合してから手動で入力し、再試行してください。不一致の場合は接続を拒否し、自動で更新することはありません。
- パスワードには Octopus の **パスワード**、パスフレーズなしの秘密鍵には **鍵** の認証情報タイプを使用します。認証情報のユーザー名はアプリの `user` と一致している必要があります。パスフレーズ付きの秘密鍵には **カスタムリクエストヘッダー** の認証情報タイプを使用します。`X-Octopus-Auth-Type`（`key`）、`X-Octopus-Auth-Key`（秘密鍵の原文を標準 Base64 でエンコードした値）、`X-Octopus-Auth-Passphrase`（パスフレーズの UTF-8 バイト列を標準 Base64 でエンコードした値）は、その認証情報内にのみ保存してください。アプリのオプションやコマンド引数に入れないでください。コネクタは呼び出しごとに認証情報を受け取ります。daemon の認証情報ディレクトリはマウントせず、認証に使うデータをファイルやログにも書き込みません。

### コマンド

| コマンド | 引数と結果 |
| --- | --- |
| `ssh.exec` | `body.command` は必須です。`body.cwd`、`body.timeout_ms`（既定は 15 秒、最大 25 秒、接続にかかる時間を含む）、`body.max_output_bytes`（stdout と stderr の合計で、既定値と上限はいずれも 256 KiB）は任意です。`stdout`、`stderr`、`exit_code`、`signal`、`truncated` を返します。対話型ターミナルは提供しません。タイムアウト時はローカルで切断しますが、リモートプロセスが停止するとは限りません。既定では承認が必要です。 |
| `ssh.list` | `path` は必須です。`limit` の既定値と上限はいずれも 100 件です。`entries` と `truncated` を返します。 |
| `ssh.read` | `path` は必須です。`max_bytes` の既定値と上限はいずれも 1 MiB です。`workspace_path` を省略すると `content_base64`、`bytes_read`、`truncated` を返します。指定した場合は、完全なファイルだけを現在の worker のワークスペース内の新規パスに保存します。親ディレクトリは既に存在している必要があります。サイズ上限を超えたファイルは保存せず、既存ファイルは上書きしません。 |
| `ssh.write` | `body.path` は必須です。`body.content`（UTF-8）、`body.content_base64`、`body.workspace_path` のいずれか一つを指定します。上限は 1 MiB です。`bytes_written` を返します。既存のリモートファイルは上書きします。タイムアウトや中断のあとはリモート側の結果を確認してください。既定では承認が必要です。 |

`workspace_path` は `reports/server.log` のように、現在の worker の `/home/desktop/workspace` を起点とした相対パスで指定します。アップロード時にリンクや他の worker のファイルは読み取りません。`ssh.exec` と `ssh.write` には Octopus の既存の外部操作の承認ポリシーが適用されます。コネクタに、コマンド文字列に基づいて承認を免除するルールはありません。

### テスト

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter octopus-connector-ssh test
```

テストは一時的なローカル `ssh2` サーバーを使用するため、外部の SSH ホスト、実際の鍵、パスフレーズは不要です。`ssh2` は SSH ハンドシェイク、認証、SFTP を処理し、OpenSSH の子プロセス、秘密鍵ファイル、ネイティブアドオンは不要です。
