const USER_AGENT = 'dsh-tavern-rewrite/0.4.3 (+https://github.com/bigmalove/dsh-tavern-rewrite)'

// 改写台在后端模型没接上时会原样回显输入，并在最前面加这行提示。
// 这不是润色结果；如果写进正文，玩家会看到这行字。
const MOCK_ECHO_PATTERN = /^\s*【\s*mock\s*模式[^】]*】/i

export function isMockEcho(value) {
  return MOCK_ECHO_PATTERN.test(String(value ?? ''))
}

export class RewriteError extends Error {
  constructor(message, { code = 'rewrite', status = 0, retryable = false, aborted = false } = {}) {
    super(message)
    this.name = 'RewriteError'
    this.code = code
    this.status = status
    this.retryable = retryable
    this.aborted = aborted
  }
}

export function isAbort(error) {
  return Boolean(error?.aborted || error?.name === 'AbortError' || error?.code === 'aborted')
}

export function normalizeBaseURL(input) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new RewriteError('服务地址不能为空', { code: 'config' })
  let url
  try { url = new URL(raw) } catch { throw new RewriteError('服务地址格式不对：' + raw.slice(0, 120), { code: 'config' }) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new RewriteError('服务地址必须以 http:// 或 https:// 开头', { code: 'config' })
  let path = url.pathname.replace(/\/+$/, '')
  if (path.endsWith('/chat/completions')) path = path.slice(0, -'/chat/completions'.length)
  if (path.endsWith('/v1')) path = path.slice(0, -3)
  // 用户可能直接粘贴了 revnovel.org 网页路径或根域名；本插件只走裸改写前缀 /rw。
  if (/(^|\.)revnovel\.org$/i.test(url.hostname)) {
    if (!path || /^\/(api|keys|login|health)$/i.test(path)) path = '/rw'
  }
  url.pathname = path || '/'
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/+$/, '')
}

function endpoint(baseURL, path) {
  return baseURL + '/v1/' + path
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new RewriteError('已取消', { code: 'aborted', aborted: true })); return }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new RewriteError('已取消', { code: 'aborted', aborted: true }))
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function errorBody(response) {
  let text = ''
  try { text = await response.text() } catch { /* 忽略 */ }
  let message = text
  let code = ''
  try {
    const data = JSON.parse(text)
    if (data && typeof data.error === 'object' && data.error !== null) {
      message = data.error.message || JSON.stringify(data.error)
      code = typeof data.error.code === 'string' ? data.error.code : ''
    } else if (data && typeof data.error === 'string') {
      message = data.error
      code = typeof data.code === 'string' ? data.code : ''
    } else if (data && typeof data.message === 'string') {
      message = data.message
      code = typeof data.code === 'string' ? data.code : ''
    }
  } catch { /* 纯文本错误 */ }
  return { message: String(message || response.statusText || '').trim().slice(0, 600), code }
}

// v12 有时会从 assistant 的预填继续写；返回内容只是锚点后面的部分，
// 把它拼回锚点。模型偶尔会把锚点原样重复一遍，这里顺手去掉。
function mergePrefill(anchor, continuation) {
  const prefix = String(anchor ?? '')
  const key = prefix.replace(/\s+$/, '')
  let rest = String(continuation ?? '').replace(/^\s+/, '')
  if (key && rest.startsWith(key)) rest = rest.slice(key.length)
  return prefix + rest
}

