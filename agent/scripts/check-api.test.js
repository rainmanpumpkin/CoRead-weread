import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const key = 'fixture-private-model-key'
const model = 'fixture-private-model-name'
const pathMarker = 'fixture-private-endpoint-path'
const reply = 'fixture-private-provider-text'

async function probe(base, overrides = {}, preload = '', entrypoint = 'agent/scripts/check-api.js') {
  const args = preload ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`] : []
  try {
    const result = await exec(process.execPath, [...args, entrypoint], {
      env: { COREAD_PROVIDER: 'custom', COREAD_API_BASE: base, COREAD_API_KEY: key, COREAD_MODEL: model, ...overrides },
      timeout: 6_000,
    })
    return { ...result, code: 0 }
  } catch (error) {
    if (typeof error.code !== 'number') throw error
    return { stdout: error.stdout, stderr: error.stderr, code: error.code }
  }
}

async function serve(t, respond) {
  const requests = []
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push({ url: request.url, auth: request.headers.authorization, payload: JSON.parse(Buffer.concat(chunks)) })
    respond(request, response)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  return { requests, base: `http://127.0.0.1:${server.address().port}/${pathMarker}` }
}

function assertPrivate({ stdout, stderr }, ...extra) {
  for (const value of [key, model, pathMarker, reply, ...extra]) {
    assert.ok(!(stdout + stderr).includes(value), `CLI exposed ${value}`)
  }
}

test('check-api sends only the fixed probe and prints no endpoint, model, or response text', async t => {
  const { base, requests } = await serve(t, (_request, response) => {
    response.end(JSON.stringify({ choices: [{ message: { content: reply } }] }))
  })
  const result = await probe(base, { COREAD_DEBUG: '1' })
  assert.equal(result.code, 0)
  assert.match(result.stdout, /已收到可显示的测试回复/u)
  assert.equal(result.stderr, '')
  assertPrivate(result)
  assert.deepEqual(requests, [{ url: `/${pathMarker}/chat/completions`, auth: `Bearer ${key}`, payload: {
    model,
    messages: [{ role: 'system', content: '你是接口连通性检查。只回复 OK。' }, { role: 'user', content: 'ping' }],
    max_tokens: 512,
  } }])
})

test('check-api runs from a symlink entrypoint', { skip: process.platform === 'win32' }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'coread-check-api-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const entrypoint = path.join(directory, 'check-api.js')
  await symlink(path.resolve('agent/scripts/check-api.js'), entrypoint)
  const { base, requests } = await serve(t, (_request, response) => {
    response.end(JSON.stringify({ choices: [{ message: { content: reply } }] }))
  })
  const result = await probe(base, {}, '', entrypoint)
  assert.equal(result.code, 0)
  assert.match(result.stdout, /已收到可显示的测试回复/u)
  assertPrivate(result)
  assert.equal(requests.length, 1)
})

test('check-api translates provider failures into safe, actionable diagnostics', async t => {
  const cases = new Map([
    ['401', /HTTP 401.*COREAD_API_KEY/u],
    ['402', /HTTP 402.*账单/u],
    ['403', /HTTP 403.*COREAD_API_KEY/u],
    ['404', /HTTP 404.*COREAD_API_PATH/u],
    ['413', /HTTP 413.*请求过大/u],
    ['429', /HTTP 429.*额度/u],
    ['503', /HTTP 503.*暂时不可用/u],
    ['bad-json', /接口已响应.*未收到可用回复/u],
    ['provider-error', /未收到可用回复/u],
    ['filtered', /未收到可用回复/u],
    ['empty', /未收到可用回复/u],
    ['reasoning-only', /接口已响应.*未收到可用回复/u],
    ['large', /响应过大/u],
  ])
  const { base, requests } = await serve(t, (request, response) => {
    const type = request.url.split('/')[2]
    const status = Number(type)
    if (status) response.writeHead(status, { 'Retry-After': '0' })
    switch (type) {
      case 'bad-json': return response.end(`not json ${reply}`)
      case 'empty': return response.end('{"choices":[]}')
      case 'filtered': return response.end(JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: null } }] }))
      case 'reasoning-only': return response.end(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: null, reasoning_content: reply } }] }))
      case 'large':
        response.write(reply)
        return response.end('x'.repeat(1024 * 1024))
      default: return response.end(JSON.stringify({ error: { message: `${reply} ${key}` } }))
    }
  })
  await Promise.all([...cases].map(async ([type, expected]) => {
    const result = await probe(`${base}/${type}`)
    assert.equal(result.code, 1, type)
    assert.match(result.stderr, expected, type)
    assertPrivate(result)
  }))
  assert.equal(requests.filter(request => request.url.includes('/reasoning-only/')).length, 1)

  const provider = 'fixture-private-provider-value'
  const result = await probe(base, { COREAD_PROVIDER: provider })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /模型配置无效.*COREAD_PROVIDER/u)
  assertPrivate(result, provider)

  const invalidBase = base.replace('://', '://fixture-user:fixture-password@') + `?key=${key}`
  const invalid = await probe(invalidBase, {}, 'globalThis.fetch = () => process.exit(2)')
  assert.equal(invalid.code, 1)
  assert.match(invalid.stderr, /模型配置无效.*COREAD_API_BASE/u)
  assertPrivate(invalid, 'fixture-user', 'fixture-password', '127.0.0.1')
})

