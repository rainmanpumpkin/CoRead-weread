import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { annotationTime, baseBookId, requestId, rowId, SQLITE_QUEUE_WAKE, validBookId, writeJson } from './data.js'
import { threadKey } from '../agent/threads.js'
import { HISTORY_LIMIT, historyMessage } from '../receiver/history.js'

if (!StatementSync.prototype.iterate) throw new Error('The SQLite backend requires Node.js 22.13 or later')

export const conversationDatabase = dataDir => path.join(dataDir, 'inbox', 'conversation.sqlite')
const applicationId = 0x434f5244
const version = 1
const kinds = ['annotation', 'chat', 'reply']
const exportBatch = 1024

const schema = `
  CREATE TABLE entry (
    stream INTEGER NOT NULL,
    ordinal INTEGER NOT NULL,
    book TEXT NOT NULL,
    time REAL,
    request TEXT,
    original_id TEXT,
    explicit_id TEXT,
    section TEXT,
    error INTEGER NOT NULL,
    note INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (stream, ordinal)
  ) WITHOUT ROWID;
  CREATE INDEX entry_history ON entry (book, time, stream, ordinal);
  CREATE INDEX entry_history_legacy ON entry (book) WHERE time IS NULL;
  CREATE INDEX entry_request ON entry (stream, request, ordinal) WHERE request IS NOT NULL;
  CREATE INDEX entry_original ON entry (stream, original_id, ordinal) WHERE original_id IS NOT NULL;
  CREATE INDEX entry_explicit ON entry (stream, explicit_id) WHERE explicit_id IS NOT NULL;
  CREATE INDEX entry_thread ON entry (section, ordinal) WHERE stream = 2 AND error = 0;
  CREATE INDEX entry_input_thread ON entry (stream, section, ordinal) WHERE stream < 2;
  CREATE INDEX entry_note ON entry (ordinal) WHERE stream = 2 AND note = 1;

  CREATE TABLE cursor (stream INTEGER PRIMARY KEY, position INTEGER NOT NULL);
  CREATE TABLE library (position INTEGER PRIMARY KEY, book TEXT NOT NULL UNIQUE);
  CREATE TABLE takeaway (
    library_position INTEGER NOT NULL REFERENCES library(position),
    ordinal INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (library_position, ordinal)
  ) WITHOUT ROWID;
`

function streamNumber(kind) {
  const stream = kinds.indexOf(kind)
  if (stream < 0) throw new TypeError('Unknown conversation stream')
  return stream
}

// SQLite's UTF-8 binding replaces lone UTF-16 surrogates. Escaping first keeps
// equality identical to JS strings even for old, unconstrained identifiers.
const key = value => typeof value === 'string' ? JSON.stringify(value) : null
const fromRow = row => row && JSON.parse(row.payload)

function connect(file, { readOnly = false } = {}) {
  const db = new DatabaseSync(file, { readOnly })
  try {
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function transaction(db, operation, write = false) {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* A failed write can roll itself back. */ }
    throw error
  }
}

