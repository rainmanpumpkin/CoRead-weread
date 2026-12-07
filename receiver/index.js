#!/usr/bin/env node
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  AGENT_TIMEOUT_MS, READING_TIMEOUT_MS, appendJsonl, baseBookId, chapterKey, inbox, inboxDir,
  readJson, readJsonl, validBookId, writeJson,
} from '../shared/data.js'

const PORT = Number(process.env.COREAD_PORT || 7239)
const EXTENSION_ORIGIN = 'chrome-extension://gkndfnopaejfmdndamfeaomfekfmkhic'
const STATUS = inbox('agent-status.json')
const SETTINGS = inbox('settings.json')
const READING = inbox('reading.json')
const ANNOTATIONS = inbox('annotations.jsonl')
const CHAT_INPUT = inbox('chat_input.jsonl')
const CHAT_OUTPUT = inbox('chat_output.jsonl')

fs.mkdirSync(inboxDir, { recursive: true })

function settings() {
  return readJson(SETTINGS) || { enabled: false, enabledAt: 0 }
}

function agentStatus() {
  const status = readJson(STATUS)
  if (Date.now() - (status?.updatedAt || 0) > AGENT_TIMEOUT_MS) return 'offline'
  return status.busy ? 'working' : 'ready'
}

function conversation(bookId) {
  const messages = [
    ...readJsonl(ANNOTATIONS).map((entry, index) => ({
      key: `annotation-${index}`, role: 'annotation', content: `《${entry.bookTitle}》${entry.chapter || ''}`,
      selectedText: entry.selectedText, userNote: entry.userNote, timestamp: entry.receivedAt || entry.timestamp * 1000,
      bookId: baseBookId(entry.bookId), requestId: `annotation:${entry.id || `legacy-${index}`}`, retryOf: entry.retryOf,
    })),
    ...readJsonl(CHAT_INPUT).map((entry, index) => ({
      key: `user-${index}`, role: 'user', content: entry.content, timestamp: entry.timestamp,
      bookId: baseBookId(entry.bookId), requestId: `chat:${entry.id || `legacy-${index}`}`, retryOf: entry.retryOf,
    })),
    ...readJsonl(CHAT_OUTPUT).map((entry, index) => ({ ...entry, bookId: baseBookId(entry.bookId), key: `reply-${index}` })),
  ]
  return messages.filter(message => message.bookId === bookId)
    .sort((left, right) => left.timestamp - right.timestamp).slice(-100)
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(value))
}

async function readBody(req) {
  if (req.headers['content-type'] !== 'application/json') throw new Error('Expected JSON')
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > 48_000) throw new Error('Request is too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks))
}

