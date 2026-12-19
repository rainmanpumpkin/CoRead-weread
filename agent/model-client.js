// Ordinary presets infer the provider from their base host. Explicit-only
// presets pass an empty host list, and presets with mirrors list them here.
function preset(label, base, model, hosts = [new URL(base).hostname], path) {
  return { label, base, model, hosts, ...(path ? { path } : {}) }
}

export const PROVIDERS = {
  openai: preset('OpenAI', 'https://api.openai.com/v1', 'gpt-4o'),
  anthropic: preset('Anthropic Claude', 'https://api.anthropic.com/v1', 'claude-sonnet-5-5'),
  gemini: preset('Google Gemini', 'https://generativelanguage.googleapis.com/v1beta', 'gemini-3.6-flash'),
  deepseek: preset('DeepSeek', 'https://api.deepseek.com/v1', 'deepseek-chat'),
  moonshot: preset('Moonshot / Kimi', 'https://api.moonshot.cn/v1', 'moonshot-v1-8k', ['api.moonshot.cn', 'api.moonshot.ai']),
  qwen: preset('阿里云百炼 / 通义千问', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-plus', ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com']),
  zhipu: preset('智谱 GLM', 'https://open.bigmodel.cn/api/paas/v4', 'glm-4-plus', ['open.bigmodel.cn', 'api.z.ai']),
  minimax: preset('MiniMax', 'https://api.minimax.cn/v1', 'MiniMax-M3.1-Flash', ['api.minimax.cn', 'api.minimax.chat', 'api.minimaxi.com', 'api.minimax.io'], '/text/chatcompletion_v2'),
  doubao: preset('火山方舟 / 豆包', 'https://ark.cn-beijing.volces.com/api/v3', 'doubao-pro-32k'),
  hunyuan: preset('腾讯混元', 'https://api.hunyuan.cloud.tencent.com/v1', 'hunyuan-turbos-latest'),
  hy4: preset('腾讯混元 Hy4', 'https://tokenhub.tencentmaas.com/v1', 'hy4-flash', [
    'tokenhub.tencentmaas.com', 'tokenhub-intl.tencentmaas.com', 'tokenhub.tencentmaas.cn', 'tokenhub-intl.tencentmaas.cn',
    'tokenhub.tencentcloudmaas.com', 'tokenhub-intl.tencentcloudmaas.com', 'tokenhub-us.tencentcloudmaas.com',
    'tokenhub.tencentcloudmaas.tech', 'tokenhub-intl.tencentcloudmaas.tech', 'tokenhub-us.tencentcloudmaas.tech',
  ]),
  baidu: preset('百度千帆 / 文心', 'https://qianfan.baidubce.com/v2', 'ernie-4.0-8k'),
  stepfun: preset('阶跃星辰', 'https://api.stepfun.com/v1', 'step-2-16k'),
  yi: preset('零一万物 Yi', 'https://api.lingyiwanwu.com/v1', 'yi-large'),
  groq: preset('Groq', 'https://api.groq.com/openai/v1', 'llama-3.3-70b-versatile'),
  mistral: preset('Mistral', 'https://api.mistral.ai/v1', 'mistral-large-latest'),
  xai: preset('xAI Grok', 'https://api.x.ai/v1', 'grok-4.7'),
  openrouter: preset('OpenRouter', 'https://openrouter.ai/api/v1', 'openai/gpt-4o'),
  mimo: preset('Mimo（小米）', 'https://api.xiaomimimo.com/v1', 'mimo-v2.5-pro'),
  ollama: preset('Ollama / 本地 OpenAI 兼容接口', 'http://127.0.0.1:11434/v1', 'qwen2.5:7b-instruct', []),
  custom: preset('自定义（OpenAI 兼容）', '', 'gpt-4o', []),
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

export class ModelTransportError extends Error {
  name = 'ModelTransportError'
}

export class ModelReplyError extends Error {
  name = 'ModelReplyError'

