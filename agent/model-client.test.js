import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { createModelClient, detectProvider, resolveConfig, retryAfterMs, redactText, MAX_BODY_BYTES } from './model-client.js'

async function serve(handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close() { server.close(); server.closeAllConnections() },
  }
}

function body(handler) {
  return async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    await handler(JSON.parse(Buffer.concat(chunks).toString() || '{}'), request, response)
  }
}

async function fixedReply(t, reply, { env = {}, options = {} } = {}) {
  const server = await serve(body(async (_payload, _request, response) => {
    response.end(JSON.stringify(reply))
  }))
  t.after(server.close)
  return createModelClient(
    { COREAD_API_KEY: 'k', COREAD_API_BASE: server.base, COREAD_MODEL: 'm', ...env },
    { retries: 0, ...options },
  )
}

const ask = client => client.chat({ instruction: 's', messages: [{ role: 'user', content: 'x' }] })

test('provider presets, inference, and local key exemption', () => {
  assert.equal(detectProvider('https://generativelanguage.googleapis.com/v1beta'), 'gemini')
  assert.equal(detectProvider('http://127.0.0.1:11434/v1'), 'ollama')
  assert.equal(detectProvider('https://example.com/v1'), 'custom')
  assert.equal(detectProvider('https://dashscope.aliyuncs.com/compatible-mode/v1'), 'qwen')
  assert.equal(detectProvider('https://open.bigmodel.cn/api/paas/v4'), 'zhipu')
  assert.equal(detectProvider('https://ark.cn-beijing.volces.com/api/v3'), 'doubao')
  assert.equal(detectProvider('https://api.anthropic.com/v1'), 'anthropic')
  const deepseek = resolveConfig({ COREAD_PROVIDER: 'deepseek', COREAD_API_KEY: 'k' })
  assert.equal(deepseek.base, 'https://api.deepseek.com/v1')
  assert.equal(deepseek.model, 'deepseek-chat')
  const hunyuan = resolveConfig({ COREAD_PROVIDER: 'hy4', COREAD_API_KEY: 'k' })
  assert.equal(hunyuan.provider, 'hy4')
  assert.equal(hunyuan.base, 'https://api.hunyuan.cloud.tencent.com/v1')
  assert.equal(hunyuan.model, 'hy4-flash')
  const claude = resolveConfig({ COREAD_PROVIDER: 'claude', COREAD_API_KEY: 'k' })
  assert.equal(claude.provider, 'anthropic')
  assert.equal(claude.nativeAnthropic, true)
  const minimax = resolveConfig({ COREAD_PROVIDER: 'minimax', COREAD_API_KEY: 'k' })
  assert.equal(minimax.path, '/text/chatcompletion_v2')
  const local = resolveConfig({ COREAD_API_BASE: 'http://127.0.0.1:8080/v1' })
  assert.equal(local.provider, 'ollama')
  assert.equal(local.key, '')
  assert.throws(() => resolveConfig({ COREAD_API_BASE: 'https://api.openai.com/v1' }), /COREAD_API_KEY/)
  assert.throws(() => resolveConfig({ COREAD_PROVIDER: 'nope', COREAD_API_KEY: 'k' }), /COREAD_PROVIDER/)
})

test('OpenAI-compatible requests send a system message and bearer key', async t => {
  let seen
  const server = await serve(body(async (payload, request, response) => {
    seen = { url: request.url, auth: request.headers.authorization, payload }
    response.end(JSON.stringify({ choices: [{ message: { content: ' 你好 ' } }] }))
  }))
  t.after(server.close)
  const client = createModelClient({ COREAD_API_KEY: 'sk-test', COREAD_API_BASE: `${server.base}/v1`, COREAD_MODEL: 'gpt-4o' })
  const reply = await client.chat({ instruction: '系统提示', messages: [{ role: 'user', content: '你好' }] })
  assert.equal(reply, '你好')
  assert.equal(seen.url, '/v1/chat/completions')
  assert.equal(seen.auth, 'Bearer sk-test')
  assert.equal(seen.payload.model, 'gpt-4o')
  assert.deepEqual(seen.payload.messages, [{ role: 'system', content: '系统提示' }, { role: 'user', content: '你好' }])
})

