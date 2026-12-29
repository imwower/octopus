// daemon / bootloader 写入系统异常告警（recent_errors）的固定中文模板按当前语言显示；
// 动态标识符（连接器名、容器名、应用名、凭证名、状态码、运行 ID、原始 stderr 等）原样保留。

const EXACT_MESSAGES = Object.assign(Object.create(null), {
  // events / http-connector / index
  'WebSocket 事件连接初始化失败': [
    'Failed to initialize WebSocket event connection',
    'WebSocket イベント接続の初期化に失敗しました',
  ],
  'WebSocket 事件入站写入失败': [
    'Failed to write inbound WebSocket event',
    'WebSocket インバウンドイベントの書き込みに失敗しました',
  ],
  '事件入站写入失败': [
    'Failed to write inbound event',
    'インバウンドイベントの書き込みに失敗しました',
  ],
  'WebSocket 请求已发送，响应未收到': [
    'WebSocket request sent, but no response received',
    'WebSocket リクエストは送信されましたが、応答を受信しませんでした',
  ],
  '请求没有完成': [
    'request did not complete',
    'リクエストが完了しませんでした',
  ],
  '官方连接器名称无效': [
    'invalid official connector name',
    '公式コネクタ名が無効です',
  ],
  '接口文档不是 OpenAPI 3': [
    'API spec is not OpenAPI 3',
    'API 仕様が OpenAPI 3 ではありません',
  ],

  // schedules / peer
  '计划调度失败': [
    'Schedule tick failed',
    'スケジュールの実行制御に失敗しました',
  ],
  '节点协作处理失败': [
    'Peer collaboration failed',
    'ピア連携の処理に失敗しました',
  ],

  // native-openai
  '中断时无法写入未决调用审计': [
    'Could not write pending tool call audit on abort',
    '中断時に未完了ツール呼び出しの監査記録を書き込めませんでした',
  ],
  'OpenAI 兼容接口未返回流': [
    'OpenAI-compatible API did not return a stream',
    'OpenAI 互換 API がストリームを返しませんでした',
  ],
  'OpenAI 兼容接口的流式数据格式无效': [
    'Invalid streaming payload from OpenAI-compatible API',
    'OpenAI 互換 API のストリームデータ形式が無効です',
  ],
  'OpenAI 兼容接口返回流式错误': [
    'OpenAI-compatible API returned a stream error',
    'OpenAI 互換 API がストリームエラーを返しました',
  ],
  'OpenAI 兼容接口的流式响应提前结束': [
    'OpenAI-compatible API stream ended prematurely',
    'OpenAI 互換 API のストリーム応答が途中で終了しました',
  ],
  'OpenAI 兼容接口未完成本次生成': [
    'OpenAI-compatible API did not finish generating',
    'OpenAI 互換 API が生成を完了しませんでした',
  ],
  'OpenAI 兼容接口返回不完整或重复的工具调用': [
    'OpenAI-compatible API returned incomplete or duplicate tool calls',
    'OpenAI 互換 API が不完全または重複したツール呼び出しを返しました',
  ],
  '无法连接 OpenAI 兼容接口': [
    'Could not connect to OpenAI-compatible API',
    'OpenAI 互換 API に接続できません',
  ],
  'OpenAI 兼容接口上下文超限': [
    'OpenAI-compatible API context length exceeded',
    'OpenAI 互換 API のコンテキスト長が上限を超えました',
  ],
  '原生运行器没有匹配的 OpenAI 兼容提供商': [
    'No matching OpenAI-compatible provider for native runner',
    'ネイティブランナーに一致する OpenAI 互換プロバイダーがありません',
  ],
  'OpenAI 兼容提供商未配置密钥': [
    'OpenAI-compatible provider has no API key configured',
    'OpenAI 互換プロバイダーに API キーが設定されていません',
  ],
  'OpenAI 原生工具执行失败': [
    'OpenAI native tool execution failed',
    'OpenAI ネイティブツールの実行に失敗しました',
  ],
  'OpenAI 原生轮次处理失败': [
    'OpenAI native turn processing failed',
    'OpenAI ネイティブターンの処理に失敗しました',
  ],

  // credential-refresh
  '连续认证失败，已暂停自动刷新，请检查是否存在多节点共用账号。': [
    'Repeated auth failures paused auto-refresh. Check if multiple nodes share this account.',
    '認証失敗が連続したため自動更新を一時停止しました。複数ノードで同一アカウントを共有していないか確認してください。',
  ],
  '刷新请求超时': [
    'Refresh request timed out',
    '更新リクエストがタイムアウトしました',
  ],
  '刷新请求已取消': [
    'Refresh request was canceled',
    '更新リクエストがキャンセルされました',
  ],
  '刷新请求失败，无法连接认证服务': [
    'Refresh request failed: could not connect to the authentication service',
    '更新リクエストに失敗しました。認証サービスに接続できません',
  ],
  '刷新地址不允许重定向': [
    'Refresh URL does not allow redirects',
    '更新 URL ではリダイレクトが許可されていません',
  ],
  '刷新令牌已失效，请编辑更新。': [
    'Refresh token is invalid or expired. Edit the credential to update it.',
    'リフレッシュトークンが無効です。認証情報を編集して更新してください。',
  ],
  '刷新认证失败，请检查凭据后编辑更新。': [
    'Refresh authentication failed. Check the credential and edit to update it.',
    '更新認証に失敗しました。認証情報を確認して編集・更新してください。',
  ],
  '登录凭据无效，请编辑更新。': [
    'Login credentials are invalid. Edit the credential to update them.',
    'ログイン認証情報が無効です。認証情報を編集して更新してください。',
  ],
  '刷新响应体超过大小上限（64 KiB）': [
    'Refresh response body exceeded size limit (64 KiB)',
    '更新レスポンスボディがサイズ上限（64 KiB）を超えました',
  ],
  '刷新响应不是有效的 JSON': [
    'Refresh response is not valid JSON',
    '更新レスポンスが有効な JSON ではありません',
  ],
  '刷新响应不是有效的 JSON 对象': [
    'Refresh response is not a valid JSON object',
    '更新レスポンスが有効な JSON オブジェクトではありません',
  ],
  '刷新响应缺少有效的 access_token': [
    'Refresh response is missing a valid access_token',
    '更新レスポンスに有効な access_token が含まれていません',
  ],
  '刷新响应中的 refresh_token 格式无效': [
    'Invalid refresh_token format in refresh response',
    '更新レスポンス内の refresh_token の形式が無効です',
  ],
  '刷新响应中未找到有效令牌，请检查令牌字段路径。': [
    'No valid token found in refresh response. Check the token field path.',
    '更新レスポンスに有効なトークンが見つかりません。トークンフィールドのパスを確認してください。',
  ],
  '刷新响应中未找到有效令牌，请配置令牌字段路径。': [
    'No valid token found in refresh response. Configure the token field path.',
    '更新レスポンスに有効なトークンが見つかりません。トークンフィールドのパスを設定してください。',
  ],
  '刷新失败': [
    'Refresh failed',
    '更新に失敗しました',
  ],
  '凭证版本已更新，当前令牌不可用': [
    'Credential version updated; current token is unavailable',
    '認証情報のバージョンが更新されたため、現在のトークンは利用できません',
  ],
  '令牌自动刷新已暂停，请手动刷新或编辑凭证。': [
    'Token auto-refresh is paused. Refresh manually or edit the credential.',
    'トークンの自動更新は一時停止中です。手動で更新するか認証情報を編集してください。',
  ],
  '令牌刷新失败': [
    'Token refresh failed',
    'トークンの更新に失敗しました',
  ],

  // managed-connectors inner details
  '容器运行环境不可用：Docker 未安装或未运行': [
    'Container runtime unavailable: Docker is not installed or not running',
    'コンテナ実行環境が利用できません：Docker がインストールされていないか起動していません',
  ],
  '本机没有可用的 Docker，无法启动官方连接器': [
    'Docker is not available on this host; cannot start official connector',
    'このホストで Docker を利用できないため、公式コネクタを起動できません',
  ],
  '连接器 socket 路径无效': [
    'Invalid connector socket path',
    'コネクタのソケットパスが無効です',
  ],
  '拒绝清理受控目录外的 socket 路径': [
    'Refused to remove socket path outside managed directory',
    '管理対象ディレクトリ外のソケットパスの削除を拒否しました',
  ],
  '镜像构建超时': [
    'image build timed out',
    'イメージビルドがタイムアウトしました',
  ],
  'docker rm 超时': [
    'docker rm timed out',
    'docker rm がタイムアウトしました',
  ],

  // desktop workspace volume inner details
  'Docker 无法管理 desktop，请确认 Docker 已运行': [
    'Docker cannot manage desktops; confirm Docker is running',
    'Docker で desktop を管理できません。Docker が起動していることを確認してください',
  ],
  '本机没有可用的 Docker，desktop 无法使用': [
    'Docker is not available on this host; desktops cannot be used',
    'このホストで Docker を利用できないため、desktop は使用できません',
  ],
  '工作区卷不属于当前数据库': [
    'Workspace volume does not belong to the current database',
    'ワークスペースボリュームが現在のデータベースに属していません',
  ],
  '工作区卷创建失败': [
    'Failed to create workspace volume',
    'ワークスペースボリュームの作成に失敗しました',
  ],

  // bootloader inner details
  '容器已退出': [
    'container exited',
    'コンテナが終了しました',
  ],
  '不是合法 JSON': [
    'invalid JSON',
    '有効な JSON ではありません',
  ],
  '原因不明': [
    'unknown error',
    '原因不明',
  ],
  '须为 JSON 对象': [
    'must be a JSON object',
    'JSON オブジェクトである必要があります',
  ],
  'image 须为镜像引用': [
    'image must be an image reference',
    'image はイメージ参照である必要があります',
  ],
  'name 须为合法的容器名': [
    'name must be a valid container name',
    'name は有効なコンテナ名である必要があります',
  ],
  'docker_args 须为字符串数组': [
    'docker_args must be an array of strings',
    'docker_args は文字列配列である必要があります',
  ],
  'health_url 须为 http 或 https 地址': [
    'health_url must be an http or https URL',
    'health_url は http または https の URL である必要があります',
  ],
  'health_timeout_ms 须为正整数': [
    'health_timeout_ms must be a positive integer',
    'health_timeout_ms は正の整数である必要があります',
  ],
  'stop_timeout_s 须为非负整数': [
    'stop_timeout_s must be a non-negative integer',
    'stop_timeout_s は 0 以上の整数である必要があります',
  ],
  'healthy、previous、failed 都要有，值为 null 或非空字符串': [
    'healthy, previous, and failed are required and must be null or non-empty strings',
    'healthy、previous、failed が必要で、値は null または空でない文字列である必要があります',
  ],
});

