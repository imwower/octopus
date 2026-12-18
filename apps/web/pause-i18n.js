// daemon 返回固定的暂停原因，原型的暂停句式沿用 i18n.js。
const PAUSE_MESSAGES = {
  '角色模型已禁用，请换选或重新启用模型': ['The role model is disabled. Select another model or enable it again', 'ロールのモデルが無効です。別のモデルを選ぶか、再度有効にしてください'],
  '角色模型未配置或不可用': ['The role model is missing or unavailable', 'ロールのモデルが未設定か利用できません'],
  '模型服务不支持当前模型': ['The provider does not support this model', 'プロバイダーはこのモデルに対応していません'],
  '请登录模型服务或检查 API 密钥': ['Sign in to the provider or check the API key', 'プロバイダーにログインするか API キーを確認してください'],
  '模型服务登录已过期，请重新登录': ['Provider sign-in expired. Sign in again', 'プロバイダーのログイン期限が切れました。再ログインしてください'],
  '模型服务额度已用完': ['Provider quota exhausted', 'プロバイダーの割り当て上限に達しました'],
  '模型服务请求过于频繁': ['Provider rate limit reached', 'プロバイダーのリクエスト制限に達しました'],
  '无法连接模型服务': ['Could not connect to the model service', 'モデルサービスに接続できません'],
  '运行器启动失败': ['Could not start the runner', 'ランナーを起動できません'],
  '无法确认上次的模型命令已经结束，请检查宿主机 CLI 后恢复': ['Could not confirm the previous model command ended. Check the host CLI, then resume', '前回のモデルコマンドの終了を確認できません。ホストの CLI を確認してから再開してください'],
  '无法确认上次的桌面命令已经结束，请确认 Docker 已运行后恢复': ['Could not confirm the previous desktop command ended. Check that Docker is running, then resume', '前回のデスクトップコマンドの終了を確認できません。Docker が動作していることを確認してから再開してください'],
  '无法确认上次的命令已经结束，请确认 Docker 已运行后恢复': ['Could not confirm the previous command ended. Check that Docker is running, then resume', '前回のコマンドの終了を確認できません。Docker が動作していることを確認してから再開してください'],
  '信件未处理，请恢复后查收并回复、转交或确认无需回复': ['Mail is unhandled. Resume, then read it and reply, forward it, or acknowledge that no reply is needed', '未処理のメールがあります。再開後に確認し、返信、転送、または返信不要の確認を行ってください'],
  '处理过程中断': ['Processing was interrupted', '処理が中断されました'],
  '用户暂停了对话': ['Conversation paused by user', 'ユーザーが会話を一時停止しました'],
  '用户紧急暂停了频道': ['Channel emergency-stopped by user', 'ユーザーがチャンネルを緊急停止しました'],
  '工作区清理未完成，请重试清理': ['Workspace cleanup incomplete. Please retry cleanup.', 'ワークスペースのクリーンアップが未完了です。再試行してください。'],
};
export const pauseReasonText = (reason, lang) => PAUSE_MESSAGES[reason]?.[lang === 'en' ? 0 : lang === 'ja' ? 1 : -1] ?? reason;
