# サードパーティーコネクター開発仕様

[English](connector-dev.en.md) · [简体中文](connector-dev.md) · **[日本語](connector-dev.ja.md)**

開発を始めるには[スターターテンプレート](../connectors/template/README.ja.md)をコピーしてください。コンテナー化した完全な実装例は [Git](../connectors/git/README.ja.md) と [SSH](../connectors/ssh/README.ja.md) を参照してください。

## 1. 検出と命名

| プロトコル | 同じ `spec` アドレスの検出順序 | 対応する認証情報とオプション機能 |
| --- | --- | --- |
| HTTP / OpenAPI 3.x | 先に `GET <spec>` で OpenAPI JSON を読み取る | `token`、`password`、`headers`、明示された `key`。WebSocket、受信イベント、worker のワークスペースは任意 |
| MCP Streamable HTTP | OpenAPI の検出に失敗したら `initialize` + `tools/list` を試す | `token`、`headers`。ページ分割で検出する場合は最大 500 ツール、合計 2 MiB、1 ツールのスキーマは 64 KiB まで |

- `spec` は最大 2048 文字の HTTP(S) URL で、ユーザー名やパスワードは埋め込めません。検出時に一度限りの `credential` を渡して認証ヘッダーに注入できます。この認証情報は永続化しません。
- インストール名 `name` は `^[a-z][a-z0-9_]*$` に一致し、最大 64 文字とします。`peer`、`http`、`mcp`、`browser`、`fetch`、`artifact`、`daemon`、`ui`、`fs`、`program`、`service` などの予約名、権限グループ、既存のコマンドプレフィックスと重複できません。
- 推奨名には OpenAPI の `x-octopus.id`、なければ `info.title` を使います。MCP では `serverInfo.name` を使います。キャメルケースを分割して小文字とアンダースコアに正規化し、64 文字に切り詰めます。名前を取得できなければ `connector` を使います。
- MCP ツールは `annotations.readOnlyHint` または `x-octopus.readOnly` で読み取り専用かどうかを宣言し、既定値は `false` です。アプリオプションは `initialize` レスポンスの `_meta` または `serverInfo` にある `x-octopus.options_schema` から読み取ります。認証の種類は `token` と `headers` に限られます。

## 2. OpenAPI 3.x とコマンドのマッピング

- ドキュメントは JSON オブジェクトで、`openapi` は `3.` で始まる文字列、`paths` はオブジェクトでなければなりません。`GET/HEAD/POST/PUT/PATCH/DELETE` のみを数え、500 オペレーションを超えるとドキュメント全体を拒否します。
- コマンド名は `operationId` を使い、省略されていれば `${method}_${path}` を使います。`^[a-z][a-z0-9_]*$` に正規化し、英字で始まらないときは `cmd_`、重複する場合は `_2`、`_3` を付けます。完全なコマンド名は `<connector>.<cmd>` です。
- `path` と `query` は同名のトップレベルフィールドにマッピングします。パスパラメーターは必須で、空の値、`.`、`..` は使えません。クエリの配列値は同名のパラメーターを繰り返してエンコードします。`application/json` のリクエストボディはトップレベルの `body` にマッピングし、必須かどうかは `requestBody.required` で決まります。任意の `header` / `cookie` パラメーターは無視します。
- HTTP アプリの `base_url` は HTTP(S) に限り、ユーザー名・パスワード、クエリ文字列、フラグメントは含められません。実行時は `base_url` を基にパスを組み立て、オリジンとパスプレフィックスの一致を検証します。OpenAPI の `servers` を直接の送信先にはせず、`options_schema` が未宣言の場合に限り、有効な `servers[0].url` を設定の既定値に使います。`base_url` フィールドが未宣言の場合、HTTP は `spec` のオリジン、MCP は `spec` の URL 全体を使用します。
- OpenAPI の `GET/HEAD` は既定で読み取り専用、それ以外は既定で読み取り専用ではありません。daemon は `read_only: true` を `read`、それ以外を `external` にマッピングします。サードパーティーは `risk` を独自に指定できません。オペレーションの `x-octopus.canvasReadable: true` または `x-octopus-canvas-readable: true` は読み取り専用コマンドにのみ有効です。

### サポート対象外のオペレーション

次のいずれかに該当するオペレーションは `supported: false` となり、有効化も呼び出しもできません。

1. 必須の `header` / `cookie` パラメーター、または解決できないパラメーターの `$ref` がある。
2. `application/json` 以外のリクエストボディ、または解決できないリクエストボディの `$ref` がある。
3. パステンプレートのプレースホルダーが、`parameters` で `in: "path"` として宣言されていない。
4. `body` または `host` がパラメーター名に使われているか、異なる位置に同名のパラメーターがある。`host` は daemon が対象アプリ名を注入するために使います。
5. `input_schema` に `pattern` または `patternProperties` がある。同期バリデーションでの ReDoS を防ぐためです。
6. 循環する、解決できない、または外部を指す `$ref` がある。`#`、`#/$defs/<name>`、`#/definitions/<name>` のみ許可します。OpenAPI の `#/components/schemas/` は先に `#/$defs/` に書き換えます。
7. `$defs` の展開後に `input_schema` が 64 KiB（65,536 バイト）を超えるか、`zod.fromJSONSchema` で変換できない。

