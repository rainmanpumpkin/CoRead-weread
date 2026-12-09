/**
 * 模型客户端：统一 OpenAI 兼容接口、Gemini 原生接口与 Anthropic Messages 接口。
 *
 * 配置来源（环境变量）：
 *   COREAD_PROVIDER   预设名或别名，留空时按 API_BASE 自动判断
 *   COREAD_API_KEY    接口密钥；本地地址可省略
 *   COREAD_API_BASE   接口地址；预设服务商可省略
 *   COREAD_MODEL      模型名；预设服务商可省略
 *   COREAD_API_PATH   可选，覆盖 OpenAI 兼容接口的路径（默认 /chat/completions）
 *   COREAD_ORG_ID     可选，OpenAI-Organization
 *   COREAD_PROJECT_ID 可选，OpenAI-Project
 */

export const PROVIDERS = {
  openai: {
    label: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o',
    hosts: ['api.openai.com'],
  },
  anthropic: {
    label: 'Anthropic Claude', base: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5',
    hosts: ['api.anthropic.com'],
  },
  gemini: {
    label: 'Google Gemini', base: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3-flash',
    hosts: ['generativelanguage.googleapis.com'],
  },
  deepseek: {
    label: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat',
    hosts: ['api.deepseek.com'],
  },
  moonshot: {
    label: 'Moonshot / Kimi', base: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k',
    hosts: ['api.moonshot.cn', 'api.moonshot.ai'],
  },
  qwen: {
    label: '阿里云百炼 / 通义千问', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus',
    hosts: ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'],
  },
  zhipu: {
    label: '智谱 GLM', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-plus',
    hosts: ['open.bigmodel.cn', 'api.z.ai'],
  },
  minimax: {
    label: 'MiniMax', base: 'https://api.minimax.chat/v1', model: 'MiniMax-M2.7',
    path: '/text/chatcompletion_v2', hosts: ['api.minimax.chat', 'api.minimaxi.com', 'api.minimax.io'],
  },
  doubao: {
    label: '火山方舟 / 豆包', base: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-pro-32k',
    hosts: ['ark.cn-beijing.volces.com'],
  },
  hunyuan: {
    label: '腾讯混元', base: 'https://api.hunyuan.cloud.tencent.com/v1', model: 'hunyuan-turbos-latest',
    hosts: ['api.hunyuan.cloud.tencent.com'],
  },
  hy4: {
    label: '腾讯混元 Hy4', base: 'https://api.hunyuan.cloud.tencent.com/v1', model: 'hy4-flash',
    hosts: [],
  },
  baidu: {
    label: '百度千帆 / 文心', base: 'https://qianfan.baidubce.com/v2', model: 'ernie-4.0-8k',
    hosts: ['qianfan.baidubce.com'],
  },
  stepfun: {
    label: '阶跃星辰', base: 'https://api.stepfun.com/v1', model: 'step-2-16k',
    hosts: ['api.stepfun.com'],
  },
  yi: {
    label: '零一万物 Yi', base: 'https://api.lingyiwanwu.com/v1', model: 'yi-large',
    hosts: ['api.lingyiwanwu.com'],
  },
  groq: {
    label: 'Groq', base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile',
    hosts: ['api.groq.com'],
  },
  mistral: {
    label: 'Mistral', base: 'https://api.mistral.ai/v1', model: 'mistral-large-latest',
    hosts: ['api.mistral.ai'],
  },
  xai: {
    label: 'xAI Grok', base: 'https://api.x.ai/v1', model: 'grok-4.7',
    hosts: ['api.x.ai'],
  },
  openrouter: {
    label: 'OpenRouter', base: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o',
    hosts: ['openrouter.ai'],
  },
  mimo: {
    label: 'Mimo（小米）', base: 'https://api.xiaomimimo.com/v1', model: 'mimo-v2.5-pro',
    hosts: ['api.xiaomimimo.com'],
  },
  ollama: {
    label: 'Ollama / 本地 OpenAI 兼容接口', base: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b-instruct',
    hosts: [],
  },
  custom: { label: '自定义（OpenAI 兼容）', base: '', model: 'gpt-4o', hosts: [] },
}

export const PROVIDER_ALIASES = {
  claude: 'anthropic', anthropic: 'anthropic',
  hy4: 'hy4', hy4flash: 'hy4', hunyuan4: 'hy4', hunyuan: 'hunyuan',
  kimi: 'moonshot', moonshot: 'moonshot',
  dashscope: 'qwen', aliyun: 'qwen', qwen: 'qwen',
  glm: 'zhipu', zhipu: 'zhipu',
  volcengine: 'doubao', ark: 'doubao', doubao: 'doubao',
  ernie: 'baidu', wenxin: 'baidu', qianfan: 'baidu', baidu: 'baidu',
  grok: 'xai', xai: 'xai',
  openrouter: 'openrouter', stepfun: 'stepfun', minimax: 'minimax', yi: 'yi',
  groq: 'groq', mistral: 'mistral', gemini: 'gemini', openai: 'openai',
  deepseek: 'deepseek', mimo: 'mimo', ollama: 'ollama', custom: 'custom',
}

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504])
const LOCAL_HOST = /^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])$/i
const DEFAULT_PATH = '/chat/completions'

