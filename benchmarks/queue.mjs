import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Usage: node benchmarks/queue.mjs [checkout] [rows per log]
const root = path.resolve(process.argv[2] || '.')
const count = Number(process.argv[3] || 100_000)
const directory = mkdtempSync(path.join(tmpdir(), 'coread-queue-bench-'))
const inbox = path.join(directory, 'inbox')
const input = path.join(inbox, 'chat_input.jsonl')
const cursor = path.join(inbox, '.chat_input_cursor')
const passage = '他站在门口，并没有交出钥匙。'.repeat(5)
const row = index => ({ bookId: `book-${index % 7}`, chapter: `第${index % 40}章`, timestamp: index })
const save = (file, fromIndex) => {
  const corpus = Array.from({ length: count }, (_, index) => JSON.stringify(fromIndex(index))).join('\n') + '\n'
  writeFileSync(file, corpus)
}

const model = createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  model.emit('inference', performance.now(), JSON.parse(Buffer.concat(chunks)))
  response.end('{"choices":[{"message":{"content":"收到。"}}]}')
}).listen(0, '127.0.0.1')
let agent
try {
  await once(model, 'listening')
  mkdirSync(inbox)
  save(path.join(inbox, 'annotations.jsonl'), i => ({ ...row(i), id: `share-${i}`, bookTitle: '测试书', selectedText: passage, receivedAt: i }))
  save(input, i => ({ ...row(i), id: `chat-${i}`, content: passage }))
  save(path.join(inbox, 'chat_output.jsonl'), i => ({ ...row(i), requestId: `chat:chat-${i}`, content: passage }))
  for (const file of [cursor, path.join(inbox, '.agent_cursor')]) writeFileSync(file, String(count))
  agent = spawn(process.execPath, [path.join(root, 'agent/index.js')], {
    env: { ...process.env, COREAD_DATA_DIR: directory, COREAD_PROVIDER: 'custom', COREAD_API_KEY: 'fixture',
      COREAD_API_BASE: `http://127.0.0.1:${model.address().port}/v1`,
      COREAD_API_PATH: '/chat/completions', COREAD_MODEL: 'mock' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  await once(agent.stdout, 'data', { signal: AbortSignal.timeout(5_000) })
  const times = []
  for (let n = 0; n <= 30; n++) {
    const entry = { ...row(n), id: `sample-${n}`, content: `sample attempt ${n}`, timestamp: Date.now() }
    const arrival = once(model, 'inference', { signal: AbortSignal.timeout(5_000) })
    const start = performance.now()
    appendFileSync(input, JSON.stringify(entry) + '\n')
    const [time, payload] = await arrival
    times.push(time - start)
    assert.equal(payload.messages.at(-1).content, entry.content)
    for (let attempt = 0; +readFileSync(cursor) !== count + n + 1; attempt++) {
      assert.ok(attempt < 500, 'queue cursor did not advance')
      await delay(10)
    }
  }
  const [first, ...warm] = times
  warm.sort((a, b) => a - b)
  console.log(`queue pickup (${count} rows/log): first ${first.toFixed(3)} ms; median ${warm[14].toFixed(3)} ms; p95 ${warm[28].toFixed(3)} ms`)
} finally {
  if (agent && agent.exitCode === null && agent.signalCode === null) {
    const exited = once(agent, 'exit')
    agent.kill()
    await exited
  }
  model.close()
  model.closeAllConnections()
  rmSync(directory, { recursive: true, force: true })
}
