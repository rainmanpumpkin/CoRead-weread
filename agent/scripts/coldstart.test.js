import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { modelRoute } from '../model-settings.js'
import { resolveConfig } from '../model-client.js'

const exec = promisify(execFile)
const gatewayKey = 'fixture-private-weread-key'
const modelKey = 'fixture-private-model-key'
const title = 'fixture-private-reading-title'
const highlight = 'fixture-private-highlight'
const detail = `fixture-private-upstream-detail ${gatewayKey} ${modelKey} ${title} ${highlight}`
const draft = 'fixture-private-profile-output'
const gatewayMethods = ['/shelf/sync', '/user/notebooks', '/book/bookmarklist']

async function fixture(t, gateway, modelFailure = false) {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-coldstart-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(path.join(dir, 'agent', 'scripts'), { recursive: true })
  await mkdir(path.join(dir, 'shared'))
  for (const file of ['agent/model-client.js', 'agent/model-settings.js', 'agent/package.json', 'agent/scripts/check-api.js',
    'agent/scripts/coldstart.js', 'shared/data.js']) {
    await copyFile(file, path.join(dir, file))
  }
  const gatewayCalls = []
  const modelCalls = []
  let redirects = 0
  const server = http.createServer(async (request, response) => {
    if (request.url === '/redirect-target') {
      redirects++
      response.end()
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const payload = JSON.parse(Buffer.concat(chunks))
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/gateway') {
      gatewayCalls.push({ auth: request.headers.authorization, payload })
      if (gateway(payload, response)) return
      const books = [{ bookId: 'fixture-book', title, noteCount: 2, reviewCount: 0 }]
      const result = payload.api_name === '/book/bookmarklist' ? { updated: [{ markText: highlight }] } : { books }
      response.end(JSON.stringify(result))
    } else {
      modelCalls.push({ auth: request.headers.authorization, payload })
        if (modelFailure) {
          response.writeHead(modelFailure, { 'Retry-After': '60' })
        response.end(JSON.stringify({ error: { message: detail } }))
        return
      }
      response.end(JSON.stringify({ choices: [{ message: { content: draft } }] }))
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const modelEnv = { COREAD_PROVIDER: 'custom', COREAD_API_BASE: `${base}/v1`, COREAD_API_KEY: modelKey }
  const inbox = path.join(dir, 'receiver', 'inbox')
  await mkdir(inbox, { recursive: true })
  return {
    profile: path.join(dir, 'agent', 'profile.md'), gatewayCalls, modelCalls, redirects: () => redirects,
    async run({ shortDeadline = false, env = {}, approved = true, saved } = {}) {
      if (saved) await writeFile(path.join(inbox, 'model-settings.json'), JSON.stringify({ revision: 'saved', env: { ...modelEnv, ...saved } }))
      if (approved) await writeFile(path.join(inbox, 'model-route.json'), JSON.stringify({ route: modelRoute(resolveConfig({ ...modelEnv, ...saved })).id }))
      const setup = `
        const fetchUrl = globalThis.fetch
        globalThis.fetch = (url, request) => {
          if (url === 'https://i.weread.qq.com/api/agent/gateway') {
            if (request.redirect !== 'error' || !request.signal) process.exit(2)
            return fetchUrl('${base}/gateway', request)
          }
          if (url === '${base}/v1/chat/completions') return fetchUrl(url, request)
          process.exit(2)
        }
        if (${shortDeadline}) {
          const timeout = AbortSignal.timeout.bind(AbortSignal)
          AbortSignal.timeout = ms => timeout(ms === 20_000 ? 400 : ms)
        }
      `
      try {
        const result = await exec(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(setup)}`, 'agent/scripts/coldstart.js'], {
          cwd: dir, timeout: 6_000,
          env: { WEREAD_API_KEY: gatewayKey, ...modelEnv, ...env },
        })
        return { ...result, code: 0 }
      } catch (error) {
        if (typeof error.code !== 'number') throw error
        return { stdout: error.stdout, stderr: error.stderr, code: error.code }
      }
    },
  }
}

function assertPrivate({ stdout, stderr }) {
  for (const value of [gatewayKey, modelKey, title, highlight, detail, draft]) {
    assert.ok(!(stdout + stderr).includes(value), `CLI exposed ${value}`)
  }
}

test('coldstart imports through the configured model and keeps private content in the profile and request', async t => {
  const setup = await fixture(t, () => false)
  await writeFile(setup.profile, 'old-fixture-profile')
  if (process.platform !== 'win32') await chmod(setup.profile, 0o644)
  const result = await setup.run()
  assert.equal(result.code, 0)
  assert.match(result.stdout, /阅读画像已保存到 agent\/profile\.md/u)
  assert.equal(result.stderr, '')
  assertPrivate(result)
  assert.deepEqual(setup.gatewayCalls.map(call => call.payload.api_name), gatewayMethods)
  assert.ok(setup.gatewayCalls.every(call => call.auth === `Bearer ${gatewayKey}` && call.payload.skill_version === '1.0.6'))
  assert.equal(setup.modelCalls[0].auth, `Bearer ${modelKey}`)
  const prompt = setup.modelCalls[0].payload.messages.at(-1).content
  assert.ok(prompt.includes(title) && prompt.includes(highlight))
  assert.ok(!prompt.includes(gatewayKey))
  const profile = await readFile(setup.profile, 'utf8')
  assert.match(profile, new RegExp(draft))
  assert.doesNotMatch(profile, /old-fixture-profile/u)
  if (process.platform !== 'win32') assert.equal((await stat(setup.profile)).mode & 0o777, 0o600)
})

test('coldstart uses the saved route and checks approval before fetching any samples', async t => {
  const setup = await fixture(t, () => false)
  const saved = { COREAD_MODEL: 'approved-model', COREAD_API_KEY: 'saved-fixture-key' }
  const env = { COREAD_MODEL: 'old-model', COREAD_API_BASE: 'http://127.0.0.1:0/old' }
  const paused = await setup.run({ saved, env, approved: false })
  assert.equal(paused.code, 1)
  assert.match(paused.stderr, /模型设置未确认/u)
  assert.deepEqual([setup.gatewayCalls, setup.modelCalls], [[], []])

  const result = await setup.run({ saved, env })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /approved-model.*\/v1\/chat\/completions[\s\S]*拉取微信读书书架/u)
  assert.equal(setup.modelCalls[0].payload.model, 'approved-model')
  assert.equal(setup.modelCalls[0].auth, 'Bearer saved-fixture-key')
  assert.doesNotMatch(result.stdout + result.stderr, /saved-fixture-key/u)
})

test('coldstart refuses redirects on all gateway methods without forwarding the request', async t => {
  for (const endpoint of gatewayMethods) await t.test(endpoint, async sub => {
    const setup = await fixture(sub, (payload, response) => {
      if (payload.api_name !== endpoint) return false
      response.writeHead(307, { Location: '/redirect-target' })
      response.end(detail)
      return true
    })
    const result = await setup.run()
    const optional = endpoint === '/book/bookmarklist'
    assert.equal(result.code, optional ? 0 : 1)
    assert.match(result.stderr, /无法连接微信读书接口/u)
    assertPrivate(result)
    assert.equal(setup.gatewayCalls.at(-1).payload.api_name, endpoint)
    assert.equal(setup.redirects(), 0)
    assert.equal(setup.modelCalls.length, optional ? 1 : 0)
    if (optional) assert.match(result.stderr, /部分划线样本未能读取/u)
  })
})

test('coldstart classifies gateway failures without sending shelf data to the model', async t => {
  const cases = [
    [401, /HTTP 401.*WEREAD_API_KEY/u], [403, /HTTP 403.*WEREAD_API_KEY/u],
    [429, /HTTP 429.*稍后/u], [503, /HTTP 503.*暂时不可用/u],
    [426, /要求升级/u], ['api-error', /接口拒绝了请求/u], ['bad-json', /未返回可用数据/u],
    ['shape', /未返回可用数据/u], ['declared-size', /响应过大/u], ['stream-size', /响应过大/u],
    ['headers-timeout', /请求超时/u], ['body-timeout', /请求超时/u],
  ]
  for (const [type, expected] of cases) await t.test(String(type), async sub => {
    const setup = await fixture(sub, (_payload, response) => {
      const limit = 8 * 1024 * 1024
      if (Number.isInteger(type)) {
        response.writeHead(type)
        response.end(JSON.stringify({ upgrade_info: { message: detail } }))
        return true
      }
      switch (type) {
        case 'api-error': response.end(JSON.stringify({ errcode: 1001, errmsg: detail, upgrade_info: { message: detail } })); break
        case 'bad-json': response.end(`not json ${detail}`); break
        case 'shape': response.end(JSON.stringify({ books: [null] })); break
        case 'declared-size': response.writeHead(200, { 'Content-Length': limit + 1 }); response.end(detail); break
        case 'stream-size': response.write(detail); response.end('x'.repeat(limit)); break
        case 'body-timeout': response.write(`{"prefix":"${detail}`); break
        case 'headers-timeout': break
      }
      return true
    })
    const result = await setup.run({ shortDeadline: String(type).endsWith('-timeout') })
    assert.equal(result.code, 1)
    assert.match(result.stderr, expected)
    assertPrivate(result)
    assert.equal(setup.gatewayCalls.length, 1)
    assert.equal(setup.modelCalls.length, 0)
    await assert.rejects(stat(setup.profile), { code: 'ENOENT' })
  })
})

test('coldstart stops when notebook pagination does not advance', async t => {
  const cases = [
    ['empty page', []],
    ['repeat cursor', ['fixture-private-cursor', 'fixture-private-cursor']],
    ['repeat cursor with a changed type', [12345, '12345']],
  ]
  for (const [name, cursors] of cases) await t.test(name, async sub => {
    const setup = await fixture(sub, ({ api_name, lastSort }, response) => {
      if (api_name !== '/user/notebooks') return false
      const sort = lastSort === undefined ? cursors[0] : cursors[1]
      const books = sort === undefined ? [] : [{ bookId: 'fixture-book', sort }]
      response.end(JSON.stringify({ books, hasMore: true }))
      return true
    })
    const result = await setup.run()
    assert.equal(result.code, 1)
    assert.match(result.stderr, /未能继续拉取笔记本/u)
    assert.doesNotMatch(result.stderr, /fixture-private-cursor/u)
    assertPrivate(result)
    assert.equal(setup.gatewayCalls.length, cursors.length ? 3 : 2)
    assert.equal(setup.modelCalls.length, 0)
  })
})

test('coldstart keeps usable data with upgrade notices and stops on string zero hasMore', async t => {
  const setup = await fixture(t, ({ api_name, lastSort }, response) => {
    const advisory = { errcode: '0', upgrade_info: { message: detail } }
    if (api_name === '/shelf/sync') {
      response.end(JSON.stringify({ ...advisory, books: [{ bookId: 'fixture-book', title }] }))
    } else if (api_name === '/user/notebooks') {
      const page = lastSort === undefined
        ? { hasMore: 1, books: [{ bookId: 'fixture-book', sort: 12345, noteCount: 1, reviewCount: 0 }] }
        : { hasMore: '0', books: [] }
      response.end(JSON.stringify({ ...advisory, ...page }))
    } else {
      response.end(JSON.stringify({ ...advisory, updated: [{ markText: highlight }] }))
    }
    return true
  })
  const result = await setup.run()
  assert.equal(result.code, 0)
  assert.equal(result.stderr.match(/提示可升级/gu)?.length, 1)
  assertPrivate(result)
  assert.deepEqual(setup.gatewayCalls.map(({ payload }) => [payload.api_name, payload.lastSort]), [
    ['/shelf/sync', undefined], ['/user/notebooks', undefined], ['/user/notebooks', 12345], ['/book/bookmarklist', undefined],
  ])
  assert.equal(setup.modelCalls.length, 1)
  const prompt = setup.modelCalls[0].payload.messages.at(-1).content
  assert.ok(prompt.includes(title) && prompt.includes(highlight))
  assert.ok(!prompt.includes(detail))
})

test('coldstart fails HTTP 426 while fetching optional highlights', async t => {
  const setup = await fixture(t, ({ api_name }, response) => {
    if (api_name !== '/book/bookmarklist') return false
    response.writeHead(426)
    response.end(JSON.stringify({ upgrade_info: { message: detail } }))
    return true
  })
  const result = await setup.run()
  assert.equal(result.code, 1)
  assert.match(result.stderr, /要求升级/u)
  assertPrivate(result)
  assert.equal(setup.modelCalls.length, 0)
})

test('coldstart stops optional highlight requests at the first HTTP 429 and uses earlier samples', async t => {
  const setup = await fixture(t, ({ api_name, bookId }, response) => {
    if (api_name === '/user/notebooks') {
      const books = ['first', 'second', 'third'].map((id, index) => ({ bookId: id, noteCount: 10 - index, reviewCount: 0 }))
      response.end(JSON.stringify({ books }))
      return true
    }
    if (api_name !== '/book/bookmarklist' || bookId !== 'second') return false
    response.writeHead(429, { 'Retry-After': '60' })
    response.end(JSON.stringify({ errmsg: detail }))
    return true
  })
  const result = await setup.run()
  assert.equal(result.code, 0)
  assert.match(result.stderr, /部分划线样本未能读取.*HTTP 429/u)
  assertPrivate(result)
  assert.deepEqual(setup.gatewayCalls.filter(call => call.payload.bookId).map(call => call.payload.bookId), ['first', 'second'])
  assert.equal(setup.modelCalls.length, 1)
  assert.ok(setup.modelCalls[0].payload.messages.at(-1).content.includes(highlight))
})

test('coldstart diagnoses missing gateway credentials and model rate limits without printing details', async t => {
  const setup = await fixture(t, () => false, 429)
  const missing = await setup.run({ env: { WEREAD_API_KEY: '' } })
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /请设置 WEREAD_API_KEY/u)
  assert.equal(setup.gatewayCalls.length, 0)
  assertPrivate(missing)
  const original = 'existing-fixture-profile'
  await writeFile(setup.profile, original)
  const invalidModel = await setup.run({ env: { COREAD_API_BASE: 'bad-url' } })
  assert.equal(invalidModel.code, 1)
  assert.match(invalidModel.stderr, /模型配置无效/u)
  assert.equal(setup.gatewayCalls.length, 0)
  assert.equal(setup.modelCalls.length, 0)
  const failed = await setup.run()
  assert.equal(failed.code, 1)
  assert.match(failed.stderr, /HTTP 429.*额度/u)
  assertPrivate(failed)
  assert.equal(setup.modelCalls.length, 1)
  assert.equal(await readFile(setup.profile, 'utf8'), original)
})

test('coldstart reports a failed profile write without leaving a private draft behind', async t => {
  const setup = await fixture(t, () => false)
  await mkdir(setup.profile)
  const result = await setup.run()
  assert.equal(result.code, 1)
  assert.match(result.stderr, /无法写入 agent\/profile\.md/u)
  assertPrivate(result)
  assert.ok((await stat(setup.profile)).isDirectory())
  assert.ok((await readdir(path.dirname(setup.profile))).every(name => !name.endsWith('.tmp')))
})