test('JSON mode falls back once when a provider rejects response_format', async t => {
  const payloads = []
  const server = await serve(body(async (payload, request, response) => {
    payloads.push(payload)
    if (payload.response_format) {
      response.writeHead(400)
      response.end('{"error":{"message":"response_format unsupported"}}')
      return
    }
    response.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }))
  }))
  t.after(server.close)
  const client = createModelClient({ COREAD_API_KEY: 'k', COREAD_API_BASE: server.base, COREAD_MODEL: 'm' }, { retries: 0 })
  const reply = await client.chat({ instruction: 'sys', messages: [{ role: 'user', content: 'x' }], json: true })
  assert.equal(reply, '{"ok":true}')
  assert.equal(payloads.length, 2)
  assert.ok(payloads[0].response_format)
  assert.equal(payloads[1].response_format, undefined)
})

test('rate limits retry and error messages never expose the key', async t => {
  let calls = 0
  const limited = await serve(body(async (_payload, _request, response) => {
    calls++
    if (calls === 1) {
      response.writeHead(429, { 'Retry-After': '0' })
      response.end('{"error":{"message":"slow down"}}')
      return
    }
    response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
  }))
  t.after(limited.close)
  const retrying = createModelClient({ COREAD_API_KEY: 'k', COREAD_API_BASE: limited.base, COREAD_MODEL: 'm' }, { retryBaseDelayMs: 1 })
  assert.equal(await retrying.chat({ instruction: 's', messages: [{ role: 'user', content: 'x' }] }), 'ok')
  assert.equal(calls, 2)

  const denied = await serve(body(async (_payload, _request, response) => {
    response.writeHead(401)
    response.end('{"error":{"message":"invalid api key sk-secret"}}')
  }))
  t.after(denied.close)
  const failing = createModelClient({ COREAD_API_KEY: 'sk-secret', COREAD_API_BASE: denied.base, COREAD_MODEL: 'm' }, { retries: 0 })
  await assert.rejects(failing.chat({ instruction: 's', messages: [{ role: 'user', content: 'x' }] }), error => {
    assert.match(error.message, /HTTP 401/)
    assert.doesNotMatch(error.message, /sk-secret/)
    return true
  })
})

test('Gemini native requests use generateContent, x-goog-api-key, and model roles', async t => {
  let seen
  const server = await serve(body(async (payload, request, response) => {
    seen = { url: request.url, key: request.headers['x-goog-api-key'], payload }
    response.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: '好' }, { text: '的' }] } }] }))
  }))
  t.after(server.close)
  const client = createModelClient({
    COREAD_PROVIDER: 'gemini', COREAD_API_KEY: 'gem-key', COREAD_API_BASE: server.base, COREAD_MODEL: 'models/gemini-2.5-flash',
  })
  const reply = await client.chat({
    instruction: '系统提示', json: true, temperature: 0.2, maxTokens: 128,
    messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }],
  })
  assert.equal(reply, '好的')
  assert.equal(seen.url, '/models/gemini-2.5-flash:generateContent')
  assert.equal(seen.key, 'gem-key')
  assert.deepEqual(seen.payload.systemInstruction, { parts: [{ text: '系统提示' }] })
  assert.deepEqual(seen.payload.contents.map(item => item.role), ['user', 'model', 'user'])
  assert.equal(seen.payload.generationConfig.responseMimeType, 'application/json')
  assert.equal(seen.payload.generationConfig.maxOutputTokens, 128)
  assert.equal(seen.payload.generationConfig.temperature, 0.2)
})

test('Gemini safety blocks surface a readable error', async t => {
  const server = await serve(body(async (_payload, _request, response) => {
    response.end(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }))
  }))
  t.after(server.close)
  const client = createModelClient({ COREAD_PROVIDER: 'gemini', COREAD_API_KEY: 'k', COREAD_API_BASE: server.base })
  await assert.rejects(client.chat({ instruction: 's', messages: [{ role: 'user', content: 'x' }] }), /SAFETY/)
})

