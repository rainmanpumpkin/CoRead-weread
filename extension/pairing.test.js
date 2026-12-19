import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { event, fixtureDocument, deferred } from './test-fixtures.mjs'

const read = file => readFileSync(new URL(file, import.meta.url), 'utf8')
const sidebar = read('./sidebar.js').replace(/^import .*\n/u, '')
const worker = read('./service_worker.js')
const sidebarUrl = 'chrome-extension://fixture/sidebar.html'
const success = data => ({ ok: true, data })
const currentWorker = success({ protocol: 2 })
const emptySession = { get: async () => ({}), set: async () => {} }
const state = success({ agent: 'ready', bookId: '', messages: [] })

function openPanel(sendMessage, store) {
  let refresh
  let activateTab
  let updateTab
  const document = fixtureDocument()
  document.getElementById('pairing').hidden = false
  document.getElementById('model-key-mode').options = [{}]
  const model = document.getElementById('model-api')
  model.showModal = () => { model.open = true }
  runInNewContext(sidebar, {
    document, crypto: { randomUUID }, characterEditor() {},
    chrome: { runtime: { sendMessage, getManifest: () => ({ version: 'test' }) },
      windows: { getCurrent: async () => ({ id: 1 }) }, storage: { local: { set: store } },
      tabs: { onActivated: { addListener(fn) { activateTab = fn } }, onUpdated: { addListener(fn) { updateTab = fn } } } },
    setInterval(callback) { refresh = callback },
  })
  return { document, get: document.getElementById, poll: () => refresh?.(),
    activateTab: info => activateTab(info), updateTab: (...args) => updateTab(...args) }
}

function watchText(node) {
  const text = Object.getOwnPropertyDescriptor(node, 'textContent')
  const updates = []
  Object.defineProperty(node, 'textContent', {
    get: text.get,
    set(value) { updates.push(value); text.set.call(this, value) },
  })
  return updates
}

test('stale worker responses do not let a poll overwrite the reload diagnosis', async () => {
  for (const reply of [null, { ok: false }, success({ version: '0.5.1' }), success({ version: '0.6.2', token: true }), new Error('invalid context')]) {
    let stateCalls = 0
    const panel = openPanel(async ({ action }) => {
      if (action === 'state') { stateCalls++; return { ok: false, status: 401 } }
      if (reply instanceof Error) throw reply
      return reply
    })
    await setImmediate()
    await panel.poll()
    assert.equal(stateCalls, 0)
    assert.equal(panel.get('status').textContent, '请重新加载扩展')
  }
})

test('send keeps the draft and request ID through generated transient failures', async () => {
  for (const status of [undefined, 401, 503]) for (const count of [1, 3]) {
    const attempts = []
    const panel = openPanel(async message => {
      if (message.action === 'version') return currentWorker
      if (message.action === 'state') return state
      attempts.push(message)
      return attempts.length <= count ? { ok: false, status } : success({ received: true })
    })
    await setImmediate()
    const input = panel.get('input')
    const send = panel.get('send')
    const submit = () => panel.get('chat').submit({ preventDefault() {} })
    const draft = `Draft after ${status ?? 'offline'}`
    input.value = draft
    for (let attempt = 0; attempt <= count; attempt++) {
      const pending = submit()
      assert.equal(input.readOnly, true)
      assert.equal(send.disabled, true)
      await pending
      assert.equal(input.readOnly, false)
      assert.equal(send.disabled, false)
      assert.equal(input.value, attempt < count ? draft : '')
    }
    assert.equal(new Set(attempts.map(message => message.id)).size, 1)
    assert.ok(attempts.every(message => message.action === 'chat' && message.content === draft))
  }
})

test('model approval is for the loaded destination and is blocked by unsaved or externally saved edits', async () => {
  const route = { id: 'route-a', provider: 'OpenRouter', model: 'vendor/approved-model', endpoint: 'https://example.com/v1/chat/completions' }
  let active = { state: 'approval', revision: 'revision-a', savedRevision: 'revision-a', route }
  const settings = { revision: 'revision-a', provider: 'openrouter', model: 'vendor/approved-model', base: '', path: '', hasKey: true }
  const approvals = []
  const panel = openPanel(async message => {
    if (message.action === 'version') return currentWorker
    if (message.action === 'state') return success({ ...state.data, model: active })
    if (message.action === 'modelSettings') return success({ ...settings, active })
    if (message.action === 'approveModelRoute') {
      approvals.push(JSON.parse(JSON.stringify(message.approval)))
      active = { ...active, state: 'ready' }
      return success({ active })
    }
  })
  await setImmediate()
  panel.get('open-model-api').click()
  await setImmediate()
  const approve = panel.get('approve-model-api')
  const name = panel.get('model-name')
  const form = panel.get('model-api-form')
  const summary = panel.get('model-api-status')
  assert.equal(approve.hidden, false)
  assert.equal(panel.get('save-model-api').disabled, true)
  assert.match(summary.textContent, /vendor\/approved-model.*example\.com/u)
  name.value = 'vendor/unsaved-model'
  form.input()
  assert.equal(approve.disabled, true)
  assert.equal(panel.get('save-model-api').disabled, false)
  await approve.click()
  assert.deepEqual(approvals, [])
  name.value = settings.model
  form.input()
  assert.equal(approve.disabled, false)
  await approve.click()
  assert.deepEqual(approvals, [{ route: route.id, revision: settings.revision }])

  active = { ...active, state: 'restart', savedRevision: 'revision-b' }
  await panel.poll()
  await setImmediate()
  assert.equal(approve.hidden, true)
  assert.match(summary.textContent, /另一处修改/u)
  assert.equal(panel.get('reload-model-api').hidden, false)
})

