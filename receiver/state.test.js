import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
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
  const headers = { 'Content-Type': 'application/json', 'X-CoRead-Token': 'test-token' }
  const post = (route, body) => fetch(endpoint + route, { method: 'POST', headers, body: JSON.stringify(body) })
  const rows = [[], [], []]
  const files = ['annotations.jsonl', 'chat_input.jsonl', 'chat_output.jsonl']
  const readState = async (book, revision) => {
    const query = new URLSearchParams({ bookId: book })
    if (revision !== undefined) query.set('historyRevision', revision)
    const response = await fetch(`${endpoint}/state?${query}`, { headers })
    assert.equal(response.status, 200)
    return response.json()
  }
  const state = async book => (await readState(book)).messages.map(({ key, timestamp }) => [key, timestamp])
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
  const beforeReplacement = await readState('book-0', '')
  assert.equal((await readState('book-0', beforeReplacement.historyRevision)).historyUnchanged, true)
  await writeFile(`${target}.replace`, row('book-1'))
  await utimes(`${target}.replace`, atime, mtime)
  await rename(`${target}.replace`, target)
  assert.ok((await state('book-0')).every(([, time]) => time !== 1000))
  assert.deepEqual((await state('book-1')).at(-1), ['reply-0', 1000])
  const otherBook = await readState('book-1', beforeReplacement.historyRevision)
  assert.notEqual(otherBook.historyRevision, beforeReplacement.historyRevision)
  assert.deepEqual(otherBook.messages, (await readState('book-1')).messages)
  const afterReplacement = await readState('book-0', beforeReplacement.historyRevision)
  assert.notEqual(afterReplacement.historyRevision, beforeReplacement.historyRevision)
  assert.ok(!('historyUnchanged' in afterReplacement))
  assert.ok(!('historyRevision' in await readState('book-0')), 'the legacy response shape is unchanged')
  assert.equal((await post('/settings', { enabled: true })).status, 200)
  const metadataOnly = await readState('book-0', afterReplacement.historyRevision)
  assert.equal(metadataOnly.enabled, true)
  assert.equal(metadataOnly.historyUnchanged, true)
  assert.ok(!('messages' in metadataOnly))

  const exchanges = bookId => fetch(`${endpoint}/state?bookId=${bookId}&exchangeState=1`, { headers }).then(res => res.json()).then(state => state.exchanges)
  for (let seed = 0; seed < 12; seed++) {
    const context = { bookId: `book-retry-${seed}` }
    const route = seed % 2 ? '/chat' : '/annotation'
    const file = path.join(inbox, files[seed % 2])
    const id = `request:${seed}`
    const payload = { ...context, id, selectedText: `passage-${seed}`, content: `chat-${seed}` }
    const send = request => Promise.all(Array.from({ length: 2 + seed % 5 }, request))
    const originals = await send(() => post(route, payload))
    assert.ok(originals.every(response => response.status === 200))
    const requestId = `${route.slice(1)}:${id}`
    assert.deepEqual(await exchanges(context.bookId), { pending: [requestId], retryable: [] })
    if (seed === 0) {
      // Keep the failure visible while its input falls out of the last 100 rows.
      const older = Array.from({ length: 100 }, (_, i) => JSON.stringify({ ...context, role: 'assistant', timestamp: Date.now() + i }))
      await appendFile(target, older.join('\n') + '\n')
    }
    await appendFile(target, JSON.stringify({ ...context, role: 'assistant', requestId, timestamp: Date.now() + 100, kind: 'error' }) + '\n')
    assert.deepEqual(await exchanges(context.bookId), { pending: [], retryable: [requestId] })
    const retries = await send(() => post('/retry', { ...context, requestId }))
    assert.ok(retries.every(response => response.status === 200))
    const relevant = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(row => row.bookId === context.bookId)
    assert.equal(relevant.length, 2)
    assert.equal(relevant[0].id, id)
    assert.equal(relevant[1].retryOf, requestId)
    assert.ok(!(await exchanges(context.bookId)).retryable.includes(requestId))
    assert.equal(relevant[1].content ?? relevant[1].selectedText, payload[seed % 2 ? 'content' : 'selectedText'])
  }

  for (let seed = 0; seed < 8; seed++) {
    const creationId = `00000000-0000-0000-0000-${String(seed).padStart(12, '0')}`
    const draft = { creationId, name: `Profile ${seed}` }
    const created = await Promise.all([post('/characters', draft), post('/characters', draft)])
    assert.ok(created.every(response => response.status === 200))
    const [saved, replayed] = await Promise.all(created.map(response => response.json()))
    assert.deepEqual(saved, replayed)
    assert.equal(saved.revision, 1)
    const edits = ['first', 'second'].map(name => ({ ...saved, name }))
    const concurrent = await Promise.all(edits.map(edit => post('/characters', edit)))
    assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 409])
    const winner = concurrent.findIndex(response => response.status === 200)
    const updated = await concurrent[winner].json()
    assert.equal(updated.revision, 2)
    const replay = await post('/characters', edits[winner])
    assert.equal(replay.status, 200)
    assert.deepEqual(await replay.json(), updated)
  }
})

