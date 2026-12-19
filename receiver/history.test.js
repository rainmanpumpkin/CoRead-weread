import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { readerHistory } from './history.js'

test('indexed history equals the full stable sort after every generated append or replacement', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'coread-history-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const files = ['annotations', 'chats', 'replies'].map(name => path.join(directory, name))
  const actual = readerHistory(...files)
  const rows = [[], [], []]
  function oracle(book) {
    return rows.flatMap((stream, kind) => stream.flatMap((row, index) => {
      if (row.bookId.replace(/k0123456789abcdef$/, '') !== book) return []
      switch (kind) {
        case 0: return [{ key: `annotation-${index}`, role: 'annotation', content: `《${row.bookTitle}》${row.chapter || ''}`,
          selectedText: row.selectedText, userNote: row.userNote, timestamp: row.receivedAt || row.timestamp * 1000,
          bookId: book, requestId: `annotation:${row.id || `legacy-${index}`}`, retryOf: row.retryOf }]
        case 1: return [{ key: `user-${index}`, role: 'user', content: row.content, timestamp: row.timestamp,
          bookId: book, requestId: `chat:${row.id || `legacy-${index}`}`, retryOf: row.retryOf }]
        default: return [{ ...row, bookId: book, key: `reply-${index}` }]
      }
    })).sort((a, b) => a.timestamp - b.timestamp).slice(-100)
  }
  let seed = 413
  function integer(max) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % max
  }
  for (let step = 0; step < 90; step++) {
    const kind = integer(3)
    const batch = Array.from({ length: 25 + integer(80) }, (_, i) => {
      const book = integer(4)
      const timestamp = integer(7)
      return { bookId: `book-${book}${integer(2) ? 'k0123456789abcdef' : ''}`,
        ...(integer(2) ? { id: `${step}-${i}` } : {}), content: `回复 ${i}`, selectedText: '选段', chapter: '序',
        ...(book === 3 && integer(4) === 0 ? {} : { timestamp: integer(2) ? timestamp : String(timestamp), receivedAt: timestamp }),
      }
    })
    const data = batch.map(row => JSON.stringify(row)).join('\n') + '\n'
    if (step % 17 === 0) {
      writeFileSync(`${files[kind]}.new`, data)
      renameSync(`${files[kind]}.new`, files[kind])
      rows[kind] = batch
    } else {
      appendFileSync(files[kind], data)
      rows[kind].push(...batch)
    }
    for (let n = 0; n <= 4; n++) {
      const book = `book-${n}`
      assert.deepEqual(actual(book), oracle(book), `step=${step} book=${book}`)
    }
  }

  // Once one stream uses the legacy sort, even an append outside the other
  // stream's top 100 can change how V8 sorts the non-total order.
  for (const [kind, file] of files.entries()) {
    rows[kind] = kind === 1 ? [{ bookId: 'legacy-book', content: 'missing time' }]
      : Array.from({ length: 120 }, (_, timestamp) => ({ bookId: 'legacy-book', timestamp, receivedAt: timestamp }))
    writeFileSync(`${file}.new`, rows[kind].map(row => JSON.stringify(row)).join('\n') + '\n')
    renameSync(`${file}.new`, file)
  }
  const older = { bookId: 'legacy-book', timestamp: -1, receivedAt: -1 }
  const previous = actual('legacy-book')
  rows[0].push(older)
  appendFileSync(files[0], JSON.stringify(older) + '\n')
  assert.notEqual(actual('legacy-book'), previous)
  assert.deepEqual(actual('legacy-book'), oracle('legacy-book'))
})
