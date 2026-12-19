import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

function launch(dir, env = {}, stderr = 'inherit') {
  return spawn(process.execPath, ['receiver/index.js'], {
    env: { COREAD_DATA_DIR: dir, COREAD_PORT: '0', ...env },
    stdio: ['ignore', 'pipe', stderr],
  })
}

async function endpointOf(receiver) {
  const [output] = await once(receiver.stdout, 'data')
  return output.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0]
}

async function stop(process) {
  if (process.exitCode !== null || process.signalCode !== null) return
  const exited = once(process, 'exit')
  process.kill()
  await exited
}

async function start(t, env = {}, stderr) {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-auth-'))
  const receiver = launch(dir, env, stderr)
  t.after(async () => {
    await stop(receiver)
    await rm(dir, { recursive: true })
  })
  return { dir, receiver, endpoint: await endpointOf(receiver) }
}

test('receiver requires the configured pairing token', async t => {
  const { endpoint } = await start(t, { COREAD_AUTH_TOKEN: 'test-token' })
  const state = (token, origin) => fetch(`${endpoint}/state?bookId=book`, {
    headers: { ...(token !== undefined && { 'X-CoRead-Token': token }), ...(origin && { Origin: origin }) },
  })

  for (const origin of [undefined, 'chrome-extension://gkndfnopaejfmdndamfeaomfekfmkhic', 'https://weread.qq.com', 'null']) {
    for (const token of [undefined, 'wrong-token', 'test-token']) {
      const foreign = origin && !origin.startsWith('chrome-extension://')
      assert.equal((await state(token, origin)).status, foreign ? 403 : token === 'test-token' ? 200 : 401)
    }
  }
})

test('receiver accepts the token header in CORS preflight', async t => {
  const { endpoint } = await start(t, { COREAD_AUTH_TOKEN: 'test-token' })
  const response = await fetch(`${endpoint}/state?bookId=book`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'chrome-extension://gkndfnopaejfmdndamfeaomfekfmkhic',
      'Access-Control-Request-Headers': 'x-coread-token',
    },
  })
  assert.equal(response.status, 204)
  assert.equal(await response.text(), '')
  assert.match(response.headers.get('access-control-allow-headers') || '', /X-CoRead-Token/i)
})

test('receiver reports an occupied port without announcing readiness', { timeout: 5_000 }, async t => {
  const { dir, endpoint } = await start(t, { COREAD_AUTH_TOKEN: 'test-token' })
  const port = new URL(endpoint).port
  const receiver = launch(dir, { COREAD_AUTH_TOKEN: 'test-token', COREAD_PORT: port }, 'pipe')
  t.after(() => stop(receiver))
  let stdout = ''
  let stderr = ''
  receiver.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  receiver.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })

  assert.deepEqual(await once(receiver, 'close'), [1, null])
  assert.equal(stdout, '')
  assert.equal(stderr.trim(), `[receiver] 127.0.0.1:${port} is already in use. Stop the other process on this port before starting CoRead.`)
  assert.equal((await fetch(`${endpoint}/state?bookId=book`, { headers: { 'X-CoRead-Token': 'test-token' } })).status, 200)
})

test('receiver checks Host and token before serving or writing data', async t => {
  const { dir, receiver, endpoint } = await start(t, { COREAD_AUTH_TOKEN: 'fixture-active-token' }, 'pipe')
  let stderr = ''
  receiver.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  for (const [route, method, body] of [
    ['/state?bookId=fixture-book', 'GET'],
    ['/chat', 'POST', JSON.stringify({ id: 'fixture-request', content: 'fixture-reading-text', bookId: 'fixture-book' })],
  ]) {
    for (const [host, token, expected] of [
      ['localhost:7239', 'fixture-active-token', 403],
      ['foreign.example', 'fixture-active-token', 403],
      [undefined, 'fixture-inactive-token', 401],
      [undefined, undefined, 401],
    ]) {
      const headers = {
        ...(body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
        ...(host && { Host: host }),
        ...(token && { 'X-CoRead-Token': token }),
      }
      const request = http.request(endpoint + route, { method, headers })
      const received = once(request, 'response')
      request.end(body)
      const [response] = await received
      const chunks = []
      for await (const chunk of response) chunks.push(chunk)
      assert.equal(response.statusCode, expected, `${method} ${host || 'loopback'}`)
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { error: expected === 403 ? 'Forbidden' : 'Unauthorized' })
    }
  }
  await assert.rejects(stat(path.join(dir, 'inbox', 'chat_input.jsonl')), { code: 'ENOENT' })
  const closed = once(receiver, 'close')
  await stop(receiver)
  await closed
  assert.match(stderr, /\[auth\]/u)
  assert.doesNotMatch(stderr, /fixture-(?:active-token|inactive-token|reading-text)/u)
})