export class ModelConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ModelConfigError'
  }
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function hostOf(base) {
  try { return new URL(base).hostname } catch { return '' }
}

export function isLocalBase(base) {
  return LOCAL_HOST.test(hostOf(base))
}

export function normalizeProvider(name) {
  const key = trimmed(name).toLowerCase()
  if (!key) return ''
  return PROVIDER_ALIASES[key] || (Object.hasOwn(PROVIDERS, key) ? key : '')
}

export function detectProvider(base, explicit) {
  if (trimmed(explicit)) return normalizeProvider(explicit) || 'custom'
  const host = hostOf(base)
  if (!host) return 'custom'
  if (isLocalBase(base)) return 'ollama'
  if (/generativelanguage\.googleapis\.com$/i.test(host) && !/\/openai$/i.test(base)) return 'gemini'
  for (const [name, preset] of Object.entries(PROVIDERS)) {
    if (preset.hosts?.some(candidate => host === candidate || host.endsWith(`.${candidate}`))) return name
  }
  return 'custom'
}

export function resolveConfig(env = {}) {
  const explicitBase = trimmed(env.COREAD_API_BASE).replace(/\/+$/, '')
  const named = trimmed(env.COREAD_PROVIDER).toLowerCase()
  if (named && !normalizeProvider(named)) {
    throw new ModelConfigError(`未知的 COREAD_PROVIDER：${named}。可选：${Object.keys(PROVIDERS).join('、')}`)
  }
  const provider = detectProvider(explicitBase, named)
  const preset = PROVIDERS[provider]
  const base = explicitBase || preset.base
  if (!base) throw new ModelConfigError('请设置 COREAD_API_BASE，例如 https://api.openai.com/v1')
  const model = trimmed(env.COREAD_MODEL) || preset.model
  if (!model) throw new ModelConfigError('请设置 COREAD_MODEL，例如 gpt-4o')
  const key = trimmed(env.COREAD_API_KEY)
  if (!key && !isLocalBase(base)) {
    throw new ModelConfigError('请设置 COREAD_API_KEY；本地模型接口可省略')
  }
  return {
    provider,
    label: preset.label,
    base,
    model,
    path: trimmed(env.COREAD_API_PATH) || preset.path || DEFAULT_PATH,
    key,
    organization: trimmed(env.COREAD_ORG_ID),
    project: trimmed(env.COREAD_PROJECT_ID),
    nativeGemini: provider === 'gemini' && !/\/openai$/i.test(base),
    nativeAnthropic: provider === 'anthropic',
  }
}

function abortError(signal) {
  return signal?.reason instanceof Error ? signal.reason : new DOMException('模型请求已取消', 'AbortError')
}

export function delay(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve() }, Math.max(0, ms))
    const stop = () => { clearTimeout(timer); reject(abortError(signal)) }
    signal?.addEventListener('abort', stop, { once: true })
  })
}

export function scrub(value, key) {
  const text = String(value ?? '')
  const secret = trimmed(key)
  return secret ? text.split(secret).join('[已隐藏]') : text
}

/** 统一脱敏：密钥本身、URL userinfo 和常见查询串密钥字段。 */
export function redactText(value, key) {
  return scrub(value, key)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu, '$1[已隐藏]@')
    .replace(/([?&](?:key|api_key|api-key|access_token)=)[^&\s]*/giu, '$1[已隐藏]')
}

function redactor(key) {
  return value => redactText(value, key)
}

function backoff(baseDelay, attempt) {
  return baseDelay * 2 ** attempt
}

export const MAX_BODY_BYTES = 1024 * 1024
const MAX_RETRY_DELAY_MS = 30_000
const DEFAULT_TIMEOUT_MS = 60_000

function tooLargeError(limit) {
  const error = new Error(`模型接口返回的内容过大（超过 ${limit} 字节）`)
  error.name = 'BodyTooLargeError'
  return error
}

/**
 * 解析 Retry-After：既支持秒数，也支持 HTTP-date（RFC 9110）。
 * 返回 null 表示头缺失或无法解析，调用方改用指数退避。
 */
export function retryAfterMs(value, now = Date.now()) {
  const header = typeof value === 'string' ? value.trim() : ''
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const at = Date.parse(header)
  if (!Number.isFinite(at)) return null
  return Math.max(0, at - now)
}

async function discard(response) {
  try { await response.body?.cancel() } catch { /* 已读或不可取消 */ }
}