function cleanText(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

function bookContext(data) {
  if (!validBookId(data.bookId)) return null
  const bookId = baseBookId(data.bookId) || data.bookId
  return {
    bookId,
    bookTitle: cleanText(data.bookTitle, 200),
    chapter: cleanText(data.chapter, 160),
    chapterUid: cleanText(data.chapterUid, 150),
  }
}

function recordReading(data, now) {
  if (!settings().enabled) return
  const previous = readJson(READING)
  if (typeof data.active !== 'boolean') return
  if (!data.active) {
    if (previous?.tabId === data.tabId) writeJson(READING, { ...previous, active: false, updatedAt: now })
    return
  }
  const context = bookContext(data)
  const location = cleanText(data.location, 150)
  if (!context || !chapterKey(context) || !location || !Number.isInteger(data.tabId)) return
  const samePage = previous?.active && previous.tabId === data.tabId && previous.bookId === context.bookId &&
    chapterKey(previous) === chapterKey(context) && previous.location === location && now - previous.updatedAt <= READING_TIMEOUT_MS
  writeJson(READING, {
    ...context, location, tabId: data.tabId, active: true, updatedAt: now,
    since: samePage ? previous.since : now,
  })
}

function recordMessage(file, data, message) {
  // A retry after a lost HTTP response must not enqueue a second model reply.
  const id = cleanText(data.id, 100)
  if (!id) return false
  if (!readJsonl(file).some(entry => entry.id === id)) appendJsonl(file, { ...message, id })
  return true
}

function retryMessage(data, now) {
  const failed = readJsonl(CHAT_OUTPUT).findLast(entry => entry.kind === 'error' && entry.requestId === data.requestId)
  if (!failed || baseBookId(failed.bookId) !== baseBookId(data.bookId)) return false
  const separator = failed.requestId.indexOf(':')
  const kind = failed.requestId.slice(0, separator)
  const file = kind === 'annotation' ? ANNOTATIONS : CHAT_INPUT
  const oldId = failed.requestId.slice(separator + 1)
  const original = readJsonl(file).find((entry, index) => (entry.id || `legacy-${index}`) === oldId)
  if (!original) return false
  const id = `retry-${createHash('sha256').update(failed.requestId).digest('hex')}`
  // Repeated clicks on the same failure refer to the same queued retry.
  return recordMessage(file, { id }, {
    ...original, retryOf: failed.requestId,
    ...(kind === 'annotation' ? { receivedAt: now } : { timestamp: now }),
  })
}

const server = http.createServer(async (req, res) => {
  // Only the bundled extension can send browser requests. The custom header is
  // mandatory even on GET so another website cannot make a simple local request.
  const origin = req.headers.origin
  if (req.headers.host !== `127.0.0.1:${server.address().port}`) return json(res, 403, { error: 'Forbidden' })
  if (origin && origin !== EXTENSION_ORIGIN) return json(res, 403, { error: 'Forbidden' })
  if (origin) res.setHeader('Access-Control-Allow-Origin', EXTENSION_ORIGIN)
  res.setHeader('Cache-Control', 'no-store')
  if (req.method === 'OPTIONS' && origin === EXTENSION_ORIGIN) {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-CoRead-Client',
    })
    return res.end()
  }
  if (req.headers['x-coread-client'] !== 'extension') return json(res, 403, { error: 'Forbidden' })
  if (req.method === 'GET' && req.url.startsWith('/state?')) {
    const bookId = baseBookId(new URL(req.url, 'http://localhost').searchParams.get('bookId'))
    return json(res, 200, { agent: agentStatus(), enabled: settings().enabled, messages: conversation(bookId) })
  }
  if (req.method === 'GET' && req.url === '/settings') return json(res, 200, { enabled: settings().enabled })
  if (req.method !== 'POST') return json(res, 404, { error: 'Not found' })

  let data
  try { data = await readBody(req) }
  catch { return json(res, 400, { error: 'Invalid request' }) }
  if (!data || typeof data !== 'object') return json(res, 400, { error: 'Invalid request' })

  try {
    const now = Date.now()
    switch (req.url) {
      case '/annotation': {
        const context = bookContext(data)
        const selectedText = cleanText(data.selectedText, 4_000)
        const userNote = cleanText(data.userNote, 4_000)
        if (!context || !selectedText || !recordMessage(ANNOTATIONS, data, { ...context, selectedText, userNote, receivedAt: now })) {
          return json(res, 400, { error: 'Invalid annotation' })
        }
        break
      }
      case '/chat': {
        const content = cleanText(data.content, 4_000)
        const context = bookContext(data) || {}
        if (!content || !recordMessage(CHAT_INPUT, data, { ...context, role: 'user', content, timestamp: now })) {
          return json(res, 400, { error: 'Invalid message' })
        }
        break
      }
      case '/retry':
        if (typeof data.requestId !== 'string' || !retryMessage(data, now)) {
          return json(res, 400, { error: 'Invalid retry' })
        }
        break
      case '/reading':
        recordReading(data, now)
        break
      case '/settings': {
        if (typeof data.enabled !== 'boolean') return json(res, 400, { error: 'Invalid setting' })
        const previous = settings()
        if (previous.enabled !== data.enabled) {
          // Reset the reading snapshot before enabling, so an old tab or passage
          // cannot spring back to life when the user opts in again.
          writeJson(READING, { active: false })
          writeJson(SETTINGS, { enabled: data.enabled, enabledAt: now })
        }
        break
      }
      default:
        return json(res, 404, { error: 'Not found' })
    }
    return json(res, 200, { ok: true })
  } catch (error) {
    console.error('[CoRead]', error.message)
    return json(res, 500, { error: 'Could not save request' })
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`CoRead receiver listening on http://127.0.0.1:${server.address().port}`)
  console.log(`Inbox: ${path.relative(process.cwd(), inboxDir) || '.'}`)
})
