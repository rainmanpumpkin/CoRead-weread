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

export function readJsonl(file) {
  try {
    const { size, mtimeMs, ctimeMs, ino } = fs.statSync(file)
    const cached = jsonlCache.get(file)
    if (cached?.size === size && cached.mtimeMs === mtimeMs && cached.ctimeMs === ctimeMs && cached.ino === ino) return cached.rows
    const rows = []
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (line) try { rows.push(JSON.parse(line)) } catch {}
    }
    jsonlCache.set(file, { size, mtimeMs, ctimeMs, ino, rows })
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
