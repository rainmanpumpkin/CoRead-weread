import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { appendJsonl, baseBookId, validBookId, writeJson } from './data.js'

test('normalizing WeRead suffixes preserves a nonempty, stable book key', () => {
  for (let n = 0; n < 160; n++) {
    const suffix = `k${n.toString(16).padStart(16 + n % 24, '0')}`
    const canonical = `book-${n}`
    for (const id of [canonical, canonical + suffix, suffix, canonical + suffix + suffix, suffix + suffix]) {
      assert.ok(validBookId(id))
      const normalized = baseBookId(id)
      assert.ok(validBookId(normalized))
      assert.equal(baseBookId(normalized), normalized)
      if (id.startsWith(canonical)) assert.equal(normalized, canonical)
    }
  }
})

test('new data files are owner-only', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-mode-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const json = path.join(dir, 'state.json')
  const jsonl = path.join(dir, 'log.jsonl')
  writeJson(json, { ok: true })
  appendJsonl(jsonl, { ok: true })
  for (const file of [json, jsonl]) assert.equal((await stat(file)).mode & 0o777, 0o600)
})
