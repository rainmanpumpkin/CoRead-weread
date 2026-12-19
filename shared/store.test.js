import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { test as nodeTest } from 'node:test'
import { readerHistory } from '../receiver/history.js'
import { SQLITE_QUEUE_WAKE } from './data.js'

const sqlite = await import('node:sqlite').catch(error => {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error
})
const supported = Boolean(sqlite?.StatementSync.prototype.iterate)
const { conversationDatabase, importConversationStore, openConversationStore } = supported ? await import('./store.js') : {}
const sqliteRequired = { skip: !supported && 'requires the SQLite backend (Node 22.13+)' }

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-store-'))
  const inbox = path.join(dir, 'inbox')
  fs.mkdirSync(inbox)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, inbox, write: (name, content) => fs.writeFileSync(path.join(inbox, name), content) }
}

function migrate(root, ...args) {
  return spawnSync(process.execPath, [...process.execArgv, 'receiver/scripts/storage.js', ...args], {
    cwd: new URL('../', import.meta.url), env: { ...process.env, COREAD_DATA_DIR: root }, encoding: 'utf8',
  })
}

const lines = rows => rows.map(row => JSON.stringify(row)).join('\n')
const context = { bookId: 'book-a', chapter: '序', chapterUid: '101' }

nodeTest('SQLite enqueue signals new commits without making the signal part of persistence', sqliteRequired, t => {
  const { dir, inbox } = fixture(t)
  importConversationStore(dir, { rows: () => [], cursor: () => 0, books: () => [] })
  const store = openConversationStore(dir)
  t.after(() => store.close())
  const wake = path.join(inbox, SQLITE_QUEUE_WAKE)
  const row = { ...context, id: 'wake', content: 'first', timestamp: 1 }
  assert.equal(store.enqueue('chat', row), true)
  assert.equal(fs.readFileSync(wake, 'utf8'), '0')
  fs.unlinkSync(wake)
  assert.equal(store.enqueue('chat', row), false)
  assert.equal(fs.existsSync(wake), false)
  fs.mkdirSync(wake)
  const second = { ...row, id: 'no-signal', content: 'second' }
  assert.equal(store.enqueue('chat', second), true)
  const reader = openConversationStore(dir)
  t.after(() => reader.close())
  assert.deepEqual(reader.rows('chat'), [row, second])
})

