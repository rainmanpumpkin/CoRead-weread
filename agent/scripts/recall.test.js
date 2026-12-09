import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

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