async function restartableReceiver(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-state-restart-'))
  const inbox = path.join(dir, 'inbox')
  const token = 'test-token'
  let receiver, exited, endpoint
  async function start() {
    receiver = spawn(process.execPath, ['receiver/index.js'], {
      env: { COREAD_DATA_DIR: dir, COREAD_PORT: '0', COREAD_AUTH_TOKEN: token },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    exited = once(receiver, 'exit')
    const [output] = await once(receiver.stdout, 'data')
    endpoint = output.toString().match(/http:\/\/127\.0\.0\.1:\d+/u)[0]
  }
  async function stop() {
    if (receiver?.exitCode === null && receiver.signalCode === null) receiver.kill()
    await exited
  }
  t.after(async () => {
    await stop()
    await rm(dir, { recursive: true })
  })
  return { inbox, token, start, stop, fetch: (route, options) => fetch(endpoint + route, options) }
}

test('a receiver-only restart sends changed history under the same row key', { timeout: 8_000 }, async t => {
  const { inbox, token, start, stop, fetch } = await restartableReceiver(t)
  const target = path.join(inbox, 'chat_output.jsonl')
  const reply = content => JSON.stringify({ bookId: 'restart-book', content, timestamp: 1 }) + '\n'
  await mkdir(inbox)
  await writeFile(target, reply('before restart'))
  await start()
  const state = async revision => {
    const query = new URLSearchParams({ bookId: 'restart-book', historyRevision: revision })
    const response = await fetch(`/state?${query}`, { headers: { 'X-CoRead-Token': token } })
    assert.equal(response.status, 200)
    return response.json()
  }
  const before = await state('')
  assert.ok(before.historyRevision)
  assert.deepEqual(before.messages.map(({ key, content }) => [key, content]), [['reply-0', 'before restart']])
  await stop()

  await writeFile(`${target}.replacement`, reply('after restart'))
  await rename(`${target}.replacement`, target)
  await start()
  const afterRestart = await state(before.historyRevision)
  assert.notEqual(afterRestart.historyRevision, before.historyRevision)
  assert.equal(afterRestart.historyUnchanged, undefined)
  assert.deepEqual(afterRestart.messages.map(({ key, content }) => [key, content]), [['reply-0', 'after restart']])
  const unchanged = await state(afterRestart.historyRevision)
  assert.equal(unchanged.historyUnchanged, true)
  assert.equal(unchanged.messages, undefined)
})

test('receiver holds reading content when an incompatible assistant is running', async t => {
  const { inbox, token, start, fetch } = await restartableReceiver(t)
  await start()
  const headers = { 'Content-Type': 'application/json', 'X-CoRead-Token': token }
  const bookId = 'fixture-book'
  const heartbeat = path.join(inbox, 'agent-status.json')
  await writeFile(heartbeat, JSON.stringify({ busy: false, updatedAt: Date.now() }))
  const state = async () => (await fetch(`/state?bookId=${bookId}&exchangeState=1`, { headers })).json()
  const post = (route, body) => fetch(`${route}?receipt=2`, { method: 'POST', headers, body: JSON.stringify({ bookId, ...body }) })
  assert.equal((await state()).agent, 'legacy')
  assert.equal((await post('/annotation', { id: 'share', selectedText: 'Passage' })).status, 412)
  assert.equal((await post('/chat', { id: 'chat', content: 'Follow-up' })).status, 412)
  assert.equal((await post('/retry', { requestId: 'chat:older' })).status, 412)
  assert.deepEqual((await state()).messages, [])

  await rm(heartbeat)
  const accepted = await (await post('/annotation', { id: 'share', selectedText: 'Passage' })).json()
  assert.equal(accepted.accepted.requestId, 'annotation:share')
  assert.deepEqual((await state()).exchanges.pending, ['annotation:share'])
})

test('receiver replays the first accepted body per stream across process restarts', { timeout: 8_000 }, async t => {
  const { inbox, token, start, stop, fetch } = await restartableReceiver(t)
  const headers = { 'Content-Type': 'application/json', 'X-CoRead-Token': token }
  const post = async (route, payload, expected = 200) => {
    const response = await fetch(route, { method: 'POST', headers, body: JSON.stringify(payload) })
    assert.equal(response.status, expected, `${route} ${JSON.stringify(payload)}`)
    assert.deepEqual(await response.json(), expected === 200 ? { ok: true } : { error: 'Invalid retry' })
  }
  const status = async (route, id) => {
    const response = await fetch(`/request-status?${new URLSearchParams({ kind: route.slice(1), id })}`, { headers })
    assert.equal(response.status, 200)
    return (await response.json()).accepted
  }
  const id = 'shared:id'
  const bookId = 'fixture-book'
  const alias = `${bookId}k0123456789abcdef`
  const streams = [
    { route: '/annotation', file: 'annotations.jsonl', field: 'selectedText', clock: 'receivedAt' },
    { route: '/chat', file: 'chat_input.jsonl', field: 'content', clock: 'timestamp' },
  ]
  const payload = (stream, bookId, version) => ({ id, bookId, chapter: 'First chapter', [stream.field]: `${version} ${stream.field}` })
  const read = async stream => (await readFile(path.join(inbox, stream.file), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  await start()
  for (const stream of streams) {
    assert.equal(await status(stream.route, id), null)
    await post(stream.route, payload(stream, alias, 'first'))
    await post(stream.route, payload(stream, bookId, 'changed'))
    assert.deepEqual((await read(stream)).map(row => [row.id, row.bookId, row[stream.field]]), [[id, bookId, `first ${stream.field}`]])
  }
  const originals = await Promise.all(streams.map(read))
  const target = path.join(inbox, 'chat_output.jsonl')
  for (const stream of streams) {
    const requestId = `${stream.route.slice(1)}:${id}`
    await post('/retry', { requestId, bookId }, 400)
    await appendFile(target, JSON.stringify({ bookId, requestId, kind: 'error', timestamp: Date.now() }) + '\n')
    await post('/retry', { requestId, bookId: 'other-book' }, 400)
  }
  assert.deepEqual(await Promise.all(streams.map(read)), originals)
  await stop()

  await start()
  for (const [index, stream] of streams.entries()) {
    const requestId = `${stream.route.slice(1)}:${id}`
    await post(stream.route, payload(stream, 'other-book', 'replayed'))
    assert.deepEqual(await status(stream.route, id), { requestId, bookId, bookTitle: '', chapter: 'First chapter',
      chapterUid: '', characterId: 'default' })
    assert.deepEqual(await read(stream), originals[index])
    await Promise.all([bookId, alias, bookId].map(bookId => post('/retry', { requestId, bookId })))
    const [original, retry, ...extra] = await read(stream)
    assert.deepEqual(extra, [])
    assert.deepEqual(original, originals[index][0])
    assert.match(retry.id, /^retry-[a-f0-9]{64}$/u)
    assert.ok(Number.isFinite(retry[stream.clock]) && retry[stream.clock] >= original[stream.clock])
    assert.deepEqual(retry, { ...original, id: retry.id, retryOf: requestId, [stream.clock]: retry[stream.clock] })
  }
  const afterRetries = await Promise.all(streams.map(read))
  assert.notEqual(afterRetries[0][1].id, afterRetries[1][1].id)
  await stop()

  await start()
  for (const stream of streams) await post('/retry', { requestId: `${stream.route.slice(1)}:${id}`, bookId })
  assert.deepEqual(await Promise.all(streams.map(read)), afterRetries)
})