const DETAIL_RULES = [
  // credential-refresh parameterized details
  [
    /^刷新请求失败：([\s\S]+)$/,
    m => `Refresh request failed: ${m[1]}`,
    m => `更新リクエストに失敗しました：${m[1]}`,
  ],
  [
    /^刷新认证失败，请检查凭据后编辑更新（([\s\S]+)）。$/,
    m => `Refresh authentication failed (${m[1]}). Check the credential and edit to update it.`,
    m => `更新認証に失敗しました（${m[1]}）。認証情報を確認して編集・更新してください。`,
  ],
  [
    /^刷新失败（状态码 (\d+)：([\s\S]+)）$/,
    m => `Refresh failed (status ${m[1]}: ${m[2]})`,
    m => `更新に失敗しました（ステータス ${m[1]}：${m[2]}）`,
  ],
  [
    /^刷新失败（状态码 (\d+)）$/,
    m => `Refresh failed (status ${m[1]})`,
    m => `更新に失敗しました（ステータス ${m[1]}）`,
  ],

  // http-connector parameterized details
  [
    /^对方返回 (\d+)：([\s\S]+)$/,
    m => `upstream returned ${m[1]}: ${m[2]}`,
    m => `相手先が ${m[1]} を返しました：${m[2]}`,
  ],
  [
    /^对方返回 (\d+)$/,
    m => `upstream returned ${m[1]}`,
    m => `相手先が ${m[1]} を返しました`,
  ],
  [
    /^(\d+(?:\.\d+)?) 秒内没有响应$/,
    m => `no response within ${m[1]}s`,
    m => `${m[1]} 秒以内に応答がありませんでした`,
  ],
  [
    /^请求没有完成（([^）]+)）$/,
    m => `request did not complete (${m[1]})`,
    m => `リクエストが完了しませんでした（${m[1]}）`,
  ],
  [
    /^WebSocket 请求在 (\d+(?:\.\d+)?) 秒内没有收到响应$/,
    m => `WebSocket request received no response within ${m[1]}s`,
    m => `WebSocket リクエストが ${m[1]} 秒以内に応答を受信しませんでした`,
  ],
  [
    /^响应超过 2 MiB（状态码 (\d+)）$/,
    m => `response exceeded 2 MiB (status ${m[1]})`,
    m => `レスポンスが 2 MiB を超えました（ステータス ${m[1]}）`,
  ],
  [
    /^响应不是有效的 UTF-8 文本（状态码 (\d+)）$/,
    m => `response is not valid UTF-8 text (status ${m[1]})`,
    m => `レスポンスが有効な UTF-8 テキストではありません（ステータス ${m[1]}）`,
  ],
  [
    /^响应不是有效的 JSON（状态码 (\d+)）$/,
    m => `response is not valid JSON (status ${m[1]})`,
    m => `レスポンスが有効な JSON ではありません（ステータス ${m[1]}）`,
  ],
  [
    /^跳转超出了凭证的地址范围或次数过多，没有跟随（状态码 (\d+)）$/,
    m => `redirect exceeded credential URL scope or hop limit and was not followed (status ${m[1]})`,
    m => `リダイレクトが認証情報の URL 範囲または回数上限を超えたため追跡しませんでした（ステータス ${m[1]}）`,
  ],
  [
    /^官方连接器 ([^\s]+) 未启动或不可用$/,
    m => `official connector ${m[1]} is not running or unavailable`,
    m => `公式コネクタ ${m[1]} は起動していないか利用できません`,
  ],
  [
    /^接口文档不是有效的 JSON（状态码 (\d+)）$/,
    m => `API spec is not valid JSON (status ${m[1]})`,
    m => `API 仕様が有効な JSON ではありません（ステータス ${m[1]}）`,
  ],
  [
    /^接口文档过大：超过 (\d+) 个操作$/,
    m => `API spec is too large: exceeds ${m[1]} operations`,
    m => `API 仕様が大きすぎます：${m[1]} 件の操作上限を超えています`,
  ],

  // managed-connectors inner details
  [
    /^镜像构建超时：([\s\S]+)$/,
    m => `image build timed out: ${m[1]}`,
    m => `イメージビルドがタイムアウトしました：${m[1]}`,
  ],
  [
    /^docker rm 退出码 (\d+)$/,
    m => `docker rm exited with code ${m[1]}`,
    m => `docker rm が終了コード ${m[1]} で失敗しました`,
  ],
  [
    /^官方连接器 ([^\s]+) 启动后意外退出$/,
    m => `official connector ${m[1]} exited unexpectedly after starting`,
    m => `公式コネクタ ${m[1]} が起動後に予期せず終了しました`,
  ],
  [
    /^官方连接器 ([^\s]+) 启动超时$/,
    m => `official connector ${m[1]} timed out while starting`,
    m => `公式コネクタ ${m[1]} の起動がタイムアウトしました`,
  ],
  [
    /^官方连接器 ([^\s]+) 启动已取消$/,
    m => `official connector ${m[1]} startup was canceled`,
    m => `公式コネクタ ${m[1]} の起動がキャンセルされました`,
  ],
  [
    /^官方连接器 ([^\s]+) 清理容器失败$/,
    m => `official connector ${m[1]} failed to remove container`,
    m => `公式コネクタ ${m[1]} のコンテナ削除に失敗しました`,
  ],
  [
    /^官方连接器 ([^\s]+) 镜像构建失败$/,
    m => `official connector ${m[1]} image build failed`,
    m => `公式コネクタ ${m[1]} のイメージビルドに失敗しました`,
  ],
  [
    /^官方连接器不存在：(.+)$/,
    m => `official connector not found: ${m[1]}`,
    m => `公式コネクタが見つかりません：${m[1]}`,
  ],
  [
    /^拒绝清理非 socket 文件：(.+)$/,
    m => `refused to remove non-socket file: ${m[1]}`,
    m => `ソケット以外のファイルの削除を拒否しました：${m[1]}`,
  ],

  // bootloader inner details
  [
    /^(\d+) 毫秒内健康检查没有通过$/,
    m => `health check did not pass within ${m[1]}ms`,
    m => `${m[1]} ミリ秒以内にヘルスチェックに合格しませんでした`,
  ],
  [
    /^状态文件 ([^：]+) 没写进去：([\s\S]+)$/,
    (m, tr) => `could not write state file ${m[1]}: ${tr(m[2])}`,
    (m, tr) => `状態ファイル ${m[1]} を書き込めませんでした：${tr(m[2])}`,
  ],
  [
    /^读不了配置 ([^：]+)：([\s\S]+)$/,
    (m, tr) => `could not read config ${m[1]}: ${tr(m[2])}`,
    (m, tr) => `設定ファイル ${m[1]} を読み込めませんでした：${tr(m[2])}`,
  ],
  [
    /^配置 ([^：]+) 无效：([\s\S]+)$/,
    (m, tr) => `invalid config ${m[1]}: ${tr(m[2])}`,
    (m, tr) => `設定ファイル ${m[1]} が無効です：${tr(m[2])}`,
  ],
  [
    /^读不了状态文件 ([^：]+)：([\s\S]+)$/,
    (m, tr) => `could not read state file ${m[1]}: ${tr(m[2])}`,
    (m, tr) => `状態ファイル ${m[1]} を読み込めませんでした：${tr(m[2])}`,
  ],
  [
    /^状态文件 ([^：]+) 无效：([\s\S]+)$/,
    (m, tr) => `invalid state file ${m[1]}: ${tr(m[2])}`,
    (m, tr) => `状態ファイル ${m[1]} が無効です：${tr(m[2])}`,
  ],
  [
    /^docker (\S+) 失败：([\s\S]+)$/,
    (m, tr) => `docker ${m[1]} failed: ${tr(m[2])}`,
    (m, tr) => `docker ${m[1]} に失敗しました：${tr(m[2])}`,
  ],
  [
    /^已有同名容器 (\S+)，不是 bootloader 创建的，没有动它$/,
    m => `container ${m[1]} already exists and was not created by bootloader; left untouched`,
    m => `同名のコンテナ ${m[1]} がすでに存在し、bootloader が作成したものではないため変更しませんでした`,
  ],
  [
    /^错误 (.+)$/,
    m => `error ${m[1]}`,
    m => `エラー ${m[1]}`,
  ],
];