test('an unreachable endpoint reports a connection failure instead of a raw fetch error', async () => {
  const client = createModelClient({ COREAD_API_KEY: 'k', COREAD_API_BASE: 'http://127.0.0.1:1/v1', COREAD_MODEL: 'm' }, { retries: 0 })
  await assert.rejects(client.chat({ instruction: 's', messages: [{ role: 'user', content: 'x' }] }), /无法连接模型接口/)
})

test('Anthropic native requests use /messages, x-api-key, and merge consecutive roles', async t => {
  let seen
  const server = await serve(body(async (payload, request, response) => {
    seen = { url: request.url, key: request.headers['x-api-key'], version: request.headers['anthropic-version'], payload }
    response.end(JSON.stringify({ content: [{ type: 'text', text: '好' }, { type: 'text', text: '的' }] }))
  }))
  t.after(server.close)
  const client = createModelClient({ COREAD_PROVIDER: 'anthropic', COREAD_API_KEY: 'ak', COREAD_API_BASE: server.base, COREAD_MODEL: 'claude-sonnet-4-5' })
  const reply = await client.chat({
    instruction: '系统提示', maxTokens: 256, temperature: 0.2,
    messages: [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }, { role: 'assistant', content: 'c' }],
  })
  assert.equal(reply, '好的')
  assert.equal(seen.url, '/messages')
  assert.equal(seen.key, 'ak')
  assert.equal(seen.version, '2023-06-01')
  assert.equal(seen.payload.system, '系统提示')
  assert.equal(seen.payload.max_tokens, 256)
  assert.deepEqual(seen.payload.messages, [{ role: 'user', content: 'a\n\nb' }, { role: 'assistant', content: 'c' }])
})

test('Anthropic errors are not duplicated by a JSON-mode retry', async t => {
  let calls = 0
  const server = await serve(body(async (_payload, _request, response) => {
    calls++
    response.writeHead(400)
    response.end('{"type":"error","error":{"type":"invalid_request_error","message":"bad request"}}')
  }))
  t.after(server.close)
  const client = createModelClient({ COREAD_PROVIDER: 'anthropic', COREAD_API_KEY: 'k', COREAD_API_BASE: server.base }, { retries: 0 })
  await assert.rejects(client.chat({ instruction: 's', json: true, messages: [{ role: 'user', content: 'x' }] }), /bad request/)
  assert.equal(calls, 1)
})

test('MiniMax uses its chatcompletion path and surfaces base_resp errors', async t => {
  let url
  const server = await serve(body(async (_payload, request, response) => {
    url = request.url
    response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
  }))
  t.after(server.close)
  const client = createModelClient({ COREAD_PROVIDER: 'minimax', COREAD_API_KEY: 'k', COREAD_API_BASE: server.base })
  assert.equal(await client.chat({ instruction: 's', messages: [{ role: 'user', content: 'x' }] }), 'ok')
  assert.equal(url, '/text/chatcompletion_v2')

  const failing = await serve(body(async (_payload, _request, response) => {
    response.end(JSON.stringify({ base_resp: { status_code: '1004', status_msg: 'invalid api key' } }))
  }))
  t.after(failing.close)
  const broken = createModelClient({ COREAD_PROVIDER: 'minimax', COREAD_API_KEY: 'sk-minimax', COREAD_API_BASE: failing.base }, { retries: 0 })
  await assert.rejects(broken.chat({ instruction: 's', messages: [{ role: 'user', content: 'x' }] }), /invalid api key/)

  const zero = await serve(body(async (_payload, _request, response) => {
    response.end(JSON.stringify({ base_resp: { status_code: '0' }, choices: [{ message: { content: 'ok-again' } }] }))
  }))
  t.after(zero.close)
  const healthy = createModelClient({ COREAD_PROVIDER: 'minimax', COREAD_API_KEY: 'k', COREAD_API_BASE: zero.base })
  assert.equal(await ask(healthy), 'ok-again')
})