test('check-api identifies missing setup before attempting a request', async () => {
  const noRequest = 'globalThis.fetch = () => process.exit(2)'
  const cases = [
    [{ COREAD_PROVIDER: '', COREAD_MODEL: '', COREAD_API_KEY: '' },
      '模型配置缺少接口地址：请设置 COREAD_API_BASE，或选择带默认地址的 COREAD_PROVIDER。'],
    [{ COREAD_PROVIDER: 'custom' },
      '模型配置缺少接口地址：请设置 COREAD_API_BASE，或选择带默认地址的 COREAD_PROVIDER。'],
    [{ COREAD_PROVIDER: ' CLAUDE ', COREAD_MODEL: '', COREAD_API_KEY: '   ' },
      '模型配置缺少 COREAD_API_KEY：请为云端接口设置密钥（本地接口可省略）。'],
  ]
  for (const [env, diagnostic] of cases) {
    const result = await probe('', env, noRequest)
    assert.equal(result.code, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, `❌ ${diagnostic}\n`)
    assertPrivate(result)
  }
})

test('check-api accepts an inferred loopback provider without a key', async t => {
  const { base, requests } = await serve(t, (_request, response) => {
    response.end(JSON.stringify({ choices: [{ message: { content: reply } }] }))
  })
  const result = await probe(base, { COREAD_PROVIDER: '', COREAD_API_KEY: '' })
  assert.equal(result.code, 0)
  assert.match(result.stdout, /已收到可显示的测试回复/u)
  assert.equal(result.stderr, '')
  assertPrivate(result)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].auth, undefined)
})

test('check-api distinguishes a connection failure from an unusable reply', async () => {
  const result = await probe('http://127.0.0.1:1', {}, `
    globalThis.fetch = async () => { throw new TypeError(${JSON.stringify(reply)}) }
  `)
  assert.equal(result.code, 1)
  assert.match(result.stderr, /无法连接模型接口/u)
  assert.doesNotMatch(result.stderr, /未收到可用回复/u)
  assertPrivate(result)
})

test('check-api describes documented MiniMax body errors without exposing response details', async t => {
  const { base, requests } = await serve(t, (request, response) => {
    const code = request.url.split('/')[2]
    response.end(JSON.stringify({ base_resp: { status_code: code, status_msg: reply } }))
  })
  const cases = [['1002', /MiniMax 限流/u], ['1004', /MiniMax 鉴权失败/u], ['1008', /MiniMax 账户余额不足/u]]
  for (const [code, expected] of cases) {
    const result = await probe(`${base}/${code}`, { COREAD_PROVIDER: 'minimax' })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /接口已响应.*未收到可用回复/u)
    assert.match(result.stderr, expected)
    assert.doesNotMatch(result.stderr, /HTTP [45]\d\d/u)
    assertPrivate(result)
  }
  assert.equal(requests.length, cases.length)
})

test('check-api applies its deadline to response headers and body', async t => {
  const { base, requests } = await serve(t, (request, response) => {
    if (request.url !== `/${pathMarker}/headers/chat/completions`) {
      response.writeHead(request.url.includes('/error-body/') ? 401 : 200, { 'Content-Type': 'application/json' })
      response.write(`{"prefix":"${reply}`)
    }
  })
  const preload = `
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    AbortSignal.timeout = ms => timeout(ms === 60_000 ? 400 : ms)
  `
  for (const type of ['headers', 'body', 'error-body']) {
    const result = await probe(`${base}/${type}`, {}, preload)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /模型请求超时/u)
    assertPrivate(result)
  }
  assert.equal(requests.length, 3)
})