/** 有上限地读取响应体；超过 limit 时取消读取并抛错。 */
async function readLimited(response, limit = MAX_BODY_BYTES) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await discard(response)
    throw tooLargeError(limit)
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => {})
        throw tooLargeError(limit)
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function detailOf(response) {
  try {
    const text = (await readLimited(response)).slice(0, 1200)
    try {
      const parsed = JSON.parse(text)
      const message = parsed?.error?.message ?? parsed?.message ?? parsed?.msg
      if (typeof message === 'string' && message) return message
    } catch { /* 非 JSON 错误体 */ }
    return text
  } catch { return '' }
}

async function httpError(response, redact) {
  const detail = redact(await detailOf(response)).replace(/\s+/gu, ' ').trim().slice(0, 300)
  const status = response.status
  const message = status === 401 || status === 403 ? '密钥被拒绝或无权访问该模型'
    : status === 404 ? '找不到该模型或接口路径，请检查 COREAD_MODEL 与 COREAD_API_BASE'
      : status === 429 ? '请求过于频繁或额度已用尽'
        : status >= 500 ? '模型服务暂时不可用'
          : '请求被模型接口拒绝'
  const error = new Error(`${message}（HTTP ${status}）${detail ? `：${detail}` : ''}`)
  error.status = status
  return error
}

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(part => typeof part?.text === 'string' ? part.text : '').join('')
  return ''
}

function providerError(data) {
  const base = data?.base_resp
  if (base && Number(base.status_code) !== 0) return base.status_msg || `status_code ${base.status_code}`
  const message = data?.error?.message
  return typeof message === 'string' && message ? message : ''
}

function openAIRequest(config, fetchImpl, redact) {
  const url = `${config.base}${config.path}`
  return {
    jsonFallback: true,
    async send({ messages, instruction, maxTokens, temperature, json, signal }) {
      const payload = { model: config.model, messages: [{ role: 'system', content: instruction }, ...messages], max_tokens: maxTokens }
      if (temperature !== undefined) payload.temperature = temperature
      if (json) payload.response_format = { type: 'json_object' }
      const headers = { 'Content-Type': 'application/json' }
      if (config.key) headers.Authorization = `Bearer ${config.key}`
      if (config.organization) headers['OpenAI-Organization'] = config.organization
      if (config.project) headers['OpenAI-Project'] = config.project
      // redirect: 'error' 防止 307/308 把密钥与私有提示词转发到其他主机。
      return fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(payload), signal, redirect: 'error' })
    },
    parse(data) {
      const choice = data?.choices?.[0]
      const text = textFromContent(choice?.message?.content)
      // finish_reason=length 时可能只有部分正文，仍按可用内容返回。
      if (text.trim()) return text
      const message = providerError(data)
      if (message) throw new Error(`模型接口返回错误：${redact(message)}`)
      const refusal = choice?.message?.refusal
      if (typeof refusal === 'string' && refusal.trim()) throw new Error(`模型拒绝回答：${redact(refusal.trim())}`)
      if (choice?.finish_reason === 'content_filter') throw new Error('模型因内容安全策略未返回内容（content_filter）')
      if (!Array.isArray(data?.choices) || data.choices.length === 0) {
        throw new Error('模型接口没有返回候选结果（choices 为空）')
      }
      return ''
    },
  }
}

function mergeContents(messages, assistantRole) {
  const contents = []
  for (const message of messages) {
    const role = message.role === 'assistant' ? assistantRole : 'user'
    const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
    const last = contents.at(-1)
    if (last && last.role === role) last.parts.push({ text })
    else contents.push({ role, parts: [{ text }] })
  }
  return contents
}

function geminiRequest(config, fetchImpl, redact) {
  const model = config.model.replace(/^models\//u, '')
  const url = `${config.base}/models/${encodeURIComponent(model)}:generateContent`
  return {
    jsonFallback: true,
    async send({ messages, instruction, maxTokens, temperature, json, signal }) {
      const generationConfig = { maxOutputTokens: maxTokens }
      if (temperature !== undefined) generationConfig.temperature = temperature
      if (json) generationConfig.responseMimeType = 'application/json'
      const payload = { contents: mergeContents(messages, 'model'), generationConfig }
      if (instruction) payload.systemInstruction = { parts: [{ text: instruction }] }
      return fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.key },
        body: JSON.stringify(payload),
        signal,
        redirect: 'error',
      })
    },
    parse(data) {
      const parts = data?.candidates?.[0]?.content?.parts
      const text = Array.isArray(parts) ? parts.map(part => typeof part?.text === 'string' ? part.text : '').join('') : ''
      if (text.trim()) return text
      const reason = data?.promptFeedback?.blockReason || data?.candidates?.[0]?.finishReason
      if (reason) throw new Error(`Gemini 没有返回内容（${redact(reason)}）`)
      return ''
    },
  }
}

