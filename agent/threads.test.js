import assert from 'node:assert/strict'
import { test } from 'node:test'
import { earlierShare, threadKey, threadTarget } from './threads.js'

// The predicate that `answer()` used before the direct field comparison.
function oldMatches(row, entry) {
  return (row.receivedAt || row.timestamp * 1000) <= entry.timestamp && threadKey(row) === threadKey(entry)
}

const pick = (rows, predicate) => rows.findLast(predicate)

test('lastShare picks the same row as the serialized thread-key scan', () => {
  const entry = { bookId: 'book-1', chapter: 'Chapter 1', chapterUid: '101', characterId: 'default', timestamp: 1_000 }
  const rows = [
    // Earlier share in the same thread, timestamp only.
    { bookId: 'book-1', chapter: 'Chapter 1', characterId: 'default', timestamp: 500 },
    // Tie with the next row: findLast must take the later array position.
    { bookId: 'book-1', chapter: 'Chapter 1', characterId: 'default', receivedAt: 900, timestamp: 100 },
    { bookId: 'book-1', chapter: 'Chapter 1', characterId: 'default', receivedAt: 900, timestamp: 200 },
    // Different thread: book, chapter and character are all separate axes.
    { bookId: 'book-2', chapter: 'Chapter 1', characterId: 'default', receivedAt: 950 },
    { bookId: 'book-1', chapter: 'Chapter 2', characterId: 'default', receivedAt: 950 },
    { bookId: 'book-1', chapter: 'Chapter 1', characterId: 'other', receivedAt: 950 },
    // WeRead suffix collapses to the same base book.
    { bookId: 'book-1k0123456789abcdef', chapter: 'Chapter 1', characterId: 'default', receivedAt: 990 },
  ]
  const target = threadTarget(entry)
  const expected = pick(rows, row => oldMatches(row, entry))
  assert.equal(pick(rows, row => earlierShare(row, entry, target)), expected)
  assert.equal(expected.receivedAt, 990)

  for (const timestamp of [500, 899, 900, 989, 990, 991, 1_000, 2_000]) {
    const probe = { ...entry, timestamp }
    assert.equal(pick(rows, row => earlierShare(row, probe, threadTarget(probe))),
      pick(rows, row => oldMatches(row, probe)), `timestamp ${timestamp}`)
  }
})

test('lastShare keeps timestamp fallback, future-row and chapterUid behaviour', () => {
  const cases = [
    { entry: { chapter: 'Chapter 1', chapterUid: '101' }, row: { chapter: undefined, chapterUid: '101' } },
    { entry: { chapter: 'Chapter 1', chapterUid: '101' }, row: { chapter: 'Chapter 1', chapterUid: '999' } },
    { entry: { chapter: undefined, chapterUid: '101' }, row: { chapter: 'Chapter 1', chapterUid: '101' } },
    { entry: { chapter: 'Chapter 1' }, row: { chapter: 'Chapter 1', chapterUid: '101' } },
  ]
  for (const { entry, row } of cases) {
    assert.equal(earlierShare({ ...row, receivedAt: 1 }, { ...entry, timestamp: 1 }, threadTarget(entry)),
      oldMatches({ ...row, receivedAt: 1 }, { ...entry, timestamp: 1 }))
  }

  const entry = { bookId: 'b', chapter: 'c', characterId: 'x', timestamp: 100 }
  // receivedAt 0 must fall back to timestamp * 1000, as before.
  assert.equal(earlierShare({ bookId: 'b', chapter: 'c', characterId: 'x', receivedAt: 0, timestamp: 0.05 }, entry, threadTarget(entry)), true)
  assert.equal(earlierShare({ bookId: 'b', chapter: 'c', characterId: 'x', receivedAt: 0, timestamp: 0.2 }, entry, threadTarget(entry)), false)
  assert.equal(earlierShare({ bookId: 'b', chapter: 'c', characterId: 'x', timestamp: undefined }, entry, threadTarget(entry)), false)
})

test('threadTarget serializes to the canonical threadKey for random rows', () => {
  let seed = 7
  const random = () => ((seed = (seed * 1103515245 + 12345) % 0x80000000) / 0x80000000)
  const books = ['book-1', 'book-2', 'book-1k0123456789abcdef', undefined, '']
  const chapters = ['Chapter 1', 'Chapter 2', undefined, '']
  const uids = ['101', '102', undefined]
  const characters = ['default', 'other', undefined, 'x']
  for (let i = 0; i < 300; i++) {
    const count = Math.floor(random() * 6)
    const rows = Array.from({ length: count }, () => {
      const row = {}
      const pickFrom = values => values[Math.floor(random() * values.length)]
      row.bookId = pickFrom(books)
      row.chapter = pickFrom(chapters)
      row.chapterUid = pickFrom(uids)
      row.characterId = pickFrom(characters)
      if (random() < 0.6) row.receivedAt = Math.floor(random() * 2_000)
      row.timestamp = Math.floor(random() * 2_000)
      return row
    })
    const entry = { bookId: books[Math.floor(random() * books.length)], chapter: chapters[Math.floor(random() * chapters.length)],
      chapterUid: uids[Math.floor(random() * uids.length)], characterId: characters[Math.floor(random() * characters.length)],
      timestamp: Math.floor(random() * 2_000) }
    const target = threadTarget(entry)
    assert.equal(JSON.stringify([target.characterId, target.bookId, target.chapter]), threadKey(entry))
    assert.equal(pick(rows, row => earlierShare(row, entry, target)), pick(rows, row => oldMatches(row, entry)), `case ${i}`)
  }
})
