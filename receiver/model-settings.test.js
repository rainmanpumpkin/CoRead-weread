import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { modelRoute } from '../agent/model-settings.js'
import { resolveConfig } from '../agent/model-client.js'

const sqliteSupported = Boolean((await import('node:sqlite').catch(error => {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error
}))?.StatementSync.prototype.iterate)

async function launch(t, script, env, ready) {
  const child = spawn(process.execPath, [script], { env, stdio: ['ignore', 'pipe', 'inherit'] })
  const exit = once(child, 'exit')
  async function stop(signal = 'SIGTERM') {
    if (child.exitCode === null && !child.signalCode) child.kill(signal)
    await exit
  }
  t.after(() => stop())
  let output = ''
  const match = await Promise.race([
    new Promise(resolve => child.stdout.on('data', chunk => {
      output += chunk
      const found = output.match(ready)
      if (found) resolve(found)
    })),
    exit.then(() => assert.fail(`Process exited before announcing readiness: ${script}`)),
  ])
  return { stop, match }
}

async function waitFor(observe) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const result = await observe()
    if (result) return result
    await pause(25)
  }
  assert.fail('Timed out waiting for the model or queue')
}

test('native Gemini approval identifies the actual model and request URL', () => {
  const route = model => modelRoute(resolveConfig({ COREAD_PROVIDER: 'gemini', COREAD_MODEL: model, COREAD_API_KEY: 'fixture-key' }))
  const first = route('models/first')
  assert.equal(first.model, 'first')
  assert.equal(first.endpoint, 'https://generativelanguage.googleapis.com/v1beta/models/first:generateContent')
  assert.equal(first.id, route('first').id)
  assert.notEqual(first.id, route('second').id)
  assert.doesNotMatch(JSON.stringify(route('models/fixture-key')), /fixture-key/u)
})

test('continuation includes the exact same-scope passage and note, and recall requires a visible reply', { timeout: 12_000 }, async t => {
  for (const backend of ['jsonl', 'sqlite']) await t.test(backend, { skip: backend === 'sqlite' && !sqliteSupported }, async child => {
    const dir = await mkdtemp(path.join(tmpdir(), 'coread-continuation-'))
    child.after(() => rm(dir, { recursive: true, force: true }))
    const calls = []
    const provider = http.createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const { messages } = JSON.parse(Buffer.concat(chunks))
      calls.push(messages)
      const prompt = messages.at(-1).content
      const content = prompt.includes('FAILED-EXCERPT') ? '【TAKEAWAY】收据 HIDDEN-FAILURE' : prompt.includes('SUCCESS-EXCERPT')
        ? 'Visible detail\n【TAKEAWAY】收据 VISIBLE-DETAIL' : 'Visible answer'
      res.end(JSON.stringify({ choices: [{ message: { content } }] }))
    }).listen(0, '127.0.0.1')
    child.after(() => { provider.closeAllConnections(); return new Promise(resolve => provider.close(resolve)) })
    await once(provider, 'listening')
    const env = { COREAD_DATA_DIR: dir, COREAD_STORAGE: backend, COREAD_PORT: '0', COREAD_AUTH_TOKEN: 'fixture-token',
      COREAD_PROVIDER: 'ollama', COREAD_API_BASE: `http://127.0.0.1:${provider.address().port}/v1`, COREAD_API_KEY: '' }
    if (backend === 'sqlite') {
      const imported = spawnSync(process.execPath, ['receiver/scripts/storage.js', 'import'], { env, encoding: 'utf8' })
      assert.equal(imported.status, 0, imported.stderr)
    }
    const receiver = await launch(child, 'receiver/index.js', env, /http:\/\/127\.0\.0\.1:\d+/u)
    const agent = await launch(child, 'agent/index.js', env, /已启动/u)
    const headers = { 'Content-Type': 'application/json', 'X-CoRead-Token': env.COREAD_AUTH_TOKEN }
    const get = route => fetch(`${receiver.match[0]}${route}`, { headers }).then(res => res.json())
    const post = (route, body) => fetch(`${receiver.match[0]}${route}`, { headers, method: 'POST', body: JSON.stringify(body) })
    const { active } = await get('/model-settings')
    assert.equal((await post('/model-settings/approve', { route: active.route.id, revision: active.revision })).status, 200)
    const book = { bookId: 'book-one', bookTitle: 'One', chapter: '序', chapterUid: '3' }
    async function exchange(kind, scope, id, data) {
      assert.equal((await post(`/${kind}`, { ...scope, ...data, id })).status, 200)
      return waitFor(async () => (await get(`/state?bookId=${scope.bookId}`)).messages.find(row =>
        row.role === 'assistant' && row.requestId === `${kind}:${id}`))
    }
    await exchange('annotation', book, 'visible', { selectedText: 'SUCCESS-EXCERPT', userNote: 'EXACT-NOTE' })
    for (let i = 0; i < 9; i++) await exchange('chat', book, `chat-${i}`, { content: `Follow-up ${i}` })
    const continuation = calls.at(-1).at(-1).content
    assert.match(continuation, /SUCCESS-EXCERPT[\s\S]*EXACT-NOTE[\s\S]*Follow-up 8/u)
    await exchange('chat', { ...book, chapterUid: '4' }, 'other-chapter', { content: 'Other chapter follow-up' })
    assert.doesNotMatch(JSON.stringify(calls.at(-1)), /EXACT-NOTE|SUCCESS-EXCERPT/u)
    const failure = await exchange('annotation', book, 'failed', { selectedText: 'FAILED-EXCERPT' })
    assert.equal(failure.kind, 'error')
    await exchange('annotation', { ...book, bookId: 'book-two', bookTitle: 'Two' }, 'next-book', { selectedText: '收据' })
    const otherBook = calls.at(-1).at(-1).content
    assert.match(otherBook, /VISIBLE-DETAIL/u)
    assert.doesNotMatch(otherBook, /HIDDEN-FAILURE|EXACT-NOTE/u)
    await agent.stop()
  })
})