test('pairing reports success or rejection after pasted and file inputs, even across an old poll', async () => {
  for (const method of ['paste', 'file']) for (const correct of [true, false]) {
    const token = 'synthetic "token"'
    let saved
    let finishOldPoll
    let calls = 0
    const panel = openPanel(async ({ action }) => {
      if (action === 'version') return currentWorker
      if (++calls === 2) return new Promise(resolve => { finishOldPoll = resolve })
      return saved === token ? state : { ok: false, status: 401 }
    }, async ({ authToken }) => { saved = authToken })
    await setImmediate()
    assert.equal(panel.get('status').textContent, '需要配对令牌')
    const oldPoll = panel.poll()
    const raw = ` ${correct ? token : 'wrong-token'}\n`
    if (method === 'paste') {
      panel.get('pairing-token').value = raw
      await panel.get('pairing-form').submit({ preventDefault() {} })
    } else {
      panel.get('pairing-file').files = [{ text: async () => raw }]
      await panel.get('pairing-file').change()
    }
    finishOldPoll({ ok: false, status: 401 })
    await oldPoll
    await setImmediate()
    assert.equal(panel.get('status').textContent, correct ? '已连接' : '需要配对令牌')
    assert.equal(panel.get('pairing').hidden, false)
    const feedback = panel.get('feedback').textContent
    if (correct) assert.equal(feedback, '')
    else assert.match(feedback, /无效/u)
  }
})

test('pairing opens when an unavailable receiver first asks for a token, but respects dismissal', async () => {
  let reply = { ok: false, status: 503 }
  const panel = openPanel(async ({ action }) => action === 'version' ? currentWorker : reply)
  const settings = panel.get('pairing')
  const token = panel.get('pairing-token')
  settings.append(token)
  await setImmediate()
  assert.equal(settings.hidden, false)
  assert.ok(!settings.open)

  reply = { ok: false, status: 401 }
  await panel.poll()
  assert.equal(settings.open, true)
  assert.equal(panel.document.activeElement, token)

  settings.open = false
  const draft = panel.get('input')
  draft.focus()
  reply = { ok: false, status: 503 }
  await panel.poll()
  reply = { ok: false, status: 401 }
  await panel.poll()
  assert.equal(settings.open, false)
  assert.equal(panel.document.activeElement, draft)

  reply = state
  await panel.poll()
  assert.equal(settings.hidden, false)
  assert.equal(panel.document.activeElement, draft)

  reply = { ok: false, status: 401 }
  await panel.poll()
  assert.equal(settings.open, true)
  assert.equal(panel.document.activeElement, draft)
  token.focus()
  reply = state
  await panel.poll()
  assert.equal(settings.hidden, false)
  assert.equal(panel.document.activeElement, token)
})

test('repeated connection failures do not rewrite the live status until the diagnosis changes', async () => {
  let reply = state
  const panel = openPanel(async ({ action }) => action === 'version' ? currentWorker : reply)
  await setImmediate()
  const updates = watchText(panel.get('status'))
  for (const result of [{ ok: false }, { ok: false }, { ok: false, status: 503 }, { ok: false, status: 503 }, state]) {
    reply = result
    await panel.poll()
  }
  assert.deepEqual(updates, ['无法连接本机接收端', '接收端返回错误（HTTP 503）', '已连接'])
})

test('worker forwards exactly the current stored token and only exposes pairing capability to the panel', async () => {
  let listener
  let token
  let headers
  runInNewContext(worker, { AbortSignal, URL, URLSearchParams,
    fetch: async (_url, options) => { headers = options.headers; return { ok: true, json: async () => ({ protocol: 2, messages: [] }) } },
    chrome: { runtime: { getURL: () => sidebarUrl, getManifest: () => ({ version: 'test' }), onMessage: { addListener(fn) { listener = fn } } },
      tabs: { query: async () => [] }, windows: { onRemoved: { addListener() {} } },
      sidePanel: { setPanelBehavior: async () => {} }, storage: { local: { get: async () => ({ authToken: token }) }, session: emptySession } },
  })
  const send = (action, url = sidebarUrl) => new Promise(resolve => listener({ action }, { url }, resolve))
  assert.equal((await send('version', 'https://weread.qq.com/')).ok, false)
  assert.equal((await send('modelSettings', 'https://weread.qq.com/web/reader/example')).ok, false)
  assert.equal((await send('version')).data.protocol, 2)
  for (const value of [undefined, 'token-1', 'different_token-2', undefined]) {
    token = value
    assert.equal((await send('state')).ok, true)
    assert.equal(headers['X-CoRead-Token'], value)
  }
})