function translateDetail(text, index, depth = 0) {
  if (!text || depth > 3) return text;
  const exact = Object.hasOwn(EXACT_MESSAGES, text) ? EXACT_MESSAGES[text] : undefined;
  if (exact) return exact[index];
  const nested = value => translateDetail(value, index, depth + 1);
  for (const [re, en, ja] of DETAIL_RULES) {
    const match = re.exec(text);
    if (match) return (index === 0 ? en : ja)(match, nested);
  }
  return text;
}

const MESSAGE_RULES = [
  // managed-connectors
  [
    /^官方连接器 ([^\s]+) 检查镜像失败（容器运行环境不可用）(?:：([\s\S]+))?$/,
    (m, tr) => `Official connector ${m[1]} image check failed (container runtime unavailable)${m[2] ? `: ${tr(m[2])}` : ''}`,
    (m, tr) => `公式コネクタ ${m[1]} のイメージ確認に失敗しました（コンテナ実行環境が利用できません）${m[2] ? `：${tr(m[2])}` : ''}`,
  ],
  [
    /^官方连接器 ([^\s]+) 镜像构建失败（容器运行环境不可用）(?:：([\s\S]+))?$/,
    (m, tr) => `Official connector ${m[1]} image build failed (container runtime unavailable)${m[2] ? `: ${tr(m[2])}` : ''}`,
    (m, tr) => `公式コネクタ ${m[1]} のイメージビルドに失敗しました（コンテナ実行環境が利用できません）${m[2] ? `：${tr(m[2])}` : ''}`,
  ],
  [
    /^官方连接器 ([^\s]+) 镜像构建失败(?:：([\s\S]+))?$/,
    (m, tr) => `Official connector ${m[1]} image build failed${m[2] ? `: ${tr(m[2])}` : ''}`,
    (m, tr) => `公式コネクタ ${m[1]} のイメージビルドに失敗しました${m[2] ? `：${tr(m[2])}` : ''}`,
  ],
  [
    /^官方连接器 ([^\s]+) 清理容器 ([^\s]+) 失败：([\s\S]+)$/,
    (m, tr) => `Official connector ${m[1]} failed to remove container ${m[2]}: ${tr(m[3])}`,
    (m, tr) => `公式コネクタ ${m[1]} のコンテナ ${m[2]} の削除に失敗しました：${tr(m[3])}`,
  ],
  [
    /^通知官方连接器 ([^\s]+) 状态变更失败：([\s\S]+)$/,
    (m, tr) => `Failed to notify state change for official connector ${m[1]}: ${tr(m[2])}`,
    (m, tr) => `公式コネクタ ${m[1]} の状態変更通知に失敗しました：${tr(m[2])}`,
  ],
  [
    /^官方连接器 ([^\s]+) 回滚清理失败：([\s\S]+)$/,
    (m, tr) => `Official connector ${m[1]} rollback cleanup failed: ${tr(m[2])}`,
    (m, tr) => `公式コネクタ ${m[1]} のロールバッククリーンアップに失敗しました：${tr(m[2])}`,
  ],
  [
    /^官方连接器 ([^\s]+) 启动失败(?:：([\s\S]+))?$/,
    (m, tr) => `Official connector ${m[1]} failed to start${m[2] ? `: ${tr(m[2])}` : ''}`,
    (m, tr) => `公式コネクタ ${m[1]} の起動に失敗しました${m[2] ? `：${tr(m[2])}` : ''}`,
  ],
  [
    /^官方连接器 ([^\s]+) 停止清理失败：([\s\S]+)$/,
    (m, tr) => `Official connector ${m[1]} stop cleanup failed: ${tr(m[2])}`,
    (m, tr) => `公式コネクタ ${m[1]} の停止クリーンアップに失敗しました：${tr(m[2])}`,
  ],
  [
    /^读取官方连接器期望运行态失败：([\s\S]+)$/,
    (m, tr) => `Failed to read desired state for official connectors: ${tr(m[1])}`,
    (m, tr) => `公式コネクタの期待稼働状態の読み取りに失敗しました：${tr(m[1])}`,
  ],
  [
    /^启动自动恢复官方连接器 ([^\s]+) 失败：([\s\S]+)$/,
    (m, tr) => `Failed to auto-restore official connector ${m[1]} on startup: ${tr(m[2])}`,
    (m, tr) => `起動時の公式コネクタ ${m[1]} の自動復元に失敗しました：${tr(m[2])}`,
  ],
  [
    /^启动自动恢复官方连接器异常：([\s\S]+)$/,
    (m, tr) => `Error auto-restoring official connectors on startup: ${tr(m[1])}`,
    (m, tr) => `起動時の公式コネクタの自動復元でエラーが発生しました：${tr(m[1])}`,
  ],

  // http-connector
  [
    /^应用 ([^\s]+) 执行 ([^\s：]+)：([\s\S]+)$/,
    (m, tr) => `App ${m[1]} running ${m[2]}: ${tr(m[3])}`,
    (m, tr) => `アプリ ${m[1]} の ${m[2]} 実行：${tr(m[3])}`,
  ],
  [
    /^执行 ([^\s：]+)：([\s\S]+)$/,
    (m, tr) => `Running ${m[1]}: ${tr(m[2])}`,
    (m, tr) => `${m[1]} 実行：${tr(m[2])}`,
  ],
  [
    /^探测官方连接器 ([^\s：]+)：([\s\S]+)$/,
    (m, tr) => `Probe official connector ${m[1]}: ${tr(m[2])}`,
    (m, tr) => `公式コネクタ ${m[1]} の疎通確認：${tr(m[2])}`,
  ],
  [
    /^探测连接器：([\s\S]+)$/,
    (m, tr) => `Probe connector: ${tr(m[1])}`,
    (m, tr) => `コネクタの疎通確認：${tr(m[1])}`,
  ],

  // native-openai
  [
    /^OpenAI 兼容接口请求失败（HTTP (\d+)）$/,
    m => `OpenAI-compatible API request failed (HTTP ${m[1]})`,
    m => `OpenAI 互換 API へのリクエストに失敗しました（HTTP ${m[1]}）`,
  ],

  // schedules
  [
    /^计划运行失败（([^）]+)）$/,
    m => `Schedule run failed (${m[1]})`,
    m => `スケジュールの実行に失敗しました（${m[1]}）`,
  ],

  // ui
  [
    /^交互动作执行失败，消息 ([^，]+)，错误 (.+)$/,
    m => `Interactive action failed (message ${m[1]}, error ${m[2]})`,
    m => `インタラクティブ操作の実行に失敗しました（メッセージ ${m[1]}、エラー ${m[2]}）`,
  ],

  // browser
  [
    /^空闲浏览器 (\S+) 自动停止失败$/,
    m => `Failed to auto-stop idle browser ${m[1]}`,
    m => `アイドル状態のブラウザ ${m[1]} の自動停止に失敗しました`,
  ],

  // credential-refresh event notification
  [
    /^凭证 (.+) 刷新失败事件通知异常$/,
    m => `Credential ${m[1]}: failed to emit refresh-failure event notification`,
    m => `認証情報 ${m[1]}：更新失敗イベントの通知に失敗しました`,
  ],

  // bootloader
  [
    /^(\S+) 上次健康检查没有通过，继续运行 (\S+)。换一个镜像引用才会再试$/,
    m => `${m[1]} failed its last health check; keeping ${m[2]} running. Use a different image reference to retry.`,
    m => `${m[1]} は前回のヘルスチェックに失敗したため、${m[2]} の実行を継続します。別のイメージ参照を指定すると再試行されます。`,
  ],
  [
    /^(\S+) 已被别的服务应答，没有启动 (\S+)。当前没有 daemon 在跑$/,
    m => `${m[1]} is already answered by another service; did not start ${m[2]}. No daemon is running.`,
    m => `${m[1]} は別のサービスに応答されているため、${m[2]} を起動しませんでした。現在 daemon は稼働していません。`,
  ],
  [
    /^daemon (\S+) 已启动，健康检查通过。([\s\S]+)$/,
    (m, tr) => `Daemon ${m[1]} started and passed health check. ${tr(m[2])}`,
    (m, tr) => `daemon ${m[1]} が起動し、ヘルスチェックに合格しました。${tr(m[2])}`,
  ],
  [
    /^(\S+) 启动失败：([^。]+)。没有可退回的版本，当前没有 daemon 在跑(?:。([\s\S]+))?$/,
    (m, tr) => `Failed to start ${m[1]}: ${tr(m[2])}. No fallback version available; no daemon is running.${m[3] ? ` ${tr(m[3])}` : ''}`,
    (m, tr) => `${m[1]} の起動に失敗しました：${tr(m[2])}。ロールバック先のバージョンがなく、現在 daemon は稼働していません。${m[3] ? tr(m[3]) : ''}`,
  ],
  [
    /^(\S+) 启动失败：([^。]+)。(\S+) 已被别的服务应答，没有启动 (\S+)。当前没有 daemon 在跑(?:。([\s\S]+))?$/,
    (m, tr) => `Failed to start ${m[1]}: ${tr(m[2])}. ${m[3]} is already answered by another service; did not start ${m[4]}. No daemon is running.${m[5] ? ` ${tr(m[5])}` : ''}`,
    (m, tr) => `${m[1]} の起動に失敗しました：${tr(m[2])}。${m[3]} は別のサービスに応答されているため、${m[4]} を起動しませんでした。現在 daemon は稼働していません。${m[5] ? tr(m[5]) : ''}`,
  ],
  [
    /^(\S+) 启动失败：([^。]+)。退回 (\S+) 也失败：([^。]+)。当前没有 daemon 在跑(?:。([\s\S]+))?$/,
    (m, tr) => `Failed to start ${m[1]}: ${tr(m[2])}. Rollback to ${m[3]} also failed: ${tr(m[4])}. No daemon is running.${m[5] ? ` ${tr(m[5])}` : ''}`,
    (m, tr) => `${m[1]} の起動に失敗しました：${tr(m[2])}。${m[3]} へのロールバックも失敗しました：${tr(m[4])}。現在 daemon は稼働していません。${m[5] ? tr(m[5]) : ''}`,
  ],
  [
    /^(\S+) 启动失败：([^。]+)。已退回 (\S+)，当前运行的是 (\S+)(?:。([^，]+)，下次运行可能再试 (\S+))?$/,
    (m, tr) => `Failed to start ${m[1]}: ${tr(m[2])}. Rolled back to ${m[3]}; currently running ${m[4]}.${m[5] ? ` ${tr(m[5])}; ${m[6]} may be retried on next run.` : ''}`,
    (m, tr) => `${m[1]} の起動に失敗しました：${tr(m[2])}。${m[3]} にロールバックし、現在 ${m[4]} が稼働中です。${m[5] ? `${tr(m[5])}、次回実行時に ${m[6]} を再試行する可能性があります。` : ''}`,
  ],
  [
    /^([^。]+)。没有动容器$/,
    (m, tr) => `${tr(m[1])}. Containers were left untouched.`,
    (m, tr) => `${tr(m[1])}。コンテナは変更されていません。`,
  ],
];

