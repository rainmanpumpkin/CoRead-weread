import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { SQLITE_QUEUE_WAKE } from '../shared/data.js'
import { modelRoute } from '../agent/model-settings.js'
import { resolveConfig } from '../agent/model-client.js'

const candidateCheckout = fileURLToPath(new URL('../', import.meta.url))
const sqlite = await import('node:sqlite').catch(error => {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error
})
const sqliteSupported = Boolean(sqlite?.StatementSync.prototype.iterate)
const sqliteRequired = { skip: !sqliteSupported && 'requires the SQLite backend (Node 22.13+)' }

function storage(root, ...args) {
  return spawnSync(process.execPath, [...process.execArgv, 'receiver/scripts/storage.js', ...args], {
    cwd: candidateCheckout, env: { COREAD_DATA_DIR: root }, encoding: 'utf8',
  })
}

async function stageCheckout(source, destination) {
  for (const dir of ['agent', 'agent/scripts', 'receiver', 'shared']) {
    const target = path.join(destination, dir)
    await mkdir(target, { recursive: true })
    for (const entry of await readdir(path.join(source, dir), { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const name = entry.name
      if (name === 'AGENT.md' || name === 'package.json' || (name.endsWith('.js') && !name.endsWith('.test.js'))) {
        await copyFile(path.join(source, dir, name), path.join(target, name))
      }
    }
  }
  return destination
}

test('offline storage rejects invalid source roots without leaving output', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-storage-root-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const missing = path.join(dir, 'missing-parent', 'root')
  const wrongRoot = path.join(dir, 'inbox')
  const file = path.join(dir, 'file')
  const legacyLog = path.join(wrongRoot, 'chat_input.jsonl')
  const raw = '{"id":"fixture","timestamp":1}\n'
  await mkdir(wrongRoot)
  await writeFile(legacyLog, raw)
  await writeFile(file, 'synthetic file\n')

  const minimum = /The SQLite backend requires Node.js 22\.13 or later/
  const failures = [
    [missing, ['import'], /existing data directory; check COREAD_DATA_DIR/],
    [file, ['import'], /existing data directory; check COREAD_DATA_DIR/],
    [wrongRoot, ['import'], /empty directory or a legacy root with inbox or books; check COREAD_DATA_DIR/],
    [missing, ['export-legacy', path.join(dir, 'export')], /Conversation database unavailable/],
  ]
  for (const [root, args, diagnostic] of failures) {
    const result = storage(root, ...args)
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, sqliteSupported ? diagnostic : minimum)
    assert.doesNotMatch(result.stderr, /^\s+at /m)
    assert.ok(!result.stderr.includes(dir), 'storage diagnostic exposed a private path')
  }
  assert.deepEqual((await readdir(dir)).sort(), ['file', 'inbox'])
  assert.deepEqual(await readdir(wrongRoot), ['chat_input.jsonl'])
  assert.equal(await readFile(legacyLog, 'utf8'), raw)
  assert.equal(await readFile(file, 'utf8'), 'synthetic file\n')
})

test('offline SQLite import accepts an existing empty root and a books-only legacy root', sqliteRequired, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-storage-root-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const empty = path.join(dir, 'empty')
  await mkdir(empty)
  const fresh = storage(empty, 'import')
  assert.equal(fresh.status, 0, fresh.stderr)
  assert.deepEqual(JSON.parse(fresh.stdout).rows, { annotation: 0, chat: 0, reply: 0 })
  assert.deepEqual(await readdir(path.join(empty, 'inbox')), ['conversation.sqlite'])

  const legacy = path.join(dir, 'legacy')
  const book = path.join(legacy, 'books', 'fixture-book')
  await mkdir(book, { recursive: true })
  const discussions = path.join(book, 'discussions.jsonl')
  const raw = '{ "takeaway": "保留原文" }'
  await writeFile(discussions, raw)
  const linkedRoot = path.join(dir, 'linked-legacy')
  await symlink(legacy, linkedRoot, 'dir')
  const imported = storage(linkedRoot, 'import')
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(JSON.parse(imported.stdout).takeaways, 1)
  assert.deepEqual(await readdir(path.join(legacy, 'inbox')), ['conversation.sqlite'])
  assert.equal(await readFile(discussions, 'utf8'), raw)
})