test('the last token submission wins over delayed file reads and storage writes', async () => {
  for (const delay of ['file', 'storage']) for (const latest of ['paste', 'file']) {
    const gate = deferred()
    const writes = []
    let saved
    const panel = openPanel(async ({ action }) => action === 'version' ? currentWorker :
      saved === 'latest' ? state : { ok: false, status: 401 }, async ({ authToken }) => {
      writes.push(authToken)
      if (delay === 'storage' && authToken === 'earlier') await gate.promise
      saved = authToken
    })
    await setImmediate()
    const file = panel.get('pairing-file')
    const submitFile = text => { file.files = [{ text }]; return file.change() }
    const submitPaste = text => {
      panel.get('pairing-token').value = text
      return panel.get('pairing-form').submit(event())
    }
    const earlier = submitFile(() => delay === 'file' ? gate.promise : 'earlier')
    await setImmediate()
    assert.deepEqual(writes, delay === 'file' ? [] : ['earlier'])
    const newer = latest === 'file' ? submitFile(() => 'latest') : submitPaste('latest')
    await setImmediate()
    gate.resolve('earlier')
    await Promise.all([earlier, newer])
    await setImmediate()
    assert.deepEqual(writes, delay === 'file' ? ['latest'] : ['earlier', 'latest'])
    assert.equal(saved, 'latest')
    assert.equal(panel.get('status').textContent, '已连接')
  }
})

test('a stale cold-worker settings response cannot undo a completed toggle', async () => {
  for (const enabled of [true, false]) for (const count of [1, 4]) {
    const old = deferred()
    let reads = 0
    let readings = 0
    let listen
    runInNewContext(worker, { AbortSignal, URL, fetch: async (url, options) => {
      if (url.endsWith('/settings') && !options.method) {
        reads++
        await old.promise
        return { ok: true, json: async () => ({ enabled: !enabled }) }
      }
      if (url.endsWith('/reading')) readings++
      return { ok: true, json: async () => ({ accepted: true }) }
    }, chrome: {
      runtime: { getURL: () => sidebarUrl, onMessage: { addListener(fn) { listen = fn } } },
      tabs: { query: async () => [{ id: 5 }] }, storage: { local: { get: async () => ({}) } },
      windows: { onRemoved: { addListener() {} }, get: async () => ({ focused: true }) },
      sidePanel: { setPanelBehavior: async () => {} },
    } })
    const send = (message, sender) => new Promise(resolve => listen(message, sender, resolve))
    const reading = () => send({ action: 'reading', data: { active: true } }, {
      url: 'https://weread.qq.com/web/reader/book', tab: { id: 5, windowId: 2 }, frameId: 0,
    })
    const starting = Array.from({ length: count }, reading)
    await setImmediate()
    assert.equal(reads, 1)
    assert.equal((await send({ action: 'settings', enabled }, { url: sidebarUrl })).ok, true)
    old.resolve()
    await Promise.all(starting)
    await reading()
    assert.equal(readings, enabled ? count + 1 : 0)
  }
})

test('transcript updates reused keys and retains focus on surviving actions', async () => {
  for (const action of ['retry', 'memory']) for (const placement of ['before', 'after']) {
    const original = { key: 'user-1', requestId: 'chat:1', role: 'user', content: 'question' }
    const reply = { key: 'reply-1', role: 'assistant', requestId: original.requestId, content: 'before replacement',
      kind: action === 'retry' ? 'error' : undefined }
    let items = [original, reply]
    const panel = openPanel(async ({ action }) => action === 'version' ? currentWorker :
      success({ bookId: 'book', messages: items }))
    await setImmediate()
    const transcript = panel.get('messages')
    const control = () => transcript.children.find(row => row.textContent.includes('replacement')).querySelector('button')
    const focused = control()
    focused.focus()
    const note = { key: 'reply-2', role: 'assistant', kind: 'note', content: 'new note' }
    items = placement === 'before' ? [note, original, reply] : [original, reply, note]
    await panel.poll()
    assert.equal(control(), focused)
    assert.equal(panel.document.activeElement, focused)
    const changed = { ...reply, content: 'after replacement' }
    items = items.map(item => item === reply ? changed : item)
    await panel.poll()
    assert.match(transcript.textContent, /after replacement/u)
    assert.doesNotMatch(transcript.textContent, /before replacement/u)
    assert.equal(control(), focused)
    assert.equal(panel.document.activeElement, focused)
    items = [note]
    await panel.poll()
    assert.equal(panel.document.activeElement, transcript)
  }
})