test('receiver emits reason-only auth diagnostics at most once per five seconds', { timeout: 5_000 }, async t => {
  const now = Date.UTC(2026, 0, 1)
  const clock = `data:text/javascript,${encodeURIComponent(`
    import { readFileSync } from 'node:fs'
    Date.now = () => {
      try { return Number(readFileSync(process.env.COREAD_DATA_DIR + '/clock', 'utf8')) }
      catch (error) { if (error.code !== 'ENOENT') throw error; return ${now} }
    }
  `)}`
  const token = 'fixture-configured-token'
  const wrong = 'fixture-other-token'
  const { dir, receiver, endpoint } = await start(t, { COREAD_AUTH_TOKEN: token, NODE_OPTIONS: `--import=${clock}` }, 'pipe')
  let diagnostics = ''
  receiver.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk })
  const trace = [
    [0, token, undefined, 200],
    [0, wrong, 'https://fixture-origin.invalid', 403],
    [0, undefined, undefined, 401],
    [1, wrong, undefined, 401],
    [4_999, undefined, undefined, 401],
    [5_000, wrong, undefined, 401],
    [9_999, wrong, undefined, 401],
    [10_000, undefined, undefined, 401],
  ]
  for (const [offset, value, origin, expected] of trace) {
    await writeFile(path.join(dir, 'clock'), String(now + offset))
    const response = await fetch(`${endpoint}/state?bookId=fixture-private-query`, { headers: {
      ...(value === undefined ? {} : { 'X-CoRead-Token': value }), ...(origin ? { Origin: origin } : {}),
    } })
    assert.equal(response.status, expected, `request at +${offset} ms`)
    await response.text()
  }
  const closed = once(receiver, 'close')
  await stop(receiver)
  await closed
  assert.deepEqual(diagnostics.trim().split('\n'), ['[auth] missing token', '[auth] token mismatch', '[auth] missing token'])
})

test('receiver generates a 0600 token that survives a restart', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-auth-'))
  let receiver = launch(dir)
  t.after(async () => {
    await stop(receiver)
    await rm(dir, { recursive: true })
  })
  const endpoint = await endpointOf(receiver)
  const file = path.join(dir, 'inbox', '.auth-token')
  const token = (await readFile(file, 'utf8')).trim()
  assert.match(token, /^[A-Za-z0-9_-]{40,}$/u)
  assert.equal((await stat(file)).mode & 0o777, 0o600)

  const state = (base, provided) => fetch(`${base}/state?bookId=book`, { headers: { 'X-CoRead-Token': provided } })
  assert.equal((await state(endpoint, token)).status, 200)

  await stop(receiver)
  receiver = launch(dir)
  const second = await endpointOf(receiver)
  assert.equal((await readFile(file, 'utf8')).trim(), token)
  assert.equal((await state(second, token)).status, 200)

  await stop(receiver)
  await rm(file)
  receiver = launch(dir)
  const rotated = await endpointOf(receiver)
  const newToken = (await readFile(file, 'utf8')).trim()
  assert.notEqual(newToken, token)
  assert.equal((await state(rotated, token)).status, 401)
  assert.equal((await state(rotated, newToken)).status, 200)
})

async function seedToken(t, value) {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-auth-fixture-'))
  t.after(() => rm(dir, { recursive: true }))
  const inbox = path.join(dir, 'inbox')
  await mkdir(inbox)
  const file = path.join(inbox, '.auth-token')
  await writeFile(file, value, { mode: 0o600 })
  return { dir, file }
}

test('receiver fails startup on an empty token file without replacing it', { timeout: 5_000 }, async t => {
  const empty = ' \n'
  const { dir, file } = await seedToken(t, empty)
  const receiver = launch(dir, {}, 'pipe')
  t.after(() => stop(receiver))
  let stdout = ''
  let stderr = ''
  receiver.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  receiver.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  assert.deepEqual(await once(receiver, 'close'), [1, null])
  assert.doesNotMatch(stdout, /listening/iu)
  assert.match(stderr, /\.auth-token.*empty/iu)
  assert.equal(await readFile(file, 'utf8'), empty)
})

test('receiver prefers the environment override and leaves the saved token unchanged', { timeout: 5_000 }, async t => {
  const saved = 'fixture-saved-token\n'
  const override = 'fixture-env-token'
  const { dir, file } = await seedToken(t, saved)
  let receiver = launch(dir, { COREAD_AUTH_TOKEN: ` ${override} ` })
  t.after(() => stop(receiver))
  const state = (base, token) => fetch(`${base}/state?bookId=book`, { headers: { 'X-CoRead-Token': token } })
  const endpoint = await endpointOf(receiver)
  assert.equal((await state(endpoint, saved.trim())).status, 401)
  assert.equal((await state(endpoint, override)).status, 200)
  assert.equal(await readFile(file, 'utf8'), saved)
  await stop(receiver)
  receiver = launch(dir)
  const restarted = await endpointOf(receiver)
  assert.equal((await state(restarted, override)).status, 401)
  assert.equal((await state(restarted, saved.trim())).status, 200)
})
