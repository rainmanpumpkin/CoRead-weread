#!/usr/bin/env node
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  AGENT_TIMEOUT_MS, READING_TIMEOUT_MS, appendJsonl, baseBookId, chapterKey, inbox, inboxDir,
  readJson, readJsonl, validBookId, writeJson,
} from '../shared/data.js'
import {
  activeCharacter, characterFields, characterId, characterJobFile, characters, characterSummary,
  CHARACTERS_FILE, CHARACTER_JOBS, DEFAULT_CHARACTER, findCharacter, text,
} from '../shared/characters.js'
import { sweepStaleFiles } from '../shared/sweep.js'

// Runtime data is private; keep new files and directories owner-only.
process.umask(0o077)

const PORT = Number(process.env.COREAD_PORT || 7239)
const EXTENSION_ORIGIN = 'chrome-extension://gkndfnopaejfmdndamfeaomfekfmkhic'
const STATUS = inbox('agent-status.json')
const SETTINGS = inbox('settings.json')
const READING = inbox('reading.json')
const ANNOTATIONS = inbox('annotations.jsonl')
const CHAT_INPUT = inbox('chat_input.jsonl')
const CHAT_OUTPUT = inbox('chat_output.jsonl')
const AUTH_TOKEN = inbox('.auth-token')

fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 })
fs.mkdirSync(CHARACTER_JOBS, { recursive: true, mode: 0o700 })
try { sweepStaleFiles() } catch { /* maintenance must never block startup */ }

// A per-install secret. Local processes can spoof the extension origin and the
// static client header, so those only stop web pages; the token is the gate.
// COREAD_AUTH_TOKEN is for tests and advanced setups; otherwise generate a
// 0600 file once and keep it stable across restarts.
let authToken
function token() {
  if (authToken) return authToken
  const fromEnv = process.env.COREAD_AUTH_TOKEN?.trim()
  if (fromEnv) return authToken = fromEnv
  try {
    const saved = fs.readFileSync(AUTH_TOKEN, 'utf8').trim()
    if (saved) return authToken = saved
  } catch { /* 首次启动 */ }
  const fresh = randomBytes(32).toString('base64url')
  try { fs.writeFileSync(AUTH_TOKEN, fresh + '\n', { mode: 0o600 }) } catch { /* 只读数据目录时退回内存令牌 */ }
  return authToken = fresh
}

function digest(value) {
  return createHash('sha256').update(String(value)).digest()
}

let lastAuthNote = 0
function noteAuth(reason) {
  const now = Date.now()
  if (now - lastAuthNote < 5_000) return
  lastAuthNote = now
  console.warn(`[auth] ${reason}`)
}

function authorized(request) {
  const provided = request.headers['x-coread-token']
  if (typeof provided !== 'string' || !provided) {
    noteAuth('missing token')
    return false
  }
  // Hash both sides so length differences cannot leak through timing.
  const ok = timingSafeEqual(digest(provided), digest(token()))
  if (!ok) noteAuth(`token mismatch (length ${provided.length})`)
  return ok
}

// Create the file at startup so pairing does not depend on request order.
token()


function settings() {
  return readJson(SETTINGS) || { enabled: false, enabledAt: 0 }
}

function agentStatus() {
  const status = readJson(STATUS)
  if (Date.now() - (status?.updatedAt || 0) > AGENT_TIMEOUT_MS) return 'offline'
  return status.busy ? 'working' : 'ready'
}

let recentConversation

function conversation(bookId) {
  const annotations = readJsonl(ANNOTATIONS)
  const chats = readJsonl(CHAT_INPUT)
  const replies = readJsonl(CHAT_OUTPUT)
  if (recentConversation?.bookId === bookId && recentConversation.annotations === annotations &&
    recentConversation.chats === chats && recentConversation.replies === replies) return recentConversation.messages
  const messages = []
  const addBookRows = (rows, render) => rows.forEach((entry, index) => {
    if (baseBookId(entry.bookId) === bookId) messages.push(render(entry, index))
  })
  addBookRows(annotations, (entry, index) => ({
    key: `annotation-${index}`, role: 'annotation', content: `《${entry.bookTitle}》${entry.chapter || ''}`,
    selectedText: entry.selectedText, userNote: entry.userNote, timestamp: entry.receivedAt || entry.timestamp * 1000,
    bookId, requestId: `annotation:${entry.id || `legacy-${index}`}`, retryOf: entry.retryOf,
  }))
  addBookRows(chats, (entry, index) => ({
    key: `user-${index}`, role: 'user', content: entry.content, timestamp: entry.timestamp,
    bookId, requestId: `chat:${entry.id || `legacy-${index}`}`, retryOf: entry.retryOf,
  }))
  addBookRows(replies, (entry, index) => ({ ...entry, bookId, key: `reply-${index}` }))
  const visible = messages.sort((left, right) => left.timestamp - right.timestamp).slice(-100)
  recentConversation = { bookId, annotations, chats, replies, messages: visible }
  return visible
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(value))
}

