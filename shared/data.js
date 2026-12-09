import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dataDir = process.env.COREAD_DATA_DIR || fileURLToPath(new URL('../receiver/', import.meta.url))
export const booksDir = path.join(dataDir, 'books')
export const inboxDir = path.join(dataDir, 'inbox')
export const inbox = name => path.join(inboxDir, name)

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

export function writeJson(file, value) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 })
  fs.renameSync(`${file}.tmp`, file)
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

// Read [start, end) without decoding the bytes before `start`, so an append
// costs the added bytes instead of the whole log. The caller guarantees `start`
// is a newline boundary.
function readTail(file, start, end) {
  const fd = fs.openSync(file, 'r')
  const buffer = Buffer.allocUnsafe(end - start)
  let bytesRead
  try { bytesRead = fs.readSync(fd, buffer, 0, buffer.length, start) } finally { fs.closeSync(fd) }
  const tail = buffer.subarray(0, bytesRead)
  return { rows: parseLines(tail.toString('utf8')), size: start + bytesRead, complete: tail.length === 0 || tail[tail.length - 1] === newline }
}

export function readJsonl(file) {
  try {
    const { size, mtimeMs, ctimeMs, ino } = fs.statSync(file)
    const cached = jsonlCache.get(file)
    if (cached?.size === size && cached.mtimeMs === mtimeMs && cached.ctimeMs === ctimeMs && cached.ino === ino) return cached.rows
    if (cached?.ino === ino && cached.complete && size > cached.size) {
      // Only a file that previously ended on a newline has a valid byte offset.
      const tail = readTail(file, cached.size, size)
      if (tail.size > cached.size) {
        const rows = [...cached.rows, ...tail.rows]
        jsonlCache.set(file, { size: tail.size, mtimeMs, ctimeMs, ino, rows, complete: tail.complete })
        return rows
      }
    }
    const data = fs.readFileSync(file)
    const rows = parseLines(data.toString('utf8'))
    const complete = data.length === 0 || data[data.length - 1] === newline
    jsonlCache.set(file, { size, mtimeMs, ctimeMs, ino, rows, complete })
    return rows
  } catch {
    jsonlCache.delete(file)
    return emptyLog
  }
}

export function appendJsonl(file, value) {
  fs.appendFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600 })
}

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

export const AGENT_TIMEOUT_MS = 8_000
export const READING_TIMEOUT_MS = 6_000