function translateCredentialMessage(message, index) {
  if (!message.startsWith('凭证 ')) return null;
  let pos = message.indexOf(' ', 3);
  while (pos !== -1) {
    const name = message.slice(3, pos);
    const rest = message.slice(pos + 1);
    if (name && rest) {
      const translated = translateDetail(rest, index);
      if (translated !== rest) {
        return index === 0 ? `Credential ${name}: ${translated}` : `認証情報 ${name}：${translated}`;
      }
    }
    pos = message.indexOf(' ', pos + 1);
  }
  const firstSpace = message.indexOf(' ', 3);
  if (firstSpace !== -1) {
    const name = message.slice(3, firstSpace);
    const rest = message.slice(firstSpace + 1);
    if (name && rest) {
      return index === 0 ? `Credential ${name}: ${rest}` : `認証情報 ${name}：${rest}`;
    }
  }
  return null;
}

export function alertMessageText(message, lang) {
  if (typeof message !== 'string' || !message || (lang !== 'en' && lang !== 'ja')) return message;
  const index = lang === 'en' ? 0 : 1;
  const exact = Object.hasOwn(EXACT_MESSAGES, message) ? EXACT_MESSAGES[message] : undefined;
  if (exact) return exact[index];
  const tr = value => translateDetail(value, index);
  for (const [re, en, ja] of MESSAGE_RULES) {
    const match = re.exec(message);
    if (match) return (index === 0 ? en : ja)(match, tr);
  }
  const credential = translateCredentialMessage(message, index);
  if (credential !== null) return credential;
  return translateDetail(message, index);
}