test('a model-only change holds interrupted and queued work on both stores until approval', { timeout: 10_000 }, async t => {
  for (const backend of ['jsonl', 'sqlite']) await t.test(backend, { skip: backend === 'sqlite' && !sqliteSupported }, async child => {
    const dir = await mkdtemp(path.join(tmpdir(), 'coread-model-change-'))
    child.after(() => rm(dir, { recursive: true, force: true }))
    const calls = []
    const key = 'fixture-aggregate-key'
    const provider = http.createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const { model, messages, response_format } = JSON.parse(Buffer.concat(chunks))
      calls.push({ model, content: messages.at(-1).content, key: req.headers.authorization, ...(response_format && { response_format }) })
      if (model === 'vendor/first') return // First call is interrupted before publication.
      res.end(JSON.stringify({ choices: [{ message: { content: 'verified reply' } }] }))
    }).listen(0, '127.0.0.1')
    child.after(() => { provider.closeAllConnections(); return new Promise(resolve => provider.close(resolve)) })
    await once(provider, 'listening')
    const base = `http://127.0.0.1:${provider.address().port}/v1`
    const env = { COREAD_DATA_DIR: dir, COREAD_STORAGE: backend, COREAD_PORT: '0', COREAD_AUTH_TOKEN: 'fixture-token',
      COREAD_PROVIDER: 'openrouter', COREAD_API_BASE: base, COREAD_MODEL: 'vendor/first', COREAD_API_KEY: key }
    if (backend === 'sqlite') {
      const imported = spawnSync(process.execPath, ['receiver/scripts/storage.js', 'import'], { env, encoding: 'utf8' })
      assert.equal(imported.status, 0, imported.stderr)
    }
    const receiver = await launch(child, 'receiver/index.js', env, /http:\/\/127\.0\.0\.1:\d+/u)
    const headers = { 'Content-Type': 'application/json', 'X-CoRead-Token': env.COREAD_AUTH_TOKEN }
    const get = route => fetch(`${receiver.match[0]}${route}`, { headers }).then(res => res.json())
    const post = (route, body) => fetch(`${receiver.match[0]}${route}`, { headers, method: 'POST', body: JSON.stringify(body) })
    const view = () => get('/model-settings')
    const enqueue = id => post('/chat', { id, bookId: 'fixture-book', content: id })
    const approve = ({ route, revision }) => post('/model-settings/approve', { route: route.id, revision })
    assert.equal((await enqueue('interrupted')).status, 200)
    const first = await launch(child, 'agent/index.js', env, /已启动/u)
    const initial = (await view()).active
    assert.equal(initial.state, 'approval')
    await pause(240)
    assert.deepEqual(calls, [])
    assert.equal((await approve(initial)).status, 200)
    await waitFor(() => calls.length === 1)

    assert.equal((await enqueue('queued')).status, 200)
    const saved = await (await post('/model-settings', { revision: null, provider: 'openrouter', base, model: 'vendor/second',
      path: '', keyMode: 'keep', key: '' })).json()
    assert.equal(saved.active.state, 'restart')
    assert.equal((await approve(initial)).status, 409)
    await first.stop('SIGKILL')
    const replacement = await launch(child, 'agent/index.js', env, /已启动/u)
    const waiting = (await view()).active
    assert.equal(waiting.route.endpoint, initial.route.endpoint)
    assert.equal(waiting.route.model, 'vendor/second')
    assert.notEqual(waiting.route.id, initial.route.id)
    assert.equal(waiting.state, 'approval')
    assert.equal((await approve({ ...waiting, route: initial.route })).status, 409)
    await pause(240)
    assert.equal(calls.length, 1)
    assert.equal((await approve(waiting)).status, 200)
    await waitFor(async () => (await get('/state?bookId=fixture-book')).messages.filter(row => row.role === 'assistant').length === 2)
    assert.deepEqual(calls, [
      { model: 'vendor/first', content: 'interrupted', key: `Bearer ${key}` },
      { model: 'vendor/second', content: 'interrupted', key: `Bearer ${key}` },
      { model: 'vendor/second', content: 'queued', key: `Bearer ${key}` },
    ])
    const passage = '你觉得谁留下了收据？'
    const preview = await post('/character-jobs', { kind: 'preview', profile: { id: 'default', name: 'Draft', traits: '留意动作' }, passage })
    assert.equal(preview.status, 202)
    const { id } = await preview.json()
    await waitFor(async () => (await get(`/character-jobs/${id}`)).content === 'verified reply')
    assert.equal(JSON.parse(calls.at(-1).content.split('\n').at(-1)).选段, passage)
    assert.equal(calls.at(-1).response_format, undefined)
    assert.equal((await get('/state?bookId=fixture-book')).messages.length, 4)
    await replacement.stop()
  })
})

