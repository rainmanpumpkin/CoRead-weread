#!/usr/bin/env node
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  AGENT_TIMEOUT_MS, READING_TIMEOUT_MS, appendJsonl, baseBookId, chapterKey, configuredConversationStore, inbox, inboxDir,
  indexLog, readJson, rowId, sameReadingChapter, validBookId, writeJson,
} from '../shared/data.js'
import {
  activeCharacter, characterFields, characterId, characterJobFile, characters, characterSummary,
  CHARACTERS_FILE, CHARACTER_JOBS, DEFAULT_CHARACTER, findCharacter, text,
} from '../shared/characters.js'
import { sweepStaleFiles } from '../shared/sweep.js'
import { readerHistory } from './history.js'
import { createModelClient, ModelConfigError, PROVIDERS } from '../agent/model-client.js'
import { approveRoute, approvedRoute, modelSettingsView, prepareModelSettings, savedModelSettings, saveModelSettings } from '../agent/model-settings.js'
import { modelDiagnostic, probeModel } from '../agent/scripts/check-api.js'

// Runtime data is private; keep new files and directories owner-only.
process.umask(0o077)

let store
try { store = await configuredConversationStore() } catch (error) {
  console.error('[storage]', error.code || error.message)
  process.exit(1)
}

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

function readToken() {
  const value = fs.readFileSync(AUTH_TOKEN, 'utf8').trim()
  if (!value) throw new Error('Pairing token file is empty')
  return value
}

function loadToken() {
  const fromEnv = process.env.COREAD_AUTH_TOKEN?.trim()
  if (fromEnv) return fromEnv
  try {
    return readToken()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const fresh = randomBytes(32).toString('base64url')
  const temporary = `${AUTH_TOKEN}.${randomUUID()}.tmp`
  fs.writeFileSync(temporary, fresh + '\n', { flag: 'wx', mode: 0o600 })
  try {
    // Publish a complete file without replacing a token created by another startup.
    fs.linkSync(temporary, AUTH_TOKEN)
    return fresh
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    return readToken()
  } finally {
    fs.unlinkSync(temporary)
  }
}

const digest = value => createHash('sha256').update(value).digest()
let tokenDigest
try { tokenDigest = digest(loadToken()) }
catch (error) {
  console.error('[auth] Cannot initialize inbox/.auth-token:', error.code || error.message)
  process.exit(1)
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
  const ok = timingSafeEqual(digest(provided), tokenDigest)
  if (!ok) noteAuth('token mismatch')
  return ok
}

function settings() {
  return readJson(SETTINGS) || { enabled: false, enabledAt: 0 }
}

function freshAgent() {
  const status = readJson(STATUS)
  return Date.now() - (status?.updatedAt || 0) <= AGENT_TIMEOUT_MS ? status : null
}

function activeModel(status = freshAgent()) {
  const savedRevision = savedModelSettings()?.revision ?? null
  const model = status?.model
  if (!model) return { state: status ? 'legacy' : 'offline', savedRevision }
  if (model.revision !== savedRevision) return { ...model, state: 'restart', savedRevision }
  if (!model.route) return { ...model, savedRevision }
  return { ...model, savedRevision, state: approvedRoute() === model.route.id ? 'ready' : 'approval' }
}

function connectionStatus(status, model) {
  if (!status) return 'offline'
  if (['approval', 'unconfigured', 'restart', 'legacy'].includes(model.state)) return model.state
  return status.busy ? 'working' : 'ready'
}

const conversation = store ? book => store.history(book) : readerHistory(ANNOTATIONS, CHAT_INPUT, CHAT_OUTPUT)
const historyRevisions = new WeakMap()

function stateHistory(messages, knownRevision) {
  if (knownRevision === null) return { messages }
  if (!historyRevisions.has(messages)) historyRevisions.set(messages, randomUUID())
  const historyRevision = historyRevisions.get(messages)
  return knownRevision === historyRevision ? { historyRevision, historyUnchanged: true } : { historyRevision, messages }
}

function exchangeState(bookId, messages) {
  const pending = []
  const retryable = []
  const positions = !store && { annotation: readQueueCursor('annotation'), chat: readQueueCursor('chat') }
  const replies = !store && repliesByRequest()
  for (const message of messages) {
    if (message.role === 'assistant') {
      if (message.kind !== 'error' || !message.requestId) continue
      const { entry, stream } = originalMessage(message.requestId)
      if (entry && baseBookId(entry.bookId) === bookId && !acceptedMessage(stream, retryId(message.requestId))) retryable.push(message.requestId)
      continue
    }
    const id = message.requestId
    const { entry, stream, index } = originalMessage(id)
    if (!entry) continue
    const queued = store ? store.isPending(stream, id) : index >= positions[stream] && !replies.answered.has(id) && !replies.failed.has(id)
    if (queued) pending.push(id)
  }
  return { pending, retryable }
}
const inputFiles = { annotation: ANNOTATIONS, chat: CHAT_INPUT }
const cursors = { annotation: inbox('.agent_cursor'), chat: inbox('.chat_input_cursor') }
const readQueueCursor = kind => Math.max(0, Number.parseInt(readJson(cursors[kind]), 10) || 0)
const messagesByFile = new Map(Object.entries(inputFiles).map(([kind, file]) => [kind, indexLog(file, (index, row, position) => {
  index.ids.add(row.id)
  const key = rowId(row, position)
  if (!index.originals.has(key)) index.originals.set(key, { entry: row, index: position })
}, () => ({ ids: new Set(), originals: new Map() }))]))
const repliesByRequest = indexLog(CHAT_OUTPUT, (index, row) => {
  index[row.kind === 'error' ? 'failed' : 'answered'].set(row.requestId, row)
}, () => ({ failed: new Map(), answered: new Map() }))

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
    sameReadingChapter(previous, context) && previous.location === location && now - previous.updatedAt <= READING_TIMEOUT_MS
  writeJson(READING, {
    ...context, location, tabId: data.tabId, active: true, updatedAt: now,
    since: samePage ? previous.since : now,
  })
}