test('the sidebar announces only new replies and failures without moving focus', async () => {
  const liveMarkup = read('./sidebar.html').match(/<p\b[^>]*\bid="reply-status"[^>]*><\/p>/u)?.[0] || ''
  assert.match(liveMarkup, /\brole="status"/u)
  assert.match(liveMarkup, /\bclass="visually-hidden"/u)
  const earlier = { key: 'reply-1', role: 'assistant', content: 'Earlier reply' }
  const original = { key: 'user-1', role: 'user', requestId: 'chat:1', content: 'New question' }
  const reply = { key: 'reply-2', role: 'assistant', characterName: '搭子', content: 'New reply' }
  const failed = { key: 'reply-3', role: 'assistant', kind: 'error', requestId: original.requestId, content: 'Try again' }
  const note = { key: 'reply-4', role: 'assistant', kind: 'note', content: 'New note' }
  let items = [earlier, original]
  const send = async ({ action }) => action === 'version' ? currentWorker :
    success({ bookId: 'book', readerTabId: 5, messages: items })
  const panel = openPanel(send)
  const announcements = watchText(panel.get('reply-status'))
  const input = panel.get('input')
  input.focus()
  await setImmediate()
  assert.deepEqual(announcements, [])

  items = [...items, reply]
  panel.updateTab(5, { url: 'https://weread.qq.com/web/reader/book#chapter' }, { windowId: 1, active: true })
  await panel.poll()
  await panel.poll()
  assert.deepEqual(announcements, ['搭子：New reply'])
  assert.equal(panel.document.activeElement, input)

  items = [original, { ...reply, content: 'Redrawn reply' }, note, failed, { ...reply, key: 'reply-5' }]
  await panel.poll()
  assert.deepEqual(announcements, ['搭子：New reply', '回复失败。Try again\n搭子：New reply'])
  assert.match(panel.get('messages').textContent, /Redrawn reply/u)
  assert.equal(panel.document.activeElement, input)
  assert.ok(panel.get('messages').querySelector('button'))

  items = [earlier, ...items]
  await panel.poll()
  assert.equal(announcements.length, 2)
  for (const key of ['reply-6', 'reply-7']) {
    items = [...items, { ...reply, key }]
    await panel.poll()
  }
  assert.deepEqual(announcements.slice(2), ['搭子：New reply', '搭子：New reply'])
  const reopened = openPanel(send)
  await setImmediate()
  assert.equal(reopened.get('reply-status').textContent, '')
  assert.match(reopened.get('messages').textContent, /Try again/u)
})

test('a first snapshot announces the reply to a passage sent from the reader only once', async () => {
  const id = 'annotation:fresh'
  const items = [
    { key: 'reply-1', role: 'assistant', requestId: 'chat:history', content: 'Unrelated history' },
    { key: 'reply-2', role: 'assistant', requestId: id, content: 'Reply to the passage' },
  ]
  let initiated = [id]
  const send = async ({ action, ids }) => {
    if (action === 'version') return currentWorker
    if (action === 'seenReplies') { initiated = initiated.filter(id => !ids.includes(id)); return success(true) }
    return success({ bookId: 'book', readerTabId: 5, messages: items, initiated })
  }
  const panel = openPanel(send)
  const announcements = watchText(panel.get('reply-status'))
  await setImmediate()
  await panel.poll()
  assert.deepEqual(announcements, ['共读搭子：Reply to the passage'])
  assert.deepEqual(initiated, [])
  const reopened = openPanel(send)
  await setImmediate()
  assert.equal(reopened.get('reply-status').textContent, '')
})

test('an accepted exchange shows its wait reason even when only connection metadata changes', async () => {
  const original = { key: 'annotation-1', role: 'annotation', requestId: 'annotation:1', selectedText: 'Passage' }
  let reply = success({ bookId: 'book', agent: 'approval', historyRevision: 'a', messages: [original],
    exchanges: { pending: [original.requestId], retryable: [] } })
  const panel = openPanel(async ({ action }) => action === 'version' ? currentWorker : reply)
  await setImmediate()
  assert.match(panel.get('messages').textContent, /已接收 · 等待确认模型/u)
  reply = success({ ...reply.data, agent: 'working', historyUnchanged: true, messages: undefined })
  await panel.poll()
  assert.match(panel.get('messages').textContent, /已接收 · 等待回复/u)
  const failed = { key: 'reply-2', role: 'assistant', requestId: original.requestId, kind: 'error', content: 'No reply' }
  reply = success({ ...reply.data, historyUnchanged: false, historyRevision: 'b', messages: [failed],
    exchanges: { pending: [], retryable: [original.requestId] } })
  await panel.poll()
  assert.equal(panel.get('messages').querySelector('button').textContent, '重试')
  assert.doesNotMatch(panel.get('messages').textContent, /等待回复/u)
})

