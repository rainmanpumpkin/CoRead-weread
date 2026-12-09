import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

test('agent shuts down cleanly through each supported signal, including during a reply', { timeout: 10_000 }, async () => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    for (const queued of [false, true]) {
      const dir = await mkdtemp(path.join(tmpdir(), 'coread-agent-'))
      const server = http.createServer((request, response) => {
        request.resume()
        request.on('end', () => server.emit('inference', response))
      }).listen(0, '127.0.0.1')
      await once(server, 'listening')
      const agent = spawn(process.execPath, ['agent/index.js'], {
        env: { ...process.env, COREAD_DATA_DIR: dir, COREAD_API_KEY: 'test', COREAD_API_BASE: `http://127.0.0.1:${server.address().port}` },
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      const exited = once(agent, 'exit')
      try {
        await once(agent.stdout, 'data')
        const inbox = path.join(dir, 'inbox')
        const status = path.join(inbox, 'agent-status.json')
        if (queued) {
          const started = once(server, 'inference')
          await appendFile(path.join(inbox, 'chat_input.jsonl'), JSON.stringify({ id: 'test', content: '测试', timestamp: Date.now() }) + '\n')
          await started
        }
        assert.equal(JSON.parse(await readFile(status, 'utf8')).busy, queued)
        assert.ok(agent.kill(signal))
        assert.deepEqual(await exited, [0, null])
        await assert.rejects(readFile(status), { code: 'ENOENT' })
        if (queued) await assert.rejects(readFile(path.join(inbox, '.chat_input_cursor')), { code: 'ENOENT' })
      } finally {
        if (agent.exitCode === null && agent.signalCode === null) agent.kill('SIGKILL')
        await exited
        server.close()
        server.closeAllConnections()
        await rm(dir, { recursive: true })
      }
    }
  }
})

