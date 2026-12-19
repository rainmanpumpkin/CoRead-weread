import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'

async function launch(t, script, env, ready) {
  const child = spawn(process.execPath, [script], { env, stdio: ['ignore', 'pipe', 'inherit'] })
  const exit = once(child, 'exit')
  async function stop() {
    if (child.exitCode === null && !child.signalCode) child.kill()
    await exit
  }
  t.after(stop)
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
  const legacyAgent = await launch(t, 'agent/index.js', env, /已启动/u)
  const legacy = await view()
  assert.equal(legacy.active.state, 'ready')
  assert.equal(legacy.revision, null)
  assert.equal(legacy.hasKey, true)
  assert.ok(!JSON.stringify(legacy).includes(key))
  await legacyAgent.stop()

  const queued = await post('/annotation', { id: 'pending-share', bookId: 'example', selectedText: 'only the reader explicitly shared this' })
  assert.equal(queued.status, 200)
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