function mergeAnthropicMessages(messages) {
  const merged = []
  for (const message of messages) {
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
    const last = merged.at(-1)
    if (last && last.role === role) last.content += `\n\n${text}`
    else merged.push({ role, content: text })
  }
  return merged
}

function anthropicRequest(config, fetchImpl, redact) {
  const url = `${config.base}/messages`
  return {
    jsonFallback: false,
    async send({ messages, instruction, maxTokens, temperature, signal }) {
      // Anthropic 要求 max_tokens ≥ 1、temperature 落在 0–1；超出范围会被直接拒绝。
      // 这里做保守截断，避免把明显非法的参数原样发给接口。
      const safeMaxTokens = Math.max(1, Math.floor(maxTokens) || 1)
      const payload = { model: config.model, max_tokens: safeMaxTokens, messages: mergeAnthropicMessages(messages) }
      if (instruction) payload.system = instruction
      if (temperature !== undefined) payload.temperature = Math.min(1, Math.max(0, temperature))
      return fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': config.key,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(payload),
        signal,
        redirect: 'error',
      })
    },
    parse(data) {
      const parts = Array.isArray(data?.content) ? data.content : []
      // 只拼接文本块；thinking/tool_use 等非文本块忽略。
      const text = parts.map(part => typeof part?.text === 'string' ? part.text : '').join('')
      if (text.trim()) return text
      const reason = data?.stop_reason
      if (reason && reason !== 'end_turn') throw new Error(`Anthropic 没有返回文本（stop_reason：${redact(reason)}）`)
      return ''
    },
  }
}

async function complete(adapter, request, { retries, baseDelay, maxRetryDelayMs, redact }) {
  let useJson = request.json
  let fallbackUsed = false
  let attempt = 0
  let lastError
  while (attempt <= retries + 1) {
    if (request.signal?.aborted) throw abortError(request.signal)
    let response
    try {
      response = await adapter.send({ ...request, json: useJson })
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
      lastError = new Error(`无法连接模型接口：${redact(error.message)}`, { cause: error })
      if (attempt >= retries) break
      await delay(Math.min(backoff(baseDelay, attempt), maxRetryDelayMs), request.signal)
      attempt++
      continue
    }
    if (response.ok) {
      let data
      try {
        data = JSON.parse(await readLimited(response))
      } catch (error) {
        if (error?.name === 'BodyTooLargeError' || error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
        throw new Error('模型接口返回了无法解析的内容')
      }
      const reply = adapter.parse(data)
      if (typeof reply === 'string' && reply.trim()) return reply.trim()
      throw new Error('模型没有返回可显示的回复')
    }
    if (adapter.jsonFallback && useJson && !fallbackUsed && (response.status === 400 || response.status === 422)) {
      useJson = false
      fallbackUsed = true
      await discard(response)
      attempt++
      continue
    }
    if (!RETRYABLE.has(response.status) || attempt >= retries) {
      lastError = await httpError(response, redact)
      break
    }
    const retryAfter = retryAfterMs(response.headers.get('retry-after'))
    await discard(response)
    // 对 Retry-After 设上限，避免恶意响应把客户端挂起过久。
    await delay(Math.min(retryAfter ?? backoff(baseDelay, attempt), maxRetryDelayMs), request.signal)
    attempt++
  }
  throw lastError ?? new Error('模型请求失败')
}

/**
 * 创建模型客户端。返回值不会暴露密钥。
 * @param {Record<string, string | undefined>} env
 * @param {{ fetchImpl?: typeof fetch, retries?: number, retryBaseDelayMs?: number, maxRetryDelayMs?: number, timeoutMs?: number }} [options]
 */
export function createModelClient(env = process.env, options = {}) {
  const config = resolveConfig(env)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const retries = options.retries ?? 2
  const baseDelay = options.retryBaseDelayMs ?? 500
  const maxRetryDelayMs = options.maxRetryDelayMs ?? MAX_RETRY_DELAY_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const redact = redactor(config.key)
  const adapter = config.nativeAnthropic ? anthropicRequest(config, fetchImpl, redact)
    : config.nativeGemini ? geminiRequest(config, fetchImpl, redact)
      : openAIRequest(config, fetchImpl, redact)
  return {
    provider: config.provider,
    label: config.label,
    base: config.base,
    model: config.model,
    async chat({ messages, instruction = '', maxTokens = 900, temperature, json = false, signal } = {}) {
      const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null
      const composedSignal = signal && timeoutSignal ? AbortSignal.any([signal, timeoutSignal]) : signal ?? timeoutSignal
      return complete(adapter, { messages, instruction, maxTokens, temperature, json, signal: composedSignal }, { retries, baseDelay, maxRetryDelayMs, redact })
    },
  }
}