test('book and tab changes and reconnects silently establish conversation history', async () => {
  const reply = (key, content) => ({ key, role: 'assistant', content })
  let next = success({ bookId: 'first', readerTabId: 5, historyRevision: 'a', messages: [] })
  const panel = openPanel(async ({ action }) => action === 'version' ? currentWorker : next)
  await setImmediate()
  const live = panel.get('reply-status')
  const show = async (bookId, readerTabId, historyRevision, messages) => {
    next = success({ bookId, readerTabId, historyRevision, ...(messages ? { messages } : { historyUnchanged: true }) })
    await panel.poll()
  }

  await show('first', 5, 'b', [reply('reply-1', 'First book')])
  assert.equal(live.textContent, '共读搭子：First book')
  const otherHistory = reply('reply-2', 'Other book history')
  await show('other', 5, 'c', [otherHistory])
  assert.equal(live.textContent, '')
  const newReply = reply('reply-3', 'Other book reply')
  await show('other', 5, 'd', [otherHistory, newReply])
  assert.equal(live.textContent, '共读搭子：Other book reply')

  await show('other', 6, 'd')
  assert.equal(live.textContent, '')
  const tabReply = reply('reply-4', 'New tab reply')
  await show('other', 6, 'e', [otherHistory, newReply, tabReply])
  assert.equal(live.textContent, '共读搭子：New tab reply')
  const tabHistory = reply('reply-5', 'Returned tab history')
  await show('other', 5, 'f', [otherHistory, newReply, tabReply, tabHistory])
  assert.equal(live.textContent, '')

  next = { ok: false, status: 503 }
  await panel.poll()
  const recovered = reply('reply-6', 'Recovered history')
  await show('other', 5, 'g', [tabHistory, recovered])
  assert.equal(live.textContent, '')
  await show('other', 5, 'h', [recovered, reply('reply-7', 'After reconnect')])
  assert.equal(live.textContent, '共读搭子：After reconnect')
})

test('reader navigation discards an in-flight poll before it can announce the old view', async () => {
  for (const navigation of ['activate', 'change book', 'reload']) {
    const pending = deferred()
    const history = (bookId, readerTabId, messages) => success({ bookId, readerTabId, messages })
    let next = history('book', 5, [])
    const panel = openPanel(async ({ action }) => action === 'version' ? currentWorker : next)
    const updates = watchText(panel.get('reply-status'))
    await setImmediate()
    next = pending.promise
    const oldPoll = panel.poll()
    next = history(navigation === 'change book' ? 'other' : 'book', navigation === 'activate' ? 6 : 5,
      [{ key: 'reply-2', role: 'assistant', content: 'Loaded history' }])
    if (navigation === 'activate') panel.activateTab({ windowId: 1, tabId: 6 })
    else panel.updateTab(5, navigation === 'reload' ? { status: 'loading' } : { url: 'https://weread.qq.com/web/reader/other' },
      { windowId: 1, active: true })
    pending.resolve(history('book', 5, [{ key: 'reply-1', role: 'assistant', content: 'Late reply' }]))
    await oldPoll
    await setImmediate()
    assert.deepEqual(updates, [])
    assert.match(panel.get('messages').textContent, /Loaded history/u)
  }
})

test('a late retry or send failure cannot take feedback or focus from another book', async () => {
  for (const action of ['chat', 'retry']) {
    const pending = deferred()
    let activeBook = 'first'
    const original = { key: 'user-1', requestId: 'chat:1', role: 'user', content: 'question' }
    const error = { key: 'reply-1', role: 'assistant', requestId: original.requestId, kind: 'error', content: 'failed' }
    let submitted
    const panel = openPanel(async message => {
      if (message.action === 'version') return currentWorker
      if (message.action === 'state') return success({ bookId: activeBook, messages: [original, error] })
      submitted = message
      return pending.promise
    })
    await setImmediate()
    const input = panel.get('input')
    input.value = 'first draft'
    const work = action === 'chat' ? panel.get('chat').submit(event()) : panel.get('messages').querySelector('button').click()
    activeBook = 'other'
    await panel.poll()
    input.value = 'other draft'
    const focus = panel.get('companion')
    focus.focus()
    pending.resolve({ ok: false, status: 401 })
    await work
    assert.equal(submitted.bookId, 'first')
    assert.equal(input.value, 'other draft')
    assert.equal(panel.get('feedback').textContent, '')
    assert.equal(panel.document.activeElement, focus)
    activeBook = 'first'
    await panel.poll()
    assert.equal(input.value, 'first draft')
  }
})

