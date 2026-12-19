import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const dataDir = path.resolve(process.env.COREAD_DATA_DIR || fileURLToPath(new URL('../receiver/', import.meta.url)))
export const booksDir = path.join(dataDir, 'books')
export const inboxDir = path.join(dataDir, 'inbox')
export const inbox = name => path.join(inboxDir, name)
export const SQLITE_QUEUE_WAKE = '.conversation-wake'

export function loadSqliteStore() {
  return import('./store.js').catch(error => {
    if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error
    throw new Error('The SQLite backend requires Node.js 22.13 or later')
  })
}

export async function configuredConversationStore() {
  const backend = process.env.COREAD_STORAGE || 'jsonl'
  if (backend === 'sqlite') {
    const { openConversationStore } = await loadSqliteStore()
    return openConversationStore(dataDir)
  }
  if (backend !== 'jsonl') throw new Error('COREAD_STORAGE must be jsonl or sqlite')
  if (fs.existsSync(inbox('conversation.sqlite'))) throw new Error('Conversation database found; set COREAD_STORAGE=sqlite')
  return null
}

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

export function writeJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    fs.renameSync(temporary, file)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

const jsonlCache = new Map()
const emptyLog = Object.freeze([])
const newline = 0x0a

function parseLines(text) {
  const rows = []
  for (const line of text.split('\n')) {
    if (line) try { rows.push(JSON.parse(line)) } catch {}
  }
  return rows
}

function readRange(fd, start, end) {
  const buffer = Buffer.allocUnsafe(end - start)
  let offset = 0
  while (offset < buffer.length) {
    const bytes = fs.readSync(fd, buffer, offset, buffer.length - offset, start + offset)
    if (!bytes) throw new Error('Log shortened while reading')
    offset += bytes
  }
  return buffer
}

// Internal, synchronous view: callers must not mutate or retain it as a snapshot.
// Identity is stable across appends; a rebuild replaces the array.
export function logRows(file) {
  let fd
  try {
    const stat = fs.statSync(file)
    const cached = jsonlCache.get(file)
    if (cached?.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs &&
      cached.ino === stat.ino && cached.dev === stat.dev) return cached.rows
    fd = fs.openSync(file, 'r')
    const { size, mtimeMs, ctimeMs, ino, dev } = fs.fstatSync(fd)
    const append = cached?.ino === ino && cached.dev === dev && cached.complete && size > cached.size
    const data = readRange(fd, append ? cached.size : 0, size)
    const added = parseLines(data.toString('utf8'))
    const rows = append ? cached.rows : added
    if (append) for (const row of added) rows.push(row)
    const complete = data.length === 0 || data[data.length - 1] === newline
    jsonlCache.set(file, { size, mtimeMs, ctimeMs, ino, dev, rows, complete })
    return rows
  } catch {
    jsonlCache.delete(file)
    return emptyLog
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

export function readJsonl(file) {
  const rows = logRows(file)
  const cached = jsonlCache.get(file)
  return cached ? (cached.snapshot ??= rows.slice()) : rows
}

// Rebuild on replacement; replay only the newly parsed rows on append.
export function indexLog(file, add, create = () => new Map()) {
  let indexed
  let count = 0
  let index
  return () => {
    const rows = logRows(file)
    if (rows !== indexed) {
      indexed = rows
      count = 0
      index = create()
    }
    for (; count < rows.length; count++) add(index, rows[count], count)
    return index
  }
}

export function appendJsonl(file, value) {
  const line = JSON.stringify(value) + '\n'
  const fd = fs.openSync(file, 'a+', 0o600)
  try {
    const { size } = fs.fstatSync(fd)
    // Keep an existing EOF row (or damaged fragment) separate from the new record.
    const separator = size && readRange(fd, size - 1, size)[0] !== newline ? '\n' : ''
    fs.appendFileSync(fd, separator + line)
  } finally {
    fs.closeSync(fd)
  }
}

export const rowId = (row, index) => row.id || `legacy-${index}`
export const requestId = (kind, row, index) => `${kind}:${rowId(row, index)}`
export const annotationTime = row => row.receivedAt || row.timestamp * 1000

export function validBookId(id) {
  return typeof id === 'string' && /^[a-z\d_-]{1,150}$/i.test(id)
}

export function baseBookId(id) {
  const value = String(id || '')
  return value.replace(/(?:k[0-9a-f]{16,})+$/i, '') || value
}

export function chapterKey({ chapter, chapterUid }) {
  return chapter || chapterUid || ''
}

// A title-only legacy row cannot identify a UID-bearing active chapter.
export function sameReadingChapter(left, right) {
  return chapterKey(left) === chapterKey(right) && (left.chapterUid || '') === (right.chapterUid || '')
}

export const AGENT_TIMEOUT_MS = 8_000
export const READING_TIMEOUT_MS = 6_000