async function readBody(req, limit) {
  if (req.headers['content-type'] !== 'application/json') throw new Error('Expected JSON')
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('Request is too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks))
}

function bookContext(data) {
  if (!validBookId(data.bookId)) return null
  const bookId = baseBookId(data.bookId) || data.bookId
  return {
    bookId,
    bookTitle: text(data.bookTitle, 200),
    chapter: text(data.chapter, 160),
    chapterUid: text(data.chapterUid, 150),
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
  const location = text(data.location, 150)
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
  const id = text(data.id, 100)
  if (!id) return false
  if (!readJsonl(file).some(entry => entry.id === id)) appendJsonl(file, { ...message, id })
  return true
}

function originalMessage(requestId) {
  const separator = requestId.indexOf(':')
  const kind = requestId.slice(0, separator)
  const id = requestId.slice(separator + 1)
  const file = kind === 'annotation' ? ANNOTATIONS : CHAT_INPUT
  const entry = readJsonl(file).find((row, index) => (row.id || `legacy-${index}`) === id)
  return { file, entry, kind }
}

function retryMessage(data, now) {
  const failed = readJsonl(CHAT_OUTPUT).findLast(entry => entry.kind === 'error' && entry.requestId === data.requestId)
  if (!failed || baseBookId(failed.bookId) !== baseBookId(data.bookId)) return false
  const { file, entry, kind } = originalMessage(failed.requestId)
  if (!entry) return false
  const id = `retry-${createHash('sha256').update(failed.requestId).digest('hex')}`
  // Repeated clicks on the same failure refer to the same queued retry.
  return recordMessage(file, { id }, {
    ...entry, retryOf: failed.requestId,
    ...(kind === 'annotation' ? { receivedAt: now } : { timestamp: now }),
  })
}

function enqueueCharacterJob(data, now) {
  const job = { kind: data.kind, timestamp: now, id: randomUUID() }
  if (data.kind === 'design') {
    job.brief = text(data.brief, 2400)
    job.reference = text(data.reference, 4000)
    job.name = text(data.name, 32)
    job.workTitle = text(data.workTitle, 150)
    job.sourceUrl = text(data.sourceUrl, 1000)
    job.inspirationOnly = data.inspirationOnly === true
    job.excerpts = Array.isArray(data.excerpts) ? data.excerpts.slice(0, 4).map(value => text(value, 900)).filter(Boolean) : []
    if (!job.brief && !job.reference && !job.name && !job.workTitle && !job.sourceUrl && !job.excerpts.length) return null
  } else if (data.kind === 'preview') {
    job.profile = characterFields({ ...data.profile, avatar: '' })
    job.passage = text(data.passage, 1800)
    if (!job.profile.name || !job.passage) return null
  } else if (data.kind === 'memory' && typeof data.requestId === 'string') {
    const reply = readJsonl(CHAT_OUTPUT).findLast(row => row.requestId === data.requestId && row.kind !== 'error')
    const { entry } = originalMessage(data.requestId)
    if (!entry || !reply || characterId(entry) !== characterId(reply) || baseBookId(reply.bookId) !== baseBookId(data.bookId)) return null
    job.characterId = characterId(reply)
    job.exchange = { reader: entry.content || entry.userNote || '', reply: reply.content }
    if (!job.exchange.reader) return null
  } else return null
  writeJson(characterJobFile(job.id), job)
  return job.id
}

const server = http.createServer(async (req, res) => {
  // Origin and the custom header stop web pages; the pairing token below is what
  // separates this extension from other local processes.
  const origin = req.headers.origin
  if (req.headers.host !== `127.0.0.1:${server.address().port}`) return json(res, 403, { error: 'Forbidden' })
  if (origin && origin !== EXTENSION_ORIGIN) return json(res, 403, { error: 'Forbidden' })
  if (origin) res.setHeader('Access-Control-Allow-Origin', EXTENSION_ORIGIN)
  res.setHeader('Cache-Control', 'no-store')
  if (req.method === 'OPTIONS' && origin === EXTENSION_ORIGIN) {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-CoRead-Client, X-CoRead-Token',
    })
    return res.end()
  }
  // 静态请求头只能挡住网页；本机其他进程可伪造它，所以必须校验配对令牌。
  if (!authorized(req)) return json(res, 401, { error: 'Unauthorized' })
  if (req.method === 'GET' && req.url.startsWith('/state?')) {
    const bookId = baseBookId(new URL(req.url, 'http://localhost').searchParams.get('bookId'))
    const character = characterSummary(activeCharacter(characters()))
    return json(res, 200, { agent: agentStatus(), enabled: settings().enabled, character, messages: conversation(bookId) })
  }
  if (req.method === 'GET' && req.url === '/settings') return json(res, 200, { enabled: settings().enabled })
  if (req.method === 'GET' && req.url === '/characters') {
    const roster = characters()
    const profiles = [findCharacter(DEFAULT_CHARACTER.id, roster), ...roster.profiles.filter(profile => profile.id !== DEFAULT_CHARACTER.id)]
    return json(res, 200, { activeId: roster.activeId, profiles: profiles.map(characterSummary) })
  }
  const profileId = req.url.match(/^\/characters\/([a-z\d-]+)$/)?.[1]
  if (req.method === 'GET' && profileId) {
    const profile = findCharacter(profileId, characters())
    return profile ? json(res, 200, profile) : json(res, 404, { error: 'Unknown character' })
  }
  const jobId = req.url.match(/^\/character-jobs\/([a-f\d-]{36})$/)?.[1]
  if (req.method === 'GET' && jobId) {
    const job = readJson(characterJobFile(jobId))
    return job ? json(res, 200, job.result || { pending: true }) : json(res, 404, { error: 'Unknown character request' })
  }
  if (req.method !== 'POST') return json(res, 404, { error: 'Not found' })

  let data
  try { data = await readBody(req, req.url === '/characters' ? 65_000 : 48_000) }
  catch { return json(res, 400, { error: 'Invalid request' }) }
  if (!data || typeof data !== 'object') return json(res, 400, { error: 'Invalid request' })

  try {
    const now = Date.now()
    switch (req.url) {
      case '/annotation': {
        const context = bookContext(data)
        const selectedText = text(data.selectedText, 4_000)
        const userNote = text(data.userNote, 4_000)
        const characterId = activeCharacter(characters()).id
        if (!context || !selectedText || !recordMessage(ANNOTATIONS, data, { ...context, selectedText, userNote, receivedAt: now, characterId })) {
          return json(res, 400, { error: 'Invalid annotation' })
        }
        break
      }
      case '/chat': {
        const content = text(data.content, 4_000)
        const context = bookContext(data) || {}
        const roster = characters()
        const character = data.characterId === undefined ? activeCharacter(roster) : findCharacter(data.characterId, roster)
        if (!character || !content || !recordMessage(CHAT_INPUT, data, { ...context, role: 'user', content, timestamp: now, characterId: character.id })) {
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
      case '/characters': {
        const roster = characters()
        const existing = findCharacter(data.id, roster)
        const fields = characterFields(data)
        const creationId = typeof data.creationId === 'string' && /^[a-f\d-]{36}$/.test(data.creationId) ? data.creationId : null
        if (!fields.name || (data.id && !existing)) return json(res, 400, { error: 'Invalid character' })
        const priorSave = existing || findCharacter(creationId, roster)
        if (priorSave && (!existing || data.revision !== priorSave.revision)) {
          if ((!existing || priorSave.revision === data.revision + 1) &&
            JSON.stringify(characterFields(priorSave)) === JSON.stringify(fields)) return json(res, 200, priorSave)
          return json(res, 409, { error: 'Character changed' })
        }
        const profile = { ...fields, id: existing?.id || creationId || randomUUID(), revision: (existing?.revision || 0) + 1 }
        const index = roster.profiles.findIndex(row => row.id === profile.id)
        if (index === -1) roster.profiles.push(profile)
        else roster.profiles[index] = profile
        writeJson(CHARACTERS_FILE, roster)
        return json(res, 200, profile)
      }
      case '/characters/active': {
        const roster = characters()
        if (!findCharacter(data.id, roster)) return json(res, 400, { error: 'Unknown character' })
        if (roster.activeId !== data.id) writeJson(CHARACTERS_FILE, { ...roster, activeId: data.id, switchedAt: now })
        break
      }
      case '/character-jobs': {
        if (agentStatus() === 'offline') return json(res, 503, { error: 'Agent unavailable' })
        const id = enqueueCharacterJob(data, now)
        return id ? json(res, 202, { id }) : json(res, 400, { error: 'Invalid character request' })
      }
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
