import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'

// Usage: node benchmarks/history.mjs [checkout] [rows per log]
const root = path.resolve(process.argv[2] || '.')
const count = Number(process.argv[3] || 100_000)
const directory = mkdtempSync(path.join(tmpdir(), 'coread-history-bench-'))
const token = 'synthetic-benchmark-token'
const logs = ['annotations', 'chat_input', 'chat_output']
const inbox = path.join(directory, 'inbox')
const passage = '他站在门口，并没有交出钥匙。'.repeat(5)

function row(index, bookId) {
  return { id: `sample-${index}`, bookId, timestamp: index, receivedAt: index,
    bookTitle: '测试书', chapter: '第一章', selectedText: passage, content: passage }
}

let child
try {
  mkdirSync(inbox)
  const corpus = Array.from({ length: count }, (_, i) => JSON.stringify(row(i, `book-${i % 7}`))).join('\n') + '\n'
  for (const log of logs) writeFileSync(path.join(inbox, `${log}.jsonl`), corpus)
  child = spawn(process.execPath, [path.join(root, 'receiver/index.js')], {
    env: { ...process.env, COREAD_DATA_DIR: directory, COREAD_AUTH_TOKEN: token, COREAD_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const lines = createInterface({ input: child.stdout })
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(5_000) })
  const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/u)?.[0]
  assert.ok(origin)
  const headers = { 'X-CoRead-Token': token, 'Content-Type': 'application/json' }
  async function request(url, body) {
    const start = performance.now()
    const response = await fetch(origin + url, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers })
    assert.equal(response.status, 200)
    const result = await response.json()
    return { elapsed: performance.now() - start, result }
  }
  const state = book => request(`/state?bookId=book-${book}`)
  const cold = await state(0)
  const timings = { warm: [], switchBook: [], afterAppend: [], chat: [], duplicate: [] }
  for (let i = 0; i < 40; i++) timings.warm.push((await state(0)).elapsed)
  for (let i = 0; i < 70; i++) timings.switchBook.push((await state(i % 7)).elapsed)
  for (let i = 1; i <= 40; i++) {
    const entry = row(count + i, 'book-0')
    appendFileSync(path.join(inbox, 'annotations.jsonl'), JSON.stringify(entry) + '\n')
    const { elapsed, result } = await state(0)
    assert.ok(result.messages.some(message => message.requestId === `annotation:${entry.id}`))
    timings.afterAppend.push(elapsed)
    timings.chat.push((await request('/chat', entry)).elapsed)
    timings.duplicate.push((await request('/chat', entry)).elapsed)
  }
  const round = n => Number(n.toFixed(3))
  console.log({ count, bytesPerLog: Buffer.byteLength(corpus), coldMs: round(cold.elapsed) })
  for (const [name, elapsed] of Object.entries(timings)) {
    elapsed.sort((a, b) => a - b)
    const quantile = p => round(elapsed[Math.ceil(elapsed.length * p) - 1])
    console.log(`${name}: median ${quantile(0.5)} ms; p95 ${quantile(0.95)} ms`)
  }
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }
  rmSync(directory, { recursive: true, force: true })
}
