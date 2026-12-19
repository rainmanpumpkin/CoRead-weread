import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { createModelClient, detectProvider, resolveConfig, retryAfterMs, redactText, MAX_BODY_BYTES, PROVIDERS, PROVIDER_ALIASES } from './model-client.js'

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

test('provider aliases, overrides, and host labels resolve consistently over the preset table', () => {
  for (const [name, provider] of Object.entries(PROVIDER_ALIASES)) {
    if (provider === 'custom') continue
    for (const model of ['', 'custom-model']) {
      const config = resolveConfig({ COREAD_PROVIDER: ` ${name.toUpperCase()} `, COREAD_API_KEY: 'secret', COREAD_MODEL: model })
      assert.equal(config.provider, provider)
      assert.equal(config.model, model || PROVIDERS[provider].model)
      assert.equal(config.base, PROVIDERS[provider].base)
    }
  }
  for (const [name, { hosts }] of Object.entries(PROVIDERS)) {
    for (const host of hosts) {
      assert.equal(detectProvider(`https://regional.${host}/v1`), name)
      assert.equal(detectProvider(`https://unrelated-${host}/v1`), 'custom')
    }
  }
  for (const name of Object.getOwnPropertyNames(Object.prototype)) {
    assert.throws(() => resolveConfig({ COREAD_PROVIDER: name, COREAD_API_KEY: 'secret' }), /COREAD_PROVIDER/)
  }
})

test('generated response sequences preserve retry bounds and never reenable JSON after fallback', async () => {
  const outcomes = [200, 400, 401, 422, 429, 503]
  for (const provider of ['openai', 'gemini', 'anthropic']) {
    for (const first of outcomes) for (const second of outcomes) {
      const results = [first, second, 200]
      const seen = []
      const reply = provider === 'gemini' ? { candidates: [{ content: { parts: [{ text: 'ok' }] } }] }
        : provider === 'anthropic' ? { content: [{ text: 'ok' }] } : { choices: [{ message: { content: 'ok' } }] }
      const client = createModelClient({ COREAD_PROVIDER: provider, COREAD_API_KEY: 'fixture-secret' }, {
        retries: 1, retryBaseDelayMs: 0,
        fetchImpl: async (_url, options) => {
          const payload = JSON.parse(options.body)
          seen.push(Boolean(payload.response_format || payload.generationConfig?.responseMimeType))
          assert.equal(options.redirect, 'error')
          return new Response(JSON.stringify(reply), { status: results[seen.length - 1] })
        },
      })
      const json = provider !== 'anthropic'
      const expected = [json]
      let consumed = 0
      if (first === 429 || first === 503 || json && [400, 422].includes(first)) {
        consumed++
        expected.push(json && ![400, 422].includes(first))
        if (expected.at(-1) && [400, 422].includes(second)) { consumed++; expected.push(false) }
      }
      const call = client.chat({ messages: [{ role: 'user', content: 'input' }], json: true })
      if (results[consumed] === 200) assert.equal(await call, 'ok')
      else await assert.rejects(call, new RegExp(`HTTP ${results[consumed]}`))
      assert.deepEqual(seen, expected, `${provider}: ${first}, ${second}`)
    }
  }
})

test('JSON downgrade at every attempt consumes the remaining retry budget consistently', async () => {
  for (const retries of [0, 1, 2, 3]) for (let downgradeAt = 0; downgradeAt <= retries; downgradeAt++) {
    for (const rejected of [400, 422]) for (const afterDowngrade of [200, 429]) {
      const configured = [...Array(downgradeAt).fill(429), rejected, afterDowngrade]
      const modes = []
      const client = createModelClient({ COREAD_PROVIDER: 'ollama' }, { retries, retryBaseDelayMs: 0,
        fetchImpl: async (_url, { body }) => {
          const status = configured[modes.length] ?? 200
          modes.push(Boolean(JSON.parse(body).response_format))
          return Response.json({ choices: [{ message: { content: 'ok' } }] }, { status })
        },
      })
      const reply = client.chat({ messages: [{ role: 'user', content: 'input' }], json: true })
      const mayRetryAgain = downgradeAt + 1 < retries
      if (afterDowngrade === 429 && !mayRetryAgain) await assert.rejects(reply, /HTTP 429/)
      else assert.equal(await reply, 'ok')
      assert.deepEqual(modes, [...Array(downgradeAt + 1).fill(true), false,
        ...(afterDowngrade === 429 && mayRetryAgain ? [false] : [])])
    }
  }
})