test('paired settings test a fixed message, keep credentials private, and hold pending work at a new route', { timeout: 12_000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-model-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const calls = []
  const key = 'fixture-model-secret'
  const provider = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    calls.push({ url: req.url, key: req.headers.authorization, payload: JSON.parse(Buffer.concat(chunks)) })
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'fixture reply' } }] }))
  }).listen(0, '127.0.0.1')
  t.after(() => { provider.closeAllConnections(); return new Promise(resolve => provider.close(resolve)) })
  await once(provider, 'listening')
  const base = `http://127.0.0.1:${provider.address().port}`
  const env = { PATH: process.env.PATH, COREAD_DATA_DIR: dir, COREAD_PORT: '0', COREAD_AUTH_TOKEN: 'fixture-pair-token',
    COREAD_PROVIDER: 'custom', COREAD_API_BASE: `${base}/legacy`, COREAD_API_KEY: key }
  const receiver = await launch(t, 'receiver/index.js', env, /http:\/\/127\.0\.0\.1:\d+/u)
  const headers = { 'Content-Type': 'application/json', 'X-CoRead-Token': env.COREAD_AUTH_TOKEN }
  const get = route => fetch(`${receiver.match[0]}${route}`, { headers }).then(res => res.json())
  const post = (route, data) => fetch(`${receiver.match[0]}${route}`, { method: 'POST', headers, body: JSON.stringify(data) })
  const view = () => get('/model-settings')
  assert.equal((await fetch(`${receiver.match[0]}/model-settings`)).status, 401)
  const queued = await post('/annotation', { id: 'pending-share', bookId: 'example', selectedText: 'only the reader explicitly shared this' })
  assert.equal(queued.status, 200)
  const legacyAgent = await launch(t, 'agent/index.js', env, /已启动/u)
  const legacy = await view()
  assert.equal(legacy.active.state, 'approval')
  assert.equal(legacy.revision, null)
  assert.equal(legacy.hasKey, true)
  assert.ok(!JSON.stringify(legacy).includes(key))
  await pause(250)
  await assert.rejects(stat(path.join(dir, 'inbox', 'model-route.json')), { code: 'ENOENT' })
  const draft = { revision: null, provider: 'custom', base: `${base}/changed`, model: 'fixture-model', path: '', keyMode: 'keep', key: '' }
  const refused = await (await post('/model-settings/test', draft)).json()
  assert.match(refused.error, /重新输入/u)
  assert.deepEqual(calls, [])
  draft.keyMode = 'replace'
  draft.key = key
  assert.deepEqual(await (await post('/model-settings/test', draft)).json(), { tested: true })
  assert.deepEqual(calls.map(call => [call.url, call.key, call.payload.messages.at(-1).content]), [
    ['/changed/chat/completions', `Bearer ${key}`, 'ping'],
  ])
  assert.equal((await view()).revision, null)
  const saved = await (await post('/model-settings', draft)).json()
  assert.ok(saved.revision)
  assert.equal(saved.active.state, 'restart')
  await legacyAgent.stop()
  assert.ok(!JSON.stringify(saved).includes(key))
  assert.equal((await post('/model-settings', draft)).status, 409)
  const privateFile = path.join(dir, 'inbox', 'model-settings.json')
  assert.equal((await stat(privateFile)).mode & 0o777, 0o600)
  const changed = await launch(t, 'agent/index.js', env, /已启动/u)
  const waiting = await view()
  assert.equal(waiting.active.state, 'approval')
  assert.equal(waiting.active.route.endpoint, `${base}/changed/chat/completions`)
  await pause(250)
  assert.equal(calls.length, 1)
  assert.equal((await post('/model-settings/approve', { route: legacy.active.route.id, revision: saved.revision })).status, 409)
  assert.equal((await post('/model-settings/approve', { route: waiting.active.route.id, revision: saved.revision })).status, 200)
  for (let attempt = 0; attempt < 50 && calls.length < 2; attempt++) await pause(40)
  assert.equal(calls.length, 2)
  assert.match(calls[1].payload.messages.at(-1).content, /only the reader explicitly shared this/u)
  for (let attempt = 0; attempt < 50; attempt++) {
    const state = await get('/state?bookId=example')
    if (state.messages.some(message => message.content === 'fixture reply')) break
    await pause(40)
  }
  assert.match(await readFile(path.join(dir, 'inbox', 'chat_output.jsonl'), 'utf8'), /fixture reply/u)
  await changed.stop()
  await launch(t, 'agent/index.js', env, /已启动/u)
  assert.equal((await view()).active.state, 'ready')
  assert.equal(calls.length, 2)
})
