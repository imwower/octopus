# Octopus サードパーティーコネクターの最小テンプレート

[English](README.en.md) · [简体中文](README.md) · **[日本語](README.ja.md)**

サードパーティーの依存パッケージを使わない、Node.js 製の HTTP / OpenAPI 3.0 コネクターテンプレートです。[コネクター開発仕様](../../docs/connector-dev.ja.md)の検証ルールをすべて満たします。

## 内容

- `openapi.json` は `health`、`list_items`（読み取り専用）、`create_item`（外部への書き込み）と、サンプルイベント `demo_connector.item_created` を宣言します。アプリオプションは `base_url`（必須、既定はローカルのループバックアドレス `http://127.0.0.1:8791`）、`environment`、`default_tag` です。
- `server.mjs` は `/openapi.json`、`/healthz`、`/items` を提供し、`X-Octopus-Options` を検証します。オプションの Bearer トークン認証と構造化された 422 エラーに対応します。

`POST /items` は項目を作成した後、イベントのプレビューとして `event_preview` を返すだけで、イベントを実際には発行しません。実際にイベントを送信するには、[HTTP 受信または WebSocket のイベントプロトコル](../../docs/connector-dev.ja.md#イベントの宣言と送信http-コネクターのみ)に接続してください。

## 起動と接続の 3 ステップ

1. **テンプレートサービスを起動します。** Node.js 22 以降が必要です。既定では `127.0.0.1:8791` で待ち受けます。

   ```bash
   node connectors/template/server.mjs
   # Bearer トークン認証を有効にする場合
   # DEMO_CONNECTOR_TOKEN=your-secret-token node connectors/template/server.mjs
   ```

2. **Octopus にコネクターとアプリを追加します。**
   - **設定 → コネクター → コネクターを追加**を開き、検出用アドレスに `http://127.0.0.1:8791/openapi.json` を入力してインストールします。トークン認証を有効にした場合は、検出用に対応する `token` 認証情報を選びます。
   - プレビューで `health`、`list_items`（読み取り専用）、`create_item`（外部への書き込み）がすべて**サポート対象**になっていることを確認します。
   - **設定 → アプリ → アプリを追加**でこのコネクターを選び、サービスアドレスを確認します。必要に応じて実行環境と既定のタグを調整し、プロジェクトでアプリを有効にします。

3. **ローカルで簡単に動作を確認します。**

   ```bash
   curl -s http://127.0.0.1:8791/openapi.json | head -c 200
   curl -s http://127.0.0.1:8791/healthz
   curl -s -X POST http://127.0.0.1:8791/items \
     -H 'content-type: application/json' \
     -d '{"title":"テスト項目"}'
   ```