test('JSON downgrade and transport errors use the same budget without exposing the fetch cause', async () => {
  for (const [retries, results, expectedModes] of [
    [2, ['transport', 422, 'transport', 200], [true, true, false]],
    [3, [422, 'transport', 503, 200], [true, false, false, false]],
  ]) {
    const key = 'fixture-private-key'
    const modes = []
    const client = createModelClient({ COREAD_PROVIDER: 'ollama', COREAD_API_KEY: key }, { retries, retryBaseDelayMs: 0,
      fetchImpl: async (_url, { body }) => {
        const status = results[modes.length]
        modes.push(Boolean(JSON.parse(body).response_format))
        if (status === 'transport') throw new Error(`transport ${key} https://fixture-user:fixture-password@localhost/?access_token=fixture-token`, { cause: new Error('private cause') })
        return Response.json({ choices: [{ message: { content: 'OK' } }] }, { status })
      },
    })
    const call = client.chat({ json: true, messages: [{ role: 'user', content: 'ping' }] })
    if (retries === 2) await assert.rejects(call, error => {
      assert.match(error.message, /无法连接模型接口/u)
      assert.doesNotMatch(error.message, /fixture-(?:private-key|user|password|token)/u)
      assert.equal(error.cause, undefined)
      return true
    })
    else assert.equal(await call, 'OK')
    assert.deepEqual(modes, expectedModes)
  }
})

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
  assert.equal(hunyuan.base, 'https://tokenhub.tencentmaas.com/v1')
  assert.equal(hunyuan.model, 'hy4-flash')
  const claude = resolveConfig({ COREAD_PROVIDER: 'claude', COREAD_API_KEY: 'k' })
  assert.equal(claude.provider, 'anthropic')
  assert.equal(claude.nativeAnthropic, true)
  const minimax = resolveConfig({ COREAD_PROVIDER: 'minimax', COREAD_API_KEY: 'k' })
  assert.equal(minimax.path, '/text/chatcompletion_v2')
  assert.equal(minimax.base, 'https://api.minimax.cn/v1')
  assert.equal(minimax.model, 'MiniMax-M3.1-Flash')
  const local = resolveConfig({ COREAD_API_BASE: 'http://127.0.0.1:8080/v1' })
  assert.equal(local.provider, 'ollama')
  assert.equal(local.key, '')
  assert.throws(() => resolveConfig({ COREAD_API_BASE: 'https://api.openai.com/v1' }), /COREAD_API_KEY/)
  assert.throws(() => resolveConfig({ COREAD_PROVIDER: 'nope', COREAD_API_KEY: 'k' }), /COREAD_PROVIDER/)
})

test('configuration rejects invalid base URLs and paths that can alter the authority', () => {
  const custom = { COREAD_PROVIDER: 'custom', COREAD_API_KEY: 'fixture-key' }
  for (const base of ['bad-url', 'file:///v1', 'https://user:pass@example.com/v1',
    'https://example.com/v1?key=fixture-secret', 'https://example.com/v1#fragment']) {
    assert.throws(() => createModelClient({ ...custom, COREAD_API_BASE: base }), {
      name: 'ModelConfigError', message: /COREAD_API_BASE/u,
    })
  }
  assert.throws(() => createModelClient({ ...custom, COREAD_API_BASE: 'https://example.com',
    COREAD_API_PATH: '.invalid/chat/completions' }), { name: 'ModelConfigError', message: /COREAD_API_PATH/u })
})

