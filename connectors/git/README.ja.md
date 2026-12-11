# Git コネクタ

[English](README.en.md) · [简体中文](README.md) · **日本語**

簡体字中国語版が原文であり、記述に差異がある場合は原文を優先します。

Octopus の管理モードでは、daemon が `git` コネクタの起動時に自動で検出を行い、このリポジトリのソースから `octopus-connector-git:latest` をビルドします。`pnpm run connector-git-image` で事前にビルドすることもできます。以下は、単独で手動デプロイする手順です。

daemon が稼働しているホストで実行します。`OCTOPUS_WORKSPACE_TOKEN` は、この daemon とローカルの Git コネクタ専用のランダムなアクセストークンで、32 バイト以上が必要です。daemon の実行環境に設定し、以下のコンテナ起動コマンドでは同じ値を標準入力から渡します。daemon は `OCTOPUS_GIT_BASE_URL` に設定したループバックオリジンにのみトークンを送信します。既定値は `http://127.0.0.1:8789` です。

`OCTOPUS_INSTANCE_ID` には daemon の SQLite データベースの `meta` テーブルにある `instance_id` を、`OCTOPUS_WORKSPACES_VOLUME` にはそのデータベースに対応するワークスペースボリューム名を設定します。任意の worker でシェルを開いたあと、Docker の `octopus.kind=workspaces` と `octopus.instance=<instance_id>` のラベルからボリュームを見つけられます。新しいインスタンスの場合、リポジトリルートから `workspacesVolume(stateDir(), instanceId)` で名前を算出することもできます。関数の定義はそれぞれ [desktop.ts](../../apps/daemon/src/desktop.ts) と [state.ts](../../apps/daemon/src/state.ts) にあります。

プライベートリポジトリを使う場合やアクセス範囲を制限する場合は、Octopus のアプリ設定にある **許可リポジトリ** に完全なリモート URL を 1 行に 1 件ずつ入力します。設定後、そのアプリのリモート操作（`clone`、`fetch`、`pull`、`push`）は一覧にあるリポジトリに限定され、認証情報を注入できるのもそのリポジトリだけです。一覧に 1 件だけ登録した場合、`clone` で `url` を省略するとそのリポジトリが使われます。コンテナのオプション環境変数 `OCTOPUS_GIT_AUTH_REMOTES` は、認証情報の使用先をホスト単位で制限するためのものです。完全なリモート URL を 1 行に 1 件ずつ設定します。アプリに **許可リポジトリ** が設定されていなければ、認証情報は `OCTOPUS_GIT_AUTH_REMOTES` の対象にのみ適用されます。両方が設定されていれば、両方の一覧にあるリポジトリにのみ適用されます。トークンとパスワードは HTTPS で、秘密鍵は SSH で使用します。公開リポジトリに認証情報を関連付ける必要はありません。

```sh
docker build -f connectors/git/Dockerfile -t octopus-connector-git:latest connectors/git
printf '%s\n' "${OCTOPUS_WORKSPACE_TOKEN:?}" | docker run --rm -i --init --name octopus-connector-git --read-only --tmpfs /tmp:rw,exec,nosuid,nodev,mode=1777,size=64m \
  --cap-drop ALL --security-opt no-new-privileges --ulimit core=0 \
  -p 127.0.0.1:8789:8789 -e OCTOPUS_GIT_AUTH_REMOTES \
  --mount "type=volume,source=$(docker volume create --label octopus.managed=true --label octopus.kind=workspaces --label "octopus.instance=${OCTOPUS_INSTANCE_ID:?}" "${OCTOPUS_WORKSPACES_VOLUME:?}"),target=/workspaces,volume-nocopy" \
  octopus-connector-git:latest
```

Octopus で `http://127.0.0.1:8789/openapi.json` を読み込んでコネクタをインストールし、Git コネクタをもとにアプリを作成してプロジェクトに利用を許可します。worker は Git アプリでクローンし、`fs.*` を使うかシェルの初期ディレクトリから `workspace/<dir>`（コンテナ内では `/home/desktop/workspace/<dir>`）を開いて編集し、再びアプリでコミットとプッシュを行います。Git のメタデータはコネクタが管理します。`clone` の `dir` は既定でリポジトリ名になります。他の操作には同じ `dir` を渡してください。`commit` では `paths` で対象を指定するか、`all: true` ですべての変更をステージできます。リモート名は `origin` で、`push` は通常のプッシュに対応します。

ワークスペースは worker と一緒に回収されます。成果を残すには、コミットしてプッシュを成功させるか、`artifact.save` で保存してください。保存元のパスには `workspace/<dir>/<file>` などを指定できます。既存の desktop コンテナのマウントが一致しない場合、自動では削除されません。管理者が必要なファイルを書き出すかプッシュを完了してから、コンテナを削除して再作成してください。