function recordMessage(kind, data, message) {
  // A retry after a lost HTTP response must not enqueue a second model reply.
  const id = text(data.id, 100)
  if (!id) return false
  if (store) store.enqueue(kind, { ...message, id })
  else if (!messagesByFile.get(kind)().ids.has(id)) appendJsonl(inputFiles[kind], { ...message, id })
  return true
}

function acceptedMessage(kind, id) {
  const { entry } = originalMessage(`${kind}:${id}`)
  return entry?.id === id ? entry : null
}

function sendReceipt(res, kind, id) {
  const entry = acceptedMessage(kind, id)
  const accepted = entry && { requestId: `${kind}:${id}`, ...bookContext(entry), characterId: characterId(entry) }
  return json(res, 200, { ok: true, protocol: 2, accepted })
}

function originalMessage(requestId) {
  const separator = requestId.indexOf(':')
  const kind = requestId.slice(0, separator)
  const id = requestId.slice(separator + 1)
  const stream = kind === 'annotation' ? 'annotation' : 'chat'
  const stored = store ? { entry: store.original(stream, id) } : messagesByFile.get(stream)().originals.get(id)
  return { ...stored, stream }
}

const retryId = requestId => `retry-${createHash('sha256').update(requestId).digest('hex')}`

function retryMessage(data, now) {
  const failed = store ? store.lastReply(data.requestId, 'error') : repliesByRequest().failed.get(data.requestId)
  if (!failed || baseBookId(failed.bookId) !== baseBookId(data.bookId)) return false
  const { entry, stream } = originalMessage(failed.requestId)
  if (!entry || baseBookId(entry.bookId) !== baseBookId(data.bookId)) return false
  const id = retryId(failed.requestId)
  // Repeated clicks on the same failure refer to the same queued retry.
  recordMessage(stream, { id }, {
    ...entry, retryOf: failed.requestId,
    ...(stream === 'annotation' ? { receivedAt: now } : { timestamp: now }),
  })
  return { stream, id }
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
    if (data.profile?.id === DEFAULT_CHARACTER.id) {
      const savedDefault = findCharacter(DEFAULT_CHARACTER.id, characters())
      const matchesSaved = JSON.stringify(characterFields({ ...savedDefault, avatar: '' })) === JSON.stringify(job.profile)
      job.profile.id = DEFAULT_CHARACTER.id
      job.profile.revision = matchesSaved ? savedDefault.revision : savedDefault.revision + 1
    }
    job.passage = text(data.passage, 1800)
    if (!job.profile.name || !job.passage) return null
  } else if (data.kind === 'memory' && typeof data.requestId === 'string') {
    const reply = store ? store.lastReply(data.requestId, 'success') : repliesByRequest().answered.get(data.requestId)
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
    const { searchParams } = new URL(req.url, 'http://localhost')
    const bookId = baseBookId(searchParams.get('bookId'))
    const character = characterSummary(activeCharacter(characters()))
    try {
      const status = freshAgent()
      const model = activeModel(status)
      const agent = connectionStatus(status, model)
      const messages = conversation(bookId)
      return json(res, 200, { agent, enabled: settings().enabled, character, model, protocol: 2,
        ...(searchParams.get('exchangeState') === '1' && { exchanges: exchangeState(bookId, messages) }),
        ...stateHistory(messages, searchParams.get('historyRevision')) })
    } catch (error) {
      console.error('[storage]', error.code || 'Could not read history')
      return json(res, 500, { error: 'Could not read history' })
    }
  }
  if (req.method === 'GET' && req.url === '/model-settings') {
    try { return json(res, 200, { ...modelSettingsView(), active: activeModel(),
      providers: Object.entries(PROVIDERS).map(([id, { label }]) => ({ id, label })) }) }
    catch { return json(res, 500, { error: 'Could not read model settings' }) }
  }
  if (req.method === 'GET' && req.url.startsWith('/request-status?')) {
    const { searchParams } = new URL(req.url, 'http://localhost')
    const kind = searchParams.get('kind')
    const id = text(searchParams.get('id'), 100)
    if (!['annotation', 'chat'].includes(kind) || !id) return json(res, 400, { error: 'Invalid request ID' })
    return sendReceipt(res, kind, id)
  }
  if (req.method === 'GET' && req.url === '/settings') return json(res, 200, { enabled: settings().enabled })
  if (req.method === 'GET' && req.url === '/characters') {
    const roster = characters()
    const profiles = [findCharacter(DEFAULT_CHARACTER.id, roster), ...roster.profiles.filter(profile => profile.id !== DEFAULT_CHARACTER.id)]
    return json(res, 200, { protocol: 2, activeId: roster.activeId, profiles: profiles.map(characterSummary) })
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
      case '/model-settings':
      case '/model-settings/test': {
        let prepared
        try { prepared = prepareModelSettings(data) }
        catch (error) {
          if (!(error instanceof ModelConfigError)) return json(res, 500, { error: 'Could not read model settings' })
          return json(res, 200, { error: '请检查接口地址、接口路径、模型名称和 API 密钥。新云端地址必须使用 HTTPS。' })
        }
        if (prepared.conflict) return json(res, 409, { error: 'Model settings changed' })
        if (prepared.replaceKey) return json(res, 200, { error: '接口已改变，请重新输入该接口的密钥；无需密钥的本地接口可选择清除密钥。' })
        if (req.url === '/model-settings') {
          try { return json(res, 200, { ...saveModelSettings(prepared.env), active: activeModel() }) }
          catch { return json(res, 500, { error: 'Could not save model settings' }) }
        }
        try {
          await probeModel(createModelClient(prepared.env, { timeoutMs: 9_000, retries: 0 }))
          return json(res, 200, { tested: true })
        } catch (error) { return json(res, 200, { error: modelDiagnostic(error) }) }
      }
      case '/model-settings/approve': {
        const status = activeModel()
        const saved = modelSettingsView()
        if (!status.route || status.route.id !== data.route || status.revision !== saved.revision || data.revision !== saved.revision) {
          return json(res, 409, { error: 'Model route changed' })
        }
        approveRoute(status.route.id)
        return json(res, 200, { active: activeModel() })
      }
      case '/annotation?receipt=2':
      case '/annotation': {
        if (activeModel().state === 'legacy') return json(res, 412, { error: 'Assistant version mismatch' })
        const context = bookContext(data)
        const selectedText = text(data.selectedText, 4_000)
        const userNote = text(data.userNote, 4_000)
        const roster = characters()
        const profile = data.characterId === undefined ? activeCharacter(roster) : findCharacter(data.characterId, roster)
        const id = text(data.id, 100)
        if (!id || !context || !selectedText || !profile || !recordMessage('annotation', data, { ...context,
          selectedText, userNote, receivedAt: now, characterId: profile.id })) {
          return json(res, 400, { error: 'Invalid annotation' })
        }
        if (req.url === '/annotation?receipt=2' || data.receipt === true) return sendReceipt(res, 'annotation', id)
        break
      }
      case '/chat?receipt=2':
      case '/chat': {
        if (activeModel().state === 'legacy') return json(res, 412, { error: 'Assistant version mismatch' })
        const content = text(data.content, 4_000)
        const context = bookContext(data) || {}
        const roster = characters()
        const character = data.characterId === undefined ? activeCharacter(roster) : findCharacter(data.characterId, roster)
        const id = text(data.id, 100)
        if (!id || !character || !content || !recordMessage('chat', data, { ...context, role: 'user', content, timestamp: now, characterId: character.id })) {
          return json(res, 400, { error: 'Invalid message' })
        }
        if (req.url === '/chat?receipt=2' || data.receipt === true) return sendReceipt(res, 'chat', id)
        break
      }
      case '/retry?receipt=2':
      case '/retry': {
        if (activeModel().state === 'legacy') return json(res, 412, { error: 'Assistant version mismatch' })
        const retry = typeof data.requestId === 'string' && retryMessage(data, now)
        if (!retry) return json(res, 400, { error: 'Invalid retry' })
        if (req.url === '/retry?receipt=2') return sendReceipt(res, retry.stream, retry.id)
        break
      }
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
        if (activeModel().state !== 'ready') return json(res, 503, { error: 'Agent unavailable' })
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
    if (error.code === 'COREAD_ID_CONFLICT') return json(res, 409, { error: 'Request ID conflicts with a legacy request' })
    console.error('[CoRead]', error.message)
    return json(res, 500, { error: 'Could not save request' })
  }
})

server.once('error', error => {
  console.error(error.code === 'EADDRINUSE'
    ? `[receiver] 127.0.0.1:${PORT} is already in use. Stop the other process on this port before starting CoRead.`
    : `[receiver] Could not listen on 127.0.0.1:${PORT}: ${error.code || error.message}`)
  process.exit(1)
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`CoRead receiver listening on http://127.0.0.1:${server.address().port}`)
  console.log(`Inbox: ${path.relative(process.cwd(), inboxDir) || '.'}`)
})
