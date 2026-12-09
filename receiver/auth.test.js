import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

function launch(dir, env = {}) {
  return spawn(process.execPath, ['receiver/index.js'], {
    env: { ...process.env, COREAD_DATA_DIR: dir, COREAD_PORT: '0', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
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

async function start(t, env = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-auth-'))
  const receiver = launch(dir, env)
  t.after(async () => {
    await stop(receiver)
    await rm(dir, { recursive: true })
  })
  return { dir, receiver, endpoint: await endpointOf(receiver) }
}

test('receiver requires the configured pairing token', async t => {
  const { endpoint } = await start(t, { COREAD_AUTH_TOKEN: 'test-token' })
  const state = token => fetch(`${endpoint}/state?bookId=book`, {
    headers: token === undefined ? {} : { 'X-CoRead-Token': token },
  })

  assert.equal((await state()).status, 401)
  assert.equal((await state('wrong-token')).status, 401)
  assert.equal((await state('test-token')).status, 200)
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
  assert.match(response.headers.get('access-control-allow-headers') || '', /X-CoRead-Token/i)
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
})