nodeTest('CLI import preserves legacy projections, request lookup order, queue heads and archive round trip', sqliteRequired, t => {
  const { dir, inbox, write } = fixture(t)
  const annotation = { ...context, bookTitle: '测试书', selectedText: '第一段', receivedAt: 200 }
  const annotations = [annotation, { ...annotation, id: 'a-next', receivedAt: 100 }]
  const chat = { ...context, id: 'same', content: 'first', timestamp: 150 }
  const chats = [chat, { ...chat, content: 'last', timestamp: '200' }, { id: 'unbound', content: 'unbound' },
    { ...chat, id: '\ud800', timestamp: 0 }, { ...chat, id: '\ufffd', timestamp: 0 }]
  const replies = [{ ...context, requestId: 'annotation:legacy-0', timestamp: 200 },
    { ...context, requestId: 'chat:same', kind: 'error', timestamp: 200 },
    { ...context, requestId: 'chat:same', content: '101 answer', timestamp: 200 },
    { ...context, chapterUid: '102', content: '102 answer' },
    { ...context, chapterUid: undefined, content: 'unknown chapter UID' }]
  const names = ['annotations.jsonl', 'chat_input.jsonl', 'chat_output.jsonl']
  write(names[0], 'invalid line\n' + lines(annotations)) // valid unterminated row
  write(names[1], lines(chats))
  write(names[2], lines(replies))
  write('.agent_cursor', '0')
  write('.chat_input_cursor', '1')
  write('.auth-token', 'fixture token')
  write('settings.json', '{"enabled":true}')
  write('reading.json', '{"active":true}')
  write('agent-status.json', '{"busy":true}')
  const job = '00000000-0000-0000-0000-000000000000.json'
  fs.mkdirSync(path.join(inbox, 'character-jobs'))
  write(`character-jobs/${job}`, '{"timestamp":0,"result":{"content":"fixture"}}')
  const library = path.join(dir, 'books', context.bookId)
  fs.mkdirSync(library, { recursive: true })
  const takeaway = { ...context, takeaway: '第一条', timestamp: 1 }
  fs.writeFileSync(path.join(library, 'discussions.jsonl'), lines([takeaway]))
  const expectedHistory = readerHistory(...names.map(name => path.join(inbox, name)))

  assert.throws(() => openConversationStore(dir), /offline storage import/)
  const imported = migrate(dir, 'import')
  assert.equal(imported.status, 0, imported.stderr)
  assert.deepEqual(JSON.parse(imported.stdout).skipped, { annotation: 1, chat: 0, reply: 0, takeaways: 0 })
  assert.notEqual(migrate(dir, 'import').status, 0)
  assert.equal(fs.statSync(conversationDatabase(dir)).mode & 0o777, 0o600)
  const store = openConversationStore(dir)
  assert.deepEqual(store.history('book-a'), expectedHistory('book-a'))
  assert.deepEqual(store.history(''), expectedHistory(''))
  assert.equal(store.original('chat', 'same').content, 'first')
  assert.equal(store.request('chat', 'chat:same').content, 'last')
  assert.equal(store.original('chat', '\ud800').id, '\ud800')
  assert.equal(store.original('chat', '\ufffd').id, '\ufffd')
  assert.equal(store.lastReply('chat:same', 'success').content, '101 answer')
  assert.equal(store.lastReply('chat:same', 'error').kind, 'error')
  assert.equal(store.thread(context).at(-1).content, '101 answer')
  assert.equal(store.thread({ ...context, chapterUid: undefined }).at(-1).content, 'unknown chapter UID')
  assert.equal(store.latestInThread('annotation', context, row => row.receivedAt > 150).selectedText, '第一段')
  assert.equal(store.latestInThread('annotation', { ...context, chapterUid: '' }, () => true), undefined)
  assert.throws(() => store.enqueue('annotation', { ...annotation, id: 'legacy-0' }), { code: 'COREAD_ID_CONFLICT' })
  assert.equal(store.enqueue('chat', { ...chat, content: 'ignored replay' }), false)
  const head = store.next()
  assert.equal(head.requestId, 'annotation:legacy-0') // annotation wins the numeric tie
  assert.equal(head.completed, true)
  assert.equal(store.complete(head), true)
  assert.equal(store.next().requestId, 'annotation:a-next')
  assert.deepEqual(store.lastTakeaway(context.bookId), takeaway)
  assert.deepEqual([...store.recallRows()], [{ bookId: context.bookId, row: takeaway }])
  store.close()

  const destination = path.join(dir, 'exported')
  const exported = migrate(dir, 'export-legacy', destination)
  assert.equal(exported.status, 0, exported.stderr)
  const output = path.join(destination, 'inbox')
  const exportedHistory = readerHistory(...names.map(name => path.join(output, name)))
  assert.deepEqual(exportedHistory('book-a'), expectedHistory('book-a'))
  assert.deepEqual(exportedHistory(''), expectedHistory(''))
  const read = name => fs.readFileSync(path.join(output, name), 'utf8')
  assert.equal(read('.agent_cursor'), '1')
  assert.equal(read('.chat_input_cursor'), '1')
  assert.equal(read('.auth-token'), 'fixture token')
  assert.equal(read('settings.json'), '{"enabled":true}')
  assert.equal(read('reading.json'), '{"active":false}')
  assert.equal(read(`character-jobs/${job}`), '{"timestamp":0,"result":{"content":"fixture"}}')
  assert.equal(fs.existsSync(path.join(output, 'agent-status.json')), false)
  assert.equal(fs.statSync(path.join(output, '.auth-token')).mode & 0o777, 0o600)
  assert.notEqual(migrate(dir, 'export-legacy', destination).status, 0)
  assert.equal(fs.readFileSync(path.join(inbox, names[0]), 'utf8'), 'invalid line\n' + lines(annotations))
})

