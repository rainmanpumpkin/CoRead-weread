import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { appendJsonl, baseBookId, chapterKey, indexLog, readJsonl, rowId, validBookId, writeJson } from './data.js'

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

// Reference implementation: everything the current reader promises about a log.
function fullParse(file) {
  const rows = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line) try { rows.push(JSON.parse(line)) } catch {}
  }
  return rows
}

function seeded(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function sampleRow(id, random) {
  return {
    id,
    timestamp: id,
    text: random() < 0.5 ? `选段 ${id}：一段带标点、emoji 🙂 和换行转义的读者附言` : `plain line ${id}`,
    ...(random() < 0.3 ? { nested: { takeaway: '「引用」', ok: true } } : {}),
  }
}

test('incremental jsonl reads always equal a full re-parse across appends, invalid lines, truncation and rewrites', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-jsonl-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const invalid = ['not json', '{"broken":', '[1, 2', '   ', 'undefined', '{\n"x":1}']
  for (let seed = 1; seed <= 25; seed++) {
    const random = seeded(seed)
    const file = path.join(dir, `log-${seed}.jsonl`)
    const getIndex = indexLog(file, (index, row) => index.set(row.id, row))
    let next = 0
    for (let step = 0; step < 40; step++) {
      const roll = random()
      if (roll < 0.14) {
        // Atomic full rewrite through rename, so the inode changes.
        const lines = Array.from({ length: Math.floor(random() * 5) }, () =>
          random() < 0.2 ? invalid[Math.floor(random() * invalid.length)] : JSON.stringify(sampleRow(next++, random)))
        await writeFile(`${file}.tmp`, lines.map(line => line + '\n').join(''))
        await rename(`${file}.tmp`, file)
      } else if (roll < 0.26) {
        // In-place truncation, sometimes cutting a UTF-8 sequence or a line.
        const current = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0)
        await writeFile(file, current.subarray(0, Math.floor(current.length * random() * 0.6)))
      } else if (roll < 0.33) {
        await writeFile(file, '')
      } else if (roll < 0.45) {
        // Several lines per append, including invalid JSON.
        const lines = Array.from({ length: 1 + Math.floor(random() * 4) }, () =>
          random() < 0.2 ? invalid[Math.floor(random() * invalid.length)] : JSON.stringify(sampleRow(next++, random)))
        fs.appendFileSync(file, lines.join('\n') + '\n')
      } else if (roll < 0.5) {
        // A fragment without a trailing newline: the last line is incomplete.
        fs.appendFileSync(file, JSON.stringify(sampleRow(next++, random)).slice(0, 3 + Math.floor(random() * 12)))
      } else {
        for (let count = 1 + Math.floor(random() * 3); count > 0; count--) appendJsonl(file, sampleRow(next++, random))
      }
      const expected = fullParse(file)
      assert.deepEqual(readJsonl(file), expected, `seed ${seed} step ${step}`)
      assert.deepEqual(getIndex(), new Map(expected.map(row => [row.id, row])))
    }
  }
})

test('append preserves unterminated legacy rows and isolates a damaged tail without changing its bytes', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-jsonl-tail-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const row = { text: '末尾的旧记录' }
  const tails = [Buffer.from(JSON.stringify(row)), Buffer.from([0x7b, 0x22, 0xe4, 0xb8])]
  const first = { text: 'previous legacy row' }
  const next = { id: 'new', text: 'new row' }
  for (const [index, tail] of tails.entries()) {
    const file = path.join(dir, `${index}.jsonl`)
    const prefix = Buffer.concat([Buffer.from(JSON.stringify(first) + '\n'), tail])
    const legacy = index === 0 ? [first, row] : [first]
    await writeFile(file, prefix)
    const getIndex = indexLog(file, (rows, value, ordinal) => rows.set(rowId(value, ordinal), value))
    assert.deepEqual(readJsonl(file), legacy)
    getIndex()

    appendJsonl(file, next)
    assert.deepEqual(fs.readFileSync(file), Buffer.concat([prefix, Buffer.from(`\n${JSON.stringify(next)}\n`)]))
    assert.deepEqual(readJsonl(file), [...legacy, next])
    assert.deepEqual([...getIndex()], [...legacy.map((value, ordinal) => [`legacy-${ordinal}`, value]), ['new', next]])
  }
})

test('appending returns a fresh array while unchanged files keep their identity', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-jsonl-id-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'log.jsonl')
  appendJsonl(file, { id: 1 })
  const first = readJsonl(file)
  assert.deepEqual(first, [{ id: 1 }])
  assert.equal(readJsonl(file), first)
  appendJsonl(file, { id: 2 })
  const second = readJsonl(file)
  assert.notEqual(second, first)
  assert.deepEqual(second, [{ id: 1 }, { id: 2 }])
  assert.deepEqual(first, [{ id: 1 }], 'the cached array must not be mutated')
})

test('a same-size in-place change is detected through the file timestamps', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-jsonl-same-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'log.jsonl')
  await writeFile(file, '{"v":1}\n')
  assert.deepEqual(readJsonl(file), [{ v: 1 }])
  await new Promise(resolve => setTimeout(resolve, 5))
  await writeFile(file, '{"v":2}\n')
  assert.deepEqual(readJsonl(file), [{ v: 2 }])
})

test('counterexamples: chapter titles can collide and growing rewrites can keep an old prefix', async t => {
  for (const chapter of ['序', '前言', 'Epilogue']) {
    assert.equal(chapterKey({ chapter, chapterUid: '101' }), chapterKey({ chapter, chapterUid: '102' }))
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-jsonl-prefix-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'log.jsonl')
  await writeFile(file, '{"v":1}\n')
  assert.deepEqual(readJsonl(file), [{ v: 1 }])
  await writeFile(file, '{"v":2}\n{"v":3}\n')
  assert.notDeepEqual(readJsonl(file), fullParse(file))
})