export function createRewriteClient({
  baseURL,
  apiKey,
  model,
  timeoutMs = 90_000,
  retries = 2,
  fetchImpl = globalThis.fetch
} = {}) {
  if (typeof fetchImpl !== 'function') throw new RewriteError('当前环境没有 fetch，无法调用改写 API', { code: 'config' })
  const base = normalizeBaseURL(baseURL)
  const key = String(apiKey ?? '').trim()
  if (!key) throw new RewriteError('未配置改写 API 密钥', { code: 'no-key' })
  let activeModel = String(model || 'rewrite4-27B').trim()

  function redact(message) {
    const text = String(message ?? '')
    if (key.length < 8) return text
    return text.split(key).join('***')
  }

  function signalFor(signal) {
    if (signal?.aborted) return null
    const timeout = AbortSignal.timeout(Math.max(1000, timeoutMs))
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  }

  async function request(path, init, signal) {
    if (signal?.aborted) throw new RewriteError('已取消', { code: 'aborted', aborted: true })
    let response
    try {
      response = await fetchImpl(endpoint(base, path), {
        ...init,
        signal: signalFor(signal),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          Authorization: 'Bearer ' + key,
          ...(init?.headers || {})
        }
      })
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') {
        if (signal?.aborted) throw new RewriteError('已取消', { code: 'aborted', aborted: true })
        throw new RewriteError('改写 API 请求超时', { code: 'timeout', retryable: true })
      }
      throw new RewriteError('连不上改写 API：' + redact(error?.message || error), { code: 'network', retryable: true })
    }
    if (!response.ok) {
      const body = await errorBody(response)
      const message = redact(body.message)
      if (response.status === 401 || response.status === 403) {
        throw new RewriteError('API 密钥无效或没有权限（HTTP ' + response.status + '）', { code: 'auth', status: response.status })
      }
      if (body.code === 'model_offline') {
        throw new RewriteError(message || '改写模型当前不在线，请稍后再试', { code: 'model_offline', status: response.status })
      }
      if (response.status === 404 || response.status === 400) {
        if (
          body.code === 'model_not_found'
          || body.code === 'invalid_model'
          || /模型不存在|模型名格式非法|缺少 model|model not found|invalid model/i.test(message)
        ) {
          throw new RewriteError(message || '模型不存在或格式不对；请用 GET /v1/models 取当前模型名', { code: 'model_not_found', status: response.status })
        }
      }
      if (response.status === 404) {
        throw new RewriteError('接口不存在（HTTP 404），请检查服务地址是否填对', { code: 'endpoint', status: 404 })
      }
      if (response.status === 400 && body.code === 'input_too_short') {
        throw new RewriteError(message || '输入太短', { code: 'input_too_short', status: 400 })
      }
      if ((response.status === 400 || response.status === 413) && body.code === 'input_too_long') {
        throw new RewriteError(message || '输入太长', { code: 'input_too_long', status: response.status })
      }
      if (response.status === 400) {
        throw new RewriteError(message || '改写请求格式不对（HTTP 400）', { code: 'bad_request', status: 400 })
      }
      if (response.status === 429) {
        throw new RewriteError('改写 API 忙（HTTP 429），稍后重试', { code: 'rate_limit', status: 429, retryable: true })
      }
      if (response.status >= 500) {
        throw new RewriteError('改写 API 暂时不可用（HTTP ' + response.status + '）', { code: 'upstream', status: response.status, retryable: true })
      }
      throw new RewriteError(message || '改写 API 返回 HTTP ' + response.status, { code: 'http', status: response.status })
    }
    let data
    try { data = await response.json() } catch { throw new RewriteError('改写 API 返回的不是 JSON', { code: 'bad_response', retryable: true }) }
    return data
  }

  async function withRetry(operation, signal) {
    let last
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try { return await operation() } catch (error) {
        last = error
        if (isAbort(error) || !error?.retryable || attempt >= retries || signal?.aborted) throw error
        await wait(600 * (2 ** attempt), signal)
      }
    }
    throw last
  }

  async function fetchModels(signal) {
    const data = await withRetry(() => request('models', { method: 'GET' }, signal), signal)
    return Array.isArray(data?.data) ? data.data.map(item => item?.id).filter(value => typeof value === 'string') : []
  }

  return {
    baseURL: base,
    get model() { return activeModel },
    async complete({ text, prefill = '', temperature, maxTokens = 1200, signal } = {}) {
      const input = String(text ?? '')
      const anchor = String(prefill ?? '')
      const messages = [{ role: 'user', content: input }]
      if (anchor) messages.push({ role: 'assistant', content: anchor })
      const payload = {
        messages,
        max_tokens: Math.min(8192, Math.max(128, Math.round(Number(maxTokens) || 1200))),
        stream: false,
        // 新版改写台由服务端拼任务指令：rewrite 保留情节，只改语言。
        // auto_split 由插件自己按段落切，避免服务端再切一次把锚点和段落打散。
        task: 'rewrite',
        auto_split: false
      }
      if (Number.isFinite(temperature)) payload.temperature = Math.min(2, Math.max(0, Number(temperature)))
      let model = activeModel
      let fellBack = false

      async function send() {
        const data = await withRetry(() => request('chat/completions', {
          method: 'POST',
          body: JSON.stringify({ ...payload, model })
        }, signal), signal)
        const choice = Array.isArray(data?.choices) ? data.choices[0] : null
        const content = choice?.message?.content
        if (typeof content !== 'string' || !content.trim()) {
          throw new RewriteError('改写 API 没有返回文字', { code: 'empty', retryable: true })
        }
        // 服务端模型没接上时返回的是「提示 + 原文」，重试也没用，直接当上游不可用。
        if (isMockEcho(content)) {
          throw new RewriteError('改写台处于 mock 模式（模型未接入），没有返回润色结果', { code: 'upstream-mock' })
        }
        const merged = anchor ? mergePrefill(anchor, content) : content
        return {
          text: merged,
          model,
          finishReason: choice?.finish_reason || '',
          truncated: data?.revnovel?.truncated === true,
          truncationReason: data?.revnovel?.reason || '',
          usage: data?.usage || null
        }
      }

      try {
        return await send()
      } catch (error) {
        // 模型升级后旧 id 可能返回 404 model_not_found，也可能返回 503 model_offline
        // （例如 rewrite3-27B 升到 rewrite4-27B 时服务端对旧 id 报「改写模型均不在线」）。
        // 查一次 /v1/models：列表里有别的在线模型就切过去重试，并记住新 id，避免后续分段再撞一次旧模型。
        if ((error?.code === 'model_not_found' || error?.code === 'model_offline') && !fellBack) {
          fellBack = true
          let models = []
          try { models = await fetchModels(signal) } catch { /* 保留原始错误 */ }
          const next = error.code === 'model_offline'
            ? models.find(id => id && id !== model)
            : (models.find(id => id && id !== model) || models[0])
          if (next) {
            model = next
            const result = await send()
            activeModel = next
            return result
          }
        }
        throw error
      }
    },
    async listModels({ signal } = {}) {
      return await fetchModels(signal)
    },
    // 新版 revnovel.org 健康检查在站点根 /health；自部署/旧版兼容端点可能在 base + '/health' 或 '/api/health'。
    // 都没有就返回 null，不影响正常使用。
    async health({ signal } = {}) {
      if (signal?.aborted) return null
      const parsed = new URL(base)
      const candidates = /(^|\.)revnovel\.org$/i.test(parsed.hostname) && parsed.pathname && parsed.pathname !== '/'
        ? [parsed.origin + '/health', base + '/health', base + '/api/health']
        : [base + '/health', base + '/api/health', parsed.origin + '/health']
      for (const target of new Set(candidates)) {
        if (signal?.aborted) return null
        try {
          const response = await fetchImpl(target, {
            method: 'GET',
            signal: signalFor(signal),
            headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }
          })
          if (!response.ok) continue
          const data = await response.json()
          if (data && typeof data === 'object') return data
        } catch { /* 继续尝试兼容路径 */ }
      }
      return null
    }
  }
}