nodeTest('completion, note priority, replay and rollback use committed state across connections', sqliteRequired, t => {
  const { dir } = fixture(t)
  importConversationStore(dir, { rows: () => [], cursor: () => 0, books: () => [] })
  const first = openConversationStore(dir)
  const second = openConversationStore(dir)
  t.after(() => { first.close(); second.close() })
  const reply = { ...context, role: 'assistant', timestamp: 400, content: 'answer' }
  assert.equal(first.note(reply), true)
  const pending = { ...context, id: 'pending', timestamp: 100 }
  assert.equal(first.enqueue('chat', pending), true)
  assert.equal(second.enqueue('chat', pending), false)
  assert.equal(second.note(reply), false)
  const work = first.next()
  // Force the takeaway insert to fail after the reply insert has run.
  const broken = { ...context, takeaway: 'broken', impossible: 1n }
  assert.throws(() => first.complete(work, reply, broken), TypeError)
  assert.deepEqual(second.next(), work)
  assert.equal(second.lastReply(work.requestId), undefined)
  assert.equal(second.lastTakeaway(context.bookId), undefined)

  const takeaway = { ...context, takeaway: 'atomic takeaway', timestamp: 2 }
  assert.equal(second.complete(work, reply, takeaway), true)
  assert.equal(first.complete(work, reply, takeaway), false)
  assert.equal(first.next(), undefined)
  assert.equal(first.lastReply(work.requestId).content, reply.content)
  assert.deepEqual(first.lastTakeaway(context.bookId), takeaway)
  assert.equal(first.rows('reply').filter(row => row.requestId === work.requestId).length, 1)
  const visible = first.history(context.bookId)
  assert.equal(first.history(context.bookId), visible)
  second.append('chat', { bookId: 'elsewhere', id: 'other-book', timestamp: 2 })
  assert.equal(first.history(context.bookId), visible)
  assert.notEqual(first.history('elsewhere'), visible)
  assert.equal(second.complete(second.next(), reply), true)

  first.append('annotation', { ...context, id: 'answered-head', receivedAt: 200 })
  first.append('annotation', { ...context, id: 'older-after-head', receivedAt: 100 })
  first.append('reply', { ...reply, requestId: 'annotation:answered-head' })
  first.append('chat', { ...context, id: 'other-head', timestamp: 150 })
  assert.equal(first.next().requestId, 'chat:other-head')
  assert.equal(first.complete(first.next(), { ...reply, kind: 'error' }), true)
  assert.equal(first.next().completed, true)
  assert.equal(first.complete(first.next()), true)
  assert.equal(first.next().requestId, 'annotation:older-after-head')
})

nodeTest('a committed input replay does not need the writer lock', sqliteRequired, t => {
  const { dir } = fixture(t)
  importConversationStore(dir, { rows: () => [], cursor: () => 0, books: () => [] })
  const store = openConversationStore(dir)
  const writer = new sqlite.DatabaseSync(conversationDatabase(dir))
  t.after(() => { writer.close(); store.close() })
  const row = { ...context, id: 'replay', content: 'original', timestamp: 1 }
  assert.equal(store.enqueue('chat', row), true)
  writer.exec('BEGIN IMMEDIATE')
  try {
    assert.equal(store.enqueue('chat', { ...row, content: 'replayed' }), false)
    assert.deepEqual(store.original('chat', row.id), row)
  } finally {
    writer.exec('ROLLBACK')
  }
})