test('SQLite cutover and legacy export preserve authenticated history, retry and pending work', { ...sqliteRequired, timeout: 12_000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-cutover-'))
  const source = path.join(dir, 'source')
  const destination = path.join(dir, 'export')
  const inbox = path.join(source, 'inbox')
  const children = []
  const token = 'fixture-token'
  const context = { bookId: 'fixture-book', bookTitle: 'Fixture', chapter: '序', chapterUid: '101' }
  const calls = []
  let interrupt = false
  const model = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const prompt = JSON.parse(Buffer.concat(chunks)).messages.at(-1).content
    calls.push(prompt)
    if (prompt === 'interrupt' && interrupt) return
    if (prompt === 'fails' && calls.filter(call => call === 'fails').length === 1) {
      res.writeHead(400).end('{}')
      return
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '留着收据，事情才有得谈。\n【TAKEAWAY】收据留下了凭证。' } }] }))
  })
  const stop = async (child, signal = 'SIGTERM') => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill(signal)
    await exited
  }
  t.after(async () => {
    await Promise.all(children.map(child => stop(child, 'SIGKILL')))
    model.closeAllConnections()
    model.close()
    await rm(dir, { recursive: true, force: true })
  })
  const waitFor = async (message, observe) => {
    const until = performance.now() + 4_000
    do {
      const result = await observe()
      if (result) return result
      await pause(15)
    } while (performance.now() < until)
    assert.fail(message)
  }
  const candidate = await stageCheckout(candidateCheckout, path.join(dir, 'candidate'))
  const legacyCheckout = process.env.COREAD_TEST_LEGACY_CHECKOUT
  const downgrade = legacyCheckout ? await stageCheckout(legacyCheckout, path.join(dir, 'legacy')) : candidate
  const env = { COREAD_DATA_DIR: source, COREAD_PORT: '0' }
  const launch = (script, vars, cwd = candidate) => {
    const child = spawn(process.execPath, [...process.execArgv, script], { cwd, env: { ...env, ...vars }, stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    child.stderr.resume()
    return child
  }
  const receiver = async (root, backend, cwd) => {
    const child = launch('receiver/index.js', { COREAD_DATA_DIR: root, COREAD_STORAGE: backend }, cwd)
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    const url = await waitFor('receiver ready', () => output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0])
    async function request(route, body) {
      const options = { headers: { 'X-CoRead-Token': token } }
      if (body) {
        options.method = 'POST'
        options.headers['Content-Type'] = 'application/json'
        options.body = JSON.stringify(body)
      }
      const response = await fetch(`${url}${route}`, options)
      return { status: response.status, data: await response.json() }
    }
    return { child, request, history: async () => (await request(`/state?bookId=${context.bookId}`)).data.messages }
  }
  const migrate = (...args) => {
    const result = storage(source, ...args)
    assert.equal(result.status, 0, result.stderr)
  }

  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const modelEnv = { COREAD_PROVIDER: 'ollama', COREAD_API_KEY: '', COREAD_API_BASE: `http://127.0.0.1:${model.address().port}/v1` }
  const agent = (root, backend, cwd, overrides) => launch('agent/index.js', { COREAD_DATA_DIR: root, COREAD_STORAGE: backend,
    ...modelEnv, ...overrides }, cwd)
  await mkdir(inbox, { recursive: true })
  await writeFile(path.join(inbox, '.auth-token'), token, { mode: 0o600 })
  await writeFile(path.join(inbox, 'model-route.json'), JSON.stringify({ route: modelRoute(resolveConfig(modelEnv)).id }))
  const legacy = JSON.stringify({ ...context, content: 'legacy chat', timestamp: 1 }) + '\n'
  await writeFile(path.join(inbox, 'chat_input.jsonl'), legacy)
  await writeFile(path.join(inbox, '.chat_input_cursor'), '1')
  const before = await receiver(source, 'jsonl', downgrade)
  const legacyHistory = await before.history()
  await stop(before.child)
  migrate('import')
  const active = await receiver(source, 'sqlite')
  assert.deepEqual(await active.history(), legacyHistory)
  const exchanges = async () => (await active.request(`/state?bookId=${context.bookId}&exchangeState=1`)).data.exchanges
  assert.deepEqual(await exchanges(), { pending: [], retryable: [] })
  assert.equal((await active.request('/chat', { ...context, id: 'legacy-0', content: 'alias collision' })).status, 409)
  // With no wake-up event, normal polling must still pick up committed work.
  await mkdir(path.join(inbox, SQLITE_QUEUE_WAKE))
  const share = { ...context, id: 'share', selectedText: '她把收据留在桌上。', characterId: 'default', receipt: true }
  const receipt = await active.request('/annotation', share)
  assert.equal(receipt.status, 200)
  assert.equal(receipt.data.accepted.chapterUid, '101')
  assert.deepEqual(await active.request('/annotation', { ...share, chapterUid: '102', selectedText: 'changed excerpt' }), receipt)
  assert.deepEqual(await active.request('/request-status?kind=annotation&id=share'), receipt)
  assert.equal((await active.request('/chat', { ...context, id: 'fail', content: 'fails' })).status, 200)
  assert.deepEqual(await exchanges(), { pending: ['annotation:share', 'chat:fail'], retryable: [] })
  const sqliteAgent = agent(source, 'sqlite')
  await waitFor('failed model reply', async () => (await active.history()).some(row => row.requestId === 'chat:fail' && row.kind === 'error'))
  assert.deepEqual(await exchanges(), { pending: [], retryable: ['chat:fail'] })
  const retry = () => active.request('/retry', { bookId: context.bookId, requestId: 'chat:fail' })
  assert.deepEqual((await Promise.all([retry(), retry()])).map(result => result.status), [200, 200])
  await waitFor('retry completed', async () => (await active.history()).some(row => row.role === 'assistant' && row.requestId?.startsWith('chat:retry-')))
  assert.equal(calls.filter(prompt => prompt === 'fails').length, 2)
  assert.ok(!calls.includes('legacy chat'))
  interrupt = true
  assert.equal((await active.request('/chat', { ...context, id: 'pending', content: 'interrupt' })).status, 200)
  await waitFor('pending work sent to model', () => calls.includes('interrupt'))
  await stop(sqliteAgent, 'SIGKILL')
  const expected = await active.history()
  await stop(active.child)
  const database = path.join(inbox, 'conversation.sqlite')
  const wal = `${database}-wal`
  const [originalDatabase, originalWal] = await Promise.all([readFile(database), readFile(wal)])
  assert.ok(originalWal.length > 0)
  const oldDestination = path.join(dir, 'export-for-0.6.1')
  const refused = storage(source, 'export-legacy', oldDestination, '--for-0.6.1')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /Resolve the pending queue/u)
  await assert.rejects(readdir(oldDestination), { code: 'ENOENT' })
  migrate('export-legacy', destination)
  assert.ok((await readFile(database)).equals(originalDatabase), 'export changed the source database')
  assert.ok((await readFile(wal)).equals(originalWal), 'export changed the source write-ahead log')
  assert.equal(await readFile(path.join(inbox, 'chat_input.jsonl'), 'utf8'), legacy)
  assert.match(await readFile(path.join(destination, 'books', context.bookId, 'discussions.jsonl'), 'utf8'), /收据留下了凭证/)
  const downgraded = await receiver(destination, 'jsonl', candidate)
  assert.deepEqual(await downgraded.history(), expected)
  interrupt = false
  agent(destination, 'jsonl', candidate)
  await waitFor('exported pending work resumed', async () => (await downgraded.history()).some(row => row.requestId === 'chat:pending' && row.role === 'assistant'))
  assert.equal(calls.filter(prompt => prompt === 'interrupt').length, 2)
  assert.equal(calls.filter(prompt => prompt === 'fails').length, 2)

  const restored = await receiver(source, 'sqlite')
  const resumed = agent(source, 'sqlite')
  await waitFor('original queue drained', async () => (await restored.history()).some(row => row.requestId === 'chat:pending' && row.role === 'assistant'))
  await stop(resumed)
  const finalHistory = await restored.history()
  await stop(restored.child)
  migrate('export-legacy', oldDestination, '--for-0.6.1')
  const oldReceiver = await receiver(oldDestination, 'jsonl', downgrade)
  assert.deepEqual(await oldReceiver.history(), finalHistory)
  if (legacyCheckout) {
    const requestCount = calls.length
    agent(oldDestination, 'jsonl', downgrade, { COREAD_MODEL: 'explicit-legacy-model' })
    assert.equal((await oldReceiver.request('/chat', { ...context, id: 'after-rollback', content: 'legacy manual send' })).status, 200)
    await waitFor('0.6.1 processed a new send', async () => (await oldReceiver.history()).some(row => row.requestId === 'chat:after-rollback' && row.role === 'assistant'))
    assert.deepEqual(calls.slice(requestCount), ['legacy manual send'])
  }
})