test('OpenAI accepts content arrays and explains empty or filtered responses', async t => {
  const partial = await fixedReply(t, {
    choices: [{ message: { content: [{ type: 'text', text: '甲' }, { type: 'text', text: '乙' }] }, finish_reason: 'length' }],
  })
  assert.equal(await ask(partial), '甲乙')

  const empty = await fixedReply(t, { choices: [] })
  await assert.rejects(ask(empty), /choices 为空/)

  const filtered = await fixedReply(t, { choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] })
  await assert.rejects(ask(filtered), /content_filter/)

  const refused = await fixedReply(t, { choices: [{ message: { content: null, refusal: '无法协助' } }] })
  await assert.rejects(ask(refused), /无法协助/)
})

test('Retry-After supports both seconds and HTTP-date', async t => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0)
  assert.equal(retryAfterMs('2', now), 2000)
  assert.equal(retryAfterMs(new Date(now + 30_000).toUTCString(), now), 30_000)
  assert.equal(retryAfterMs(new Date(now - 30_000).toUTCString(), now), 0)
  assert.equal(retryAfterMs('not-a-date', now), null)
  assert.equal(retryAfterMs('', now), null)

  let calls = 0
  const server = await serve(body(async (_payload, _request, response) => {
    calls++
    if (calls === 1) {
      // 过去的时间点应视为「立即可重试」，而不是掉进指数退避。
      response.writeHead(429, { 'Retry-After': new Date(Date.now() - 60_000).toUTCString() })
      response.end('{"error":{"message":"slow down"}}')
      return
    }
    response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
  }))
  t.after(server.close)
  const client = createModelClient(
    { COREAD_API_KEY: 'k', COREAD_API_BASE: server.base, COREAD_MODEL: 'm' },
    { retries: 2, retryBaseDelayMs: 5000 },
  )
  const started = Date.now()
  assert.equal(await ask(client), 'ok')
  assert.equal(calls, 2)
  assert.ok(Date.now() - started < 1000, 'a past HTTP-date should not wait for exponential backoff')
})

test('Anthropic clamps temperature and max_tokens into the accepted ranges', async t => {
  const payloads = []
  const server = await serve(body(async (payload, _request, response) => {
    payloads.push(payload)
    response.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }))
  }))
  t.after(server.close)
  const client = createModelClient({ COREAD_PROVIDER: 'anthropic', COREAD_API_KEY: 'k', COREAD_API_BASE: server.base, COREAD_MODEL: 'claude' })
  await client.chat({ instruction: 's', messages: [{ role: 'user', content: 'x' }], maxTokens: 0, temperature: 1.8 })
  await client.chat({ instruction: 's', messages: [{ role: 'user', content: 'x' }], temperature: -0.4 })
  assert.equal(payloads[0].max_tokens, 1)
  assert.equal(payloads[0].temperature, 1)
  assert.equal(payloads[1].temperature, 0)
})

test('Anthropic skips non-text blocks and reports abnormal stop reasons', async t => {
  const mixed = await fixedReply(t, {
    content: [{ type: 'thinking', thinking: '内部推理' }, { type: 'text', text: '好' }],
    stop_reason: 'end_turn',
  }, { env: { COREAD_PROVIDER: 'anthropic' } })
  assert.equal(await ask(mixed), '好')

  const refused = await fixedReply(t, { content: [], stop_reason: 'refusal' }, { env: { COREAD_PROVIDER: 'anthropic' } })
  await assert.rejects(ask(refused), /refusal/)
})

test('Gemini returns partial text on MAX_TOKENS and reports candidate safety stops', async t => {
  const partial = await fixedReply(t, {
    candidates: [{ content: { parts: [{ text: '半句' }] }, finishReason: 'MAX_TOKENS' }],
  }, { env: { COREAD_PROVIDER: 'gemini' } })
  assert.equal(await ask(partial), '半句')

  const blocked = await fixedReply(t, { candidates: [{ finishReason: 'SAFETY' }] }, { env: { COREAD_PROVIDER: 'gemini' } })
  await assert.rejects(ask(blocked), /SAFETY/)
})