test('bounded thread history uses only the active character and book and preserves the latest matching request', { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-thread-'))
  const inbox = path.join(dir, 'inbox')
  await mkdir(inbox)
  const selected = { bookId: 'book-1', chapter: 'Chapter', characterId: 'default' }
  const other = [{ ...selected, bookId: 'book-2' }, { ...selected, characterId: 'other' }, { ...selected, chapter: 'Other chapter' }]
  const chats = [], replies = []
  for (let i = 0; i < 13; i++) {
    for (const [n, context] of [selected, ...other].entries()) {
      const id = `chat-${i}-${n}`
      chats.push({ ...context, id, content: id, timestamp: i })
      replies.push({ ...context, role: 'assistant', requestId: `chat:${id}`, content: `reply-${i}-${n}`, timestamp: i })
    }
  }
  chats.push({ ...chats[32], content: 'latest body for the repeated ID' })
  replies.push({ ...selected, role: 'assistant', requestId: 'chat:failed', kind: 'error', content: 'Failed' })
  const save = (file, rows) => writeFile(path.join(inbox, file), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  await save('chat_input.jsonl', chats)
  await save('chat_output.jsonl', replies)
  await writeFile(path.join(inbox, '.chat_input_cursor'), String(chats.length))
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    server.emit('inference', JSON.parse(Buffer.concat(chunks)))
    response.end('{"choices":[{"message":{"content":"Fresh reply"}}]}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const agent = spawn(process.execPath, ['agent/index.js'], {
    env: { ...process.env, COREAD_DATA_DIR: dir, COREAD_API_KEY: 'test', COREAD_API_BASE: `http://127.0.0.1:${server.address().port}` },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(agent, 'exit')
  t.after(async () => {
    if (agent.exitCode === null && agent.signalCode === null) agent.kill()
    await exited
    server.close()
    await rm(dir, { recursive: true })
  })
  const submitted = once(server, 'inference')
  await once(agent.stdout, 'data')
  await appendFile(path.join(inbox, 'chat_input.jsonl'), JSON.stringify({ ...selected, id: 'new-input', content: 'new-input', timestamp: Date.now() }) + '\n')
  const [{ messages }] = await submitted
  const expected = Array.from({ length: 8 }, (_, index) => index + 5).flatMap(i => [
    { role: 'user', content: i === 8 ? 'latest body for the repeated ID' : `chat-${i}-0` },
    { role: 'assistant', content: `reply-${i}-0` },
  ])
  assert.deepEqual(messages.slice(1), [...expected, { role: 'user', content: 'new-input' }])
})

// With occasional notes disabled, the idle path must reject before opening the
// reply log. A FIFO that no writer opens is a blocking read: if the agent still
// reads it, the event loop freezes and its 2 s status heartbeats stop.
test('idle ticks with notes disabled never read the reply log', { timeout: 10_000 }, async t => {
  if (process.platform === 'win32') return t.skip('mkfifo is unavailable on Windows')
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-idle-'))
  const inbox = path.join(dir, 'inbox')
  await mkdir(inbox)
  try { execFileSync('mkfifo', [path.join(inbox, 'chat_output.jsonl')]) } catch { return t.skip('mkfifo is unavailable') }
  await writeFile(path.join(inbox, 'settings.json'), JSON.stringify({ enabled: false, enabledAt: 0 }))
  await writeFile(path.join(inbox, 'reading.json'), JSON.stringify({
    active: true, bookId: 'book', chapter: 'Chapter', since: Date.now() - 120_000, updatedAt: Date.now(),
  }))
  const server = http.createServer((request, response) => {
    request.resume()
    response.end('{"choices":[{"message":{"content":"unused"}}]}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const agent = spawn(process.execPath, ['agent/index.js'], {
    env: { ...process.env, COREAD_DATA_DIR: dir, COREAD_API_KEY: 'test', COREAD_API_BASE: `http://127.0.0.1:${server.address().port}` },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(agent, 'exit')
  t.after(async () => {
    if (agent.exitCode === null && agent.signalCode === null) agent.kill('SIGKILL')
    await exited
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true })
  })
  const status = path.join(inbox, 'agent-status.json')
  await once(agent.stdout, 'data')
  const started = JSON.parse(await readFile(status, 'utf8')).updatedAt
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      if (JSON.parse(await readFile(status, 'utf8')).updatedAt > started + 1_000) return
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail('status heartbeats stopped, so an idle tick blocked while reading the reply log')
})

test('foreground input preempts a pending character preview before resuming it', { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-priority-'))
  const inbox = path.join(dir, 'inbox')
  const jobs = path.join(inbox, 'character-jobs')
  const job = path.join(jobs, 'preview.json')
  await mkdir(jobs, { recursive: true })
  await writeFile(job, JSON.stringify({ kind: 'preview', timestamp: Date.now(), profile: { name: 'Draft' }, passage: 'background passage' }))
  const modelCalls = []
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const { messages } = JSON.parse(Buffer.concat(chunks))
    modelCalls.push(messages.at(-1).content.includes('background passage') ? 'preview' : 'foreground')
    server.emit(`inference-${modelCalls.length}`)
    if (modelCalls.length > 1) response.end('{"choices":[{"message":{"content":"A reply"}}]}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const startedPreview = once(server, 'inference-1')
  const resumedPreview = once(server, 'inference-3')
  const agent = spawn(process.execPath, ['agent/index.js'], {
    env: { ...process.env, COREAD_DATA_DIR: dir, COREAD_API_KEY: 'test', COREAD_API_BASE: `http://127.0.0.1:${server.address().port}` },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(agent, 'exit')
  t.after(async () => {
    if (agent.exitCode === null && agent.signalCode === null) agent.kill()
    await exited
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true })
  })
  await startedPreview
  await appendFile(path.join(inbox, 'chat_input.jsonl'), JSON.stringify({ id: 'foreground', timestamp: Date.now(), content: 'reader message' }) + '\n')
  await resumedPreview
  assert.deepEqual(modelCalls, ['preview', 'foreground', 'preview'])
  const reply = JSON.parse(await readFile(path.join(inbox, 'chat_output.jsonl'), 'utf8'))
  assert.equal(reply.requestId, 'chat:foreground')
})