## 3. 認証とエラーのマスキング

認証ヘッダーは daemon が注入します。エージェントはこれらを偽造したり上書きしたりできません。

| 認証専用の認証情報の種類 | 送信するリクエストヘッダー | 制約 |
| --- | --- | --- |
| `token` | `Authorization: Bearer <secret>` | 送信先アドレスに追加制限なし |
| `password` | `Authorization: Basic <base64(username:secret)>` | `username` は必須で、`:` は含められない |
| `headers` | カスタムヘッダーをそのまま送信（1～32 件、予約済みヘッダーは禁止） | `x-octopus-auth-key` または `x-octopus-auth-passphrase` を含む場合は HTTPS またはローカルのループバックアドレスに限定 |
| `key` | `X-Octopus-Auth-Type: key`、`X-Octopus-Auth-Key: <base64(secret)>`、任意の `X-Octopus-Auth-Username` | `options_schema.auth.types` で明示的に宣言する必要があり、HTTPS またはローカルのループバックアドレス（`127.0.0.1`、`[::1]`、`localhost`）に限定 |

- `options_schema` が未宣言の場合、daemon は `components.securitySchemes` と `security` から `auth.mode` と `auth.types` を推定します。`bearer`、`basic`、ヘッダーの `apiKey` はそれぞれ `token`、`password`、`headers` に対応します。対応付けできなければこの 3 種類にフォールバックし、`key` は含めません。
- 非 2xx レスポンスのうち、`Content-Type: application/json` で 16 KiB 以下かつ読み取り可能なものだけを解析し、文字列の `error` を抽出します。422 では安全な整数の `exit_code` と文字列の `stdout`、`stderr` も抽出します。テキストはマスキングし、連続する空白をまとめて、それぞれ 400 文字に切り詰めます。JSON でない場合、上限を超えた場合、読み取れない場合はステータスコードだけを返します。
- daemon はレスポンス内の認証情報の秘密値（8 文字以上）、認証ヘッダーの値、秘密鍵の行の断片（16 文字以上）などをマスキングします。エラーテキストではさらに PEM 秘密鍵ブロック、URL、`Bearer` / `Basic` / `Token`、よく使われるキーのプレフィックスをマスキングします。コネクター自身もレスポンスとログをマスキングし、認証情報や生の例外スタックトレースを出力しないでください。

## 4. アプリオプションとワークスペース

OpenAPI のルートオブジェクトの `x-octopus.options_schema` に、未知のフィールドを拒否する厳密なオブジェクトを宣言します。トップレベルの `x-octopus-service-schema` にも互換対応します。

```json
{
  "auth": { "mode": "optional", "types": ["token"] },
  "fields": [
    { "name": "base_url", "label": "サービスアドレス", "type": "url", "required": true, "default": "http://127.0.0.1:8791" },
    { "name": "environment", "label": "実行環境", "type": "select", "default": "dev", "options": ["dev", "staging", "prod"] }
  ]
}
```

- `auth` は必須で、`mode` は `required | optional | none` のいずれかです。`none` の場合は `types` を指定できません。
- `fields` は任意で、各項目は厳密なオブジェクト `{ name, label, type, required?, default?, options?, pattern?, min?, max? }` です。
  - `name` は `^[a-zA-Z_][a-zA-Z0-9_]*$` に一致する必要があります。重複や `__proto__` / `constructor` / `prototype` の使用はできません。`password`、`passwd`、`secret`、`token`、`authorization`、`cookie`、`credential`、`api_key`、`access_key`、`private_key`、`header` など認証情報と紛らわしい名前も禁止です。キャメルケースを分割したうえで、大文字と小文字を区別せず照合します。
  - `type` は `text | url | number | boolean | select | list` のいずれかです。`select` には空でない `options` が必要です。`pattern` は `text` にのみ使用でき、最大 200 文字です。可変長の量指定子は 1 個、分岐や省略可能な要素は 4 個までとし、グループ直後の量指定子と後方参照は禁止します。
- `project_options` は任意で、`fields` と同じ形式です。`select` では `options_source` も使えます。
- daemon は空でないオプション（`base_url` を除く）を UTF-8 の JSON に変換し、パディングなしの Base64URL でエンコードして `X-Octopus-Options` に格納します。エンコード後の上限は 8192 バイトで、認証情報で偽装された同名ヘッダーは除去します。
- `x-octopus.workspace: true` は認可済みのローカル worker からのみ呼び出せます。`X-Octopus-Workspace` を注入し、許可リスト内のローカルオリジンには `X-Octopus-Workspace-Token` も付けます。リクエストとイベントのいずれにも WebSocket は使いません。