  constructor(message, miniMaxCode) {
    super(message)
    this.miniMaxCode = miniMaxCode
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
  return Object.hasOwn(PROVIDER_ALIASES, key) ? PROVIDER_ALIASES[key] : Object.hasOwn(PROVIDERS, key) ? key : ''
}

export function detectProvider(base, explicit) {
  if (trimmed(explicit)) return normalizeProvider(explicit) || 'custom'
  const host = hostOf(base)
  if (!host) return 'custom'
  if (isLocalBase(base)) return 'ollama'
  for (const [name, preset] of Object.entries(PROVIDERS)) {
    if (preset.hosts?.some(candidate => host === candidate || host.endsWith(`.${candidate}`))) return name
  }
  return 'custom'
}

export function resolveConfig(env = {}) {
  const explicitBase = trimmed(env.COREAD_API_BASE).replace(/\/+$/, '')
  const named = trimmed(env.COREAD_PROVIDER).toLowerCase()
  if (named && !normalizeProvider(named)) {
    const detail = diagnosticDetail(env.COREAD_PROVIDER, env.COREAD_API_KEY)
    throw new ModelConfigError(`未知的 COREAD_PROVIDER：${detail}。可选：${Object.keys(PROVIDERS).join('、')}`)
  }
  const provider = detectProvider(explicitBase, named)
  const preset = PROVIDERS[provider]
  const base = explicitBase || preset.base
  if (!base) throw new ModelConfigError('请设置 COREAD_API_BASE，例如 https://api.openai.com/v1')
  const url = URL.parse(base)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/u.test(base)) {
    throw new ModelConfigError('COREAD_API_BASE 必须是无登录信息、查询参数或片段的 HTTP(S) 接口地址')
  }
  const nativeGemini = provider === 'gemini' && !/\/openai$/i.test(base)
  const nativeAnthropic = provider === 'anthropic'
  const path = trimmed(env.COREAD_API_PATH) || preset.path || DEFAULT_PATH
  if (!nativeGemini && !nativeAnthropic && !path.startsWith('/')) {
    throw new ModelConfigError('COREAD_API_PATH 必须以 / 开头，例如 /chat/completions')
  }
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
    path,
    key,
    organization: trimmed(env.COREAD_ORG_ID),
    project: trimmed(env.COREAD_PROJECT_ID),
    nativeGemini,
    nativeAnthropic,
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
  const text = String(value ?? '')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/giu, '$1[已隐藏]@')
    .replace(/([?&](?:key|api_key|api-key|access_token)=)[^&\s]*/giu, '$1[已隐藏]')
  return scrub(text, key)
}