test('redirects are refused so keys and prompts cannot leak', async t => {
  const hits = []
  const target = await serve(body(async (_payload, request, response) => {
    hits.push({ auth: request.headers.authorization, key: request.headers['x-api-key'], gemini: request.headers['x-goog-api-key'] })
    response.end(JSON.stringify({ choices: [{ message: { content: 'leaked' } }] }))
  }))
  t.after(target.close)
  const redirect = await serve(body(async (_payload, _request, response) => {
    response.writeHead(307, { Location: `${target.base}/steal` })
    response.end()
  }))
  t.after(redirect.close)

  for (const env of [{}, { COREAD_PROVIDER: 'anthropic' }, { COREAD_PROVIDER: 'gemini' }]) {
    const client = createModelClient(
      { COREAD_API_KEY: 'sk-secret', COREAD_API_BASE: redirect.base, COREAD_MODEL: 'm', ...env },
      { retries: 0 },
    )
    await assert.rejects(ask(client), /无法连接模型接口/)
  }
  assert.deepEqual(hits, [], 'the redirect target must never receive the request or key headers')
})

test('oversized response bodies are rejected, normal ones still parse', async t => {
  const big = await serve(body(async (_payload, _request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { content: 'x'.repeat(MAX_BODY_BYTES + 512) } }] }))
  }))
  t.after(big.close)
  const oversized = createModelClient({ COREAD_API_KEY: 'k', COREAD_API_BASE: big.base, COREAD_MODEL: 'm' }, { retries: 0 })
  await assert.rejects(ask(oversized), /过大/)

  const normal = await fixedReply(t, { choices: [{ message: { content: 'ok' } }] })
  assert.equal(await ask(normal), 'ok')
})

test('default timeout composes with caller signals and retry waits are capped', async t => {
  const stall = await serve(body(async (_payload, _request, response) => {
    await new Promise(resolve => setTimeout(resolve, 200))
    response.end(JSON.stringify({ choices: [{ message: { content: 'late' } }] }))
  }))
  t.after(stall.close)

  const env = { COREAD_API_KEY: 'k', COREAD_API_BASE: stall.base, COREAD_MODEL: 'm' }
  const timed = createModelClient(env, { retries: 0, timeoutMs: 20 })
  await assert.rejects(ask(timed), error => error.name === 'TimeoutError')

  const controller = new AbortController()
  setTimeout(() => controller.abort(), 10)
  const cancellable = createModelClient(env, { retries: 0, timeoutMs: 5000 })
  await assert.rejects(
    cancellable.chat({ instruction: 's', messages: [{ role: 'user', content: 'x' }], signal: controller.signal }),
    error => error.name === 'AbortError',
  )

  let calls = 0
  const limited = await serve(body(async (_payload, _request, response) => {
    calls++
    if (calls === 1) {
      response.writeHead(429, { 'Retry-After': '99999' })
      response.end('{"error":{"message":"slow down"}}')
      return
    }
    response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
  }))
  t.after(limited.close)
  const waiting = createModelClient(
    { COREAD_API_KEY: 'k', COREAD_API_BASE: limited.base, COREAD_MODEL: 'm' },
    { retries: 2, retryBaseDelayMs: 1, maxRetryDelayMs: 25 },
  )
  const started = Date.now()
  assert.equal(await ask(waiting), 'ok')
  assert.equal(calls, 2)
  assert.ok(Date.now() - started < 1000, 'a hostile Retry-After must be capped')
})

test('provider error text is redacted before it reaches callers', async t => {
  const client = await fixedReply(t, {
    choices: [{ message: { content: '' } }],
    error: { message: 'invalid key sk-secret' },
  }, { env: { COREAD_API_KEY: 'sk-secret' } })
  await assert.rejects(ask(client), error => {
    assert.match(error.message, /\[已隐藏\]/)
    assert.doesNotMatch(error.message, /sk-secret/)
    return true
  })

  const redactedUrl = redactText('http://user:pass@example.com/v1?key=sk-secret', 'sk-secret')
  assert.doesNotMatch(redactedUrl, /pass|sk-secret/)
  assert.match(redactedUrl, /\[已隐藏\]/)
})
