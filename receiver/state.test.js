import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

test('state preserves book isolation, legacy keys, timestamp ties, and freshness across cached reads', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-state-'))
  const inbox = path.join(dir, 'inbox')
  await mkdir(inbox)
  const receiver = spawn(process.execPath, ['receiver/index.js'], {
    env: { ...process.env, COREAD_DATA_DIR: dir, COREAD_PORT: '0', COREAD_AUTH_TOKEN: 'test-token' }, stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(async () => {
    const exited = once(receiver, 'exit')
    receiver.kill()
    await exited
    await rm(dir, { recursive: true })
  })
  const [output] = await once(receiver.stdout, 'data')
  const endpoint = output.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0]
  const rows = [[], [], []]
  const files = ['annotations.jsonl', 'chat_input.jsonl', 'chat_output.jsonl']
  const state = async book => {
    const response = await fetch(`${endpoint}/state?bookId=${book}`, { headers: { 'X-CoRead-Client': 'extension', 'X-CoRead-Token': 'test-token' } })
    assert.equal(response.status, 200)
    return (await response.json()).messages.map(({ key, timestamp }) => [key, timestamp])
  }
  for (let batch = 0; batch < 4; batch++) {
    for (const [stream, prefix] of ['annotation', 'user', 'reply'].entries()) {
      const entries = Array.from({ length: 31 }, (_, offset) => {
        const index = batch * 31 + offset
        const book = `book-${(index + stream) % 2}`
        const timestamp = (index * (13 + stream)) % 71
        rows[stream].push({ book, key: `${prefix}-${index}`, timestamp })
        return JSON.stringify({ bookId: index % 3 ? book : `${book}k0123456789abcdef`, bookTitle: book, receivedAt: timestamp || 0, timestamp, content: 'text' })
      })
      await appendFile(path.join(inbox, files[stream]), entries.join('\n') + '\n')
    }
    for (const book of ['book-0', 'book-1']) {
      const expected = rows.flat().filter(row => row.book === book).sort((a, b) => a.timestamp - b.timestamp).slice(-100).map(row => [row.key, row.timestamp])
      assert.deepEqual(await state(book), expected)
      assert.deepEqual(await state(book), expected)
    }
  }
  const target = path.join(inbox, 'chat_output.jsonl')
  const row = bookId => JSON.stringify({ bookId, timestamp: 1000, content: 'replacement' }) + '\n'
  await writeFile(target, row('book-0'))
  const { atime, mtime } = await stat(target)
  assert.deepEqual((await state('book-0')).at(-1), ['reply-0', 1000])
  await writeFile(`${target}.replace`, row('book-1'))
  await utimes(`${target}.replace`, atime, mtime)
  await rename(`${target}.replace`, target)
  assert.ok((await state('book-0')).every(([, time]) => time !== 1000))
  assert.deepEqual((await state('book-1')).at(-1), ['reply-0', 1000])
})
