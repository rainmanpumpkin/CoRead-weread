import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { recall } from './recall.js'

test('cross-book recall excludes the current book by base ID or legacy title', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-recall-'))
  t.after(() => rm(dir, { recursive: true }))
  const records = [
    ['current', '当前书', 'BASE_ONLY'],
    ['currentk0123456789abcdef', '别名', 'SUFFIX_ONLY'],
    ['old-book-id', '当 前 书', 'TITLE_ONLY'],
    ['other-book', '另一本书', 'KEPT'],
  ]
  for (const [id, bookTitle, marker] of records) {
    const folder = path.join(dir, 'books', id)
    await mkdir(folder, { recursive: true })
    await writeFile(path.join(folder, 'discussions.jsonl'), JSON.stringify({ bookTitle, takeaway: `共同主题 ${marker}` }) + '\n')
  }
  for (const suffix of ['', 'k0123456789abcdef', 'kabcdef987654321001ab']) {
    const script = new URL('./recall.js', import.meta.url).pathname
    const { stdout } = await promisify(execFile)(process.execPath, [script, '共同主题'], {
      env: { ...process.env, COREAD_DATA_DIR: dir, COREAD_EXCLUDE_BOOK_ID: `current${suffix}`, COREAD_EXCLUDE_BOOK_TITLE: '当前书' },
    })
    assert.match(stdout, /KEPT/u)
    assert.doesNotMatch(stdout, /(?:BASE|SUFFIX|TITLE)_ONLY/u)
  }
})

test('bounded recall agrees with a stable full ranking, including ties and repeated query words', () => {
  const words = ['凭证', '信任', '交换', '选择']
  for (let seed = 1; seed <= 48; seed++) {
    let state = seed
    const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 12
    const rows = Array.from({ length: 40 }, (_, index) => ({ bookId: `book-${index % 4}`,
      row: { bookTitle: `书 ${index}`, chapter: '序', takeaway: `${words.filter(() => next() % 2).join(' ')} #${index}` } }))
    const query = Array.from({ length: 1 + next() % 6 }, () => words[next() % words.length])
    const excluded = `book-${next() % 4}`
    const expected = rows.filter(entry => entry.bookId !== excluded).map(({ row }) => ({ row,
      score: query.reduce((count, keyword) => count + Number(row.takeaway.includes(keyword)), 0) }))
      .filter(entry => entry.score > 0).sort((left, right) => right.score - left.score).slice(0, 3)
      .map(({ row }) => `《${row.bookTitle}》·${row.chapter}：${row.takeaway}`)
    assert.deepEqual(recall(query.join(' '), { bookId: excluded }, { recallRows: () => rows }), expected, `seed ${seed}`)
  }
})