function inserts(db) {
  const entry = db.prepare(`INSERT INTO entry
    (stream, ordinal, book, time, request, original_id, explicit_id, section, error, note, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const library = db.prepare('INSERT INTO library (book) VALUES (?)')
  const takeaway = db.prepare('INSERT INTO takeaway VALUES (?, ?, ?)')
  return {
    entry(stream, ordinal, payload) {
      const row = JSON.parse(payload)
      if (row === null) throw new TypeError('Null conversation row cannot be projected')
      const time = Number(stream === 0 ? annotationTime(row) : row.timestamp)
      entry.run(stream, ordinal, key(baseBookId(row.bookId)), Number.isFinite(time) ? time : null,
        key(stream === 2 ? row.requestId : requestId(kinds[stream], row, ordinal)),
        stream === 2 ? null : key(rowId(row, ordinal)), stream === 2 ? null : key(row.id),
        key(threadKey(row)), Number(row.kind === 'error'), Number(row.kind === 'note'), payload)
    },
    library: book => library.run(key(book)).lastInsertRowid,
    takeaway: (position, ordinal, payload) => takeaway.run(position, ordinal, payload),
  }
}

export function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r')
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

function requireNoSidecars(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (fs.lstatSync(file + suffix, { throwIfNoEntry: false })) {
      throw new Error('SQLite sidecar already exists; preserve it and use a clean data root')
    }
  }
}

// The CLI supplies raw parsed JSONL lines, so import/export keeps distinctions
// such as a missing timestamp versus null, and does not renumber parsed rows.
// No runtime process reads from this staging database before promotion.
export function importConversationStore(dataDir, legacy) {
  const file = conversationDatabase(dataDir)
  if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error('Conversation database already exists')
  requireNoSidecars(file)
  const inbox = path.dirname(file)
  fs.mkdirSync(inbox, { recursive: true, mode: 0o700 })
  const staging = fs.mkdtempSync(path.join(inbox, '.conversation-import-'))
  const stagedFile = path.join(staging, path.basename(file))
  try {
    fs.closeSync(fs.openSync(stagedFile, 'wx', 0o600))
    const db = connect(stagedFile)
    try {
      transaction(db, () => {
        db.exec(schema)
        const insert = inserts(db)
        const cursor = db.prepare('INSERT INTO cursor VALUES (?, ?)')
        for (const [stream, kind] of kinds.entries()) {
          let ordinal = 0
          for (const payload of legacy.rows(kind)) insert.entry(stream, ordinal++, payload)
          if (stream !== 2) cursor.run(stream, legacy.cursor(kind, ordinal))
        }
        for (const book of legacy.books()) {
          const position = insert.library(book)
          let ordinal = 0
          for (const payload of legacy.takeaways(book)) insert.takeaway(position, ordinal++, payload)
        }
        db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${version}`)
      }, true)
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('Imported database failed integrity check')
      db.exec('PRAGMA journal_mode = WAL')
    } finally { db.close() }
    // Unlike rename, link cannot overwrite a database created by another import.
    requireNoSidecars(file)
    fs.linkSync(stagedFile, file)
    syncDirectory(inbox)
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

function project(bookId, { stream, ordinal, payload }) {
  return historyMessage(stream, JSON.parse(payload), ordinal, bookId)
}