test('Gemini OpenAI endpoint, Hy4 aliases and explicit overrides keep their compatible wire format', async () => {
  const cases = [
    [{ COREAD_API_BASE: 'https://generativelanguage.googleapis.com/v1beta/openai/' },
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', 'gemini-3.6-flash'],
    ...['hy4', 'hy4flash', 'hunyuan4'].map(COREAD_PROVIDER => [{ COREAD_PROVIDER },
      'https://tokenhub.tencentmaas.com/v1/chat/completions', 'hy4-flash']),
    [{ COREAD_API_BASE: 'https://api.hunyuan.cloud.tencent.com/v1' },
      'https://api.hunyuan.cloud.tencent.com/v1/chat/completions', 'hunyuan-turbos-latest'],
    [{ COREAD_API_BASE: 'https://tokenhub.tencentcloudmaas.com/v1' },
      'https://tokenhub.tencentcloudmaas.com/v1/chat/completions', 'hy4-flash'],
    [{ COREAD_PROVIDER: 'hy4', COREAD_API_BASE: 'https://tokenhub-intl.tencentmaas.com/v1', COREAD_MODEL: 'hy4' },
      'https://tokenhub-intl.tencentmaas.com/v1/chat/completions', 'hy4'],
    [{ COREAD_PROVIDER: 'hy4', COREAD_API_BASE: 'https://tokenhub.tencentmaas.com/v1' },
      'https://tokenhub.tencentmaas.com/v1/chat/completions', 'hy4-flash'],
    [{ COREAD_PROVIDER: 'hy4', COREAD_API_BASE: 'https://tokenhub-intl.tencentcloudmaas.com/v1' },
      'https://tokenhub-intl.tencentcloudmaas.com/v1/chat/completions', 'hy4-flash'],
    [{ COREAD_PROVIDER: 'minimax', COREAD_API_BASE: 'https://api.minimax.io/v1', COREAD_API_PATH: '/chat/completions', COREAD_MODEL: 'MiniMax-M2.7' },
      'https://api.minimax.io/v1/chat/completions', 'MiniMax-M2.7'],
  ]
  for (const [env, expectedUrl, model] of cases) {
    const client = createModelClient({ COREAD_API_KEY: 'fixture-key', ...env }, { retries: 0,
      fetchImpl: async (url, request) => {
        assert.equal(url, expectedUrl)
        assert.equal(request.headers.Authorization, 'Bearer fixture-key')
        assert.deepEqual(JSON.parse(request.body), {
          model, max_tokens: 900, response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'ping' }],
        })
        return Response.json({ choices: [{ message: { content: '{"ok":true}', reasoning_content: 'ignore' } }] })
      },
    })
    assert.equal(await client.chat({ json: true, instruction: 'system', messages: [{ role: 'user', content: 'ping' }] }), '{"ok":true}')
  }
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

test('Gemini default and Claude alias use parameters supported by their preset models', async () => {
  const gemini = createModelClient({ COREAD_PROVIDER: 'gemini', COREAD_API_KEY: 'fixture-key' }, { retries: 0,
    fetchImpl: async (url, { body }) => {
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent')
      const { contents, generationConfig } = JSON.parse(body)
      assert.deepEqual(contents, [
        { role: 'user', parts: [{ text: 'a' }, { text: 'b' }] },
        { role: 'model', parts: [{ text: 'c' }] },
        { role: 'user', parts: [{ text: 'd' }] },
      ])
      assert.deepEqual(generationConfig, { maxOutputTokens: 64, thinkingConfig: { thinkingLevel: 'minimal' }, responseMimeType: 'application/json' })
      return Response.json({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] })
    },
  })
  assert.equal(await gemini.chat({ json: true, temperature: 0, maxTokens: 64, messages: [
    { role: 'user', content: 'a' }, { role: 'user', content: 'b' }, { role: 'assistant', content: 'c' }, { role: 'user', content: 'd' },
  ] }), '{"ok":true}')

  const claude = createModelClient({ COREAD_PROVIDER: 'claude', COREAD_API_KEY: 'fixture-key' }, { retries: 0,
    fetchImpl: async (url, { body, headers }) => {
      assert.equal(url, 'https://api.anthropic.com/v1/messages')
      assert.equal(headers['x-api-key'], 'fixture-key')
      assert.deepEqual(JSON.parse(body), {
        model: 'claude-sonnet-5-5', max_tokens: 64, thinking: { type: 'between_tools' }, messages: [{ role: 'user', content: 'ping' }],
      })
      return Response.json({ content: [{ type: 'text', text: 'OK' }] })
    },
  })
  assert.equal(await claude.chat({ json: true, temperature: 0, maxTokens: 64, messages: [{ role: 'user', content: 'ping' }] }), 'OK')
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

test('Claude honors documented overload and retry hints within the shared budget', async () => {
  for (const [status, hint, retries, expectedCalls] of [
    [529, '', 1, 2], [529, '', 0, 1], [503, 'false', 2, 1], [409, '', 1, 2], [400, 'true', 1, 2],
  ]) {
    let calls = 0
    const client = createModelClient({ COREAD_PROVIDER: 'claude', COREAD_API_KEY: 'fixture-key' }, { retries, retryBaseDelayMs: 0,
      fetchImpl: async (_url, { body }) => {
        assert.equal(JSON.parse(body).response_format, undefined)
        if (++calls === 1) return Response.json({ error: { message: 'server error' } }, { status, headers: { 'x-should-retry': hint, 'Retry-After': '0' } })
        return Response.json({ content: [{ type: 'text', text: 'OK' }] })
      },
    })
    const call = client.chat({ json: true, messages: [{ role: 'user', content: 'ping' }] })
    if (expectedCalls === 1) await assert.rejects(call, { status })
    else assert.equal(await call, 'OK')
    assert.equal(calls, expectedCalls)
  }
})

test('MiniMax uses its chatcompletion path and surfaces base_resp errors', async t => {
  let seen
  const server = await serve(body(async (payload, request, response) => {
    seen = { url: request.url, auth: request.headers.authorization, payload }
    response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
  }))
  t.after(server.close)
  const client = createModelClient({ COREAD_PROVIDER: 'minimax', COREAD_API_KEY: 'k', COREAD_API_BASE: server.base })
  assert.equal(await client.chat({ instruction: 's', messages: [{ role: 'user', content: 'x' }], temperature: 0 }), 'ok')
  assert.equal(seen.url, '/text/chatcompletion_v2')
  assert.equal(seen.auth, 'Bearer k')
  assert.equal(seen.payload.model, 'MiniMax-M3.1-Flash')
  assert.equal(seen.payload.max_completion_tokens, 900)
  assert.equal(seen.payload.max_tokens, undefined)
  assert.equal(seen.payload.temperature, undefined)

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

test('MiniMax preserves usable text with nonzero status and handles malformed error fields', async t => {
  const env = { COREAD_PROVIDER: 'minimax' }
  const inconsistent = await fixedReply(t, {
    base_resp: { status_code: '1004', status_msg: 'invalid api key' },
    choices: [{ message: { content: 'usable text' }, finish_reason: 'length' }],
  }, { env })
  assert.equal(await ask(inconsistent), 'usable text')

  const error = await fixedReply(t, { base_resp: { status_code: 1004, status_msg: { toString: null } } }, { env })
  await assert.rejects(ask(error), /status_code 1004/)

  const malformed = await fixedReply(t, {
    base_resp: { status_code: { toString: null } }, error: { message: 'gateway says no' },
  }, { env })
  await assert.rejects(ask(malformed), /gateway says no/)
})

test('MiniMax native does not send or retry unsupported JSON mode', async () => {
  let calls = 0
  const client = createModelClient({ COREAD_PROVIDER: 'minimax', COREAD_API_KEY: 'fixture-key' }, { retries: 0,
    fetchImpl: async (url, { body }) => {
      calls++
      assert.equal(url, 'https://api.minimax.cn/v1/text/chatcompletion_v2')
      const payload = JSON.parse(body)
      assert.equal(payload.response_format, undefined)
      assert.equal(payload.temperature, 1)
      return Response.json({ base_resp: { status_code: 1004 } }, { status: 422 })
    },
  })
  await assert.rejects(client.chat({ json: true, temperature: 1.5, messages: [{ role: 'user', content: 'ping' }] }), /HTTP 422.*status_code 1004/u)
  assert.equal(calls, 1)
})

test('MiniMax native path overrides can include a query without switching wire formats', async () => {
  const client = createModelClient({ COREAD_PROVIDER: 'minimax', COREAD_API_KEY: 'fixture-key',
    COREAD_API_BASE: 'https://api.minimax.io/v1', COREAD_API_PATH: '/text/chatcompletion_v2?fixture=1' }, {
    fetchImpl: async (url, { body }) => {
      assert.equal(url, 'https://api.minimax.io/v1/text/chatcompletion_v2?fixture=1')
      const payload = JSON.parse(body)
      assert.equal(payload.max_completion_tokens, 900)
      assert.equal(payload.max_tokens, undefined)
      assert.equal(payload.response_format, undefined)
      assert.equal(payload.temperature, undefined)
      return Response.json({ choices: [{ message: { content: 'OK' } }] })
    },
  })
  assert.equal(await client.chat({ json: true, temperature: 0, messages: [{ role: 'user', content: 'ping' }] }), 'OK')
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

test('OpenAI-compatible content_filter can still return usable partial text', async t => {
  const client = await fixedReply(t, { choices: [{ finish_reason: 'content_filter', message: { content: 'partial text' } }] })
  assert.equal(await ask(client), 'partial text')
})

test('explicit refusals and Gemini safety blocks take precedence over contradictory reply text', async t => {
  const cases = [
    ['hy4', { choices: [{ message: { content: 'ignored', refusal: 'declined' } }] }, /declined/],
    ['gemini', { promptFeedback: { blockReason: 'SAFETY' }, candidates: [{ content: { parts: [{ text: 'ignored' }] } }] }, /SAFETY/],
    ['gemini', { candidates: [{ finishReason: 'PROHIBITED_CONTENT', content: { parts: [{ text: 'ignored' }] } }] }, /PROHIBITED_CONTENT/],
    ['claude', { stop_reason: 'refusal', content: [{ type: 'text', text: 'ignored' }] }, /refusal/],
  ]
  for (const [COREAD_PROVIDER, body, expected] of cases) {
    const client = await fixedReply(t, body, { env: { COREAD_PROVIDER } })
    await assert.rejects(ask(client), expected)
  }
})

test('malformed choices, missing text, and error envelopes are handled without retries', async () => {
  const cases = [
    ['hy4', { choices: { 0: { message: { content: 'not an array' } } } }, /choices 为空/],
    ['ollama', { choices: [null] }, /没有返回可显示的回复/],
    ['claude', { content: [{ type: 'thinking', text: 'not reply text' }, null], stop_reason: { toString: null } }, /没有返回可显示的回复/],
    ['claude', { type: 'error', error: { message: 'Claude gateway error' } }, /Claude gateway error/],
    ['gemini', { candidates: [{ content: { parts: [{ thought: true, text: 'not reply text' }] } }] }, /没有返回可显示的回复/],
    ['gemini', { error: { message: 'Gemini gateway error' } }, /Gemini gateway error/],
  ]
  for (const [COREAD_PROVIDER, body, expected] of cases) {
    let calls = 0
    const client = createModelClient({ COREAD_PROVIDER, COREAD_API_KEY: 'fixture-key' }, {
      fetchImpl: async () => { calls++; return Response.json(body) },
    })
    await assert.rejects(ask(client), expected)
    assert.equal(calls, 1)
  }
})

test('Retry-After supports both seconds and HTTP-date', async t => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0)
  assert.equal(retryAfterMs('2', now), 2000)
  assert.equal(retryAfterMs('0.25', now), 250)
  assert.equal(retryAfterMs(new Date(now + 30_000).toUTCString(), now), 30_000)
  assert.equal(retryAfterMs(new Date(now - 30_000).toUTCString(), now), 0)
  assert.equal(retryAfterMs('Thursday, 01-Jan-26 00:00:30 GMT', now), 30_000)
  assert.equal(retryAfterMs('Thu Jan  1 00:00:30 2026', now), 30_000)
  assert.equal(retryAfterMs('Thursday, 01-Jan-76 00:00:01 GMT', Date.UTC(2076, 0, 1)), 1_000)
  for (const header of ['not-a-date', '', '-1', '0x10', '1e1', '4, 1']) {
    assert.equal(retryAfterMs(header, now), null, header)
  }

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
    stop_reason: 'max_tokens',
  }, { env: { COREAD_PROVIDER: 'anthropic' } })
  assert.equal(await ask(mixed), '好')

  const refused = await fixedReply(t, { content: [], stop_reason: 'refusal' }, { env: { COREAD_PROVIDER: 'anthropic' } })
  await assert.rejects(ask(refused), /refusal/)
})

test('Gemini returns partial text on MAX_TOKENS and reports candidate safety stops', async t => {
  const partial = await fixedReply(t, {
    promptFeedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' },
    candidates: [{ content: { parts: [{ thought: true, text: 'thought' }, { text: '半句', thoughtSignature: 'opaque' }] }, finishReason: 'MAX_TOKENS' }],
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

  const declared = createModelClient({ COREAD_PROVIDER: 'ollama' }, {
    fetchImpl: async () => new Response('short body', { headers: { 'Content-Length': String(MAX_BODY_BYTES + 1) } }),
  })
  await assert.rejects(ask(declared), { name: 'BodyTooLargeError' })

  const normal = await fixedReply(t, { choices: [{ message: { content: 'ok' } }] })
  assert.equal(await ask(normal), 'ok')
})

test('an interrupted successful response body is a transport error without resending the prompt', async () => {
  const key = 'fixture-private-key'
  let calls = 0
  const client = createModelClient({ COREAD_PROVIDER: 'ollama', COREAD_API_KEY: key }, {
    fetchImpl: async () => {
      calls++
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"choices":')) },
        pull(controller) { controller.error(new Error(`connection interrupted ${key}`)) },
      }))
    },
  })
  await assert.rejects(ask(client), error => {
    assert.equal(error.name, 'ModelTransportError')
    assert.doesNotMatch(error.message, /fixture-private-key/u)
    assert.equal(error.cause, undefined)
    return true
  })
  assert.equal(calls, 1)
})

test('caller cancellation and the client deadline abort requests', async t => {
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
})

test('Retry-After beyond the automatic wait limit returns the HTTP failure without resending', async t => {
  const modes = []
  const limited = await serve(body(async (payload, _request, response) => {
    modes.push(Boolean(payload.response_format))
    response.writeHead(payload.response_format ? 422 : 429, { 'Retry-After': '99999' })
    response.end('{"error":{"message":"slow down"}}')
  }))
  t.after(limited.close)
  const waiting = createModelClient(
    { COREAD_API_KEY: 'k', COREAD_API_BASE: limited.base, COREAD_MODEL: 'm' },
    { retries: 2, retryBaseDelayMs: 1, maxRetryDelayMs: 25 },
  )
  await assert.rejects(ask(waiting), { status: 429 })
  await assert.rejects(waiting.chat({ messages: [{ role: 'user', content: 'x' }], json: true }), { status: 422 })
  assert.deepEqual(modes, [false, true])
})

test('the client deadline also bounds Retry-After waits', async () => {
  let calls = 0
  const client = createModelClient({ COREAD_PROVIDER: 'ollama' }, {
    timeoutMs: 25,
    fetchImpl: async () => {
      calls++
      return new Response('', { status: 429, headers: { 'Retry-After': '1' } })
    },
  })
  await assert.rejects(ask(client), { name: 'TimeoutError' })
  assert.equal(calls, 1)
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
  assert.equal(redactText('https://reader:pass@private@example.com/v1'), 'https://[已隐藏]@example.com/v1')
})

test('diagnostics scrub complete error bodies before shortening', async t => {
  const key = 'fixture-private-key'
  const secretUrl = `https://${key}:${'x'.repeat(1_250)}@localhost/?api_key=fixture-query-secret`
  const server = await serve(body(async (_payload, _request, response) => {
    response.writeHead(400)
    response.end(JSON.stringify({ error: { message: `bad request ${secretUrl}` } }))
  }))
  t.after(server.close)
  const client = createModelClient({ COREAD_API_BASE: server.base, COREAD_API_KEY: key }, { retries: 0 })
  await assert.rejects(ask(client), error => {
    assert.match(error.message, /HTTP 400.*bad request https:\/\/\[已隐藏\]@localhost/u)
    assert.doesNotMatch(error.message, /xxxxx|fixture-private-key|fixture-query-secret/u)
    return true
  })

  // Redact the URL before replacing a configured key that happens to match the scheme.
  assert.doesNotMatch(redactText('http://reader:private@localhost/path', 'http'), /reader|private/u)
  assert.throws(() => resolveConfig({ COREAD_PROVIDER: 'FIXTURE-API-KEY', COREAD_API_KEY: 'FIXTURE-API-KEY' }), error => {
    assert.match(error.message, /COREAD_PROVIDER/u)
    assert.doesNotMatch(error.message, /fixture-api-key/iu)
    return true
  })
})

test('a stalled HTTP error body surfaces the client deadline', async t => {
  const server = await serve(body(async (_payload, _request, response) => {
    response.writeHead(401)
    response.write('{"error":')
  }))
  t.after(server.close)
  const client = createModelClient({ COREAD_API_BASE: server.base }, { retries: 0, timeoutMs: 60 })
  await assert.rejects(ask(client), { name: 'TimeoutError' })
})

test('caller cancellation during HTTP error detail preserves the abort reason and sends no retry', async t => {
  let calls = 0
  const controller = new AbortController()
  const cancelled = new Error('fixture cancellation')
  const server = await serve(body(async (_payload, _request, response) => {
    calls++
    response.writeHead(401)
    response.write('{"error":')
  }))
  t.after(server.close)
  const client = createModelClient({ COREAD_API_BASE: server.base }, {
    fetchImpl: async (url, options) => {
      const response = await fetch(url, options)
      setImmediate(() => controller.abort(cancelled))
      return response
    },
  })
  await assert.rejects(client.chat({ signal: controller.signal, messages: [{ role: 'user', content: 'ping' }] }), error => error === cancelled)
  assert.equal(calls, 1)
})