test('retry keeps its keyboard position until the transcript removes the action', async () => {
  const original = { key: 'user', requestId: 'chat:1', role: 'user', content: 'question' }
  const failure = { key: 'error', requestId: original.requestId, role: 'assistant', kind: 'error', content: 'failed' }
  const items = [original, failure]
  let retry = deferred()
  let attempts = 0
  const panel = openPanel(async ({ action }) => {
    if (action === 'version') return currentWorker
    if (action === 'state') return success({ bookId: 'book', messages: items })
    assert.equal(action, 'retry')
    attempts++
    return retry.promise
  })
  await setImmediate()
  const transcript = panel.get('messages')
  const control = transcript.querySelector('button')
  control.focus()
  const failed = control.click()
  assert.equal(control.getAttribute('aria-disabled'), 'true')
  assert.notEqual(control.disabled, true)
  await control.click()
  assert.equal(attempts, 1)
  await panel.poll()
  assert.equal(transcript.querySelector('button'), control)
  assert.equal(panel.document.activeElement, control)
  retry.resolve({ ok: false, status: 503 })
  await failed
  assert.match(control.textContent, /重试失败/u)
  assert.equal(control.getAttribute('aria-disabled'), undefined)
  assert.equal(panel.document.activeElement, control)

  retry = deferred()
  const succeeded = control.click()
  items.push({ ...original, key: 'retry', requestId: 'chat:2', retryOf: original.requestId })
  retry.resolve(success({ received: true }))
  await succeeded
  await setImmediate()
  assert.equal(transcript.querySelector('button'), null)
  assert.equal(panel.document.activeElement, transcript)
})

test('refreshing a stale reader preserves focus on failure and moves it when the control hides', async () => {
  let readerReady = false
  let reload = deferred()
  let attempts = 0
  const panel = openPanel(async ({ action, bookId, readerTabId }) => {
    if (action === 'version') return currentWorker
    if (action === 'state') return success({ bookId: 'book', agent: 'ready', readerReady, readerTabId: 5, messages: [] })
    assert.equal(action, 'reloadReader')
    assert.equal(bookId, 'book')
    assert.equal(readerTabId, 5)
    attempts++
    return reload.promise
  })
  await setImmediate()
  const control = panel.get('reload-reader')
  assert.equal(control.hidden, false)
  control.focus()
  const failed = control.click()
  assert.equal(control.getAttribute('aria-disabled'), 'true')
  assert.notEqual(control.disabled, true)
  await control.click()
  assert.equal(attempts, 1)
  reload.resolve({ ok: false })
  await failed
  assert.equal(control.getAttribute('aria-disabled'), undefined)
  assert.equal(panel.document.activeElement, control)
  assert.match(panel.get('feedback').textContent, /手动刷新阅读页/u)

  reload = deferred()
  const succeeded = control.click()
  readerReady = true
  reload.resolve(success(true))
  await succeeded
  await setImmediate()
  assert.equal(control.hidden, true)
  assert.equal(panel.document.activeElement, panel.get('messages'))

  readerReady = false
  await panel.poll()
  control.focus()
  const input = panel.get('input')
  input.focus()
  readerReady = true
  await panel.poll()
  assert.equal(control.hidden, true)
  assert.equal(panel.document.activeElement, input)
})

test('reader recovery rejects a different tab or book, even in the same window', async () => {
  let listen
  const readerUrl = 'https://weread.qq.com/web/reader/book'
  const target = { id: 5, url: readerUrl }
  const active = new Map([[1, target], [2, { id: 9, url: readerUrl }]])
  const reloaded = []
  runInNewContext(worker, { AbortSignal, URL, URLSearchParams,
    fetch: async () => ({ ok: true, json: async () => ({ protocol: 2, messages: [] }) }),
    chrome: {
      runtime: { getURL: () => sidebarUrl, onMessage: { addListener(fn) { listen = fn } } },
      tabs: { query: async ({ windowId }) => [active.get(windowId)], sendMessage: async () => null,
        reload: async id => { reloaded.push(id) } },
      storage: { local: { get: async () => ({}) }, session: emptySession }, windows: { onRemoved: { addListener() {} } },
      sidePanel: { setPanelBehavior: async () => {} },
    },
  })
  const send = (action, data) => new Promise(resolve => listen({ action, windowId: 1, ...data }, { url: sidebarUrl }, resolve))
  const { data: { bookId, readerTabId, readerReady } } = await send('state')
  assert.equal(bookId, 'book')
  assert.equal(readerTabId, 5)
  assert.equal(readerReady, false)
  for (const tab of [{ id: 6, url: readerUrl }, { id: 5, url: `${readerUrl}-other` }, { id: 5, url: 'https://example.com' }]) {
    active.set(1, tab)
    assert.equal((await send('reloadReader', { bookId, readerTabId })).ok, false)
  }
  assert.deepEqual(reloaded, [])
  active.set(1, target)
  assert.equal((await send('reloadReader', { bookId, readerTabId })).ok, true)
  assert.deepEqual(reloaded, [5])
})