## 5. リクエストの転送

HTTP 呼び出しの既定のタイムアウトは 30 秒、レスポンスボディの上限は 2 MiB（2,097,152 バイト）です。上限を超えると中断してエラーを返します。リダイレクトを追うのは `GET/HEAD` のみで、最大 5 回とし、`base_url` のオリジンとパスプレフィックスの範囲外には移動できません。

OpenAPI の `x-octopus.ws` には `{ "path": "/ws", "protocol": "octopus-http-ws-v1" }` を宣言できます。`path` は `/` で始め、`//`、`://`、バックスラッシュ、空白、制御文字、`?`、`#` は含められません。

- daemon は `ws(s)://<base_url_origin><path>` に接続し、`octopus-http-ws-v1` をネゴシエートします。認証ヘッダーと `X-Octopus-Options` は送信しますが、`Origin` は送りません。接続タイムアウトは 2 秒、イベント購読がなければ 30 秒間アイドル状態が続くと接続を閉じます。1 フレームの上限は 2 MiB + 256 B です。
- リクエストフレームは `{"type":"http_request","id":"<uuid>","method":"GET","path":"/items","query":{},"body":null}` です。`path` には `base_url` のベースパスを含め、重複するクエリ値は文字列配列にします。イベントチェーンからの呼び出しには `event_context: { chain_id, depth }` も付けます。
- レスポンスフレームは `{"type":"http_response","id":"<uuid>","status":200,"body":{}}` です。`id` はリクエストと一致させ、成功・失敗は HTTP と同様に処理します。
- 接続時またはフレーム送信前の失敗は自動で HTTP にフォールバックします。フレーム送信後に切断した場合、読み取り専用の `GET/HEAD` のみ残りのタイムアウト時間内にフォールバックできます。それ以外は結果不明のエラーを返し、再送しません。

## 6. オプションの受信イベント

### イベントの宣言と送信（HTTP コネクターのみ）

- `x-octopus.events` には最大 100 件を宣言でき、各項目はイベント名の文字列または `{ name, description?, payload_schema? }` です。説明は最大 512 文字、スキーマは最大 8192 バイトとし、`pattern` と `patternProperties` は自動で除去します。
- イベント名は `^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$` に一致し、最大 160 文字とします。インストール名とドットからなる `<connector>.` で始まり、コネクター内で一意でなければなりません。`connector.`、`approval.`、`worker.`、`channel.`、`agent.`、`schedule.`、`ui.version.` などのシステム予約プレフィックスは使用できません。

**WebSocket** では `octopus-http-ws-v1` の接続上でイベントフレームを送信します。

```json
{"type":"event","event_type":"demo_connector.item_created","payload":{"id":"1","title":"サンプル項目"}}
```

**HTTP** では、同じ JSON から `type` を省き、`Authorization: Bearer <43 文字の受信トークン>` を付けて `POST <daemon>/events/ingest` に送信します。このトークンは `event.ingest_key_issue` でアプリに発行するもので、アプリがコネクターを呼び出す際の認証情報とは別です。

- `payload` は JSON オブジェクトで、ネストの深さは 32 未満、シリアライズ後は最大 8192 バイトです。任意の `dedupe_key` は 1～256 文字です。
- `chain_id` は UUID、`depth` は 0～5 の整数です。独立したイベントではチェーンのフィールドを省きます。既存のチェーンにイベントを返すときは、WebSocket の `event_context` または HTTP の `X-Octopus-Event-Chain` と `X-Octopus-Event-Depth` から親チェーンを取得し、`chain_id` を引き継いで `depth` を 1 増やします。

## 7. ローカル接続チェックリスト

1. `GET /openapi.json` が `200` と有効な OpenAPI 3.x JSON を返し、オペレーションが 500 件以下であること。
2. コマンド入力が[サポート範囲の条件](#サポート対象外のオペレーション)を満たし、`options_schema` に認証情報のフィールドがないこと。`key` を使う場合は明示的に宣言し、HTTPS またはローカルのループバックアドレスで提供していること。
3. サーバーが `X-Octopus-Options` の Base64URL JSON を正しくデコード・検証し、必須設定がない場合や設定が不正な場合は `400 { "error": "..." }` を返すこと。
4. 非 2xx では 16 KiB 以下の JSON エラーボディを返し、422 では構造化フィールドを追加できること。レスポンスやログに認証情報を出力しないこと。
5. 「設定 → コネクター → コネクターを追加」で `spec` を入力し、想定する全コマンドがサポート対象で、読み取り・書き込みの分類が正しいこと。イベントを宣言した場合は、選択した受信経路で実際にイベントが届くことを確認します。
