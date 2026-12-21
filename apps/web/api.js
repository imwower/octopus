// daemon 的入口：登录、登出和 cmd（docs/design.md 第 4.2.1 节）。界面只经这里读写数据，不加私有接口。

// status 为 0 表示没有收到响应：操作可能到了 daemon，也可能没有。uncertain 是 daemon 明说不知道写操作有没有完成。
export class ApiError extends Error {
  constructor(status, code, { retryAfter = NaN, uncertain = false, detail = '', usedBy, canRequest = false } = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.uncertain = uncertain;
    this.detail = detail;
    this.usedBy = usedBy;
    this.canRequest = canRequest;
  }
}

// 会话过期或登出：调用方收到它就不再处理，页面由 onSessionEnd 回到登录页。
export class SessionEnded extends Error {}

export function createApi({ fetch, onSessionEnd }) {
  const postOptions = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  async function request(path, options) {
    let response;
    try {
      response = await fetch(path, options);
    } catch {
      throw new ApiError(0, 'NETWORK');
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new ApiError(response.status, 'BAD_RESPONSE');
    }
    if (!response.ok) {
      throw new ApiError(response.status, data?.error?.code ?? 'BAD_RESPONSE', {
        retryAfter: Number(response.headers.get('retry-after')), uncertain: data?.error?.uncertain === true, detail: String(data?.error?.message ?? ''), usedBy: data?.error?.used_by, canRequest: data?.error?.can_request === true,
      });
    }
    return data;
  }

  // 登录后的入口：401 说明会话已不在。
  async function guarded(path, options) {
    try {
      return await request(path, options);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onSessionEnd();
        throw new SessionEnded();
      }
      throw error;
    }
  }

  return {
    login: (account, password) => request('/login', postOptions({ account, password })),
    async logout() {
      try {
        await fetch('/logout', { method: 'POST' });
      } catch {
        // 没收到响应也回登录页：会话最多 12 小时后过期。
      }
    },
    // 会话还在不在：discover 是只读入口，不写执行记录。
    check: () => guarded('/discover', postOptions({ limit: 1 })),
    async cmd(name, args = {}, request_id) {
      const data = await guarded('/execute', postOptions({ name, arguments: args, ...(request_id ? { request_id } : {}) }));
      return data.result;
    },
    revealCredential: id => guarded(`/api/credentials/${encodeURIComponent(id)}/reveal`, postOptions({})),
    deleteScope: (scope, id) => guarded(`/api/${scope}s/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'same-origin' }),
  };
}