test('late reader recovery feedback stays out of another tab showing the same book', async () => {
  for (const reply of [success(true), { ok: false }]) {
    const pending = deferred()
    let readerTabId = 5
    const panel = openPanel(async ({ action }) => {
      if (action === 'version') return currentWorker
      if (action === 'state') return success({ bookId: 'book', readerTabId, readerReady: false, messages: [] })
      return pending.promise
    })
    await setImmediate()
    const reload = panel.get('reload-reader').click()
    readerTabId = 6
    await panel.poll()
    pending.resolve(reply)
    await reload
    assert.equal(panel.get('feedback').textContent, '')
    assert.equal(panel.get('reload-reader').getAttribute('aria-disabled'), undefined)
  }
})

test('conditional history retains rows while metadata changes and resets across receiver generations', async () => {
  for (const failure of [401, 503]) {
    const calls = []
    const full = (historyRevision, content = 'reader reply') => success({ bookId: 'book', agent: 'ready', historyRevision,
      messages: [{ key: 'reply-1', role: 'assistant', content }] })
    let reply = full('receiver-a:one')
    const panel = openPanel(async message => {
      if (message.action === 'version') return currentWorker
      calls.push(message)
      return reply
    })
    await setImmediate()
    assert.equal(calls[0].historyRevision, '')
    const transcript = panel.get('messages')
    const original = transcript.firstElementChild
    reply = success({ bookId: 'book', agent: 'working', historyRevision: 'receiver-a:one', historyUnchanged: true })
    await panel.poll()
    assert.equal(calls.at(-1).historyBookId, 'book')
    assert.equal(calls.at(-1).historyRevision, 'receiver-a:one')
    assert.equal(panel.get('status').textContent, '正在回复…')
    assert.equal(transcript.firstElementChild, original)
    reply = { ok: false, status: failure }
    await panel.poll()
    reply = full('receiver-b:one', 'new generation reply')
    await panel.poll()
    assert.equal(calls.at(-1).historyRevision, '')
    assert.match(transcript.textContent, /new generation reply/u)
    reply = full(undefined, 'old receiver reply')
    await panel.poll()
    await panel.poll()
    assert.equal(calls.at(-1).historyRevision, '')
    assert.match(transcript.textContent, /old receiver reply/u)
  }
})

test('the worker forwards a revision only for the active raw book', async () => {
  let listen
  let book = 'book'
  const queries = []
  runInNewContext(worker, { AbortSignal, URL, URLSearchParams, fetch: async url => {
    queries.push(new URL(url).searchParams)
    return { ok: true, json: async () => ({ protocol: 2, messages: [] }) }
  }, chrome: {
    runtime: { getURL: () => sidebarUrl, onMessage: { addListener(fn) { listen = fn } } },
    tabs: { query: async () => [{ id: 5, url: `https://weread.qq.com/web/reader/${book}` }], sendMessage: async () => ({}) },
    storage: { local: { get: async () => ({}) }, session: emptySession }, windows: { onRemoved: { addListener() {} } },
    sidePanel: { setPanelBehavior: async () => {} },
  } })
  for (const raw of ['book', 'bookk0123456789abcdef', 'other', 'book']) {
    book = raw
    const reply = await new Promise(resolve => listen({ action: 'state', historyBookId: 'book', historyRevision: 'opaque?&' }, { url: sidebarUrl }, resolve))
    assert.equal(reply.data.bookId, raw)
    assert.equal(queries.at(-1).get('bookId'), raw)
    assert.equal(queries.at(-1).get('historyRevision'), raw === 'book' ? 'opaque?&' : '')
  }
  await new Promise(resolve => listen({ action: 'state' }, { url: sidebarUrl }, resolve))
  assert.equal(queries.at(-1).has('historyRevision'), false)
})

test('an old receiver cannot accept a passage or impersonate a compatible state', async () => {
  let listen
  let receiverHasReceipts = false
  const calls = []
  runInNewContext(worker, { AbortSignal, URL, URLSearchParams, fetch: async url => {
    const path = new URL(url).pathname
    calls.push(path)
    if (path === '/request-status' && !receiverHasReceipts) return { ok: false, status: 404 }
    if (path === '/request-status') return { ok: true, json: async () => ({ accepted: null }) }
    return { ok: true, json: async () => ({ messages: [], activeId: 'default', profiles: [] }) }
  }, chrome: {
    runtime: { getURL: () => sidebarUrl, onMessage: { addListener(fn) { listen = fn } } },
    tabs: { query: async () => [] }, storage: { local: { get: async () => ({}) } },
    windows: { onRemoved: { addListener() {} } }, sidePanel: { setPanelBehavior: async () => {} },
  } })
  const send = (message, sender) => new Promise(resolve => listen(message, sender, resolve))
  const reader = { url: 'https://weread.qq.com/web/reader/book', tab: { id: 5, windowId: 1 }, frameId: 0 }
  assert.equal((await send({ action: 'state' }, { url: sidebarUrl })).status, 426)
  assert.equal((await send({ action: 'annotationTarget' }, reader)).status, 426)
  assert.equal((await send({ action: 'annotation', data: { id: 'a' } }, reader)).status, 426)
  receiverHasReceipts = true
  assert.equal((await send({ action: 'annotation', data: { id: 'b' } }, reader)).status, 426)
  assert.deepEqual(calls, ['/state', '/characters', '/request-status', '/request-status'])
})

