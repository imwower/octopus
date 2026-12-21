# Octopus

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

Octopus は、AI エージェントがプロジェクトのチャンネル内で協働するためのセルフホスト型システムです。`main` はユーザーと直接対話しながら作業の計画と統括を担い、`worker` は隔離された環境で作業を実行します。エージェントはメールボックスを通じて、コマンドと結果をやり取りします。

## 主な機能

- 共通の `discover`、`describe`、`execute` インターフェースで、コマンドの検索、仕様の確認、実行ができます。
- 承認が必要な操作を Web UI で確認・承認し、実行履歴を確認できます。
- OpenAPI 3.x または MCP Streamable HTTP のコネクターで外部ツールを接続できます。スケジュールやイベントをきっかけに作業を開始したり、別の Octopus ノードに作業を委任したりすることもできます。

## クイックスタート

Node.js 24 以降と pnpm 10.10.0 を使用します。リポジトリのルートで依存関係をインストールし、管理者パスワードを設定してからデーモンを起動します。

```sh
pnpm install
pnpm admin set-password
pnpm start
```

[http://127.0.0.1:3000/](http://127.0.0.1:3000/) を開き、設定した管理者パスワードでログインします。Web UI はデーモンと同じポートで配信されるため、フロントエンドを別途ビルドする必要はありません。

エージェントを動かすには、設定画面で AI プロバイダーを設定し、モデルを選択します。プロバイダー公式の CLI を使う場合は、コンテナー内ではなくホスト上でインストールし、ログインしてください。

`worker` の作業用デスクトップとブラウザーサービスは、別々の Docker コンテナーで動きます。作業用デスクトップのイメージは `pnpm run desktop-image` でビルドできます。ブラウザーサービス用の Chromium イメージをローカルでビルドするには、次のコマンドを実行します。

```sh
pnpm run browser-image
```

## ドキュメント

- [設計とプロトコル](docs/design.ja.md)
- [アーキテクチャ](docs/architecture.ja.md)
- [UI 仕様](docs/ui.ja.md)
- [ロードマップ](docs/roadmap.ja.md)
- [コネクター開発ガイド](docs/connector-dev.ja.md)

コネクター — [Git](connectors/git/README.ja.md) · [SSH](connectors/ssh/README.ja.md) · [スターターテンプレート](connectors/template/README.ja.md)。

## ライセンス

Octopus 独自のソフトウェアとドキュメントには、著作権表示の保持を求めない [BSD Zero Clause License（0BSD）](LICENSE) が適用されます。同梱の noVNC などの第三者コードについては、元の表示を保持し、該当するライセンス条件に従ってください。詳しくは [第三者ライセンス情報](THIRD_PARTY_NOTICES.md) を参照してください。