function diagnosticDetail(value, key) {
  return redactText(value, key).replace(/\s+/gu, ' ').trim().slice(0, 300)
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
 * 解析 Retry-After：支持秒数（包括兼容服务使用的小数）与 HTTP-date。
 * 返回 null 表示头缺失或无法解析，调用方改用指数退避。
 */
export function retryAfterMs(value, now = Date.now()) {
  const header = typeof value === 'string' ? value.trim() : ''
  if (/^\d+(?:\.\d+)?$/u.test(header)) return Number(header) * 1000
  let date = header
  // HTTP-date also accepts the two legacy layouts. The asctime form omits GMT.
  const rfc850 = /^\w{6,9}, (\d{2}-[A-Z]{3}-)(\d{2})( \d{2}:\d{2}:\d{2} GMT)$/iu.exec(header)
  if (rfc850) {
    const cutoff = new Date(now)
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() + 50)
    const century = Math.floor(cutoff.getUTCFullYear() / 100) * 100
    let year = century + Number(rfc850[2])
    if (Date.parse(`${rfc850[1]}${year}${rfc850[3]}`) > cutoff.getTime()) year -= 100
    date = `${rfc850[1]}${year}${rfc850[3]}`
  } else if (/^[A-Z]{3} [A-Z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/iu.test(header)) {
    date += ' GMT'
  } else if (!/^[A-Z]{3}, \d{2} [A-Z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/iu.test(header)) {
    return null
  }
  const at = Date.parse(date)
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
    const text = await readLimited(response)
    try {
      const parsed = JSON.parse(text)
      const message = providerError(parsed) || trimmed(parsed?.message) || trimmed(parsed?.msg)
      if (message) return message
    } catch { /* 非 JSON 错误体 */ }
    return text
  } catch { return '' }
}

async function httpError(response, redact, signal) {
  const text = await detailOf(response)
  if (signal?.aborted) throw abortError(signal)
  const detail = redact(text)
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

const joinTextParts = parts => Array.isArray(parts)
  ? parts.map(part => typeof part?.text === 'string' ? part.text : '').join('') : ''

function miniMaxStatus(data) {
  const rawCode = data?.base_resp?.status_code
  const code = typeof rawCode === 'string' && /^-?\d+$/u.test(rawCode.trim()) ? Number(rawCode) : rawCode
  return Number.isInteger(code) ? code : undefined
}

function providerError(data) {
  const code = miniMaxStatus(data)
  if (code) return trimmed(data.base_resp.status_msg) || `status_code ${code}`
  return trimmed(data?.error?.message) || trimmed(data?.error)
}

export const modelName = config => config.nativeGemini ? config.model.replace(/^models\//u, '') : config.model

export function modelEndpoint(config) {
  if (config.nativeGemini) return `${config.base}/models/${encodeURIComponent(modelName(config))}:generateContent`
  if (config.nativeAnthropic) return `${config.base}/messages`
  return `${config.base}${config.path}`
}

function openAIRequest(config, post, redact) {
  const url = modelEndpoint(config)
  const miniMax = config.provider === 'minimax'
  const nativeMiniMax = miniMax && url.split(/[?#]/u, 1)[0].endsWith('/text/chatcompletion_v2')
  const headers = {}
  if (config.key) headers.Authorization = `Bearer ${config.key}`
  if (config.organization) headers['OpenAI-Organization'] = config.organization
  if (config.project) headers['OpenAI-Project'] = config.project
  return {
    // MiniMax's native API only documents json_schema for MiniMax-Text-01.
    jsonFallback: !nativeMiniMax,
    async send({ messages, instruction, maxTokens, temperature, json, signal }) {
      const payload = { model: config.model, messages: [{ role: 'system', content: instruction }, ...messages] }
      payload[nativeMiniMax ? 'max_completion_tokens' : 'max_tokens'] = maxTokens
      // MiniMax's native text API requires temperature in (0, 1].
      if (nativeMiniMax) {
        if (temperature > 0) payload.temperature = Math.min(1, temperature)
      } else if (temperature !== undefined) {
        payload.temperature = temperature
      }
      if (json && !nativeMiniMax) payload.response_format = { type: 'json_object' }
      return post(url, headers, payload, signal)
    },
    parse(data) {
      const choices = Array.isArray(data?.choices) ? data.choices : []
      const choice = choices[0]
      const refusal = trimmed(choice?.message?.refusal)
      if (refusal) throw new ModelReplyError(`模型拒绝回答：${redact(refusal)}`)
      const content = choice?.message?.content
      const text = typeof content === 'string' ? content : joinTextParts(content)
      // OpenAI-compatible services can return partial text on length or content_filter.
      // MiniMax can also return usable text with a nonzero base_resp.
      if (text.trim()) return text
      const message = providerError(data)
      if (message) throw new ModelReplyError(`模型接口返回错误：${redact(message)}`, miniMax ? miniMaxStatus(data) : undefined)
      if (choice?.finish_reason === 'content_filter') throw new ModelReplyError('模型因内容安全策略未返回内容（content_filter）')
      if (!choices.length) throw new ModelReplyError('模型接口没有返回候选结果（choices 为空）')
      return ''
    },
  }
}

function nativeTurns(messages, assistantRole) {
  const contents = []
  for (const message of messages) {
    const role = message.role === 'assistant' ? assistantRole : 'user'
    const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
    const last = contents.at(-1)
    if (last && last.role === role) last.texts.push(text)
    else contents.push({ role, texts: [text] })
  }
  return contents
}

function geminiRequest(config, post, redact) {
  const model = modelName(config)
  const url = modelEndpoint(config)
  return {
    jsonFallback: true,
    async send({ messages, instruction, maxTokens, temperature, json, signal }) {
      const generationConfig = { maxOutputTokens: maxTokens }
      // Gemini 3.6 Flash ignores sampling parameters; minimal thinking leaves room for short replies.
      if (model === 'gemini-3.6-flash') generationConfig.thinkingConfig = { thinkingLevel: 'minimal' }
      else if (temperature !== undefined) generationConfig.temperature = temperature
      if (json) generationConfig.responseMimeType = 'application/json'
      const contents = nativeTurns(messages, 'model').map(({ role, texts }) => ({ role, parts: texts.map(text => ({ text })) }))
      const payload = { contents, generationConfig }
      if (instruction) payload.systemInstruction = { parts: [{ text: instruction }] }
      return post(url, { 'x-goog-api-key': config.key }, payload, signal)
    },
    parse(data) {
      const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : undefined
      const block = trimmed(data?.promptFeedback?.blockReason)
      if (block && block !== 'BLOCK_REASON_UNSPECIFIED') throw new ModelReplyError(`Gemini 没有返回内容（${redact(block)}）`)
      const reason = trimmed(candidate?.finishReason)
      if (['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'RECITATION', 'SPII'].includes(reason)) {
        throw new ModelReplyError(`Gemini 没有返回内容（${redact(reason)}）`)
      }
      const parts = candidate?.content?.parts
      const text = joinTextParts(Array.isArray(parts) ? parts.filter(part => part?.thought !== true) : parts)
      if (text.trim()) return text
      if (reason) throw new ModelReplyError(`Gemini 没有返回内容（${redact(reason)}）`)
      return ''
    },
  }
}

function anthropicRequest(config, post, redact) {
  const url = modelEndpoint(config)
  return {
    jsonFallback: false,
    shouldRetry(response) {
      const hint = response.headers.get('x-should-retry')
      if (hint === 'true' || hint === 'false') return hint === 'true'
      return response.status === 409 || response.status === 529 || RETRYABLE.has(response.status)
    },
    async send({ messages, instruction, maxTokens, temperature, signal }) {
      const turns = nativeTurns(messages, 'assistant').map(({ role, texts }) => ({ role,
        content: texts.length === 1 ? texts[0] : texts.map(String).join('\n\n'),
      }))
      const payload = { model: config.model, max_tokens: Math.max(1, Math.floor(maxTokens) || 1), messages: turns }
      if (instruction) payload.system = instruction
      // Sonnet 5.5 rejects sampling parameters; between_tools turns off up-front thinking.
      if (config.model === 'claude-sonnet-5-5') payload.thinking = { type: 'between_tools' }
      else if (temperature !== undefined) payload.temperature = Math.min(1, Math.max(0, temperature))
      return post(url, { 'x-api-key': config.key, 'anthropic-version': '2023-06-01' }, payload, signal)
    },
    parse(data) {
      const reason = trimmed(data?.stop_reason)
      if (reason === 'refusal') throw new ModelReplyError('Anthropic 没有返回文本（stop_reason：refusal）')
      const blocks = data?.content
      const text = joinTextParts(Array.isArray(blocks) ? blocks.filter(block => block?.type == null || block.type === 'text') : blocks)
      if (text.trim()) return text
      if (reason && reason !== 'end_turn') throw new ModelReplyError(`Anthropic 没有返回文本（stop_reason：${redact(reason)}）`)
      return ''
    },
  }
}

async function complete(adapter, request, { retries, baseDelay, maxRetryDelayMs, redact }) {
  let useJson = request.json
  for (let attempt = 0; attempt <= retries + 1; attempt++) {
    if (request.signal?.aborted) throw abortError(request.signal)
    let response
    try {
      response = await adapter.send({ ...request, json: useJson })
    } catch (error) {
      if (request.signal?.aborted) throw abortError(request.signal)
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
      if (attempt >= retries) throw new ModelTransportError(`无法连接模型接口：${redact(trimmed(error?.message))}`)
      await delay(Math.min(baseDelay * 2 ** attempt, maxRetryDelayMs), request.signal)
      continue
    }
    if (response.ok) {
      let body
      try {
        body = await readLimited(response)
      } catch (error) {
        if (request.signal?.aborted) throw abortError(request.signal)
        if (error?.name === 'BodyTooLargeError' || error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
        // The provider may have completed generation before the connection dropped.
        throw new ModelTransportError('模型接口响应中断，未能接收完整回复')
      }
      if (request.signal?.aborted) throw abortError(request.signal)
      let data
      try { data = JSON.parse(body) } catch { throw new ModelReplyError('模型接口返回了无法解析的内容') }
      const reply = adapter.parse(data)
      if (typeof reply === 'string' && reply.trim()) return reply.trim()
      const message = providerError(data)
      if (message) throw new ModelReplyError(`模型接口返回错误：${redact(message)}`)
      throw new ModelReplyError('模型没有返回可显示的回复')
    }
    const downgrade = adapter.jsonFallback && useJson && (response.status === 400 || response.status === 422)
    if (!downgrade) {
      const retryable = adapter.shouldRetry?.(response) ?? RETRYABLE.has(response.status)
      if (!retryable || attempt >= retries) throw await httpError(response, redact, request.signal)
    }
    const retryAfter = retryAfterMs(response.headers.get('retry-after'))
    // Stop automatic retries if the server requires more waiting than we allow.
    if (retryAfter !== null && retryAfter > maxRetryDelayMs) throw await httpError(response, redact, request.signal)
    await discard(response)
    if (downgrade) useJson = false
    if (!downgrade || retryAfter > 0) {
      await delay(retryAfter ?? Math.min(baseDelay * 2 ** attempt, maxRetryDelayMs), request.signal)
    }
  }
  throw new Error('模型请求失败')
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
  const redact = value => diagnosticDetail(value, config.key)
  const post = (url, headers, body, signal) => fetchImpl(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body), signal, redirect: 'error',
  })
  const makeAdapter = config.nativeAnthropic ? anthropicRequest : config.nativeGemini ? geminiRequest : openAIRequest
  const adapter = makeAdapter(config, post, redact)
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