test('a chat resend checks acceptance without posting to a changed or stale chapter', async () => {
  let listen
  let context = { chapter: '同名章', chapterUid: 'first', view: 'first' }
  const calls = []
  let accepted = null
  runInNewContext(worker, { AbortSignal, URL, URLSearchParams, fetch: async (url, options) => {
    const path = new URL(url).pathname
    calls.push({ path, query: new URL(url).search, body: options.body && JSON.parse(options.body) })
    return { ok: true, json: async () => ({ protocol: 2, accepted }) }
  }, chrome: {
    runtime: { getURL: () => sidebarUrl, onMessage: { addListener(fn) { listen = fn } } },
    tabs: { query: async () => [{ id: 5, url: 'https://weread.qq.com/web/reader/book' }], sendMessage: async () => context },
    storage: { local: { get: async () => ({}) }, session: emptySession }, windows: { onRemoved: { addListener() {} } },
    sidePanel: { setPanelBehavior: async () => {} },
  } })
  const draft = { action: 'chat', id: 'first', bookId: 'book', readerTabId: 5, context, characterId: 'first-role', content: 'Reader draft' }
  const send = (message = draft) => new Promise(resolve => listen(message, { url: sidebarUrl }, resolve))
  assert.equal((await send()).ok, true)
  assert.equal(calls.at(-1).body.chapterUid, 'first')
  assert.equal(calls.at(-1).body.characterId, 'first-role')

  for (const next of [{ ...context, chapterUid: 'second' }, { ...context, chapterUid: '' }, null]) {
    context = next
    assert.equal((await send()).status, 409)
    assert.equal(calls.at(-1).path, '/request-status')
  }
  const noUid = { chapter: '同名章', chapterUid: '', view: 'old-view' }
  context = { ...noUid, view: 'new-view' }
  assert.equal((await send({ ...draft, context: noUid })).status, 409)
  accepted = { requestId: 'chat:first', chapterUid: 'first' }
  assert.deepEqual((await send()).data.accepted, accepted)
  assert.deepEqual(calls.filter(call => call.path === '/chat').map(call => call.query), ['?receipt=2'])
})

test('concurrent passage captures preserve the per-window cap and dedupe by chapter identity', async () => {
  let listener
  let id = 0
  const storage = new Map()
  runInNewContext(worker, { URL, crypto: { randomUUID: () => `${++id}` }, chrome: {
    runtime: { getURL: () => sidebarUrl, onMessage: { addListener(fn) { listener = fn } } },
    windows: { onRemoved: { addListener() {} } }, sidePanel: { setPanelBehavior: async () => {} },
    storage: { session: {
      get: async key => ({ [key]: storage.get(key) }),
      set: async values => { for (const [key, value] of Object.entries(values)) storage.set(key, value) },
    } },
  } })
  const send = (message, sender) => new Promise(resolve => listener(message, sender, resolve))
  for (let windowId = 1; windowId <= 8; windowId++) {
    const sender = { url: `https://weread.qq.com/web/reader/book-${windowId}`, frameId: 0, tab: { id: windowId, windowId } }
    const capture = (n, chapterUid) => send({ action: 'captureCharacterReference', data: {
      selectedText: ` passage ${n} `, bookTitle: 'Book', chapter: '序', chapterUid,
    } }, sender)
    const trials = [[0, '101'], [0, '101'], [0, '102'], [0, ''], ...Array.from({ length: windowId + 2 }, (_, n) => [n + 1, '102'])]
    const responses = await Promise.all(trials.map(args => capture(...args)))
    assert.deepEqual(responses.slice(0, 6).map(reply => reply.data.count), [1, 1, 2, 2, 3, 4])
    assert.ok(responses.slice(6).every(reply => reply.data.count === 4 && reply.data.limit))
    const captured = await send({ action: 'characterCaptures', windowId }, { url: sidebarUrl })
    assert.deepEqual(Array.from(captured.data.entries, row => row.text), ['passage 0', 'passage 0', 'passage 1', 'passage 2'])
    assert.ok(captured.data.entries.every(row => row.bookId === `book-${windowId}`))
  }
})
