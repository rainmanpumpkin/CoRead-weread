import assert from 'node:assert/strict'
import { test } from 'node:test'
import { shareBefore, threadKey } from './threads.js'

test('indexed prior share matches a backward scan on each exact thread and keeps append order', () => {
  const suffix = 'k0123456789abcdef'
  const books = ['book-1', 'book-2', `book-1${suffix}`, undefined, '']
  const chapters = ['序', 'Chapter 2', undefined, '']
  const uids = ['101', '102', undefined]
  const characters = ['default', 'other', undefined]
  let seed = 7
  const integer = size => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % size
  }
  const pick = values => values[integer(values.length)]
  const row = () => ({ bookId: pick(books), chapter: pick(chapters), chapterUid: pick(uids), characterId: pick(characters),
    timestamp: pick([0.5, 1, 1.5, undefined]), receivedAt: pick([0, 500, 1000, 1500, undefined]) })
  const book = value => (value || '').replace(suffix, '')
  const chapter = value => value.chapter || value.chapterUid || ''
  for (let trial = 0; trial < 300; trial++) {
    const rows = Array.from({ length: 24 }, row)
    const query = { ...row(), timestamp: integer(2_000) }
    const expected = rows.findLast(entry => (entry.characterId || 'default') === (query.characterId || 'default') &&
      book(entry.bookId) === book(query.bookId) && chapter(entry) === chapter(query) &&
      (entry.chapterUid || '') === (query.chapterUid || '') && (entry.receivedAt || entry.timestamp * 1000) <= query.timestamp)
    const inThread = rows.filter(entry => threadKey(entry) === threadKey(query))
    assert.equal(shareBefore(inThread, query.timestamp), expected, `case ${trial}`)
  }
})

test('same-titled chapters cannot join through a title-only legacy row', () => {
  for (const chapter of ['序', '前言', 'Epilogue']) {
    const legacy = { bookId: 'book', chapter }
    const keys = ['', '101', '102'].map(chapterUid => threadKey({ ...legacy, chapterUid }))
    assert.equal(new Set(keys).size, 3)
    assert.equal(threadKey(legacy), keys[0])
  }
})