nodeTest('two processes racing from the same head publish only one terminal reply and takeaway', { ...sqliteRequired, timeout: 5000 }, async t => {
  const { dir } = fixture(t)
  importConversationStore(dir, { rows: () => [], cursor: () => 0, books: () => [] })
  const store = openConversationStore(dir)
  t.after(() => store.close())
  store.enqueue('chat', { ...context, id: 'race', timestamp: 1 })
  const code = `
    import { readSync, writeSync } from 'node:fs';
    import { openConversationStore } from ${JSON.stringify(new URL('./store.js', import.meta.url).href)};
    const store = openConversationStore(process.argv[1]);
    const work = store.next();
    writeSync(1, work.requestId);
    readSync(0, Buffer.alloc(1));
    const content = process.argv[2];
    const takeaway = { bookId: work.entry.bookId, takeaway: content };
    const completed = store.complete(work, { content, timestamp: 2 }, takeaway);
    writeSync(1, String(completed));
    store.close();
  `
  const workers = ['first', 'second'].map(content => {
    const child = spawn(process.execPath, [...process.execArgv, '--input-type=module', '-e', code, dir, content], {
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    return { child, content, exited: once(child, 'close'), output: () => output }
  })
  try {
    for (const { child, output } of workers) {
      if (!output()) await once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) })
      assert.equal(output(), 'chat:race')
    }
    for (const { child } of workers) child.stdin.end('x')
    assert.deepEqual(await Promise.all(workers.map(worker => worker.exited)), [[0, null], [0, null]])
    assert.deepEqual(workers.map(worker => worker.output()).sort(), ['chat:racefalse', 'chat:racetrue'])
    const winner = workers.find(worker => worker.output() === 'chat:racetrue').content
    assert.equal(store.next(), undefined)
    assert.deepEqual(store.rows('reply'), [{ requestId: 'chat:race', timestamp: 2, content: winner }])
    assert.equal(store.lastTakeaway(context.bookId).takeaway, winner)
  } finally {
    for (const { child } of workers) child.kill('SIGKILL')
    await Promise.all(workers.map(worker => worker.exited))
  }
})

nodeTest('failed migration does not publish a partial database or rewrite source data', sqliteRequired, t => {
  const { dir, inbox, write } = fixture(t)
  write('chat_input.jsonl', '{"id":"ch1","timestamp":1}\n')
  write('.chat_input_cursor', '2')
  const failed = migrate(dir, 'import')
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /past the end/)
  assert.deepEqual(fs.readdirSync(inbox).sort(), ['.chat_input_cursor', 'chat_input.jsonl'])
  write('.chat_input_cursor', 'damaged')
  assert.match(migrate(dir, 'import').stderr, /cursor is malformed/)
  write('.chat_input_cursor', '1')
  assert.equal(migrate(dir, 'import').status, 0)
  const store = openConversationStore(dir)
  assert.equal(store.next(), undefined)
  store.close()
})

nodeTest('import refuses orphaned SQLite sidecars without touching the legacy source or sidecars', sqliteRequired, t => {
  const { dir, inbox, write } = fixture(t)
  const chat = '{"id":"queued","timestamp":1}\n'
  write('chat_input.jsonl', chat)
  write('.chat_input_cursor', '0')
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = `conversation.sqlite${suffix}`
    const file = path.join(inbox, sidecar)
    if (suffix === '-shm') fs.symlinkSync('missing-fixture', file)
    else write(sidecar, 'orphaned fixture')

    const result = migrate(dir, 'import')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /SQLite sidecar/)
    assert.deepEqual(fs.readdirSync(inbox).sort(), ['.chat_input_cursor', 'chat_input.jsonl', sidecar])
    assert.equal(fs.readFileSync(path.join(inbox, 'chat_input.jsonl'), 'utf8'), chat)
    assert.equal(fs.readFileSync(path.join(inbox, '.chat_input_cursor'), 'utf8'), '0')
    if (suffix === '-shm') assert.equal(fs.readlinkSync(file), 'missing-fixture')
    else assert.equal(fs.readFileSync(file, 'utf8'), 'orphaned fixture')
    fs.renameSync(file, path.join(dir, sidecar))
  }

  const result = migrate(dir, 'import')
  assert.equal(result.status, 0, result.stderr)
  const store = openConversationStore(dir)
  try { assert.equal(store.next().requestId, 'chat:queued') } finally { store.close() }
})

nodeTest('import rechecks sidecars before publishing the staged database', sqliteRequired, t => {
  const { dir, inbox, write } = fixture(t)
  const sidecar = 'conversation.sqlite-wal'
  assert.throws(() => importConversationStore(dir, {
    *rows(kind) {
      if (kind === 'chat') {
        write(sidecar, 'late fixture')
        yield '{"id":"queued","timestamp":1}'
      }
    },
    cursor: () => 0,
    books: () => [],
  }), /SQLite sidecar/)
  assert.deepEqual(fs.readdirSync(inbox), [sidecar])
  assert.equal(fs.readFileSync(path.join(inbox, sidecar), 'utf8'), 'late fixture')
})

