import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { STALE_JOB_MAX_AGE_MS, STALE_TMP_MAX_AGE_MS, sweepStaleFiles } from './sweep.js'

const exists = file => access(file).then(() => true, () => false)

test('startup sweep removes only stale jobs and orphaned temp files', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'coread-sweep-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const inbox = path.join(root, 'inbox')
  const jobs = path.join(inbox, 'character-jobs')
  const books = path.join(root, 'books')
  const bookDir = path.join(books, 'book-1')
  await mkdir(jobs, { recursive: true })
  await mkdir(bookDir, { recursive: true })

  const now = Date.now()
  const stale = new Date(now - STALE_JOB_MAX_AGE_MS - 60_000)
  const fresh = new Date(now - 60_000)
  const staleTmp = new Date(now - STALE_TMP_MAX_AGE_MS - 60_000)
  const files = {
    staleJob: path.join(jobs, 'old.json'),
    freshJob: path.join(jobs, 'fresh.json'),
    staleNote: path.join(jobs, 'old.txt'),
    staleInboxTmp: path.join(inbox, 'chat_output.jsonl.tmp'),
    staleBookTmp: path.join(bookDir, 'discussions.jsonl.tmp'),
    freshTmp: path.join(inbox, 'settings.json.tmp'),
  }
  for (const file of Object.values(files)) await writeFile(file, '{"private":"data"}')
  await utimes(files.staleJob, stale, stale)
  await utimes(files.staleNote, stale, stale)
  await utimes(files.freshJob, fresh, fresh)
  await utimes(files.staleInboxTmp, staleTmp, staleTmp)
  await utimes(files.staleBookTmp, staleTmp, staleTmp)
  await utimes(files.freshTmp, fresh, fresh)

  const removed = sweepStaleFiles({ jobsDir: jobs, tmpDirs: [inbox, books], now })

  assert.deepEqual(removed, { jobs: 1, tmp: 2 })
  assert.equal(await exists(files.staleJob), false)
  assert.equal(await exists(files.staleInboxTmp), false)
  assert.equal(await exists(files.staleBookTmp), false)
  assert.equal(await exists(files.freshJob), true)
  assert.equal(await exists(files.freshTmp), true)
  assert.equal(await exists(files.staleNote), true)
})

test('startup sweep tolerates missing directories', () => {
  assert.deepEqual(sweepStaleFiles({
    jobsDir: path.join(tmpdir(), 'coread-missing-jobs'),
    tmpDirs: [path.join(tmpdir(), 'coread-missing-inbox')],
  }), { jobs: 0, tmp: 0 })
})