function prepareStore(db, wakeFile) {
  const insert = inserts(db)
  const bookHasLegacyTime = db.prepare('SELECT 1 FROM entry WHERE book = ? AND time IS NULL LIMIT 1')
  const recentOrder = `FROM entry WHERE book = ? ORDER BY time DESC, stream DESC, ordinal DESC LIMIT ${HISTORY_LIMIT}`
  const recentKeys = db.prepare(`SELECT stream, ordinal ${recentOrder}`)
  const recentHistory = db.prepare(`SELECT stream, ordinal, payload ${recentOrder}`)
  const legacyHistory = db.prepare('SELECT stream, ordinal, payload FROM entry WHERE book = ? ORDER BY stream, ordinal')
  const historyVersion = db.prepare('SELECT data_version, total_changes() AS local_changes FROM pragma_data_version')
  const historyCache = new Map()
  const original = db.prepare('SELECT payload FROM entry INDEXED BY entry_original WHERE stream = ? AND original_id = ? ORDER BY ordinal LIMIT 1')
  const request = db.prepare('SELECT payload FROM entry WHERE stream = ? AND request = ? ORDER BY ordinal DESC LIMIT 1')
  const seenId = db.prepare('SELECT 1 FROM entry WHERE stream = ? AND explicit_id = ? LIMIT 1')
  const replyQueries = new Map(Object.entries({ any: '', error: 'AND error = 1', success: 'AND error = 0' })
    .map(([state, filter]) => [state, db.prepare(`SELECT payload FROM entry WHERE stream = 2 AND request = ? ${filter} ORDER BY ordinal DESC LIMIT 1`)]))
  const completed = db.prepare('SELECT 1 FROM entry WHERE stream = 2 AND request = ? LIMIT 1')
  const queued = db.prepare('SELECT 1 FROM entry JOIN cursor USING (stream) WHERE entry.stream = ? AND request = ? AND ordinal >= position LIMIT 1')
  const thread = db.prepare('SELECT payload FROM entry INDEXED BY entry_thread WHERE stream = 2 AND error = 0 AND section = ? ORDER BY ordinal DESC LIMIT ?')
  const inputThread = db.prepare('SELECT payload FROM entry INDEXED BY entry_input_thread WHERE stream < 2 AND stream = ? AND section = ? ORDER BY ordinal DESC')
  // Keep cursor (two rows) outermost even without SQLite planner statistics.
  const queueHeads = 'FROM cursor CROSS JOIN entry ON entry.stream = cursor.stream AND entry.ordinal = cursor.position'
  const heads = db.prepare(`SELECT entry.stream, entry.ordinal, entry.payload,
    EXISTS (SELECT 1 FROM entry AS reply WHERE reply.stream = 2 AND reply.request = entry.request) AS completed
    ${queueHeads} ORDER BY cursor.stream`)
  const pending = db.prepare(`SELECT 1 ${queueHeads} LIMIT 1`)
  const head = db.prepare('SELECT payload FROM cursor JOIN entry ON entry.stream = cursor.stream AND entry.ordinal = cursor.position WHERE cursor.stream = ? AND cursor.position = ?')
  const advance = db.prepare('UPDATE cursor SET position = position + 1 WHERE stream = ?')
  const cursor = db.prepare('SELECT position FROM cursor WHERE stream = ?')
  const nextOrdinal = db.prepare('SELECT COALESCE(MAX(ordinal) + 1, 0) AS ordinal FROM entry WHERE stream = ?')
  const rows = db.prepare('SELECT payload FROM entry WHERE stream = ? ORDER BY ordinal')
  const last = db.prepare('SELECT payload FROM entry WHERE stream = ? ORDER BY ordinal DESC LIMIT 1')
  const notes = db.prepare('SELECT payload FROM entry INDEXED BY entry_note WHERE stream = 2 AND note = 1 ORDER BY ordinal')
  const entryBatch = db.prepare('SELECT ordinal, payload FROM entry WHERE stream = ? AND ordinal >= ? ORDER BY ordinal LIMIT ?')
  const books = db.prepare('SELECT position, book FROM library ORDER BY position')
  const library = db.prepare('SELECT position FROM library WHERE book = ?')
  const lastTakeaway = db.prepare('SELECT ordinal, payload FROM takeaway WHERE library_position = ? ORDER BY ordinal DESC LIMIT 1')
  const takeawayBatch = db.prepare('SELECT ordinal, payload FROM takeaway WHERE library_position = ? AND ordinal >= ? ORDER BY ordinal LIMIT ?')

  function append(stream, row) {
    const { ordinal } = nextOrdinal.get(stream)
    insert.entry(stream, ordinal, JSON.stringify(row))
    return ordinal
  }

  function appendTakeaway(row) {
    if (!row?.takeaway || !validBookId(row.bookId)) return
    const position = library.get(key(row.bookId))?.position ?? insert.library(row.bookId)
    const previous = lastTakeaway.get(position)
    if (fromRow(previous)?.takeaway === row.takeaway) return
    insert.takeaway(position, (previous?.ordinal ?? -1) + 1, JSON.stringify(row))
  }

  function* payloads(query, group) {
    let ordinal = 0
    for (;;) {
      const batch = query.all(group, ordinal, exportBatch)
      for (const row of batch) yield row.payload
      if (batch.length < exportBatch) return
      ordinal = batch.at(-1).ordinal + 1
    }
  }

  function visible(book, identities, load, version) {
    const cached = historyCache.get(book)
    historyCache.delete(book)
    if (cached && identities.length === cached.identities.length && identities.every((entry, index) =>
      entry.stream === cached.identities[index].stream && entry.ordinal === cached.identities[index].ordinal)) {
      cached.version = version
      historyCache.set(book, cached)
      return cached.messages
    }
    const messages = load()
    if (historyCache.size === 16) historyCache.delete(historyCache.keys().next().value)
    historyCache.set(book, { identities, messages, version })
    return messages
  }

  return {
    close: () => db.close(),
    history(bookId) {
      const book = key(bookId)
      return transaction(db, () => {
        if (bookHasLegacyTime.get(book)) {
          // Read the connection's change counters inside the same snapshot as the rows.
          // SQLite's data_version only tracks other connections' commits.
          const { data_version, local_changes } = historyVersion.get()
          const version = `${data_version}:${local_changes}`
          const cached = historyCache.get(book)
          if (cached?.version === version) {
            historyCache.delete(book)
            historyCache.set(book, cached)
            return cached.messages
          }
          // JS subtraction involving undefined/NaN is not a total order.
          const records = legacyHistory.all(book).map(row => ({ stream: row.stream, ordinal: row.ordinal, message: project(bookId, row) }))
            .sort((left, right) => left.message.timestamp - right.message.timestamp).slice(-HISTORY_LIMIT)
          return visible(book, records, () => records.map(row => row.message), version)
        }
        return visible(book, recentKeys.all(book).reverse(), () => recentHistory.all(book).reverse().map(row => project(bookId, row)))
      })
    },
    append: (kind, row) => transaction(db, () => append(streamNumber(kind), row), true),
    enqueue(kind, row) {
      const stream = streamNumber(kind)
      if (stream === 2 || typeof row.id !== 'string' || !row.id) throw new TypeError('An input ID is required')
      const id = key(row.id)
      // Committed input IDs are permanent; replays don't need a write lock.
      if (seenId.get(stream, id)) return false
      const added = transaction(db, () => {
        if (seenId.get(stream, id)) return false
        if (original.get(stream, id) || completed.get(key(`${kind}:${row.id}`))) {
          const error = new Error('Request ID conflicts with a legacy request')
          error.code = 'COREAD_ID_CONFLICT'
          throw error
        }
        append(stream, row)
        return true
      }, true)
      if (added) {
        try { writeJson(wakeFile, 0) } catch { /* The agent also polls committed work. */ }
      }
      return added
    },
    original: (kind, id) => fromRow(original.get(streamNumber(kind), key(id))),
    request: (kind, id) => fromRow(request.get(streamNumber(kind), key(id))),
    isPending: (kind, id) => Boolean(queued.get(streamNumber(kind), key(id)) && !completed.get(key(id))),
    lastReply: (id, state = 'any') => fromRow(replyQueries.get(state).get(key(id))),
    thread(section, limit = 8) {
      const value = typeof section === 'string' ? section : threadKey(section)
      return thread.all(key(value), limit).reverse().map(fromRow)
    },
    latestInThread(kind, section, predicate) {
      const value = typeof section === 'string' ? section : threadKey(section)
      for (const stored of inputThread.iterate(streamNumber(kind), key(value))) {
        const row = fromRow(stored)
        if (predicate(row)) return row
      }
    },
    rows: kind => rows.all(streamNumber(kind)).map(fromRow),
    latest: kind => fromRow(last.get(streamNumber(kind))),
    notes: () => notes.all().map(fromRow),
    next() {
      const queue = heads.all().map(({ stream, ordinal, payload, completed: done }) => {
        const entry = JSON.parse(payload)
        const kind = kinds[stream]
        return { kind, entry, index: ordinal, requestId: requestId(kind, entry, ordinal), completed: Boolean(done) }
      })
      const annotation = queue.find(work => work.kind === 'annotation')
      const chat = queue.find(work => work.kind === 'chat')
      return annotation && (!chat || annotationTime(annotation.entry) <= chat.entry.timestamp) ? annotation : chat
    },
    complete(work, reply, takeaway) {
      const stream = streamNumber(work.kind)
      return transaction(db, () => {
        const entry = fromRow(head.get(stream, work.index))
        if (entry === undefined || requestId(work.kind, entry, work.index) !== work.requestId) return false
        if (!completed.get(key(work.requestId))) {
          if (!reply) throw new Error('A terminal reply is required to complete this work')
          append(2, { ...reply, requestId: work.requestId })
          appendTakeaway(takeaway)
        }
        advance.run(stream)
        return true
      }, true)
    },
    note(reply) {
      return transaction(db, () => {
        if (pending.get()) return false
        append(2, { ...reply, kind: 'note' })
        return true
      }, true)
    },
    lastTakeaway(bookId) {
      const book = library.get(key(bookId))
      return book && fromRow(lastTakeaway.get(book.position))
    },
    *recallRows() {
      const library = books.all().map(({ position, book }) => ({ position, bookId: JSON.parse(book) }))
      library.sort((left, right) => Buffer.compare(Buffer.from(left.bookId), Buffer.from(right.bookId)))
      for (const { position, bookId } of library) {
        for (const payload of payloads(takeawayBatch, position)) yield { bookId, row: JSON.parse(payload) }
      }
    },
    // Export is offline; a read transaction also makes the snapshot consistent
    // even if a connection still has the database open.
    exportLegacy(save) {
      return transaction(db, () => {
        for (const [stream, kind] of kinds.entries()) {
          save.rows(kind, payloads(entryBatch, stream))
          if (stream !== 2) save.cursor(kind, cursor.get(stream).position)
        }
        for (const { position, book } of books.all()) save.takeaways(JSON.parse(book), payloads(takeawayBatch, position))
      })
    },
  }
}

export function openConversationStore(dataDir, options) {
  const file = conversationDatabase(dataDir)
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile()) throw new Error('Conversation database unavailable; run the offline storage import first')
  const db = connect(file, options)
  try {
    if (db.prepare('PRAGMA application_id').get().application_id !== applicationId ||
      db.prepare('PRAGMA user_version').get().user_version !== version) throw new Error('Unsupported conversation database')
    return prepareStore(db, path.join(path.dirname(file), SQLITE_QUEUE_WAKE))
  } catch (error) {
    db.close()
    throw error
  }
}