nodeTest('killing the importer around publication leaves the source intact and a clear restart path', sqliteRequired, async t => {
  for (const cut of ['before link', 'after link']) {
    await t.test(cut, { timeout: 5000 }, async childTest => {
      const { dir, inbox, write } = fixture(childTest)
      const file = 'chat_input.jsonl'
      const chat = { ...context, id: 'queued', timestamp: 1 }
      const raw = 'bad line\n' + JSON.stringify(chat)
      write(file, raw)
      const code = `
        import fs from 'node:fs';
        const link = fs.linkSync;
        const cut = ${JSON.stringify(cut)};
        fs.linkSync = function (...paths) {
          if (cut === 'after link') link(...paths);
          fs.writeSync(1, cut);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        };
        process.argv[2] = 'import';
        await import(${JSON.stringify(new URL('../receiver/scripts/storage.js', import.meta.url).href)});
      `
      await withPausedChild(dir, code, cut, () => {
        if (cut === 'before link') assert.throws(() => openConversationStore(dir), /offline storage import/)
      })
      assert.equal(fs.readFileSync(path.join(inbox, file), 'utf8'), raw)
      const retried = migrate(dir, 'import')
      if (cut === 'before link') assert.equal(retried.status, 0, retried.stderr)
      else assert.match(retried.stderr, /already exists/)
      const store = openConversationStore(dir)
      try {
        assert.deepEqual(store.rows('chat'), [chat])
        assert.equal(store.next().requestId, 'chat:queued')
      } finally { store.close() }
    })
  }
})

async function withPausedChild(dir, code, cut, checkVisible) {
  const child = spawn(process.execPath, [...process.execArgv, '--input-type=module', '-e', code, dir], {
    env: { ...process.env, COREAD_DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(child, 'exit')
  try {
    const [message] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) })
    assert.equal(message.toString(), cut)
    checkVisible()
  } finally {
    child.kill('SIGKILL')
    await exited
  }
}

nodeTest('process death exposes either the prior queue head or the entire terminal transaction', sqliteRequired, async t => {
  for (const cut of ['after reply', 'before commit', 'after commit']) {
    await t.test(cut, { timeout: 5000 }, child => verifyCrashCut(child, cut))
  }
})

async function verifyCrashCut(t, cut) {
  const { dir } = fixture(t)
  importConversationStore(dir, { rows: () => [], cursor: () => 0, books: () => [] })
  const store = openConversationStore(dir)
  t.after(() => store.close())
  store.enqueue('chat', { ...context, id: 'crash-work', timestamp: 1 })
  const work = store.next()
  const reply = { content: 'terminal reply', timestamp: 2 }
  const takeaway = { bookId: context.bookId, takeaway: 'synthetic' }
  const finished = cut === 'after commit'
  const code = `
    import { writeSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    import { openConversationStore } from ${JSON.stringify(new URL('./store.js', import.meta.url).href)};
    const store = openConversationStore(process.argv[1]);
    const cut = ${JSON.stringify(cut)};
    const pause = () => {
      writeSync(1, cut);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    if (cut === 'before commit') {
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (sql) {
        if (sql === 'COMMIT') pause();
        return exec.call(this, sql);
      };
    }
    store.complete(store.next(), ${JSON.stringify(reply)}, {
      ...${JSON.stringify(takeaway)},
      toJSON() {
        if (cut === 'after reply') pause();
        return ${JSON.stringify(takeaway)};
      }
    });
    if (cut === 'after commit') pause();
  `
  const checkVisible = () => {
    assert.deepEqual(store.next(), finished ? undefined : work)
    assert.deepEqual(store.lastReply(work.requestId), finished ? { ...reply, requestId: work.requestId } : undefined)
    assert.deepEqual(store.lastTakeaway(context.bookId), finished ? takeaway : undefined)
  }
  await withPausedChild(dir, code, cut, checkVisible)
  checkVisible()
  assert.equal(store.complete(work, reply, takeaway), !finished)
  assert.equal(store.rows('reply').filter(row => row.requestId === work.requestId).length, 1)
}

nodeTest('indexed finite history retains last 100 exactly across books, streams and many timestamp ties', sqliteRequired, t => {
  const { dir, inbox, write } = fixture(t)
  const kinds = ['annotations', 'chat_input', 'chat_output']
  for (const [stream, kind] of kinds.entries()) {
    write(`${kind}.jsonl`, lines(Array.from({ length: 400 }, (_, i) => ({ ...context,
      bookId: i % 5 ? 'book-ak0123456789abcdef' : 'book-b', id: i % 3 ? `${stream}-${i}` : undefined,
      timestamp: (i * 3 % 7) + 1, receivedAt: (i * 3 % 7) + 1, content: `fixture ${i}` }))))
  }
  const expected = readerHistory(...kinds.map(kind => path.join(inbox, `${kind}.jsonl`)))
  assert.equal(migrate(dir, 'import').status, 0)
  const store = openConversationStore(dir)
  for (const book of ['book-a', 'book-b', '']) assert.deepEqual(store.history(book), expected(book))
  const visible = store.history('book-a')
  store.append('chat', { ...context, timestamp: -1, content: 'out of view' })
  assert.equal(store.history('book-a'), visible)
  store.close()
})

nodeTest('legacy history reuses an unchanged projection and refreshes after writes on either connection', sqliteRequired, t => {
  const { dir, inbox, write } = fixture(t)
  const annotations = Array.from({ length: 101 }, (_, index) => ({ ...context, receivedAt: index + 1 }))
  const chats = [{ ...context, id: 'missing-time', content: 'legacy missing timestamp' }]
  const replies = [{ ...context, timestamp: null, content: 'null timestamp' }, { ...context, timestamp: '5', content: 'string timestamp' }]
  const files = ['annotations.jsonl', 'chat_input.jsonl', 'chat_output.jsonl']
  const rows = [annotations, chats, replies]
  rows.forEach((entries, stream) => write(files[stream], lines(entries)))
  const expected = readerHistory(...files.map(file => path.join(inbox, file)))
  assert.equal(migrate(dir, 'import').status, 0)
  const store = openConversationStore(dir)
  const writer = openConversationStore(dir)
  t.after(() => { writer.close(); store.close() })
  const book = context.bookId
  const first = store.history(book)
  assert.deepEqual(first, expected(book))

  // Checking array identity alone would also pass after needlessly rescanning.
  const all = sqlite.StatementSync.prototype.all
  let scans = 0
  sqlite.StatementSync.prototype.all = function (...args) {
    if (this.sourceSQL.endsWith('ORDER BY stream, ordinal')) scans++
    return all.apply(this, args)
  }
  try {
    assert.equal(store.history(book), first)
    assert.equal(scans, 0)
    writer.append('chat', { bookId: 'elsewhere', timestamp: 1000 })
    assert.equal(store.history(book), first)
    assert.equal(scans, 1)
    assert.equal(store.history(book), first)
    assert.equal(scans, 1)
  } finally {
    sqlite.StatementSync.prototype.all = all
  }

  for (const [connection, timestamp] of [[writer, 1000], [store, 1001]]) {
    const row = { ...context, timestamp, content: 'new visible reply' }
    connection.append('reply', row)
    replies.push(row)
    write(files[2], lines(replies))
    const messages = store.history(book)
    assert.notEqual(messages, first)
    assert.deepEqual(messages, expected(book))
    assert.equal(store.history(book), messages)
  }
})

nodeTest('import streams multi-chunk legacy lines without splitting UTF-8 or losing the final value', sqliteRequired, t => {
  const { dir, write } = fixture(t)
  const row = JSON.stringify({ id: 'long', timestamp: 1, content: '中'.repeat(100_000) })
  const last = '{"id":"at-eof","timestamp":2}'
  write('chat_input.jsonl', `${row}\r\n${'x'.repeat(200_000)}\n${last}`)
  const imported = migrate(dir, 'import')
  assert.equal(imported.status, 0, imported.stderr)
  assert.deepEqual(JSON.parse(imported.stdout).firstSkipped, [{ kind: 'chat', line: 2 }])
  const store = openConversationStore(dir)
  try {
    assert.deepEqual(store.rows('chat'), [JSON.parse(row), JSON.parse(last)])
  } finally { store.close() }
})
